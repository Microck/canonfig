import { Clock, Effect, Layer, Option } from "effect";

import { AgentResolution } from "../agent/agent-resolution.service.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  executeSynchronizationPlan,
  executionFollower,
  executionRevision,
  preflightDisk,
  preflightPathLengths,
  removeRunTemporaryEntries,
} from "./executor.ts";
import { RunOutcomeFollowUpError } from "./synchronization.errors.ts";
import { Synchronization } from "./synchronization.service.ts";

const makeSynchronization = Effect.gen(function*() {
  const repository = yield* StateRepository;
  const machine = yield* MachineState;
  const agentResolution = Option.getOrUndefined(
    yield* Effect.serviceOption(AgentResolution),
  );

  return Synchronization.of({
    run: (input) =>
      Effect.gen(function*() {
        const follower = yield* executionFollower(input);
        const revision = yield* executionRevision(input);
        const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString();

        yield* preflightPathLengths(input.plan.actions, input.revision.desired).pipe(
          Effect.provideService(MachineState, machine),
        );
        yield* preflightDisk(input).pipe(Effect.provideService(MachineState, machine));
        yield* removeRunTemporaryEntries(input.plan.actions, input.id).pipe(
          Effect.provideService(MachineState, machine),
        );

        const result = yield* executeSynchronizationPlan(
          {
            ...input,
            agentResolution: input.agentResolution ?? agentResolution,
          },
          (change) => repository.recordAppliedResourceChange(follower, input.id, change),
        ).pipe(Effect.provideService(MachineState, machine));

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
      }),
  });
});

export const SynchronizationLive = Layer.effect(
  Synchronization,
  makeSynchronization,
);

export const synchronizationLayer = SynchronizationLive;
