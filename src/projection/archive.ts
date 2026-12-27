import { machineIdentity, MachineRole } from "../state/machine-role.ts";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { Effect, Schema } from "effect";

import { ContentDigest, parseSurfaceResourceId, ResourceId, resourcesOwner, Timestamp, type SourceSignature } from "../domain/brand.ts";
import { ConfigValue } from "../domain/resource.ts";
import { localProjectionFollower, type AppliedResourceRecord } from "../domain/synchronization.ts";
import { TaggedError } from "../domain/tagged-error.ts";
import type { CredentialStorageError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { MachinePath } from "../machine/machine-state.types.ts";
import type { SourceCredentialMismatchError } from "../domain/identity.ts";
import type { PublicationSigningError } from "../profile/profile-catalog.errors.ts";
import { asJson, sha256BytesHex } from "../profile/profile-codec.ts";
import { literalCredentialLocation } from "../profile/publication-credentials.ts";
import { containsLiteralCredential } from "../secrets/credential-policy.ts";
import { packageVersion } from "../runtime/build-identity.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import type { ArchiveEvent } from "../state/state-repository.types.ts";
import { getNativeConfigPath, managedNativeConfig, nativeConfigKeysDigest, parseNativeConfigDocument, renderNativeConfigDocument } from "../synchronization/config-codec.ts";
import { relativePathAncestors } from "../synchronization/resource-plans.ts";
import {
  AUTHORING_ENTRIES,
  CanonicalFolderError,
  decodeFolderConfig,
  decodeLocalConfig,
  type FolderConfig,
  holdsEntries,
  hookScript,
  intendedExecutable,
  listFolderFiles,
} from "./folder.ts";
import { TARGET_IDS } from "./model.ts";
import { decodeTar, encodeTar } from "./archive-tar.ts";
import {
  directoryResource,
  fileResource,
  planBuilt,
  sharedSkillsOwner,
  type BuiltResource,
  type LocalRevisionPlan,
} from "./plan.ts";

/**
 * `canonfig export` and `canonfig import`: the Canonical Folder as one
 * `.tar.gz`, and that archive back into `~/.canonfig/`.
 *
 * An archive holds `manifest.json` first, `signature.json` next when a Source
 * exported it, then regular files only:
 *
 * - `folder/...`: the authoring allowlist (`canonfig.jsonc`, `AGENTS.md`,
 *   `rules/`, `skills/`, `agents/`, `commands/`, `hooks/`, `files/`) plus
 *   `local/`.
 *   Nothing else in `~/.canonfig/` is read, so state, backups, the hook
 *   runtime, logs, installers and credentials never enter an archive.
 * - `harnesses/<harness>/<path below home>` with `--include-harnesses`: the
 *   harness files Canonfig manages here, taken from the Applied Resource
 *   Records, and only when they still hold exactly what Canonfig wrote. A
 *   shared file such as `~/.claude.json` contributes only its owned keys.
 *   Authored resources project like a harness, under `harnesses/resources/`.
 *
 * The manifest lists every other entry with size, SHA-256 and mode, so an
 * auditor can check what left the machine with standard tools. On its own it
 * is an integrity record: whoever can change the archive can rewrite the
 * manifest too. A Source's export also carries `signature.json`, the Source
 * signing key's signature of the manifest, which says who made it;
 * `import --expect-key` refuses any archive that key did not sign.
 *
 * Import verifies the signature and every checksum before anything is
 * planned, then writes the folder entries as one journaled Synchronization
 * Run (see `importLocal` in sync.ts), after a takeover snapshot of the entries
 * `--replace` replaces. Harness files are verified and reported, never
 * written: the next `canonfig sync` projects the imported folder through the
 * normal takeover path, with its snapshot. Both commands are journaled in
 * `archive_events`, apart from Synchronization Runs.
 */

/** The request cannot be carried out as given; nothing was written. */
export class ArchiveRequestError extends TaggedError<ArchiveRequestError>()(
  "ArchiveRequestError",
  { path: Schema.String, message: Schema.String },
) {}

/** Something already on this machine blocks the export or import; nothing was written. */
export class ArchiveConflictError extends TaggedError<ArchiveConflictError>()(
  "ArchiveConflictError",
  { path: Schema.String, message: Schema.String },
) {}

/**
 * Export published the archive, then a check after publication failed. The
 * message says what the output path holds now; something was written there,
 * so it never says otherwise.
 */
export class ArchivePublicationError extends TaggedError<ArchivePublicationError>()(
  "ArchivePublicationError",
  { path: Schema.String, message: Schema.String },
) {}

/** The file is not an intact Canonfig export; nothing was written. */
export class ArchiveIntegrityError extends TaggedError<ArchiveIntegrityError>()(
  "ArchiveIntegrityError",
  { path: Schema.String, message: Schema.String },
) {}

export const MANIFEST_PATH = "manifest.json";
/** The largest manifest verification reads. Writers check it too, so they never publish an archive that cannot restore. */
export const MAXIMUM_MANIFEST_BYTES = 64 * 1024 * 1024;
/** A Source's signature of the manifest; never listed in it, since it signs it. */
export const SIGNATURE_PATH = "signature.json";
const FOLDER_PREFIX = "folder/";
const HARNESS_PREFIX = "harnesses/";
/** The folder entries an archive may hold: the authoring allowlist plus `local/`. */
const FOLDER_ENTRIES: ReadonlyArray<string> = [...AUTHORING_ENTRIES, "local"];
/** The two folder entries that are files; every other entry is a directory. */
export const FOLDER_FILES: ReadonlySet<string> = new Set(["canonfig.jsonc", "AGENTS.md"]);
const HARNESS_DIRECTORIES: ReadonlySet<string> = new Set([...TARGET_IDS, sharedSkillsOwner, resourcesOwner]);

const MAXIMUM_FILES = 20_000;
const MAXIMUM_CONTENT_BYTES = 128 * 1024 * 1024;
const MAXIMUM_PATH_BYTES = 1024;
/**
 * The tar stream bound: content plus, per entry, a PAX header, its path
 * record (at most 1024 bytes of path), a file header and block padding, which
 * stays below 4 KiB. Import refuses a larger file or stream before parsing,
 * so a crafted archive cannot expand without limit.
 */
const archiveBytesFor = (maximumFiles: number) => MAXIMUM_CONTENT_BYTES + maximumFiles * 4096;
export const MAXIMUM_ARCHIVE_BYTES = archiveBytesFor(MAXIMUM_FILES);
// Credential detection needs the complete decoded text, even when the policy permits much larger archives.
const MAXIMUM_FOLDER_FILE_BYTES = 256 * 1024 ** 2;
/** The largest harness file export reads, as for takeover snapshots. */
const MAXIMUM_HARNESS_FILE_BYTES = 8 * 1024 * 1024;

export const ManifestFile = Schema.Struct({
  path: Schema.String,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: ContentDigest,
  /** POSIX permission bits as four octal digits, `0644`. */
  mode: Schema.String.check(Schema.isPattern(/^0[0-7]{3}$/u, { expected: "an octal mode such as 0644" })),
  /** Harness entries: the harness and the original path below home, `~/.claude/CLAUDE.md`. */
  harness: Schema.optional(Schema.String),
  target: Schema.optional(Schema.String),
  /** A shared harness file: the entry holds only these owned keys, not the whole file. */
  keys: Schema.optional(Schema.Array(Schema.String)),
});
export type ManifestFile = typeof ManifestFile.Type;

export const ExportManifest = Schema.Struct({
  format: Schema.Literal("canonfig-export"),
  version: Schema.Literal(2),
  canonfigVersion: Schema.String,
  createdAt: Timestamp,
  role: MachineRole,
  files: Schema.Array(ManifestFile),
});
export type ExportManifest = typeof ExportManifest.Type;

/**
 * `signature.json`: the Source's Ed25519 public key and its signature of
 * `manifestSigningPayload`. The key travels in the archive, so any machine can
 * check the signature; the fingerprint says whose key it is, and only
 * `--expect-key` (or the reader comparing it with `canonfig status` on the
 * Source) says whether that is the key it should be.
 */
const ArchiveSignature = Schema.Struct({
  /** SHA-256 of the key's SPKI DER, the Source fingerprint `canonfig status` shows. */
  fingerprint: Schema.String,
  /** The public key, SPKI PEM. */
  publicKey: Schema.String,
  /** `ed25519:<base64url>`, as Profile Revisions are signed. */
  signature: Schema.String,
});
type ArchiveSignature = typeof ArchiveSignature.Type;

/**
 * What a Source signs: the manifest's SHA-256, which binds every file's
 * digest. The prefix keeps it from ever reading as a Profile Revision payload
 * (canonical JSON), which the same key signs.
 */
export const manifestSigningPayload = (manifestSha256: string): string => `canonfig-export-manifest:${manifestSha256}`;

/** The Source's revision signer, with the public key an archive carries. */
export interface ArchiveSigner {
  readonly fingerprint: string;
  /** SPKI PEM. */
  readonly publicKey: string;
  readonly sign: (payload: string) => Effect.Effect<SourceSignature, PublicationSigningError>;
}

export type ArchiveSignerError = CredentialStorageError | SourceCredentialMismatchError | PublicationSigningError;

/** One archive entry with the manifest fields it carries besides its digest. */
export interface ArchiveFile {
  readonly path: string;
  readonly content: Uint8Array;
  readonly mode: number;
  readonly harness?: string | undefined;
  readonly target?: string | undefined;
  readonly keys?: ReadonlyArray<string> | undefined;
}

// ── paths ────────────────────────────────────────────────────────────────

/**
 * Why a path cannot be an archive entry, or undefined. Entries are relative,
 * `/`-separated and portable to Linux, macOS and Windows, so extracting an
 * archive anywhere can neither escape the extraction directory nor lose a
 * file to a name the platform refuses.
 */
export const archivePathProblem = (value: string): string | undefined => {
  if (value.length === 0 || value.includes("\\") || value.startsWith("/") || /^[a-z]:/iu.test(value)) {
    return "is not a relative path with / separators";
  }
  if (Buffer.byteLength(value) > MAXIMUM_PATH_BYTES) return `is longer than ${MAXIMUM_PATH_BYTES} bytes`;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "has an empty, . or .. segment";
  }
  const unportable = (segment: string) =>
    [...segment].some((character) => character.charCodeAt(0) < 0x20)
    || /[:<>"|?*]/u.test(segment)
    || /[. ]$/u.test(segment)
    || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(segment);
  return segments.some(unportable) ? "has a name some operating systems cannot store" : undefined;
};

/** File names that hold credentials by convention; neither export nor import accepts one. */
export const credentialFileName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower === "auth.json" || lower === "credentials.json";
};

