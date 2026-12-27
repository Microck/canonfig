import { machineIdentity } from "../state/machine-role.ts";
import { findGitleaks, scanPlaintextGit } from "../git/plaintext-scan.ts";
import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { Effect, Option, Redacted, Schema } from "effect";
import { ContentDigest, CredentialReference, Timestamp } from "../domain/brand.ts";
import { openAnchoredDirectory } from "../machine/anchored-directory.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { prospectiveRealPath } from "../machine/real-path.ts";
import { caseCollision, ArchiveIntegrityError, MANIFEST_PATH, manifestSigningPayload, MAXIMUM_MANIFEST_BYTES, SIGNATURE_PATH, verifyArchiveStream, type ArchiveSigner, type ArchiveSignerError, type ExportManifest, type ManifestFile } from "../projection/archive.ts";
import { encodeTar, type TarSource } from "../projection/archive-tar.ts";
import { importLocal } from "../projection/sync.ts";
import { sha256BytesHex } from "../profile/profile-codec.ts";
import { packageVersion } from "../runtime/build-identity.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { beginBackupCapture, captureBackupFiles } from "./backup-capture.ts";
import { backupSelection, below, collectConfiguration, previewBackup } from "./backup-selection.ts";
import { decodeBackup, encodeBackup } from "./backup-codec.ts";
import { backupOwner, backupPassword, BackupError, backupWork, localBackupPath, readBackupOwner, readBackupPolicies, readBackupRuns, readLocalBackups, recordBackupOutcome, requireCapturePermission, validateBackupPolicy, writeLocalBackups } from "./backup-config.ts";
import { BackupIoError } from "../git/tool-process.ts";
import { hashBackupFile, readBackupMetadata } from "./backup-io.ts";
import { captureRecovery, homeRecoveryPath, readRecovery, restoreRecovery, withRecoveryCredentials, type Recovery } from "./backup-recovery.ts";
import { backupScheduleStatus, reconcileBackupSchedules } from "./backup-schedule.ts";
import { checkBackupDestination, listBackupOwners, openBackupStorage, type BackupStorage } from "./backup-storage.ts";
import { BackupName, LocalBackupPolicy, capturesCredentials, ordinaryBackupPath, retainedSnapshots, validInspectionPaths, type BackupInspection, type BackupOutcome, type BackupRequest, type BackupSnapshot, type LocalBackups } from "./backup.types.ts";

interface BackupContext {
  readonly statePath: string;
  readonly sourceSigner: Effect.Effect<ArchiveSigner, ArchiveSignerError>;
  readonly environment: (name: string) => string | undefined;
}
interface OpenBackup {
  readonly name: string; readonly owner: string; readonly policy: LocalBackupPolicy; readonly local: LocalBackups;
  readonly scratch: string; readonly storage: BackupStorage;
}
const unpackedLimit = (policy: LocalBackupPolicy): number => policy.maximumBytes + policy.maximumFiles * 4096 + 64 * 1024 * 1024;
const tarFile = (path: string, content: Uint8Array): TarSource => ({ path, content, size: content.length, mode: 0o600 });
const stagedSource = (directory: string, file: ManifestFile): TarSource => ({
  path: file.path, size: file.size, mode: Number.parseInt(file.mode, 8),
  content: (async function*() { yield* createReadStream(join(directory, file.path)); })(),
});

const readPasswordInput = () => backupWork("Read backup password", async () => {
  if (process.stdin.isTTY) throw new BackupIoError("BACKUP_INVALID", "Pipe the password to 'canonfig backup password NAME --stdin'; it is never accepted as an argument");
  const chunks: Array<Buffer> = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    if (bytes > 16 * 1024) throw new BackupIoError("BACKUP_INVALID", "Backup passwords must be at most 16 KiB");
    chunks.push(value);
  }
  const value = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r?\n$/u, "");
  if (value.length === 0 || value.includes("\0")) throw new BackupIoError("BACKUP_INVALID", "Backup password must be non-empty UTF-8 without NUL characters");
  return Redacted.make(value);
});

const backupScanner = findGitleaks.pipe(Effect.mapError(() => new BackupError({ code: "BACKUP_TOOL_REQUIRED",
  message: "An unencrypted Git backup needs gitleaks to scan for secrets before each push. Install gitleaks, or turn on encryption." })));

