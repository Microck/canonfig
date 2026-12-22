import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  ActionId,
  CertificateFingerprint,
  BlobId,
  CredentialReference,
  ContentDigest,
  ProfileId,
  ResourceId,
  RunId,
  type FollowerId,
  ProfileRevisionId,
} from "../src/domain/brand.ts";
import {
  FollowerIdentity,
  SourceIdentity,
  type FollowerIdentity as FollowerIdentityType,
} from "../src/domain/identity.ts";
import {
  ProfileRevisionSchema,
  type ProfileRevision,
} from "../src/domain/profile.ts";
import {
  SynchronizationPlanSchema,
  SynchronizationOutcomeSchema,
  type SynchronizationOutcome,
  type SynchronizationPlan,
} from "../src/domain/synchronization.ts";
import {
  EarlierStateFormatError,
  EnrollmentStateConflictError,
  MachineRoleConflictError,
  RevisionImmutableError,
} from "../src/state/state-repository.errors.ts";
import { stateRepositoryLayer } from "../src/state/state-repository.layer.ts";
import { sha256BytesHex } from "../src/profile/profile-codec.ts";
import { StateRepository } from "../src/state/state-repository.service.ts";
import { runtimeStateLayer } from "../src/runtime/state-layer.ts";
import { StateInitializationError } from "../src/runtime/state-initialization.errors.ts";
import {
  defaultScheduledInvocation,
  FollowerSynchronizationConfiguration,
} from "../src/synchronization/follower-sync-config.ts";
import { describeUnattendedRuns } from "../src/runtime/readiness.ts";

const temporaryDirectories: Array<string> = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const databasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "canonfig-state-"));
  temporaryDirectories.push(directory);
  return join(directory, "state.sqlite");
};

const runWithRepository = <A, E>(
  path: string,
  effect: Effect.Effect<A, E, StateRepository>,
): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(stateRepositoryLayer(path))));

const decode = Schema.decodeUnknownSync;
const digestA = decode(ContentDigest)("a".repeat(64));
const digestB = decode(ContentDigest)("b".repeat(64));
const digestC = decode(ContentDigest)("c".repeat(64));
const asRunId = decode(RunId);
const asActionId = decode(ActionId);
const asResourceId = decode(ResourceId);

const follower = (id = "follower-1"): FollowerIdentityType =>
  decode(FollowerIdentity)({
    id,
    name: `Follower ${id}`,
    groups: ["base"],
    revoked: false,
    credentialReference: "secure-store://canonfig/follower",
    enrolledAt: "2026-08-15T12:00:00Z",
  });

const revision = (
  id = "revision-1",
  sequence = 1,
  canonicalBytes = '{"profile":"one"}',
): ProfileRevision =>
  decode(ProfileRevisionSchema)({
    id,
    profileId: "profile-1",
    sequence,
    canonicalBytes,
    digest: digestA,
    signature: "ed25519:test-signature",
    publishedAt: "2026-08-15T12:00:01Z",
    resources: [],
    groups: [{ name: "base" }],
  });

const plan = (
  followerId = "follower-1",
  revisionId = "revision-1",
  actionIds: ReadonlyArray<string> = ["action-1", "action-2"],
): SynchronizationPlan =>
  decode(SynchronizationPlanSchema)({
    follower: followerId,
    revision: revisionId,
    encoded: `plan:${followerId}:${revisionId}`,
    actions: actionIds.map((id) => ({
      id,
      resource: `resource-${id}`,
      kind: "verify-only",
      detail: { kind: "verify-only", method: "digest" },
      before: [],
    })),
  });

const seed = (
  followerId = "follower-1",
  revisionId = "revision-1",
  sequence = 1,
) =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    yield* repository.registerFollower({ follower: follower(followerId) });
    yield* repository.publishRevision({
      revision: revision(revisionId, sequence),
    });
  });


const followerConfigurationFixture = (path: string) => decode(FollowerSynchronizationConfiguration)({
  schemaVersion: 1, lifecycle: { _tag: "Active" },
  follower: follower(), profile: "profile-1",
  source: { endpoint: "https://127.0.0.1:17342", tlsFingerprint: "tls-source", signingFingerprint: "source" },
  credentialReference: follower().credentialReference,
  cacheDirectory: join(dirname(path), "cache"), stateLocation: path,
  agentPolicy: "deterministic-only", scheduledInvocation: defaultScheduledInvocation,
  updatedAt: "2026-08-15T12:00:00Z",
});

