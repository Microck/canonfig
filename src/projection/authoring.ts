import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Array as EffectArray, Effect, Iterable, Record as EffectRecord, Schema } from "effect";
import { applyEdits, modify } from "jsonc-parser";
import { authoringPathCollision } from "../domain/path-collision.ts";
import { isRuntimeArtifact } from "../domain/runtime-artifacts.ts";
import { TaggedError } from "../domain/tagged-error.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { AUTHORING_ENTRIES, keptLocalSkillName, decodeFolderConfig, decodeLocalConfig, loadCanonicalFiles, type FolderFile } from "./folder.ts";
import { projectResources, rootContext } from "./plan.ts";
import { preservedMcpConfig, preservedMcpHarnesses, TARGET_IDS, type TargetId } from "./model.ts";

export class AuthoringConflict extends TaggedError<AuthoringConflict>()("AuthoringConflict", {
  path: Schema.String, message: Schema.String,
}) {}
export class AuthoringInvalid extends TaggedError<AuthoringInvalid>()("AuthoringInvalid", {
  path: Schema.String, message: Schema.String,
}) {}

export interface AuthoringTarget {
  readonly folder: string;
  readonly scope: "canonical" | "local";
  /** Use the same state location as sync, overlays and restore. */
  readonly statePath: string;
}
export interface AuthoringFile extends FolderFile {
  readonly path: string;
  readonly digest: string;
}
export interface AuthoringItem {
  readonly path: string;
  /** null means the item does not exist, including for create preconditions. */
  readonly digest: string | null;
  /** Paths are relative to the target folder, including skills/<name>/... */
  readonly files: ReadonlyArray<AuthoringFile>;
}
export interface AuthoringChange {
  readonly path: string;
  readonly expectedDigest: string | null;
  /** An empty list deletes the item. A skill's list is its complete desired tree. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: Uint8Array; readonly executable: boolean }>;
}
export interface AuthoringConfigEdit {
  readonly path: ReadonlyArray<string | number>;
  /** undefined removes a key; null is a JSON null and is validated normally. */
  readonly value: Schema.Json | undefined;
}

/** Total authored bytes, including canonical and local files, that the shared reader admits. */
export const maximumAuthoringBytes = 128 * 1024 * 1024;
const digest = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");
const validPath = (path: string) => path.length > 0 && !path.includes("\\") && !path.includes("\0") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const configurationKeys: Readonly<Record<string, true>> = Object.fromEntries(["harnesses", "surfaces", "mcp", "hooks", "settings", "tools", "credentials", "groups", "scheduleDefault", "local", "resources", "profile"].map((key) => [key, true]));
const localKeys: Readonly<Record<string, true>> = Object.fromEntries(["mcp", "settings", "exclusions", "backups", "shield"].map((key) => [key, true]));
const invalid = (path: string, message: string) => new AuthoringInvalid({ path, message });
export const conflict = (path: string) => new AuthoringConflict({ path, message: `${path} changed since it was read. Reload it before saving; no authoring files were written.` });

/** Whole directories written as one item. A local change holds its published base and this machine's version of it. */
const treeItem = /^(?:(?:skills|plugins)\/[^/]+|changes\/(?:skills\/[^/]+|instructions))(?=\/|$)/u;

/** File items plus whole skill, plugin and local change directories are write units, never arbitrary paths. */
const itemPath = (path: string, scope: AuthoringTarget["scope"]): boolean => {
  if (!validPath(path)) return false;
  if (path === "AGENTS.md" || path === (scope === "canonical" ? "canonfig.jsonc" : "local.jsonc")) return true;
  if (/^(rules|agents|commands)\/[A-Za-z0-9][A-Za-z0-9_-]*\.md$/u.test(path)) return true;
  if (/^(skills|plugins)\/[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(path)) return true;
  if (scope === "local" && /^changes\/(?:skills\/[A-Za-z0-9][A-Za-z0-9_-]*|instructions)$/u.test(path)) return true;
  return scope === "canonical" && /^(hooks|files)\/.+/u.test(path);
};

const authoringItem = (path: string, entries: Array<[string, FolderFile]>): AuthoringItem => {
  const selected = entries
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, file]) => ({ ...file, path: name, digest: digest(file.content) }));
  return {
    path,
    digest: selected.length === 0 ? null : digest(Buffer.from(JSON.stringify(selected.map(({ path, digest, executable }) => [path, digest, executable])))),
    files: selected,
  };
};

