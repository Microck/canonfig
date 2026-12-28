import { readLocalReview } from "../projection/local-delivery.ts";
import { followerShieldWatch, runShield, shieldStatus } from "../cli/shield.ts";
import { historyCommand } from "../history/history.ts";
import { backupCommand } from "../backup/backup.ts";
import { reconcileBackupSchedules } from "../backup/backup-schedule.ts";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Effect, Option, Result, Schema } from "effect";

import { describeRuntimeError } from "../cli/failure-taxonomy.ts";
import type { FollowerCommandsService } from "../cli/follower-commands.ts";
import { CliCommandFailure, type CliPayload } from "../cli/source-commands.ts";
import { ProfileId } from "../domain/brand.ts";
import type { DoctorSourceReport } from "../domain/fleet-update.ts";
import { localProjectionFollower } from "../domain/synchronization.ts";
import { makeEnrollment } from "../enrollment/enrollment.ts";
import { readFleetUpdate, recordMachineHealth } from "../enrollment/fleet-update.ts";
import {
  authenticateFollower,
  cancelFollowerEnrollment,
  enrollFollower,
  finalizeFollowerEnrollment,
  listRevisions,
  queryFollowerLifecycle,
  reportMachineHealth,
  revokeFollowerEnrollment,
} from "../enrollment/follower-client.ts";
import { readInvitationEnvelope } from "../enrollment/invitation-envelope.ts";
import {
  configureTunnel,
  removeTunnel,
  tunnelStatus,
  withTunnel,
} from "../enrollment/tunnel.ts";
import type { WatchPass } from "../gui/contract/synchronization.ts";
import { CredentialStorageError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { exportFolder } from "../projection/archive.ts";
import { localSkillFile } from "../projection/skill-transfer.ts";
import { localPreservation } from "../projection/authoring.ts";
import { authoredEntries } from "../projection/folder.ts";
import {
  folderOf,
  harnessesLocal,
  importLocal,
  restoreLocal,
  applyLocalProjection,
} from "../projection/sync.ts";
import { checkScheduleTools } from "../schedule/linux-schedule.ts";
import { makeScheduleManager, validateSchedule } from "../schedule/schedule-manager.ts";
import {
  syncScheduleFromDefault,
  unmanagedScheduleDetail,
} from "../schedule/schedule-manager.types.ts";
import { secretFailureCategory } from "../secrets/cli.ts";
import { synchronizeSharedSecrets } from "../secrets/secret-client.ts";
import { clearTransferredSecrets } from "../secrets/secret-store.ts";
import { refuseOnSource } from "../state/machine-role.ts";
import { MachineRoleConflictError } from "../state/state-repository.errors.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  appliedFileChanges,
  clientReviewSteps,
} from "../synchronization/client-review.ts";
import { applyFollowerSynchronization } from "../synchronization/follower-orchestration.ts";
import {
  defaultScheduledInvocation,
  FollowerConfigurationFields,
  type FollowerSynchronizationConfiguration,
} from "../synchronization/follower-sync-config.ts";
import { CurrentSyncProgress, trackSync } from "../synchronization/sync-progress.ts";
import { runLockHolder, syncLockWaitMilliseconds, withRunLock, withRunLockAfterWaiting } from "../synchronization/run-lock.ts";
import { followerConvergence } from "../synchronization/run-status.ts";
import { buildIdentity } from "./build-identity.ts";
import { runCancellablePromise } from "./cancellable-promise.ts";
import {
  commandFailure,
  effectiveScheduleInput,
  finalizedScheduleInput,
  fireFailureReason,
  mapFailure,
  payload,
  persistScheduleOverride,
  readScheduleFires,
  rollbackRecoveryDetail,
  scheduledOutcome,
  unscheduledDetail,
} from "./command-helpers.ts";
import {
  doctorFailureCategory,
  machineHealthOf,
  runDoctorProbes,
  type DoctorAgentConfiguration,
  type DoctorReport,
  type DoctorSourceConfiguration,
} from "./doctor.ts";
import { readFollowerFleet } from "./follower-fleet-update.ts";
import { currentScheduleFires, describeUnattendedRuns } from "./readiness.ts";
import { loadSourceSigner, publishFolder } from "./source-commands.ts";
import { readWatchPass, recordWatchPass, watchFolder, watchService } from "./watch.ts";

/** Explain the pause to a person at a terminal. Services and scripts read only the result. */
const reportLockWait = (held: { readonly operation?: string | undefined; readonly pid?: number | undefined }): void => {
  if (process.stderr.isTTY) {
    process.stderr.write(`Waiting for another Canonfig process to finish '${held.operation ?? "a run"}'${held.pid === undefined ? "" : ` (PID ${held.pid})`}. Press Ctrl+C to stop waiting.\n`);
  }
};

/**
 * Agent policy belongs to an enrolled Follower Machine: only follower runs
 * call an agent, and they read the policy from the follower configuration.
 * A Source or an unenrolled machine has no policy to read or set.
 */
const agentPolicyRequiresFollower = () => new CliCommandFailure({
  category: "usage-or-configuration",
  message: "agent policy is set on each Follower Machine; this machine is not an enrolled Follower Machine",
});