/** Standalone token formats that carry credentials even under non-secret variable names. */
const KNOWN_TOKEN_LITERAL = /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-(?:ant-|proj-|live-|test-)[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{20,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|apify_api_[A-Za-z0-9]{10,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?![A-Za-z0-9_-])/u;

export const containsArchiveCredential = (text: string): boolean => containsLiteralCredential(text) || KNOWN_TOKEN_LITERAL.test(text);

/** The folder entry (`skills`, `AGENTS.md`) a path below `folder/` belongs to, if the allowlist admits it. */
export const folderEntryOf = (folderPath: string): string | undefined => {
  const [entry = "", ...rest] = folderPath.split("/");
  if (!FOLDER_ENTRIES.includes(entry)) return undefined;
  return FOLDER_FILES.has(entry) === (rest.length === 0) ? entry : undefined;
};

const byPath = (left: { readonly path: string }, right: { readonly path: string }) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

const modeText = (mode: number): string => `0${(mode & 0o777).toString(8).padStart(3, "0")}`;

/** Two paths that only differ in case or Unicode form become one file on macOS and Windows. */
export const caseCollision = (paths: ReadonlyArray<string>): string | undefined => {
  const seen = new Map<string, string>();
  for (const path of paths) {
    const folded = path.normalize("NFC").toLowerCase();
    const earlier = seen.get(folded);
    if (earlier !== undefined) return `${earlier} and ${path}`;
    seen.set(folded, path);
  }
  return undefined;
};

/** Two paths collide when one is a directory prefix of the other, ignoring case and Unicode form. */
export const pathPrefixCollision = (paths: ReadonlyArray<string>): string | undefined => {
  const files = new Map<string, string>();
  const directories = new Map<string, string>();
  for (const path of paths) {
    const folded = path.normalize("NFC").toLowerCase();
    const existingDir = directories.get(folded);
    if (existingDir !== undefined) return `${path} and ${existingDir}`;
    files.set(folded, path);
    let slash = folded.indexOf("/");
    while (slash !== -1) {
      const prefix = folded.slice(0, slash);
      const existingFile = files.get(prefix);
      if (existingFile !== undefined) return `${existingFile} and ${path}`;
      if (!directories.has(prefix)) directories.set(prefix, path);
      slash = folded.indexOf("/", slash + 1);
    }
  }
  return undefined;
};

// ── tar.gz ───────────────────────────────────────────────────────────────


const encodeArchive = async (files: ReadonlyArray<ArchiveFile>): Promise<Uint8Array> => {
  const parts: Array<Uint8Array> = [];
  for await (const part of encodeTar(files.map(file => ({ ...file, size: file.content.length })))) parts.push(part);
  return gzipSync(Buffer.concat(parts), { level: 9 });
};


// ── manifest verification ────────────────────────────────────────────────

/** A folder file an archive restores, relative to `~/.canonfig/`. */
export interface ArchivedFolderFile {
  readonly path: string;
  readonly content: Uint8Array;
  readonly mode: number;
}

export interface VerifiedArchive {
  readonly manifest: Omit<ExportManifest, "files">;
  readonly manifestSha256: ContentDigest;
  readonly archiveSha256: ContentDigest;
  /** The fingerprint of the key whose valid signature the archive carries; undefined when unsigned. */
  readonly signer: string | undefined;
  readonly folderFiles: ReadonlyArray<ArchivedFolderFile>;
  /** Harness entries, checked like the rest and never written. */
  readonly harnessFiles: ReadonlyArray<ManifestFile>;
}

/**
 * The fingerprint of the key that signed this manifest, after checking that
 * the key hashes to the fingerprint `signature.json` names and that its
 * Ed25519 signature of the manifest digest holds. Anything else refuses.
 */
export const signerOf = (content: Uint8Array, manifestSha256: string, fail: (message: string) => ArchiveIntegrityError): string => {
  let signature: ArchiveSignature;
  try {
    signature = Schema.decodeUnknownSync(ArchiveSignature)(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)));
  } catch (error) {
    throw fail(`has an unreadable ${SIGNATURE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let valid: boolean;
  let fingerprint: string;
  try {
    const publicKey = createPublicKey(signature.publicKey);
    fingerprint = sha256BytesHex(publicKey.export({ type: "spki", format: "der" }));
    valid = publicKey.asymmetricKeyType === "ed25519"
      && signature.signature.startsWith("ed25519:")
      && verifySignature(null, Buffer.from(manifestSigningPayload(manifestSha256)), publicKey, Buffer.from(signature.signature.slice("ed25519:".length), "base64url"));
  } catch (error) {
    throw fail(`has a ${SIGNATURE_PATH} whose key or signature cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (fingerprint !== signature.fingerprint) {
    throw fail(`has a ${SIGNATURE_PATH} that names key ${signature.fingerprint}, but carries key ${fingerprint}`);
  }
  if (!valid) {
    throw fail(`has a ${SIGNATURE_PATH} that does not match ${MANIFEST_PATH}: the manifest was changed after key ${fingerprint} signed it, or that key never signed it`);
  }
  return fingerprint;
};

/** Verify the canonical manifest and every streamed entry before a caller publishes its private staging tree. */
export const verifyArchiveStream = async (input: {
  readonly path: string;
  readonly bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly maximumBytes: number;
  readonly maximumFiles: number;
  readonly consume: (file: ManifestFile, content: AsyncIterable<Uint8Array>) => Promise<void>;
}) => {
  const fail = (message: string) => new ArchiveIntegrityError({ path: input.path, message });
  let manifest: ExportManifest | undefined;
  let manifestSha256: ContentDigest | undefined;
  let signer: string | undefined;
  const listed = new Map<string, ManifestFile>();
  const seen = new Set<string>();
  let entryIndex = 0;
  const metadata = async (content: AsyncIterable<Uint8Array>, size: number, maximum: number): Promise<Buffer> => {
    if (size > maximum) throw fail("archive metadata exceeds its size limit");
    const bytes = Buffer.alloc(size);
    let offset = 0;
    for await (const chunk of content) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  };
  await decodeTar(input.bytes, async (entry, content) => {
    const index = entryIndex++;
    if (index === 0) {
      if (entry.path !== MANIFEST_PATH) throw fail(`does not start with ${MANIFEST_PATH}`);
      const bytes = await metadata(content, entry.size, MAXIMUM_MANIFEST_BYTES);
      manifestSha256 = sha256BytesHex(bytes);
      try {
        manifest = Schema.decodeUnknownSync(ExportManifest)(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      } catch { throw fail(`has an invalid ${MANIFEST_PATH}`); }
      if (manifest.files.length > input.maximumFiles) throw fail("manifest exceeds the configured file count limit");
      let total = 0;
      for (const file of manifest.files) {
        if (archivePathProblem(file.path) !== undefined || file.path === MANIFEST_PATH || file.path === SIGNATURE_PATH || listed.has(file.path)) {
          throw fail("manifest holds an unsafe, reserved or duplicate path");
        }
        total += file.size;
        if (total > input.maximumBytes) throw fail("manifest exceeds the configured content size limit");
        listed.set(file.path, file);
      }
      if (caseCollision([...listed.keys()]) !== undefined) throw fail("manifest paths collide on a case-insensitive filesystem");
      if (pathPrefixCollision([...listed.keys()]) !== undefined) throw fail("manifest holds colliding file and directory paths");
      return;
    }
    if (entry.path === SIGNATURE_PATH && index === 1 && manifestSha256 !== undefined) {
      signer = signerOf(await metadata(content, entry.size, 16 * 1024), manifestSha256, fail);
      return;
    }
    const file = listed.get(entry.path);
    if (file === undefined || seen.has(entry.path)) throw fail("archive holds an unlisted or duplicate entry");
    if (file.size !== entry.size || file.mode !== modeText(entry.mode)) throw fail("archive entry size or permissions differ from the manifest");
    seen.add(entry.path);
    const digest = createHash("sha256");
    const checked = (async function*() {
      for await (const chunk of content) { digest.update(chunk); yield chunk; }
    })();
    await input.consume(file, checked);
    if (digest.digest("hex") !== file.sha256) throw fail("archive entry does not match its manifest checksum");
  }, { bytes: input.maximumBytes + input.maximumFiles * 4096 + 64 * 1024 * 1024, files: input.maximumFiles + 2 });
  if (manifest === undefined || manifestSha256 === undefined || seen.size !== listed.size) throw fail("archive is missing its manifest or a listed entry");
  if (manifest.role === "source" && signer === undefined) throw fail("Source archive has no signature");
  return { manifest, manifestSha256, signer };
};

/**
 * Check an export before anything uses it: `manifest.json` comes first, a
 * `signature.json` after it must verify, and the manifest lists every other
 * entry exactly once with its size, SHA-256 and mode, and every entry sits
 * inside the allowlist. Any difference refuses the whole archive.
 */
const verifyArchive = async (path: string, bytes: Uint8Array, maximumFiles: number): Promise<VerifiedArchive> => {
  const fail = (message: string) => new ArchiveIntegrityError({ path, message });
  const folderFiles: Array<ArchivedFolderFile> = [];
  const harnessFiles: Array<ManifestFile> = [];
  const verified = await verifyArchiveStream({
    path,
    bytes: [gunzipSync(bytes, { maxOutputLength: archiveBytesFor(maximumFiles) })],
    maximumBytes: MAXIMUM_CONTENT_BYTES,
    maximumFiles,
    consume: async (file, content) => {
      const segments = file.path.split("/");
      if (credentialFileName(segments.at(-1)!)) throw fail("credential files require encrypted backup recovery, not configuration import");
      if (file.path.startsWith(FOLDER_PREFIX) && folderEntryOf(file.path.slice(FOLDER_PREFIX.length)) !== undefined) {
        const parts: Array<Uint8Array> = [];
        for await (const part of content) parts.push(part);
        folderFiles.push({ path: file.path.slice(FOLDER_PREFIX.length), content: Buffer.concat(parts), mode: Number.parseInt(file.mode, 8) });
        return;
      }
      const harness = file.path.startsWith(HARNESS_PREFIX) && segments.length > 2 ? segments[1] : undefined;
      if (harness !== undefined && HARNESS_DIRECTORIES.has(harness) && file.harness === harness) {
        for await (const _part of content) { /* Verify but never import harness-owned state. */ }
        harnessFiles.push(file);
        return;
      }
      throw fail("archive holds recovery-only content; use canonfig backup restore into an empty directory");
    },
  });
  if (!folderFiles.some(file => file.path === "canonfig.jsonc")) throw fail("holds no folder/canonfig.jsonc, so it is not a Canonfig export");
  const { files: _files, ...summary } = verified.manifest;
  return { manifest: summary, manifestSha256: verified.manifestSha256, archiveSha256: sha256BytesHex(bytes), signer: verified.signer, folderFiles, harnessFiles };
};

// ── export ───────────────────────────────────────────────────────────────

/**
 * Run filesystem work for an export or import. Archive and folder errors pass
 * through with their own wording; anything else (a permission error, say)
 * becomes a request error naming `path`.
 */
const archiveWork = <A>(path: string, work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) =>
      error instanceof ArchiveRequestError || error instanceof ArchiveConflictError
        || error instanceof ArchiveIntegrityError || error instanceof CanonicalFolderError
        ? error
        : new ArchiveRequestError({ path, message: `cannot be read: ${error instanceof Error ? error.message : String(error)}` }),
  });

const errorCode = (error: Error): string | undefined => "code" in error ? String(error.code) : undefined;
const isMissing = (error: Error): boolean => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";

/** A path's own status without following it, or undefined when nothing is there. */
const lstatIfPresent = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && isMissing(error)) return undefined;
    throw error;
  }
};