/** Check roots, tools and storage before scheduling. An offline destination or missing consent is a warning. */
const checkBackup = (context: BackupContext, name: string, policy: LocalBackupPolicy, local: LocalBackups, allowCredentials: boolean, paused = false) => Effect.gen(function*() {
  const folder = dirname(context.statePath);
  const problem = validateBackupPolicy(policy);
  if (problem !== undefined) return yield* new BackupError({ code: "BACKUP_INVALID", message: problem });
  if (paused) return { warnings: ["Paused. Resume to check write access and schedule backups."] };
  yield* backupPassword(policy, local);
  const preview = yield* previewBackup(folder, policy, context.environment, "check");
  const machine = yield* MachineState;
  const need = (tool: string, message: string) => machine.findExecutable({ name: tool }).pipe(Effect.mapError(() => new BackupError({ code: "BACKUP_TOOL_REQUIRED", message })));
  if (policy.compression === "small" || policy.compression === "max") yield* need("xz", `${policy.compression} compression needs xz. Install xz, or choose fast or balanced compression.`);
  if (policy.compression === "max") yield* need("zpaq-stream", "max compression needs zpaq-stream. Install it, or choose another compression level.");
  if (policy.destination.kind === "git" && policy.passwordReference === undefined) {
    yield* backupScanner;
  }
  const owner = yield* backupOwner(folder);
  const destination = yield* Effect.acquireUseRelease(
    backupWork("Create private backup staging", () => mkdtemp(join(tmpdir(), "canonfig-backup-check-"))),
    scratch => backupWork("Check backup destination", signal => checkBackupDestination({ destination: policy.destination, policy: name, owner, scratch, signal })),
    scratch => Effect.promise(() => rm(scratch, { recursive: true, force: true })),
  );
  const consent = capturesCredentials(policy) && !allowCredentials && !local.allowCredentials.includes(name)
    ? [`${name} copies sign-in data or keys, so it won't run until you allow it on this machine.`] : [];
  return { preview, warnings: [...consent, ...preview.warnings, ...destination.warnings] };
});

const configure = (context: BackupContext, request: Extract<BackupRequest, { readonly action: "configure" }>) => Effect.gen(function*() {
  const folder = dirname(context.statePath);
  const policy = yield* Schema.decodeUnknownEffect(LocalBackupPolicy)(request.policy).pipe(Effect.mapError(() => new BackupError({ code: "BACKUP_INVALID", message: "The backup policy does not match the documented schema" })));
  // A paused policy can read existing copies from a read-only destination.
  const checked = yield* checkBackup(context, request.name, policy, yield* readLocalBackups(folder), request.allowCredentials === true, request.paused);
  yield* withRunLock(localBackupPath(folder), "configure backup", Effect.gen(function*() {
    const { local, policies } = yield* readBackupPolicies(folder);
    if (caseCollision(Object.keys({ ...policies, [request.name]: policy })) !== undefined) {
      return yield* new BackupError({ code: "BACKUP_INVALID", message: "Backup policy names must be unique on case-insensitive machines" });
    }
    yield* writeLocalBackups(folder, { ...local, policies: { ...local.policies, [request.name]: policy },
      disabled: request.paused === true ? [...new Set([...local.disabled, request.name])] : local.disabled.filter(name => name !== request.name),
      allowCredentials: request.allowCredentials === undefined ? local.allowCredentials
        : request.allowCredentials ? [...new Set([...local.allowCredentials, request.name])]
        : local.allowCredentials.filter(name => name !== request.name) });
  }));
  return { configured: request.name, warnings: checked.warnings, schedules: yield* reconcileBackupSchedules(folder, context.environment) };
});

const changeConfiguration = (context: BackupContext, request: Extract<BackupRequest, { readonly action: "disable" | "enable" | "allow-credentials" | "deny-credentials" }>) => Effect.gen(function*() {
  const folder = dirname(context.statePath);
  // Turning a schedule back on checks the policy first, like saving it does.
  let warnings: ReadonlyArray<string> = [];
  if (request.action === "enable") {
    const { local, policies } = yield* readBackupPolicies(folder);
    const policy = policies[request.name];
    if (policy === undefined) return yield* new BackupError({ code: "BACKUP_INVALID", message: "No backup policy has that name" });
    warnings = (yield* checkBackup(context, request.name, policy, local, false)).warnings;
  }
  yield* withRunLock(localBackupPath(folder), "change backup policy", Effect.gen(function*() {
    const { local, policies } = yield* readBackupPolicies(folder);
    if (policies[request.name] === undefined) return yield* new BackupError({ code: "BACKUP_INVALID", message: "No backup policy has that name" });
    const disabled = new Set(local.disabled);
    const allowed = new Set(local.allowCredentials);
    if (request.action === "disable") disabled.add(request.name);
    if (request.action === "enable") disabled.delete(request.name);
    if (request.action === "allow-credentials") allowed.add(request.name);
    if (request.action === "deny-credentials") allowed.delete(request.name);
    yield* writeLocalBackups(folder, { ...local, disabled: [...disabled], allowCredentials: [...allowed] });
  }));
  return { changed: request.name, action: request.action, warnings, schedules: yield* reconcileBackupSchedules(folder, context.environment) };
});