export const itemFrom = (path: string, files: ReadonlyMap<string, FolderFile>): AuthoringItem => {
  if (treeItem.test(path)) {
    return authoringItem(path, [...files].filter(([name]) => name === path || name.startsWith(`${path}/`)));
  }
  const file = files.get(path);
  return authoringItem(path, file === undefined ? [] : [[path, file]]);
};

const stagingArtifactPattern = /^\.cf-[0-9a-f]+\.(?:tmp|guard)$/iu;
const isTransientStagingName = (name: string): boolean => stagingArtifactPattern.test(name);
export const isIgnoredArtifact = (name: string, kind: "regular" | "directory"): boolean =>
  isRuntimeArtifact(name, kind)
  || isTransientStagingName(name)
  || (kind === "regular" && name.toLowerCase() === "thumbs.db");

const isMissingError = (error: Error): boolean =>
  "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

const lstatOptional = async (target: string) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error instanceof Error && isMissingError(error)) return undefined;
    throw error;
  }
};

const assertInsideRoot = async (realRoot: string, candidate: string): Promise<void> => {
  const fromRoot = relative(realRoot, await realpath(candidate));
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw invalid(candidate, "resolves outside the Canonical Folder");
  }
};

/** Scan one authoring directory while skipping OS/runtime artifacts and refusing links and special files. */
const scanAuthoringDirectory = async (
  realRoot: string,
  relativeDirectory: string,
  include?: (path: string) => boolean,
  concurrency = 8,
): Promise<Array<string>> => {
  const directory = join(realRoot, ...relativeDirectory.split("/"));
  const rootStat = await lstatOptional(directory);
  if (rootStat === undefined) return [];
  if (rootStat.isSymbolicLink()) throw invalid(directory, "is a link; links are not authoring input");
  if (!rootStat.isDirectory()) throw invalid(directory, "is not a directory");
  await assertInsideRoot(realRoot, directory);
  // Inside plugins/<id>/... review covers every packaged byte (matching loadPlugins exactly with no artifact filtering).
  const insidePlugin = relativeDirectory.startsWith("plugins/") || relativeDirectory.startsWith("local/plugins/");
  const listed = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const included = include ? listed.filter((entry) => include(`${relativeDirectory}/${entry.name}`)) : listed;
  const inspect = async (entry: typeof listed[number], slots: number): Promise<Array<string>> => {
    const relativePath = `${relativeDirectory}/${entry.name}`;
    const childPath = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw invalid(childPath, "is a link; links are not authoring input");
    const kind = entry.isDirectory() ? "directory" : entry.isFile() ? "regular" : "special";
    if (kind === "special") throw invalid(childPath, "is not a regular file; links and special files are not authoring input");
    if (!insidePlugin && isIgnoredArtifact(entry.name, kind)) return [];
    if (kind === "directory") return scanAuthoringDirectory(realRoot, relativePath, include, slots);
    const stat = await lstatOptional(childPath);
    if (stat === undefined) return [];
    if (!stat.isFile()) throw invalid(childPath, "is not a regular file; links and special files are not authoring input");
    try {
      await assertInsideRoot(realRoot, childPath);
    } catch (error) {
      if (error instanceof Error && isMissingError(error) && isTransientStagingName(entry.name)) return [];
      throw error;
    }
    return [relativePath];
  };
  // Split the same limit across sibling subtrees at every depth. Preserve
  // traversal order for both errors and the shared byte budget below.
  const entries: Array<string> = [];
  for (const group of Iterable.chunksOf(included, concurrency)) {
    const slots = Math.floor(concurrency / group.length);
    const batch = await Promise.allSettled(EffectArray.map(group, (entry) => inspect(entry, slots)));
    for (const child of batch) {
      if (child.status === "rejected") throw child.reason;
      entries.push(...child.value);
    }
  }
  return entries;
};