/**
 * The bytes left of an export's content limit. Every read is bounded by what
 * remains, so the limit holds before a file is loaded, not after.
 */
interface ContentBudget {
  readonly maximumBytes?: number;
  remaining: number;
}

const overBudget = (path: string, maximumBytes?: number) =>
  new ArchiveRequestError({
    path,
    message: maximumBytes !== undefined ? `would take the backup past ${maximumBytes} bytes of content. Review maximumBytes or exclude the file.`
      : `would take the export past ${MAXIMUM_CONTENT_BYTES} bytes of content, the most an archive holds; move large files out of the folder, then export again`,
  });

/**
 * One regular file's bytes, read through the machine's guarded reader: no
 * link anywhere below `anchor`, a non-blocking open so a FIFO is refused
 * rather than waited on, the size checked before reading and enforced while
 * reading against the budget. Undefined when the file does not exist.
 */
const readBudgeted = (_anchor: string, path: string, budget: ContentBudget, limit: number) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const content = yield* machine.readFile({
      path: yield* machine.normalizePath({ path }),
      maximumBytes: Math.min(limit, budget.remaining),
    }).pipe(
      Effect.map((bytes): Uint8Array | undefined => bytes),
      Effect.catchTag("FileSizeLimitError", () =>
        limit < budget.remaining
          ? Effect.fail(new ArchiveRequestError({ path, message: limit === MAXIMUM_FOLDER_FILE_BYTES
            ? "exceeds the 256 MiB limit for checking one Canonical Folder file. Split or exclude it."
            : `is larger than ${limit} bytes, the most export reads from one harness file` }))
          : Effect.fail(overBudget(path, budget.maximumBytes))
      ),
      Effect.catchTag("MachineFilesystemError", (error) =>
        /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message)
          ? Effect.succeed(undefined)
          : Effect.fail(new ArchiveRequestError({ path, message: `cannot be exported: ${error.message}; an export holds regular files reached without links only` }))
      ),
    );
    if (content !== undefined) budget.remaining -= content.length;
    return content;
  });

