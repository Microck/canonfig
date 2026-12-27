import { Effect, Schema } from "effect";

import {
  ActionId,
  AgentTaskId,
  BlobId,
} from "../domain/brand.ts";
import {
  validateResourcePathConflicts,
  normalizedTargetPath,
  type PublishedResource,
} from "../domain/profile.ts";
import type { VerificationInput } from "../domain/profile.ts";
import { policyCompatibleWithKind } from "../domain/resource.ts";
import type {
  ActionDetail,
  AppliedResourceRecord,
  ObservedResourceState,
  PlannedAction,
} from "../domain/synchronization.ts";
import { asJson, canonicalJson, sha256Hex } from "../profile/profile-codec.ts";
import {
  DuplicatePlannerInputError,
  MissingBlobMetadataError,
  MissingDesiredResourceError,
  MissingObservedResourceError,
  PlannerDependencyCycleError,
  PlannerConflictingResourcePathError,
  PlannerInvalidRecipeError,
  PlannerInvalidResourcePathError,
  PlannerMissingDependencyError,
  PlannerPolicyKindMismatchError,
  PlannerTextCompositionError,
  PlannerResourceKindMismatchError,
  PlannerVerificationContentMismatchError,
  PlannerVerificationKindMismatchError,
  type SynchronizationPlanningError,
} from "./synchronization.errors.ts";
import {
  isMissingAutomaticRecipeVersion,
  recipeValidationIssue,
} from "../domain/recipe-versions.ts";
import {
  desiredDirectoryEntries,
  planRemoved,
  planRemoveTarget,
  planResource,
  type ResourceActionDraft,
} from "./resource-plans.ts";
import type {
  AvailableBlob,
  DesiredResource,
  PlannedAgentTask,
  PlannedSynchronization,
  SynchronizationPlannerInput,
  SynchronizationAgentConfiguration,
} from "./synchronization.types.ts";

const compareText = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

const sortedUnique = <Value extends string>(values: ReadonlyArray<Value>): ReadonlyArray<Value> =>
  [...new Set(values)].sort(compareText);

const actionId = (value: string) => Schema.decodeUnknownSync(ActionId)(value);
const agentTaskId = (value: string) => Schema.decodeUnknownSync(AgentTaskId)(value);

interface IndexedPlannerInput {
  readonly resources: ReadonlyMap<string, PublishedResource>;
  readonly desired: ReadonlyMap<string, DesiredResource>;
  readonly verification: ReadonlyMap<string, VerificationInput>;
  readonly observed: ReadonlyMap<string, ObservedResourceState>;
  readonly resolvedTargets: ReadonlyMap<string, string>;
  readonly applied: ReadonlyMap<string, AppliedResourceRecord>;
  readonly blobs: ReadonlyMap<string, AvailableBlob>;
}

type IndexResult =
  | { readonly ok: true; readonly indexed: IndexedPlannerInput }
  | { readonly ok: false; readonly error: SynchronizationPlanningError };

const indexUnique = <Value>(
  collection: string,
  entries: ReadonlyArray<readonly [string, Value]>,
): ReadonlyMap<string, Value> | DuplicatePlannerInputError => {
  const indexed = new Map<string, Value>();
  for (const [id, value] of entries) {
    if (indexed.has(id)) return new DuplicatePlannerInputError({ collection, id });
    indexed.set(id, value);
  }
  return indexed;
};

/**
 * Indexes content-addressed blobs, collapsing legitimate repeats.
 *
 * A blob's id is the digest of its content, so two resources whose published
 * specifications are identical name one blob by design: sharing is the point of
 * a content-addressed store. Rejecting the repeat made every plan fail for a
 * profile that declared, for instance, two files with the same contents, and
 * the follower could never converge.
 *
 * A repeat that disagrees about its size is a different matter. Two different
 * contents cannot share a digest, so that is an integrity problem rather than
 * sharing, and it is still rejected.
 */