/** `backup check`: the same preflight against the saved policy, or against a draft the GUI hasn't saved yet. */
const check = (context: BackupContext, request: Extract<BackupRequest, { readonly action: "check" }>) => Effect.gen(function*() {
  const folder = dirname(context.statePath);
  const { local, policies } = yield* readBackupPolicies(folder);
  const policy = request.policy ?? policies[request.name];
  if (policy === undefined) return yield* new BackupError({ code: "BACKUP_INVALID", message: "No backup policy has that name" });
  return { checked: request.name, ...yield* checkBackup(context, request.name, policy, local, false) };
});

/**
 * `backups.json`'s lock is held only to read the policy and owner. The storage work (a run, restore or drill can take
 * minutes) holds a lock for this policy alone, so other policies, configuration changes and schedule reconciliation
 * are not refused meanwhile, while two operations on one policy's copies still are.
 */
const withStorage = <A, E, R>(folder: string, name: string, owner: string | undefined, scheduled: boolean, write: boolean, use: (opened: OpenBackup) => Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const { local, policy, identity } = yield* withRunLock(localBackupPath(folder), "read backup policy", Effect.gen(function*() {
      const { local, policies } = yield* readBackupPolicies(folder);
      const policy = policies[name];
      if (policy === undefined) return yield* new BackupError({ code: "BACKUP_INVALID", message: "No backup policy has that name" });
      // Pausing stops scheduled runs and drills. Manual operations remain available.
      if (scheduled && local.disabled.includes(name)) return yield* new BackupError({ code: "BACKUP_INVALID", message: "This backup policy is paused on this machine" });
      return { local, policy, identity: owner ?? (yield* backupOwner(folder)) };
    }));
    return yield* withRunLock(join(folder, `backup-${name}`), "access backup repository", Effect.acquireUseRelease(
      backupWork("Create private backup staging", () => mkdtemp(join(tmpdir(), "canonfig-backup-"))),
      scratch => Effect.acquireUseRelease(
        // The storage keeps this signal for every remote command it runs later, so it must outlive the opening call:
        // it aborts when opening is interrupted or when the storage is released. close then waits for whatever is
        // still running before the scratch folder and the policy lock are let go.
        Effect.sync(() => new AbortController()).pipe(Effect.flatMap(lifetime => backupWork("Open backup destination", signal =>
          openBackupStorage({ write, destination: policy.destination, policy: name, owner: identity, scratch, signal: AbortSignal.any([signal, lifetime.signal]) }))
          .pipe(Effect.map(storage => ({ storage, lifetime }))))),
        ({ storage }) => use({ name, owner: identity, policy, local, scratch, storage }),
        ({ storage, lifetime }) => Effect.promise(() => { lifetime.abort(); return storage.close(); }),
      ),
      scratch => Effect.promise(() => rm(scratch, { recursive: true, force: true })),
    ));
  });

