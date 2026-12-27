import {
  createPrivateKey,
  createPublicKey,
  sign as signPayload,
  verify as verifyPayload,
} from "node:crypto";
import { dirname } from "node:path";

import { Effect, Redacted, Result, Schema } from "effect";

import { describeRuntimeError } from "../cli/failure-taxonomy.ts";
import {
  CliCommandFailure,
  type CliPayload,
  type SourceCommandsService,
} from "../cli/source-commands.ts";
import { SourceSignature } from "../domain/brand.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { makeEnrollment, type EnrollmentService } from "../enrollment/enrollment.ts";
import { deliverInvitationEnvelope } from "../enrollment/invitation-envelope.ts";
import { startSourceServer } from "../enrollment/source-server.ts";
import { preparePublicationHistory } from "../history/history-capture.ts";
import { readHistorySettings } from "../history/history-config.ts";
import { CredentialStorageError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { scanFolder } from "../profile/discovery.ts";
import { updateToolPins } from "../profile/tool-updates.ts";
import {
  InvalidPublicationResourcesError,
  PublicationSigningError,
} from "../profile/profile-catalog.errors.ts";
import {
  makePublication,
  previewPublication,
  type ProfileRevisionSigner,
} from "../profile/publication.ts";
import { importSkillFile } from "../projection/skill-transfer.ts";
import type { ArchiveSigner } from "../projection/archive.ts";
import { makeSourceService } from "../source-service/source-service.ts";
import { refuseOnFollower } from "../state/machine-role.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  commandFailure,
  invalidResourcesFailure,
  mapFailure,
  payload,
  supervisedSourceModes,
} from "./command-helpers.ts";

/**
 * Verify the signing key against the recorded Source identity before signing
 * Profile Revisions or export manifests. Preserve the credential store's
 * failure category and message.
 */
export const loadSourceSigner = (enrollment: EnrollmentService) =>
  Effect.gen(function*() {
    const credentials = yield* enrollment.sourceCredentials().pipe(
      Effect.mapError((error) =>
        error._tag === "CredentialStorageError" || error._tag === "SourceCredentialMismatchError"
          ? error
          : new PublicationSigningError({
            operation: "sign",
            reason: error.message,
          })
      ),
    );
    const material = credentials.material;
    const encodedKey = credentials.signingPrivateKey;
    const privateKey = yield* Effect.try({
      try: () => createPrivateKey(Redacted.value(encodedKey)),
      catch: (error) =>
        new PublicationSigningError({
          operation: "sign",
          reason: String(error),
        }),
    });
    const publicKey = createPublicKey(privateKey);
    const signer: ProfileRevisionSigner = {
      keyId: material.source.keyId,
      sign: (value) =>
        Effect.try({
          try: () => Schema.decodeUnknownSync(SourceSignature)(
            `ed25519:${signPayload(
              null,
              Buffer.from(value),
              privateKey,
            ).toString("base64url")}`,
          ),
          catch: (error) =>
            new PublicationSigningError({
              operation: "sign",
              reason: String(error),
            }),
        }),
      verify: (value, signature) =>
        Effect.try({
          try: () =>
            signature.startsWith("ed25519:")
            && verifyPayload(
              null,
              Buffer.from(value),
              publicKey,
              Buffer.from(signature.slice("ed25519:".length), "base64url"),
            ),
          catch: (error) =>
            new PublicationSigningError({
              operation: "verify",
              reason: String(error),
            }),
        }),
    };
    // sourceCredentials proved the key hashes to this fingerprint.
    const archiveSigner: ArchiveSigner = {
      fingerprint: material.source.publicKeyFingerprint,
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      sign: signer.sign,
    };
    return { signer, archiveSigner };
  });

