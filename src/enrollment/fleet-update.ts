import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { Effect, Redacted, Schema } from "effect";

import { ProfileRevisionId } from "../domain/brand.ts";
import {
  FleetDirective,
  FleetUpdate,
  FollowerFleetRecord,
  MachineHealth,
  MachineHealthEntry,
  type FleetReport,
  type FleetStart,
  type MachineHealthReport,
  SignedFleetDirective,
} from "../domain/fleet-update.ts";
import { asJson, canonicalJson } from "../profile/profile-codec.ts";
import { buildIdentity } from "../runtime/build-identity.ts";
import { verifyFleetRelease, type FleetReleaseVerifier } from "../runtime/fleet-release.ts";
import { regular, syncDirectory } from "../runtime/update/core.ts";
import type { StateRepository } from "../state/state-repository.service.ts";
import { stateFormatVersion } from "../state/state-schema.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import {
  EnrollmentConfigurationError,
  MalformedEnrollmentRequestError,
  type EnrollmentError,
} from "./enrollment.errors.ts";
import type { AuthenticatedFollower, SourceCredentials } from "./enrollment.types.ts";

export const fleetPath = (state: string): string => `${state}.fleet-update.v2.json`;
const maximumFleetRecordBytes = 1_048_576;

export function readFleetUpdate(state: string): FleetUpdate | null {
  const path = fleetPath(state);
  regular(path);
  if (!existsSync(path)) return null;
  if (statSync(path).size > maximumFleetRecordBytes) {
    throw new Error("Fleet Update state exceeds 1 MiB");
  }
  return Schema.decodeUnknownSync(Schema.fromJsonString(FleetUpdate), { onExcessProperty: "error" })(
    readFileSync(path, "utf8"),
  );
}