const capture = (context: BackupContext, opened: OpenBackup) => Effect.gen(function*() {
  yield* requireCapturePermission(opened.name, opened.policy, opened.local);
  const password = yield* backupPassword(opened.policy, opened.local);
  const captured = yield* withRunLock(context.statePath, "capture backup", Effect.gen(function*() {
    const folder = dirname(context.statePath);
    const identity = yield* machineIdentity;
    const selection = yield* backupSelection(folder, opened.policy, context.environment);
    const capture = yield* backupWork("Prepare backup files", () => beginBackupCapture(opened));
    const configuration = yield* collectConfiguration(selection, capture.stage);
    const recovery = yield* captureRecovery({ folder, statePath: context.statePath, policy: opened.policy, scratch: opened.scratch });
    const staged = yield* backupWork("Capture backup files", signal => captureBackupFiles({
      capture, selection, files: [...configuration.harnesses.files, ...recovery.files], signal,
    }));
    const files = [...staged.files];
    if (recovery.sourceDatabase !== undefined) {
      const database = recovery.sourceDatabase;
      const file = yield* backupWork("Stage Source database", async () => {
        const path = "recovery/source-state.sqlite";
        await copyFile(database, join(staged.directory, path), constants.COPYFILE_EXCL);
        const digest = await hashBackupFile(join(staged.directory, path));
        return { path, size: digest.bytes, sha256: Schema.decodeUnknownSync(ContentDigest)(digest.sha256), mode: "0600" };
      });
      files.push(file);
    }
    if (files.length > opened.policy.maximumFiles || files.reduce((sum, file) => sum + file.size, 0) > opened.policy.maximumBytes) {
      return yield* new BackupError({ code: "BACKUP_INVALID", message: "Recovery extras exceed maximumBytes or maximumFiles" });
    }
    const manifest: ExportManifest = { format: "canonfig-export", version: 2, canonfigVersion: packageVersion,
      createdAt: Schema.decodeUnknownSync(Timestamp)(new Date().toISOString()), role: identity.role,
      files: files.sort((left, right) => left.path.localeCompare(right.path)) };
    const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
    if (bytes.length > MAXIMUM_MANIFEST_BYTES) {
      return yield* new BackupError({ code: "BACKUP_INVALID", message: `The backup lists too many files to restore (${files.length}). Exclude caches or histories with exclude globs, or capture fewer harness folders.` });
    }
    const prefix = [tarFile(MANIFEST_PATH, bytes)];
    if (identity.role === "source") {
      const signer = yield* context.sourceSigner;
      const signature = yield* signer.sign(manifestSigningPayload(sha256BytesHex(bytes)));
      prefix.push(tarFile(SIGNATURE_PATH, Buffer.from(JSON.stringify({ fingerprint: signer.fingerprint, publicKey: signer.publicKey, signature }))));
    }
    return { staged, manifest, prefix, skippedManagedSurfaces: configuration.harnesses.skipped };
  }));
  if (opened.policy.destination.kind === "git" && password === undefined) {
    const executable = yield* backupScanner;
    yield* backupWork("Scan plaintext Git backup", signal => scanPlaintextGit({ executable, scratch: opened.scratch, signal,
      target: { kind: "dir", directory: captured.staged.directory } }));
  }
  const archive = join(opened.scratch, "archive");
  const codec = yield* backupWork("Encode backup", signal => encodeBackup({ preset: opened.policy.compression, password, scratch: opened.scratch, output: archive,
    maximumBytes: unpackedLimit(opened.policy), signal, bytes: encodeTar([...captured.prefix, ...captured.manifest.files.map(file => stagedSource(captured.staged.directory, file))]) }));
  const digest = yield* backupWork("Hash backup archive", () => hashBackupFile(archive));
  if (digest.bytes > unpackedLimit(opened.policy)) return yield* new BackupError({ code: "BACKUP_INVALID", message: "Encoded backup exceeds the policy's archive size budget" });
  const snapshot = yield* backupWork("Publish and read back backup", () => opened.storage.save({
    version: 1, id: digest.sha256, archiveSha256: digest.sha256, bytes: digest.bytes,
    owner: opened.owner, policy: opened.name, createdAt: captured.manifest.createdAt,
    compression: opened.policy.compression, codec, encrypted: password !== undefined, files: captured.manifest.files.length,
  }, archive));
  const retention = yield* backupWork("Apply retention after verified publication", async () => {
    const snapshots = await opened.storage.list();
    const retained = retainedSnapshots(snapshots, opened.policy.retention);
    const removed = snapshots.filter(candidate => !retained.has(candidate.id));
    await opened.storage.prune(removed, snapshots.filter(candidate => retained.has(candidate.id)));
    return { removed: removed.map(candidate => candidate.id), retained: retained.size };
  });
  return { snapshot, retention, verifiedRemote: true, skippedCredentials: captured.staged.skippedCredentials,
    skippedLinks: captured.staged.skippedLinks, skippedManagedSurfaces: captured.skippedManagedSurfaces };
});

/** Storage lists copies in no particular order; callers that pick or show "latest" sort with this. */
const newestFirst = (snapshots: ReadonlyArray<BackupSnapshot>) =>
  [...snapshots].sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));