export const makeFollowerCommands = (
  statePath: string,
  doctorSource: DoctorSourceConfiguration | undefined,
  doctorAgent: DoctorAgentConfiguration | undefined,
): Effect.Effect<FollowerCommandsService, never, MachineState | StateRepository> =>
  Effect.gen(function*() {
    const enrollment = yield* makeEnrollment();
    const machine = yield* MachineState;
    const schedules = yield* makeScheduleManager();
    const repository = yield* StateRepository;
    const stateDirectory = dirname(statePath);
    const watcherLease = join(stateDirectory, "watch");
    const watches = yield* watchService({ statePath });
    const watchMode = mapFailure(followerShieldWatch(statePath).pipe(
      Effect.provideService(StateRepository, repository),
      Effect.provideService(MachineState, machine),
    ));
    const changeWatcher = (enable: boolean, policySaved = false) => Effect.gen(function*() {
      const change = yield* Effect.result(enable ? watches.enable().pipe(Effect.map(payload)) : watches.disable().pipe(Effect.map(payload)));
      if (Result.isSuccess(change)) return change.success;
      // The manager can stop a task and then refuse deletion. Report what
      // actually remains, without undoing a policy the user has just saved.
      const watch = yield* watches.status().pipe(Effect.orElseSucceed(() => undefined));
      const enabled = policySaved ? enable : yield* shieldStatus(statePath).pipe(
        Effect.provideService(StateRepository, repository),
        Effect.map(shield => shield.scope === "local" ? shield.enabled : undefined),
        Effect.orElseSucceed(() => undefined),
      );
      const policy = enabled === undefined ? "" : `Shield is ${enabled ? "enabled" : "disabled"}${policySaved ? " (policy saved)" : ""}. `;
      const task = watch ? `${watch.serviceName} is ${watch.manager.state}.` : "The login watcher state is unknown.";
      const failure = commandFailure(change.failure);
      return yield* new CliCommandFailure({
        category: failure.category, code: failure.code,
        message: `${policy}${task} ${failure.message}`,
        details: payload({ shieldEnabled: enabled, policySaved, watch }),
      });
    });
    const withEnrollmentLock = <A>(operation: Effect.Effect<A, CliCommandFailure>) =>
      withRunLock(statePath, "change follower enrollment", operation).pipe(
        Effect.mapError((error) => error instanceof CliCommandFailure ? error : commandFailure(error)),
      );
    const recoverStagedCredentials = Effect.gen(function*() {
      yield* mapFailure(repository.recoverEnrollmentCredentialStaging());
      for (const retiring of yield* mapFailure(repository.listEnrollmentCredentialRetirements())) {
        yield* mapFailure(machine.removeCredential(retiring.credentialReference));
        yield* mapFailure(repository.completeEnrollmentCredentialRetirement(retiring.credentialReference));
      }
    });
    const finishEnrollment = Effect.fn("Follower.finishEnrollment")(function*(
      initial: FollowerSynchronizationConfiguration,
    ) {
      if (initial.lifecycle._tag === "Unenrolling") return yield* new CliCommandFailure({
        category: "human-action-required",
        message: "follower unenrollment has started; run `canonfig follower unenroll` to finish it before enrolling again",
      });
      const state = yield* mapFailure(repository.loadState(initial.follower.id));
      if (state.sourceIdentity === undefined) return yield* new CliCommandFailure({
        category: "usage-or-configuration", message: "follower source identity is not configured",
      });
      const sourceIdentity = state.sourceIdentity;
      const save = (previous: FollowerSynchronizationConfiguration, lifecycle: FollowerSynchronizationConfiguration["lifecycle"]) => {
        const next = { ...previous, lifecycle, updatedAt: new Date().toISOString() };
        return mapFailure(repository.saveFollowerSynchronizationConfiguration({
          sourceIdentity,
          expectedConfiguration: previous,
          configuration: next,
        })).pipe(Effect.as(next));
      };
      const tunnelDir = join(dirname(statePath), "tunnel");
      const withSourceTunnel = <A, E, R>(
        sourceEndpoint: string,
        tlsFingerprint: typeof configuration.source.tlsFingerprint,
        sourceFingerprint: typeof configuration.source.signingFingerprint | undefined,
        use: (endpoint: string) => Effect.Effect<A, E, R>,
      ) =>
        withTunnel(
          { stateDirectory: tunnelDir, sourceEndpoint, tlsFingerprint, sourceFingerprint },
          use,
        );
      let configuration = initial;
      if (configuration.lifecycle._tag === "Finalizing") {
        const finalization = yield* withSourceTunnel(
          configuration.source.endpoint,
          configuration.source.tlsFingerprint,
          configuration.source.signingFingerprint,
          (endpoint) =>
            finalizeFollowerEnrollment({
              endpoint,
              tlsFingerprint: configuration.source.tlsFingerprint,
              credentialReference: configuration.credentialReference,
            }).pipe(Effect.provideService(MachineState, machine)),
        ).pipe(Effect.result);
        if (finalization._tag === "Failure") {
          const previous = configuration.lifecycle.previous;
          if (finalization.failure._tag !== "InvalidFollowerCredentialError") {
            return yield* mapFailure(Effect.fail(finalization.failure));
          }
          if (previous === undefined) {
            yield* mapFailure(repository.removeFollowerSynchronizationConfiguration(configuration));
            yield* recoverStagedCredentials;
            return yield* new CliCommandFailure({
              category: "human-action-required",
              message: "the Source discarded the pending enrollment; enroll again with a new invitation",
            });
          }
          configuration = yield* save(configuration, { _tag: "RollbackPending", previous });
        } else {
        configuration = yield* save(configuration, configuration.lifecycle.previous === undefined
          ? { _tag: "Active" }
          : {
            _tag: "RetiringPrevious", previous: configuration.lifecycle.previous,
            cleanup: { _tag: configuration.lifecycle.previous.follower.id === configuration.follower.id ? "RemoveLocal" : "RevokeRemote" },
          });
        }
      }
      if (configuration.lifecycle._tag === "RollbackPending") {
        const previous = configuration.lifecycle.previous;
        // Never guess that the old authority still works after the candidate
        // disappears. An offline check leaves both credentials durably owned.
        yield* mapFailure(withSourceTunnel(
          previous.source.endpoint,
          previous.source.tlsFingerprint,
          previous.source.signingFingerprint,
          (endpoint) =>
            authenticateFollower({
              endpoint,
              tlsFingerprint: previous.source.tlsFingerprint,
              credentialReference: previous.credentialReference,
            }).pipe(Effect.provideService(MachineState, machine)),
        )).pipe(
          Effect.mapError((error) => new CliCommandFailure({
            category: error.category,
            message: `${rollbackRecoveryDetail}. ${error.message}`,
          })),
        );
        const restored: FollowerSynchronizationConfiguration = {
          ...Schema.decodeUnknownSync(FollowerConfigurationFields)(previous),
          lifecycle: { _tag: "Active" }, updatedAt: new Date().toISOString(),
        };
        yield* mapFailure(repository.saveFollowerSynchronizationConfiguration({
          expectedConfiguration: configuration, configuration: restored, sourceIdentity: previous.sourceIdentity,
        }));
        yield* recoverStagedCredentials;
        return { _tag: "Restored" as const, configuration: restored, source: previous.sourceIdentity };
      }
      // Set when this run tried to revoke the replaced identity on its old Source.
      let revocation: { readonly revoked: boolean; readonly detail: string } | undefined;
      if (configuration.lifecycle._tag === "RetiringPrevious") {
        const previous = configuration.lifecycle.previous;
        if (configuration.lifecycle.cleanup._tag === "RevokeRemote") {
          // The old Source may be unreachable now: an SSH tunnel to the new Source
          // takes over the same loopback endpoint. As with unenrollment, that does
          // not keep the replacement unfinished; the reply names the command to run
          // on the old Source (docs/reference/cli: `--replace`).
          revocation = yield* withSourceTunnel(
            previous.source.endpoint,
            previous.source.tlsFingerprint,
            previous.source.signingFingerprint,
            (endpoint) =>
              revokeFollowerEnrollment({
                endpoint,
                tlsFingerprint: previous.source.tlsFingerprint,
                credentialReference: previous.credentialReference,
              }).pipe(Effect.provideService(MachineState, machine)),
          ).pipe(
            Effect.match({
              onSuccess: () => ({ revoked: true, detail: "revoked on its Source" }),
              onFailure: (error) => ({
                revoked: false,
                detail: `${error.message}; revoke it on its Source with \`canonfig source revoke ${previous.follower.id}\``,
              }),
            }),
          );
          configuration = yield* save(configuration, {
            _tag: "RetiringPrevious", previous, cleanup: { _tag: "RemoveLocal" },
          });
        }
        yield* mapFailure(machine.removeCredential(previous.credentialReference));
        configuration = yield* save(configuration, { _tag: "Active" });
      }
      return { _tag: "Finished" as const, configuration, source: state.sourceIdentity, revocation };
    });
    const outcomePayload = <Value extends {
      readonly archiveDiagnostics?: ReadonlyArray<string> | undefined;
      readonly outcome?: {
        readonly outcome: string;
      } | undefined;
    }>(value: Value) => {
      const outcome = value.outcome?.outcome;
      const withDiagnostics = (message: string) => [message, ...(value.archiveDiagnostics ?? [])].join("\n");
      if (outcome === "HumanActionRequired") {
        return Effect.fail(new CliCommandFailure({
          category: "human-action-required",
          code: outcome,
          message: withDiagnostics("synchronization requires human action"),
          details: payload(value),
        }));
      }
      if (outcome === "FollowerDrift") {
        return Effect.fail(new CliCommandFailure({
          category: "conflict-or-drift",
          code: outcome,
          message: withDiagnostics("some items were changed on this machine and are held; everything that does not depend on them is synced"),
          details: payload(value),
        }));
      }
      if (outcome === "Failed" || outcome === "Interrupted") {
        return Effect.fail(new CliCommandFailure({
          category: "verification-or-apply-failure",
          code: outcome,
          message: withDiagnostics(outcome === "Interrupted"
            ? "synchronization was interrupted"
            : "synchronization failed"),
          details: payload(value),
        }));
      }
      return Effect.succeed(payload(value));
    };

    const completionReceipt = (
      configuration: FollowerSynchronizationConfiguration,
    ) =>
      Effect.gen(function*() {
        const deployment = yield* mapFailure(
          repository.latestDeploymentReceipt(configuration.follower.id),
        );
        if (deployment === undefined) {
          const notReached = (detail: string) => ({
            status: "not-reached" as const,
            detail,
          });
          return {
            published: notReached("no completed synchronization run"),
            applied: notReached("no completed synchronization run"),
            clientLoaded: notReached("no completed synchronization run"),
            scheduled: notReached("first apply has not completed"),
            independentlyVerified: notReached("no completed synchronization run"),
            secondRunNoOp: false,
          };
        }
        const [revision, approval, runEvidence, applied] = yield* Effect.all([
          mapFailure(repository.findRevision(deployment.revision)),
          mapFailure(repository.loadRevisionApproval(deployment.revision)),
          mapFailure(repository.loadRunEvidence(deployment.run)),
          mapFailure(repository.loadAppliedResources(configuration.follower.id)),
        ]);
        const pendingClientSteps = clientReviewSteps(appliedFileChanges(applied));
        const stage = (
          verified: boolean,
          detail: string,
        ) => ({
          status: verified ? "verified" as const : "not-verified" as const,
          detail,
        });
        const clientMethods = runEvidence?.passedVerificationMethods
          .filter((method) => method.startsWith("client-load:")) ?? [];
        const scheduleInput = finalizedScheduleInput(configuration);
        const fires = yield* readScheduleFires(repository);
        const scheduled = scheduleInput === undefined
          ? { status: "not-selected" as const, detail: unscheduledDetail(configuration) }
          : yield* schedules.status(scheduleInput).pipe(
            Effect.match({
              onFailure: (error) => ({
                status: "not-verified" as const,
                detail: error.message,
              }),
              onSuccess: (status) => {
                const runs = describeUnattendedRuns(currentScheduleFires(status, fires));
                const verified = status.state === "current" && status.bindingUsable === true && runs.completed;
                return {
                  status: verified ? "verified" as const : "pending" as const,
                  detail: status.state === "current"
                    ? `native schedule is current; ${runs.text}`
                    : `native schedule is ${status.state}: ${status.detail}`,
                };
              },
            }),
          );
        const allVerificationsPassed = runEvidence !== undefined
          && runEvidence.outcome === "Converged"
          && runEvidence.verifiedActions === runEvidence.passedVerifications;
        const approvalBound = revision !== undefined
          && approval?.revisionDigest === revision.digest;
        return {
          run: deployment.run,
          revision: deployment.revision,
          published: stage(
            revision !== undefined,
            revision === undefined
              ? "the applied revision is not stored locally"
              : approval !== undefined && approvalBound
              ? `signed revision is stored with approval ${approval.proposalDigest}`
              : "signed revision is stored; publication approval is held by the Source",
          ),
          applied: stage(
            deployment.outcome === "Converged",
            `deployment receipt outcome is ${deployment.outcome}`,
          ),
          clientLoaded: stage(
            clientMethods.length > 0,
            clientMethods.length > 0
              ? `client loading verified by ${clientMethods.join(", ")}`
              : pendingClientSteps.length === 0
              ? "the revision declared no successful client-load verification"
              : `the revision declared no successful client-load verification; check each client yourself: ${pendingClientSteps.map((step) => `${step.summary} for ${step.target}`).join("; ")}`,
          ),
          scheduled,
          independentlyVerified: stage(
            allVerificationsPassed,
            runEvidence === undefined
              ? "completed-run verification evidence is unavailable"
              : `${runEvidence.passedVerifications}/${runEvidence.verifiedActions} verifications passed`,
          ),
          secondRunNoOp: runEvidence?.mutatingActions === 0,
          build: {
            packageVersion: deployment.packageVersion,
            identity: deployment.buildIdentity,
            stateFormat: deployment.stateFormat,
          },
        };
      });

    const service: FollowerCommandsService = {
      enroll: (input) =>
        Effect.gen(function*() {
            // A Source's folder is what it authors and publishes; enrolling
            // would turn it into another Source's mirror. Checked before the
            // invitation is used, so it stays valid for another machine.
            yield* mapFailure(refuseOnSource(repository, "enroll as a Follower", dirname(statePath)));
            let existing = yield* mapFailure(
              repository.getFollowerSynchronizationConfiguration(),
            );
            yield* recoverStagedCredentials;
            if (existing !== undefined && existing.lifecycle._tag !== "Active") {
              const finished = yield* finishEnrollment(existing);
              if (finished._tag === "Finished") {
                const adopted = yield* mapFailure(repository.adoptLocalProjection(existing.follower.id));
                return payload({
                  follower: finished.configuration.follower, profile: finished.configuration.profile,
                  source: finished.source, resumed: true, adoptedLocalRecords: adopted,
                });
              }
              existing = finished.configuration;
            }
            // A completed enrollment is a singleton. Enrolling a different
            // name over it silently left the previous identity's Applied
            // Resource Records orphaned in the database under an id nothing
            // used, and its credential in the store, so taking a new identity
            // has to be asked for.
            //
            // Re-enrolling under the same name is credential rotation, which is
            // a supported flow: the identity is unchanged, so there is nothing
            // to orphan.
            if (
              existing !== undefined
              && existing.lifecycle._tag === "Active"
              && existing.follower.name !== input.followerName
            ) {
              if (!input.replace) {
                return yield* new CliCommandFailure({
                  category: "conflict-or-drift",
                  message:
                    `this machine is already enrolled as ${existing.follower.name} (${existing.follower.id}); pass --replace to enroll it as ${input.followerName} instead`,
                });
              }
              // Replacing is explicit. The superseded identity is revoked on
              // its Source and its credential removed once the new identity
              // is enrolled, so a failed replacement keeps the working one.
            }
            // A follower's authoring entries are the Source's mirror. Items
            // this machine authored there itself would block its first sync
            // as drift, so the machine moves them into local/ (or removes
            // them) before it enrolls. A completed enrollment already holds
            // its mirror there, so rotation and --replace skip the check.
            if (existing === undefined) {
              const folder = dirname(statePath);
              const authored = yield* Effect.tryPromise({
                try: () => authoredEntries(folder),
                catch: (cause) => new CliCommandFailure({
                  category: "usage-or-configuration",
                  message: `${folder} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
                }),
              });
              if (authored.length > 0) {
                return yield* new CliCommandFailure({
                  category: "usage-or-configuration",
                  message:
                    `${folder} already holds authored items (${authored.join(", ")}), where a follower keeps its Source's mirror; move what this machine should keep into ${join(folder, "local")} (rules, skills, agents and commands as files, MCP servers and settings in local.jsonc) or remove them, then enroll again`,
                });
              }
            }

            const tunnelDir = join(dirname(statePath), "tunnel");
            const { prepared, profile } = yield* withTunnel(
              {
                stateDirectory: tunnelDir,
                sourceEndpoint: input.invitation.endpoint,
                tlsFingerprint: input.invitation.tlsFingerprint,
                sourceFingerprint: input.invitation.sourceFingerprint,
                timeoutMilliseconds: input.timeoutMilliseconds,
              },
              (endpoint) =>
                Effect.gen(function*() {
                  const enrolled = yield* mapFailure(enrollFollower({
                    ...input,
                    invitation: { ...input.invitation, endpoint },
                    finalize: false,
                    beforeStoreCredential: (reference) => repository.stageEnrollmentCredential(reference).pipe(
                      Effect.mapError(() => new CredentialStorageError({
                        operation: "stage follower credential", reference: "follower credential",
                        message: "credential ownership could not be recorded; no credential was written",
                      })),
                    ),
                  }).pipe(Effect.provideService(MachineState, machine)));
                  const authorizedProfiles = enrolled.authorizedProfiles
                    ?? (yield* mapFailure(listRevisions({
                      endpoint,
                      tlsFingerprint: enrolled.tlsFingerprint,
                      sourceFingerprint: enrolled.source.publicKeyFingerprint,
                      credentialReference: enrolled.credentialReference,
                      timeoutMilliseconds:
                        input.timeoutMilliseconds ?? defaultScheduledInvocation.timeoutMilliseconds,
                    }).pipe(Effect.provideService(MachineState, machine)))).revisions;
                  // One Source publishes one Machine Profile: the follower follows
                  // whichever profile its authorized revisions name.
                  const profiles = [...new Set(authorizedProfiles.map((revision) => revision.profileId))];
                  if (profiles.length !== 1) {
                    yield* cancelFollowerEnrollment({
                      endpoint,
                      tlsFingerprint: enrolled.tlsFingerprint,
                      credentialReference: enrolled.credentialReference,
                    }).pipe(
                      Effect.provideService(MachineState, machine),
                      Effect.ignore,
                    );
                    return yield* new CliCommandFailure({
                      category: "usage-or-configuration",
                      message: profiles.length === 0
                        ? "the Source has no revision this follower may sync; run 'canonfig source publish' on the Source first"
                        : `the Source publishes more than one profile (${profiles.join(", ")}); a Source publishes one`,
                    });
                  }
                  return { prepared: enrolled, profile: Schema.decodeUnknownSync(ProfileId)(profiles[0]) };
                }),
            ).pipe(Effect.mapError((error) => error instanceof CliCommandFailure ? error : commandFailure(error)));
            const follower = {
              ...prepared.follower,
              credentialReference: prepared.credentialReference,
            };
            const source = prepared.source;

            // Same identity again (a new invitation for the same name) is a
            // credential rotation: the follower-owned settings stay. A new
            // identity starts from defaults, and the reply lists every
            // setting that was reset.
            const previous = existing !== undefined && existing.lifecycle._tag === "Active"
              ? existing
              : undefined;
            const previousSource = previous === undefined ? undefined
              : (yield* mapFailure(repository.loadState(previous.follower.id))).sourceIdentity;
            if (previous !== undefined && previousSource === undefined) return yield* new CliCommandFailure({
              category: "usage-or-configuration", message: "the previous follower Source identity is unavailable",
            });
            const rotated = previous !== undefined && previous.follower.id === follower.id;
            const resets = previous === undefined || rotated
              ? []
              : [
                ...(previous.agentPolicy === "deterministic-only"
                  ? []
                  : [`agent policy ${previous.agentPolicy} reset to deterministic-only`]),
                ...(previous.agentHarness === undefined
                  ? []
                  : [`agent harness ${previous.agentHarness.kind} removed with its ${previous.agentHarness.secretBindings?.length ?? 0} secret bindings`]),
                ...(previous.scheduleOverride === undefined
                  ? []
                  : [`schedule choice ${previous.scheduleOverride.kind} removed`]),
              ];
            const kept = rotated
              ? {
                agentPolicy: previous.agentPolicy,
                agentHarness: previous.agentHarness,
                scheduleOverride: previous.scheduleOverride,
                scheduleDefault: previous.scheduleDefault,
                localExecution: previous.localExecution,
              }
              : {};
            const configuration: FollowerSynchronizationConfiguration = {
              schemaVersion: 1 as const,
              follower,
              profile,
              source: {
                endpoint: input.invitation.endpoint,
                tlsFingerprint: prepared.tlsFingerprint,
                signingFingerprint: prepared.source.publicKeyFingerprint,
              },
              credentialReference: prepared.credentialReference,
              cacheDirectory: join(dirname(statePath), "cache"),
              stateLocation: statePath,
              agentPolicy: "deterministic-only" as const,
              lifecycle: { _tag: "Finalizing", previous: previous === undefined || previousSource === undefined
                ? undefined : { ...Schema.decodeUnknownSync(FollowerConfigurationFields)(previous), sourceIdentity: previousSource } },
              scheduledInvocation: {
                ...defaultScheduledInvocation,
                timeoutMilliseconds: input.timeoutMilliseconds
                  ?? (rotated ? previous?.scheduledInvocation.timeoutMilliseconds : undefined)
                  ?? defaultScheduledInvocation.timeoutMilliseconds,
              },
              updatedAt: new Date().toISOString(),
              ...kept,
            };
            const stateIdentity = source;
            const saved = yield* repository.saveFollowerSynchronizationConfiguration({
              sourceIdentity: stateIdentity,
              expectedConfiguration: existing,
              configuration,
            }).pipe(
              Effect.match({
                onSuccess: () => ({ ok: true as const }),
                onFailure: (error) => ({ ok: false as const, error }),
              }),
            );
            if (!saved.ok) {
              const cancelled = yield* withTunnel(
                {
                  stateDirectory: tunnelDir,
                  sourceEndpoint: input.invitation.endpoint,
                  tlsFingerprint: prepared.tlsFingerprint,
                  sourceFingerprint: prepared.source.publicKeyFingerprint,
                },
                (endpoint) =>
                  cancelFollowerEnrollment({
                    endpoint,
                    tlsFingerprint: prepared.tlsFingerprint,
                    credentialReference: prepared.credentialReference,
                  }).pipe(Effect.provideService(MachineState, machine)),
              ).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
              // This machine became a Source after the early check passed
              // (a concurrent `source init`): the save refused under the
              // write lock, and the invitation is spent on the Source.
              if (saved.error instanceof MachineRoleConflictError) {
                return yield* new CliCommandFailure({
                  category: "usage-or-configuration",
                  message: cancelled
                    ? `${saved.error.message}. The Source had already accepted the invitation; the enrollment was cancelled there, so ask it for a new invitation`
                    : `${saved.error.message}. The Source had already accepted the invitation and the enrollment could not be cancelled there; run \`canonfig source revoke ${prepared.follower.id}\` on the Source`,
                });
              }
              return yield* mapFailure(Effect.fail(saved.error));
            }
            const finished = yield* finishEnrollment(configuration);
            if (finished._tag === "Restored") return yield* new CliCommandFailure({
              category: "human-action-required",
              message: "the Source discarded the replacement; the previous enrollment was authenticated and restored. Retry the same enrollment command with its invitation",
            });
            // A resumed retirement (the earlier run revoked, or failed to, before it was interrupted) has
            // no outcome from this run, so it reports neither success nor failure of the remote revoke.
            const previousIdentity = previous === undefined ? undefined : rotated
              ? { follower: previous.follower.id, credentialRemoved: true }
              : { follower: previous.follower.id, credentialRemoved: true, ...(finished.revocation ?? { detail: "retired by an earlier attempt" }) };
            // The harness surfaces this machine projected from its own
            // folder now belong to the follower's runs, which update them
            // under the same three-way rule.
            const adopted = yield* mapFailure(repository.adoptLocalProjection(follower.id));
            return payload({
              follower,
              profile,
              source: prepared.source,
              rotated,
              resets,
              previousIdentity,
              adoptedLocalRecords: adopted,
            });
          }).pipe(withEnrollmentLock),
      unenroll: () =>
        Effect.gen(function*() {
          let configuration = yield* mapFailure(
            repository.getFollowerSynchronizationConfiguration(),
          );
          if (configuration === undefined) {
            return payload({
              unenrolled: false,
              detail: "this machine is not enrolled; nothing was removed",
            });
          }
          yield* recoverStagedCredentials;
          if (configuration.lifecycle._tag !== "Unenrolling") {
            const state = yield* mapFailure(repository.loadState(configuration.follower.id));
            if (state.sourceIdentity === undefined) return yield* new CliCommandFailure({
              category: "usage-or-configuration", message: "follower source identity is not configured",
            });
            const next = {
              ...configuration,
              lifecycle: {
                _tag: "Unenrolling" as const,
                previous: "previous" in configuration.lifecycle ? configuration.lifecycle.previous : undefined,
              },
              updatedAt: new Date().toISOString(),
            };
            yield* mapFailure(repository.saveFollowerSynchronizationConfiguration({
              sourceIdentity: state.sourceIdentity, expectedConfiguration: configuration, configuration: next,
            }));
            configuration = next;
          }
          const tunnelDir = join(dirname(statePath), "tunnel");
          if (configuration.lifecycle._tag === "Unenrolling" && configuration.lifecycle.previous !== undefined) {
            const previous = configuration.lifecycle.previous;
            yield* withTunnel(
              {
                stateDirectory: tunnelDir,
                sourceEndpoint: previous.source.endpoint,
                tlsFingerprint: previous.source.tlsFingerprint,
                sourceFingerprint: previous.source.signingFingerprint,
              },
              (endpoint) =>
                revokeFollowerEnrollment({
                  endpoint,
                  tlsFingerprint: previous.source.tlsFingerprint,
                  credentialReference: previous.credentialReference,
                }).pipe(Effect.provideService(MachineState, machine)),
            ).pipe(Effect.ignore);
            yield* mapFailure(machine.removeCredential(previous.credentialReference));
          }
          const follower = configuration.follower.id;
          // Revoke on the Source first, while the credential still exists.
          // An unreachable Source does not keep the machine enrolled: the
          // reply says so and names the command to run there.
          const source = yield* withTunnel(
            {
              stateDirectory: tunnelDir,
              sourceEndpoint: configuration.source.endpoint,
              tlsFingerprint: configuration.source.tlsFingerprint,
              sourceFingerprint: configuration.source.signingFingerprint,
            },
            (endpoint) => {
              const authority = {
                endpoint,
                tlsFingerprint: configuration.source.tlsFingerprint,
                credentialReference: configuration.credentialReference,
              };
              return revokeFollowerEnrollment(authority).pipe(
                Effect.provideService(MachineState, machine),
                Effect.catchTag("InvalidFollowerCredentialError", () =>
                  cancelFollowerEnrollment(authority).pipe(Effect.provideService(MachineState, machine))),
              );
            },
          ).pipe(
            Effect.match({
              onSuccess: () => ({ revoked: true, detail: "revoked on the Source" }),
              onFailure: (error) => ({
                revoked: false,
                detail: `${error.message}; revoke it on the Source with \`canonfig source revoke ${follower}\``,
              }),
            }),
          );
          yield* mapFailure(machine.removeCredential(configuration.credentialReference));
          const secrets = yield* clearTransferredSecrets().pipe(
            Effect.provideService(MachineState, machine),
            Effect.match({
              onSuccess: (names) => ({ removed: names, detail: undefined }),
              onFailure: (error) => ({ removed: [], detail: error.message }),
            }),
          );
          yield* mapFailure(repository.removeFollowerSynchronizationConfiguration(configuration));
          return payload({
            unenrolled: true,
            follower,
            sourceRevoked: source.revoked,
            sourceDetail: source.detail,
            credentialRemoved: true,
            removedSecrets: secrets.removed,
            secretsDetail: secrets.detail,
            note:
              "files Canonfig applied stay in place; a native schedule, if installed, still starts `canonfig sync`: remove it with `canonfig schedule remove`",
          });
        }).pipe(withEnrollmentLock),
      synchronize: (input, execute) => {
        // Only the rendered native job passes --scheduled, so the fire
        // record is evidence the real scheduler started this process.
        const scheduled = input.scheduled === true;
        const invocation = { id: randomUUID(), startedAt: new Date().toISOString() };
        const installedGeneration = scheduled ? schedules.status().pipe(
          Effect.map((status) => status.generation),
          Effect.catch(() => Effect.succeed(undefined)),
        ) : Effect.succeed(undefined);
        const projection = {
          noBackup: input.noBackup === true,
          reviewLocal: input.reviewLocal === true,
          expectedPlanDigest: input.expectedPlanDigest,
          environment: (name: string) => process.env[name],
        };
        const followerWithEndpoint = (endpointOverride?: string): Effect.Effect<CliPayload, CliCommandFailure> =>
          mapFailure(applyFollowerSynchronization(
            statePath,
            input.mode,
            projection,
            undefined,
            scheduled || input.noInput,
            endpointOverride,
            { expectedFollower: input.expectedFollower },
          ).pipe(
            Effect.provideService(StateRepository, repository),
            Effect.provideService(MachineState, machine),
          )).pipe(Effect.flatMap(outcomePayload));
        // The Source and unenrolled machines project their own folder.
        const local: Effect.Effect<CliPayload, CliCommandFailure> = mapFailure(applyLocalProjection(statePath, input.mode, projection).pipe(
          Effect.provideService(StateRepository, repository),
          Effect.provideService(MachineState, machine),
        )).pipe(Effect.flatMap(outcomePayload));
        const operation = installedGeneration.pipe(Effect.flatMap((generation) => {
          const identity = { ...invocation, generation };
          const start = scheduled
            ? mapFailure(repository.transitionScheduledInvocation({ ...identity, _tag: "Running" }))
            : Effect.void;
          return start.pipe(Effect.andThen(Effect.gen(function*() {
            const tunnelDir = join(dirname(statePath), "tunnel");
            const runSync = (endpointOverride?: string) => {
              // Dispatch from the role at execution time, after any follower update check.
              const run = mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
                Effect.flatMap((current) => current === undefined && input.expectedFollower === undefined ? local : followerWithEndpoint(endpointOverride)),
              );
              const refreshSecrets = input.mode === "apply"
                ? synchronizeSharedSecrets(endpointOverride).pipe(
                  Effect.provideService(MachineState, machine),
                  Effect.provideService(StateRepository, repository),
                  Effect.result,
                )
                : Effect.succeed(undefined);
              const synchronize = Effect.gen(function*() {
                const refreshed = yield* refreshSecrets;
                const result = yield* run;
                if (input.mode === "apply") {
                  yield* reconcileBackupSchedules(dirname(statePath), projection.environment).pipe(
                    Effect.provideService(MachineState, machine),
                    Effect.provideService(StateRepository, repository),
                    Effect.mapError((error) => new CliCommandFailure({
                      category: commandFailure(error).category,
                      message: `File synchronization completed, but backup schedule reconciliation failed: ${commandFailure(error).message}`,
                      details: result,
                    })),
                  );
                }
                if (refreshed !== undefined && Result.isFailure(refreshed)) {
                  const error = refreshed.failure;
                  return yield* new CliCommandFailure({
                    category: secretFailureCategory(error),
                    message: `File synchronization completed, but shared-secret synchronization failed: ${error.message}`,
                    details: result,
                  });
                }
                return result;
              });
              return execute === undefined
                ? synchronize.pipe(Effect.map((data) => ({ payload: data, deferredFleetCheck: undefined })))
                : execute(synchronize, endpointOverride);
            };
            const attempt = Effect.gen(function*() {
              (yield* CurrentSyncProgress)?.enter("preparing");
              const configuration = yield* mapFailure(repository.getFollowerSynchronizationConfiguration());
              if (input.expectedFollower !== undefined && configuration?.follower.id !== input.expectedFollower) {
                return yield* new CliCommandFailure({ category: "conflict-or-drift", message: "Follower enrollment changed before sync." });
              }
              if (configuration === undefined) return yield* runSync(undefined);
              return yield* withTunnel(
                {
                  stateDirectory: tunnelDir,
                  sourceEndpoint: configuration.source.endpoint,
                  tlsFingerprint: configuration.source.tlsFingerprint,
                  sourceFingerprint: configuration.source.signingFingerprint,
                },
                (endpoint) => runSync(endpoint),
              ).pipe(Effect.mapError((error) => error instanceof CliCommandFailure ? error : commandFailure(error)));
            });
            // An apply holds the lock from here on, so the role and the Source it reads cannot change under it.
            const prepared = input.mode === "plan" ? attempt
              : (input.waitForLock === true
                ? withRunLockAfterWaiting(statePath, "sync --apply", attempt, syncLockWaitMilliseconds, reportLockWait)
                : withRunLock(statePath, "sync --apply", attempt)
              ).pipe(Effect.mapError((error) => error instanceof CliCommandFailure ? error : commandFailure(error)));
            const { payload: result, deferredFleetCheck } = yield* prepared.pipe(Effect.catch((error) => {
              const failed = scheduled ? mapFailure(repository.transitionScheduledInvocation({
                ...identity, _tag: "Failed", at: new Date().toISOString(), reason: fireFailureReason(error),
                outcome: scheduledOutcome(error.details),
                failureCategory: error.category,
                deferredFleetCheck: error.deferredFleetCheck,
              })) : Effect.void;
              // A transport or authorization refusal happens before a run exists. Keep its exact diagnostic and
              // exit code, and report which saved edits still wait. A failed inspection must never mask the refusal.
              if (error.details !== undefined || input.mode !== "apply") return failed.pipe(Effect.andThen(Effect.fail(error)));
              return failed.pipe(Effect.andThen(Effect.gen(function*() {
                const delivery = yield* readLocalReview({ folder: dirname(statePath), statePath, scope: "local" }, error.message).pipe(
                  Effect.map(review => review.delivery),
                  Effect.provideService(StateRepository, repository),
                  Effect.provideService(MachineState, machine),
                  Effect.catch(() => Effect.succeed([])),
                );
                return yield* (delivery.length ? new CliCommandFailure({ ...error, message: error.message, details: { delivery } }) : error);
              })));
            }));
            // A null result means a Fleet Update activated and this run continues in a
            // replacement process; mark the handoff so `schedule run` follows that process.
            if (scheduled) yield* mapFailure(repository.transitionScheduledInvocation({
              ...identity, _tag: "Completed", at: new Date().toISOString(),
              ...(result === null ? { restarted: true as const } : { outcome: scheduledOutcome(result), deferredFleetCheck }),
            }));
            return result;
          })));
        }));
        return input.mode === "apply" ? trackSync(operation) : operation;
      },

      // A restore belongs to whoever projected the surfaces: the follower
      // identity once enrolled (enrollment re-keys local records), else this
      // machine's local projection.
      restore: (input) =>
        mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
          Effect.flatMap((configuration) =>
            mapFailure(restoreLocal(statePath, input.snapshot, configuration?.follower.id ?? localProjectionFollower).pipe(
              Effect.provideService(StateRepository, repository),
              Effect.provideService(MachineState, machine),
              ))
          ),
          Effect.flatMap(outcomePayload),
        ),
      shield: (input) => {
        const changesPolicy = input.action === "enable" || input.action === "disable";
        const changePolicy = Effect.gen(function*() {
          const result = yield* mapFailure(runShield(statePath, input).pipe(
            Effect.provideService(StateRepository, repository),
            Effect.provideService(MachineState, machine),
          ));
          if (changesPolicy &&
            resolve(stateDirectory) === resolve(userInfo().homedir, ".canonfig") &&
            (yield* mapFailure(repository.getFollowerSynchronizationConfiguration()))) {
            const watcher = yield* changeWatcher(input.action === "enable", true);
            return payload({ ...result, watcher });
          }
          return payload(result);
        });
        if (!changesPolicy) return changePolicy;
        return withRunLock(join(stateDirectory, "shield-policy"), "change Shield and login watcher", changePolicy).pipe(
          Effect.mapError(error => error instanceof CliCommandFailure ? error : commandFailure(error)),
        );
      },
      history: request => mapFailure(historyCommand({
        statePath,
        publish: reviewer => publishFolder(enrollment, dirname(statePath), { reviewer }).pipe(
          Effect.provideService(StateRepository, repository), Effect.provideService(MachineState, machine)),
        environment: name => process.env[name],
      }, request).pipe(
        Effect.provideService(StateRepository, repository), Effect.provideService(MachineState, machine),
      )).pipe(Effect.flatMap(value => "outcome" in value ? outcomePayload(value) : Effect.succeed(payload(value)))),
      backup: request => mapFailure(backupCommand({ statePath,
        sourceSigner: loadSourceSigner(enrollment).pipe(Effect.map(({ archiveSigner }) => archiveSigner)),
        environment: name => process.env[name],
      }, request).pipe(
        Effect.provideService(StateRepository, repository), Effect.provideService(MachineState, machine),
        // A restore --apply carries the import's result; anything but a converged run fails the command like import does.
      )).pipe(Effect.flatMap((value) => "outcome" in value && value.outcome !== undefined
        ? Effect.flatMap(outcomePayload(value.outcome), () => Effect.succeed(payload(value))) : Effect.succeed(payload(value)))),
      exportArchive: (input) =>
        mapFailure(exportFolder({
          folder: dirname(statePath),
          output: input.output,
          cwd: process.cwd(),
          includeHarnesses: input.includeHarnesses,
          force: input.force,
          now: new Date(),
          sourceSigner: loadSourceSigner(enrollment).pipe(Effect.map(({ archiveSigner }) => archiveSigner)),
        }).pipe(
          Effect.provideService(StateRepository, repository),
          Effect.provideService(MachineState, machine),
        )).pipe(Effect.map(payload)),
      importArchive: (input) =>
        mapFailure(importLocal(statePath, resolve(input.archive), input.dryRun ? "plan" : "apply", input.replace, input.expectKey).pipe(
          Effect.provideService(StateRepository, repository),
          Effect.provideService(MachineState, machine),
        )).pipe(Effect.flatMap(outcomePayload)),
      harnesses: (input) =>
        mapFailure(harnessesLocal(statePath, (name) => process.env[name], input.change).pipe(
          Effect.provideService(StateRepository, repository),
          Effect.provideService(MachineState, machine),
        )).pipe(Effect.map(payload)),

      localSkill: (name, output) => mapFailure(localSkillFile(statePath, name, output).pipe(
        Effect.provideService(MachineState, machine),
        Effect.provideService(StateRepository, repository),
      )).pipe(Effect.map(payload)),
      localPreservation: (change) => mapFailure(localPreservation({
        folder: dirname(statePath), scope: "local", statePath,
      }, change).pipe(Effect.provideService(MachineState, machine))).pipe(Effect.map(payload)),
      status: (follower) =>
        follower === undefined
          ? mapFailure(
            repository.getFollowerSynchronizationConfiguration(),
          ).pipe(
            Effect.flatMap((configuration) =>
              Effect.gen(function*() {
                const machineRole = yield* mapFailure(
                  enrollment.source().pipe(
                    Effect.map((source) => ({
                      role: "source" as const,
                      sourceFingerprint: source.source.publicKeyFingerprint,
                      tlsFingerprint: source.tlsFingerprint,
                    })),
                    Effect.catchTag("SourceNotInitializedError", () =>
                      Effect.succeed({ role: "unconfigured" as const })),
                  ),
                );
                const shield = yield* mapFailure(shieldStatus(statePath).pipe(Effect.provideService(StateRepository, repository)));
                const tunnelReport = yield* mapFailure(tunnelStatus({
                  stateDirectory: join(dirname(statePath), "tunnel"),
                }));
                if (configuration === undefined) {
                  const [lastRun, watcher] = yield* mapFailure(Effect.all([
                    repository.latestCompletedRun(localProjectionFollower),
                    runLockHolder(watcherLease),
                  ]));
                  const notReached = (detail: string) => ({
                    reached: false,
                    detail,
                  });
                  return {
                    machineRole, shield,
                    lastRun: lastRun ?? null,
                    watch: { state: watcher === undefined ? "not-running" : "running" },
                    fleetUpdate: yield* Effect.try({ try: () => readFleetUpdate(statePath), catch: (cause) => new CliCommandFailure({ category: "human-action-required", message: String(cause) }) }),
                    lifecycle: {
                      discovered: notReached("no Source endpoint is configured"),
                      selected: notReached("no profile is selected"),
                      reachable: notReached("no Source endpoint is configured"),
                      enrolled: notReached("this machine is not enrolled"),
                      converged: notReached("enrollment is required before convergence"),
                    },
                    tunnel: tunnelReport,
                  };
                }
                const [state, appliedResources, lastRun, hasIncompleteCommits] = yield* Effect.all([
                  mapFailure(repository.loadState(configuration.follower.id)),
                  mapFailure(repository.loadAppliedResources(configuration.follower.id)),
                  mapFailure(repository.latestCompletedRun(configuration.follower.id)),
                  mapFailure(repository.hasIncompleteResourceCommits(configuration.follower.id)),
                ]);
                const revisions = [...new Set(
                  appliedResources.map((resource) => resource.revision),
                )];
                const lifecycle = yield* withTunnel(
                  {
                    stateDirectory: join(dirname(statePath), "tunnel"),
                    sourceEndpoint: configuration.source.endpoint,
                    tlsFingerprint: configuration.source.tlsFingerprint,
                    sourceFingerprint: configuration.source.signingFingerprint,
                  },
                  (endpoint) =>
                    queryFollowerLifecycle({
                      endpoint,
                      tlsFingerprint: configuration.source.tlsFingerprint,
                      sourceFingerprint: configuration.source.signingFingerprint,
                      credentialReference: configuration.credentialReference,
                      timeoutMilliseconds:
                        configuration.scheduledInvocation.timeoutMilliseconds,
                      profile: configuration.profile,
                      appliedRevisions: revisions,
                    }).pipe(Effect.provideService(MachineState, machine)),
                ).pipe(
                  Effect.catch((tunnelError) =>
                    Effect.succeed({
                      discovered: { reached: true, detail: configuration.source.endpoint },
                      selected: { reached: true, detail: configuration.profile },
                      reachable: { reached: false, detail: tunnelError.message },
                      enrolled: { reached: false, detail: "Source unreachable through SSH tunnel" },
                      converged: { reached: false, detail: "Source unreachable through SSH tunnel" },
                    })
                  ),
                );
                const receipt = yield* completionReceipt(configuration);
                return {
                  machineRole: {
                    role: "follower" as const,
                    follower: configuration.follower.id,
                    sourceFingerprint: configuration.source.signingFingerprint,
                    tlsFingerprint: configuration.source.tlsFingerprint,
                  },
                  ...state, shield,
                  fleetUpdate: yield* Effect.try({ try: () => readFollowerFleet(statePath), catch: (cause) => new CliCommandFailure({ category: "human-action-required", message: String(cause) }) }),
                  enrollmentLifecycle: configuration.lifecycle._tag,
                  enrollmentRecovery: configuration.lifecycle._tag === "RollbackPending" ? rollbackRecoveryDetail : undefined,
                  lastRun: lastRun ?? null,
                  lifecycle: {
                    ...lifecycle,
                    enrolled: configuration.lifecycle._tag === "RollbackPending"
                      ? { reached: false, detail: rollbackRecoveryDetail } : lifecycle.enrolled,
                    converged: followerConvergence(
                      lifecycle.converged,
                      lastRun === undefined
                        ? undefined
                        : {
                          revision: lastRun.revision,
                          outcome: lastRun.outcome.outcome,
                          completedAt: lastRun.completedAt,
                        },
                      hasIncompleteCommits,
                    ),
                  },
                  tunnel: tunnelReport,
                  completionReceipt: receipt,
                };
              })
            ),
            Effect.map(payload),
          )
          : mapFailure(repository.loadState(follower)).pipe(
            Effect.flatMap((state) =>
              mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
                Effect.flatMap((configuration) =>
                  Effect.gen(function*() {
                    const receipt = configuration?.follower.id === follower
                      ? yield* completionReceipt(configuration)
                      : undefined;
                    const base = {
                      ...state,
                      lastRun: (yield* mapFailure(repository.latestCompletedRun(follower))) ?? null,
                    };
                    return receipt === undefined
                      ? base
                      : { ...base, completionReceipt: receipt };
                  })
                ),
              )
            ),
            Effect.map(payload),
          ),
      setAgentPolicy: (policy) =>
        mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
          Effect.flatMap((configuration) => {
            if (configuration === undefined) return Effect.fail(agentPolicyRequiresFollower());
            return mapFailure(repository.loadState(configuration.follower.id)).pipe(
              Effect.flatMap((state) =>
                state.sourceIdentity === undefined
                  ? Effect.fail(new CliCommandFailure({
                    category: "usage-or-configuration",
                    message: "follower source identity is not configured",
                  }))
                  : mapFailure(
                    repository.saveFollowerSynchronizationConfiguration({
                      sourceIdentity: state.sourceIdentity,
                      expectedConfiguration: configuration,
                      configuration: {
                        ...configuration,
                        agentPolicy: policy,
                        updatedAt: new Date().toISOString(),
                      },
                    }),
                  )
              ),
              Effect.as(payload(policy)),
            );
          }),
        ),
      getAgentPolicy: () =>
        mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
          Effect.flatMap((configuration) =>
            configuration === undefined
              ? Effect.fail(agentPolicyRequiresFollower())
              : Effect.succeed(configuration.agentPolicy)
          ),
          Effect.map(payload),
        ),
      // A shell expands `--allow-path ~/x` before Canonfig sees it, but a
      // quoted `~` or a relative path arrives as written. Each path is stored
      // resolved the way this machine resolves profile targets, so the bounds
      // hold the same absolute paths a synchronization run gives Agent Tasks.
      setAgentHarness: (requested) =>
        Effect.forEach(requested.allowedPaths, (path) => mapFailure(machine.normalizePath({ path }))).pipe(
          Effect.map((paths) => ({ ...requested, allowedPaths: paths.map((path) => path.absolute) })),
          Effect.flatMap((agentHarness) =>
            mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
              Effect.flatMap((configuration) => {
                if (configuration === undefined) {
                  return Effect.fail(new CliCommandFailure({
                    category: "usage-or-configuration",
                    message: "follower synchronization configuration is not enrolled",
                  }));
                }
                return mapFailure(repository.loadState(configuration.follower.id)).pipe(
                  Effect.flatMap((state) =>
                    state.sourceIdentity === undefined
                      ? Effect.fail(new CliCommandFailure({
                        category: "usage-or-configuration",
                        message: "follower source identity is not configured",
                      }))
                      : mapFailure(
                        repository.saveFollowerSynchronizationConfiguration({
                          sourceIdentity: state.sourceIdentity,
                          expectedConfiguration: configuration,
                          configuration: {
                            ...configuration,
                            agentHarness,
                            updatedAt: new Date().toISOString(),
                          },
                        }),
                      )
                  ),
                  Effect.as(payload(agentHarness)),
                );
              }),
            )
          ),
        ),
      getAgentHarness: () =>
        mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
          Effect.flatMap((configuration) =>
            configuration?.agentHarness === undefined
              ? Effect.fail(new CliCommandFailure({
                category: "usage-or-configuration",
                message: "agent harness is not configured",
              }))
              : Effect.succeed(configuration.agentHarness)
          ),
          Effect.map(payload),
        ),
      setSchedule: (input) => Effect.gen(function*() {
        const configuration = yield* mapFailure(repository.getFollowerSynchronizationConfiguration());
        if (!configuration) return yield* new CliCommandFailure({
          category: "usage-or-configuration",
          message: `canonfig schedule set${"profileDefault" in input ? " --default" : ""} needs an enrolled follower; enroll, then apply the selected profile first`,
        });
        if (configuration.lifecycle._tag !== "Active") return yield* new CliCommandFailure({
          category: "usage-or-configuration",
          message: "follower enrollment is pending; finish or resume enrollment before selecting a schedule",
        });
        const calendar = "profileDefault" in input
          ? configuration.scheduleDefault && syncScheduleFromDefault(configuration.scheduleDefault)
          : input.schedule;
        if (!calendar) return yield* new CliCommandFailure({
          category: "usage-or-configuration",
          message: "the selected profile declares no scheduleDefault (or no revision has been applied yet); run `canonfig sync --apply`, or choose a calendar with `canonfig schedule set <calendar>`",
        });
        const schedule = yield* mapFailure(validateSchedule(calendar));
        const { toolDirectory } = input;
        const desired = { schedule, toolDirectory, executable: "profileDefault" in input ? undefined : input.executable };
        yield* mapFailure(checkScheduleTools(configuration.follower.id, desired).pipe(
          Effect.provideService(MachineState, machine), Effect.provideService(StateRepository, repository),
        ));
        // Only a successful preflight may change what the next apply reconciles.
        yield* persistScheduleOverride(repository, configuration, "profileDefault" in input
          ? { kind: "inherit", toolDirectory } : { kind: "schedule", ...desired });
        return payload(yield* mapFailure(schedules.update(desired)));
      }),
      scheduleStatus: () =>
        mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
          Effect.flatMap((configuration) => {
            if ((configuration !== undefined && configuration.lifecycle._tag !== "Active")) return Effect.succeed(payload({
              state: "enrollment-pending",
              detail: `${unscheduledDetail(configuration)}. A native job may remain installed; remove it with \`canonfig schedule remove\` if it is no longer wanted`,
            }));
            const input = finalizedScheduleInput(configuration);
            if (input === undefined) {
              // No decision; a job an earlier release installed may still run.
              return mapFailure(schedules.status()).pipe(
                Effect.map((native) =>
                  payload(native.state === "not-installed"
                    ? { state: "not-selected", platform: native.platform, detail: unscheduledDetail(configuration) }
                    : { state: "unmanaged", platform: native.platform, detail: configuration === undefined || configuration.lifecycle._tag !== "Active"
                      ? `${unscheduledDetail(configuration)}. A native job remains installed; remove it with \`canonfig schedule remove\` if it is no longer wanted`
                      : unmanagedScheduleDetail, nativeState: native.state })
                ),
              );
            }
            return readScheduleFires(repository).pipe(Effect.flatMap((fires) => mapFailure(schedules.status(input)).pipe(
              Effect.map((status) =>
                payload({
                  ...status,
                  toolDirectory: input.toolDirectory,
                  profileDefault: configuration?.scheduleOverride?.kind === "inherit",
                  lastFire: currentScheduleFires(status, fires).at(-1),
                  unattendedRuns: describeUnattendedRuns(currentScheduleFires(status, fires)).text,
                })
              ),
            )));
          }),
        ),
      runSchedule: (options) => Effect.gen(function*() {
        const configuration = yield* mapFailure(repository.getFollowerSynchronizationConfiguration());
        const input = finalizedScheduleInput(configuration);
        if (input === undefined) {
          return yield* new CliCommandFailure({
            category: "human-action-required",
            message: `${unscheduledDetail(configuration)}. Run \`canonfig schedule set\` with the chosen calendar before retrying.`,
          });
        }
        const invocation = yield* mapFailure(schedules.run({ ...input, ...options }).pipe(
          Effect.provideService(StateRepository, repository),
        ));
        const result = { ...invocation, run: invocation.outcome?.run };
        if (invocation._tag === "Failed" && invocation.failureCategory !== undefined) {
          return yield* new CliCommandFailure({
            category: invocation.failureCategory, message: invocation.reason, details: payload(result),
            deferredFleetCheck: invocation.deferredFleetCheck,
          });
        }
        if (invocation.outcome !== undefined && invocation.outcome.outcome !== "Converged") {
          return yield* outcomePayload(result);
        }
        if (invocation._tag === "Failed" || invocation.outcome === undefined) {
          return yield* new CliCommandFailure({
            category: "verification-or-apply-failure",
            message: invocation._tag === "Failed" ? invocation.reason
              : "the native invocation completed without a synchronization result; check `canonfig status`",
            details: payload(result),
          });
        }
        return payload(result);
      }),
      removeSchedule: () =>
        mapFailure(repository.getFollowerSynchronizationConfiguration()).pipe(
          Effect.flatMap((configuration) => persistScheduleOverride(repository, configuration, { kind: "disabled" })),
          Effect.andThen(mapFailure(schedules.remove())),
          Effect.map(payload),
        ),
      watch: (input) => {
        const operation = Effect.gen(function*() {
          const initial = yield* watchMode;
          const previous = initial ? yield* readWatchPass(stateDirectory) : undefined;
          let retry = initial !== undefined && previous?.outcome === "failed" && previous.retryFollower === initial.follower;
          // What the last clean check saw. A failed pass clears it, so any change retries.
          let checked: typeof initial;
          const pass = async (arm?: (paths: readonly string[]) => void, changes?: ReadonlySet<string>): Promise<WatchPass | undefined> => {
            if (checked && changes && !await checked.mayInstall(changes)) return undefined;
            const current = await Effect.runPromise(Effect.result(watchMode));
            if (Result.isSuccess(current) && initial?.follower !== current.success?.follower) {
              throw new CliCommandFailure({ category: "usage-or-configuration", message: "Machine role changed. Restart the watcher." });
            }
            const result = await Effect.runPromise(Effect.gen(function*() {
              if (Result.isFailure(current)) return yield* current.failure;
              const mode = current.success;
              if (mode) {
                arm?.(mode.paths);
                const pending = yield* mapFailure(mode.pending.pipe(Effect.provideService(MachineState, machine)));
                if (!pending && !retry) return "no pending Shield imports";
                // Admission may finish before a later step (e.g. backup scheduling) fails.
                retry = true;
              }
              yield* service.synchronize({ mode: "apply", noInput: true, expectedFollower: mode?.follower });
              retry = false;
              return mode ? "completed follower sync" : "applied the Canonical Folder";
            }).pipe(Effect.match({
              onSuccess: (message): WatchPass => ({ at: new Date().toISOString(), outcome: "applied", message }),
              onFailure: (failure): WatchPass => ({
                at: new Date().toISOString(), outcome: "failed", message: failure.message, category: failure.category,
                retryFollower: retry ? initial?.follower : undefined,
              }),
            })));
            checked = result.outcome === "applied" && Result.isSuccess(current) ? current.success : undefined;
            await Effect.runPromise(recordWatchPass(stateDirectory, result).pipe(Effect.ignore));
            return result;
          };
          // Interrupting the command (SIGINT, SIGTERM) aborts the watcher and then
          // waits for it, so a pass that is applying finishes before the runtime
          // tears down its layers. Effect.tryPromise would not wait.
          let stoppedBy: CliCommandFailure | undefined;
          yield* runCancellablePromise((signal) =>
            watchFolder(folderOf(statePath), pass, input.report, signal, undefined, initial?.paths).catch((cause: Error) => {
              stoppedBy = cause instanceof CliCommandFailure ? cause : new CliCommandFailure({
                category: "internal",
                message: `the folder watcher stopped: ${cause.message}`,
              });
            })
          );
          if (stoppedBy !== undefined) return yield* stoppedBy;
          return payload({ stopped: true });
        });
        return withRunLock(watcherLease, "watch", operation, { build: buildIdentity }).pipe(
          Effect.mapError((error) => error instanceof CliCommandFailure ? error : commandFailure(error)),
        );
      },
      // Exit codes follow `source service status`: a watcher that is installed
      // but not applying changes needs a person (3), a stale definition is drift (4).
      watchStatus: () => mapFailure(watches.status()).pipe(Effect.flatMap((status) =>
        status.state === "running" || status.state === "not-installed"
          ? Effect.succeed(payload(status))
          : Effect.fail(new CliCommandFailure({
            category: status.state === "drifted" ? "conflict-or-drift" : "human-action-required",
            message: status.detail,
            details: payload(status),
          }))
      )),
      enableWatch: () => watchMode.pipe(Effect.andThen(changeWatcher(true))),
      disableWatch: () => changeWatcher(false),
      configureTunnel: (input) =>
        Effect.gen(function*() {
          const invitation = yield* mapFailure(readInvitationEnvelope({
            path: input.invitationPath,
          }));
          const sshHostKey = yield* Effect.tryPromise({
            try: async () => (await readFile(input.sshHostKeyPath, "utf8")).trim(),
            catch: () =>
              new CliCommandFailure({
                category: "usage-or-configuration",
                message: "the pinned SSH host key file could not be read",
              }),
          });
          let endpoint: URL;
          try {
            endpoint = new URL(invitation.endpoint);
          } catch {
            return yield* new CliCommandFailure({
              category: "usage-or-configuration",
              message: "the invitation Source endpoint is invalid",
            });
          }
          const remoteHost = endpoint.hostname.replaceAll("[", "").replaceAll("]", "");
          if (remoteHost !== "127.0.0.1" && remoteHost !== "::1") {
            return yield* new CliCommandFailure({
              category: "usage-or-configuration",
              message: "the invitation Source endpoint is not loopback-only; tailnet invitations connect directly without an SSH tunnel",
            });
          }
          const report = yield* mapFailure(configureTunnel({
            sshHost: input.sshHost,
            sshPort: input.sshPort,
            sshUser: input.sshUser,
            sshHostKey,
            remoteHost,
            remotePort: endpoint.port === "" ? 443 : Number(endpoint.port),
            tlsFingerprint: invitation.tlsFingerprint,
            sourceFingerprint: invitation.sourceFingerprint,
            stateDirectory: join(dirname(statePath), "tunnel"),
            sshExecutable: input.sshExecutable,
            sshArguments: input.sshArguments,
            timeoutMilliseconds: input.timeoutMilliseconds,
          }));
          return payload(report);
        }),
      tunnelStatus: () =>
        mapFailure(tunnelStatus({
          stateDirectory: join(dirname(statePath), "tunnel"),
        })).pipe(Effect.map(payload)),
      removeTunnel: () =>
        mapFailure(removeTunnel({
          stateDirectory: join(dirname(statePath), "tunnel"),
        })).pipe(Effect.map(payload)),
      doctor: (input) =>
        // Probe the configuration a run would actually use: the agent policy
        // and harness live in the follower configuration, so a machine
        // without one has no agent policy to check.
        Effect.all([
          mapFailure(repository.getFollowerSynchronizationConfiguration()),
          effectiveScheduleInput(repository),
          readScheduleFires(repository),
          tunnelStatus({ stateDirectory: join(dirname(statePath), "tunnel") }).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          ),
        ]).pipe(
          Effect.flatMap(([configuration, schedule, fires, tunnelReport]) => {
            const baseSource = configuration === undefined
              ? doctorSource
              : {
                endpoint: configuration.source.endpoint,
                tlsFingerprint: configuration.source.tlsFingerprint,
                credentialReference: configuration.credentialReference,
              };
            const runWith = (endpointOverride?: string, tunnelError?: string) =>
              runDoctorProbes({
                ...input,
                statePath,
                environment: (name) => process.env[name],
                mcpLaunch: { environment: process.env, cwd: process.cwd() },
                agentPolicy: configuration?.agentPolicy,
                schedule,
                fires,
                unscheduledDetail: unscheduledDetail(configuration),
                source: baseSource === undefined
                  ? undefined
                  : { ...baseSource, endpoint: endpointOverride ?? baseSource.endpoint },
                tunnel: tunnelReport?.configured && tunnelReport.endpoint === baseSource?.endpoint
                  ? tunnelReport
                  : undefined,
                tunnelError,
                agent: configuration?.agentHarness === undefined
                  ? doctorAgent
                  : {
                    adapter: configuration.agentHarness.kind,
                    executable: configuration.agentHarness.executable,
                  },
              }).pipe(
                Effect.map((report) => configuration?.lifecycle._tag !== "RollbackPending" ? report : {
                  ...report,
                  status: report.status === "healthy" ? "degraded" as const : report.status,
                  probes: report.probes.map((probe) => probe.name !== "source" ? probe : {
                    ...probe,
                    status: probe.status === "pass" ? "warning" as const : probe.status,
                    message: `${rollbackRecoveryDetail}. ${probe.message}`,
                    details: { ...probe.details, enrollmentLifecycle: "RollbackPending", recovery: rollbackRecoveryDetail },
                  }),
                }),
                Effect.flatMap((report) =>
                  shareDoctorReport(report, configuration, input.timeoutMilliseconds, endpointOverride)
                ),
              );
            if (baseSource === undefined || !tunnelReport?.configured || tunnelReport.endpoint !== baseSource.endpoint) {
              return runWith(undefined, undefined);
            }
            return withTunnel(
              {
                stateDirectory: join(dirname(statePath), "tunnel"),
                sourceEndpoint: baseSource.endpoint,
                tlsFingerprint: configuration?.source.tlsFingerprint,
                sourceFingerprint: configuration?.source.signingFingerprint,
                timeoutMilliseconds: input.timeoutMilliseconds,
              },
              (endpoint) => runWith(endpoint, undefined),
            ).pipe(
              Effect.catch((tunnelFailure) => runWith(undefined, tunnelFailure.message)),
            );
          }),
        ).pipe(
          Effect.provideService(MachineState, machine),
          Effect.provideService(StateRepository, repository),
          Effect.flatMap((report) => {
            const category = doctorFailureCategory(report);
            return category === undefined
              ? Effect.succeed(payload(report))
              : Effect.fail(new CliCommandFailure({
                category,
                message: "one or more doctor probes failed",
                details: payload(report),
              }));
          }),
        ),
    };
    return service;
  });

