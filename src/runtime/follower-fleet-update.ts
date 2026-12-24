import { sourceAnswerTimeout } from "../synchronization/follower-sync-config.ts";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { Effect, Schema } from "effect";

import { describeRuntimeError } from "../cli/failure-taxonomy.ts";
import { CliCommandFailure } from "../cli/source-commands.ts";
import { ProfileRevisionId } from "../domain/brand.ts";
import { FleetReport, FollowerFleetRecord } from "../domain/fleet-update.ts";
import type { FollowerTransportInput } from "../enrollment/enrollment.types.ts";
import { verifyFleetDirective, writeFleetRecord } from "../enrollment/fleet-update.ts";
import { requestFleetUpdate } from "../enrollment/follower-client.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { stateFormatVersion } from "../state/state-schema.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { buildIdentity } from "./build-identity.ts";
import {
  downloadFleetRelease,
  verifyFleetRelease,
  type FleetReleaseVerifier,
} from "./fleet-release.ts";
import {
  assertNoUnfinishedRun,
  parseVersion,
  regular,
  update,
  type UpdateOptions,
} from "./update/core.ts";

const AppliedRevisionOrigin = Schema.fromJsonString(
  Schema.Struct({ sourceRevision: ProfileRevisionId }),
);

export const followerFleetPath = (state: string): string => `${state}.fleet-follower.v2.json`;

export function readFollowerFleet(state: string): FollowerFleetRecord | null {
  const path = followerFleetPath(state);
  regular(path);
  return existsSync(path)
    ? Schema.decodeUnknownSync(Schema.fromJsonString(FollowerFleetRecord), { onExcessProperty: "error" })(
      readFileSync(path, "utf8"),
    )
    : null;
}

const fleetFailure = (cause: unknown): CliCommandFailure => {
  if (cause instanceof CliCommandFailure) return cause;
  return new CliCommandFailure({
    category: "human-action-required",
    message: cause instanceof Error ? cause.message : String(cause),
  });
};

const isNewer = (candidate: string, current: string): boolean => {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  return a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
};

export interface FleetSyncStart {
  readonly restart: boolean;
  readonly startedAt: string | null;
  readonly deferredCheck?: string;
}

const noFleetRecord: FleetSyncStart = { restart: false, startedAt: null };

export interface PrepareFleetSyncOptions {
  readonly endpointOverride?: string | undefined;
  readonly release?: FleetReleaseVerifier | undefined;
  readonly download?: typeof downloadFleetRelease | undefined;
  readonly updateOptions?: UpdateOptions | undefined;
}