const scanFiles = Effect.fn("Authoring.scanFiles")(function*(folder: string, include?: (path: string) => boolean) {
  const root = yield* Effect.tryPromise({ try: () => realpath(folder), catch: (error) => invalid(folder, String(error)) });
  const names: Array<string> = [];
  for (const directory of [...AUTHORING_ENTRIES.filter((entry) => !entry.includes(".")), "local"]) {
    if (include && !include(directory)) continue;
    const entries = yield* Effect.tryPromise({
      try: () => scanAuthoringDirectory(root, directory, include),
      catch: (error) => error instanceof AuthoringInvalid ? error : invalid(folder, String(error)),
    });
    names.push(...entries);
  }
  for (const path of ["canonfig.jsonc", "AGENTS.md"]) {
    if (include && !include(path)) continue;
    const observed = yield* Effect.tryPromise({
      try: () => lstatOptional(join(root, path)),
      catch: (error) => invalid(path, String(error)),
    });
    if (observed !== undefined) {
      if (!observed.isFile()) return yield* Effect.fail(invalid(path, "Authoring input must be a regular file."));
      names.push(path);
    }
  }
  return { root, names };
});

/** Read the selected entries through MachineState's no-follow bounded reader. */
const readEntries = Effect.fn("Authoring.readEntries")(function*(root: string, names: readonly string[]) {
  const machine = yield* MachineState;
  const files = new Map<string, FolderFile>();
  let remaining = maximumAuthoringBytes;
  for (const name of names) {
    const insidePlugin = name.startsWith("plugins/") || name.startsWith("local/plugins/");
    if (!insidePlugin && isTransientStagingName(basename(name))) continue;
    const path = yield* machine.normalizePath({ path: join(root, name) });
    const content = yield* machine.readFile({ path, maximumBytes: remaining }).pipe(
      Effect.map((bytes): Uint8Array | undefined => bytes),
      Effect.catchTag("MachineFilesystemError", (error) =>
        /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) && isTransientStagingName(basename(name))
          ? Effect.succeed(undefined)
          : Effect.fail(error)
      ),
    );
    if (content === undefined) continue;
    remaining -= content.length;
    // On Windows the executable bit lives in Canonfig's permission stream, outside lstat.
    const { executableByOwner } = yield* machine.permissions(path);
    files.set(name, { content, executable: executableByOwner });
  }
  return { root, files };
});

const readFiles = (folder: string) =>
  scanFiles(folder).pipe(Effect.flatMap(({ root, names }) => readEntries(root, names)));

const scopedFiles = (target: AuthoringTarget, files: ReadonlyMap<string, FolderFile>) => new Map(
  [...files].filter(([path]) => target.scope === "local" ? path.startsWith("local/") : !path.startsWith("local/"))
    .map(([path, file]) => [target.scope === "local" ? path.slice(6) : path, file]),
);

/** A full local skill hides stored edits. Their presence matters, but their contents never enter a transfer. */
export const readSkillCopies = Effect.fn("Authoring.readSkillCopies")(function*(target: AuthoringTarget, path: string) {
  const change = `local/changes/${path}`;
  const roots = [path, `local/${path}`, `${change}/base`, `${change}/edited`];
  const { root, names } = yield* scanFiles(target.folder, (entry) =>
    roots.some((tree) => tree === entry || tree.startsWith(`${entry}/`) || entry.startsWith(`${tree}/`)));
  const copies = names.filter((name) => !name.startsWith(`${change}/`));
  const shadowed = copies.length !== names.length;
  const { files } = yield* readEntries(root, copies);
  return { local: itemFrom(path, scopedFiles(target, files)), mirror: itemFrom(path, files), shadowed };
});

export const authoringItemsOf = (target: AuthoringTarget, files: ReadonlyMap<string, FolderFile>): ReadonlyArray<AuthoringItem> => {
  const groups = EffectArray.groupBy(scopedFiles(target, files), ([path]) => treeItem.exec(path)?.[0] ?? path);
  return EffectRecord.keys(groups).sort().map((path) => authoringItem(path, groups[path]!));
};

export const readAuthoringSnapshot = Effect.fn("Authoring.readSnapshot")(function*(target: AuthoringTarget) {
  const { files } = yield* readFiles(target.folder);
  return { files, items: authoringItemsOf(target, files) };
});

