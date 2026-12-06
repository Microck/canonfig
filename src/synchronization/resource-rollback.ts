import { Effect, Schema } from "effect";
import { dirname, isAbsolute, posix, relative, win32 } from "node:path";

import { classifyAuthoredResourceId, ContentDigest, type ResourceId, type RunId } from "../domain/brand.ts";
import type { PublishedResource, VerificationInput } from "../domain/profile.ts";
import { checkTextWriteTransition, type PlannedAction } from "../domain/synchronization.ts";
import { composeTextFile, parseTextComposition, sourceTextIssue } from "../domain/text-composition.ts";
import { MachineFilesystemError, type MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { FilePermissionSnapshot, type FileIdentity, type MachinePath } from "../machine/machine-state.types.ts";
import { sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import type { SyncSchedule } from "../schedule/schedule-manager.types.ts";
import {
  configFailureDetail,
  editConfigText,
  getConfigPath,
  parseConfigDocument,
} from "./config-codec.ts";
import type { NpmArtifactRequest, NpmArtifactTransport } from "./npm-artifact.ts";
import {
  InvalidArtifactError,
  InvalidExecutionPlanError,
  MissingArtifactError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";
import type {
  DesiredResource,
  SynchronizationArtifact,
  SynchronizationExecutionLimits,
} from "./synchronization.types.ts";

export type StoredFile = typeof StoredFileSchema.Type;

const StoredFileSchema = Schema.Union([
  Schema.Struct({
    path: Schema.NonEmptyString,
    state: Schema.Literal("absent"),
  }),
  Schema.Struct({
    path: Schema.NonEmptyString,
    state: Schema.Literal("directory"),
    permissions: FilePermissionSnapshot,
  }),
  Schema.Struct({
    path: Schema.NonEmptyString,
    state: Schema.Literal("regular"),
    digest: ContentDigest,
    permissions: FilePermissionSnapshot,
  }),
  Schema.Struct({
    path: Schema.NonEmptyString,
    state: Schema.Literal("symlink"),
    target: Schema.NonEmptyString,
  }),
]);

/**
 * An ancestor directory of a target that did not exist when the snapshot was
 * taken. The write creates it; rollback removes it again, deepest first and
 * only while it is empty. A directory that existed before is never recorded,
 * so it is never removed.
 */
const CreatedParentSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  state: Schema.Literal("created-parent"),
});

const RollbackEntrySchema = Schema.Union([StoredFileSchema, CreatedParentSchema]);

/** Derived locally, never accepted as a path from persisted metadata. */
const backupFile = (reference: string, target: string): string =>
  `${reference}.${sha256Hex(target)}.bin`;

export interface RollbackMaterial {
  readonly reference: string;
  readonly stored: ReadonlyArray<StoredFile>;
  readonly restore: Effect.Effect<void, SynchronizationExecutionInputError | MachineStateError, MachineState>;
  /** Only the part of `restore` that removes the parents the write created. */
  readonly removeCreatedParents: Effect.Effect<void, MachineStateError, MachineState>;
}

export interface ResourceExecutionContext {
  readonly run: RunId;
  readonly action: PlannedAction;
  readonly resource: PublishedResource;
  readonly desired: DesiredResource;
  readonly verification: VerificationInput;
  readonly artifacts: ReadonlyMap<string, SynchronizationArtifact>;
  readonly limits: SynchronizationExecutionLimits;
  readonly previouslyHeldSecrets?: boolean | undefined;
  readonly previousSchedule?: SyncSchedule | undefined;
  /**
   * The default is the bounded HTTPS artifact transport. This optional seam
   * lets integration tests use a local HTTPS fixture without altering a
   * reviewed source or the production transport policy.
   */
  readonly npmArtifactTransport?: NpmArtifactTransport | undefined;
  readonly binaryArtifactRequest?: NpmArtifactRequest | undefined;
}

export interface PreparedResourceAction {
  readonly rollbackReference?: string | undefined;
  readonly execute: Effect.Effect<void, SynchronizationExecutionInputError | MachineStateError, MachineState>;
  readonly rollback?: Effect.Effect<
    void,
    SynchronizationExecutionInputError | MachineStateError,
    MachineState
  > | undefined;
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export const artifact = (
  artifacts: ReadonlyMap<string, SynchronizationArtifact>,
  digest: string,
): Effect.Effect<Uint8Array, MissingArtifactError | InvalidArtifactError> => {
  const value = artifacts.get(digest);
  if (value === undefined) return Effect.fail(new MissingArtifactError({ digest }));
  const observed = sha256BytesHex(value.content);
  if (observed !== digest) {
    return Effect.fail(new InvalidArtifactError({
      digest,
      message: `artifact content digest was ${observed}`,
    }));
  }
  return Effect.succeed(value.content);
};

export const readIfPresent = (
  path: MachinePath,
  maximumBytes: number,
  anchor?: MachinePath,
): Effect.Effect<Uint8Array | undefined, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    return yield* machine.readFile({ path, anchor, maximumBytes }).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        error.message.includes("ENOENT")
          ? Effect.succeed(undefined)
          : Effect.fail(error)
      ),
    );
  });

export const authoredResourceAnchor = (resourceId?: ResourceId) =>
  resourceId !== undefined && classifyAuthoredResourceId(resourceId) === "authored"
    ? Effect.gen(function*() {
      const machine = yield* MachineState;
      return (yield* machine.userDirectories()).home;
    })
    : Effect.succeed(undefined);

export const captureStoredFile = (
  path: MachinePath,
  maximumBytes?: number | undefined,
  anchor?: MachinePath,
): Effect.Effect<StoredFile, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const kind = yield* machine.inspectPath(path, anchor).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        error.message.includes("ENOENT") || error.message.includes("ENOTDIR")
          ? Effect.succeed(undefined)
          : Effect.fail(error)
      ),
    );
    if (kind === undefined) return { path: path.absolute, state: "absent" };
    if (kind.kind === "directory") {
      const permissions = yield* machine.snapshotPermissions(path, anchor);
      return { path: path.absolute, state: "directory", permissions };
    }
    if (kind.kind === "symlink") {
      const target = yield* machine.readSymlink(path, anchor);
      return { path: path.absolute, state: "symlink", target };
    }
    const digest = yield* machine.digestFile({ path, anchor, maximumBytes });
    const permissions = yield* machine.snapshotPermissions(path, anchor);
    return {
      path: path.absolute,
      state: "regular",
      digest: digest.value,
      permissions,
    };
  });

