import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, writeFile } from "node:fs/promises";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Schema } from "effect";
import { ContentDigest } from "../domain/brand.ts";
import { sameIdentity } from "../machine/regular-file.ts";
import { archivePathProblem, caseCollision, type ArchiveFile, type ManifestFile } from "../projection/archive.ts";
import { relativePathAncestors } from "../synchronization/resource-plans.ts";
import { homeRecoveryPath } from "./backup-recovery.ts";
import { credentialPath, filtered, walkBackupRoots, type SelectedFile, type Selection } from "./backup-selection.ts";
import type { BackupPolicy } from "./backup.types.ts";
import { BackupIoError } from "../git/tool-process.ts";
import { hashBackupFile } from "./backup-io.ts";

export interface BackupCapture {
  readonly files: ReadonlyArray<ManifestFile>;
  readonly directory: string;
  readonly skippedCredentials: number;
  readonly skippedLinks: number;
}

/** Stage checked files as they arrive. Keep only the manifest and counters between reads. */
export const beginBackupCapture = async (input: { readonly policy: BackupPolicy; readonly scratch: string }) => {
  const directory = join(input.scratch, "capture");
  await mkdir(directory, { mode: 0o700 });
  const files: Array<ManifestFile> = [];
  let bytes = 0;
  let skippedCredentials = 0;
  const selected = (path: string): boolean => {
    if (!input.policy.includeCredentials && credentialPath(path)) { skippedCredentials += 1; return false; }
    return !filtered(input.policy, path);
  };
  const reserve = (path: string, size: number): void => {
    if (archivePathProblem(path) !== undefined) throw new BackupIoError("BACKUP_INVALID", "A captured filename cannot be restored portably. Exclude or rename it before backing up.");
    bytes += size;
    if (files.length >= input.policy.maximumFiles || bytes > input.policy.maximumBytes) {
      throw new BackupIoError("BACKUP_INVALID", "Capture exceeds this policy's maximumFiles or maximumBytes");
    }
  };
  const record = (file: Omit<ManifestFile, "sha256">, sha256: string): void => {
    files.push({ ...file, sha256: Schema.decodeUnknownSync(ContentDigest)(sha256) });
  };
  const stage = async (file: ArchiveFile) => {
    // Recovery selections are explicit and encrypted-only. Globs must not silently remove half an identity.
    if (!file.path.startsWith("recovery/") && !selected(file.path)) return;
    reserve(file.path, file.content.length);
    const destination = join(directory, file.path);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, file.content, { flag: "wx", mode: 0o600 });
    record({ path: file.path, size: file.content.length, mode: `0${(file.mode & 0o777).toString(8).padStart(3, "0")}`,
      harness: file.harness, target: file.target, keys: file.keys }, createHash("sha256").update(file.content).digest("hex"));
  };
  return { directory, files, stage, reserve, record, get bytes() { return bytes; }, get skippedCredentials() { return skippedCredentials; } };
};