export const readAuthoringItems = (target: AuthoringTarget) =>
  readAuthoringSnapshot(target).pipe(Effect.map(snapshot => snapshot.items));

export const readAuthoringItem = Effect.fn("Authoring.readItem")(function*(target: AuthoringTarget, path: string) {
  if (!itemPath(path, target.scope)) return yield* Effect.fail(invalid(path, "Not an editable folder item."));
  const { files } = yield* readFiles(target.folder);
  return itemFrom(path, scopedFiles(target, files));
});

const prepareChanges = (target: AuthoringTarget, files: ReadonlyMap<string, FolderFile>, changes: ReadonlyArray<AuthoringChange>) => {
  const scoped = scopedFiles(target, files);
  const candidate = new Map(files);
  const changed = new Set<string>();
  const configBytes = files.get("canonfig.jsonc")?.content;
  const canonical = configBytes === undefined ? undefined : decodeFolderConfig("canonfig.jsonc", new TextDecoder().decode(configBytes));
  for (const change of changes) {
    if (!itemPath(change.path, target.scope) || changed.has(change.path)) throw invalid(change.path, "Invalid or repeated folder item.");
    changed.add(change.path);
    const previous = itemFrom(change.path, scoped);
    if (previous.digest !== change.expectedDigest) throw conflict(change.path);
    const prefix = target.scope === "local" ? "local/" : "";
    for (const file of previous.files) candidate.delete(prefix + file.path);
    const seen = new Set<string>();
    for (const file of change.files) {
      if (!validPath(file.path) || seen.has(file.path) || (treeItem.test(change.path) ? !file.path.startsWith(`${change.path}/`) : file.path !== change.path)) {
        throw invalid(file.path, "A changed file must belong to its item exactly once.");
      }
      seen.add(file.path);
      candidate.set(prefix + file.path, { content: file.content, executable: file.executable });
    }
  }
  if (target.scope === "local") {
    const local = candidate.get("local/local.jsonc");
    if (local !== undefined) {
      const next = decodeLocalConfig("local/local.jsonc", new TextDecoder().decode(local.content));
      const previousBytes = files.get("local/local.jsonc")?.content;
      const previous = previousBytes === undefined ? {} : decodeLocalConfig("local/local.jsonc", new TextDecoder().decode(previousBytes));
      if (!isDeepStrictEqual(next.exclusions?.skills ?? [], previous.exclusions?.skills ?? []) && !canonical?.local?.appendLocal?.includes("skills")) {
        throw invalid("local/local.jsonc", 'Keeping skills local requires local.appendLocal to include "skills" on the Source first.');
      }
    }
  }
  const collision = authoringPathCollision([...candidate.keys()]);
  if (collision !== undefined) throw invalid(collision.path, collision.message);
  let remaining = maximumAuthoringBytes;
  for (const file of candidate.values()) {
    remaining -= file.content.byteLength;
    if (remaining < 0) throw invalid(target.folder, `Authoring files exceed the ${maximumAuthoringBytes} byte total limit.`);
  }
  return candidate;
};

/**
 * What History records of a complete folder read: no `local/` or OS and staging leftovers, but every byte of a plugin
 * package and every `declared` file, which `canonfig.jsonc` names and a restored version cannot load without.
 */
export const recordedAuthoringFiles = (files: ReadonlyMap<string, FolderFile>, declared: ReadonlySet<string>): ReadonlyMap<string, FolderFile> =>
  new Map([...files].filter(([path]) => !path.startsWith("local/") && (path.startsWith("plugins/") || declared.has(path)
    || !path.split("/").some((name, index, parts) => isIgnoredArtifact(name, index === parts.length - 1 ? "regular" : "directory")))));

/** Preview the same authoring changes against the incoming mirror and the machine's local files. */
export const previewAuthoringItems = (target: AuthoringTarget, files: ReadonlyMap<string, FolderFile>, changes: ReadonlyArray<AuthoringChange>, mirror?: ReadonlyMap<string, FolderFile>) =>
  Effect.tryPromise({
    try: async () => {
      const current = mirror ? new Map([...mirror, ...[...files].filter(([path]) => path.startsWith("local/"))]) : files;
      const candidate = prepareChanges(target, current, changes);
      return { loaded: await loadCanonicalFiles(target.folder, candidate), files: candidate };
    },
    catch: (error) => error instanceof AuthoringConflict || error instanceof AuthoringInvalid ? error : invalid(target.folder, String(error)),
  });