const restoreStoredFile = (
  entry: StoredFile,
  reference: string,
  {
    root, anchor, directoryPermissions = "restore", maximumBytes,
  }: {
    readonly root?: MachinePath | undefined;
    readonly anchor?: MachinePath | undefined;
    readonly directoryPermissions?: "restore" | "writable";
    readonly maximumBytes?: number;
  } = {},
): Effect.Effect<FileIdentity | void, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const path = yield* machine.normalizePath({ path: entry.path });
    if ((entry.state === "regular" || entry.state === "directory")
      && (path.platform === "windows") !== (entry.permissions.platform === "windows")) {
      return yield* new MachineFilesystemError({
        operation: "restore permissions",
        path: entry.path,
        message: "permission snapshot belongs to a different platform",
      });
    }
    const mutationRoot = root ?? anchor;
    switch (entry.state) {
      case "absent":
        if (root === undefined) {
          yield* machine.removeFile({ path, anchor });
        } else {
          // An absent child behind a missing/non-directory ancestor already
          // has no managed object to remove. Inspect ancestors from the root
          // down, never following a symlink into an unmanaged tree.
          for (const ancestor of ancestorsOf(path).filter((absolute) =>
            pathWithinMachineRoot(root, { platform: path.platform, absolute })
          ).reverse()) {
            const kind = yield* machine.inspectPath({ platform: path.platform, absolute: ancestor }, anchor).pipe(
              Effect.catchTag("MachineFilesystemError", (error) =>
                /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message)
                  ? Effect.succeed(undefined) : Effect.fail(error)),
            );
            if (kind?.kind !== "directory") return;
          }
          // The guarded remove handles both files and empty directories and
          // revalidates ancestry during mutation instead of following links.
          yield* machine.mutateWithinRoot({ root, anchor, path, mutation: { kind: "remove" } });
        }
        return;
      case "directory": {
        const policy = directoryPermissions === "writable"
          ? { mode: entry.permissions.mode | 0o700 }
          : { permissions: entry.permissions };
        if (mutationRoot === undefined) {
          const currentKind = yield* machine.inspectPath(path).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              error.message.includes("ENOENT")
                ? Effect.succeed(undefined)
                : Effect.fail(error)
            ),
          );
          if (currentKind !== undefined && currentKind.kind !== "directory") {
            yield* machine.removeFile({ path, anchor });
          }
          yield* machine.ensureDirectory({ path, mode: entry.permissions.mode | 0o700 });
          yield* machine.setPermissions({ path, ...policy });
        } else {
          return yield* machine.mutateWithinRoot({
            root: mutationRoot,
            anchor,
            path,
            mutation: { kind: "directory", ...policy },
          });
        }
        return;
      }
      case "regular": {
        const content = { file: backupFile(reference, entry.path), digest: entry.digest, maximumBytes };
        if (root === undefined) {
          yield* machine.atomicWrite({ path, content, anchor, createAnchoredParents: anchor !== undefined, permissions: entry.permissions });
        } else {
          yield* machine.mutateWithinRoot({
            root,
            anchor,
            path,
            mutation: { kind: "write", content, permissions: entry.permissions },
          });
        }
        return;
      }
      case "symlink": {
        if (mutationRoot === undefined) {
          yield* machine.replaceSymlink({ path, target: entry.target });
        } else {
          yield* machine.mutateWithinRoot({
            root: mutationRoot,
            anchor,
            path,
            mutation: { kind: "symlink", target: entry.target },
          });
        }
      }
    }
  });

export const normalizeRelative = (
  target: MachinePath,
  relative: string,
): Effect.Effect<MachinePath, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    if (
      relative.length === 0
      || relative.startsWith("/")
      || relative.startsWith("\\")
      || /^[A-Za-z]:/u.test(relative)
      || relative.split(/[\\/]/u).includes("..")
    ) {
      return yield* new InvalidExecutionPlanError({
        message: `mirror path must remain relative to its target: ${relative}`,
      });
    }
    const machine = yield* MachineState;
    return yield* machine.normalizePath({ path: relative, base: target });
  });

const sameMachinePath = (
  left: MachinePath,
  right: MachinePath,
): boolean =>
  left.platform === right.platform
  && (
    left.platform === "windows"
      ? left.absolute.toLowerCase() === right.absolute.toLowerCase()
      : left.absolute === right.absolute
  );

export const machinePathKey = (path: MachinePath): string =>
  `${path.platform}:${path.platform === "windows"
    ? path.absolute.toLowerCase()
    : path.absolute}`;

const pathWithinMachineRoot = (
  root: MachinePath,
  path: MachinePath,
): boolean => {
  if (root.platform !== path.platform) return false;
  const remainder = root.platform === "windows"
    ? win32.relative(root.absolute.toLowerCase(), path.absolute.toLowerCase())
    : relative(root.absolute, path.absolute);
  return remainder === ""
    || (
      !remainder.startsWith("..")
      && !win32.isAbsolute(remainder)
      && !isAbsolute(remainder)
    );
};

/**
 * Return the exact deterministic rollback path set. Directory mutations need
 * snapshots for every intermediate ancestor because a failed restart can
 * otherwise leave newly-created nested directories behind. Keep this
 * expansion shared by capture and recovery validation so the persisted
 * material cannot be rejected or accepted under a different path contract.
 */
export const rollbackPathSet = (
  paths: ReadonlyArray<MachinePath>,
  root?: MachinePath | undefined,
): Effect.Effect<
  ReadonlyArray<MachinePath>,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const normalizedRoot = root === undefined
      ? undefined
      : yield* machine.normalizePath({ path: root.absolute });
    const normalizedPaths = yield* Effect.forEach(
      paths,
      (path) => machine.normalizePath({ path: path.absolute }),
    );
    const pathsWithAncestors = new Map(
      normalizedPaths.map((path) => [machinePathKey(path), path] as const),
    );
    if (normalizedRoot !== undefined) {
      for (const path of normalizedPaths) {
        if (!pathWithinMachineRoot(normalizedRoot, path)) {
          return yield* new InvalidExecutionPlanError({
            message: `rollback path is outside managed root ${normalizedRoot.absolute}: ${path.absolute}`,
          });
        }
        if (sameMachinePath(path, normalizedRoot)) continue;
        let ancestor = path.platform === "windows"
          ? win32.dirname(path.absolute)
          : dirname(path.absolute);
        while (!sameMachinePath({ platform: normalizedRoot.platform, absolute: ancestor }, normalizedRoot)) {
          const candidate: MachinePath = {
            platform: normalizedRoot.platform,
            absolute: ancestor,
          };
          if (!pathWithinMachineRoot(normalizedRoot, candidate)) {
            return yield* new InvalidExecutionPlanError({
              message: `rollback ancestor is outside managed root ${normalizedRoot.absolute}: ${ancestor}`,
            });
          }
          const normalized = yield* machine.normalizePath({ path: ancestor });
          if (!pathWithinMachineRoot(normalizedRoot, normalized)) {
            return yield* new InvalidExecutionPlanError({
              message: `rollback ancestor is outside managed root ${normalizedRoot.absolute}: ${normalized.absolute}`,
            });
          }
          pathsWithAncestors.set(machinePathKey(normalized), normalized);
          const parent = normalized.platform === "windows"
            ? win32.dirname(normalized.absolute)
            : dirname(normalized.absolute);
          if (parent === normalized.absolute) {
            return yield* new InvalidExecutionPlanError({
              message: `rollback path ancestry did not reach managed root ${normalizedRoot.absolute}`,
            });
          }
          ancestor = parent;
        }
      }
    }
    return [...pathsWithAncestors.values()].sort((left, right) =>
      left.platform.localeCompare(right.platform)
      || left.absolute.localeCompare(right.absolute)
    );
  });

