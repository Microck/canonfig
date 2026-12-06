import { Effect, Schema } from "effect";
import { dirname, win32 } from "node:path";

import { ToolRecipeRef } from "../domain/resource.ts";
import type { PlannedAction } from "../domain/synchronization.ts";
import type { MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { FileIdentity, MachinePath } from "../machine/machine-state.types.ts";
import { installBinaryArtifact } from "./binary-artifact.ts";
import { secretConfigMode } from "./config-codec.ts";
import { relativePathAncestors } from "./resource-plans.ts";
import {
  appendLocalOutput,
  artifact,
  authoredResourceAnchor,
  authoredTargetGuard,
  captureRollback,
  captureStoredFile,
  configMergeContent,
  configRemovalContent,
  deepestPathFirst,
  inspectTextTarget,
  machinePathKey,
  normalizeRelative,
  readIfPresent,
  rollbackPathSet,
  sameTextSnapshot,
  targetPath,
  textSnapshot,
  type PreparedResourceAction,
  type ResourceExecutionContext,
} from "./resource-rollback.ts";
import {
  ActionExecutionError,
  InvalidArtifactError,
  InvalidExecutionPlanError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";
import { confirmInstalledVersion, installInvocation } from "./tool-installer.ts";

export {
  assertAuthoredTargetPath,
  authoredResourceAnchor,
  configMergeContent,
  configRemovalContent,
  inspectRollbackTargets,
  machinePathKey,
  restoreRollbackReference,
  rollbackPreimages,
  type PreparedResourceAction,
  type ResourceExecutionContext,
  type RollbackProjection,
} from "./resource-rollback.ts";
export { verifyResource, type ResourceVerification } from "./resource-verification.ts";

const prepareAppendLocal = (context: ResourceExecutionContext, target: string) =>
  Effect.gen(function*() {
    const path = yield* targetPath(target);
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    yield* inspectTextTarget(path, anchor);
    const rollback = yield* captureRollback(context, [path]);
    const before = yield* textSnapshot(rollback.stored);
    const { content, mode } = yield* appendLocalOutput(context, before, rollback.reference);
    const execute = Effect.gen(function*() {
      yield* inspectTextTarget(path, anchor);
      const current = yield* captureStoredFile(path, context.limits.maximumFileBytes, anchor);
      if (!sameTextSnapshot(current, before)) {
        return yield* new InvalidExecutionPlanError({ message: `append-local target changed while preparing: ${target}. Replan synchronization.` });
      }
      const machine = yield* MachineState;
      if (content === undefined) {
        if (current.state !== "absent") yield* machine.removeFile({ path, anchor });
        return;
      }
      yield* machine.atomicWrite({ path, content, mode, anchor, createAnchoredParents: anchor !== undefined });
    });
    return { rollbackReference: rollback.reference, execute, rollback: rollback.restore };
  });

type WriteFileDetail = Extract<PlannedAction["detail"], { readonly kind: "write-file" }>;

/**
 * Write one file. Its rollback touches the target only to undo what this
 * write did there, judged from the write's own result rather than from
 * whether it returned: a no-replace write that found the name taken
 * published nothing and leaves that file alone, and a target that was absent
 * is removed only while the name still refers to the file this write
 * published, so a file another process put there is never deleted.
 */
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
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const rollback = yield* captureRollback(context, [path]);
    const symlinkTo = context.desired.kind === "file" ? context.desired.symlinkTo : undefined;
    // The file this write put at `path`: atomicWrite's result, or the file
    // named by an error raised after publication. Undefined while nothing
    // was published.
    let published: FileIdentity | undefined;
    const execute = Effect.gen(function*() {
      const machine = yield* MachineState;
      if (symlinkTo !== undefined) {
        yield* anchor === undefined
          ? machine.replaceSymlink({ path, target: symlinkTo })
          : machine.mutateWithinRoot({ root: anchor, anchor, path, mutation: { kind: "symlink", target: symlinkTo } });
        return;
      }
      const content = yield* artifact(context.artifacts, detail.digest);
      published = yield* machine.atomicWrite({
        path,
        content,
        anchor,
        createAnchoredParents: anchor !== undefined,
        mode: context.desired.kind === "file"
          ? context.desired.mode ?? (context.desired.executable ? 0o700 : 0o600)
          : undefined,
        noReplace: detail.noReplace,
      }).pipe(
        Effect.tapErrorTag("UnconfirmedPublicationError", (error) =>
          Effect.sync(() => {
            published = error.published;
          })
        ),
      );
    });
    const undo = Effect.suspend(() => {
      // A symlink write reports no identity, so it is undone as captured.
      if (symlinkTo !== undefined) return rollback.restore;
      const written = published;
      if (rollback.stored[0]?.state === "absent") {
        const removeWritten = written === undefined
          ? Effect.void
          : Effect.gen(function*() {
            const machine = yield* MachineState;
            yield* machine.removeFile({ path, anchor, identity: written });
          });
        return removeWritten.pipe(Effect.andThen(rollback.removeCreatedParents));
      }
      // A no-replace write never touches the target before it publishes.
      if (detail.noReplace === true && written === undefined) return rollback.removeCreatedParents;
      return rollback.restore;
    });
    return {
      rollbackReference: rollback.reference,
      execute,
      rollback: undo,
    };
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
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const currentBytes = yield* readIfPresent(path, context.limits.maximumFileBytes, anchor);
    const content = yield* configMergeContent(context, context.desired, target, keys, removes, currentBytes);
    const rollback = yield* captureRollback(context, [path]);
    // A config write always replaces the file with a private one (0600, a
    // private ACL on Windows); a file holding secrets names that mode itself
    // rather than leaning on the default.
    const mode = context.desired.holdsSecrets === true ? secretConfigMode : undefined;
    const execute = Effect.gen(function*() {
      const machine = yield* MachineState;
      yield* machine.atomicWrite({ path, content, mode, anchor, createAnchoredParents: anchor !== undefined });
    });
    return {
      rollbackReference: rollback.reference,
      execute,
      rollback: rollback.restore,
    };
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
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const desiredByPath = new Map(desired.files.map((file) => [
      file.path,
      file,
    ]));
    const desiredDirectories = new Map((desired.directories ?? []).map((directory) => [
      directory.path,
      directory,
    ]));
    const removedPaths = new Set(removes);
    const mutationAncestors = relativePathAncestors([...adds, ...removes]);
    const allRelative = [
      ...new Set([
        ...adds,
        ...removes,
        ...desiredDirectories.keys(),
        ...mutationAncestors,
      ]),
    ];
    const paths = yield* Effect.forEach(allRelative, (path) => normalizeRelative(root, path));
    const byRelative = new Map(allRelative.map((path, index) => [path, paths[index]!]));
    const contentByPath = new Map<string, Uint8Array>();
    for (const relative of adds) {
      const desiredFile = desiredByPath.get(relative);
      if (desiredFile === undefined && desiredDirectories.get(relative) === undefined) {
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
    const rollback = yield* captureRollback(context, [root, ...paths], root);
    const execute = Effect.gen(function*() {
      const activeMachine = yield* MachineState;
      const rootMode = desired.mode ?? 0o700;
      const traversableRootMode = rootMode | 0o700;
      let rootIdentity: FileIdentity | undefined;
      if (anchor !== undefined) {
        const prepared = yield* activeMachine.mutateWithinRoot({
          root: anchor, anchor, path: root, mutation: { kind: "directory", mode: traversableRootMode },
        });
        if (prepared) rootIdentity = prepared;
      } else {
        const rootKind = yield* activeMachine.inspectPath(root).pipe(
          Effect.catchTag("MachineFilesystemError", (error) =>
            error.message.includes("ENOENT") ? Effect.succeed(undefined) : Effect.fail(error)),
        );
        if (rootKind !== undefined && rootKind.kind !== "directory") {
          yield* activeMachine.removeFile({ path: root });
        }
        yield* activeMachine.ensureDirectory({ path: root, mode: traversableRootMode });
        yield* activeMachine.setPermissions({ path: root, mode: traversableRootMode });
      }
      const orderedDirectories = [...desiredDirectories.values()].sort((left, right) =>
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
        const current = yield* activeMachine.inspectPath(path, anchor).pipe(
          Effect.catchTag("MachineFilesystemError", (error) =>
            error.message.includes("ENOENT")
              ? Effect.succeed(undefined)
              : Effect.fail(error)
          ),
        );
        if (current?.kind === "directory") {
          if (current.identity !== undefined) directoryIdentities.set(relative, current.identity);
          const permissions = yield* activeMachine.permissions(path, anchor);
          // Only surviving implicit directories keep their previous mode. A
          // desired file or symlink at this path replaces the directory below;
          // chmod after replacement would overwrite file intent or follow a link.
          if (!desiredDirectories.has(relative) && !removedPaths.has(relative)
            && !desiredByPath.has(relative)) {
            preservedAncestorModes.set(relative, permissions.mode);
          }
          const writableMode = permissions.mode | 0o700;
          if (writableMode !== permissions.mode) {
            yield* activeMachine.setPermissions({ path, anchor, identity: current.identity, mode: writableMode });
          }
        }
      }
      const orderedRemoves = [...removes].sort((left, right) =>
        right.split("/").length - left.split("/").length
      );
      for (const relative of orderedRemoves) {
        yield* activeMachine.mutateWithinRoot({
          root,
          anchor,
          path: byRelative.get(relative)!,
          mutation: { kind: "remove" },
        });
      }
      for (const directory of orderedDirectories) {
        const prepared = yield* activeMachine.mutateWithinRoot({
          root,
          anchor,
          path: byRelative.get(directory.path)!,
          mutation: { kind: "directory", mode: directory.mode | 0o700 },
        });
        if (prepared && anchor !== undefined) directoryIdentities.set(directory.path, prepared);
      }
      const orderedAdds = adds
        .filter((relative) => !desiredDirectories.has(relative))
        .sort((left, right) =>
          left.split("/").length - right.split("/").length
          || left.localeCompare(right)
        );
      for (const relative of orderedAdds) {
        const desiredFile = desiredByPath.get(relative)!;
        yield* activeMachine.mutateWithinRoot({
          root,
          anchor,
          path: byRelative.get(relative)!,
          mutation: desiredFile.symlinkTo === undefined
            ? {
              kind: "write",
              content: contentByPath.get(relative)!,
              mode: desiredFile.mode ?? (desiredFile.executable ? 0o700 : 0o600),
            }
            : { kind: "symlink", target: desiredFile.symlinkTo },
        });
      }
      const finalDirectoryModes = deepestPathFirst(
        [
          ...orderedDirectories,
          ...[...preservedAncestorModes].map(([path, mode]) => ({ path, mode })),
        ],
        (directory) => directory.path,
      );
      for (const directory of finalDirectoryModes) {
        yield* activeMachine.setPermissions({
          path: byRelative.get(directory.path)!,
          anchor,
          identity: directoryIdentities.get(directory.path),
          mode: directory.mode,
        });
      }
      yield* activeMachine.setPermissions({ path: root, anchor, identity: rootIdentity, mode: rootMode });
    });
    return {
      rollbackReference: rollback.reference,
      execute,
      rollback: rollback.restore,
    };
  });

const prepareRemoval = (
  context: ResourceExecutionContext,
  detail: Extract<PlannedAction["detail"], { readonly kind: "remove-resource" }>,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    switch (context.resource.kind) {
      case "file": {
        if (context.resource.policy === "append-local") return yield* prepareAppendLocal(context, detail.target);
        const path = yield* targetPath(detail.target);
        const rollback = yield* captureRollback(context, [path]);
        const execute = Effect.gen(function*() {
          const machine = yield* MachineState;
          yield* machine.removeFile({ path, anchor }).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              error.message.includes("ENOENT") ? Effect.void : Effect.fail(error)
            ),
          );
        });
        return { rollbackReference: rollback.reference, execute, rollback: rollback.restore };
      }
      case "config": {
        if (context.resource.policy === "replace") {
          const path = yield* targetPath(detail.target);
          const rollback = yield* captureRollback(context, [path]);
          const execute = Effect.gen(function*() {
            const machine = yield* MachineState;
            yield* machine.removeFile({ path, anchor }).pipe(
              Effect.catchTag("MachineFilesystemError", (error) =>
                error.message.includes("ENOENT") ? Effect.void : Effect.fail(error)
              ),
            );
          });
          return {
            rollbackReference: rollback.reference,
            execute,
            rollback: rollback.restore,
          };
        }
        if (context.desired.kind !== "config") {
          return yield* new InvalidExecutionPlanError({
            message: `removal action does not target a config resource: ${context.resource.id}`,
          });
        }
        const config = context.desired;
        const path = yield* targetPath(detail.target);
        const rollback = yield* captureRollback(context, [path]);
        const execute = Effect.gen(function*() {
          const currentBytes = yield* readIfPresent(
            path,
            context.limits.maximumFileBytes,
            anchor,
          );
          if (currentBytes === undefined) return;
          const content = yield* configRemovalContent(
            config,
            detail.target,
            detail.keys,
            currentBytes,
            context.previouslyHeldSecrets,
          );
          const machine = yield* MachineState;
          yield* machine.atomicWrite({ path, content, anchor, createAnchoredParents: anchor !== undefined });
        });
        return { rollbackReference: rollback.reference, execute, rollback: rollback.restore };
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
        const rollback = yield* captureRollback(context, [root, ...paths], root);
        const execute = Effect.gen(function*() {
          const machine = yield* MachineState;
          const parentPaths = yield* rollbackPathSet(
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
              machine.inspectPath(path, anchor).pipe(
                Effect.flatMap((kind) =>
                  kind.kind === "directory"
                    ? machine.permissions(path, anchor).pipe(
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
              yield* machine.setPermissions({ path: entry.path, anchor, identity: entry.identity, mode: writableMode });
              changedModes.push(entry);
            }
            for (const path of deepestPathFirst(paths, (value) => value.absolute)) {
              yield* machine.mutateWithinRoot({
                root,
                anchor,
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
                const stillPresent = yield* machine.inspectPath(entry.path, anchor).pipe(
                  Effect.as(true),
                  Effect.catchTag("MachineFilesystemError", (error) =>
                    /\bENOENT\b/u.test(error.message) ? Effect.succeed(false) : Effect.fail(error)),
                );
                if (!stillPresent) return;
              }
              yield* machine.setPermissions({ path: entry.path, anchor, identity: entry.identity, mode: entry.mode });
            }),
            { discard: true },
          ));
          if (removalResult._tag === "Failure") {
            return yield* Effect.fail(removalResult.failure);
          }
          if (restorationResult._tag === "Failure") {
            return yield* Effect.fail(restorationResult.failure);
          }
          // The root is the resource's target, so once its owned paths are
          // gone an empty root goes too. Leaving it made a later
          // resource at the same target observe an empty directory it had no
          // record of, which planned as Follower Drift. A root that still
          // holds entries holds someone else's files and stays. Rollback
          // captured the root, so it recreates it.
          yield* machine.removeEmptyDirectory({ path: root, anchor }).pipe(
            Effect.catchTag("MachineFilesystemError", (error) =>
              /\b(?:ENOTEMPTY|EEXIST|ENOENT)\b/u.test(error.message) ? Effect.void : Effect.fail(error)
            ),
          );
        });
        return { rollbackReference: rollback.reference, execute, rollback: rollback.restore };
      }
      case "tool":
      case "credential":
        return yield* new InvalidExecutionPlanError({
          message: `resource ${context.resource.id} does not support automatic removal`,
        });
    }
  });