/** Caller holds the run lock. Validate all candidates before the first atomic file write. */
export const writeAuthoringItemsLocked = Effect.fn("Authoring.writeItemsLocked")(function*(target: AuthoringTarget, changes: ReadonlyArray<AuthoringChange>) {
  const machine = yield* MachineState;
  const { root, files } = yield* readFiles(target.folder);
  const candidate = yield* Effect.try({
    try: () => prepareChanges(target, files, changes),
    catch: (error) => error instanceof AuthoringConflict || error instanceof AuthoringInvalid ? error : invalid(target.folder, String(error)),
  });
  // Before the first mirror, prepareChanges validates local preferences and
  // refuses new local items without Source permission. No canonical model
  // exists to project yet. Canonical edits must always produce a valid model.
  if (target.scope === "canonical" || candidate.has("canonfig.jsonc")) {
    const loaded = yield* Effect.tryPromise({ try: () => loadCanonicalFiles(root, candidate), catch: (error) => invalid(target.folder, String(error)) });
    if (target.scope === "canonical" && loaded.authoredResources.length > 0) {
      // Local exclusions affect projection, never the validity of authored resources.
      const context = yield* rootContext((name) => process.env[name]);
      yield* projectResources({ ...loaded.model, resources: loaded.authoredResources }, context, join(root, "canonfig.jsonc"));
    }
  }
  // Re-read after validation: hand edits and changed policy during validation must not be overwritten.
  const current = yield* readFiles(root);
  if (files.size !== current.files.size || [...files].some(([path, file]) => {
    const now = current.files.get(path);
    return now === undefined || file.executable !== now.executable || digest(file.content) !== digest(now.content);
  })) return yield* Effect.fail(conflict(target.folder));
  const anchor = yield* machine.normalizePath({ path: root });
  const toDelete = [...files.keys()].filter((name) => !candidate.has(name));
  const deleteSet = new Set(toDelete);
  const toWrite = [...candidate.entries()].filter(([name, file]) => {
    const prior = files.get(name);
    return prior === undefined || prior.executable !== file.executable || digest(prior.content) !== digest(file.content);
  });
  // Preflight parent and target filesystem kinds before applying any deletion or write.
  for (const [name] of toWrite) {
    const parents = name.split("/").slice(0, -1);
    for (let depth = 1; depth <= parents.length; depth++) {
      const parentRelative = parents.slice(0, depth).join("/");
      if (deleteSet.has(parentRelative)) continue;
      const parentAbsolute = join(root, ...parents.slice(0, depth));
      const exists = yield* Effect.tryPromise({
        try: () => lstatOptional(parentAbsolute),
        catch: (error) => invalid(parentAbsolute, String(error)),
      });
      if (exists !== undefined && !exists.isDirectory()) {
        return yield* Effect.fail(invalid(parentAbsolute, "An authoring parent must be a real directory."));
      }
    }
    const targetAbsolute = join(root, ...name.split("/"));
    const targetStat = yield* Effect.tryPromise({
      try: () => lstatOptional(targetAbsolute),
      catch: (error) => invalid(targetAbsolute, String(error)),
    });
    if (targetStat !== undefined && targetStat.isDirectory() && !toDelete.some((deleted) => deleted.startsWith(`${name}/`))) {
      return yield* Effect.fail(invalid(targetAbsolute, "An authoring file target is occupied by a directory."));
    }
  }
  const removedFiles: Array<{ readonly name: string; readonly file: FolderFile }> = [];
  const writtenFiles: Array<{ readonly name: string; readonly prior: FolderFile | undefined; readonly writtenDigest: string }> = [];
  const createdDirectories: Array<string> = [];
  /** Collect files and nested directories inside a deleted directory only when every remaining entry is an ignored artifact. */
  const collectIgnoredArtifactTree = async (
    directoryAbsolute: string,
    insideIgnoredDir: boolean,
  ): Promise<{ readonly files: Array<string>; readonly directories: Array<string> } | undefined> => {
    let listed;
    try {
      listed = await readdir(directoryAbsolute, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && isMissingError(error)) return { files: [], directories: [] };
      throw error;
    }
    const filesToRemove: Array<string> = [];
    const dirsToRemove: Array<string> = [];
    for (const entry of listed) {
      if (entry.isSymbolicLink()) return undefined;
      const entryPath = join(directoryAbsolute, entry.name);
      if (entry.isFile()) {
        if (!insideIgnoredDir && !isIgnoredArtifact(entry.name, "regular")) return undefined;
        filesToRemove.push(entryPath);
      } else if (entry.isDirectory()) {
        const childIgnored = insideIgnoredDir || isIgnoredArtifact(entry.name, "directory");
        const nested = await collectIgnoredArtifactTree(entryPath, childIgnored);
        if (nested === undefined) return undefined;
        filesToRemove.push(...nested.files);
        dirsToRemove.push(...nested.directories, entryPath);
      } else {
        return undefined;
      }
    }
    return { files: filesToRemove, directories: dirsToRemove };
  };
  const pruneDirectory = (relativeDirectory: string, removeArtifacts: boolean) => Effect.gen(function*() {
    const directoryAbsolute = join(root, ...relativeDirectory.split("/"));
    if (removeArtifacts) {
      const cleanup = yield* Effect.tryPromise({
        try: () => collectIgnoredArtifactTree(directoryAbsolute, false),
        catch: (error) => invalid(directoryAbsolute, String(error)),
      });
      if (cleanup !== undefined) {
        for (const filePath of cleanup.files) {
          const artifactPath = yield* machine.normalizePath({ path: filePath });
          yield* machine.mutateWithinRoot({ root: anchor, path: artifactPath, mutation: { kind: "remove" } });
        }
        for (const dirPath of cleanup.directories) {
          const nestedDir = yield* machine.normalizePath({ path: dirPath });
          yield* machine.removeEmptyDirectory({ path: nestedDir }).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              /\b(?:ENOENT|ENOTEMPTY|EEXIST)\b/u.test(error.message) ? Effect.void : Effect.fail(error)
            ),
          );
        }
      }
    }
    const path = yield* machine.normalizePath({ path: directoryAbsolute });
    yield* machine.removeEmptyDirectory({ path }).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        /\b(?:ENOENT|ENOTEMPTY|EEXIST)\b/u.test(error.message) ? Effect.void : Effect.fail(error)
      ),
    );
  });
  const rollback = Effect.uninterruptible(Effect.gen(function*() {
    for (const written of [...writtenFiles].reverse()) {
      const path = yield* machine.normalizePath({ path: join(root, ...written.name.split("/")) }).pipe(Effect.option);
      if (path._tag === "None") continue;
      if (written.prior === undefined) {
        // Only delete a newly created file when the bytes on disk match what this batch wrote, never a competing writer's file.
        const currentBytes = yield* machine.readFile({ path: path.value, maximumBytes: maximumAuthoringBytes }).pipe(Effect.option);
        if (currentBytes._tag === "Some" && digest(currentBytes.value) === written.writtenDigest) {
          yield* machine.mutateWithinRoot({ root: anchor, path: path.value, mutation: { kind: "remove" } }).pipe(Effect.ignore);
        }
      } else {
        yield* machine.atomicWrite({
          path: path.value, content: written.prior.content, mode: written.prior.executable ? 0o700 : 0o600, noReplace: false,
        }).pipe(Effect.ignore);
      }
    }
    for (const directory of [...createdDirectories].reverse()) {
      const path = yield* machine.normalizePath({ path: join(root, ...directory.split("/")) }).pipe(Effect.option);
      if (path._tag === "Some") yield* machine.removeEmptyDirectory({ path: path.value }).pipe(Effect.ignore);
    }
    for (const removed of [...removedFiles].reverse()) {
      const parents = removed.name.split("/").slice(0, -1);
      for (let depth = 1; depth <= parents.length; depth++) {
        const parent = yield* machine.normalizePath({ path: join(root, ...parents.slice(0, depth)) }).pipe(Effect.option);
        if (parent._tag === "Some") yield* machine.ensureDirectory({ path: parent.value, mode: 0o700 }).pipe(Effect.ignore);
      }
      const path = yield* machine.normalizePath({ path: join(root, ...removed.name.split("/")) }).pipe(Effect.option);
      if (path._tag === "Some") {
        yield* machine.atomicWrite({
          path: path.value, content: removed.file.content, mode: removed.file.executable ? 0o700 : 0o600, noReplace: false,
        }).pipe(Effect.ignore);
      }
    }
  }));
  const applyMutations = Effect.gen(function*() {
    const directories = new Set<string>();
    for (const name of toDelete) {
      const prior = files.get(name)!;
      const path = yield* machine.normalizePath({ path: join(root, ...name.split("/")) });
      // Record before removing so a post-unlink directory flush failure still restores the file on rollback.
      yield* Effect.uninterruptibleMask((restore) => Effect.gen(function*() {
        removedFiles.push({ name, file: prior });
        yield* restore(machine.mutateWithinRoot({ root: anchor, path, mutation: { kind: "remove" } }));
      }));
      let parent = dirname(name);
      while (parent !== "." && parent !== "local") { directories.add(parent); parent = dirname(parent); }
    }
    for (const name of [...directories].sort((a, b) => b.length - a.length)) {
      if ([...candidate.keys()].some((path) => path.startsWith(`${name}/`))) continue;
      // Remove ignored metadata artifacts when pruning a deleted item subtree or a directory replaced by a file.
      const isItemSubdirectory = name.includes("/") && !name.startsWith("local/");
      const isLocalItemSubdirectory = name.startsWith("local/") && name.split("/").length >= 3;
      yield* pruneDirectory(name, candidate.has(name) || isItemSubdirectory || isLocalItemSubdirectory);
    }
    for (const [name, file] of toWrite) {
      const prior = files.get(name);
      const path = yield* machine.normalizePath({ path: join(root, ...name.split("/")) });
      const parents = name.split("/").slice(0, -1);
      for (let depth = 1; depth <= parents.length; depth++) {
        const parentRelative = parents.slice(0, depth).join("/");
        const parent = yield* machine.normalizePath({ path: join(root, ...parents.slice(0, depth)) });
        const exists = yield* Effect.tryPromise({
          try: () => lstatOptional(parent.absolute),
          catch: (error) => invalid(parent.absolute, String(error)),
        });
        if (exists !== undefined && !exists.isDirectory()) return yield* Effect.fail(invalid(parent.absolute, "An authoring parent must be a real directory."));
        if (exists === undefined) {
          yield* Effect.uninterruptibleMask((restore) => Effect.gen(function*() {
            createdDirectories.push(parentRelative);
            yield* restore(machine.ensureDirectory({ path: parent, mode: 0o700 }));
          }));
        }
      }
      // Record before writing so a file published before a parent-directory flush error is still rolled back;
      // new-file rollback verifies the written digest before removing so an EEXIST competing file is never deleted.
      const writtenDigest = digest(file.content);
      yield* Effect.uninterruptibleMask((restore) => Effect.gen(function*() {
        writtenFiles.push({ name, prior, writtenDigest });
        yield* restore(machine.atomicWrite({ path, content: file.content, mode: file.executable ? 0o700 : 0o600, noReplace: prior === undefined }));
      }));
    }
  });
  yield* applyMutations.pipe(Effect.onError(() => rollback));
  const scoped = scopedFiles(target, candidate);
  return changes.map(({ path }) => itemFrom(path, scoped));
});