export const deepestPathFirst = <Value>(
  entries: ReadonlyArray<Value>,
  pathOf: (entry: Value) => string,
): ReadonlyArray<Value> =>
  entries
    .map((value) => {
      const path = pathOf(value);
      return { value, path, depth: path.split(/[\\/]/u).length };
    })
    .sort((left, right) =>
      right.depth - left.depth
      || right.path.length - left.path.length
      || left.path.localeCompare(right.path)
    )
    .map(({ value }) => value);

type CreatedParent = typeof CreatedParentSchema.Type;

const parentOf = (path: MachinePath): MachinePath => ({
  platform: path.platform,
  absolute: path.platform === "windows" ? win32.dirname(path.absolute) : dirname(path.absolute),
});

/** Every proper ancestor of a path, nearest first, as plain path text. */
const ancestorsOf = (path: MachinePath): ReadonlyArray<string> => {
  const ancestors: Array<string> = [];
  for (let current = path, parent = parentOf(path); parent.absolute !== current.absolute;
    current = parent, parent = parentOf(parent)) {
    ancestors.push(parent.absolute);
  }
  return ancestors;
};

/**
 * The paths an action creates parents for: its managed root, whose own
 * ancestors the root snapshot does not cover, or each unrooted target.
 */
const outermostTargets = (
  paths: ReadonlyArray<MachinePath>,
  root: MachinePath | undefined,
): ReadonlyArray<MachinePath> => root === undefined ? paths : [root];

/**
 * Ancestors of the outermost targets that do not exist yet. Writing a target
 * creates them, so rollback must remove them again. The walk stops at the
 * first ancestor that exists in any form: that one and everything above it
 * belonged to the machine before the run.
 */
const missingAncestors = (
  targets: ReadonlyArray<MachinePath>,
  anchor?: MachinePath,
): Effect.Effect<ReadonlyArray<CreatedParent>, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const missing = new Map<string, CreatedParent>();
    for (const target of targets) {
      for (let ancestor = parentOf(target); ; ancestor = parentOf(ancestor)) {
        if (anchor !== undefined && sameMachinePath(ancestor, anchor)) break;
        if (missing.has(machinePathKey(ancestor))) break;
        const present = yield* machine.inspectPath(ancestor, anchor).pipe(
          Effect.as(true),
          Effect.catchTag("MachineFilesystemError", (error) =>
            error.message.includes("ENOENT")
              ? Effect.succeed(false)
              // ENOTDIR: something above is not a directory, so the write
              // cannot create this one either.
              : error.message.includes("ENOTDIR")
              ? Effect.succeed(true)
              : Effect.fail(error)
          ),
        );
        if (present) break;
        missing.set(machinePathKey(ancestor), { path: ancestor.absolute, state: "created-parent" });
        if (parentOf(ancestor).absolute === ancestor.absolute) break;
      }
    }
    return deepestPathFirst([...missing.values()], (parent) => parent.path);
  });

/**
 * Remove the parents a write created, deepest first. A parent that holds
 * anything but Canonfig's own temporary entries, or that is no longer a plain
 * directory, is kept along with everything above it. After a crash, an
 * interrupted parent publication can also leave its staging directory in the
 * nearest pre-existing ancestor; recovery removes that one too.
 */
const removeCreatedParents = (
  parents: ReadonlyArray<CreatedParent>,
  afterCrash: boolean,
  anchor?: MachinePath,
): Effect.Effect<void, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    if (parents.length === 0) return;
    const machine = yield* MachineState;
    const deepest = deepestPathFirst(parents, (parent) => parent.path);
    for (const parent of deepest) {
      const path = yield* machine.normalizePath({ path: parent.path });
      const kind = yield* machine.inspectPath(path, anchor).pipe(
        Effect.map((object) => object.kind),
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? Effect.succeed(undefined) : Effect.fail(error)
        ),
      );
      if (kind === undefined) continue;
      if (kind !== "directory") return;
      yield* machine.removeTemporaryEntries({ directory: path, anchor, recursive: false });
      const removed = yield* machine.removeEmptyDirectory({ path, anchor }).pipe(
        Effect.as(true),
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOTEMPTY|EEXIST)\b/u.test(error.message)
            ? Effect.succeed(false)
            : /\bENOENT\b/u.test(error.message)
            ? Effect.succeed(true)
            : Effect.fail(error)
        ),
      );
      if (!removed) return;
    }
    if (afterCrash) {
      const outermost = yield* machine.normalizePath({ path: deepest.at(-1)!.path });
      yield* machine.removeTemporaryEntries({ directory: parentOf(outermost), anchor, recursive: false });
    }
  });

type StoredDirectory = Extract<StoredFile, { readonly state: "directory" }>;

/**
 * Restore a managed tree while its directories are still writable. Exact
 * captured modes are applied from the leaves upward only after every child
 * object is back in place, with the root mode applied last.
 */