/**
 * Gives the Source's Machines view this machine's latest doctor report. An
 * active Follower sends it; a Source records its own. Sharing never changes
 * the probes, and a failure is reported beside them rather than hidden.
 */
const shareDoctorReport = (
  report: DoctorReport,
  configuration: FollowerSynchronizationConfiguration | undefined,
  timeoutMilliseconds: number,
  endpointOverride?: string | undefined,
) =>
  Effect.gen(function*() {
    const withSourceReport = (sourceReport: DoctorSourceReport): DoctorReport => ({ ...report, sourceReport });
    const share = <E, R>(send: Effect.Effect<void, E, R>, done: DoctorSourceReport, failure: (error: E) => string) => send.pipe(
      Effect.as(withSourceReport(done)),
      Effect.catch((error) => Effect.succeed(withSourceReport({ status: "failed", detail: failure(error) }))),
    );
    if (configuration?.lifecycle._tag === "Active") {
      // When the source probe already waited out an unreachable Source (transport) or a credential store
      // that did not answer (human-action-required), a second attempt would only repeat that wait. Other
      // source failures, such as a release-line mismatch, still allow the report, which crosses release lines.
      const source = report.probes.find((probe) => probe.name === "source");
      if (source?.status === "fail" && (source.category === "transport" || source.category === "human-action-required")) {
        return withSourceReport({ status: "failed", detail: `not shared with the Source: ${source.message}` });
      }
      return yield* share(reportMachineHealth({
        endpoint: endpointOverride ?? configuration.source.endpoint, tlsFingerprint: configuration.source.tlsFingerprint,
        sourceFingerprint: configuration.source.signingFingerprint, credentialReference: configuration.credentialReference,
        timeoutMilliseconds,
      }, machineHealthOf(report)), { status: "sent", detail: "shared with the Source's Machines view" },
      (error) => `not shared with the Source: ${describeRuntimeError(error).message}`);
    }
    const repository = yield* StateRepository;
    const sourceRecord = yield* repository.getEnrollmentSource().pipe(Effect.option);
    if (Option.isNone(sourceRecord) || sourceRecord.value === undefined) return report;
    // The same resolved database path the Machines route reads from.
    const record = Effect.flatMap(repository.databaseFile(), (state) => recordMachineHealth(state, "source", hostname(), machineHealthOf(report)));
    return yield* share(record, { status: "recorded", detail: "recorded for this Source's Machines view" }, (error) => error.message);
  });