describe("StateRepository SQLite adapter", () => {
  it("runs idempotent migrations and persists identities as references", async () => {
    const path = databasePath();
    const program = Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveSourceIdentity(decode(SourceIdentity)({
        keyId: "source-signing-key",
        publicKeyFingerprint: "sha256:source",
      }));
      yield* repository.registerFollower({ follower: follower() });
      return yield* repository.loadState(follower().id);
    });

    const first = await runWithRepository(path, program);
    const second = await runWithRepository(path, program);

    expect(first.sourceIdentity?.keyId).toBe("source-signing-key");
    expect(second.follower.credentialReference).toBe(
      "secure-store://canonfig/follower",
    );

    const database = new DatabaseSync(path, { readOnly: true });
    const columns = database.prepare("PRAGMA table_info(followers)").all()
      .map((row) => String(row.name));
    database.close();
    expect(columns).toContain("credential_reference");
    expect(columns.some((name) => name.includes("value") || name.includes("secret")))
      .toBe(false);
  });

  it("atomically persists typed follower synchronization configuration without secrets", async () => {
    const path = databasePath();
    const sourceIdentity = decode(SourceIdentity)({
      keyId: "ed25519:source-fingerprint",
      publicKeyFingerprint: "source-fingerprint",
    });
    const credentialReference = decode(CredentialReference)(
      "secure-store://canonfig/follower",
    );
    const configuredFollower = {
      ...follower(),
      credentialReference,
    };
    await runWithRepository(path, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveFollowerSynchronizationConfiguration({
        sourceIdentity,
        configuration: {
          schemaVersion: 1,
          lifecycle: { _tag: "Active" },
          follower: configuredFollower,
          profile: decode(ProfileId)("profile-1"),
          source: {
            endpoint: "https://127.0.0.1:17342",
            tlsFingerprint: "tls-fingerprint",
            signingFingerprint: sourceIdentity.publicKeyFingerprint,
          },
          credentialReference,
          cacheDirectory: join(dirname(path), "cache"),
          stateLocation: path,
          agentPolicy: "deterministic-only",
          scheduledInvocation: defaultScheduledInvocation,
          updatedAt: "2026-08-15T12:00:00Z",
        },
      });
    }));

    const stored = await runWithRepository(
      path,
      Effect.flatMap(StateRepository, (repository) =>
        repository.getFollowerSynchronizationConfiguration()
      ),
    );
    expect(stored).toMatchObject({
      follower: { id: configuredFollower.id },
      profile: "profile-1",
      credentialReference,
      agentPolicy: "deterministic-only",
      scheduledInvocation: { mode: "apply", noInput: true },
    });

    const database = new DatabaseSync(path, { readOnly: true });
    const row = decode(Schema.Struct({
      configuration_json: Schema.String,
    }))(database.prepare(`
      SELECT configuration_json FROM follower_sync_configuration
    `).get());
    database.close();
    expect(row.configuration_json).toContain(credentialReference);
    expect(row.configuration_json).not.toContain("credentialValue");
    expect(row.configuration_json).not.toContain("secret");
  });

  it("saves one role record at a time and refuses the other inside its write transaction", async () => {
    const followedSource = decode(SourceIdentity)({ keyId: "ed25519:followed", publicKeyFingerprint: "followed" });
    const credentialReference = decode(CredentialReference)("secure-store://canonfig/follower");
    const followerConfiguration = (path: string) => ({
      sourceIdentity: followedSource,
      configuration: {
        schemaVersion: 1 as const,
        follower: { ...follower(), credentialReference },
        profile: decode(ProfileId)("profile-1"),
        source: { endpoint: "https://127.0.0.1:17342", tlsFingerprint: "tls-followed", signingFingerprint: "followed" },
        credentialReference,
        cacheDirectory: join(dirname(path), "cache"),
        stateLocation: path,
        agentPolicy: "deterministic-only" as const,
        lifecycle: { _tag: "Finalizing" as const },
        scheduledInvocation: defaultScheduledInvocation,
        updatedAt: "2026-08-15T12:00:00Z",
      },
    });
    const ownSource = decode(Schema.Struct({
      identity: SourceIdentity,
      signingKeyReference: CredentialReference,
      tlsKeyReference: CredentialReference,
      tlsCertificateReference: CredentialReference,
      tlsFingerprint: CertificateFingerprint,
      credentialNamespace: Schema.NonEmptyString,
    }))({
      identity: { keyId: "ed25519:own", publicKeyFingerprint: "own" },
      signingKeyReference: "secure-store://canonfig/signing",
      tlsKeyReference: "secure-store://canonfig/tls-key",
      tlsCertificateReference: "secure-store://canonfig/tls-certificate",
      tlsFingerprint: "tls-own",
      credentialNamespace: "a".repeat(32),
    });
    const rows = (path: string) => {
      const database = new DatabaseSync(path, { readOnly: true });
      try {
        const count = (table: string) => Number(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count);
        return {
          source: count("enrollment_source"),
          follower: count("follower_sync_configuration"),
          followers: count("followers"),
          signingKey: database.prepare("SELECT public_key_fingerprint AS key FROM source_identity").get()?.key,
        };
      } finally {
        database.close();
      }
    };

    // A pending enrollment already makes the machine a Follower.
    const enrolling = databasePath();
    const refusedSource = await runWithRepository(enrolling, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveFollowerSynchronizationConfiguration(followerConfiguration(enrolling));
      return yield* Effect.flip(repository.saveEnrollmentSource(ownSource));
    }));
    expect(refusedSource).toBeInstanceOf(MachineRoleConflictError);
    expect(refusedSource.message).toContain("is enrolling with the Source at https://127.0.0.1:17342");
    expect(refusedSource.message).toContain("so it cannot be a Source");
    expect(rows(enrolling)).toEqual({ source: 0, follower: 1, followers: 1, signingKey: "followed" });

    const sourcePath = databasePath();
    const refusedFollower = await runWithRepository(sourcePath, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveEnrollmentSource(ownSource);
      return yield* Effect.flip(repository.saveFollowerSynchronizationConfiguration(followerConfiguration(sourcePath)));
    }));
    expect(refusedFollower).toBeInstanceOf(MachineRoleConflictError);
    expect(refusedFollower.message).toContain("this machine is a Source (signing key own), so it cannot be a Follower");
    expect(refusedFollower.message).toContain(`move ${dirname(sourcePath)} aside`);
    expect(rows(sourcePath)).toEqual({ source: 1, follower: 0, followers: 0, signingKey: "own" });
  });

  it("refuses replacing an initialized Source identity", async () => {
    const path = databasePath();
    const first = {
      identity: decode(SourceIdentity)({ keyId: "first", publicKeyFingerprint: "first" }),
      signingKeyReference: decode(CredentialReference)("secure-store://first/signing"),
      tlsKeyReference: decode(CredentialReference)("secure-store://first/tls"),
      tlsCertificateReference: decode(CredentialReference)("secure-store://first/cert"),
      tlsFingerprint: decode(CertificateFingerprint)("first-tls"),
      credentialNamespace: "a".repeat(32),
    };
    const second = { ...first, identity: decode(SourceIdentity)({ keyId: "second", publicKeyFingerprint: "second" }) };
    const result = await runWithRepository(path, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveEnrollmentSource(first);
      const refused = yield* Effect.result(repository.saveEnrollmentSource(second));
      return { refused, stored: yield* repository.getEnrollmentSource() };
    }));
    expect(result.refused._tag).toBe("Failure");
    expect(result.stored).toEqual(first);
  });
  it("refuses a stale settings write after unenrollment instead of recreating the enrollment", async () => {
    const path = databasePath();
    const sourceIdentity = decode(SourceIdentity)({ keyId: "source", publicKeyFingerprint: "source" });
    const stale = followerConfigurationFixture(path);
    const result = await runWithRepository(path, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveFollowerSynchronizationConfiguration({ sourceIdentity, configuration: stale });
      const retiring = { ...stale, lifecycle: { _tag: "Unenrolling" as const } };
      yield* repository.saveFollowerSynchronizationConfiguration({
        sourceIdentity, configuration: retiring, expectedConfiguration: stale,
      });
      yield* repository.removeFollowerSynchronizationConfiguration(retiring);
      const refused = yield* Effect.result(repository.saveFollowerSynchronizationConfiguration({
        sourceIdentity, configuration: { ...stale, agentPolicy: "agent-apply" }, expectedConfiguration: stale,
      }));
      return { refused, configuration: yield* repository.getFollowerSynchronizationConfiguration() };
    }));
    expect(result.refused._tag).toBe("Failure");
    expect(result.configuration).toBeUndefined();
  });

  it("updates schedule settings without changing a pending enrollment lifecycle", async () => {
    const path = databasePath();
    const sourceIdentity = decode(SourceIdentity)({ keyId: "source", publicKeyFingerprint: "source" });
    const pending = { ...followerConfigurationFixture(path), lifecycle: { _tag: "Finalizing" as const } };
    const stored = await runWithRepository(path, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveFollowerSynchronizationConfiguration({ sourceIdentity, configuration: pending });
      yield* repository.saveFollowerSynchronizationConfiguration({
        sourceIdentity, expectedConfiguration: pending,
        configuration: { ...pending, scheduleOverride: { kind: "disabled" } },
      });
      return yield* repository.getFollowerSynchronizationConfiguration();
    }));
    expect(stored?.lifecycle).toEqual({ _tag: "Finalizing" });
    expect(stored?.scheduleOverride).toEqual({ kind: "disabled" });
  });

  it("refuses to drop previous credential ownership when unenrollment starts", async () => {
    const path = databasePath();
    const sourceIdentity = decode(SourceIdentity)({ keyId: "source", publicKeyFingerprint: "source" });
    const previous = followerConfigurationFixture(path);
    const candidateReference = decode(CredentialReference)("secure-store://candidate");
    await runWithRepository(path, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.saveFollowerSynchronizationConfiguration({
        sourceIdentity,
        configuration: {
          ...previous, credentialReference: candidateReference,
          follower: { ...previous.follower, credentialReference: candidateReference },
          lifecycle: { _tag: "Finalizing", previous: { ...previous, sourceIdentity } },
        },
      });
      const current = yield* repository.getFollowerSynchronizationConfiguration();
      if (current === undefined) throw new Error("the pending fixture was not stored");
      const refused = yield* Effect.result(repository.saveFollowerSynchronizationConfiguration({
        sourceIdentity, expectedConfiguration: current,
        configuration: { ...current, lifecycle: { _tag: "Unenrolling" } },
      }));
      expect(refused._tag).toBe("Failure");
      expect((yield* repository.getFollowerSynchronizationConfiguration())?.lifecycle).toEqual(current.lifecycle);
    }));
  });

  it("keeps concurrent invocations and reports the latest start, not the latest completion", async () => {
    const path = databasePath();
    const earlier = { id: "earlier", generation: "installed", startedAt: "2026-08-15T12:00:01Z" };
    const later = { id: "later", generation: "installed", startedAt: "2026-08-15T12:00:02Z" };
    await runWithRepository(path, Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* Effect.all([
        repository.transitionScheduledInvocation({ ...earlier, _tag: "Running" }),
        repository.transitionScheduledInvocation({ ...later, _tag: "Running" }),
      ], { concurrency: 2 });
      yield* repository.transitionScheduledInvocation({
        ...later, _tag: "Failed", at: "2026-08-15T12:00:03Z", reason: "run lock held",
      });
      yield* repository.transitionScheduledInvocation({ ...earlier, _tag: "Completed", at: "2026-08-15T12:00:04Z" });
      const duplicate = yield* Effect.result(repository.transitionScheduledInvocation({
        ...earlier, _tag: "Completed", at: "2026-08-15T12:00:05Z",
      }));
      expect(duplicate._tag).toBe("Failure");
    }));
    const invocations = await runWithRepository(path, Effect.flatMap(StateRepository, (repository) =>
      repository.listScheduledInvocations()));
    expect(invocations.map((invocation) => invocation.id)).toEqual(["earlier", "later"]);
    const summary = describeUnattendedRuns(invocations.map((invocation) => ({
      ...invocation, at: invocation._tag === "Running" ? invocation.startedAt : invocation.at,
      outcome: invocation._tag === "Completed" ? "completed" : invocation._tag === "Failed" ? "failed" : "started",
    })));
    expect(summary.completed).toBe(false);
    expect(summary.text).toContain("run lock held");
  });


  it("refuses 6.1 migration history without changing its state", async () => {
    const path = databasePath();
    const database = new DatabaseSync(path);
    database.exec(`
      CREATE TABLE effect_sql_migrations (
        migration_id integer PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      );
      INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (1, 'state_format_6'), (2, 'archive_events');
      CREATE TABLE retained_evidence (content TEXT NOT NULL);
      INSERT INTO retained_evidence VALUES ('preserve this state');
    `);
    const schema = database.prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
    const history = database.prepare("SELECT * FROM effect_sql_migrations ORDER BY migration_id").all();
    database.close();
    const refused = await Effect.runPromise(Effect.flip(
      Effect.flatMap(StateRepository, () => Effect.void).pipe(Effect.provide(stateRepositoryLayer(path))),
    ));
    expect(refused).toBeInstanceOf(EarlierStateFormatError);
    const runtime = await Effect.runPromise(Effect.flip(
      Effect.flatMap(StateRepository, () => Effect.void).pipe(Effect.provide(runtimeStateLayer(path))),
    ));
    expect(runtime).toBeInstanceOf(StateInitializationError);
    expect(runtime.message).toContain("created by an earlier Canonfig version");
    expect(runtime.message).toContain(`move ${path} aside`);
    const retained = new DatabaseSync(path, { readOnly: true });
    expect(retained.prepare("SELECT sql FROM sqlite_master ORDER BY name").all()).toEqual(schema);
    expect(retained.prepare("SELECT * FROM effect_sql_migrations ORDER BY migration_id").all()).toEqual(history);
    expect(retained.prepare("SELECT * FROM retained_evidence").all()).toEqual([{ content: "preserve this state" }]);
    retained.close();
  });

  it("refuses state an earlier release created and asks to reinitialize", async () => {
    // A different migration history is never applied to the current schema.
    const path = databasePath();
    const database = new DatabaseSync(path);
    database.exec(`
      CREATE TABLE effect_sql_migrations (
        migration_id integer PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      );
      INSERT INTO effect_sql_migrations (migration_id, name) VALUES (1, 'state_repository'), (22, 'local_projection');
    `);
    database.close();

    const refused = await Effect.runPromise(Effect.flip(
      Effect.flatMap(StateRepository, () => Effect.void).pipe(Effect.provide(stateRepositoryLayer(path))),
    ));
    expect(refused).toBeInstanceOf(EarlierStateFormatError);
    expect(refused).toMatchObject({ migrations: ["0001_state_repository", "0022_local_projection"] });

    const runtime = await Effect.runPromise(Effect.flip(
      Effect.flatMap(StateRepository, () => Effect.void).pipe(Effect.provide(runtimeStateLayer(path))),
    ));
    expect(runtime).toBeInstanceOf(StateInitializationError);
    expect(runtime.message).toContain("created by an earlier Canonfig version");
    expect(runtime.message).toContain(`move ${path} aside`);
  });

  it("journals exports and imports apart from runs, so the last sync stays the last sync", async () => {
    const path = databasePath();
    const latest = await runWithRepository(path, Effect.gen(function*() {
      yield* seed();
      const repository = yield* StateRepository;
      yield* repository.recordCompletedRun({
        id: asRunId("run-sync"),
        follower: follower().id,
        revision: revision().id,
        startedAt: "2026-08-15T12:01:00Z",
        completedAt: "2026-08-15T12:03:00Z",
        outcome: decode(SynchronizationOutcomeSchema)({ outcome: "Converged", run: "run-sync", verified: [] }),
        evidence: {
          run: asRunId("run-sync"),
          revision: revision().id,
          outcome: "Converged",
          completedAt: "2026-08-15T12:03:00Z",
          totalActions: 0,
          mutatingActions: 0,
          verifiedActions: 0,
          passedVerifications: 0,
          passedVerificationMethods: [],
        },
        appliedResources: [],
        recordDeploymentReceipt: true,
      });
      yield* repository.recordArchiveEvent({
        occurredAt: "2026-08-15T12:04:00Z",
        command: "export",
        outcome: "Exported",
        archive: "/home/user/setup.tar.gz",
        sha256: digestC,
        signer: "unsigned",
      });
      return yield* repository.latestDeploymentReceipt(follower().id);
    }));
    expect(latest).toMatchObject({ run: "run-sync", outcome: "Converged" });

    const database = new DatabaseSync(path);
    try {
      expect(database.prepare("SELECT occurred_at, command, outcome, archive, sha256, signer FROM archive_events").all().map((row) => ({ ...row }))).toEqual([{
        occurred_at: "2026-08-15T12:04:00Z",
        command: "export",
        outcome: "Exported",
        archive: "/home/user/setup.tar.gz",
        sha256: digestC,
        signer: "unsigned",
      }]);
      expect(database.prepare("SELECT COUNT(*) AS count FROM synchronization_runs").get()?.count).toBe(1);
      // The journal is append-only.
      expect(() => database.exec("UPDATE archive_events SET outcome = 'Error'")).toThrow("append-only");
      expect(() => database.exec("DELETE FROM archive_events")).toThrow("append-only");
    } finally {
      database.close();
    }
  });

  it("publishes immutable revisions idempotently and rejects changed content", async () => {
    const path = databasePath();
    const changed = revision("revision-1", 1, '{"profile":"changed"}');
    const error = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        yield* repository.publishRevision({ revision: revision() });
        yield* repository.publishRevision({ revision: revision() });
        return yield* Effect.flip(
          repository.publishRevision({ revision: changed }),
        );
      }),
    );
    expect(error).toBeInstanceOf(RevisionImmutableError);

    const database = new DatabaseSync(path);
    expect(() =>
      database.prepare(
        "UPDATE profile_revisions SET signature = 'changed' WHERE id = ?",
      ).run("revision-1")
    ).toThrow(/immutable/u);
    database.close();
  });

  it("stores revision blobs whole and reads them back by digest", async () => {
    const path = databasePath();
    const large = randomBytes(128 * 1024 + 17);
    const largePath = join(dirname(path), "large.bin");
    writeFileSync(largePath, large);
    const onDisk = randomBytes(4096 + 5);
    const filePath = join(dirname(path), "source.bin");
    writeFileSync(filePath, onDisk);
    const largeId = decode(BlobId)(sha256BytesHex(large));
    const fileId = decode(BlobId)(sha256BytesHex(onDisk));
    const stored = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        const blobs = [
          { id: largeId, bytes: large.byteLength, path: largePath },
          { id: fileId, bytes: onDisk.byteLength, path: filePath },
        ];
        yield* repository.publishRevision({ revision: revision(), blobs });
        yield* repository.publishRevision({ revision: revision(), blobs });
        return yield* repository.readRevisionBlobs([largeId, fileId]);
      }),
    );
    expect(Buffer.from(stored.get(largeId)!)).toEqual(large);
    expect(Buffer.from(stored.get(fileId)!)).toEqual(onDisk);

    const database = new DatabaseSync(path);
    try {
      expect(database.prepare(`
        SELECT blob_id, length(content) AS bytes FROM revision_blobs ORDER BY bytes
      `).all().map((row) => ({ ...row }))).toEqual([
        { blob_id: fileId, bytes: onDisk.byteLength },
        { blob_id: largeId, bytes: large.byteLength },
      ]);
    } finally {
      database.close();
    }
  });

  it("refuses a source file that changed after it was hashed and stores nothing", async () => {
    const path = databasePath();
    const filePath = join(dirname(path), "source.bin");
    const hashed = randomBytes(4096 + 3);
    const changed = Buffer.from(hashed);
    changed[10] = changed[10]! ^ 0xff;
    writeFileSync(filePath, changed);
    const error = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        return yield* Effect.flip(repository.publishRevision({
          revision: revision(),
          blobs: [{
            id: decode(BlobId)(sha256BytesHex(hashed)),
            bytes: hashed.byteLength,
            path: filePath,
          }],
        }));
      }),
    );
    expect(error).toBeInstanceOf(RevisionImmutableError);
    expect(error.message).toContain("changed while it was being published");
    const database = new DatabaseSync(path);
    try {
      expect(database.prepare(`
        SELECT
          (SELECT count(*) FROM revision_blobs) AS blobs,
          (SELECT count(*) FROM profile_revisions) AS revisions
      `).get()).toEqual({ blobs: 0, revisions: 0 });
    } finally {
      database.close();
    }
  });

  it("persists publication approval atomically with its exact revision", async () => {
    const path = databasePath();
    const approved = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        const published = revision();
        yield* repository.publishRevision({
          revision: published,
          approval: {
            proposalDigest: digestB,
            reviewer: "operator",
            reviewedAt: "2026-08-15T12:00:00Z",
            recordedAt: "2026-08-15T12:00:01Z",
          },
        });
        return yield* repository.loadRevisionApproval(published.id);
      }),
    );
    expect(approved).toEqual({
      revision: "revision-1",
      proposalDigest: digestB,
      revisionDigest: digestA,
      reviewer: "operator",
      reviewedAt: "2026-08-15T12:00:00Z",
      recordedAt: "2026-08-15T12:00:01Z",
    });

    const database = new DatabaseSync(path);
    database.exec(`
      CREATE TRIGGER reject_revision_approval
      BEFORE INSERT ON revision_approvals
      BEGIN
        SELECT RAISE(ABORT, 'reject approval fixture');
      END
    `);
    database.close();
    const rolledBack = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        const failed = yield* Effect.exit(repository.publishRevision({
          revision: revision("revision-2", 2),
          approval: {
            proposalDigest: digestC,
            reviewer: "operator",
            reviewedAt: "2026-08-15T12:01:00Z",
            recordedAt: "2026-08-15T12:01:01Z",
          },
        }));
        const stored = yield* repository.findRevision(
          decode(ProfileRevisionId)("revision-2"),
        );
        return { failed, stored };
      }),
    );
    expect(rolledBack.failed._tag).toBe("Failure");
    expect(rolledBack.stored).toBeUndefined();
  });

  it("completes runs transactionally and persists applied resources and evidence", async () => {
    const path = databasePath();
    const result = await runWithRepository(
      path,
      Effect.gen(function*() {
        yield* seed();
        const repository = yield* StateRepository;
        yield* repository.recordCompletedRun({
          id: asRunId("run-complete"),
          follower: follower().id,
          revision: revision().id,
          startedAt: "2026-08-15T12:01:00Z",
          completedAt: "2026-08-15T12:03:00Z",
          outcome: decode(SynchronizationOutcomeSchema)({
            outcome: "Converged",
            run: "run-complete",
            verified: ["resource-action-1"],
          }),
          evidence: {
            run: asRunId("run-complete"),
            revision: revision().id,
            outcome: "Converged",
            completedAt: "2026-08-15T12:03:00Z",
            totalActions: 2,
            mutatingActions: 1,
            verifiedActions: 2,
            passedVerifications: 2,
            passedVerificationMethods: ["client-load:codex", "sha256"],
          },
          appliedResources: [{
            resource: asResourceId("resource-action-1"),
            revision: revision().id,
            digest: digestA,
            appliedAt: "2026-08-15T12:03:00Z",
            ownership: "DirectoryEntries",
            kind: "directory",
            policy: "replace",
            target: "~/.canonfig/owned",
            mode: 0o644,
            ownedFiles: [{
              path: "nested/file",
              digest: digestB,
              executable: false,
              mode: 0o640,
              objectKind: "regular",
            }],
          }],
          recordDeploymentReceipt: true,
        });
        const firstReceipt = yield* repository.loadDeploymentReceipt(asRunId("run-complete"));
        const firstEvidence = yield* repository.loadRunEvidence(asRunId("run-complete"));
        const applied = yield* repository.loadAppliedResources(follower().id);

        yield* repository.recordCompletedRun({
          id: asRunId("run-noop"),
          follower: follower().id,
          revision: revision().id,
          startedAt: "2026-08-15T12:04:00Z",
          completedAt: "2026-08-15T12:05:00Z",
          outcome: decode(SynchronizationOutcomeSchema)({
            outcome: "Converged",
            run: "run-noop",
            verified: ["resource-action-1"],
          }),
          evidence: {
            run: asRunId("run-noop"),
            revision: revision().id,
            outcome: "Converged",
            completedAt: "2026-08-15T12:05:00Z",
            totalActions: 1,
            mutatingActions: 0,
            verifiedActions: 1,
            passedVerifications: 1,
            passedVerificationMethods: ["sha256"],
          },
          appliedResources: [],
          recordDeploymentReceipt: true,
        });
        const latestReceipt = yield* repository.latestDeploymentReceipt(follower().id);
        const secondEvidence = yield* repository.loadRunEvidence(asRunId("run-noop"));
        return { firstReceipt, firstEvidence, applied, latestReceipt, secondEvidence };
      }),
    );

    expect(result.applied).toEqual([{
      resource: "resource-action-1",
      revision: "revision-1",
      digest: digestA,
      appliedAt: "2026-08-15T12:03:00Z",
      ownership: "DirectoryEntries",
      kind: "directory",
      policy: "replace",
      target: "~/.canonfig/owned",
      mode: 0o644,
      ownedFiles: [{
        path: "nested/file",
        digest: digestB,
        executable: false,
        mode: 0o640,
        objectKind: "regular",
      }],
    }]);
    expect(result.firstReceipt).toMatchObject({
      run: "run-complete",
      follower: "follower-1",
      revision: "revision-1",
      outcome: "Converged",
    });
    expect(result.firstEvidence).toMatchObject({
      totalActions: 2,
      mutatingActions: 1,
      verifiedActions: 2,
      passedVerifications: 2,
      passedVerificationMethods: ["client-load:codex", "sha256"],
    });
    expect(result.latestReceipt?.run).toBe("run-noop");
    expect(result.secondEvidence).toMatchObject({
      totalActions: 1,
      mutatingActions: 0,
      verifiedActions: 1,
      passedVerifications: 1,
    });
  });

  it("breaks same-timestamp ties in latestDeploymentReceipt using rowid DESC like latestCompletedRun", async () => {
    const path = databasePath();
    const sameTimestamp = "2026-08-15T12:00:00.000Z";
    const result = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        yield* repository.registerFollower({ follower: follower() });
        const rev1 = revision("revision-1", 1);
        const rev2 = revision("revision-2", 2);
        yield* repository.publishRevision({ revision: rev1 });
        yield* repository.publishRevision({ revision: rev2 });
        yield* repository.recordCompletedRun({
          id: asRunId("run-z-first"),
          follower: follower().id,
          revision: rev1.id,
          startedAt: sameTimestamp,
          completedAt: sameTimestamp,
          outcome: decode(SynchronizationOutcomeSchema)({
            outcome: "Converged",
            run: "run-z-first",
            verified: [],
          }),
          evidence: {
            run: asRunId("run-z-first"),
            revision: rev1.id,
            outcome: "Converged",
            completedAt: sameTimestamp,
            totalActions: 0,
            mutatingActions: 0,
            verifiedActions: 0,
            passedVerifications: 0,
            passedVerificationMethods: [],
          },
          appliedResources: [],
          recordDeploymentReceipt: true,
        });
        yield* repository.recordCompletedRun({
          id: asRunId("run-a-second"),
          follower: follower().id,
          revision: rev2.id,
          startedAt: sameTimestamp,
          completedAt: sameTimestamp,
          outcome: decode(SynchronizationOutcomeSchema)({
            outcome: "Converged",
            run: "run-a-second",
            verified: [],
          }),
          evidence: {
            run: asRunId("run-a-second"),
            revision: rev2.id,
            outcome: "Converged",
            completedAt: sameTimestamp,
            totalActions: 0,
            mutatingActions: 0,
            verifiedActions: 0,
            passedVerifications: 0,
            passedVerificationMethods: [],
          },
          appliedResources: [],
          recordDeploymentReceipt: true,
        });
        return {
          latestRun: yield* repository.latestCompletedRun(follower().id),
          latestReceipt: yield* repository.latestDeploymentReceipt(follower().id),
        };
      }),
    );
    expect(result.latestRun?.run).toBe("run-a-second");
    expect(result.latestReceipt?.run).toBe("run-a-second");
    expect(result.latestReceipt?.revision).toBe("revision-2");
  });

  it("cleans up pending enrollments when an invitation is removed or expires without locking out the follower identity", async () => {
    const path = databasePath();
    const fingerprint = decode(CertificateFingerprint)("a".repeat(64));
    const alice = follower("follower-alice");
    const credRef1 = decode(CredentialReference)("local-file:/tmp/cred-1");
    const credRef2 = decode(CredentialReference)("local-file:/tmp/cred-2");
    const credRef3 = decode(CredentialReference)("local-file:/tmp/cred-3");
    const code1 = decode(ContentDigest)("1".repeat(64));
    const nonce1 = decode(ContentDigest)("2".repeat(64));
    const credDigest1 = decode(ContentDigest)("3".repeat(64));
    const code2 = decode(ContentDigest)("4".repeat(64));
    const nonce2 = decode(ContentDigest)("5".repeat(64));
    const credDigest2 = decode(ContentDigest)("6".repeat(64));
    const code3 = decode(ContentDigest)("7".repeat(64));
    const nonce3 = decode(ContentDigest)("8".repeat(64));
    const credDigest3 = decode(ContentDigest)("9".repeat(64));

    const result = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        yield* repository.createEnrollmentInvitation({
          codeDigest: code1,
          nonceDigest: nonce1,
          intendedSourceFingerprint: fingerprint,
          tlsFingerprint: fingerprint,
          endpoint: "https://source.test:4443",
          groups: alice.groups,
          expiresAt: "2026-08-15T13:00:00Z",
        });
        yield* repository.consumeEnrollmentInvitation({
          codeDigest: code1,
          nonceDigest: nonce1,
          intendedSourceFingerprint: fingerprint,
          tlsFingerprint: fingerprint,
          follower: alice,
          credentialDigest: credDigest1,
          credentialReference: credRef1,
          consumedAt: "2026-08-15T12:00:00Z",
        });
        yield* repository.removeEnrollmentInvitation(code1);
        const pendingAfterRemove = yield* repository.listPendingEnrollments();
        const retiringAfterRemove = yield* repository.listEnrollmentCredentialRetirements();
        const finalizeAfterRemove = yield* Effect.flip(repository.finalizeEnrollment({
          follower: alice.id,
          credentialDigest: credDigest1,
          credentialReference: credRef1,
        }));

        yield* repository.createEnrollmentInvitation({
          codeDigest: code2,
          nonceDigest: nonce2,
          intendedSourceFingerprint: fingerprint,
          tlsFingerprint: fingerprint,
          endpoint: "https://source.test:4443",
          groups: alice.groups,
          expiresAt: "2026-08-15T13:00:00Z",
        });
        yield* repository.consumeEnrollmentInvitation({
          codeDigest: code2,
          nonceDigest: nonce2,
          intendedSourceFingerprint: fingerprint,
          tlsFingerprint: fingerprint,
          follower: alice,
          credentialDigest: credDigest2,
          credentialReference: credRef2,
          consumedAt: "2026-08-15T12:30:00Z",
        });

        yield* repository.createEnrollmentInvitation({
          codeDigest: code3,
          nonceDigest: nonce3,
          intendedSourceFingerprint: fingerprint,
          tlsFingerprint: fingerprint,
          endpoint: "https://source.test:4443",
          groups: alice.groups,
          expiresAt: "2026-08-15T15:00:00Z",
        });
        yield* repository.consumeEnrollmentInvitation({
          codeDigest: code3,
          nonceDigest: nonce3,
          intendedSourceFingerprint: fingerprint,
          tlsFingerprint: fingerprint,
          follower: alice,
          credentialDigest: credDigest3,
          credentialReference: credRef3,
          consumedAt: "2026-08-15T14:00:00Z",
        });
        const pendingAfterReenroll = yield* repository.listPendingEnrollments();
        const retiringAfterExpiry = yield* repository.listEnrollmentCredentialRetirements();
        return {
          pendingAfterRemove,
          retiringAfterRemove,
          finalizeAfterRemove,
          pendingAfterReenroll,
          retiringAfterExpiry,
        };
      }),
    );

    expect(result.pendingAfterRemove).toEqual([]);
    expect(result.retiringAfterRemove).toEqual([{ _tag: "Retiring", credentialReference: credRef1 }]);
    expect(result.finalizeAfterRemove).toBeInstanceOf(EnrollmentStateConflictError);
    expect(result.pendingAfterReenroll).toEqual([{
      follower: alice.id,
      codeDigest: code3,
      credentialDigest: credDigest3,
      credentialReference: credRef3,
    }]);
    expect(result.retiringAfterExpiry).toEqual([
      { _tag: "Retiring", credentialReference: credRef1 },
      { _tag: "Retiring", credentialReference: credRef2 },
    ]);
  });

  it("keeps Pending takeovers Reserved during resource and run promotion and never downgrades Owned takeovers to Reserved", async () => {
    const path = databasePath();
    const surfaceResource = asResourceId("harness:claude:skills");
    const run = asRunId("run-takeover-lifecycle");
    const appliedRecord = {
      resource: surfaceResource,
      revision: revision().id,
      digest: digestA,
      appliedAt: "2026-08-15T12:00:00Z",
      ownership: "WholeFile" as const,
      kind: "file" as const,
      policy: "replace" as const,
      target: "~/.claude/skills/guide.md",
      executable: false,
      mode: 0o600,
    };

    const result = await runWithRepository(
      path,
      Effect.gen(function*() {
        const repository = yield* StateRepository;
        yield* repository.registerFollower({ follower: follower() });
        yield* repository.publishRevision({ revision: revision() });

        yield* repository.recordHarnessTakeovers([{
          _tag: "Reserved",
          harness: "claude",
          surface: "skills",
          root: "/home/user/.claude/skills",
          run,
          takenOverAt: "2026-08-15T12:00:00Z",
          backup: { _tag: "Pending" },
        }]);

        yield* repository.recordAppliedResourceChange(follower().id, run, {
          kind: "applied",
          record: appliedRecord,
        });
        const afterIncremental = yield* repository.loadHarnessTakeovers();

        yield* repository.recordCompletedRun({
          id: run,
          follower: follower().id,
          revision: revision().id,
          startedAt: "2026-08-15T12:00:00Z",
          completedAt: "2026-08-15T12:01:00Z",
          outcome: decode(SynchronizationOutcomeSchema)({
            outcome: "Converged",
            run: "run-takeover-lifecycle",
            verified: [surfaceResource],
          }),
          evidence: {
            run,
            revision: revision().id,
            outcome: "Converged",
            completedAt: "2026-08-15T12:01:00Z",
            totalActions: 1,
            mutatingActions: 1,
            verifiedActions: 1,
            passedVerifications: 1,
            passedVerificationMethods: ["sha256"],
          },
          appliedResources: [appliedRecord],
        });
        const afterPendingRun = yield* repository.loadHarnessTakeovers();

        yield* repository.recordHarnessTakeovers([{
          _tag: "Reserved",
          harness: "claude",
          surface: "skills",
          root: "/home/user/.claude/skills",
          run,
          takenOverAt: "2026-08-15T12:00:00Z",
          backup: { _tag: "Snapshot", id: "snap-1" },
        }]);
        yield* repository.recordAppliedResourceChange(follower().id, run, {
          kind: "applied",
          record: appliedRecord,
        });
        const afterPromotion = yield* repository.loadHarnessTakeovers();

        yield* repository.recordHarnessTakeovers([{
          _tag: "Reserved",
          harness: "claude",
          surface: "skills",
          root: "/home/user/.claude/skills",
          run,
          takenOverAt: "2026-08-15T12:00:00Z",
          backup: { _tag: "Snapshot", id: "snap-1" },
        }]);
        const afterReReserve = yield* repository.loadHarnessTakeovers();
        return { afterIncremental, afterPendingRun, afterPromotion, afterReReserve };
      }),
    );

    expect(result.afterIncremental).toMatchObject([{ _tag: "Reserved", backup: { _tag: "Pending" } }]);
    expect(result.afterPendingRun).toMatchObject([{ _tag: "Reserved", backup: { _tag: "Pending" } }]);
    expect(result.afterPromotion).toMatchObject([{ _tag: "Owned", backup: { _tag: "Snapshot", id: "snap-1" } }]);
    expect(result.afterReReserve).toMatchObject([{ _tag: "Owned", backup: { _tag: "Snapshot", id: "snap-1" } }]);
  });
});