const restoreStoredFiles = (
  stored: ReadonlyArray<StoredFile>,
  reference: string,
  root?: MachinePath | undefined,
  anchor?: MachinePath,
): Effect.Effect<void, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const deepestEntries = deepestPathFirst(stored, (file) => file.path);
    if (root === undefined) {
      for (const entry of deepestEntries) {
        yield* restoreStoredFile(entry, reference, { anchor });
      }
      return;
    }

    const machine = yield* MachineState;
    const rootEntry = stored.find((entry) => entry.path === root.absolute);
    const rootState = rootEntry?.state;
    const directories = stored.filter(
      (entry): entry is StoredDirectory => entry.state === "directory",
    );
    const deepestDirectories = deepestPathFirst(directories, (entry) => entry.path);
    const rootDirectory = directories.find((entry) => entry.path === root.absolute);
    if (rootEntry !== undefined && rootState !== "absent" && rootState !== "directory") {
      for (const entry of deepestEntries) {
        if (entry === rootEntry) continue;
        yield* restoreStoredFile(entry, reference, { root, anchor });
      }
      yield* restoreStoredFile(rootEntry, reference, { anchor });
      return;
    }

    let rootIdentity: FileIdentity | undefined;
    if (rootDirectory !== undefined) {
      const prepared = yield* restoreStoredFile(rootDirectory, reference, { anchor, directoryPermissions: "writable" });
      if (prepared) rootIdentity = prepared;
    } else {
      const currentKind = yield* machine.inspectPath(root, anchor).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          error.message.includes("ENOENT")
            ? Effect.succeed(undefined)
            : Effect.fail(error)
        ),
      );
      // The captured state says the whole tree was absent, and it still is.
      // Restoring entries inside it would be restoring them to absent, and
      // every one of those goes through the managed root, which is opened with
      // O_DIRECTORY: that threw ENOENT and left `canonfig recover` failing on
      // repeat with the run still open, so the follower was stuck until the
      // operator created the directory by hand.
      if (currentKind === undefined && rootState === "absent") return;
      if (currentKind?.kind === "directory") {
        yield* machine.setPermissions({ path: root, anchor, identity: currentKind.identity, mode: 0o700 });
      }
    }

    const nestedIdentities = new Map<string, FileIdentity>();
    for (const directory of [...deepestDirectories].reverse()) {
      if (directory === rootEntry) continue;
      const identity = yield* restoreStoredFile(directory, reference, { root, anchor, directoryPermissions: "writable" });
      if (identity) nestedIdentities.set(directory.path, identity);
    }

    for (const entry of deepestEntries) {
      if (entry === rootEntry || entry.state === "directory") continue;
      yield* restoreStoredFile(entry, reference, { root, anchor });
    }

    for (const directory of deepestDirectories) {
      if (directory === rootEntry) continue;
      if (anchor === undefined) {
        yield* restoreStoredFile(directory, reference, { root });
      } else {
        const path = yield* machine.normalizePath({ path: directory.path });
        const identity = nestedIdentities.get(directory.path);
        if (identity === undefined) {
          return yield* new MachineFilesystemError({
            path: directory.path, operation: "restore permissions", message: "the prepared directory has no confirmed identity",
          });
        }
        yield* machine.setPermissions({ path, anchor, identity, permissions: directory.permissions });
      }
    }
    if (rootDirectory !== undefined) {
      yield* machine.setPermissions({ path: root, anchor, identity: rootIdentity, permissions: rootDirectory.permissions });
    } else if (rootEntry !== undefined && rootState === "absent") {
      yield* machine.removeEmptyDirectory({ path: root, anchor }).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          error.message.includes("ENOENT") ? Effect.void : Effect.fail(error)
        ),
      );
    }
  });

/**
 * Whether an action writes a marked Source section into a text file. A
 * directory under `append-local` is an ordinary mirror of Canonfig's entries.
 */
const composesText = (context: ResourceExecutionContext): boolean =>
  context.resource.kind === "file"
  && (context.action.detail.kind === "write-file"
    ? context.action.detail.textTransition.kind !== "whole-file"
    : context.resource.policy === "append-local");

export const captureRollback = (
  context: ResourceExecutionContext,
  paths: ReadonlyArray<MachinePath>,
  root?: MachinePath | undefined,
): Effect.Effect<
  RollbackMaterial,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories();
    const anchor = classifyAuthoredResourceId(context.resource.id) === "authored" ? directories.home : undefined;
    const rollbackDirectory = yield* machine.normalizePath({
      path: `canonfig/rollback/${context.run}`,
      base: directories.cache,
    });
    yield* machine.ensureDirectory({ path: rollbackDirectory });
    const rollbackPath = yield* machine.normalizePath({
      path: `${sha256Hex(context.action.id)}.json`,
      base: rollbackDirectory,
    });
    const pathsWithAncestors = yield* rollbackPathSet(paths, root);
    const rootKind = root === undefined
      ? undefined
      : yield* machine.inspectPath(root, anchor).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          error.message.includes("ENOENT")
            ? Effect.succeed(undefined)
            : Effect.fail(error)
        ),
      );
    const stored = yield* Effect.forEach(
      pathsWithAncestors,
      (path) =>
        root !== undefined
          && rootKind !== undefined
          && rootKind.kind !== "directory"
          && !sameMachinePath(path, root)
          ? Effect.succeed({ path: path.absolute, state: "absent" } as const)
          : Effect.gen(function*() {
            const appendLocalTarget = composesText(context)
              && paths.some((target) => sameMachinePath(target, path));
            const maximumBytes = appendLocalTarget ? context.limits.maximumFileBytes : undefined;
            const entry = yield* captureStoredFile(path, maximumBytes, anchor);
            const detail = context.action.detail;
            if (appendLocalTarget && detail.kind === "write-file" && detail.textTransition.kind === "adopt-local"
              && (entry.state !== "regular" || entry.digest !== detail.textTransition.retainedDigest)) {
              return yield* new InvalidExecutionPlanError({
                message: `First-adoption local text changed after planning: ${path.absolute}. Replan and review synchronization.`,
              });
            }
            if (entry.state === "regular") {
              const backup = yield* machine.normalizePath({ path: backupFile(rollbackPath.absolute, entry.path) });
              yield* machine.atomicWrite({
                path: backup,
                content: { file: entry.path, anchor: anchor?.absolute, digest: entry.digest, maximumBytes },
                mode: 0o600,
              });
            }
            return entry;
          }),
    );
    const createdParents = yield* missingAncestors(outermostTargets(paths, root), anchor);
    yield* machine.atomicWrite({
      path: rollbackPath,
      content: encoder.encode(JSON.stringify([...stored, ...createdParents])),
    });
    const removeParents = removeCreatedParents(createdParents, false, anchor);
    const restore = (composesText(context)
      ? restoreAppendLocal(context, stored, rollbackPath.absolute)
      : restoreStoredFiles(stored, rollbackPath.absolute, root, anchor)
    ).pipe(Effect.andThen(removeParents));
    return {
      reference: rollbackPath.absolute,
      stored,
      restore,
      removeCreatedParents: removeParents,
    };
  });