type StageFile = (file: ArchiveFile) => Promise<void>;

/**
 * The folder's authored entries and `local/`, as `folder/...` entries, each
 * file read exactly once: these bytes are the ones checked for credentials
 * and the ones archived. The directory listings refuse links and anything
 * resolving outside the folder, as publication does; the reads are anchored
 * at the folder, so an ancestor swapped for a link after listing is refused.
 * `allowLiteralCredentials` skips only the whole-file heuristic, for a backup
 * whose owner consented to capture credentials into an encrypted copy.
 */
const collectFolder = (folder: string, budget: ContentBudget, skip: (path: string) => boolean = () => false, stage?: StageFile, allowLiteralCredentials = false) =>
  Effect.gen(function*() {
    const realFolder = yield* archiveWork(folder, () => realpath(folder));
    const files: Array<ArchiveFile> = [];
    let enabledScripts: ReadonlySet<string> = new Set();
    // canonfig.jsonc is first, so script modes are known before staging any hook.
    for (const entry of FOLDER_ENTRIES) {
      const listed = FOLDER_FILES.has(entry)
        ? [{ path: entry, executable: false }]
        : (yield* archiveWork(join(folder, entry), () => listFolderFiles(realFolder, entry)))
          .map((file) => ({ path: `${entry}/${file.path}`, executable: file.executable }));
      for (const file of listed) {
        // canonfig.jsonc is always read: the credential check below validates the folder through it.
        const omitted = skip(`${FOLDER_PREFIX}${file.path}`);
        if (file.path !== "canonfig.jsonc" && omitted) continue;
        const absolute = join(realFolder, ...file.path.split("/"));
        if (credentialFileName(basename(absolute))) {
          return yield* new ArchiveRequestError({ path: absolute, message: "is a credential file; an export never holds one. Move it out of the Canonical Folder, then export again" });
        }
        // An excluded canonfig.jsonc is validated and inspected for hook scripts
        // without charging the backup content budget or staging it.
        const readBudget: ContentBudget = omitted ? { remaining: MAXIMUM_FOLDER_FILE_BYTES + 1 } : budget;
        const content = yield* readBudgeted(realFolder, absolute, readBudget, MAXIMUM_FOLDER_FILE_BYTES);
        if (content === undefined) {
          if (entry === "canonfig.jsonc") return yield* new ArchiveRequestError({ path: absolute, message: "does not exist, so there is no Canonical Folder to export; create it with 'canonfig setup plan --role source'" });
          if (FOLDER_FILES.has(entry)) continue;
          return yield* new ArchiveRequestError({ path: absolute, message: "disappeared while the export read the folder; run the export again" });
        }
        const text = new TextDecoder().decode(content);
        if (!allowLiteralCredentials && containsArchiveCredential(text)) {
          return yield* literalCredentialError(absolute, "");
        }
        if (file.path === "canonfig.jsonc" || file.path === "local/local.jsonc") {
          const config = yield* checkedConfiguration(absolute, text, file.path === "canonfig.jsonc");
          if (config) enabledScripts = enabledHookScripts(config, absolute);
        }
        if (omitted) continue;
        const item = { path: FOLDER_PREFIX + file.path, content,
          mode: intendedExecutable(file.path, file.executable, enabledScripts) ? 0o755 : 0o644 };
        if (stage) yield* archiveWork(absolute, () => stage(item));
        else files.push(item);
      }
    }
    return files;
  });

/**
 * The scripts under `hooks/` an enabled hook runs directly, for
 * `intendedExecutable`. A hook whose command is not a valid script reference
 * names no script, so it expresses no intent here; sync and publication
 * refuse it with their own message, and export still archives the folder.
 */
const enabledHookScripts = (config: FolderConfig, configPath: string): ReadonlySet<string> => {
  const scripts = new Set<string>();
  for (const hook of config.hooks ?? []) {
    if (hook.enabled === false) continue;
    try {
      const script = hookScript(hook, configPath);
      if (script !== undefined) scripts.add(script);
    } catch (error) {
      if (!(error instanceof CanonicalFolderError)) throw error;
    }
  }
  return scripts;
};

const literalCredentialError = (path: string, location: string) =>
  new ArchiveRequestError({
    path,
    message: `has a literal credential${location} [REDACTED]; an export never holds secret values. Replace it with an environment reference such as { "fromEnv": "NAME" } or $NAME, then export again`,
  });