/** Runs at a mutating CLI sync boundary, reusing the active transport endpoint (direct or ephemeral SSH tunnel). */
export const prepareFleetSync = Effect.fn("Fleet.prepareSync")(function*(
  root: string,
  options: PrepareFleetSyncOptions = {},
) {
  const verifyRelease = options.release ?? verifyFleetRelease;
  const download = options.download ?? downloadFleetRelease;
  const repository = yield* StateRepository;
  const machine = yield* MachineState;
  const configuration = yield* repository.getFollowerSynchronizationConfiguration().pipe(Effect.mapError(fleetFailure));
  if (configuration === undefined || configuration.lifecycle._tag !== "Active") return noFleetRecord;
  const state = configuration.stateLocation;
  const endpoint = options.endpointOverride ?? configuration.source.endpoint;
  const transport: FollowerTransportInput = {
    endpoint,
    tlsFingerprint: configuration.source.tlsFingerprint,
    sourceFingerprint: configuration.source.signingFingerprint,
    credentialReference: configuration.credentialReference,
    timeoutMilliseconds: configuration.scheduledInvocation.timeoutMilliseconds,
    answerTimeoutMilliseconds: sourceAnswerTimeout(configuration),
  };
  const fleetRequest = (report?: FleetReport) =>
    requestFleetUpdate(transport, report).pipe(
      Effect.provideService(MachineState, machine),
      Effect.mapError((cause) => new CliCommandFailure(describeRuntimeError(cause))),
    );

  return yield* withRunLock(
    followerFleetPath(state),
    "follower fleet update",
    Effect.gen(function*() {
      let existing = yield* Effect.try({ try: () => readFollowerFleet(state), catch: fleetFailure });
      if (
        existing !== null
        && (
          existing.signed.directive.source !== configuration.source.signingFingerprint
          || existing.signed.directive.follower !== configuration.follower.id
        )
      ) {
        // Record belongs to a previous Source or follower identity after re-enrollment; retire it.
        yield* Effect.try({
          try: () => rmSync(followerFleetPath(state), { force: true }),
          catch: fleetFailure,
        });
        existing = null;
      }
      if (existing !== null && !existing.reported) {
        if (existing.report !== null) {
          const sent = yield* fleetRequest(existing.report).pipe(Effect.result);
          if (sent._tag === "Success") {
            yield* Effect.try({
              try: () => writeFleetRecord(followerFleetPath(state), { ...existing, reported: true }),
              catch: fleetFailure,
            });
          } else if (
            sent.failure.category === "usage-or-configuration"
            || sent.failure.category === "conflict-or-drift"
          ) {
            // The Source stopped or superseded this rollout; retire the obsolete local report so sync can proceed.
            yield* Effect.try({
              try: () => rmSync(followerFleetPath(state), { force: true }),
              catch: fleetFailure,
            });
          } else {
            return {
              restart: false,
              startedAt: null,
              deferredCheck: "The Source could not complete the Fleet Update request",
            };
          }
        } else if (existing.signed.directive.version === buildIdentity.packageVersion) {
          // We restarted onto the target release; let this sync converge and finishFleetSync report health.
          return { restart: false, startedAt: existing.startedAt };
        }
      }

      const polled = yield* fleetRequest().pipe(Effect.result);
      if (polled._tag === "Failure") {
        // Non-fatal: sanitize Source/transport error text so untrusted strings never enter receipts.
        return {
          restart: false,
          startedAt: null,
          deferredCheck: "The Source could not complete the Fleet Update request",
        };
      }
      const signed = polled.success.directive;
      if (signed === null) return noFleetRecord;

      const directive = yield* Effect.try({
        try: () => verifyFleetDirective(signed, configuration.source.signingFingerprint, configuration.follower.id),
        catch: fleetFailure,
      });

      const startedAt = new Date().toISOString();
      const record: FollowerFleetRecord = { signed, startedAt, report: null, reported: false };

      if (directive.version === buildIdentity.packageVersion) {
        // Already running the target release — record so finishFleetSync reports Convergence after sync.
        yield* Effect.try({
          try: () => writeFleetRecord(followerFleetPath(state), record),
          catch: fleetFailure,
        });
        return { restart: false, startedAt };
      }

      if (!isNewer(directive.version, buildIdentity.packageVersion)) {
        const report: FleetReport = {
          rollout: directive.rollout,
          attempt: directive.attempt,
          status: "failed",
          version: buildIdentity.packageVersion,
          detail: `Refused downgrade from ${buildIdentity.packageVersion} to ${directive.version}`,
          health: null,
        };
        yield* fleetRequest(report).pipe(Effect.catch(() => Effect.void));
        return yield* fleetFailure(report.detail);
      }

      if (directive.stateFormat !== stateFormatVersion) {
        const report: FleetReport = {
          rollout: directive.rollout,
          attempt: directive.attempt,
          status: "failed",
          version: buildIdentity.packageVersion,
          detail: `Target release requires state format ${directive.stateFormat}, which does not match this follower's state format ${stateFormatVersion}; update manually.`,
          health: null,
        };
        yield* fleetRequest(report).pipe(Effect.catch(() => Effect.void));
        return yield* fleetFailure(report.detail);
      }

      yield* Effect.try({ try: () => assertNoUnfinishedRun(state), catch: fleetFailure });

      const activated = yield* Effect.tryPromise({
        try: async (signal) => {
          const verified = await verifyRelease(directive.version, signal);
          if (verified.integrity !== directive.integrity) {
            throw new Error("Official npm release integrity does not match Source directive");
          }
          return await update(
            root,
            true,
            {
              version: directive.version,
              stateFormat: stateFormatVersion,
              prepare: (directory, prepareSignal) => download(verified, directory, prepareSignal),
            },
            { ...options.updateOptions, signal },
          );
        },
        catch: fleetFailure,
      }).pipe(Effect.result);

      if (activated._tag === "Failure") {
        const report: FleetReport = {
          rollout: directive.rollout,
          attempt: directive.attempt,
          status: "failed",
          version: buildIdentity.packageVersion,
          detail: activated.failure.message.slice(0, 1024),
          health: null,
        };
        yield* Effect.try({
          try: () => writeFleetRecord(followerFleetPath(state), { ...record, report, reported: false }),
          catch: fleetFailure,
        });
        yield* fleetRequest(report).pipe(
          Effect.andThen(
            Effect.try({
              try: () => writeFleetRecord(followerFleetPath(state), { ...record, report, reported: true }),
              catch: fleetFailure,
            }),
          ),
          Effect.catch(() => Effect.void),
        );
        return yield* Effect.fail(activated.failure);
      }

      yield* Effect.try({
        try: () => writeFleetRecord(followerFleetPath(state), record),
        catch: fleetFailure,
      });
      return {
        restart: activated.success.status === "updated" || directive.version !== buildIdentity.packageVersion,
        startedAt,
      };
    }),
  ).pipe(Effect.mapError(fleetFailure));
});