const rollbackPaths = (
  context: ResourceExecutionContext,
): Effect.Effect<
  ReadonlyArray<MachinePath>,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const detail = context.action.detail;
    switch (detail.kind) {
      case "write-file":
      case "write-config":
        return [yield* targetPath(detail.target)];
      case "mirror-directory": {
        const root = yield* targetPath(detail.target);
        const declaredDirectories = context.desired.kind === "directory"
            || context.desired.kind === "skill"
          ? (context.desired.directories ?? []).map((directory) => directory.path)
          : [];
        const descendants = yield* Effect.forEach(
          [...new Set([...detail.adds, ...detail.removes, ...declaredDirectories])],
          (path) => normalizeRelative(root, path),
        );
        return yield* rollbackPathSet([root, ...descendants], root);
      }
      case "remove-resource": {
        if (context.resource.kind === "directory" || context.resource.kind === "skill") {
          const root = yield* targetPath(detail.target);
          const descendants = yield* Effect.forEach(
            detail.paths,
            (path) => normalizeRelative(root, path),
          );
          return yield* rollbackPathSet([root, ...descendants], root);
        }
        if (context.resource.kind === "file" || context.resource.kind === "config") {
          return [yield* targetPath(detail.target)];
        }
        return [];
      }
      default:
        return [];
    }
  });

/**
 * Load a persisted, owned-file rollback snapshot. Both the reference and
 * every stored target are re-derived from the immutable action before use.
 */
const loadRollbackMaterial = (
  context: ResourceExecutionContext,
  reference: string,
): Effect.Effect<
  {
    readonly stored: ReadonlyArray<StoredFile>;
    readonly createdParents: ReadonlyArray<CreatedParent>;
    readonly root: MachinePath | undefined;
  },
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories();
    const rollbackDirectory = yield* machine.normalizePath({
      path: `canonfig/rollback/${context.run}`,
      base: directories.cache,
    });
    const expectedReference = yield* machine.normalizePath({
      path: `${sha256Hex(context.action.id)}.json`,
      base: rollbackDirectory,
    });
    const actualReference = yield* machine.normalizePath({ path: reference });
    if (actualReference.absolute !== expectedReference.absolute) {
      return yield* new InvalidExecutionPlanError({
        message: `rollback reference does not belong to action ${context.action.id}`,
      });
    }
    const expectedPaths = yield* rollbackPaths(context);
    const root = context.action.detail.kind === "mirror-directory"
      || (
        context.action.detail.kind === "remove-resource"
        && (context.resource.kind === "directory" || context.resource.kind === "skill")
      )
      ? yield* targetPath(context.action.detail.target)
      : undefined;
    // A created parent can only be an ancestor of the root or of an unrooted
    // target; anything else in the material is not this action's to remove.
    const allowedParents = new Set(
      outermostTargets(expectedPaths, root).flatMap(ancestorsOf),
    );
    // Only metadata is inline. Allow escaped paths and native symlink text,
    // independently of the size of any regular-file preimage.
    const maximumBytes = [...allowedParents].reduce(
      (total, path) => total + Buffer.byteLength(JSON.stringify(path)) + 64,
      expectedPaths.reduce((total, path) => total
        + Buffer.byteLength(JSON.stringify(path.absolute)) + 256 * 1024, 2),
    );
    if (!Number.isSafeInteger(maximumBytes)) {
      return yield* new InvalidExecutionPlanError({
        message: `rollback material is too large for action ${context.action.id}`,
      });
    }
    const bytes = yield* machine.readFile({
      path: actualReference,
      maximumBytes,
    });
    const entries = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Array(RollbackEntrySchema)),
    )(decoder.decode(bytes)).pipe(
      Effect.mapError((error) =>
        new InvalidExecutionPlanError({
          message: `invalid rollback material for action ${context.action.id}: ${String(error)}. Recover old-format runs with the CLI that created them before upgrading.`,
        })
      ),
    );
    const stored = entries.filter((entry): entry is StoredFile => entry.state !== "created-parent");
    const createdParents = entries.filter((entry): entry is CreatedParent => entry.state === "created-parent");
    const allowed = new Set(expectedPaths.map((path) => path.absolute));
    if (
      stored.length !== allowed.size
      || stored.some((entry) => !allowed.has(entry.path))
      || new Set(stored.map((entry) => entry.path)).size !== stored.length
      || createdParents.some((entry) => !allowedParents.has(entry.path))
      || new Set(createdParents.map((entry) => entry.path)).size !== createdParents.length
    ) {
      return yield* new InvalidExecutionPlanError({
        message: `rollback material targets do not match action ${context.action.id}`,
      });
    }
    return { stored, createdParents, root };
  });

/** Restore a persisted, owned-file rollback snapshot. Recovery restores through here, so an authored target's ancestry is checked first. */
export const restoreRollbackReference = (
  context: ResourceExecutionContext,
  reference: string,
): Effect.Effect<
  void,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> => {
  const restore = Effect.gen(function*() {
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const { stored, createdParents, root } = yield* loadRollbackMaterial(context, reference);
    if (composesText(context)) {
      yield* restoreAppendLocal(context, stored, reference);
    } else {
      yield* restoreStoredFiles(stored, reference, root, anchor);
    }
    yield* removeCreatedParents(createdParents, true, anchor);
  });
  const guard = authoredTargetGuard(context);
  return guard === undefined ? restore : guard.pipe(Effect.andThen(restore));
};

/** What one action leaves at one path. `undefined` means it leaves it as it was. */
type IntendedState =
  | { readonly state: "absent" }
  | { readonly state: "directory" }
  | { readonly state: "regular"; readonly digest: string }
  | { readonly state: "symlink"; readonly target: string };

const sameContent = (current: StoredFile, expected: StoredFile | IntendedState): boolean => {
  switch (expected.state) {
    case "absent":
    case "directory":
      return current.state === expected.state;
    case "regular":
      return current.state === "regular" && current.digest === expected.digest;
    case "symlink":
      return current.state === "symlink" && current.target === expected.target;
  }
};

/** The pre-run bytes of a regular snapshot entry, checked against its digest. */
const snapshotBytes = (
  context: ResourceExecutionContext,
  entry: StoredFile,
  reference: string,
): Effect.Effect<Uint8Array | undefined, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    if (entry.state !== "regular") return undefined;
    const machine = yield* MachineState;
    const bytes = yield* machine.readFile({
      path: yield* targetPath(backupFile(reference, entry.path)),
      maximumBytes: context.limits.maximumFileBytes,
    });
    if (sha256BytesHex(bytes) !== entry.digest) {
      return yield* new InvalidExecutionPlanError({
        message: `rollback backup digest mismatch: ${entry.path}`,
      });
    }
    return bytes;
  });

