import { Clock, Effect, Schema } from "effect";
import { dirname, posix, win32 } from "node:path";

import { ToolRecipeRef } from "../domain/resource.ts";
import {
  createAppliedResourceRecord,
  type AppliedDirectoryEntry,
  type PlannedAction,
} from "../domain/synchronization.ts";
import type { MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { FileIdentity, MachinePath } from "../machine/machine-state.types.ts";
import { directoryEntriesDigest, sha256BytesHex } from "../profile/profile-codec.ts";
import { installBinaryArtifact } from "./binary-artifact.ts";
import { secretConfigMode } from "./config-codec.ts";
import { directoryDigest, relativePathAncestors } from "./resource-plans.ts";
import {
  appendLocalOutput,
  artifact,
  authoredTargetGuard,
  configMergeContent,
  configRemovalContent,
  deepestPathFirst,
  inspectTextTarget,
  machinePathKey,
  normalizeRelative,
  readIfPresent,
  targetPath,
  type PreparedResourceAction,
  type ResourceExecutionContext,
} from "./resource-helpers.ts";
import {
  ActionExecutionError,
  InvalidExecutionPlanError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";
import { CurrentSyncProgress } from "./sync-progress.ts";
import { confirmInstalledVersion, installInvocation } from "./tool-installer.ts";
import type { DesiredDirectory } from "./synchronization.types.ts";

export {
  assertAuthoredTargetPath,
  configMergeContent,
  configRemovalContent,
  machinePathKey,
  type PreparedResourceAction,
  type ResourceExecutionContext,
} from "./resource-helpers.ts";
export { verifyResource, type ResourceVerification } from "./resource-verification.ts";

const uniqueAncestorDirectories = (
  paths: ReadonlyArray<MachinePath>,
  root: MachinePath,
): Effect.Effect<ReadonlyArray<MachinePath>, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const pathLib = root.platform === "windows" ? win32 : posix;
    const collected = new Map<string, MachinePath>([[machinePathKey(root), root]]);
    const rootKey = machinePathKey(root);
    for (const candidate of paths) {
      let current = candidate;
      for (;;) {
        const key = machinePathKey(current);
        collected.set(key, current);
        if (key === rootKey) break;
        const parentAbsolute = pathLib.dirname(current.absolute);
        if (parentAbsolute === current.absolute) break;
        const parent = yield* machine.normalizePath({ path: parentAbsolute });
        if (machinePathKey(parent) === key) break;
        current = parent;
      }
    }
    return [...collected.values()];
  });

const fileWritten = Effect.map(CurrentSyncProgress, (progress) => {
  if (progress) progress.filesWritten++;
});

const prepareAppendLocal = (context: ResourceExecutionContext, target: string) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const path = yield* targetPath(target);
    const compute = Effect.gen(function*() {
      yield* inspectTextTarget(path);
      const currentBytes = yield* readIfPresent(path, context.limits.maximumFileBytes);
      const existingMode = currentBytes === undefined
        ? undefined
        : (yield* machine.permissions(path)).mode;
      const output = yield* appendLocalOutput(context, path, currentBytes, existingMode);
      return { currentBytes, ...output };
    });
    yield* compute;
    const execute = Effect.gen(function*() {
      const { currentBytes, content, mode } = yield* compute;
      if (content === undefined) {
        if (currentBytes !== undefined) yield* machine.removeFile({ path });
        return;
      }
      yield* machine.atomicWrite({ path, content, mode });
      yield* fileWritten;
    });
    return { execute } satisfies PreparedResourceAction;
  });

type WriteFileDetail = Extract<PlannedAction["detail"], { readonly kind: "write-file" }>;

