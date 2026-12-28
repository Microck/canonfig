import { Clock, Effect, Schema } from "effect";
import { CurrentSyncProgress } from "./sync-progress.ts";
import type { statfs } from "node:fs/promises";
import { posix, win32 } from "node:path";

import {
  classifyAuthoredResourceId,
  FollowerId,
  ProfileRevisionId,
  ResourceId,
  type ActionId,
  type RunId,
} from "../domain/brand.ts";
import type {
  AppliedResourceRecord,
  DriftConflict,
  HumanAction,
  PlannedAction,
  SynchronizationOutcome,
} from "../domain/synchronization.ts";
import { createAppliedResourceRecord, type AppliedDirectoryEntry } from "../domain/synchronization.ts";
import { requireFreeSpace, type DiskRequirement } from "../machine/disk-space.ts";
import {
  type InsufficientDiskError,
  type MachineStateError,
  MachineFilesystemError,
  PathTooLongError,
} from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { MachinePath } from "../machine/machine-state.types.ts";
import { mutationPathLengths, type PathMutationKind } from "../machine/temporary-entries.ts";
import { canonicalJson, directoryEntriesDigest, sha256Hex } from "../profile/profile-codec.ts";
import { redactKnownValues } from "../cli/redaction.ts";
import { nativeMcpKeys } from "../domain/config-path.ts";
import { getNativeConfigPath, nativeConfigKeysDigest, parseNativeConfigDocument } from "./config-codec.ts";
import {
  desiredDirectoryEntries,
  desiredResourceDigest,
  withRecordedItems,
} from "./resource-plans.ts";
import {
  prepareResourceAction,
  verifyResource,
  type ResourceExecutionContext,
} from "./resource-executors.ts";
import type { ScheduleManagerError } from "../schedule/schedule-manager.errors.ts";
import type { StateRepositoryError } from "../state/state-repository.errors.ts";
import {
  InvalidExecutionPlanError,
  MissingExecutionResourceError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";
import type {
  DesiredResource,
  HeldBack,
  SynchronizationArtifact,
  SynchronizationExecutionLimits,
  SynchronizationRunInput,
} from "./synchronization.types.ts";

export const defaultSynchronizationExecutionLimits: SynchronizationExecutionLimits = {
  maximumFileBytes: 16 * 1024 * 1024,
  processTimeoutMilliseconds: 10 * 60 * 1000,
  maximumProcessOutputBytes: 1024 * 1024,
  verificationConcurrency: 4,
};

export interface VerificationSummary {
  readonly method: string;
  readonly passed: boolean;
}

export interface SynchronizationExecutionResult {
  readonly outcome: SynchronizationOutcome;
  readonly appliedResources: ReadonlyArray<AppliedResourceRecord>;
  readonly removedResources: ReadonlyArray<ResourceId>;
  readonly verifications: ReadonlyArray<VerificationSummary>;
}

export interface ActionState {
  readonly action: PlannedAction;
  readonly context: ResourceExecutionContext;
}

const now = (): Effect.Effect<string> =>
  Effect.map(Clock.currentTimeMillis, (milliseconds) =>
    new Date(milliseconds).toISOString()
  );

const redact = (
  value:
    | Error
    | MachineStateError
    | ScheduleManagerError
    | StateRepositoryError
    | SynchronizationExecutionInputError,
  secrets: ReadonlyArray<string>,
): string => redactKnownValues(String(value), secrets).slice(0, 2048);

/**
 * The failure reason of one action names its resource and target rather than
 * the temporary sibling being staged.
 */
const actionFailureReason = (
  state: ActionState,
  error: Parameters<typeof redact>[0],
  secrets: ReadonlyArray<string>,
): string => {
  const detail = state.action.detail;
  const target = "target" in detail ? detail.target : state.context.resource.target;
  const cause = "_tag" in error && error._tag === "MachineFilesystemError"
    ? `${error.operation} failed: ${error.message.replace(/, \w+ '[^']*'(?: -> '[^']*')?$/u, "")}`
    : String(error);
  return redactKnownValues(
    `resource ${state.action.resource} could not be applied to ${target}: ${cause}`,
    secrets,
  ).slice(0, 2048);
};

export const executionLimits = (
  input: SynchronizationRunInput,
): SynchronizationExecutionLimits => ({
  ...defaultSynchronizationExecutionLimits,
  ...input.limits,
});

const validateLimits = (
  limits: SynchronizationExecutionLimits,
): Effect.Effect<void, InvalidExecutionPlanError> => {
  if (
    !Number.isSafeInteger(limits.maximumFileBytes)
    || limits.maximumFileBytes <= 0
    || !Number.isSafeInteger(limits.processTimeoutMilliseconds)
    || limits.processTimeoutMilliseconds <= 0
    || !Number.isSafeInteger(limits.maximumProcessOutputBytes)
    || limits.maximumProcessOutputBytes < 0
    || !Number.isSafeInteger(limits.verificationConcurrency)
    || limits.verificationConcurrency <= 0
  ) {
    return Effect.fail(new InvalidExecutionPlanError({
      message: "execution limits must be positive safe integers",
    }));
  }
  return Effect.void;
};

const verificationCompatibleWithDesired = (
  kind: SynchronizationRunInput["revision"]["resources"][number]["kind"],
  desired: SynchronizationRunInput["revision"]["desired"][number]["desired"],
  method: SynchronizationRunInput["revision"]["desired"][number]["verification"]["method"],
): boolean => {
  if (kind === "file") {
    return desired.kind === "file"
      && (desired.symlinkTo === undefined ? method === "digest" : method === "symlink");
  }
  switch (kind) {
    case "directory":
    case "config":
    case "skill":
      return method === "digest" || method === "command";
    case "tool":
      return method === "executable-present" || method === "command";
    case "credential":
      return method === "credential-present" || method === "command";
  }
};

export const executionContexts = (
  input: SynchronizationRunInput,
  limits: SynchronizationExecutionLimits,
  onPartialApplied?: (record: AppliedResourceRecord) => Effect.Effect<void, StateRepositoryError>,
): Effect.Effect<ReadonlyArray<ActionState>, SynchronizationExecutionInputError> =>
  Effect.gen(function*() {
    yield* validateLimits(limits);
    const encodedBody = canonicalJson(Schema.decodeUnknownSync(Schema.MutableJson)(
      JSON.parse(JSON.stringify({
        revision: input.plan.revision,
        follower: input.plan.follower,
        requiredBlobs: input.plan.requiredBlobs,
        actions: input.plan.actions,
        agentTasks: input.plan.agentTasks,
      })),
    ));
    if (
      input.plan.revision !== input.revision.id
      || input.plan.follower.length === 0
      || input.plan.digest !== sha256Hex(input.plan.encoded)
      || input.plan.encoded !== encodedBody
    ) {
      return yield* new InvalidExecutionPlanError({
        message: "plan identity or digest does not match its hydrated content",
      });
    }
    const resources = new Map(input.revision.resources.map((resource) => [
      resource.id,
      resource,
    ]));
    const desired = new Map(input.revision.desired.map((entry) => [
      entry.resource,
      entry,
    ]));
    const artifacts = new Map(input.artifacts.map((entry) => [
      entry.digest,
      entry,
    ]));
    const appliedByResource = new Map((input.appliedResources ?? []).map((entry) => [
      entry.resource,
      entry,
    ]));
    const seen = new Set<string>();
    const completed = new Set<string>();
    const ordered: Array<ActionState> = [];
    const remaining = [...input.plan.actions];
    while (remaining.length > 0) {
      const index = remaining.findIndex((action) =>
        action.before.every((dependency) => completed.has(dependency))
      );
      if (index < 0) {
        return yield* new InvalidExecutionPlanError({
          message: "plan actions are cyclic or reference an unknown prerequisite",
        });
      }
      const action = remaining.splice(index, 1)[0]!;
      if (seen.has(action.id) || action.kind !== action.detail.kind) {
        return yield* new InvalidExecutionPlanError({
          message: `invalid or duplicate action ${action.id}`,
        });
      }
      const resource = resources.get(action.resource);
      const desiredEntry = desired.get(action.resource);
      if (resource === undefined || desiredEntry === undefined) {
        return yield* new MissingExecutionResourceError({
          resource: action.resource,
        });
      }
      if (
        !verificationCompatibleWithDesired(
          resource.kind,
          desiredEntry.desired,
          desiredEntry.verification.method,
        )
      ) {
        return yield* new InvalidExecutionPlanError({
          message:
            `verification method ${desiredEntry.verification.method} is incompatible with ${resource.kind} resource ${resource.id}`,
        });
      }
      if (
        action.detail.kind === "write-file"
        && (
          desiredEntry.desired.kind === "file"
            ? action.detail.executable !== desiredEntry.desired.executable
              || action.detail.mode !== desiredEntry.desired.mode
            : action.detail.executable !== undefined || action.detail.mode !== undefined
        )
      ) {
        return yield* new InvalidExecutionPlanError({
          message: `write-file executable intent does not match ${resource.id}`,
        });
      }
      seen.add(action.id);
      completed.add(action.id);
      const priorApplied = appliedByResource.get(action.resource);
      ordered.push({
        action,
        context: {
          run: input.id,
          action,
          resource,
          desired: desiredEntry.desired,
          verification: desiredEntry.verification,
          artifacts,
          limits,
          applied: priorApplied,
          onPartialApplied,
          previouslyHeldSecrets: priorApplied?.ownership === "ConfigKeys" && priorApplied.holdsSecrets === true
            ? true
            : undefined,
        },
      });
    }
    return ordered;
  });

export const ownedFilesFor = (
  desired: SynchronizationRunInput["revision"]["desired"][number]["desired"],
): ReadonlyArray<AppliedDirectoryEntry> | undefined =>
  desired.kind === "directory" || desired.kind === "skill"
    ? desiredDirectoryEntries(desired).map((entry) => ({
      path: entry.path,
      digest: entry.digest,
      executable: entry.executable,
      mode: entry.mode,
      objectKind: ("objectKind" in entry ? entry.objectKind : undefined)
        ?? ("symlinkTo" in entry && entry.symlinkTo !== undefined ? "symlink" : "regular"),
      symlinkTo: "symlinkTo" in entry ? entry.symlinkTo : undefined,
    }))
    : undefined;

/**
 * What a written config resource owns afterward: its keys minus the ones the
 * run gives back (`releases`), and the digest of only the kept values.
 */
export const configOwnership = (
  desired: Extract<DesiredResource, { readonly kind: "config" }>,
  artifacts: ReadonlyArray<SynchronizationArtifact>,
) => {
  const released = new Set(desired.releases);
  const ownedKeys = desired.keys.filter((key) => !released.has(key));
  const maps = ownedKeys.filter((key) => nativeMcpKeys.has(key));
  if (maps.length === 0 && (desired.releases === undefined || desired.keys.length === 0)) {
    return { ownedKeys, digest: desired.digest };
  }
  const content = artifacts.find((artifact) => artifact.digest === desired.digest)?.content;
  if (content === undefined) throw new Error(`Missing config artifact ${desired.digest}`);
  const document = parseNativeConfigDocument(desired.format, new TextDecoder().decode(content));
  const mcpNames = maps.length === 0 ? undefined : maps.flatMap((path) => Object.keys(getNativeConfigPath(document, path) ?? {}));
  const digest = desired.releases === undefined ? desired.digest : nativeConfigKeysDigest(desired.format, document, ownedKeys);
  if (digest === undefined) throw new Error(`config ${desired.digest} keeps no written key after release`);
  return { ownedKeys, digest, mcpNames };
};

export const appliedResourceFor = (
  input: SynchronizationRunInput,
  state: ActionState,
  appliedAt: string,
): AppliedResourceRecord | undefined => {
  const desired = state.context.desired;
  const owned = desired.kind === "config" ? configOwnership(desired, input.artifacts) : undefined;
  const heldItems = input.held?.items.get(state.action.resource);
  const ownedFiles = heldItems === undefined ? ownedFilesFor(desired) : withRecordedItems(ownedFilesFor(desired) ?? [], heldItems);
  const digest = owned?.digest ?? (heldItems === undefined ? desiredResourceDigest(desired) : directoryEntriesDigest(ownedFiles ?? []));
  if (digest === undefined) return undefined;
  return createAppliedResourceRecord({
    resource: state.context.resource,
    revision: input.revision.id,
    digest,
    appliedAt,
    desired,
    ownedFiles,
    ownedKeys: owned?.ownedKeys,
    mcpNames: owned?.mcpNames,
  });
};

export type ActionResult =
  | {
    readonly kind: "verified";
    readonly resource?: ResourceId | undefined;
    readonly verification?: VerificationSummary | undefined;
  }
  | { readonly kind: "human"; readonly human: HumanAction }
  | { readonly kind: "drift"; readonly drift: DriftConflict }
  | {
    readonly kind: "failed";
    readonly reason: string;
    readonly occupiedTarget?: string | undefined;
    readonly verification?: VerificationSummary | undefined;
  };

export type ActionProgress =
  | { readonly _tag: "Running"; readonly verified: Set<ResourceId>; readonly human: Array<HumanAction>; readonly conflicts: Array<DriftConflict> }
  | { readonly _tag: "Failed"; readonly reason: string; readonly occupiedTarget?: string | undefined; readonly human: ReadonlyArray<HumanAction>; readonly conflicts: ReadonlyArray<DriftConflict> };

/** `held` holds what planning already set aside, so the outcome reports it with what the actions find. */
export const startActionProgress = (verified: Set<ResourceId>, held?: HeldBack): ActionProgress =>
  ({ _tag: "Running", verified, human: [...held?.actions ?? []], conflicts: [...held?.conflicts ?? []] });

export const reduceActionResult = (
  progress: ActionProgress,
  result: ActionResult,
): Effect.Effect<ActionProgress, InvalidExecutionPlanError> =>
  progress._tag !== "Running"
    ? Effect.fail(new InvalidExecutionPlanError({
      message: `action result ${result.kind} arrived after execution stopped with ${progress._tag}`,
    }))
    : Effect.sync((): ActionProgress => {
      switch (result.kind) {
        case "verified":
          if (result.resource !== undefined) progress.verified.add(result.resource);
          return progress;
        case "human":
          progress.human.push(result.human);
          return progress;
        case "drift":
          progress.conflicts.push(result.drift);
          return progress;
        case "failed":
          return { _tag: "Failed", reason: result.reason, occupiedTarget: result.occupiedTarget, human: progress.human, conflicts: progress.conflicts };
      }
    });

export const actionProgressOutcome = (run: RunId, progress: ActionProgress): SynchronizationOutcome => {
  switch (progress._tag) {
    case "Running": return progress.conflicts.length > 0
      ? { outcome: "FollowerDrift", run, conflicts: progress.conflicts, actions: progress.human.length > 0 ? progress.human : undefined }
      : progress.human.length > 0
      ? { outcome: "HumanActionRequired", run, actions: progress.human }
      : { outcome: "Converged", run, verified: [...progress.verified].sort() };
    case "Failed": return {
      outcome: "Failed", run, reason: progress.reason, occupiedTarget: progress.occupiedTarget,
      conflicts: progress.conflicts.length > 0 ? progress.conflicts : undefined,
      actions: progress.human.length > 0 ? progress.human : undefined,
    };
  }
};

/** Where a resource is on disk. A tool's target is a command name and a credential's a reference. */
const targetPathOf = ({ context: { resource } }: ActionState): string | undefined =>
  resource.kind === "tool" || resource.kind === "credential" ? undefined : resource.target;

export const blockedByPrerequisite = (
  action: { readonly resource: ResourceId; readonly before: ReadonlyArray<ActionId> },
  blocked: ReadonlyMap<ActionId, ResourceId>,
  target?: string,
): ActionResult | undefined => {
  const waitsFor = [...new Set(action.before.flatMap((id) => blocked.has(id) ? [blocked.get(id)!] : []))].sort();
  if (waitsFor.length === 0) return undefined;
  return {
    kind: "human",
    human: {
      reason: `${action.resource} waits for ${waitsFor.join(", ")}, which has to be settled first`,
      instructions: `Resolve ${waitsFor.join(", ")}, then run synchronization again.`,
      resource: action.resource,
      target,
    },
  };
};

export const driftResult = (
  input: SynchronizationRunInput,
  state: ActionState,
): ActionResult => {
  const detail = state.action.detail;
  if (detail.kind !== "drift-conflict") {
    return { kind: "failed", reason: "invalid drift action" };
  }
  const previous = input.appliedResources?.find((record) =>
    record.resource === state.action.resource
  );
  return {
    kind: "drift",
    drift: {
      resource: state.action.resource,
      target: detail.target,
      desiredDigest: detail.desiredDigest,
      observedDigest: detail.observedDigest,
      lastAppliedDigest: previous?.digest ?? detail.desiredDigest,
      desiredExecutable: detail.desiredExecutable,
      observedExecutable: detail.observedExecutable,
      desiredMode: detail.desiredMode,
      observedMode: detail.observedMode,
    },
  };
};

const verifyAction = (state: ActionState) => Effect.gen(function*() {
  const progress = yield* CurrentSyncProgress;
  progress?.enter("verifying");
  return yield* verifyResource(state.context).pipe(
    Effect.ensuring(Effect.sync(() => progress?.enter("applying"))),
  );
});

const agentActionResult = (
  input: SynchronizationRunInput,
  state: ActionState,
): Effect.Effect<ActionResult, never, MachineState> =>
  Effect.gen(function*() {
    const detail = state.action.detail;
    if (detail.kind !== "agent-task") {
      return { kind: "failed", reason: "invalid agent action" } satisfies ActionResult;
    }
    const task = input.plan.agentTasks.find((candidate) =>
      candidate.id === detail.taskId
    );
    const agent = input.agent;
    const resolution = input.agentResolution;
    if (
      task === undefined
      || agent?.policy !== "agent-apply"
      || agent.harness === undefined
      || resolution === undefined
    ) {
      return {
        kind: "human",
        human: {
          reason: `Bounded agent task requires an apply-authorized harness: ${detail.summary}`,
          instructions:
            "Configure an agent-apply harness, or resolve the task manually, then rerun synchronization.",
          resource: state.action.resource,
        },
      } satisfies ActionResult;
    }

    input.onMutationStarted?.(state.action.resource);
    const outcome = yield* resolution.resolve({
      policy: agent.policy,
      task,
      harness: agent.harness,
      scheduled: agent.scheduled,
      signal: agent.signal,
    });
    if (outcome.outcome !== "applied") {
      return {
        kind: "human",
        human: {
          reason: `Agent did not apply the requested task: ${detail.summary}`,
          instructions:
            "Review the agent proposal or complete the task manually, then rerun synchronization.",
          resource: state.action.resource,
        },
      } satisfies ActionResult;
    }

    const verification = yield* verifyAction(state);
    if (!verification.passed) {
      return {
        kind: "failed",
        reason: `verification failed for agent task ${state.action.resource}${
          verification.reason === undefined ? "" : `: ${verification.reason}`
        }`,
        verification: { method: verification.method, passed: false },
      } satisfies ActionResult;
    }
    return {
      kind: "verified",
      resource: state.action.resource,
      verification: { method: verification.method, passed: true },
    } satisfies ActionResult;
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        kind: "human",
        human: {
          reason: `The configured agent harness could not resolve the task: ${
            redact(error, input.knownSecrets ?? [])
          }`,
          instructions:
            "Resolve the task manually or adjust the agent harness bounds, then run synchronization again.",
          resource: state.action.resource,
        },
      } satisfies ActionResult)
    ),
  );