/** Validate authoring fields on the same bytes that passed the whole-file credential check. */
const checkedConfiguration = (path: string, text: string, canonical: boolean) =>
  Effect.gen(function*() {
    const { config, values } = yield* Effect.try({
      try: () => {
        if (!canonical) return { config: undefined, values: decodeLocalConfig(path, text) };
        const config = decodeFolderConfig(path, text);
        return { config, values: config };
      },
      catch: (error) => error instanceof CanonicalFolderError ? error : new ArchiveRequestError({ path, message: String(error) }),
    });
    // The same items publication checks by field name, and `resources.<id>`
    // too: a `config` resource's keys are written to a file on every follower.
    const items = (
      file: string,
      values: { readonly mcp?: object | undefined; readonly settings?: object | undefined; readonly resources?: object | undefined },
      hooks: ReadonlyArray<{ readonly id: string }> = [],
    ) => [
      ...Object.entries(values.mcp ?? {}).map(([name, value]) => [file, `mcp.${name}`, value] as const),
      ...hooks.map((hook) => [file, `hooks.${hook.id}`, hook] as const),
      ...Object.entries(values.settings ?? {}).map(([harness, value]) => [file, `settings.${harness}`, value] as const),
      ...Object.entries(values.resources ?? {}).map(([id, value]) => [file, `resources.${id}`, value] as const),
    ];
    for (const [file, itemPath, value] of items(path, values, config?.hooks ?? [])) {
      const location = literalCredentialLocation(itemPath, Schema.decodeUnknownSync(ConfigValue)(asJson(value)));
      if (location !== undefined) return yield* literalCredentialError(file, ` at ${location}`);
    }
    return config;
  });

/** A harness surface export left out, and why. */
export interface SkippedHarnessSurface {
  readonly harness: string;
  readonly surface: string;
  readonly target: string;
  readonly reason: string;
}

const changedSinceApply = "changed since Canonfig last applied it, so it no longer holds only what Canonfig wrote";

interface CapturedFile {
  /** Below the surface's target, for a directory's owned files. */
  readonly below?: string | undefined;
  readonly content: Uint8Array;
  readonly mode: number;
  readonly keys?: ReadonlyArray<string> | undefined;
}

/** A surface's files, or why export leaves the surface out. */
type SurfaceCapture = { readonly files: ReadonlyArray<CapturedFile> } | { readonly leftOut: string };

/**
 * What one applied harness surface holds now, when that is exactly what
 * Canonfig last wrote: a file, the owned files of a directory, or the owned
 * keys of a shared file rendered alone. Reads are anchored at the real home
 * directory and bounded by the budget; a surface left out gives its bytes
 * back to the budget.
 */
/** For a directory surface, `wanted` gets each owned file's path below it; a file it rejects is never read. */
const surfaceFiles = (record: AppliedResourceRecord, target: MachinePath, home: string, budget: ContentBudget, wanted: (below: string) => boolean) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const kindOf = (path: MachinePath) =>
      machine.inspectPath(path).pipe(
        Effect.map((object): string => object.kind),
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? Effect.succeed("absent") : Effect.fail(error)
        ),
      );
    const before = budget.remaining;
    const read = (path: MachinePath) => readBudgeted(home, path.absolute, budget, MAXIMUM_HARNESS_FILE_BYTES);
    const leftOut = (reason: string): SurfaceCapture => {
      budget.remaining = before;
      return { leftOut: reason };
    };
    const kind = yield* kindOf(target);
    const unexpected = (expected: string) => leftOut(kind === "absent" ? "is missing" : `is a ${kind}, not a ${expected}`);
    // An append-local surface holds this machine's own text or entries beside
    // Canonfig's, so it never holds only what Canonfig wrote.
    if (record.policy === "append-local") return leftOut("is shared with this machine's own content (append-local), which an export does not hold");
    switch (record.kind) {
      case "file": {
        if (record.ownership === "Symlink") return leftOut("is a link Canonfig applied, which an export does not hold");
        if (kind !== "regular") return unexpected("regular file");
        const content = yield* read(target);
        if (content === undefined || sha256BytesHex(content) !== record.digest) return leftOut(changedSinceApply);
        return { files: [{ content, mode: (yield* machine.permissions(target)).mode }] } satisfies SurfaceCapture;
      }
      case "directory": {
        if (kind !== "directory") return unexpected("directory");
        // Everything below the directory must be something Canonfig wrote:
        // an owned entry, or a directory on the way to one. A file someone
        // added there leaves the whole surface out.
        const ownedPaths = (record.ownedFiles ?? []).map((owned) => owned.path);
        const recorded = new Set([...ownedPaths, ...relativePathAncestors(ownedPaths)]);
        const unrecorded = (yield* machine.listDirectory(target)).find((entry) => !recorded.has(entry.path));
        if (unrecorded !== undefined) return leftOut(`holds ${unrecorded.path}, which Canonfig did not write, so it no longer holds only what Canonfig wrote`);
        const files: Array<CapturedFile> = [];
        for (const owned of record.ownedFiles ?? []) {
          if (owned.objectKind === "directory" || !wanted(owned.path)) continue;
          if (owned.objectKind === "symlink" || owned.symlinkTo !== undefined) return leftOut("holds a link Canonfig applied, which an export does not hold");
          const child = yield* machine.normalizePath({ path: owned.path, base: target });
          if ((yield* kindOf(child)) !== "regular") return leftOut(changedSinceApply);
          const content = yield* read(child);
          if (content === undefined || sha256BytesHex(content) !== owned.digest) return leftOut(changedSinceApply);
          files.push({ below: owned.path, content, mode: (yield* machine.permissions(child)).mode });
        }
        return { files } satisfies SurfaceCapture;
      }
      case "config": {
        if (kind !== "regular") return unexpected("regular file");
        const format = record.configFormat;
        const keys = record.ownedKeys ?? [];
        if (format === undefined || keys.length === 0) return leftOut("has no owned keys on record");
        const bytes = yield* read(target);
        if (bytes === undefined) return leftOut("is missing");
        let document;
        try {
          document = managedNativeConfig(record.resource, parseNativeConfigDocument(format, new TextDecoder().decode(bytes)), record);
        } catch {
          return leftOut(`cannot be parsed as ${format}`);
        }
        if (nativeConfigKeysDigest(format, document, keys) !== record.digest) return leftOut(changedSinceApply);
        const present = keys.flatMap((key) => {
          const value = getNativeConfigPath(document, key);
          return value === undefined ? [] : [{ path: key, value }];
        });
        // Only the owned keys leave the machine: every other key of a shared
        // file (logins, trust, history) is the harness's own state.
        const content = renderNativeConfigDocument({ format, keys: present });
        budget.remaining = before - content.length;
        return { files: [{ content, mode: 0o600, keys: present.map((entry) => entry.path) }] } satisfies SurfaceCapture;
      }
      default:
        return leftOut(`is a ${record.kind ?? "untyped"} resource, which an export does not hold`);
    }
  });