const prepareWrite = (
  context: ResourceExecutionContext,
  detail: WriteFileDetail,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const transition = detail.textTransition;
    const shared = context.resource.policy === "append-local" && context.resource.kind === "file";
    if (shared !== (transition.kind !== "whole-file" && transition.kind !== "leave-section")) {
      return yield* new InvalidExecutionPlanError({ message: `Text transition ${transition.kind} does not match ${context.resource.policy} policy` });
    }
    if (transition.kind !== "whole-file") return yield* prepareAppendLocal(context, detail.target);
    const path = yield* targetPath(detail.target);
    const symlinkTo = context.desired.kind === "file" ? context.desired.symlinkTo : undefined;
    const execute = Effect.gen(function*() {
      const machine = yield* MachineState;
      if (symlinkTo !== undefined) {
        yield* machine.replaceSymlink({ path, target: symlinkTo });
        yield* fileWritten;
        return;
      }
      const content = yield* artifact(context.artifacts, detail.digest);
      yield* machine.atomicWrite({
        path,
        content,
        mode: context.desired.kind === "file"
          ? context.desired.mode ?? (context.desired.executable ? 0o700 : 0o600)
          : undefined,
        noReplace: detail.noReplace,
      });
      yield* fileWritten;
    });
    return { execute };
  });

const prepareConfig = (
  context: ResourceExecutionContext,
  target: string,
  keys: ReadonlyArray<string>,
  removes: ReadonlyArray<string> = [],
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    if (context.desired.kind !== "config") {
      return yield* new InvalidExecutionPlanError({
        message: `write-config action does not target a config resource: ${context.resource.id}`,
      });
    }
    const path = yield* targetPath(target);
    const currentBytes = yield* readIfPresent(path, context.limits.maximumFileBytes);
    const content = yield* configMergeContent(context, context.desired, target, keys, removes, currentBytes);
    // A config write always replaces the file with a private one (0600, a
    // private ACL on Windows); a file holding secrets names that mode itself
    // rather than leaning on the default.
    const mode = context.desired.holdsSecrets === true ? secretConfigMode : undefined;
    const execute = Effect.gen(function*() {
      const machine = yield* MachineState;
      yield* machine.atomicWrite({ path, content, mode });
      yield* fileWritten;
    });
    return { execute };
  });