export const executeSynchronizationAction = (
  input: SynchronizationRunInput,
  state: ActionState,
): Effect.Effect<ActionResult, never, MachineState> =>
  Effect.gen(function*() {
    const detail = state.action.detail;
    if (detail.kind === "human-action") {
      return {
        kind: "human",
        human: {
          reason: detail.reason,
          instructions: detail.instructions,
          resource: state.action.resource,
          target: detail.target ?? targetPathOf(state),
        },
      } satisfies ActionResult;
    }
    if (detail.kind === "agent-task") {
      return yield* agentActionResult(input, state);
    }
    if (detail.kind === "drift-conflict") {
      return driftResult(input, state);
    }

    return yield* Effect.gen(function*() {
      const prepared = yield* prepareResourceAction(state.context);
      if (state.action.kind !== "no-op") input.onMutationStarted?.(state.action.resource);
      yield* prepared.execute;
      if (detail.kind === "remove-resource") {
        return {
          kind: "verified",
          resource: state.action.resource,
          verification: { method: "owned-resource-removed", passed: true },
        } satisfies ActionResult;
      }
      const verification = yield* verifyAction(state);
      if (!verification.passed) {
        return {
          kind: "failed",
          reason: `verification failed for resource ${state.action.resource}${
            verification.reason === undefined ? "" : `: ${verification.reason}`
          }`,
          verification: { method: verification.method, passed: false },
        } satisfies ActionResult;
      }
      return {
        kind: "verified",
        resource: state.action.resource,
        verification: { method: verification.method, passed: true },
      } satisfies ActionResult;
    }).pipe(
      Effect.catch((error) => {
        const occupiedTarget = detail.kind === "write-file" && detail.noReplace === true
            && error instanceof MachineFilesystemError && /\bEEXIST\b/u.test(error.message)
          ? detail.target
          : undefined;
        return Effect.succeed({
          kind: "failed",
          reason: actionFailureReason(state, error, input.knownSecrets ?? []),
          occupiedTarget,
        } satisfies ActionResult);
      }),
    );
  });