/**
 * `--include-harnesses`: every harness file Canonfig manages here, from its
 * Applied Resource Records, as `harnesses/<harness>/<path below home>`. A
 * surface that changed since Canonfig applied it is left out and reported, so
 * an archive never holds content Canonfig did not write.
 */
const collectHarnesses = (records: ReadonlyArray<AppliedResourceRecord>, budget: ContentBudget, owners: ReadonlySet<string> | undefined, excluded: (path: string) => boolean) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const home = (yield* machine.userDirectories()).home;
    const realHome = yield* archiveWork(home.absolute, () => realpath(home.absolute));
    const paths = home.platform === "windows" ? win32 : posix;
    const files: Array<ArchiveFile> = [];
    const skipped: Array<SkippedHarnessSurface> = [];
    for (const record of [...records].sort((left, right) => left.resource < right.resource ? -1 : left.resource > right.resource ? 1 : 0)) {
      const parsed = parseSurfaceResourceId(record.resource);
      if (parsed === undefined || record.target === undefined) continue;
      const fromHome = paths.relative(home.absolute, record.target);
      const skip = (reason: string) => skipped.push({ harness: parsed.harness, surface: parsed.surface, target: record.target!, reason });
      if (fromHome === "" || fromHome === ".." || fromHome.startsWith(`..${paths.sep}`) || paths.isAbsolute(fromHome)) {
        skip("is outside the home directory");
        continue;
      }
      const belowHome = fromHome.split(paths.sep).join("/");
      // Another harness's records and files the caller excludes are never read, so they can neither fail the
      // capture nor use up the content budget. A directory is kept whole here; its files are filtered one by one.
      if (owners !== undefined && !owners.has(parsed.harness)) continue;
      const archivePath = `${HARNESS_PREFIX}${parsed.harness}/${belowHome}`;
      if (record.kind !== "directory" && excluded(archivePath)) continue;
      const target = yield* machine.normalizePath({ path: paths.join(realHome, fromHome) });
      const captured = yield* surfaceFiles(record, target, realHome, budget, (below) => !excluded(`${archivePath}/${below}`));
      if ("leftOut" in captured) {
        skip(captured.leftOut);
        continue;
      }
      for (const file of captured.files) {
        const below = file.below === undefined ? belowHome : `${belowHome}/${file.below}`;
        files.push({
          path: `${HARNESS_PREFIX}${parsed.harness}/${below}`,
          content: file.content,
          mode: file.mode & 0o777,
          harness: parsed.harness,
          target: `~/${below}`,
          keys: file.keys,
        });
      }
    }
    return { files, skipped };
  });

/** Backups and export capture the same safe authoring and unchanged managed surfaces. */
export const collectArchiveConfiguration = (input: {
  readonly stage?: StageFile;
  readonly maximumBytes?: number;
  readonly folder: string;
  readonly includeFolder: boolean;
  readonly includeHarnesses: boolean;
  /**
   * Archive paths a backup leaves out (`folder/...` and `harnesses/<harness>/...` files). They are never read, so
   * they don't count against the budget or fail the capture.
   */
  readonly skip?: (path: string) => boolean;
  /** The harnesses whose managed files to collect; absent means every harness. */
  readonly harnessOwners?: ReadonlySet<string>;
  /**
   * Keep Canonical Folder files the literal-credential heuristic flags. Only a backup with credential consent sets
   * it: `validateBackupPolicy` requires that backup to be encrypted. Export never sets it, since its archive is plaintext.
   */
  readonly allowLiteralCredentials?: boolean;
}) => Effect.gen(function*() {
  const repository = yield* StateRepository;
  const identity = yield* machineIdentity;
  const budget: ContentBudget = { maximumBytes: input.maximumBytes, remaining: input.maximumBytes ?? MAXIMUM_CONTENT_BYTES };
  const folderFiles = input.includeFolder ? yield* collectFolder(input.folder, budget, input.skip, input.stage, input.allowLiteralCredentials) : [];
  const harnesses = input.includeHarnesses
    ? yield* collectHarnesses(yield* repository.loadAppliedResources(identity.follower), budget, input.harnessOwners, input.skip ?? (() => false))
    : { files: [], skipped: [] };
  return { folderFiles, harnesses };
});

/**
 * Where the archive goes: a `.tar.gz` in an existing directory inside the
 * home directory and outside the Canonical Folder. Without `--output`, a
 * timestamped name in the working directory. These checks fail early with a
 * clear message; publication enforces them again (see `exportFolder`).
 */
const destinationOf = async (input: ExportInput, home: string) => {
  const stamp = input.now.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/u, "Z");
  const requested = resolve(input.cwd, input.output ?? `canonfig-export-${stamp}.tar.gz`);
  if (!requested.endsWith(".tar.gz")) throw new ArchiveRequestError({ path: requested, message: "must end in .tar.gz" });
  let parent: string;
  try {
    parent = await realpath(dirname(requested));
  } catch {
    throw new ArchiveRequestError({ path: dirname(requested), message: "does not exist; create the directory or choose another --output" });
  }
  const inside = (root: string, path: string) => {
    const fromRoot = relative(root, path);
    return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
  };
  const realHome = await realpath(home);
  if (!inside(realHome, parent)) {
    throw new ArchiveRequestError({ path: requested, message: `is outside the home directory ${home}; Canonfig writes only inside it, so choose an --output below it` });
  }
  const realFolder = await realpath(input.folder).catch(() => resolve(input.folder));
  if (inside(realFolder, parent)) {
    throw new ArchiveRequestError({ path: requested, message: `is inside the Canonical Folder ${input.folder}; choose an --output outside it` });
  }
  const destination = join(parent, basename(requested));
  const existing = await lstatIfPresent(destination);
  if (existing?.isDirectory() === true) throw new ArchiveRequestError({ path: destination, message: "is a directory; name the archive file" });
  if (existing !== undefined && !input.force) throw outputExists(destination);
  return { destination, realHome };
};

const outputExists = (destination: string) =>
  new ArchiveConflictError({ path: destination, message: "already exists; pass --force to replace it, or choose another --output" });

export interface ExportInput {
  readonly folder: string;
  /** As typed; relative to `cwd`. */
  readonly output?: string | undefined;
  readonly cwd: string;
  readonly includeHarnesses: boolean;
  /** Replace an existing archive at the output path. */
  readonly force: boolean;
  readonly now: Date;
  /**
   * The Source's signer, run only when this machine is the Source: its export
   * is signed or not written at all, never quietly unsigned.
   */
  readonly sourceSigner: Effect.Effect<ArchiveSigner, ArchiveSignerError>;
}

/** Keep the operation's failure and report which follow-up step also failed. */
export class ArchiveSecondaryError extends TaggedError<ArchiveSecondaryError>()(
  "ArchiveSecondaryError",
  { primary: Schema.instanceOf(Error), secondary: Schema.String },
) {}

export const onArchiveError = <Failure, Requirements>(
  attempt: Effect.Effect<void, Failure, Requirements>,
  secondary: string,
) =>
<Success, Primary extends Error, Services>(effect: Effect.Effect<Success, Primary, Services>) =>
  effect.pipe(Effect.catch((primary): Effect.Effect<never, Primary | ArchiveSecondaryError, Requirements> =>
    Effect.gen(function*() {
      if (yield* Effect.isFailure(attempt)) return yield* new ArchiveSecondaryError({ primary, secondary });
      return yield* Effect.fail(primary);
    })
  ));