export function writeFleetRecord(
  path: string,
  value: FleetUpdate | MachineHealth | MachineHealthEntry | FollowerFleetRecord,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  regular(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  const descriptor = openSync(temporary, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, path);
  syncDirectory(dirname(path));
}

export const machineHealthDirectory = (state: string): string => `${state}.machine-health`;
const machineHealthFile = (state: string, key: string): string =>
  join(machineHealthDirectory(state), `${Buffer.from(key).toString("base64url")}.json`);
const maximumMachineHealthEntryBytes = 1_048_576;

export function readMachineHealth(state: string): MachineHealth {
  const directory = machineHealthDirectory(state);
  let files: Array<string>;
  try {
    files = readdirSync(directory);
  } catch {
    return { machines: {} };
  }
  const machines: Record<string, { name: string; report: MachineHealthReport }> = {};
  for (const file of files.filter((name) => name.endsWith(".json")).sort()) {
    try {
      const path = join(directory, file);
      regular(path);
      if (statSync(path).size > maximumMachineHealthEntryBytes) continue;
      const entry = Schema.decodeUnknownSync(Schema.fromJsonString(MachineHealthEntry), {
        onExcessProperty: "error",
      })(readFileSync(path, "utf8"));
      machines[entry.key] = { name: entry.name, report: entry.report };
    } catch {
      continue;
    }
  }
  return { machines };
}

export const recordMachineHealth = (
  state: string,
  key: string,
  name: string,
  report: MachineHealthReport,
): Effect.Effect<void, EnrollmentConfigurationError> =>
  Effect.try({
    try: () => {
      const entry = Schema.decodeUnknownSync(MachineHealthEntry)({ key, name, report });
      mkdirSync(machineHealthDirectory(state), { recursive: true, mode: 0o700 });
      writeFleetRecord(machineHealthFile(state, entry.key), entry);
    },
    catch: (cause) =>
      new EnrollmentConfigurationError({
        operation: "machine health",
        message: `Machine health could not be recorded: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

export function verifyFleetDirective(
  signed: SignedFleetDirective,
  expectedSource: string,
  expectedFollower: string,
): FleetDirective {
  const decoded = Schema.decodeUnknownSync(SignedFleetDirective)(signed);
  const publicKey = createPublicKey(decoded.publicKey);
  const fingerprint = createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  if (fingerprint !== expectedSource || decoded.directive.source !== expectedSource) {
    throw new Error("Fleet directive is not signed by this follower's Source Machine");
  }
  if (decoded.directive.follower !== expectedFollower) {
    throw new Error("Fleet directive targets a different follower identity");
  }
  if (!decoded.signature.startsWith("ed25519:")) {
    throw new Error("Unsupported Fleet directive signature algorithm");
  }
  const ok = verify(
    null,
    Buffer.from(canonicalJson(asJson(decoded.directive))),
    publicKey,
    Buffer.from(decoded.signature.slice("ed25519:".length), "base64url"),
  );
  if (!ok) throw new Error("Fleet directive signature verification failed");
  return decoded.directive;
}

export interface FleetSource {
  readonly fleetStatus: () => Effect.Effect<FleetUpdate | null, EnrollmentError>;
  readonly startFleetUpdate: (input: FleetStart) => Effect.Effect<FleetUpdate, EnrollmentError>;
  readonly stopFleetUpdate: (apply: boolean) => Effect.Effect<FleetUpdate | null, EnrollmentError>;
  readonly pollFleetUpdate: (
    credential: string,
  ) => Effect.Effect<{ readonly directive: SignedFleetDirective | null }, EnrollmentError>;
  readonly reportFleetUpdate: (
    credential: string,
    report: FleetReport,
  ) => Effect.Effect<void, EnrollmentError>;
  readonly reportMachineHealth: (
    credential: string,
    report: MachineHealthReport,
  ) => Effect.Effect<void, EnrollmentError>;
}

const failure = (
  input: { readonly message: string },
): Effect.Effect<never, EnrollmentConfigurationError> =>
  Effect.fail(new EnrollmentConfigurationError({ operation: "fleet update", message: input.message }));

export function fleetSource(dependencies: {
  readonly repository: StateRepository["Service"];
  readonly credentials: () => Effect.Effect<SourceCredentials, EnrollmentError>;
  readonly authenticate: (credential: string) => Effect.Effect<AuthenticatedFollower, EnrollmentError>;
  readonly release?: FleetReleaseVerifier;
}): FleetSource {
  const { repository, credentials, authenticate, release: verifyRelease = verifyFleetRelease } = dependencies;
  const databaseFile = () =>
    repository.databaseFile().pipe(
      Effect.mapError((cause) => new EnrollmentConfigurationError({ operation: "fleet update", message: cause.message })),
    );
  const read = (path: string) =>
    Effect.try({
      try: () => readFleetUpdate(path),
      catch: (cause) =>
        new EnrollmentConfigurationError({
          operation: "fleet update",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  const write = (path: string, value: FleetUpdate) =>
    Effect.try({
      try: () => writeFleetRecord(fleetPath(path), value),
      catch: (cause) =>
        new EnrollmentConfigurationError({
          operation: "fleet update",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  const mutate = <A>(
    run: (path: string) => Effect.Effect<A, EnrollmentError>,
  ): Effect.Effect<A, EnrollmentError> =>
    databaseFile().pipe(
      Effect.flatMap((path) =>
        Effect.gen(function*() {
          const deadline = Date.now() + 1_500;
          for (;;) {
            const attempt = yield* withRunLock(fleetPath(path), "fleet update", run(path)).pipe(Effect.result);
            if (attempt._tag === "Success") return attempt.success;
            const error = attempt.failure;
            if (error._tag === "RunLockHeldError") {
              if (Date.now() < deadline) {
                yield* Effect.sleep("25 millis");
                continue;
              }
              return yield* new EnrollmentConfigurationError({ operation: "fleet update lock", message: error.message });
            }
            if (error._tag === "MachineFilesystemError") {
              return yield* new EnrollmentConfigurationError({ operation: "fleet update", message: error.message });
            }
            return yield* error;
          }
        })
      ),
    );

  return {
    fleetStatus: () => databaseFile().pipe(Effect.flatMap(read)),

    startFleetUpdate: Effect.fn("FleetSource.start")(function*(input: FleetStart) {
      const keys = yield* credentials();
      const verified = yield* Effect.tryPromise({
        try: (signal) => verifyRelease(buildIdentity.packageVersion, signal),
        catch: (cause) =>
          new EnrollmentConfigurationError({
            operation: "fleet update",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      return yield* mutate((path) =>
        Effect.gen(function*() {
          const previous = yield* read(path);
          if (previous?.status === "running") {
            return yield* failure({
              message: "A follower update rollout is already running; stop it before starting another",
            });
          }
          const roster = (
            yield* repository.listEnrollmentFollowers().pipe(
              Effect.mapError((cause) =>
                new EnrollmentConfigurationError({ operation: "fleet update", message: cause.message })
              ),
            )
          )
            .filter((follower) => !follower.revoked && !follower.pending)
            .sort((left, right) => left.id.localeCompare(right.id));
          if (roster.length === 0) {
            return yield* failure({ message: "Enroll at least one active follower before updating followers" });
          }
          const rollout: FleetUpdate = {
            schema: "canonfig.fleet-update/v2",
            id: randomUUID(),
            sequence: (previous?.sequence ?? 0) + 1,
            source: keys.material.source.publicKeyFingerprint,
            version: verified.version,
            integrity: verified.integrity,
            stateFormat: stateFormatVersion,
            startedAt: new Date().toISOString(),
            status: "running",
            followers: roster.map((follower) => ({
              id: follower.id,
              name: follower.name,
              status: "pending",
              version: null,
              detail: "Waiting for the follower's next sync",
              attempt: null,
              health: null,
            })),
          };
          if (input.apply) yield* write(path, rollout);
          return rollout;
        })
      );
    }),

    stopFleetUpdate: (apply) =>
      mutate((path) =>
        Effect.gen(function*() {
          const rollout = yield* read(path);
          if (rollout === null || rollout.status !== "running") return rollout;
          const stopped: FleetUpdate = { ...rollout, status: "stopped" };
          if (apply) yield* write(path, stopped);
          return stopped;
        })
      ),

    pollFleetUpdate: (credential) =>
      Effect.gen(function*() {
        const authenticated = yield* authenticate(credential);
        const keys = yield* credentials();
        return yield* mutate((path) =>
          Effect.gen(function*() {
            const rollout = yield* read(path);
            if (rollout === null || rollout.status !== "running") return { directive: null };
            if (
              rollout.version !== buildIdentity.packageVersion
              || rollout.source !== keys.material.source.publicKeyFingerprint
            ) {
              yield* write(path, { ...rollout, status: "stopped" });
              return { directive: null };
            }
            const target = rollout.followers.find((follower) => follower.id === authenticated.follower.id);
            if (target === undefined || target.status === "healthy" || target.status === "failed") {
              return { directive: null };
            }
            const attempt = target.attempt ?? randomUUID();
            const directive: FleetDirective = {
              schema: "canonfig.fleet-directive/v2",
              rollout: rollout.id,
              sequence: rollout.sequence,
              follower: target.id,
              source: rollout.source,
              version: rollout.version,
              integrity: rollout.integrity,
              stateFormat: rollout.stateFormat,
              attempt,
            };
            yield* write(path, {
              ...rollout,
              followers: rollout.followers.map((follower) =>
                follower.id === target.id
                  ? {
                    ...follower,
                    attempt,
                    status: "updating",
                    detail: "Directive issued; awaiting verified activation and Convergence",
                  }
                  : follower
              ),
            });
            const privateKey = createPrivateKey(Redacted.value(keys.signingPrivateKey));
            return {
              directive: {
                directive,
                publicKey: createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString(),
                signature: `ed25519:${sign(null, Buffer.from(canonicalJson(asJson(directive))), privateKey).toString("base64url")}`,
              },
            };
          })
        );
      }),

    reportMachineHealth: Effect.fn("FleetSource.reportMachineHealth")(function*(
      credential: string,
      report: MachineHealthReport,
    ) {
      const authenticated = yield* authenticate(credential);
      const path = yield* databaseFile();
      yield* recordMachineHealth(path, authenticated.follower.id, authenticated.follower.name, report);
    }),

    reportFleetUpdate: Effect.fn("FleetSource.report")(function*(
      credential: string,
      report: FleetReport,
    ) {
      const authenticated = yield* authenticate(credential);
      yield* mutate((path) =>
        Effect.gen(function*() {
          const rollout = yield* read(path);
          if (rollout === null || rollout.id !== report.rollout) {
            return yield* new MalformedEnrollmentRequestError({
              message: "Unknown or superseded rollout report",
            });
          }
          const follower = rollout.followers.find((entry) => entry.id === authenticated.follower.id);
          if (follower === undefined || follower.attempt !== report.attempt) {
            return yield* new MalformedEnrollmentRequestError({
              message: "Follower is not awaiting this rollout report",
            });
          }
          if (follower.status === "failed" || follower.status === "healthy") {
            if (
              follower.status === report.status
              && follower.version === report.version
              && follower.detail === report.detail
              && isDeepStrictEqual(follower.health, report.health)
            ) return;
            return yield* new MalformedEnrollmentRequestError({
              message: `Follower already reported ${follower.status} for this rollout attempt`,
            });
          }
          if (report.status === "failed" && report.health !== null) {
            return yield* new MalformedEnrollmentRequestError({ message: "Failed reports cannot include Convergence" });
          }
          if (report.status === "healthy") {
            const health = report.health;
            if (
              health === null
              || health.version !== rollout.version
              || report.version !== rollout.version
              || health.outcome !== "Converged"
              || !(Date.parse(health.recordedAt) >= Date.parse(rollout.startedAt))
            ) {
              return yield* new MalformedEnrollmentRequestError({
                message: "Healthy report requires fresh target-version Convergence",
              });
            }
            const revisionId = Schema.decodeUnknownOption(ProfileRevisionId)(health.revision);
            if (revisionId._tag === "None") {
              return yield* new MalformedEnrollmentRequestError({
                message: "Healthy report references an invalid revision",
              });
            }
            const known = yield* repository.findRevision(revisionId.value).pipe(
              Effect.mapError((cause) =>
                new EnrollmentConfigurationError({ operation: "fleet update", message: cause.message })
              ),
            );
            if (known === undefined) {
              return yield* new MalformedEnrollmentRequestError({
                message: "Healthy report references an unknown revision",
              });
            }
          }
          const followers = rollout.followers.map((entry) =>
            entry.id === follower.id
              ? {
                ...entry,
                status: report.status,
                version: report.version,
                detail: report.detail,
                health: report.health,
              }
              : entry
          );
          const allHealthy = followers.every((entry) => entry.status === "healthy");
          const status = rollout.status !== "running"
            ? rollout.status
            : report.status === "failed"
              ? "halted"
              : allHealthy
                ? "complete"
                : "running";
          yield* write(path, { ...rollout, status, followers });
        })
      );
    }),
  };
}