/**
 * Disk requirement of one run: each target's filesystem must hold the bytes
 * written to it (atomic staging writes a temporary sibling beside the target
 * before renaming), plus the fixed safety margin.
 */
export const preflightDisk = (
  input: SynchronizationRunInput,
  statfsImpl?: typeof statfs,
): Effect.Effect<void, InsufficientDiskError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const artifactBytes = new Map(input.artifacts.map((artifact) => [
      artifact.digest,
      BigInt(artifact.content.byteLength),
    ]));
    const desired = new Map(input.revision.desired.map((entry) => [
      entry.resource,
      entry.desired,
    ]));
    const requirements: Array<DiskRequirement> = [];
    for (const action of input.plan.actions) {
      const detail = action.detail;
      const resource = desired.get(action.resource);
      let written: ReadonlyArray<string>;
      if (detail.kind === "write-file") {
        written = [detail.digest];
      } else if (detail.kind === "write-config") {
        written = resource?.kind === "config" ? [resource.digest] : [];
      } else if (detail.kind === "mirror-directory") {
        const adds = new Set(detail.adds);
        written = resource?.kind === "directory" || resource?.kind === "skill"
          ? resource.files.filter((file) => adds.has(file.path)).map((file) => file.digest)
          : [];
      } else {
        continue;
      }
      const bytes = written.reduce(
        (total, digest) => total + (artifactBytes.get(digest) ?? 0n),
        0n,
      );
      if (bytes === 0n) continue;
      const target = yield* machine.normalizePath({ path: detail.target }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (target === undefined) continue;
      requirements.push({ path: target.absolute, bytes });
    }
    yield* requireFreeSpace(requirements, statfsImpl);
  });