const regularState = (content: Uint8Array | undefined): IntendedState =>
  content === undefined
    ? { state: "absent" }
    : { state: "regular", digest: sha256BytesHex(content) };

/**
 * The state this action writes at each snapshot path, derived from the plan
 * and the pre-run snapshot exactly as the action itself derives it.
 */
const intendedMirrorStates = (
  detail: Extract<PlannedAction["detail"], { readonly kind: "mirror-directory" }>,
  desired: DesiredResource,
  stored: ReadonlyArray<StoredFile>,
  root: MachinePath | undefined,
): Effect.Effect<
  ReadonlyMap<string, IntendedState>,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const intended = new Map<string, IntendedState>();
    if (root === undefined || (desired.kind !== "directory" && desired.kind !== "skill")) {
      return intended;
    }
    const files = new Map(desired.files.map((file) => [file.path, file] as const));
    const declaredDirectories = new Set((desired.directories ?? []).map((entry) => entry.path));
    const adds = new Set(detail.adds);
    const relativeByPath = new Map<string, string>();
    for (const relative of new Set([...detail.adds, ...detail.removes, ...declaredDirectories])) {
      relativeByPath.set((yield* normalizeRelative(root, relative)).absolute, relative);
    }
    for (const entry of stored) {
      const relative = relativeByPath.get(entry.path);
      const file = relative === undefined ? undefined : files.get(relative);
      intended.set(
        entry.path,
        relative === undefined || declaredDirectories.has(relative)
          // The root and every ancestor of a mutated path end as directories.
          ? { state: "directory" }
          : adds.has(relative) && file !== undefined
          ? file.symlinkTo === undefined
            ? { state: "regular", digest: file.digest }
            : { state: "symlink", target: file.symlinkTo }
          : adds.has(relative)
          ? { state: "directory" }
          : { state: "absent" },
      );
    }
    return intended;
  });

const intendedRemovalStates = (
  context: ResourceExecutionContext,
  detail: Extract<PlannedAction["detail"], { readonly kind: "remove-resource" }>,
  single: StoredFile | undefined,
  root: MachinePath | undefined,
  reference: string,
): Effect.Effect<
  ReadonlyMap<string, IntendedState>,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const intended = new Map<string, IntendedState>();
    if (context.resource.kind === "directory" || context.resource.kind === "skill") {
      if (root === undefined) return intended;
      for (const relative of detail.paths) {
        intended.set((yield* normalizeRelative(root, relative)).absolute, { state: "absent" });
      }
      return intended;
    }
    if (single === undefined) return intended;
    if (context.resource.kind === "config" && context.resource.policy !== "replace") {
      if (context.desired.kind !== "config") return intended;
      const before = yield* snapshotBytes(context, single, reference);
      intended.set(
        single.path,
        before === undefined
          ? { state: "absent" }
          : regularState(yield* configRemovalContent(
            context.desired,
            detail.target,
            detail.keys,
            before,
            context.previouslyHeldSecrets,
          )),
      );
      return intended;
    }
    intended.set(single.path, { state: "absent" });
    return intended;
  });

const intendedStates = (
  context: ResourceExecutionContext,
  stored: ReadonlyArray<StoredFile>,
  root: MachinePath | undefined,
  reference: string,
): Effect.Effect<
  ReadonlyMap<string, IntendedState>,
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> =>
  Effect.gen(function*() {
    const detail = context.action.detail;
    const desired = context.desired;
    const single = stored[0];
    const intended = new Map<string, IntendedState>();
    if (composesText(context)) {
      const before = yield* textSnapshot(stored);
      const { content } = yield* appendLocalOutput(context, before, reference);
      intended.set(before.path, regularState(content));
      return intended;
    }
    switch (detail.kind) {
      case "write-file":
        if (single !== undefined) {
          intended.set(
            single.path,
            desired.kind === "file" && desired.symlinkTo !== undefined
              ? { state: "symlink", target: desired.symlinkTo }
              : { state: "regular", digest: detail.digest },
          );
        }
        return intended;
      case "write-config":
        if (single !== undefined && desired.kind === "config") {
          intended.set(single.path, regularState(yield* configMergeContent(
            context,
            desired,
            detail.target,
            detail.keys,
            detail.removes ?? [],
            yield* snapshotBytes(context, single, reference),
          )));
        }
        return intended;
      case "mirror-directory":
        return yield* intendedMirrorStates(detail, desired, stored, root);
      case "remove-resource":
        return yield* intendedRemovalStates(context, detail, single, root, reference);
      default:
        return intended;
    }
  });

/**
 * Targets of an interrupted action whose current content matches neither the
 * pre-run snapshot nor what the action writes. Something changed them after
 * the interruption; restoring the snapshot or re-running the action would
 * destroy that change, so recovery must stop instead.
 */
export type RollbackProjection = Map<string, StoredFile>;

export const rollbackPreimages = (context: ResourceExecutionContext, reference: string) => Effect.gen(function*() {
  const { stored } = yield* loadRollbackMaterial(context, reference);
  const result: RollbackProjection = new Map();
  for (const entry of stored) result.set(machinePathKey(yield* targetPath(entry.path)), entry);
  return result;
});

export const inspectRollbackTargets = (
  context: ResourceExecutionContext,
  reference: string,
  laterPreimages: RollbackProjection,
  restoredPreimages?: ReadonlyMap<string, StoredFile>,
): Effect.Effect<
  { readonly edited: ReadonlyArray<string>; readonly successorWrites: boolean },
  SynchronizationExecutionInputError | MachineStateError,
  MachineState
