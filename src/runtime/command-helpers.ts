import { Effect, Option, Schema } from "effect";

import type { CliFailureCategory } from "../cli/exit-codes.ts";
import {
  describeRuntimeError,
  type TaggedRuntimeError,
} from "../cli/failure-taxonomy.ts";
import { CliCommandFailure, type CliPayload } from "../cli/source-commands.ts";
import { SynchronizationOutcomeSchema } from "../domain/synchronization.ts";
import {
  desiredScheduleInput,
  type ResolvedScheduleInput,
  scheduleAvailableDetail,
} from "../schedule/schedule-manager.types.ts";
import type { StateRepository } from "../state/state-repository.service.ts";
import type { FollowerSynchronizationConfiguration } from "../synchronization/follower-sync-config.ts";
import type {
  DoctorAgentConfiguration,
  DoctorSourceConfiguration,
} from "./doctor.ts";

export interface RuntimeLayerOptions {
  readonly statePath?: string | undefined;
  readonly doctorSource?: DoctorSourceConfiguration | undefined;
  readonly doctorAgent?: DoctorAgentConfiguration | undefined;
}

export const doctorSourceFromEnvironment = (): DoctorSourceConfiguration | undefined => {
  const endpoint = process.env.CANONFIG_SOURCE_ENDPOINT;
  const tlsFingerprint = process.env.CANONFIG_SOURCE_TLS_FINGERPRINT;
  const credentialReference = process.env.CANONFIG_SOURCE_CREDENTIAL_REFERENCE;
  if (
    endpoint === undefined
    && tlsFingerprint === undefined
    && credentialReference === undefined
  ) return undefined;
  return {
    endpoint: endpoint ?? "",
    tlsFingerprint: tlsFingerprint ?? "",
    credentialReference: credentialReference ?? "",
  };
};

export const doctorAgentFromEnvironment = (): DoctorAgentConfiguration | undefined => {
  const adapter = process.env.CANONFIG_AGENT_ADAPTER;
  const executable = process.env.CANONFIG_AGENT_EXECUTABLE;
  if (adapter === undefined && executable === undefined) return undefined;
  return {
    adapter: adapter ?? "",
    executable: executable ?? "",
  };
};

export const payload = <Value>(value: Value): CliPayload =>
  Schema.decodeUnknownSync(Schema.MutableJson)(
    JSON.parse(JSON.stringify(value)),
  );

/**
 * Turns a leaf error into the terminal CLI failure, classified by the failure
 * taxonomy rather than by matching words in the error's type name.
 *
 * `category` overrides the taxonomy's default for the leaf errors whose meaning
 * depends on where they were raised: a process timeout is transport while
 * fetching from the Source Machine and an apply failure while running an
 * installer, and only the caller knows which.
 */
export const commandFailure = (
  error: TaggedRuntimeError,
  category?: CliFailureCategory,
): CliCommandFailure => {
  const described = describeRuntimeError(error);
  return new CliCommandFailure({
    category: category ?? described.category,
    code: described.code,
    message: described.message,
  });
};

/**
 * Every problem a profile contract or publication found, as operator text
 * from the failure taxonomy, bounded so a large invalid profile still reads.
 */
const profileProblems = (errors: ReadonlyArray<TaggedRuntimeError>): string => {
  const shown = errors.slice(0, 5).map((error) => describeRuntimeError(error).message);
  const hidden = errors.length - shown.length;
  return hidden > 0 ? `${shown.join("; ")}; and ${hidden} more` : shown.join("; ");
};

/** A publication whose resources fail the profile contract, one line per problem. */
export const invalidResourcesFailure = (
  errors: ReadonlyArray<TaggedRuntimeError>,
): CliCommandFailure =>
  new CliCommandFailure({
    category: "usage-or-configuration",
    message: `the profile cannot be published: ${profileProblems(errors)}`,
  });

export const mapFailure = <Success, Failure extends TaggedRuntimeError, Requirements>(
  effect: Effect.Effect<Success, Failure, Requirements>,
): Effect.Effect<Success, CliCommandFailure, Requirements> =>
  effect.pipe(Effect.mapError(commandFailure));
export const rollbackRecoveryDetail = "follower replacement rollback is pending; both credentials are retained. Bring the previous Source online, then retry the same `canonfig follower enroll --stdin --name <name> --replace` command with its invitation";