/**
 * Refuse a plan that would hand Windows a path it cannot take. With long
 * paths disabled, Win32 file calls stop at MAX_PATH (260 with the terminator)
 * and a new directory must leave room for an 8.3 name (12 fewer).
 */
export const preflightPathLengths = (
  actions: ReadonlyArray<PlannedAction>,
  desired: SynchronizationRunInput["revision"]["desired"],
): Effect.Effect<void, PathTooLongError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const limit = yield* machine.pathLengthLimit();
    if (limit === undefined) return;
    const maximumFile = limit.maximum - 1;
    const maximumDirectory = maximumFile - (limit.longPathsEnabled ? 0 : 12);
    const desiredByResource = new Map(desired.map((entry) => [entry.resource, entry.desired]));
    const resolve = (path: string, base?: MachinePath) =>
      machine.normalizePath({ path, base }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    const check = (path: MachinePath | undefined, kind: PathMutationKind, guarded: boolean) =>
      Effect.gen(function*() {
        if (path === undefined) return;
        const lengths = mutationPathLengths(path.absolute, path.platform === "windows" ? win32 : posix, kind, guarded);
        const fileExcess = lengths.file - maximumFile;
        const directoryExcess = lengths.directory - maximumDirectory;
        if (fileExcess <= 0 && directoryExcess <= 0) return;
        const [requiredLength, maximumLength, what] = fileExcess >= directoryExcess
          ? [lengths.file, maximumFile, "file paths"]
          : [lengths.directory, maximumDirectory, "new directory paths"];
        return yield* new PathTooLongError({
          path: path.absolute,
          requiredLength,
          maximumLength,
          message: `${path.absolute} needs ${requiredLength} characters including Canonfig's staging names, `
            + `but this machine accepts ${what} of at most ${maximumLength} characters`
            + `${limit.longPathsEnabled ? "" : ` because Windows long paths are not enabled (MAX_PATH is ${limit.maximum})`}. `
            + "Nothing was changed. "
            + (limit.longPathsEnabled
              ? "Choose a shorter target path."
              : "Enable Windows long paths (set the DWORD LongPathsEnabled to 1 under "
                + "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem, then start a new session) "
                + "or choose a shorter target path."),
        });
      });
    for (const action of actions) {
      const detail = action.detail;
      if (detail.kind === "write-file" || detail.kind === "write-config") {
        yield* check(yield* resolve(detail.target), "write", false);
      } else if (detail.kind === "mirror-directory") {
        const root = yield* resolve(detail.target);
        if (root === undefined) continue;
        yield* check(root, "directory", false);
        const resource = desiredByResource.get(action.resource);
        const directories = new Set(
          resource?.kind === "directory" || resource?.kind === "skill"
            ? (resource.directories ?? []).map((entry) => entry.path)
            : [],
        );
        for (const relative of directories) {
          yield* check(yield* resolve(relative, root), "directory", true);
        }
        for (const relative of detail.adds) {
          if (directories.has(relative)) continue;
          yield* check(yield* resolve(relative, root), "write", true);
        }
        for (const relative of detail.removes) {
          yield* check(yield* resolve(relative, root), "remove", true);
        }
      } else if (detail.kind === "remove-resource") {
        const target = yield* resolve(detail.target);
        if (target === undefined) continue;
        yield* check(target, "remove", false);
        for (const relative of detail.paths) {
          yield* check(yield* resolve(relative, target), "remove", true);
        }
      }
    }
  });