const prepareMirror = (
  context: ResourceExecutionContext,
  target: string,
  adds: ReadonlyArray<string>,
  removes: ReadonlyArray<string>,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const desired = context.desired;
    if (desired.kind !== "directory" && desired.kind !== "skill") {
      return yield* new InvalidExecutionPlanError({
        message: `mirror action does not target a directory resource: ${context.resource.id}`,
      });
    }
    const root = yield* targetPath(target);
    const desiredByPath = new Map(desired.files.map((file) => [
      file.path,
      file,
    ]));
    // Missing directories and mode changes are already in adds. Windows
    // reports a semantic mode, so matching it still requires a private ACL.
    const enforceAcl = root.platform === "windows";
    const addedPaths = new Set(adds);
    const preparedDirectories = new Map<string, DesiredDirectory>();
    for (const directory of desired.directories) {
      if (enforceAcl || addedPaths.has(directory.path)) preparedDirectories.set(directory.path, directory);
    }
    const removedPaths = new Set(removes);
    const mutationAncestors = relativePathAncestors([...adds, ...removes]);
    const allRelative = [...new Set([...adds, ...removes, ...preparedDirectories.keys(), ...mutationAncestors])];
    const paths = yield* Effect.forEach(allRelative, (path) => normalizeRelative(root, path));
    const byRelative = new Map(allRelative.map((path, index) => [path, paths[index]!]));
    const contentByPath = new Map<string, Uint8Array>();
    for (const relative of adds) {
      const desiredFile = desiredByPath.get(relative);
      if (desiredFile === undefined && !preparedDirectories.has(relative)) {
        return yield* new InvalidExecutionPlanError({
          message: `mirror add is absent from desired content: ${relative}`,
        });
      }
      if (desiredFile !== undefined && desiredFile.symlinkTo === undefined) {
        contentByPath.set(
          relative,
          yield* artifact(context.artifacts, desiredFile.digest),
        );
      }
    }
    const execute = Effect.gen(function*() {
      const activeMachine = yield* MachineState;
      const progress = yield* CurrentSyncProgress;
      const rootMode = desired.mode ?? 0o700;
      const traversableRootMode = rootMode | 0o700;
      const priorApplied = context.applied?.ownership === "DirectoryEntries"
        ? context.applied
        : undefined;
      const currentEntries = priorApplied === undefined || context.onPartialApplied === undefined
        ? undefined
        : new Map<string, AppliedDirectoryEntry>(
          priorApplied.ownedFiles.map((entry) => [entry.path, entry]),
        );
      let currentRootMode = priorApplied?.mode;
      let committed = priorApplied;
      let entriesDirty = false;
      type PendingEntry = Parameters<typeof createAppliedResourceRecord>[0]["pendingEntry"];
      const persistProgress = (pendingEntry?: PendingEntry) => Effect.gen(function*() {
        if (currentEntries === undefined || committed === undefined || context.onPartialApplied === undefined) return;
        progress?.enter("checkpointing");
        // Reuse the last committed tree unless currentEntries changed (e.g. combined removal checkpoints).
        const flushEntries = pendingEntry === undefined || entriesDirty;
        const entries = flushEntries
          ? [...currentEntries.values()].sort((left, right) => left.path.localeCompare(right.path))
          : committed.ownedFiles;
        const record = createAppliedResourceRecord({
          resource: context.resource,
          revision: committed.revision,
          digest: flushEntries ? directoryEntriesDigest(entries) : committed.digest,
          appliedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
          desired: currentRootMode === undefined ? desired : { ...desired, mode: currentRootMode },
          ownedFiles: entries,
          pendingEntry,
        });
        if (record?.ownership === "DirectoryEntries") {
          yield* context.onPartialApplied(record);
          committed = record;
          entriesDirty = false;
          if (progress) progress.directoryCheckpoints++;
        }
        progress?.enter("applying");
      });
      // If a previous run was killed after publishing a pending entry and
      // before its post-mutation commit, reconcile that single entry into
      // currentEntries before persisting further partial progress.
      if (currentEntries !== undefined && priorApplied?.pendingEntry !== undefined) {
        const pending = priorApplied.pendingEntry;
        if (pending.kind === "root-mode") {
          const observedRootMode = yield* activeMachine.permissions(root).pipe(
            Effect.map((perm) => perm.mode),
            Effect.catchTag("MachineFilesystemError", () => Effect.succeed(undefined)),
          );
          if (observedRootMode === pending.mode) currentRootMode = pending.mode;
        } else {
          const pendingPath = yield* normalizeRelative(root, pending.path);
          const inspected = yield* activeMachine.inspectPath(pendingPath).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              error.message.includes("ENOENT") ? Effect.succeed(undefined) : Effect.fail(error)),
          );
          if (pending.next === undefined) {
            if (inspected === undefined) {
              const prefix = `${pending.path}/`;
              for (const key of currentEntries.keys()) {
                if (key === pending.path || key.startsWith(prefix)) currentEntries.delete(key);
              }
            }
          } else if (inspected !== undefined && inspected.kind === pending.next.objectKind) {
            if (pending.next.objectKind === "directory") {
              const mode = (yield* activeMachine.permissions(pendingPath)).mode;
              if (mode === pending.next.mode) currentEntries.set(pending.path, pending.next);
            } else if (pending.next.objectKind === "symlink") {
              const target = yield* activeMachine.readSymlink(pendingPath).pipe(
                Effect.catchTag("MachineFilesystemError", () => Effect.succeed(undefined)),
              );
              if (target === pending.next.symlinkTo) currentEntries.set(pending.path, pending.next);
            } else {
              const bytes = yield* readIfPresent(pendingPath, context.limits.maximumFileBytes);
              const mode = (yield* activeMachine.permissions(pendingPath)).mode;
              if (bytes !== undefined && sha256BytesHex(bytes) === pending.next.digest && mode === pending.next.mode) {
                currentEntries.set(pending.path, pending.next);
              }
            }
          }
          // Retain ownership of any intermediate parent directories created
          // for pending.path (or left behind before pruning) so a retry that
          // writes a shallower file first cannot drop them if interrupted again.
          if (pending.next === undefined || !currentEntries.has(pending.path)) {
            for (const ancestor of relativePathAncestors([pending.path])) {
              if (currentEntries.has(ancestor)) continue;
              const ancestorPath = yield* normalizeRelative(root, ancestor);
              const ancestorKind = yield* activeMachine.inspectPath(ancestorPath).pipe(
                Effect.catchTag("MachineFilesystemError", (error) =>
                  error.message.includes("ENOENT") ? Effect.succeed(undefined) : Effect.fail(error)),
              );
              if (ancestorKind?.kind === "directory") {
                const permissions = yield* activeMachine.permissions(ancestorPath);
                currentEntries.set(ancestor, {
                  path: ancestor,
                  digest: directoryDigest,
                  executable: permissions.executableByOwner,
                  mode: permissions.mode,
                  objectKind: "directory",
                });
              }
            }
          }
        }
        yield* persistProgress();
      }
      const rootKind = yield* activeMachine.inspectPath(root).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          error.message.includes("ENOENT") ? Effect.succeed(undefined) : Effect.fail(error)),
      );
      if (rootKind !== undefined && rootKind.kind !== "directory") {
        yield* activeMachine.removeFile({ path: root });
      }
      if (currentRootMode !== undefined && currentRootMode !== traversableRootMode) {
        yield* persistProgress({ kind: "root-mode", mode: traversableRootMode });
      }
      yield* activeMachine.ensureDirectory({ path: root, mode: traversableRootMode });
      yield* activeMachine.setPermissions({ path: root, mode: traversableRootMode });
      if (currentRootMode !== undefined && currentRootMode !== traversableRootMode) {
        currentRootMode = traversableRootMode;
        yield* persistProgress();
      }
      const rootIdentity = (yield* activeMachine.inspectPath(root)).identity;
      const orderedDirectories = [...preparedDirectories.values()].sort((left, right) =>
        left.path.split("/").length - right.path.split("/").length
        || left.path.localeCompare(right.path)
      );
      const orderedMutationAncestors = [...mutationAncestors].sort((left, right) =>
        left.split("/").length - right.split("/").length
        || left.localeCompare(right)
      );
      const preservedAncestorModes = new Map<string, number>();
      const directoryIdentities = new Map<string, FileIdentity>();
      // Widen before child mutations, then restore surviving modes below.
      for (const relative of orderedMutationAncestors) {
        const path = byRelative.get(relative)!;
        const current = yield* activeMachine.inspectPath(path).pipe(
          Effect.catchTag("MachineFilesystemError", (error) =>
            error.message.includes("ENOENT")
              ? Effect.succeed(undefined)
              : Effect.fail(error)
          ),
        );
        if (current?.kind === "directory") {
          if (current.identity !== undefined) directoryIdentities.set(relative, current.identity);
          const permissions = yield* activeMachine.permissions(path);
          const writableMode = permissions.mode | 0o700;
          if ((enforceAcl || writableMode !== permissions.mode)
            && !preparedDirectories.has(relative) && !removedPaths.has(relative) && !desiredByPath.has(relative)) {
            preservedAncestorModes.set(relative, permissions.mode);
          }
          if (writableMode !== permissions.mode) {
            const existing = currentEntries?.get(relative);
            const nextEntry = existing !== undefined && existing.objectKind === "directory"
              ? { ...existing, executable: true, mode: writableMode }
              : undefined;
            if (nextEntry !== undefined) {
              yield* persistProgress({ kind: "entry", path: relative, next: nextEntry });
            }
            yield* activeMachine.setPermissions({ path, identity: current.identity, mode: writableMode });
            if (nextEntry !== undefined) {
              currentEntries!.set(relative, nextEntry);
              yield* persistProgress();
            }
          }
        }
      }
      const orderedRemoves = [...removes].sort((left, right) =>
        right.split("/").length - left.split("/").length
      );
      // The next pending removal also commits the previous one. An interruption
      // between the two leaves just one pending entry to reconcile.
      for (const relative of orderedRemoves) {
        if (currentEntries !== undefined) {
          yield* persistProgress({ kind: "entry", path: relative });
        }
        yield* activeMachine.mutateWithinRoot({
          root,
          path: byRelative.get(relative)!,
          mutation: { kind: "remove" },
        });
        if (progress) progress.mirrorEntriesRemoved++;
        if (currentEntries !== undefined) {
          const prefix = `${relative}/`;
          for (const key of currentEntries.keys()) {
            if ((key === relative || key.startsWith(prefix)) && currentEntries.delete(key)) entriesDirty = true;
          }
        }
      }
      if (currentEntries !== undefined && orderedRemoves.length > 0) yield* persistProgress();
      for (const directory of orderedDirectories) {
        const widenedMode = directory.mode | 0o700;
        const nextDirEntry: AppliedDirectoryEntry = {
          path: directory.path,
          digest: directoryDigest,
          executable: true,
          mode: widenedMode,
          objectKind: "directory",
        };
        const journal = currentEntries !== undefined && (addedPaths.has(directory.path) || widenedMode !== directory.mode);
        if (journal) {
          yield* persistProgress({ kind: "entry", path: directory.path, next: nextDirEntry });
        }
        const prepared = yield* activeMachine.mutateWithinRoot({
          root,
          path: byRelative.get(directory.path)!,
          mutation: { kind: "directory", mode: widenedMode },
        });
        if (prepared) directoryIdentities.set(directory.path, prepared);
        if (journal) {
          currentEntries.set(directory.path, nextDirEntry);
          yield* persistProgress();
        }
      }
      const orderedAdds = adds
        .filter((relative) => !preparedDirectories.has(relative))
        .sort((left, right) =>
          left.split("/").length - right.split("/").length
          || left.localeCompare(right)
        );
      for (const relative of orderedAdds) {
        const desiredFile = desiredByPath.get(relative)!;
        const nextFileEntry: AppliedDirectoryEntry = {
          path: relative,
          digest: desiredFile.digest,
          executable: desiredFile.executable,
          mode: desiredFile.mode,
          objectKind: desiredFile.symlinkTo === undefined ? "regular" : "symlink",
          symlinkTo: desiredFile.symlinkTo,
        };
        if (currentEntries !== undefined) {
          yield* persistProgress({ kind: "entry", path: relative, next: nextFileEntry });
        }
        yield* activeMachine.mutateWithinRoot({
          root,
          path: byRelative.get(relative)!,
          mutation: desiredFile.symlinkTo === undefined
            ? {
              kind: "write",
              content: contentByPath.get(relative)!,
              mode: desiredFile.mode ?? (desiredFile.executable ? 0o700 : 0o600),
            }
            : { kind: "symlink", target: desiredFile.symlinkTo },
        });
        if (progress) progress.filesWritten++;
        if (currentEntries !== undefined) {
          // A later failure must not make a local reversion look like a write that never landed.
          currentEntries.set(relative, nextFileEntry);
          yield* persistProgress();
        }
      }
      const finalDirectoryModes = deepestPathFirst(
        [
          ...orderedDirectories,
          ...[...preservedAncestorModes].map(([path, mode]) => ({ path, mode })),
        ],
        (directory) => directory.path,
      );
      for (const directory of finalDirectoryModes) {
        const existing = currentEntries?.get(directory.path);
        const nextEntry = existing?.objectKind === "directory" && existing.mode !== directory.mode
          ? {
            ...existing,
            executable: (directory.mode & 0o100) !== 0,
            mode: directory.mode,
          }
          : undefined;
        if (nextEntry !== undefined) {
          yield* persistProgress({ kind: "entry", path: directory.path, next: nextEntry });
        }
        yield* activeMachine.setPermissions({
          path: byRelative.get(directory.path)!,
          identity: directoryIdentities.get(directory.path),
          mode: directory.mode,
        });
        if (nextEntry !== undefined) {
          currentEntries!.set(directory.path, nextEntry);
          yield* persistProgress();
        }
      }
      if (currentRootMode !== undefined && currentRootMode !== rootMode) {
        yield* persistProgress({ kind: "root-mode", mode: rootMode });
      }
      yield* activeMachine.setPermissions({ path: root, identity: rootIdentity, mode: rootMode });
      if (currentRootMode !== undefined && currentRootMode !== rootMode) {
        currentRootMode = rootMode;
        yield* persistProgress();
      }
    });
    return { execute };
  });