/** Prepare deterministic work. Preparation stores rollback material before owned-file mutation. */
export const prepareResourceAction = (
  context: ResourceExecutionContext,
): Effect.Effect<PreparedResourceAction, SynchronizationExecutionInputError | MachineStateError, MachineState> => {
  const guard = authoredTargetGuard(context);
  if (guard === undefined) return prepareAction(context);
  return guard.pipe(
    Effect.flatMap(() => prepareAction(context)),
    Effect.map((prepared) => {
      let changedTarget: string | undefined;
      const execute = guard.pipe(
        Effect.andThen(prepared.execute),
        Effect.tapError((error) => Effect.sync(() => {
          if (error._tag === "AnchoredMutationUnconfirmedError"
            || error._tag === "UnconfirmedPublicationError" && error.state === "replaced") {
            changedTarget = error.path;
          }
        })),
      );
      const undo = prepared.rollback;
      const rollback = undo === undefined ? undefined : Effect.suspend(() =>
        changedTarget === undefined
          ? guard.pipe(Effect.andThen(undo))
          : Effect.fail(new InvalidExecutionPlanError({
            message: `Refused to overwrite a replacement at ${changedTarget}. Inspect the retained rollback snapshot before recovering.`,
          })));
      return { ...prepared, execute, rollback };
    }),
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
    case "transfer-blob":
      return artifact(context.artifacts, detail.blob).pipe(
        Effect.flatMap((content) =>
          content.byteLength === detail.bytes
            ? Effect.succeed({ execute: Effect.void })
            : Effect.fail(new InvalidArtifactError({
              digest: detail.blob,
              message: `artifact size was ${content.byteLength}, expected ${detail.bytes}`,
            }))
        ),
      );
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