const indexBlobs = (
  entries: ReadonlyArray<AvailableBlob>,
): ReadonlyMap<string, AvailableBlob> | DuplicatePlannerInputError => {
  const indexed = new Map<string, AvailableBlob>();
  for (const blob of entries) {
    const existing = indexed.get(blob.id);
    if (existing !== undefined) {
      if (existing.bytes !== blob.bytes) {
        return new DuplicatePlannerInputError({
          collection: "revision.blobs",
          id: blob.id,
        });
      }
      continue;
    }
    indexed.set(blob.id, blob);
  }
  return indexed;
};

const isDuplicateInputError = (
  value: ReadonlyMap<string, unknown> | DuplicatePlannerInputError,
): value is DuplicatePlannerInputError => value instanceof DuplicatePlannerInputError;

const indexInput = (input: SynchronizationPlannerInput): IndexResult => {
  const resources = indexUnique(
    "revision.resources",
    input.revision.resources.map((resource) => [resource.id, resource] as const),
  );
  if (isDuplicateInputError(resources)) return { ok: false, error: resources };
  const desired = indexUnique(
    "revision.desired",
    input.revision.desired.map((entry) => [entry.resource, entry.desired] as const),
  );
  if (isDuplicateInputError(desired)) return { ok: false, error: desired };
  const verification = indexUnique(
    "revision.desired",
    input.revision.desired.map((entry) => [entry.resource, entry.verification] as const),
  );
  if (isDuplicateInputError(verification)) return { ok: false, error: verification };
  const observed = indexUnique(
    "observedState.resources",
    input.observedState.resources.map((entry) => [entry.resource, entry.observed] as const),
  );
  if (isDuplicateInputError(observed)) return { ok: false, error: observed };
  const applied = indexUnique(
    "appliedResources",
    input.appliedResources.map((entry) => [entry.resource, entry] as const),
  );
  if (isDuplicateInputError(applied)) return { ok: false, error: applied };
  const blobs = indexBlobs(input.revision.blobs);
  if (isDuplicateInputError(blobs)) return { ok: false, error: blobs };
  return {
    ok: true,
    indexed: { resources, desired, verification, observed, applied, blobs,
      resolvedTargets: new Map(input.observedState.resources.flatMap((entry) =>
        entry.resolvedTarget === undefined ? [] : [[entry.resource, entry.resolvedTarget] as const])),
    },
  };
};

type ResourceOrderResult =
  | { readonly ok: true; readonly resources: ReadonlyArray<PublishedResource> }
  | { readonly ok: false; readonly error: SynchronizationPlanningError };