const prepareRemoval = (
  context: ResourceExecutionContext,
  detail: Extract<PlannedAction["detail"], { readonly kind: "remove-resource" }>,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    switch (context.resource.kind) {
      case "file": {
        if (context.resource.policy === "append-local") return yield* prepareAppendLocal(context, detail.target);
        const path = yield* targetPath(detail.target);
        const execute = Effect.gen(function*() {
          const machine = yield* MachineState;
          yield* machine.removeFile({ path }).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              error.message.includes("ENOENT") ? Effect.void : Effect.fail(error)
            ),
          );
        });
        return { execute };
      }
      case "config": {
        if (context.resource.policy === "replace") {
          const path = yield* targetPath(detail.target);
          const execute = Effect.gen(function*() {
            const machine = yield* MachineState;
            yield* machine.removeFile({ path }).pipe(
              Effect.catchTag("MachineFilesystemError", (error) =>
                error.message.includes("ENOENT") ? Effect.void : Effect.fail(error)
              ),
            );
          });
          return { execute };
        }
        if (context.desired.kind !== "config") {
          return yield* new InvalidExecutionPlanError({
            message: `removal action does not target a config resource: ${context.resource.id}`,
          });
        }
        const config = context.desired;
        const path = yield* targetPath(detail.target);
        const execute = Effect.gen(function*() {
          const currentBytes = yield* readIfPresent(
            path,
            context.limits.maximumFileBytes,
          );
          if (currentBytes === undefined) return;
          const content = yield* configRemovalContent(
            config,
            detail.target,
            detail.keys,
            currentBytes,
            context.previouslyHeldSecrets,
            { resource: context.resource.id, applied: context.applied },
          );
          const machine = yield* MachineState;
          yield* machine.atomicWrite({ path, content });
          yield* fileWritten;
        });
        return { execute };
      }
      case "directory":
      case "skill": {
        if (context.desired.kind !== "directory" && context.desired.kind !== "skill") {
          return yield* new InvalidExecutionPlanError({
            message: `removal action does not target a directory resource: ${context.resource.id}`,
          });
        }
        const root = yield* targetPath(detail.target);
        const paths = yield* Effect.forEach(
          detail.paths,
          (path) => normalizeRelative(root, path),
        );
        const execute = Effect.gen(function*() {
          const machine = yield* MachineState;
          const parentPaths = yield* uniqueAncestorDirectories(
            paths.map((path): MachinePath => ({
              platform: path.platform,
              absolute: path.platform === "windows"
                ? win32.dirname(path.absolute)
                : dirname(path.absolute),
            })),
            root,
          );
          const originalModes = (yield* Effect.forEach(
            parentPaths,
            (path) =>
              machine.inspectPath(path).pipe(
                Effect.flatMap((kind) =>
                  kind.kind === "directory"
                    ? machine.permissions(path).pipe(
                      Effect.map((permissions) => ({ path, identity: kind.identity, mode: permissions.mode })),
                    )
                    : Effect.succeed(undefined)
                ),
                Effect.catchTag("MachineFilesystemError", (error) =>
                  /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message)
                    ? Effect.succeed(undefined)
                    : Effect.fail(error)
                ),
              ),
          )).filter((entry): entry is { readonly path: MachinePath; readonly identity: FileIdentity | undefined; readonly mode: number } =>
            entry !== undefined
          );
          const changedModes: Array<{ readonly path: MachinePath; readonly identity: FileIdentity | undefined; readonly mode: number }> = [];
          const removedPaths = new Set<string>();
          const removal = Effect.gen(function*() {
            for (const entry of [...deepestPathFirst(originalModes, (value) => value.path.absolute)].reverse()) {
              const writableMode = entry.mode | 0o700;
              if (writableMode === entry.mode) continue;
              yield* machine.setPermissions({ path: entry.path, identity: entry.identity, mode: writableMode });
              changedModes.push(entry);
            }
            for (const path of deepestPathFirst(paths, (value) => value.absolute)) {
              yield* machine.mutateWithinRoot({
                root,
                path,
                mutation: { kind: "remove" },
              }).pipe(
                Effect.catchTag("MachineFilesystemError", (error) =>
                  error.message.includes("ENOENT") ? Effect.void : Effect.fail(error)
                ),
              );
              removedPaths.add(machinePathKey(path));
            }
          });
          const removalResult = yield* Effect.result(removal);
          const restorationResult = yield* Effect.result(Effect.forEach(
            deepestPathFirst(changedModes, (entry) => entry.path.absolute),
            (entry) => Effect.gen(function*() {
              if (removedPaths.has(machinePathKey(entry.path))) {
                const stillPresent = yield* machine.inspectPath(entry.path).pipe(
                  Effect.as(true),
                  Effect.catchTag("MachineFilesystemError", (error) =>
                    /\bENOENT\b/u.test(error.message) ? Effect.succeed(false) : Effect.fail(error)),
                );
                if (!stillPresent) return;
              }
              yield* machine.setPermissions({ path: entry.path, identity: entry.identity, mode: entry.mode });
            }),
            { discard: true },
          ));
          if (removalResult._tag === "Failure") {
            return yield* Effect.fail(removalResult.failure);
          }
          if (restorationResult._tag === "Failure") {
            return yield* Effect.fail(restorationResult.failure);
          }
          yield* machine.removeEmptyDirectory({ path: root }).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              error.message.includes("ENOENT") || (detail.requireAbsent !== true && /\b(?:ENOTEMPTY|EEXIST)\b/u.test(error.message))
                ? Effect.void : Effect.fail(error)
            ),
          );
        });
        return { execute };
      }
      case "tool":
      case "credential":
        return yield* new InvalidExecutionPlanError({
          message: `resource ${context.resource.id} does not support automatic removal`,
        });
    }
  });

