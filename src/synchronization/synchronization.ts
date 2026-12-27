import { Clock, Effect } from "effect";

import { CurrentSyncProgress } from "./sync-progress.ts";
import { makeAgentResolverWithSecrets } from "../agent/agent-resolution.ts";
import type { SynchronizationOutcome } from "../domain/synchronization.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { StateRepositoryError } from "../state/state-repository.errors.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  executeSynchronizationPlan,
  executionFollower,
  executionRevision,
  preflightDisk,
  preflightPathLengths,
  removeRunTemporaryEntries,
} from "./executor.ts";
import {
  RunOutcomeFollowUpError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";
import type { SynchronizationRunInput } from "./synchronization.types.ts";

/** Atomic-write apply boundary for recorded synchronization plans. */
export const runSynchronization = (
  input: SynchronizationRunInput,
): Effect.Effect<
  SynchronizationOutcome,
  StateRepositoryError | SynchronizationExecutionInputError,
  MachineState | StateRepository
> =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    const machine = yield* MachineState;
    const agentResolution = input.agentResolution ?? (yield* makeAgentResolverWithSecrets());
    const follower = yield* executionFollower(input);
    const revision = yield* executionRevision(input);
    const progress = yield* CurrentSyncProgress;
    if (progress) progress.totalActions = input.plan.actions.length;
    progress?.enter("preflight");
    const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString();

    yield* preflightPathLengths(input.plan.actions, input.revision.desired).pipe(
      Effect.provideService(MachineState, machine),
    );
    yield* preflightDisk(input).pipe(Effect.provideService(MachineState, machine));
    yield* removeRunTemporaryEntries(input.plan.actions, input.id).pipe(
      Effect.provideService(MachineState, machine),
    );

    progress?.enter("applying");
    const result = yield* executeSynchronizationPlan(
      {
        ...input,
        agentResolution,
      },
      (change) => repository.recordAppliedResourceChange(follower, input.id, change),
    ).pipe(Effect.provideService(MachineState, machine));

    progress?.enter("finishing");
    const completedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const archiveRun = "origin" in input.revision && (input.revision.origin === "archive" || input.revision.origin === "snapshot");
    const preserveFailure = archiveRun && result.outcome.outcome !== "Converged";
    const passedVerifications = result.verifications.filter((entry) => entry.passed);
    yield* repository.recordCompletedRun({
      id: input.id,
      follower,
      revision,
      startedAt,
      completedAt,
      outcome: result.outcome,
      evidence: {
        run: input.id,
        revision,
        outcome: result.outcome.outcome,
        completedAt,
        totalActions: input.plan.actions.length,
        syncStats: progress?.snapshot(),
        mutatingActions: input.plan.actions.filter((action) =>
          action.kind === "write-file"
          || action.kind === "write-config"
          || action.kind === "mirror-directory"
          || action.kind === "remove-resource"
          || action.kind === "install-tool"
        ).length,
        verifiedActions: result.verifications.length,
        passedVerifications: passedVerifications.length,
        passedVerificationMethods: [...new Set(passedVerifications.map((entry) => entry.method))].sort(),
      },
      appliedResources: result.appliedResources,
      removedResources: result.removedResources,
      recordDeploymentReceipt: true,
    }).pipe(Effect.mapError((error) => preserveFailure
      ? new RunOutcomeFollowUpError({ executionOutcome: result.outcome, step: "record" })
      : error));
    return result.outcome;
  });