export const writeAuthoringItems = Effect.fn("Authoring.writeItems")(
  writeAuthoringItemsLocked,
  (effect, target) => withRunLock(target.statePath, "author folder", effect),
);

const editAuthoringConfigLocked = Effect.fn("Authoring.editConfigLocked")(function*(target: AuthoringTarget, expectedDigest: string | null, edits: ReadonlyArray<AuthoringConfigEdit>, changes: ReadonlyArray<AuthoringChange> = []) {
  const path = target.scope === "canonical" ? "canonfig.jsonc" : "local.jsonc";
  const current = yield* readAuthoringItem(target, path);
  if (current.digest !== expectedDigest) return yield* Effect.fail(conflict(path));
  const content = yield* Effect.try({
    try: () => {
      let text = current.files[0] === undefined ? (target.scope === "canonical" ? '{\n  "version": 1,\n  "harnesses": []\n}\n' : "{}\n") : new TextDecoder("utf-8", { fatal: true }).decode(current.files[0].content);
      for (const edit of edits) {
        const first = edit.path[0];
        if (!Schema.is(Schema.String)(first) || (target.scope === "canonical" ? configurationKeys : localKeys)[first] !== true) throw invalid(path, "Only declared configuration keys can be edited.");
        text = applyEdits(text, modify(text, [...edit.path], edit.value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } }));
      }
      return new TextEncoder().encode(text);
    },
    catch: (error) => error instanceof AuthoringInvalid ? error : invalid(path, String(error)),
  });
  return yield* writeAuthoringItemsLocked(target, [...changes, { path, expectedDigest, files: [{ path, content, executable: false }] }]);
});