const selectSnapshot = (snapshots: ReadonlyArray<BackupSnapshot>, requested: string | undefined): BackupSnapshot => {
  const snapshot = requested === undefined
    ? newestFirst(snapshots)[0]
    : snapshots.find(candidate => candidate.id === requested);
  if (snapshot === undefined) throw new BackupIoError("BACKUP_INVALID", "No matching backup snapshot exists for this owner");
  return snapshot;
};

const readSnapshot = (opened: OpenBackup, request: Extract<BackupRequest, { action: "inspect" | "verify" | "restore" | "drill" }>) => Effect.gen(function*() {
  // Snapshots don't record the alias that encrypted them, and a new password gets a new alias while older copies
  // stay under the old one. The policy's current password is required as before; every other stored alias is
  // offered too, and one this machine can't read is left out.
  const machine = yield* MachineState;
  const current = yield* backupPassword(opened.policy, opened.local);
  const others = yield* Effect.forEach(
    Object.entries(opened.local.passwords).filter(([alias]) => alias !== opened.policy.passwordReference),
    ([, reference]) => machine.loadCredential({ reference }).pipe(Effect.option),
  );
  const passwords = [...(current === undefined ? [] : [current]), ...others.flatMap(Option.toArray)];
  return yield* backupWork("Verify backup snapshot", async signal => {
    const snapshot = selectSnapshot(await opened.storage.list(), request.snapshot);
    if (snapshot.bytes > unpackedLimit(opened.policy) || snapshot.files > opened.policy.maximumFiles) throw new BackupIoError("BACKUP_INVALID", "Snapshot exceeds this policy's recovery budget; review and raise its limits before restoring");
    const archive = join(opened.scratch, "download");
    await opened.storage.download(snapshot, archive);
    const extracted = join(opened.scratch, "verified");
    if (request.action !== "inspect") await mkdir(extracted, { mode: 0o700 });
    let recovery: Recovery | undefined;
    const verified = await decodeBackup({ archive, encrypted: snapshot.encrypted, codec: snapshot.codec, passwords, scratch: opened.scratch,
      maximumBytes: unpackedLimit(opened.policy), signal, consume: bytes => verifyArchiveStream({ path: snapshot.id, bytes,
      maximumBytes: opened.policy.maximumBytes, maximumFiles: opened.policy.maximumFiles, consume: async (file, content) => {
        if (!ordinaryBackupPath(file.path)
          && file.path !== "recovery/credentials.json" && file.path !== "recovery/source-state.sqlite") throw new BackupIoError("BACKUP_VERIFY_FAILED", "Backup contains an unsupported recovery entry");
        if (file.path.startsWith("recovery/") && !snapshot.encrypted) throw new BackupIoError("BACKUP_VERIFY_FAILED", "Recovery credentials must be encrypted");
        if (file.path.startsWith("extra/") && !snapshot.encrypted) throw new BackupIoError("BACKUP_VERIFY_FAILED", "Extra directories must be encrypted");
        if (file.path === "recovery/credentials.json") {
          const metadata = await readRecovery(content);
          if (request.action !== "inspect") recovery = metadata;
          return;
        }
        if (request.action === "inspect") {
          for await (const _chunk of content) { /* Feed every byte to the verifier without extracting it. */ }
          return;
        }
        const path = join(extracted, file.path);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await pipeline(Readable.from(content), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
      } }) }).catch((cause: unknown) => {
        if (cause instanceof ArchiveIntegrityError) throw new BackupIoError("BACKUP_VERIFY_FAILED", "The archive manifest, signature or file digest is invalid; no restore was published");
        throw cause;
      });
    if (request.expectKey !== undefined && verified.signer !== request.expectKey) throw new BackupIoError("BACKUP_VERIFY_FAILED", "Backup was not signed by the expected Source key");
    if (snapshot.files !== verified.manifest.files.length) throw new BackupIoError("BACKUP_VERIFY_FAILED", "Snapshot file count differs from its archive");
    return { snapshot, extracted, recovery, ...verified };
  });
});
interface VerifiedBackup {
  readonly snapshot: BackupSnapshot;
  readonly extracted: string;
  readonly recovery: Recovery | undefined;
  readonly manifest: ExportManifest;
  readonly manifestSha256: ContentDigest;
  readonly signer: string | undefined;
}

const assertMissingRestoreDestination = async (path: string): Promise<void> => {
  const status = await lstat(path).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (status !== undefined) {
    throw new BackupIoError(
      "BACKUP_INVALID",
      status.isSymbolicLink()
        ? "Offline recovery refuses symbolic links at the destination path"
        : "Offline recovery needs a new HOME directory that does not already exist",
    );
  }
};

/** A new private HOME only. No path from a remote manifest can reach the running machine's HOME. */
const restoreHome = async (verified: VerifiedBackup, output: string, scratch: string, references: ReadonlyMap<string, CredentialReference>) => {
  const stagedHome = join(scratch, "restore-home");
  await mkdir(stagedHome, { mode: 0o700 });
  let restoredFiles = 0;
  for (const file of verified.manifest.files) {
    const path = homeRecoveryPath(file);
    if (path === undefined) continue;
    const target = join(stagedHome, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(join(verified.extracted, file.path), target, constants.COPYFILE_EXCL);
    const restored = await hashBackupFile(target);
    if (restored.sha256 !== file.sha256 || restored.bytes !== file.size) throw new BackupIoError("BACKUP_VERIFY_FAILED", "Restored bytes differ from the archive");
    // Private recovery tree first; restore only execute intent until the owner moves it into service.
    const mode = Number.parseInt(file.mode, 8) & 0o100 ? 0o700 : 0o600;
    await chmod(target, mode);
    restoredFiles += 1;
  }
  const recovery = await restoreRecovery({ extracted: verified.extracted, home: stagedHome, recovery: verified.recovery, references });
  // Every payload has been verified before the destination becomes visible. Refuse existing paths and symlinks.
  const canonicalOutput = await prospectiveRealPath(output);
  await assertMissingRestoreDestination(output);
  if (canonicalOutput !== output) await assertMissingRestoreDestination(canonicalOutput);
  const parentDirectory = dirname(canonicalOutput);
  const parentAnchor = await openAnchoredDirectory(parentDirectory, parentDirectory);
  let createdRoot = false;
  try {
    await mkdir(join(parentAnchor.base, basename(canonicalOutput)), { mode: 0o700 });
    createdRoot = true;
    await parentAnchor.verify();
  } finally {
    await parentAnchor.close();
  }
  const copyNoFollow = async (source: string, destination: string): Promise<void> => {
    const mode = (await stat(source)).mode & 0o777;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const sourceHandle = await open(source, constants.O_RDONLY);
    try {
      const targetHandle = await open(destination, flags, mode);
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        while (true) {
          const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          let offset = 0;
          while (offset < bytesRead) {
            const { bytesWritten } = await targetHandle.write(buffer, offset, bytesRead - offset);
            offset += bytesWritten;
          }
        }
        await targetHandle.chmod(mode);
      } finally {
        await targetHandle.close();
      }
    } finally {
      await sourceHandle.close();
    }
  };
  const publish = async (directory: string, targetDirectory: string): Promise<void> => {
    const anchor = await openAnchoredDirectory(canonicalOutput, targetDirectory);
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const source = join(directory, entry.name);
        const destination = join(anchor.base, entry.name);
        if (entry.isDirectory()) {
          await mkdir(destination, { mode: 0o700 });
          await publish(source, join(targetDirectory, entry.name));
        } else {
          await copyNoFollow(source, destination);
        }
      }
      await anchor.verify();
    } finally {
      await anchor.close();
    }
  };
  try { await publish(stagedHome, canonicalOutput); }
  catch (cause) {
    if (createdRoot) {
      const status = await lstat(canonicalOutput).catch(() => undefined);
      if (status?.isDirectory() && !status.isSymbolicLink()) {
        await rm(canonicalOutput, { recursive: true, force: true });
      }
    }
    throw cause;
  }
  return { output: canonicalOutput, files: restoredFiles, ...recovery };
};