/**
 * Clean Canonfig's own temporary entries around every filesystem target of a
 * run if an earlier process was killed mid-atomic-write.
 */
export const removeRunTemporaryEntries = (
  actions: ReadonlyArray<PlannedAction>,
  run: RunId,
): Effect.Effect<ReadonlyArray<string>, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = new Map<string, {
      readonly directory: MachinePath;
      readonly authored: boolean;
      recursive: boolean;
    }>();
    const { cache } = yield* machine.userDirectories();
    let uvPreparation: MachinePath | undefined;
    const include = (directory: MachinePath, recursive: boolean, authored = false): void => {
      const key = `${directory.platform}:${directory.platform === "windows"
        ? directory.absolute.toLowerCase()
        : directory.absolute}`;
      const existing = directories.get(key);
      if (existing === undefined) {
        directories.set(key, { directory, authored, recursive });
      } else {
        existing.recursive = !existing.authored && (existing.recursive || recursive);
      }
    };
    for (const action of actions) {
      const detail = action.detail;
      if (detail.kind === "install-tool" && detail.method === "uv") {
        if (uvPreparation === undefined) {
          uvPreparation = yield* machine.normalizePath({
            path: (cache.platform === "windows" ? win32 : posix).join(
              cache.absolute, "canonfig", "uv-preparation", sha256Hex(run),
            ),
          });
          include(uvPreparation, false);
        }
        continue;
      }
      if (
        detail.kind !== "write-file"
        && detail.kind !== "write-config"
        && detail.kind !== "mirror-directory"
        && detail.kind !== "remove-resource"
      ) {
        continue;
      }
      const target = yield* machine.normalizePath({ path: detail.target });
      const paths = target.platform === "windows" ? win32 : posix;
      const authored = classifyAuthoredResourceId(action.resource) !== "other";
      const parent = { platform: target.platform, absolute: paths.dirname(target.absolute) };
      include(parent, false, authored);
      const members = detail.kind === "mirror-directory" ? [...detail.adds, ...detail.removes]
        : detail.kind === "remove-resource" ? detail.paths : [];
      if (detail.kind === "mirror-directory" || members.length > 0) {
        include(target, !authored, authored);
      }
      if (!authored) continue;
      for (const member of members) {
        const parts = member.split(/[\\/]/u);
        if (paths.isAbsolute(member) || /^[A-Za-z]:/u.test(member)
          || parts.some((part) => part === "" || part === "." || part === "..")) {
          return yield* new MachineFilesystemError({
            operation: "clean authored staging", path: member, message: "invalid planned directory member",
          });
        }
        let absolute = target.absolute;
        for (const part of parts.slice(0, -1)) {
          absolute = paths.join(absolute, part);
          include({ platform: target.platform, absolute }, false, authored);
        }
      }
    }
    const removed: Array<string> = [];
    for (const { directory, authored, recursive } of directories.values()) {
      const entries = yield* machine.removeTemporaryEntries({ directory, recursive }).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          authored && /\bENOENT\b/u.test(error.message) ? Effect.succeed([]) : Effect.fail(error)),
      );
      removed.push(...entries);
    }
    if (uvPreparation !== undefined) {
      yield* machine.removeEmptyDirectory({ path: uvPreparation }).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? Effect.void : Effect.fail(error)
        ),
      );
    }
    return removed;
  });