> => Effect.gen(function*() {
  const guard = authoredTargetGuard(context);
  if (guard !== undefined) yield* guard;
  const anchor = yield* authoredResourceAnchor(context.resource.id);
  const { stored, root } = yield* loadRollbackMaterial(context, reference);
  const intended = yield* intendedStates(context, stored, root, reference);
  const edited: Array<string> = [];
  const unprojectedPreimages: Array<string> = [];
  const preimages: RollbackProjection = new Map();
  let successorWrites = false;
  for (const entry of stored) {
    const path = yield* targetPath(entry.path);
    const key = machinePathKey(path);
    preimages.set(key, entry);
    const current = yield* captureStoredFile(path, undefined, anchor);
    const after = intended.get(entry.path);
    // Only retired removals can be followed by an overlapping active resource.
    // Validate successors first, then inspect the removal as if those writes
    // were undone. No disk mutation occurs during this all-or-nothing check.
    const projected = context.action.detail.kind === "remove-resource"
      ? laterPreimages.get(key) : undefined;
    const observed = projected ?? current;
    const restored = restoredPreimages?.get(key);
    if (!sameContent(observed, entry) && (after === undefined || !sameContent(observed, after))
      && (restored === undefined || !sameContent(current, restored))) {
      edited.push(entry.path);
    }
    if (context.action.detail.kind === "remove-resource" && after !== undefined && !sameContent(current, after)) {
      if (projected !== undefined) successorWrites = true;
      else unprojectedPreimages.push(entry.path);
    }
  }
  // Never re-delete successor data to repair a separately restored old path.
  if (successorWrites) edited.push(...unprojectedPreimages);
  if (edited.length === 0) for (const [key, entry] of preimages) laterPreimages.set(key, entry);
  return { edited, successorWrites };
});

export const targetPath = (
  target: string,
): Effect.Effect<MachinePath, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    return yield* machine.normalizePath({ path: target });
  });

export type StoredTextFile = Extract<StoredFile, { readonly state: "absent" | "regular" }>;

export const textSnapshot = (stored: ReadonlyArray<StoredFile>): Effect.Effect<StoredTextFile, InvalidExecutionPlanError> => {
  const entry = stored[0];
  return stored.length === 1 && entry !== undefined
    && (entry.state === "absent" || entry.state === "regular")
    ? Effect.succeed(entry)
    : Effect.fail(new InvalidExecutionPlanError({ message: "append-local requires a regular text file" }));
};

/** Derive the post-write bytes from the very snapshot kept for rollback. */
export const appendLocalOutput = (
  context: ResourceExecutionContext,
  before: StoredTextFile,
  reference: string,
): Effect.Effect<{ readonly content: Uint8Array | undefined; readonly mode: number }, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const desired = context.desired;
    const leaving = context.action.detail.kind === "write-file" && context.action.detail.textTransition.kind === "leave-section";
    if (desired.kind !== "file" || desired.symlinkTo !== undefined || (!leaving && (desired.executable
      || ((desired.mode ?? 0) & 0o111) !== 0))) {
      return yield* new InvalidExecutionPlanError({ message: "append-local requires a non-executable regular text file" });
    }
    const machine = yield* MachineState;
    const bytesBefore = before.state === "absent" ? undefined : yield* machine.readFile({
      path: yield* targetPath(backupFile(reference, before.path)),
      maximumBytes: context.limits.maximumFileBytes,
    });
    if (before.state === "regular" && bytesBefore !== undefined && sha256BytesHex(bytesBefore) !== before.digest) {
      return yield* new InvalidExecutionPlanError({ message: `rollback backup digest mismatch: ${before.path}` });
    }
    const current = bytesBefore === undefined ? undefined : yield* Effect.try({
      try: () => parseTextComposition(bytesBefore),
      catch: (error) => new InvalidExecutionPlanError({ message: `cannot compose ${before.path}: ${String(error)}` }),
    });
    const mode = context.action.detail.kind === "remove-resource" && before.state === "regular"
      ? before.permissions.mode : desired.mode ?? 0o600;
    if (context.action.detail.kind === "remove-resource") {
      if (current === undefined) return { content: undefined, mode };
      if (current.kind !== "managed" || sha256Hex(current.source) !== desired.digest) {
        return yield* new InvalidExecutionPlanError({ message: `Source text changed before removal: ${before.path}. Replan synchronization.` });
      }
      // Taking out Canonfig's section leaves exactly the machine's text. When
      // there is none (Canonfig created the file, and nothing was added after
      // its section), no file remains either: an empty leftover would be
      // Canonfig's, not the machine's.
      return { content: current.local.length === 0 ? undefined : encoder.encode(current.local), mode };
    }
    const detail = context.action.detail;
    if (detail.kind !== "write-file") {
      return yield* new InvalidExecutionPlanError({ message: "append-local requires a write-file or removal action" });
    }
    const transition = detail.textTransition;
    yield* Effect.try({
      try: () => checkTextWriteTransition(transition, current === undefined ? { kind: "absent" }
        : current.kind === "managed"
        ? { kind: "managed", digest: before.state === "regular" ? before.digest : "", sourceDigest: sha256Hex(current.source), hasLocal: current.local.length > 0 }
        : { kind: "unmanaged", digest: before.state === "regular" ? before.digest : "" }, desired.digest),
      catch: (error) => new InvalidExecutionPlanError({ message: `${String(error)}: ${before.path}` }),
    });
    if (transition.kind === "whole-file") {
      return yield* new InvalidExecutionPlanError({ message: "whole-file writes cannot compose a Source section" });
    }
    if (transition.kind === "leave-section") {
      return { content: yield* artifact(context.artifacts, desired.digest), mode };
    }
    const bytes = yield* artifact(context.artifacts, desired.digest);
    const source = yield* Effect.try({
      try: () => {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        const issue = sourceTextIssue(text);
        if (issue !== undefined) throw new Error(issue);
        return text;
      },
      catch: (error) => new InvalidArtifactError({ digest: desired.digest, message: String(error) }),
    });
    const content = composeTextFile(source, transition.kind === "convert-whole" ? undefined : current);
    if (content.byteLength > context.limits.maximumFileBytes) {
      return yield* new InvalidExecutionPlanError({ message: `composed text exceeds the ${context.limits.maximumFileBytes}-byte file limit: ${before.path}` });
    }
    return { content, mode };
  });

export const sameTextSnapshot = (left: StoredFile, right: StoredTextFile): boolean =>
  left.state === "absent" && right.state === "absent"
    || left.state === "regular" && right.state === "regular"
      && left.digest === right.digest && left.permissions.mode === right.permissions.mode
      && (left.permissions.platform !== "windows"
        ? right.permissions.platform !== "windows"
        : right.permissions.platform === "windows"
          && left.permissions.securityDescriptor === right.permissions.securityDescriptor);

/** Refuse links and special objects before any file read, including recovery. */
export const inspectTextTarget = (path: MachinePath, anchor?: MachinePath) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const kind = yield* machine.inspectPath(path, anchor).pipe(
    Effect.catchTag("MachineFilesystemError", (error) => error.message.includes("ENOENT")
      ? Effect.succeed(undefined) : Effect.fail(error)),
  );
  if (kind !== undefined && kind.kind !== "regular") {
    return yield* new InvalidExecutionPlanError({ message: `append-local target is not a regular file: ${path.absolute}` });
  }
});