export const editAuthoringConfig = Effect.fn("Authoring.editConfig")(
  editAuthoringConfigLocked,
  (effect, target) => withRunLock(target.statePath, "author folder", effect),
);

export type LocalPreservationChange =
  | { readonly skill: string; readonly action: "add" | "remove" }
  | { readonly preserveMcp: boolean; readonly harnesses?: ReadonlyArray<TargetId> };

const readOrEditLocalPreservation = Effect.fn("Authoring.localPreservationBody")(function*(
  target: AuthoringTarget,
  change?: LocalPreservationChange,
) {
  const item = yield* readAuthoringItem(target, "local.jsonc");
  const config = item.files[0] === undefined ? {} : yield* Effect.try({
    try: () => decodeLocalConfig("local.jsonc", new TextDecoder().decode(item.files[0].content)),
    catch: (cause) => invalid("local.jsonc", String(cause)),
  });
  let excludeSkills = [...new Set(config.exclusions?.skills ?? [])].sort();
  const preserved = new Set(preservedMcpHarnesses(config.exclusions?.mcp));
  if (change !== undefined) {
    if ("skill" in change) {
      if (!keptLocalSkillName.test(change.skill)) return yield* Effect.fail(invalid("local.jsonc", "Invalid skill name: use lowercase letters, digits and hyphens, starting with a letter or digit."));
      const canonical = yield* readAuthoringItem({ ...target, scope: "canonical" }, "canonfig.jsonc");
      const shared = canonical.files[0] !== undefined && (yield* Effect.try({
        try: () => decodeFolderConfig("canonfig.jsonc", new TextDecoder().decode(canonical.files[0].content)).local?.appendLocal?.includes("skills"),
        catch: (cause) => invalid("canonfig.jsonc", String(cause)),
      }));
      if (!shared) return yield* Effect.fail(invalid("local.jsonc", 'Keeping skills local requires local.appendLocal to include "skills" on the Source first.'));
      excludeSkills = change.action === "add" ? [...new Set([...excludeSkills, change.skill])].sort() : excludeSkills.filter((name) => name !== change.skill);
    } else {
      for (const id of change.harnesses ?? TARGET_IDS) {
        if (change.preserveMcp) preserved.add(id);
        else preserved.delete(id);
      }
    }
    yield* editAuthoringConfigLocked(target, item.digest, "skill" in change
      ? [{ path: ["exclusions", "skills"], value: excludeSkills }]
      : [{ path: ["exclusions", "mcp"], value: preservedMcpConfig(preserved) }]);
  }
  return { excludeSkills, preserveMcp: preserved.size === TARGET_IDS.length, preservedMcpHarnesses: [...preserved].sort() };
});

/** Read and edit machine-local preservation through the same digest-checked path as the GUI. */
export const localPreservation = Effect.fn("Authoring.localPreservation")(function*(
  target: AuthoringTarget,
  change?: LocalPreservationChange,
) {
  if (change === undefined) return yield* readOrEditLocalPreservation(target);
  return yield* withRunLock(target.statePath, "author folder", readOrEditLocalPreservation(target, change));
});