/**
 * Execute one synchronization plan sequentially using atomic file operations.
 * Every verified write or removal stays on disk and is reported in
 * `appliedResources` / `removedResources` so a later sync reconciles cleanly
 * from real disk state without rollback journals.
 */
export type ResourceCommittedChange =
  | { readonly kind: "applied"; readonly record: AppliedResourceRecord }
  | { readonly kind: "removed"; readonly resource: ResourceId };

/**
 * Clean abandoned Canonfig staging entries (`.cf-*.tmp`, `.cf-*.guard`)
 * around previously applied resources and extra managed directories before
 * observing targets under the run lock.
 */
export const cleanupAbandonedStagingEntries = (
  appliedResources: ReadonlyArray<AppliedResourceRecord>,
  extraDirectories: ReadonlyArray<string> = [],
): Effect.Effect<ReadonlyArray<string>, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = new Map<string, {
      readonly directory: MachinePath;
      readonly authored: boolean;
      recursive: boolean;
    }>();
    const include = (directory: MachinePath, recursive: boolean, authored = false): void => {
      const key = `${directory.platform}:${directory.platform === "windows"
        ? directory.absolute.toLowerCase()
        : directory.absolute}`;
      const existing = directories.get(key);
      if (existing === undefined) {
        directories.set(key, { directory, authored, recursive });
      } else {
        existing.recursive = !existing.authored && (existing.recursive || recursive);
      }
    };
    for (const record of appliedResources) {
      if (record.target === undefined) continue;
      if (
        record.kind !== "file"
        && record.kind !== "config"
        && record.kind !== "directory"
        && record.kind !== "skill"
      ) {
        continue;
      }
      const target = yield* machine.normalizePath({ path: record.target });
      const paths = target.platform === "windows" ? win32 : posix;
      const authored = classifyAuthoredResourceId(record.resource) !== "other";
      include({ platform: target.platform, absolute: paths.dirname(target.absolute) }, false, authored);
      if (record.ownership === "DirectoryEntries") {
        include(target, !authored, authored);
        if (authored) {
          for (const entry of record.ownedFiles) {
            const parts = entry.path.split(/[\\/]/u);
            let absolute = target.absolute;
            for (const part of parts.slice(0, -1)) {
              absolute = paths.join(absolute, part);
              include({ platform: target.platform, absolute }, false, authored);
            }
          }
        }
      }
    }
    for (const extra of extraDirectories) {
      const directory = yield* machine.normalizePath({ path: extra });
      include(directory, false, false);
    }
    const removed: Array<string> = [];
    for (const { directory, authored, recursive } of directories.values()) {
      const entries = yield* machine.removeTemporaryEntries({ directory, recursive }).pipe(
        Effect.catchTag("MachineFilesystemError", (error) =>
          authored && /\bENOENT\b/u.test(error.message) ? Effect.succeed([]) : Effect.fail(error)),
      );
      removed.push(...entries);
    }
    return removed;
  });