export const finishFleetSync = Effect.fn("Fleet.finishSync")(function*(
  succeeded: boolean,
  startedAt: string | null,
  endpointOverride?: string,
) {
  if (startedAt === null) return;
  const repository = yield* StateRepository;
  const machine = yield* MachineState;
  const state = yield* repository.databaseFile().pipe(Effect.mapError(fleetFailure));
  const record = yield* Effect.try({ try: () => readFollowerFleet(state), catch: fleetFailure });
  if (record === null || record.report !== null || record.startedAt !== startedAt) return;
  const configuration = yield* repository.getFollowerSynchronizationConfiguration().pipe(Effect.mapError(fleetFailure));
  if (
    configuration === undefined
    || configuration.source.signingFingerprint !== record.signed.directive.source
  ) {
    return;
  }
  const receipt = yield* repository.latestDeploymentReceipt(configuration.follower.id).pipe(Effect.mapError(fleetFailure));
  const applied = receipt === undefined
    ? undefined
    : yield* repository.findRevision(receipt.revision).pipe(Effect.mapError(fleetFailure));
  const origin = applied === undefined
    ? undefined
    : yield* Effect.try({
      try: () => Schema.decodeUnknownSync(AppliedRevisionOrigin)(applied.canonicalBytes),
      catch: fleetFailure,
    });
  const directive = record.signed.directive;
  const healthy = succeeded
    && receipt !== undefined
    && origin !== undefined
    && receipt.outcome === "Converged"
    && receipt.packageVersion === directive.version
    && receipt.stateFormat === directive.stateFormat
    && Date.parse(receipt.recordedAt) >= Date.parse(record.startedAt);

  const report: FleetReport = {
    rollout: directive.rollout,
    attempt: directive.attempt,
    version: buildIdentity.packageVersion,
    status: healthy ? "healthy" : "failed",
    detail: healthy
      ? "Target release activated and a fresh Synchronization Run Converged"
      : "Post-update Synchronization Run did not prove Convergence; inspect status before manual rollback.",
    health: healthy
      ? {
        run: receipt.run,
        revision: origin.sourceRevision,
        version: receipt.packageVersion,
        outcome: "Converged",
        recordedAt: receipt.recordedAt,
      }
      : null,
  };
  yield* Effect.try({
    try: () => writeFleetRecord(followerFleetPath(state), { ...record, report }),
    catch: fleetFailure,
  });
  yield* requestFleetUpdate(
    {
      endpoint: endpointOverride ?? configuration.source.endpoint,
      tlsFingerprint: configuration.source.tlsFingerprint,
      sourceFingerprint: configuration.source.signingFingerprint,
      credentialReference: configuration.credentialReference,
      timeoutMilliseconds: configuration.scheduledInvocation.timeoutMilliseconds,
      answerTimeoutMilliseconds: sourceAnswerTimeout(configuration),
    },
    report,
  ).pipe(
    Effect.provideService(MachineState, machine),
    Effect.mapError((cause) => new CliCommandFailure(describeRuntimeError(cause))),
  );
  yield* Effect.try({
    try: () => writeFleetRecord(followerFleetPath(state), { ...record, report, reported: true }),
    catch: fleetFailure,
  });
  if (!healthy && succeeded) {
    return yield* fleetFailure(
      "Follower update health failed: no fresh Converged receipt from the target release",
    );
  }
});

/** Reload the activated tree, preserving the original sync's IO, arguments and exit status. */
export const restartFleetSync = (root: string, args: readonly string[]) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [join(root, "dist/runtime/main.js"), ...args], {
          stdio: "inherit",
          signal,
          windowsHide: true,
        });
        child.once("error", reject);
        child.once("exit", (code, termination) =>
          resolve(code ?? (termination === "SIGINT" ? 130 : 143))
        );
      }),
    catch: fleetFailure,
  });