const verificationCompatibleWithDesired = (
  kind: PublishedResource["kind"],
  desired: DesiredResource,
  method: VerificationInput["method"],
): boolean => {
  if (kind === "file") {
    if (desired.kind !== "file") return false;
    return desired.symlinkTo === undefined
      ? method === "digest"
      : method === "symlink";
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

const findDependencyCycle = (
  ids: ReadonlyArray<string>,
  dependenciesOf: (id: string) => ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  const active: Array<string> = [];
  const complete = new Set<string>();
  const visit = (id: string): ReadonlyArray<string> | undefined => {
    if (complete.has(id)) return undefined;
    const activeIndex = active.indexOf(id);
    if (activeIndex >= 0) return [...active.slice(activeIndex), id];
    active.push(id);
    for (const dependency of dependenciesOf(id)) {
      const cycle = visit(dependency);
      if (cycle !== undefined) return cycle;
    }
    active.pop();
    complete.add(id);
    return undefined;
  };
  for (const id of ids) {
    const cycle = visit(id);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
};

const orderResources = (
  resources: ReadonlyMap<string, PublishedResource>,
): ResourceOrderResult => {
  for (const resource of resources.values()) {
    for (const dependency of resource.dependsOn) {
      if (!resources.has(dependency)) {
        return {
          ok: false,
          error: new PlannerMissingDependencyError({
            resource: resource.id,
            dependency,
          }),
        };
      }
    }
  }

  const allIds = [...resources.keys()].sort(compareText);
  const cycle = findDependencyCycle(
    allIds,
    (id) => sortedUnique(resources.get(id)?.dependsOn ?? []),
  );
  if (cycle !== undefined) {
    return { ok: false, error: new PlannerDependencyCycleError({ cycle }) };
  }
  return {
    ok: true,
    resources: allIds.map((id) => resources.get(id)!),
  };
};

const isFilesystemResource = (resource: PublishedResource): boolean =>
  resource.kind !== "tool" && resource.kind !== "credential";

const targetPathsOverlap = (left: string, right: string): boolean =>
  left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

/**
 * Topologically order every active and retired resource over one unified
 * dependency graph combining declared `dependsOn` edges with implicit
 * `retired -> activeSuccessor` edges whenever a retired and an active
 * filesystem resource share or overlap a target path. Among currently ready
 * nodes, retirements run first, then active prerequisites needed by a waiting
 * retirement, then remaining active resources (tie-breaking by resource id).
 */
const orderExecutionResources = (
  indexed: IndexedPlannerInput,
  platform: SynchronizationPlannerInput["observedState"]["platform"],
  removedResources: ReadonlySet<string>,
): ResourceOrderResult => {
  const allIds = [...indexed.resources.keys()].sort(compareText);
  const predecessors = new Map<string, Set<string>>();
  for (const id of allIds) {
    predecessors.set(id, new Set(indexed.resources.get(id)!.dependsOn));
  }
  const normalizedTargets = new Map<string, string>();
  for (const id of allIds) {
    const resource = indexed.resources.get(id)!;
    if (!isFilesystemResource(resource)) continue;
    normalizedTargets.set(
      id,
      normalizedTargetPath(indexed.resolvedTargets.get(id) ?? resource.target, platform),
    );
  }
  const retiredFilesystemIds = allIds.filter((id) =>
    removedResources.has(id) && normalizedTargets.has(id)
  );
  const activeFilesystemIds = allIds.filter((id) =>
    !removedResources.has(id) && normalizedTargets.has(id)
  );
  for (const retiredId of retiredFilesystemIds) {
    const retiredTarget = normalizedTargets.get(retiredId)!;
    for (const activeId of activeFilesystemIds) {
      if (targetPathsOverlap(retiredTarget, normalizedTargets.get(activeId)!)) {
        predecessors.get(activeId)!.add(retiredId);
      }
    }
  }
  const sortedPredecessors = new Map<string, ReadonlyArray<string>>(
    allIds.map((id) => [id, sortedUnique([...predecessors.get(id)!])] as const),
  );
  const cycle = findDependencyCycle(allIds, (id) => sortedPredecessors.get(id) ?? []);
  if (cycle !== undefined) {
    return { ok: false, error: new PlannerDependencyCycleError({ cycle }) };
  }

  const neededByRetired = new Set<string>();
  const visited = new Set<string>();
  const stack: Array<string> = [];
  for (const id of allIds) {
    if (!removedResources.has(id)) continue;
    visited.add(id);
    stack.push(id);
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const dependency of sortedPredecessors.get(current) ?? []) {
      if (visited.has(dependency)) continue;
      visited.add(dependency);
      if (!removedResources.has(dependency)) neededByRetired.add(dependency);
      stack.push(dependency);
    }
  }

  const dependents = new Map<string, Array<string>>(allIds.map((id) => [id, []] as const));
  const inDegree = new Map<string, number>();
  for (const id of allIds) {
    const deps = sortedPredecessors.get(id)!;
    inDegree.set(id, deps.length);
    for (const dependency of deps) dependents.get(dependency)!.push(id);
  }
  const priorityOf = (id: string): number =>
    removedResources.has(id) ? 0 : neededByRetired.has(id) ? 1 : 2;
  const compareReady = (left: string, right: string): number =>
    priorityOf(left) - priorityOf(right) || compareText(left, right);

  const ready = allIds.filter((id) => inDegree.get(id) === 0).sort(compareReady);
  const ordered: Array<PublishedResource> = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(indexed.resources.get(current)!);
    let added = false;
    for (const dependent of dependents.get(current) ?? []) {
      const remaining = inDegree.get(dependent)! - 1;
      inDegree.set(dependent, remaining);
      if (remaining === 0) {
        ready.push(dependent);
        added = true;
      }
    }
    if (added) ready.sort(compareReady);
  }
  return { ok: true, resources: ordered };
};

const validateResourceInputs = (
  resources: ReadonlyArray<PublishedResource>,
  indexed: IndexedPlannerInput,
  platform: SynchronizationPlannerInput["observedState"]["platform"],
  retired: ReadonlySet<string>,
): SynchronizationPlanningError | undefined => {
  for (const resource of resources) {
    if (!policyCompatibleWithKind(resource.kind, resource.policy)) {
      return new PlannerPolicyKindMismatchError({
        resource: resource.id,
        kind: resource.kind,
        policy: resource.policy,
      });
    }
    const desired = indexed.desired.get(resource.id);
    if (desired === undefined) return new MissingDesiredResourceError({ resource: resource.id });
    if (desired.kind !== resource.kind) {
      return new PlannerResourceKindMismatchError({
        resource: resource.id,
        publishedKind: resource.kind,
        desiredKind: desired.kind,
      });
    }
    if (resource.policy === "append-local" && desired.kind === "file"
      && (desired.symlinkTo !== undefined || desired.executable || ((desired.mode ?? 0) & 0o111) !== 0)) {
      return new PlannerTextCompositionError({
        resource: resource.id,
        reason: "append-local requires a non-executable regular text file",
      });
    }
    const verification = indexed.verification.get(resource.id);
    if (
      verification === undefined
      || !verificationCompatibleWithDesired(resource.kind, desired, verification.method)
    ) {
      return new PlannerVerificationKindMismatchError({
        resource: resource.id,
        kind: resource.kind,
        method: verification?.method ?? "missing",
      });
    }
    if (
      verification !== undefined
      && desired.kind === "file"
      && (
        desired.symlinkTo === undefined
          && verification.method === "digest"
          && verification.digest !== desired.digest
        || desired.symlinkTo !== undefined
          && verification.method === "symlink"
          && verification.target !== desired.symlinkTo
      )
    ) {
      return new PlannerVerificationContentMismatchError({
        resource: resource.id,
        kind: resource.kind,
        method: verification.method,
        reason: desired.symlinkTo === undefined
          ? "digest verification does not match authored file content"
          : "symlink verification target does not match authored symlink target",
      });
    }
    if (desired.kind === "tool") {
      for (const recipe of desired.recipes) {
        const reason = recipeValidationIssue(recipe)?.reason;
        if (reason !== undefined && !isMissingAutomaticRecipeVersion(recipe)) {
          return new PlannerInvalidRecipeError({
            resource: resource.id,
            method: recipe.method,
            package: recipe.package,
            reason,
          });
        }
      }
    }
    if (!indexed.observed.has(resource.id)) {
      return new MissingObservedResourceError({ resource: resource.id });
    }
  }
  const claims = resources.map((resource) => {
    const desired = indexed.desired.get(resource.id);
    const entries = desired?.kind === "directory" || desired?.kind === "skill"
      ? desiredDirectoryEntries(desired).map((entry) => ({
        path: entry.path,
        kind: "objectKind" in entry && entry.objectKind === "directory"
          ? "directory" as const
          : "leaf" as const,
      }))
      : [];
    return {
      id: resource.id,
      kind: resource.kind,
      target: resource.target,
      entries,
    };
  });
  // Active profile claims still must be mutually valid. Historical claims are
  // validated individually: their overlap is a lifecycle transition, not an
  // invalid Source profile, and is sequenced below.
  const resolvedClaims = claims.map((claim) => ({ ...claim,
    target: indexed.resolvedTargets.get(claim.id) ?? claim.target,
  }));
  const pathErrors = [
    // Resolve aliases for conflicts, never to erase invalid authored syntax.
    ...claims.flatMap((claim) => validateResourcePathConflicts([claim], platform)),
    ...validateResourcePathConflicts(resolvedClaims.filter((claim) => !retired.has(claim.id)), platform),
  ];
  const pathError = pathErrors[0];
  if (pathError?._tag === "InvalidTargetError") {
    return new PlannerInvalidResourcePathError({
      resource: pathError.id,
      path: pathError.target,
      reason: pathError.reason,
    });
  }
  if (pathError?._tag === "ConflictingResourceTargetError") {
    return new PlannerConflictingResourcePathError({
      resource: pathError.id,
      path: pathError.target,
      conflictsWith: pathError.conflictsWith,
      reason: pathError.reason,
    });
  }
  return undefined;
};

interface TransferPlan {
  readonly actions: ReadonlyArray<PlannedAction>;
  readonly byBlob: ReadonlyMap<string, ActionId>;
  readonly requiredBlobs: ReadonlyArray<BlobId>;
}

type TransferResult =
  | { readonly ok: true; readonly transfer: TransferPlan }
  | { readonly ok: false; readonly error: MissingBlobMetadataError };

const planTransfers = (
  resources: ReadonlyArray<PublishedResource>,
  indexed: IndexedPlannerInput,
  availableBlobs: ReadonlySet<string>,
): TransferResult => {
  const blobOwners = new Map<string, string>();
  for (const resource of resources) {
    for (const blob of resource.blobs) {
      const owner = blobOwners.get(blob);
      if (owner === undefined || compareText(resource.id, owner) < 0) {
        blobOwners.set(blob, resource.id);
      }
    }
  }
  const required = [...blobOwners.keys()]
    .filter((blob) => !availableBlobs.has(blob))
    .sort(compareText);
  const actions: Array<PlannedAction> = [];
  const byBlob = new Map<string, ActionId>();
  for (const blob of required) {
    const metadata = indexed.blobs.get(blob);
    const owner = blobOwners.get(blob);
    if (metadata === undefined || owner === undefined) {
      return {
        ok: false,
        error: new MissingBlobMetadataError({
          resource: owner ?? "$unknown",
          blob,
        }),
      };
    }
    // Plain revision bundles deliver all blobs ahead of execution; no transfer action is emitted.
  }
  return {
    ok: true,
    transfer: {
      actions,
      byBlob,
      requiredBlobs: required.map((blob) => Schema.decodeUnknownSync(BlobId)(blob)),
    },
  };
};

interface MaterializedDraft {
  readonly action: PlannedAction;
  readonly task?: PlannedAgentTask | undefined;
}

const materializeDraft = (
  draft: ResourceActionDraft,
  resource: PublishedResource,
  ordinal: number,
  prerequisites: ReadonlyArray<ActionId>,
): MaterializedDraft => {
  const id = actionId(`action:${resource.id}:${ordinal}:${draft.kind}`);
  if (draft.detail.kind === "agent-task") {
    const taskId = agentTaskId(`agent:${resource.id}:${ordinal}`);
    const task = draft.task;
    const detail: ActionDetail = {
      kind: "agent-task",
      taskId,
      summary: draft.detail.summary,
    };
    return {
      action: {
        id,
        resource: resource.id,
        kind: "agent-task",
        detail,
        before: sortedUnique(prerequisites),
      },
      task: task === undefined
        ? undefined
        : {
          ...task,
          id: taskId,
        },
    };
  }
  return {
    action: {
      id,
      resource: resource.id,
      kind: draft.detail.kind,
      detail: draft.detail,
      before: sortedUnique(prerequisites),
    },
  };
};

interface PlanBody {
  readonly revision: string;
  readonly follower: string;
  readonly requiredBlobs: ReadonlyArray<BlobId>;
  readonly actions: ReadonlyArray<PlannedAction>;
  readonly agentTasks: ReadonlyArray<PlannedAgentTask>;
}

const encodePlan = (body: PlanBody): string => {
  const json = JSON.parse(JSON.stringify(body));
  return canonicalJson(Schema.decodeUnknownSync(Schema.MutableJson)(json));
};

const buildPlan = (
  input: SynchronizationPlannerInput,
  indexed: IndexedPlannerInput,
  orderedResources: ReadonlyArray<PublishedResource>,
  transfer: TransferPlan,
): PlannedSynchronization => {
  const actions: Array<PlannedAction> = [...transfer.actions];
  const tasks: Array<PlannedAgentTask> = [];
  const terminalByResource = new Map<string, ActionId>();
  const removedResources = new Set(input.revision.removedResources ?? []);
  const removeTargets = new Set(input.removeTargets);

  const normalize = (path: string) => normalizedTargetPath(path, input.observedState.platform);
  const activeResources = orderedResources.filter((resource) => !removedResources.has(resource.id));
  const removedPaths = new Set<string>();
  const retirementActions: Array<ActionId> = [];
  const heldRetirements: Array<{ readonly action: ActionId; readonly target: string }> = [];
  for (const resource of orderedResources) {
    const desired = indexed.desired.get(resource.id);
    const observed = indexed.observed.get(resource.id);
    if (desired === undefined || observed === undefined) continue;
    const retired = removedResources.has(resource.id);
    const target = normalize(indexed.resolvedTargets.get(resource.id) ?? resource.target);
    const removed = (path: string): boolean => {
      const segments = path.split("/");
      while (segments.length > 0) {
        if (removedPaths.has(segments.join("/"))) return true;
        segments.pop();
      }
      return false;
    };
    // Plan against the state produced by preceding owned removals. Otherwise a
    // same-content rename becomes a no-op after deleting its previous owner.
    const projected: ObservedResourceState = retired || !isFilesystemResource(resource) ? observed
      : removed(target) ? { state: "absent" }
      : observed.state === "directory" ? { ...observed,
        files: observed.files.filter((file) => !removed(normalize(`${target}/${file.path}`))),
        runtimeArtifacts: observed.runtimeArtifacts?.filter((path) => !removed(normalize(`${target}/${path}`))),
      } : observed;
    const context = {
      resource,
      desired,
      observed: projected,
      applied: indexed.applied.get(resource.id),
      platform: input.observedState.platform,
      noReplace: input.noReplace,
    };
    const settleFirst = input.settleFirst?.get(resource.id);
    let drafts: ReadonlyArray<ResourceActionDraft> = settleFirst !== undefined
      ? [{ kind: "human-action", detail: { kind: "human-action", reason: settleFirst.reason, instructions: settleFirst.instructions, target: settleFirst.target } }]
      : removeTargets.has(resource.id) ? planRemoveTarget(context) : retired ? planRemoved(context) : planResource(context);
    const successors = retired && isFilesystemResource(resource) ? activeResources.filter((next) =>
      isFilesystemResource(next) && targetPathsOverlap(target, normalize(indexed.resolvedTargets.get(next.id) ?? next.target))) : [];
    if (successors.length > 0) {
      const retainsContent = resource.policy === "append-local" || resource.kind === "config" && resource.policy !== "replace";
      const retainedDirectoryRoot = (resource.kind === "directory" || resource.kind === "skill")
        && successors.some((next) => next.kind !== "directory" && next.kind !== "skill" && normalize(indexed.resolvedTargets.get(next.id) ?? next.target) === target);
      if (observed.state !== "absent" && (drafts.length === 0 || retainsContent || retainedDirectoryRoot)) {
        drafts = [{ kind: "human-action", detail: {
          kind: "human-action",
          reason: `Ownership transfer from ${resource.id} to ${successors.map((next) => next.id).join(", ")} needs review at ${resource.target}`,
          instructions: "The previous resource has local changes or retained content that cannot be removed safely. Review and relocate that content or restore the previously applied state, then replan. Canonfig has not overwritten it.",
        } }];
      }
    }
    const resourcePrerequisites: Array<ActionId> = retired ? [] : [
      ...retirementActions,
      ...heldRetirements.flatMap((retirement) => isFilesystemResource(resource) && targetPathsOverlap(target, retirement.target) ? [retirement.action] : []),
    ];
    for (const dependency of sortedUnique(resource.dependsOn)) {
      const terminal = terminalByResource.get(dependency);
      if (terminal !== undefined) resourcePrerequisites.push(terminal);
    }
    for (const blob of sortedUnique(resource.blobs)) {
      const transferAction = transfer.byBlob.get(blob);
      if (transferAction !== undefined) resourcePrerequisites.push(transferAction);
    }
    let previous: ActionId | undefined;
    for (let ordinal = 0; ordinal < drafts.length; ordinal += 1) {
      const prerequisites = previous === undefined
        ? resourcePrerequisites
        : [...resourcePrerequisites, previous];
      const materialized = materializeDraft(
        drafts[ordinal],
        resource,
        ordinal,
        prerequisites,
      );
      actions.push(materialized.action);
      if (materialized.task !== undefined) tasks.push(materialized.task);
      previous = materialized.action.id;
    }
    if (previous !== undefined) {
      terminalByResource.set(resource.id, previous);
      // Replacements wait for removals. A removal that is held for a person, or waits for one, makes only what overlaps it wait.
      const held = settleFirst !== undefined || drafts.at(-1)?.kind === "drift-conflict"
        || resourcePrerequisites.some((id) => heldRetirements.some(({ action }) => action === id));
      if (retired && held) heldRetirements.push({ action: previous, target });
      else if (retired) retirementActions.push(previous);
    }
    if (retired) for (const draft of drafts) {
      if (draft.detail.kind !== "remove-resource") continue;
      if (resource.kind === "directory" || resource.kind === "skill") {
        for (const path of draft.detail.paths) removedPaths.add(normalize(`${target}/${path}`));
      } else if (resource.policy !== "append-local" && !(resource.kind === "config" && resource.policy !== "replace")) {
        removedPaths.add(target);
      }
    }
  }

  const body: PlanBody = {
    revision: input.revision.id,
    follower: input.follower,
    requiredBlobs: transfer.requiredBlobs,
    actions,
    agentTasks: tasks,
  };
  const encoded = encodePlan(body);
  return {
    ...body,
    digest: sha256Hex(encoded),
    encoded,
  };
};

/** Pure planner entry point. Expected contract failures use the typed error channel. */
export const planSynchronization = (
  input: SynchronizationPlannerInput,
): Effect.Effect<PlannedSynchronization, SynchronizationPlanningError> =>
  Effect.suspend(() => {
    const indexResult = indexInput(input);
    if (!indexResult.ok) return Effect.fail(indexResult.error);
    const orderResult = orderResources(indexResult.indexed.resources);
    if (!orderResult.ok) return Effect.fail(orderResult.error);
    const removedResources = new Set<string>(input.revision.removedResources ?? []);
    const validationError = validateResourceInputs(
      orderResult.resources,
      indexResult.indexed,
      input.observedState.platform,
      removedResources,
    );
    if (validationError !== undefined) return Effect.fail(validationError);
    const executionOrderResult = orderExecutionResources(
      indexResult.indexed,
      input.observedState.platform,
      removedResources,
    );
    if (!executionOrderResult.ok) return Effect.fail(executionOrderResult.error);
    const transferResult = planTransfers(
      executionOrderResult.resources,
      indexResult.indexed,
      new Set(input.observedState.availableBlobs),
    );
    if (!transferResult.ok) return Effect.fail(transferResult.error);
    return Effect.succeed(buildPlan(
      input,
      indexResult.indexed,
      executionOrderResult.resources,
      transferResult.transfer,
    ));
  });

/** Bind executable actions and write policy, not transport counters or agent proposal timing. */
export const synchronizationReviewDigest = (
  plan: PlannedSynchronization,
  backup: boolean,
  agent?: Pick<SynchronizationAgentConfiguration, "policy" | "harness">,
  shieldDigest?: string,
) => sha256Hex(canonicalJson(asJson({
  shieldDigest,
  plan: plan.digest,
  backup,
  agent: plan.agentTasks.length === 0 || agent === undefined ? null : { policy: agent.policy, harness: agent.harness ?? null },
})));