const importArchive = (verified: VerifiedBackup, scratch: string) => backupWork("Prepare Canonical Folder import", async signal => {
  const files = verified.manifest.files.filter(file => file.path.startsWith("folder/"));
  if (files.length === 0) throw new BackupIoError("BACKUP_INVALID", "This snapshot has no Canonical Folder to apply");
  // The original archive was already authenticated. This private, reduced archive is only the input to the existing import planner.
  const manifest: ExportManifest = { ...verified.manifest, role: "standalone", files };
  const output = join(scratch, "import.tar.gz");
  await pipeline(Readable.from(encodeTar([tarFile(MANIFEST_PATH, Buffer.from(JSON.stringify(manifest))),
    ...files.map(file => stagedSource(verified.extracted, file))])), createGzip(), createWriteStream(output, { flags: "wx", mode: 0o600 }), { signal });
  return output;
});

export const backupCommand = Effect.fn("Backup.command")(function*(context: BackupContext, request: BackupRequest) {
  const folder = dirname(context.statePath);
  const machine = yield* MachineState;
  yield* machine.ensureDirectory({ path: yield* machine.normalizePath({ path: folder }), mode: 0o700 });
  if ("name" in request) yield* Schema.decodeUnknownEffect(BackupName)(request.name).pipe(Effect.mapError(() => new BackupError({ code: "BACKUP_INVALID", message: "Backup names use 1-64 letters, digits, underscores or hyphens" })));
  if (request.action === "status") return { ...yield* readBackupPolicies(folder), owner: yield* readBackupOwner(folder), runs: yield* readBackupRuns(folder), schedules: yield* backupScheduleStatus(folder) };
  if (request.action === "schedule") return yield* reconcileBackupSchedules(folder, context.environment);
  if (request.action === "preview" || request.action === "preview-file") {
    const policy = request.action === "preview" ? request.policy
      : yield* backupWork("Read backup policy", () => readBackupMetadata(resolve(request.file), LocalBackupPolicy));
    const problem = validateBackupPolicy(policy);
    if (problem) return yield* new BackupError({ code: "BACKUP_INVALID", message: problem });
    return yield* previewBackup(folder, policy, context.environment, "preview");
  }
  if (request.action === "configure-file") {
    const policy = yield* backupWork("Read backup policy", () => readBackupMetadata(resolve(request.file), LocalBackupPolicy));
    return yield* configure(context, { action: "configure", name: request.name, policy, allowCredentials: request.allowCredentials, paused: request.paused });
  }
  if (request.action === "configure") return yield* configure(context, request);
  if (request.action === "check") return yield* check(context, request);
  if (request.action === "disable" || request.action === "enable" || request.action === "allow-credentials" || request.action === "deny-credentials") return yield* changeConfiguration(context, request);
  if (request.action === "password") return yield* withRunLock(localBackupPath(folder), "set backup password", Effect.gen(function*() {
    const local = yield* readLocalBackups(folder);
    if (Object.hasOwn(local.passwords, request.name)) return yield* new BackupError({ code: "BACKUP_CONFLICT", message: "That password alias already protects snapshots. Use a new alias rather than replacing a recovery password." });
    const value = request.value ?? (yield* readPasswordInput());
    const reference = yield* machine.storeCredential({ name: `canonfig-backup-${randomUUID()}`, value });
    yield* writeLocalBackups(folder, { ...local, passwords: { ...local.passwords, [request.name]: reference } }).pipe(
      Effect.tapError(() => machine.removeCredential(reference).pipe(Effect.ignore)),
    );
    return { passwordAlias: request.name, warning: "Keep a separate copy of this password. Losing it makes the encrypted backups unrecoverable." };
  }));
  if (request.action === "inspect" && !validInspectionPaths(request.paths)) {
    return yield* new BackupError({ code: "BACKUP_INVALID", message: "Choose exact archive-relative files under folder/, harnesses/ or extra/. Recovery entries are private." });
  }
  const owner = request.action === "inspect" ? request.owner ?? (yield* readBackupOwner(folder))
    : "owner" in request ? request.owner : undefined;
  if (request.action === "inspect" && owner === undefined) {
    return yield* new BackupError({ code: "BACKUP_INVALID", message: "This machine has no backup owner yet. Select the owner of the copy to inspect." });
  }
  // Runs and drills leave their latest outcome for the GUI. Recording is best-effort: a history write that fails
  // (or meets another write holding backups.json's lock) never changes the command's result. Only Canonfig's own
  // diagnostics are kept; other failures may carry tool output, so they are recorded as a generic failure.
  const record = (kind: "run" | "drill", outcome: Omit<BackupOutcome, "at">) => withRunLock(localBackupPath(folder), "record backup outcome",
    recordBackupOutcome(folder, request.name, kind, { at: new Date().toISOString(), ...outcome })).pipe(Effect.ignore);
  return yield* withStorage(folder, request.name, owner, "scheduled" in request && request.scheduled === true, request.action === "run" || (request.action === "prune" && request.apply), opened => Effect.gen(function*() {
    if (request.action === "owners") return { owners: yield* backupWork("List backup owners", signal => listBackupOwners({ destination: opened.policy.destination, policy: opened.name, scratch: opened.scratch, signal })) };
    if (request.action === "list") return { owner: opened.owner, snapshots: newestFirst(yield* backupWork("List backup snapshots", () => opened.storage.list())) };
    if (request.action === "run") {
      const captured = yield* capture(context, opened);
      yield* record("run", { ok: true, bytes: captured.snapshot.bytes, files: captured.snapshot.files });
      return captured;
    }
    if (request.action === "prune") return yield* backupWork("Prune backup snapshots", async () => {
      const snapshots = await opened.storage.list();
      const retained = retainedSnapshots(snapshots, opened.policy.retention);
      const removed = snapshots.filter(snapshot => !retained.has(snapshot.id));
      if (request.apply && request.expected) {
        const expected = new Set(request.expected);
        if (removed.length !== expected.size || removed.some(snapshot => !expected.has(snapshot.id))) {
          throw new BackupIoError("BACKUP_CONFLICT", "The copies changed. Review retention again before deleting.");
        }
      }
      if (request.apply) await opened.storage.prune(removed, snapshots.filter(snapshot => retained.has(snapshot.id)));
      return { owner: opened.owner, applied: request.apply, removed: removed.map(snapshot => snapshot.id), retained: retained.size };
    });
    const verified = yield* readSnapshot(opened, request);
    if (request.action === "inspect") {
      const missing = new Set(request.paths);
      const matches = verified.manifest.files.filter(file => missing.delete(file.path)).map(({ path, size, sha256 }) => ({ path, size, sha256 }));
      return { snapshot: verified.snapshot.id, verified: true, signer: verified.signer, matches, missing: [...missing] } satisfies BackupInspection;
    }
    if (request.action === "verify") return { snapshot: verified.snapshot.id, verified: true, files: verified.manifest.files.length, signer: verified.signer };
    if (request.action === "drill") {
      const restored = yield* withRecoveryCredentials({ recovery: verified.recovery, recoverCredentials: true, keep: false }, references =>
        backupWork("Run restore drill", () => restoreHome(verified, join(opened.scratch, "drill"), opened.scratch, references)));
      yield* record("drill", { ok: true, files: restored.files, owner: opened.owner });
      return { snapshot: verified.snapshot.id, verified: true, restoredFiles: restored.files, sourceIdentity: restored.source, secrets: restored.secrets };
    }
    if (request.target.kind === "apply") {
      const archive = yield* importArchive(verified, opened.scratch);
      // The snapshot was already authenticated and verified under this policy's limits, which can allow far more files
      // than an export; the planner keeps an export's byte bound because it reads the archive into memory.
      return { snapshot: verified.snapshot.id, signer: verified.signer,
        outcome: yield* importLocal(context.statePath, archive, request.target.dryRun ? "plan" : "apply", request.target.replace, undefined, opened.policy.maximumFiles) };
    }
    const targetPath = request.target.path;
    const home = (yield* machine.userDirectories()).home.absolute;
    const output = yield* backupWork("Validate recovery destination", async () => {
      await assertMissingRestoreDestination(targetPath);
      const resolvedOutput = await prospectiveRealPath(targetPath);
      await assertMissingRestoreDestination(resolvedOutput);
      const resolvedHome = await prospectiveRealPath(home);
      const resolvedFolder = await prospectiveRealPath(folder);
      if (
        resolvedOutput === resolvedHome
        || below(resolvedFolder, resolvedOutput)
        || below(resolvedOutput, resolvedFolder)
        || below(resolvedOutput, resolvedHome)
      ) {
        throw new BackupIoError(
          "BACKUP_INVALID",
          "Offline recovery needs a new HOME directory outside the active Canonical Folder",
        );
      }
      return resolvedOutput;
    });
    const recoverCredentials = request.target.recoverCredentials;
    const restored = yield* withRecoveryCredentials({ recovery: verified.recovery, recoverCredentials, keep: true }, references =>
      backupWork("Restore into new private HOME", () => restoreHome(verified, output, opened.scratch, references)));
    return { snapshot: verified.snapshot.id, signer: verified.signer, ...restored };
  })).pipe(Effect.tapError((error) => {
    const message = error instanceof BackupError ? error.message : "The backup failed. Run it from the command line to see why.";
    if (request.action === "run") return record("run", { ok: false, message });
    // A failed test still names whose copies it tried: the one asked for, or this machine's own.
    if (request.action === "drill") return (owner === undefined ? readBackupOwner(folder) : Effect.succeed(owner)).pipe(
      Effect.flatMap(tested => record("drill", { ok: false, message, owner: tested })), Effect.ignore);
    return Effect.void;
  }));
});