/** Keep the existing CLI evidence shape as a view of the canonical SQL records. */
export const readScheduleFires = (repository: StateRepository["Service"]) =>
  Effect.gen(function*() {
    const invocations = yield* mapFailure(repository.listScheduledInvocations());
    return invocations.map((invocation) => ({
      id: invocation.id, generation: invocation.generation, startedAt: invocation.startedAt,
      at: invocation._tag === "Running" ? invocation.startedAt : invocation.at,
      outcome: invocation._tag === "Running" ? "started" : invocation._tag === "Completed" ? "completed" : "failed",
      reason: invocation._tag === "Failed" ? invocation.reason : undefined,
      deferredFleetCheck: invocation._tag === "Running" ? undefined : invocation.deferredFleetCheck,
    }));
  });

/** The part of a failed run's details that names why the run failed. */
const FailedRunDetails = Schema.Struct({
  outcome: Schema.Struct({ reason: Schema.String }),
});

const ScheduledRunResult = Schema.Struct({ outcome: SynchronizationOutcomeSchema });
export const scheduledOutcome = (value: CliPayload | undefined) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ScheduledRunResult)(value))?.outcome;

/**
 * Why an unattended run failed, as the fire record keeps it. A scheduled run
 * has no terminal and launchd discards its stderr, so this is the only place
 * status and doctor can learn the reason from.
 */
export const fireFailureReason = (failure: CliCommandFailure): string => {
  const runReason = Option.match(
    Schema.decodeUnknownOption(FailedRunDetails)(failure.details),
    {
      onNone: () => "",
      onSome: (details) => `: ${details.outcome.reason}`,
    },
  );
  return `${failure.category}: ${failure.message}${runReason}`.slice(0, 2048);
};

/** Why this follower has no native job, and what to run to get one. */
export const unscheduledDetail = (
  configuration: FollowerSynchronizationConfiguration | undefined,
): string => {
  if (configuration === undefined) return "no follower is enrolled; enroll and apply a profile before selecting a schedule";
  if (configuration.lifecycle._tag !== "Active") return "follower enrollment is pending; finish or resume enrollment before selecting a schedule";
  if (configuration.scheduleOverride?.kind === "disabled") {
    return "scheduled synchronization is off on this follower (`canonfig schedule remove`); run `canonfig schedule set` to turn it on";
  }
  return configuration?.scheduleDefault === undefined
    ? "no schedule is selected; run `canonfig schedule set <calendar>` to schedule synchronization"
    : scheduleAvailableDetail(configuration.scheduleDefault);
};

export const persistScheduleOverride = (
  repository: StateRepository["Service"],
  scheduleOverride: FollowerSynchronizationConfiguration["scheduleOverride"],
): Effect.Effect<void, CliCommandFailure> =>
  mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
    Effect.flatMap((configuration) => {
      const unavailable = () => scheduleOverride?.kind === "disabled" ? Effect.void
        : Effect.fail(new CliCommandFailure({
          category: "usage-or-configuration",
          message: "canonfig schedule set needs an enrolled follower; enroll, then apply the selected profile first",
        }));
      if (configuration === undefined) return unavailable();
      if (configuration.lifecycle._tag !== "Active" && scheduleOverride?.kind !== "disabled") {
        return Effect.fail(new CliCommandFailure({
          category: "usage-or-configuration",
          message: "follower enrollment is pending; finish or resume enrollment before selecting a schedule",
        }));
      }
      return mapFailure(repository.loadState(configuration.follower.id)).pipe(
        Effect.flatMap((state) =>
          state.sourceIdentity === undefined ? unavailable() : mapFailure(
            repository.saveFollowerSynchronizationConfiguration({
              expectedConfiguration: configuration,
              sourceIdentity: state.sourceIdentity,
              configuration: {
                ...configuration,
                scheduleOverride,
                updatedAt: new Date().toISOString(),
              },
            }),
          )
        ),
      );
    }),
  );

/**
 * What this follower's native job should be, or undefined when it should have
 * none. See `desiredScheduleInput`: `schedule status`, doctor, and the
 * post-apply reconciler share it, so none of them compares the installed job
 * against a built-in constant or against a different notion of drift.
 */
export const finalizedScheduleInput = (configuration: FollowerSynchronizationConfiguration | undefined): ResolvedScheduleInput | undefined =>
  (configuration !== undefined && configuration.lifecycle._tag !== "Active") ? undefined
    : desiredScheduleInput(configuration?.scheduleOverride, configuration?.scheduleDefault);

export const effectiveScheduleInput = (
  repository: StateRepository["Service"],
): Effect.Effect<ResolvedScheduleInput | undefined, CliCommandFailure> =>
  mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
    Effect.map(finalizedScheduleInput),
  );

/** How the Source can run unattended; appended where its keys are unreachable. */
export const supervisedSourceModes =
  "Check that this user's private credential directory is readable, then supervise the Source with `canonfig source service install` and verify `canonfig source service status` reports `serving: true`";