export const executeSynchronizationPlan = (
  input: SynchronizationRunInput,
  onResourceCommitted?: (change: ResourceCommittedChange) => Effect.Effect<void, StateRepositoryError>,
): Effect.Effect<
  SynchronizationExecutionResult,
  SynchronizationExecutionInputError | StateRepositoryError,
  MachineState
> =>
  Effect.gen(function*() {
    const stats = yield* CurrentSyncProgress;
    const onPartialApplied = onResourceCommitted === undefined
      ? undefined
      : (record: AppliedResourceRecord) => onResourceCommitted({ kind: "applied", record });
    const states = yield* executionContexts(input, executionLimits(input), onPartialApplied);
    const verified = new Set<ResourceId>();
    const appliedByResource = new Map<ResourceId, AppliedResourceRecord>();
    const removedResources = new Set<ResourceId>();
    const verifications: Array<VerificationSummary> = [];
    const lastActionIndex = new Map<ResourceId, number>();
    for (let index = 0; index < states.length; index += 1) {
      lastActionIndex.set(states[index]!.action.resource, index);
    }
    let progress: ActionProgress = startActionProgress(verified, input.held);
    const blocked = new Map<ActionId, ResourceId>();

    for (let index = 0; index < states.length; index += 1) {
      const state = states[index]!;
      const waiting = state.action.detail.kind === "drift-conflict"
        ? undefined
        : blockedByPrerequisite(state.action, blocked, targetPathOf(state));
      // An action with nothing to do cannot start using what is held, so it goes ahead. What comes after it still waits.
      const upstream = waiting === undefined ? undefined : state.action.before.find((id) => blocked.has(id));
      if (upstream !== undefined) blocked.set(state.action.id, blocked.get(upstream)!);
      const result: ActionResult = waiting === undefined || state.action.detail.kind === "no-op"
        ? yield* executeSynchronizationAction(input, state)
        : waiting;
      if ((result.kind === "human" && waiting === undefined) || (result.kind === "drift" && input.held?.blocksNothing.has(state.action.resource) !== true)) {
        blocked.set(state.action.id, state.action.resource);
      }
      if ("verification" in result && result.verification !== undefined) {
        verifications.push(result.verification);
      }
      const isRemoval = result.kind === "verified"
        && result.resource !== undefined
        && (state.action.detail.kind === "remove-resource"
          || input.revision.removedResources?.includes(result.resource) === true);
      if (isRemoval && result.resource !== undefined) {
        removedResources.add(result.resource);
      }
      // Nobody can settle Canonfig's own hook runtime, and the item it waits for is reported already.
      if (result !== waiting || !state.action.resource.startsWith("runtime:")) {
        progress = yield* reduceActionResult(progress, result);
      }
      if (
        result.kind === "verified"
        && result.resource !== undefined
        && lastActionIndex.get(result.resource) === index
      ) {
        if (isRemoval) {
          if (onResourceCommitted !== undefined) {
            yield* onResourceCommitted({ kind: "removed", resource: result.resource });
          }
        } else if (![...blocked.values()].includes(result.resource)) {
          const record = appliedResourceFor(input, state, yield* now());
          if (record !== undefined) {
            appliedByResource.set(result.resource, record);
            // Commit mutating actions immediately so an interrupted or killed
            // process leaves applied_resources in sync with what already landed
            // atomically on disk, letting the next `sync --apply` resume cleanly.
            if (onResourceCommitted !== undefined && state.action.kind !== "no-op") {
              yield* onResourceCommitted({ kind: "applied", record });
            }
          }
        }
      }
      if (stats) stats.actionsProcessed++;
      // Drift holds one item and what depends on it. Only a failure stops the run, since the machine may be the cause.
      if (result.kind === "failed") break;
    }

    const outcome = actionProgressOutcome(input.id, progress);

    return {
      outcome,
      appliedResources: [...appliedByResource.values()],
      removedResources: [...removedResources].sort(),
      verifications,
    };
  });

export const executionFollower = (input: SynchronizationRunInput) =>
  Schema.decodeUnknownEffect(FollowerId)(input.plan.follower).pipe(
    Effect.mapError((error) =>
      new InvalidExecutionPlanError({ message: String(error) })
    ),
  );

export const executionRevision = (input: SynchronizationRunInput) =>
  Schema.decodeUnknownEffect(ProfileRevisionId)(input.plan.revision).pipe(
    Effect.mapError((error) =>
      new InvalidExecutionPlanError({ message: String(error) })
    ),
  );