/** Stage each regular file once; metadata is hashed from the staged bytes, never from a second live read. */
export const captureBackupFiles = async (input: {
  readonly capture: Awaited<ReturnType<typeof beginBackupCapture>>;
  readonly selection: Selection;
  readonly files: ReadonlyArray<ArchiveFile>;
  readonly signal: AbortSignal;
}): Promise<BackupCapture> => {
  const { directory, files, stage, reserve, record } = input.capture;
  const { policy } = input.selection;
  for (const file of input.files) await stage(file);
  const stageFile = async ({ source, info, archivePath, sqlite, harness, target }: SelectedFile) => {
    if (sqlite) {
      // Copying a live database and its WAL file by file can lose committed rows to a checkpoint between the
      // two reads. SQLite's online backup gives one consistent copy with the WAL folded in, as Source
      // identity capture already does.
      const destination = join(directory, archivePath);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      const checkIdentity = async () => {
        if (!sameIdentity(info, await lstat(source, { bigint: true }))) throw new BackupIoError("BACKUP_CONFLICT", "A database changed during capture");
      };
      await checkIdentity();
      const live = new DatabaseSync(source, { readOnly: true });
      try {
        // The snapshot is page_count × page_size bytes with the WAL folded in, so a database the budget can't
        // hold is refused before anything is copied. reserve below still checks the final size.
        const pages = Number(live.prepare("PRAGMA page_count").get()?.["page_count"]);
        const pageSize = Number(live.prepare("PRAGMA page_size").get()?.["page_size"]);
        if (files.length >= policy.maximumFiles || input.capture.bytes + pages * pageSize > policy.maximumBytes) {
          throw new BackupIoError("BACKUP_INVALID", "Capture exceeds this policy's maximumFiles or maximumBytes");
        }
        await checkIdentity();
        const deadline = AbortSignal.timeout(5 * 60_000);
        await sqliteBackup(live, destination, { progress: () => {
          input.signal.throwIfAborted();
          deadline.throwIfAborted();
        } });
        await checkIdentity();
      } catch (error) {
        if (error instanceof BackupIoError) throw error;
        throw new BackupIoError("BACKUP_CONFLICT", "A database is busy. Close the application or exclude the file, then back up again.");
      } finally { live.close(); }
      await chmod(destination, 0o600);
      const snapshot = await hashBackupFile(destination);
      reserve(archivePath, snapshot.bytes);
      record({ path: archivePath, size: snapshot.bytes, mode: `0${(Number(info.mode) & 0o777).toString(8).padStart(3, "0")}`,
        harness, target }, snapshot.sha256);
      return;
    }
    reserve(archivePath, Number(info.size));
    const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      // Same file and same size as when it was listed and reserved, so the copy never runs past the budget.
      if (!before.isFile() || !sameIdentity(info, before) || before.size !== info.size) throw new BackupIoError("BACKUP_CONFLICT", "A file changed while it was opened");
      const digest = createHash("sha256");
      const destination = join(directory, archivePath);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      let copied = 0;
      await pipeline(file.createReadStream({ autoClose: false }), async function*(chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          copied += chunk.length;
          if (copied > before.size) throw new BackupIoError("BACKUP_CONFLICT", "A file grew during capture");
          digest.update(chunk);
          yield chunk;
        }
      }, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal: input.signal });
      const after = await file.stat({ bigint: true });
      const visible = await lstat(source, { bigint: true });
      if (BigInt(copied) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs
        || after.ctimeNs !== before.ctimeNs || !sameIdentity(after, visible)) {
        throw new BackupIoError("BACKUP_CONFLICT", "A file changed during capture. Stop the writer or exclude that file, then retry.");
      }
      record({ path: archivePath, size: copied, mode: `0${(Number(before.mode) & 0o777).toString(8).padStart(3, "0")}`,
        harness, target }, digest.digest("hex"));
    } finally { await file.close(); }
  };
  const { skippedCredentials, skippedLinks, warnings } = await walkBackupRoots(input.selection, input.signal, stageFile, { kind: "capture", staging: directory });
  if (warnings.length) throw new BackupIoError("BACKUP_INVALID", warnings.join(" "));
  if (files.length === 0) throw new BackupIoError("BACKUP_INVALID", "This policy selected no regular files");
  // Only directories may repeat. Keeping every file also catches a file that another entry needs as a directory.
  const collide = (paths: string[]) => caseCollision([...paths, ...relativePathAncestors(paths)]) !== undefined;
  if (collide(files.map(file => file.path))) throw new BackupIoError("BACKUP_INVALID", "Captured paths collide on a case-insensitive filesystem");
  const targets = files.map(homeRecoveryPath).filter(path => path !== undefined);
  if (policy.sourceIdentity) targets.push(".canonfig/state.sqlite");
  if (policy.sharedSecrets) targets.push(".canonfig/secrets.json");
  if (collide(targets)) throw new BackupIoError("BACKUP_INVALID", "Files would collide in the restored HOME. Rename the extra folder or exclude conflicting files before backing up.");
  return { files, directory, skippedCredentials: skippedCredentials + input.capture.skippedCredentials, skippedLinks };
};