/** Prepare deterministic work. Authored targets are verified against home containment before mutation. */
export const prepareResourceAction = (
  context: ResourceExecutionContext,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> => {
  const guard = authoredTargetGuard(context);
  if (guard === undefined) return prepareAction(context);
  return guard.pipe(
    Effect.flatMap(() => prepareAction(context)),
    Effect.map((prepared) => ({
      execute: guard.pipe(Effect.andThen(prepared.execute)),
    })),
  );
};

const prepareAction = (
  context: ResourceExecutionContext,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> => {
  const detail = context.action.detail;
  switch (detail.kind) {
    case "write-file":
      return prepareWrite(context, detail);
    case "write-config":
      return prepareConfig(context, detail.target, detail.keys, detail.removes);
    case "mirror-directory":
      return prepareMirror(context, detail.target, detail.adds, detail.removes);
    case "remove-resource":
      return prepareRemoval(context, detail);
    case "install-tool":
      if (detail.method === "binary") {
        return Effect.succeed({
          execute: Schema.decodeUnknownEffect(ToolRecipeRef)(detail).pipe(
            Effect.mapError((error) => new InvalidExecutionPlanError({ message: error.message })),
            Effect.flatMap((recipe) => installBinaryArtifact(recipe, context.binaryArtifactRequest)),
            Effect.catchTag("BinaryArtifactError", (error) => Effect.fail(new ActionExecutionError({
              action: context.action.id,
              message: error.message,
            }))),
            Effect.asVoid,
          ),
        });
      }
      return Effect.succeed({
        execute: installInvocation(
          context,
          detail.method,
          detail.package,
          detail.version,
          detail.buildPolicy,
          detail.source,
          detail.indexPolicy,
          detail.replaces,
        ).pipe(Effect.andThen(confirmInstalledVersion(context, detail))),
      });
    case "no-op":
    case "verify-only":
      return Effect.succeed({ execute: Effect.void });
    case "human-action":
    case "agent-task":
    case "drift-conflict":
      return Effect.fail(new InvalidExecutionPlanError({
        message: `${detail.kind} is an outcome action, not executable work`,
      }));
  }
};