/**
 * A full backup is evidence, not permission to overwrite later local edits.
 * Recovery accepts only the exact pre- or post-write state of this action.
 */
const restoreAppendLocal = (context: ResourceExecutionContext, stored: ReadonlyArray<StoredFile>, reference: string) =>
  Effect.gen(function*() {
    const before = yield* textSnapshot(stored);
    const path = yield* targetPath(before.path);
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    yield* inspectTextTarget(path, anchor);
    const current = yield* captureStoredFile(path, context.limits.maximumFileBytes, anchor);
    if (sameTextSnapshot(current, before)) return;
    const { content, mode } = yield* appendLocalOutput(context, before, reference);
    // The intended write has a portable mode, not the preimage's native ACL.
    const matchesAfter = content === undefined ? current.state === "absent"
      : current.state === "regular" && current.digest === sha256BytesHex(content)
        && current.permissions.mode === mode;
    if (!matchesAfter) {
      return yield* new InvalidExecutionPlanError({ message: `append-local target changed after the action: ${before.path}. Inspect the retained rollback backup before recovering.` });
    }
    yield* restoreStoredFile(before, reference, { anchor, maximumBytes: context.limits.maximumFileBytes });
  });

export type DesiredConfigResource = Extract<DesiredResource, { readonly kind: "config" }>;

/**
 * The bytes a merge-policy key removal leaves in a config target, given its
 * bytes before the removal. Only the owned keys are cut from the text; the
 * rest of the file keeps its comments and layout.
 */
export const configRemovalContent = (
  config: DesiredConfigResource,
  target: string,
  keys: ReadonlyArray<string>,
  currentBytes: Uint8Array,
  previouslyHeldSecrets?: boolean,
): Effect.Effect<Uint8Array, SynchronizationExecutionInputError> =>
  Effect.try({
    try: () => encoder.encode(editConfigText(config.format, decoder.decode(currentBytes), { removes: keys, sets: [] })),
    catch: (error) =>
      new InvalidExecutionPlanError({
        message: `cannot remove keys from config ${target}: ${
          configFailureDetail(
            config.holdsSecrets === true || previouslyHeldSecrets === true,
            error instanceof Error ? error.message : String(error),
          )
        }. The file was left unchanged.`,
      }),
  });

/**
 * The bytes a merge write leaves in a config target, given the target's bytes
 * before the write (`undefined` when it does not exist). Deterministic, so
 * recovery can recompute the intended post-run content from a backup.
 *
 * The edit is made in place: comments, anchors and every value outside the
 * owned keys keep their text. A file that does not parse, or an edit that
 * cannot be written without changing other values, fails the action and the
 * file is left as it was.
 */
export const configMergeContent = (
  context: ResourceExecutionContext,
  config: DesiredConfigResource,
  target: string,
  keys: ReadonlyArray<string>,
  removes: ReadonlyArray<string>,
  currentBytes: Uint8Array | undefined,
): Effect.Effect<Uint8Array, SynchronizationExecutionInputError> =>
  Effect.gen(function*() {
    const desiredBytes = yield* artifact(context.artifacts, config.digest);
    const desired = yield* Effect.try({
      try: () =>
        parseConfigDocument(
          config.format,
          decoder.decode(desiredBytes),
        ),
      catch: (error) =>
        new InvalidArtifactError({
          digest: config.digest,
          message: String(error),
        }),
    });
    // Old ownership is pruned before new values are written: a dropped child
    // must not delete part of the newly written parent (or an old parent its
    // new child). An owned key that crosses a scalar on disk (`mcp.server`
    // over `{"mcp":"disabled"}`) is the operator's config shape, not a defect,
    // so it fails the action instead of dying.
    const text = yield* Effect.try({
      try: () =>
        editConfigText(
          config.format,
          currentBytes === undefined ? undefined : decoder.decode(currentBytes),
          {
            removes,
            sets: keys.flatMap((key) => {
              const value = getConfigPath(desired, key);
              return value === undefined ? [] : [{ path: key, value }];
            }),
          },
        ),
      catch: (error) =>
        new InvalidExecutionPlanError({
          message: `cannot merge config ${target}: ${
            configFailureDetail(
              config.holdsSecrets === true || context.previouslyHeldSecrets === true,
              error instanceof Error ? error : String(error),
            )
          }. The file was left unchanged.`,
        }),
    });
    return encoder.encode(text);
  });

/**
 * An authored resource target must lie under the home directory along real
 * directories only: every existing ancestor below home is checked without
 * following links, and the existing ancestry must resolve inside home. A
 * symlinked or junctioned parent could otherwise carry a home-relative
 * target outside home or into a harness's own files. Projection runs this
 * before it reads or snapshots the target; the executor runs it again right
 * before each preparation, mutation and rollback, and recovery before it
 * restores a rollback snapshot.
 *
 * Report a linked ancestor with its visible name and recovery guidance.
 * The platform filesystem operations hold the directories they actually
 * use because the path can change after this check.
 */
export const assertAuthoredTargetPath = (target: string) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const home = (yield* machine.userDirectories()).home;
    const path = yield* machine.normalizePath({ path: target });
    yield* machine.validatePathWithinRoot({ root: home, path });
    const paths = path.platform === "windows" ? win32 : posix;
    let current = home.absolute;
    for (const segment of paths.relative(home.absolute, path.absolute).split(paths.sep).slice(0, -1)) {
      current = paths.join(current, segment);
      const kind = yield* machine.inspectPath(yield* machine.normalizePath({ path: current })).pipe(
        Effect.map((object) => object.kind),
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? Effect.succeed(undefined) : Effect.fail(error)
        ),
      );
      if (kind === undefined) return;
      if (kind !== "directory") {
        return yield* new InvalidExecutionPlanError({
          message: `${target} lies under ${current}, which is a ${kind}, not a directory; Canonfig writes authored resources only along real directories inside the home directory. Replace the link with a directory, or choose another target`,
        });
      }
    }
  });

export const authoredTargetGuard = (context: ResourceExecutionContext) => {
  switch (classifyAuthoredResourceId(context.resource.id)) {
    case "other":
      return undefined;
    case "invalid":
      return Effect.fail(new InvalidExecutionPlanError({
        message: "authored projection resource ID is missing its surface",
      }));
    case "authored":
      return assertAuthoredTargetPath(context.resource.target);
  }
};