/** Sign and store the folder's next revision, recording it in History when that is on. A History restore already holds the run lock. */
export const publishFolder = (
  enrollment: EnrollmentService,
  folder: string,
  input: { readonly reviewer: string; readonly reviewedDigest?: string | undefined },
) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const { signer } = yield* loadSourceSigner(enrollment);
    return yield* makePublication(signer, yield* StateRepository).publish({
      folder,
      reviewer: input.reviewer,
      reviewedDigest: input.reviewedDigest,
      publishedAt: new Date().toISOString(),
      prepareHistory: (publication) => preparePublicationHistory(folder, publication).pipe(Effect.provideService(MachineState, machine)),
    });
  });

/** Source commands for the Canonical Folder that holds the state database. */
export const makeSourceCommands = (
  statePath: string,
): Effect.Effect<SourceCommandsService, never, MachineState | StateRepository> =>
  Effect.gen(function*() {
    const folder = dirname(statePath);
    const enrollment = yield* makeEnrollment();
    const machine = yield* MachineState;
    const repository = yield* StateRepository;
    const sourceService = yield* makeSourceService({ stateDirectory: folder });
    const sourceIdentity = enrollment.source().pipe(
      Effect.map((material) => ({
        tlsFingerprint: material.tlsFingerprint,
        sourceFingerprint: material.source.publicKeyFingerprint,
      })),
    );
    // A Follower's folder is its Source's mirror, so every Source command
    // that would scan, publish, serve or hand out access stops here before it
    // touches anything. `source init` is refused in Enrollment.initializeSource,
    // which a Source setup's apply reaches too. `service status` and
    // `service remove` stay available: they only report or clean up.
    const asSource = (
      action: string,
      effect: Effect.Effect<CliPayload, CliCommandFailure>,
    ): Effect.Effect<CliPayload, CliCommandFailure> =>
      mapFailure(refuseOnFollower(repository, action)).pipe(Effect.andThen(effect));

    const service: SourceCommandsService = {
      initialize: () => mapFailure(enrollment.initializeSource()).pipe(Effect.map(payload)),
      fleetStatus: () => asSource("inspect a Fleet Update", mapFailure(enrollment.fleetStatus()).pipe(Effect.map(payload))),
      startFleetUpdate: (input) => asSource("start a Fleet Update", mapFailure(enrollment.startFleetUpdate(input)).pipe(Effect.map(payload))),
      stopFleetUpdate: (apply) => asSource("stop a Fleet Update", mapFailure(enrollment.stopFleetUpdate(apply)).pipe(Effect.map(payload))),
      scan: (input) =>
        asSource("scan its folder for tools", mapFailure(scanFolder({ folder, ...input })).pipe(Effect.map(payload))),
      updateTools: (input) =>
        mapFailure(refuseOnFollower(repository, "check its tool pins")).pipe(
          Effect.andThen(mapFailure(updateToolPins(folder, input).pipe(Effect.provideService(MachineState, machine)))),
        ),
      importSkill: (file, reviewedDigest) => asSource("import a shared skill", mapFailure(
        importSkillFile(statePath, file, reviewedDigest).pipe(
          Effect.provideService(MachineState, machine),
          Effect.provideService(StateRepository, repository),
        ),
      ).pipe(Effect.map(payload))),
      preview: () => asSource("preview publication", mapFailure(previewPublication(folder, repository)).pipe(
        Effect.map(({ profile, reviewDigest, changes }) => payload({ profileId: profile.id, reviewDigest, ...changes })),
      )),
      publish: (input) =>
        asSource("publish a revision", Effect.gen(function*() {
          const publish = publishFolder(enrollment, folder, input);
          // Two publications must not race for History's one pending commit.
          return yield* (yield* readHistorySettings(folder)).enabled ? withRunLock(statePath, "source publish", publish) : publish;
        }).pipe(
          Effect.provideService(MachineState, machine),
          Effect.provideService(StateRepository, repository),
          Effect.mapError((error) =>
            error instanceof InvalidPublicationResourcesError
              ? invalidResourcesFailure(error.errors)
              : commandFailure(error)
          ),
          Effect.map(payload),
        )),
      serve: (input) =>
        asSource("serve as a Source", mapFailure(startSourceServer(input).pipe(
          Effect.provideService(MachineState, machine),
          Effect.provideService(StateRepository, repository),
          // A Source whose keys sit in a store this session cannot reach
          // (no user session bus, a locked Keychain) is told how it can run
          // unattended, next to the store's own recovery text.
          Effect.mapError((error) => {
            const cause: unknown = error;
            return cause instanceof CredentialStorageError
              ? new CredentialStorageError({
                operation: cause.operation,
                reference: cause.reference,
                message: `${cause.message}. ${supervisedSourceModes}`,
              })
              : error;
          }),
        )).pipe(
          Effect.map((handle) => payload({
            endpoint: handle.endpoint,
            fingerprint: handle.fingerprint,
          })),
        )),
      installService: (input) =>
        asSource("install the Source service", Effect.gen(function*() {
          const identity = yield* sourceIdentity.pipe(
            Effect.mapError((error) => {
              const failure = commandFailure(error);
              return new CliCommandFailure({
                category: failure.category,
                message:
                  `the Source service serves this machine's Source identity, which is unavailable: ${failure.message}. Run \`canonfig source init\` first if this machine is not a Source yet`,
              });
            }),
          );
          return payload(yield* mapFailure(sourceService.install(input, identity)));
        })),
      serviceStatus: () =>
        Effect.gen(function*() {
          const identity = yield* Effect.result(sourceIdentity);
          const inspected = yield* Effect.result(mapFailure(sourceService.status(Result.getOrUndefined(identity))));
          if (Result.isFailure(identity) && identity.failure._tag === "SourceCredentialMismatchError") {
            const { category, code, message } = describeRuntimeError(identity.failure);
            if (Result.isFailure(inspected)) {
              return yield* new CliCommandFailure({
                category,
                code,
                message: `${message} Source service status could not be read: ${inspected.failure.message}`,
              });
            }
            return yield* new CliCommandFailure({
              category,
              code,
              message,
              details: payload(inspected.success),
            });
          }
          if (Result.isFailure(inspected)) return yield* inspected.failure;
          const status = inspected.success;
          if (status.state === "running" || status.state === "not-installed") {
            return payload(status);
          }
          return yield* new CliCommandFailure({
            category: status.state === "drifted" ? "conflict-or-drift" : "human-action-required",
            message: status.detail,
            details: payload(status),
          });
        }),
      removeService: () => mapFailure(sourceService.remove()).pipe(Effect.map(payload)),
      invite: (input) =>
        asSource("invite followers", Effect.gen(function*() {
          const grant = yield* mapFailure(enrollment.createInvitation(input));
          const outputPath = yield* mapFailure(deliverInvitationEnvelope({
            grant,
            path: input.outputPath,
            timeoutMilliseconds: input.timeoutMilliseconds,
          }).pipe(
            Effect.catch((deliveryError) =>
              enrollment.removeInvitation(grant.code).pipe(
                Effect.flatMap(() => Effect.fail(deliveryError)),
              )
            ),
          ));
          return payload({
            outputPath,
            endpoint: grant.endpoint,
            expiresAt: grant.expiresAt,
            groups: grant.groups,
          });
        })),
      revoke: (follower) =>
        asSource("revoke followers", mapFailure(enrollment.revokeFollower(follower)).pipe(
          Effect.as(payload({ follower, revoked: true })),
        )),
      listProfiles: () =>
        mapFailure(repository.listRevisions()).pipe(
          Effect.map((revisions) => payload({
            revisions: revisions.map((revision) => ({
              id: revision.id,
              profileId: revision.profileId,
              sequence: revision.sequence,
              digest: revision.digest,
              publishedAt: revision.publishedAt,
            })),
          })),
        ),
      inspectProfile: (revision) =>
        mapFailure(repository.getRevision(revision)).pipe(Effect.map(payload)),
    };
    return service;
  });