/** Record a failed export or import. The database error may contain private data. */
export const journalError = (command: ArchiveEvent["command"], archive: string) =>
  onArchiveError(
    Effect.flatMap(StateRepository, (repository) =>
      repository.recordArchiveEvent({ occurredAt: new Date().toISOString(), command, outcome: "Error", archive })
    ),
    "Canonfig could not record this failure in the archive history",
  );

/**
 * `canonfig export`: write the folder (and with `includeHarnesses` the
 * managed harness files) to one private `.tar.gz`, signed on a Source. It
 * changes nothing Canonfig manages, so it is no Synchronization Run; the
 * manifest records what it holds, and `archive_events` and the command
 * journal in `canonfig.log` record the export.
 */
export const exportFolder = Effect.fn("Archive.export")(function*(input: ExportInput) {
  const machine = yield* MachineState;
  const repository = yield* StateRepository;
  const identity = yield* machineIdentity;
  const home = (yield* machine.userDirectories()).home.absolute;
  const { destination } = yield* archiveWork(input.output ?? input.cwd, () => destinationOf(input, home));
  const { folderFiles, harnesses } = yield* collectArchiveConfiguration({
    folder: input.folder, includeFolder: true, includeHarnesses: input.includeHarnesses,
  });
  const files = [...folderFiles, ...harnesses.files].sort(byPath);

  const refuse = (message: string) => new ArchiveRequestError({ path: input.folder, message });
  if (files.length > MAXIMUM_FILES) return yield* refuse(`holds ${files.length} files; an export holds at most ${MAXIMUM_FILES}`);
  const bytes = files.reduce((total, file) => total + file.content.length, 0);
  if (bytes > MAXIMUM_CONTENT_BYTES) return yield* refuse(`holds ${bytes} bytes; an export holds at most ${MAXIMUM_CONTENT_BYTES}`);
  for (const file of files) {
    const problem = archivePathProblem(file.path);
    if (problem !== undefined) return yield* refuse(`${file.path} cannot go into an archive: it ${problem}; rename it, then export again`);
  }
  const filePaths = files.map((file) => file.path);
  const collision = caseCollision(filePaths);
  if (collision !== undefined) return yield* refuse(`holds ${collision}, which differ only in case and would overwrite each other on macOS and Windows; rename one, then export again`);
  const prefixOverlap = pathPrefixCollision(filePaths);
  if (prefixOverlap !== undefined) return yield* refuse(`holds ${prefixOverlap}, which collide as a file and directory on a case-insensitive filesystem; rename one, then export again`);

  const createdAt = Schema.decodeUnknownSync(Timestamp)(input.now.toISOString());
  const manifest: ExportManifest = {
    format: "canonfig-export",
    version: 2,
    canonfigVersion: packageVersion,
    createdAt,
    role: identity.role,
    files: files.map((file) => ({
      path: file.path,
      size: file.content.length,
      sha256: sha256BytesHex(file.content),
      mode: modeText(file.mode),
      harness: file.harness,
      target: file.target,
      keys: file.keys,
    })),
  };
  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, undefined, 2)}\n`);
  const manifestSha256 = sha256BytesHex(manifestBytes);
  let signature: ArchiveFile | undefined;
  let signer = "unsigned";
  if (identity.role === "source") {
    const source = yield* input.sourceSigner;
    const signed: ArchiveSignature = {
      fingerprint: source.fingerprint,
      publicKey: source.publicKey,
      signature: yield* source.sign(manifestSigningPayload(manifestSha256)),
    };
    signature = { path: SIGNATURE_PATH, content: new TextEncoder().encode(`${JSON.stringify(signed, undefined, 2)}\n`), mode: 0o644 };
    signer = source.fingerprint;
  }
  const archive = yield* archiveWork(destination, () => encodeArchive([
    { path: MANIFEST_PATH, content: manifestBytes, mode: 0o644 },
    ...signature === undefined ? [] : [signature],
    ...files,
  ]));
  const archiveSha256 = sha256BytesHex(archive);
  // Publish atomically into the checked parent directory. Without --force,
  // noReplace publishes by hard link so an existing file is never overwritten.
  yield* machine.atomicWrite({
    path: yield* machine.normalizePath({ path: destination }),
    noReplace: !input.force,
    content: archive,
    mode: 0o600,
  }).pipe(
    Effect.catchTag("MachineFilesystemError", (error): Effect.Effect<never, ArchiveConflictError | ArchiveRequestError> => {
      if (/\bEEXIST\b/u.test(error.message)) return Effect.fail(outputExists(destination));
      if (!input.force && /\b(?:EPERM|ENOTSUP|EOPNOTSUPP|ENOSYS|EXDEV)\b/u.test(error.message)) {
        return Effect.fail(new ArchiveRequestError({
          path: destination,
          message: `could not be published without replacing: this filesystem refused the hard link that guarantees it (${error.message}). Choose an --output on a local disk, or pass --force`,
        }));
      }
      return Effect.fail(new ArchiveRequestError({ path: destination, message: `could not be written: ${error.message}` }));
    }),
    // The archive was already visible at the output path, so the error says
    // what the path holds. The destination is never removed here: a check
    // then a removal is not atomic, and could delete another writer's file.
    Effect.catchTag("UnconfirmedPublicationError", (error) => {
      const replacedEarlier = input.force ? " The earlier archive at this path was already replaced." : "";
      return Effect.fail(new ArchivePublicationError({
        path: destination,
        message: error.state === "in-place"
          ? `holds the complete archive (SHA-256 ${archiveSha256}), but Canonfig could not confirm it: ${error.message}. Check the file against that SHA-256 before relying on it.${replacedEarlier}`
          : `does not hold this archive: the output path or a directory above it changed while export published it (${error.message}).${replacedEarlier} Check what the path holds, then export again`,
      }));
    }),
  );
  yield* repository.recordArchiveEvent({
    occurredAt: new Date().toISOString(),
    command: "export",
    outcome: "Exported",
    archive: destination,
    sha256: archiveSha256,
    signer,
  });
  return {
    output: destination,
    bytes: archive.length,
    sha256: archiveSha256,
    manifestSha256,
    signer,
    role: identity.role,
    createdAt,
    folderFiles: folderFiles.length,
    harnessFiles: harnesses.files.length,
    skippedHarnessSurfaces: harnesses.skipped.length === 0 ? undefined : harnesses.skipped,
  };
}, (effect, input) => effect.pipe(journalError("export", resolve(input.cwd, input.output ?? "."))));

// ── import ───────────────────────────────────────────────────────────────

export interface ImportPlan extends LocalRevisionPlan {
  readonly archive: VerifiedArchive;
  /** Folder entries that held something and that the run replaces. */
  readonly replaced: ReadonlyArray<string>;
  /** Folder entries that hold something the archive does not speak for; left as they are. */
  readonly kept: ReadonlyArray<string>;
}

/**
 * Read and verify an export, then plan writing its folder entries into
 * `folder`: each file entry as a file, each directory entry as a whole
 * directory, so a replaced `skills/` holds exactly the archive's skills. A
 * folder entry that already holds something is refused unless `replace`.
 * With `expectKey`, only an archive that key signed is accepted. Every write
 * ends Canonfig's ownership in the same run, as restore does: imported files
 * are authored content, never Applied Resource Records a later sync could
 * retire.
 */
export const planImport = (input: {
  readonly folder: string;
  readonly archive: string;
  readonly replace: boolean;
  /** The fingerprint whose signature the archive must carry. */
  readonly expectKey?: string | undefined;
  readonly appliedResources: ReadonlyArray<AppliedResourceRecord>;
  /**
   * A file count above an export's, for a backup's Canonical Folder that its own policy already verified. The byte
   * bound stays an export's: the planner holds the whole archive in memory.
   */
  readonly maximumFiles?: number | undefined;
}) =>
  Effect.gen(function*() {
    const maximumFiles = input.maximumFiles ?? MAXIMUM_FILES;
    const maximumArchiveBytes = archiveBytesFor(maximumFiles);
    // One no-follow, non-blocking open of a regular file, its size checked on
    // that handle before reading and enforced while reading, so neither a
    // swapped path, a FIFO nor a file that grows can bypass the bound.
    const machine = yield* MachineState;
    const bytes = yield* machine.readFile({
      path: yield* machine.normalizePath({ path: input.archive }),
      maximumBytes: maximumArchiveBytes,
    }).pipe(
      Effect.catchTag("FileSizeLimitError", () =>
        Effect.fail(new ArchiveIntegrityError({ path: input.archive, message: `is larger than any export (${maximumArchiveBytes} bytes)` }))),
      Effect.catchTag("MachineFilesystemError", (error) =>
        Effect.fail(new ArchiveRequestError({
          path: input.archive,
          message: /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? "does not exist" : `cannot be read as a regular file: ${error.message}`,
        }))),
    );
    // File access succeeded; decoding failures describe untrusted archive bytes, not the request.
    const verified = yield* Effect.tryPromise({
      try: () => verifyArchive(input.archive, bytes, maximumFiles),
      catch: (error) => error instanceof ArchiveIntegrityError ? error : new ArchiveIntegrityError({
        path: input.archive, message: `archive data is invalid: ${error instanceof Error ? error.message : String(error)}`,
      }),
    });
    if (input.expectKey !== undefined && verified.signer !== input.expectKey) {
      return yield* new ArchiveIntegrityError({
        path: input.archive,
        message: verified.signer === undefined
          ? `is unsigned, but --expect-key requires a signature by key ${input.expectKey}`
          : `is signed by key ${verified.signer}, not by the --expect-key ${input.expectKey}`,
      });
    }
    const configuration = verified.folderFiles.find((file) => file.path === "canonfig.jsonc")!;
    const local = verified.folderFiles.find((file) => file.path === "local/local.jsonc");
    // Both are decoded as export validates them, so an archive with a file
    // this Canonfig cannot read is refused before anything is written,
    // rather than imported and failing every later sync.
    const decodeOrRefuse = (name: string, decode: () => void) =>
      Effect.try({
        try: decode,
        catch: (error) =>
          new ArchiveIntegrityError({
            path: input.archive,
            message: `holds a ${name} this Canonfig cannot read: ${error instanceof CanonicalFolderError ? error.message : String(error)}`,
          }),
      });
    yield* decodeOrRefuse("canonfig.jsonc", () => {
      decodeFolderConfig(join(input.folder, "canonfig.jsonc"), new TextDecoder().decode(configuration.content));
    });
    if (local !== undefined) {
      yield* decodeOrRefuse("local/local.jsonc", () => {
        decodeLocalConfig(join(input.folder, "local", "local.jsonc"), new TextDecoder().decode(local.content));
      });
    }

    const planned = yield* planVerifiedFolder({
      folder: input.folder, files: verified.folderFiles, digest: verified.manifestSha256,
      mode: input.replace ? "replace" : "create", appliedResources: input.appliedResources,
    });
    return {
      ...planned,
      archive: verified,
    } satisfies ImportPlan;
  });

/** Plan writing already verified folder files through the same journal as archive import. */
export const planVerifiedFolder = (input: {
  readonly folder: string;
  readonly files: ReadonlyArray<ArchivedFolderFile>;
  readonly digest: ContentDigest;
  readonly mode: "create" | "replace" | "exact";
  readonly appliedResources: ReadonlyArray<AppliedResourceRecord>;
}) => Effect.gen(function*() {
  const byEntry = new Map<string, Array<ArchivedFolderFile>>();
  for (const file of input.files) {
    const entry = folderEntryOf(file.path)!;
    const group = byEntry.get(entry);
    if (group === undefined) byEntry.set(entry, [file]);
    else group.push(file);
  }
  const present: Array<string> = [];
  for (const entry of FOLDER_ENTRIES) {
    if (yield* archiveWork(join(input.folder, entry), () => input.mode === "exact" && entry !== "local"
      ? lstat(join(input.folder, entry)).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; })
      : holdsEntries(join(input.folder, entry)))) {
      present.push(entry);
    }
  }
  // The authored folder must be empty, and `local/` too when the archive
  // brings its own: an import never writes over what is there unasked.
  const occupied = present.filter((entry) => entry !== "local" || byEntry.has("local"));
  if (input.mode === "create" && occupied.length > 0) {
    return yield* new ArchiveConflictError({
      path: input.folder,
      message: `already holds ${occupied.join(", ")}, and an import never overwrites them unasked. Pass --replace to replace the entries the archive holds (it snapshots them to ${join(input.folder, ".backups")} first), or move them out of ${input.folder}`,
    });
  }

  const omitted = input.mode === "exact" ? present.filter(entry => entry !== "local" && !byEntry.has(entry)) : [];
  const built: Array<BuiltResource> = [];
  for (const entry of FOLDER_ENTRIES) {
    const files = byEntry.get(entry);
    if (files === undefined && !omitted.includes(entry)) continue;
    const id = Schema.decodeUnknownSync(ResourceId)(`import:${entry}`);
    const target = join(input.folder, entry);
    const executable = (mode: number) => (mode & 0o100) !== 0;
    built.push(FOLDER_FILES.has(entry)
      ? fileResource(id, target, "replace", files?.[0]?.content ?? new Uint8Array(), executable(files?.[0]?.mode ?? 0))
      : directoryResource(id, target, "replace", (files ?? []).map((file) => ({
        path: file.path.slice(entry.length + 1),
        content: file.content,
        executable: executable(file.mode),
      }))));
  }
  const planned = yield* planBuilt({
    follower: localProjectionFollower,
    origin: "archive",
    originDigest: input.digest,
    built,
    retired: [],
    appliedResources: input.appliedResources,
    removeTargets: omitted.map(entry => Schema.decodeUnknownSync(ResourceId)(`import:${entry}`)),
    endsOwnership: built.map((item) => item.resource.id),
    // Without --replace every target was empty when checked above; a file
    // created there since makes its write fail instead of being replaced.
    noReplace: input.mode === "create",
  });
  return {
    ...planned,
    replaced: present.filter(entry => byEntry.has(entry) || omitted.includes(entry)),
    kept: present.filter(entry => !byEntry.has(entry) && !omitted.includes(entry)),
  };
});
