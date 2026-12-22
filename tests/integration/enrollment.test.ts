import { connect as tcpConnect } from "node:net";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connect as tlsConnect } from "node:tls";

import { Effect, Layer, ManagedRuntime, Redacted, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  CertificateFingerprint,
  FollowerId,
  GroupName,
} from "../../src/domain/brand.ts";
import { SourceCredentialMismatchError } from "../../src/domain/identity.ts";
import {
  DuplicateFollowerIdentityError,
  EnrollmentConfigurationError,
  EnrollmentFingerprintMismatchError,
  EnrollmentSourceMismatchError,
  InvitationExpiredError,
  InvitationReplayError,
  InvalidFollowerCredentialError,
  RevokedFollowerCredentialError,
  type EnrollmentError,
} from "../../src/enrollment/enrollment.errors.ts";
import { CredentialStorageError } from "../../src/machine/machine-state.errors.ts";
import { makeEnrollment } from "../../src/enrollment/enrollment.ts";
import {
  authenticateFollower,
  cancelFollowerEnrollment,
  finalizeFollowerEnrollment,
  enrollFollower,
  fetchSourceLook,
  reconstructEnrollmentWireError,
} from "../../src/enrollment/follower-client.ts";
import { writeSourceLook } from "../../src/enrollment/source-look.ts";
import {
  asEnrollmentError,
  startSourceServer,
} from "../../src/enrollment/source-server.ts";
import type {
  EnrollmentInvitationGrant,
  FollowerEnrollment,
  SourceCredentials,
  SourceServerHandle,
} from "../../src/enrollment/enrollment.types.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import { exitCodeForFailure } from "../../src/cli/exit-codes.ts";
import { describeRuntimeError } from "../../src/cli/failure-taxonomy.ts";
import { canonfigVersionHeader } from "../../src/enrollment/version-handshake.ts";
import { buildIdentity } from "../../src/runtime/build-identity.ts";

const decode = Schema.decodeUnknownSync;
const temporaryDirectories: Array<string> = [];
const openServers: Array<SourceServerHandle> = [];
const sourceRuntimes: Array<SourceRuntime> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
  await Promise.all(sourceRuntimes.splice(0).map((runtime) => runtime.dispose()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly root: string;
  readonly sourceDatabase: string;
  readonly sourceMachine: ReturnType<typeof linuxMachineStateLayer>;
  readonly followerMachine: ReturnType<typeof linuxMachineStateLayer>;
  readonly sourceRuntime: SourceRuntime;
}

interface SourceRuntime {
  readonly runPromise: <Value, Failure>(
    effect: Effect.Effect<Value, Failure, MachineState | StateRepository>,
  ) => Promise<Value>;
  readonly dispose: () => Promise<void>;
}

const machineLayer = (root: string) =>
  linuxMachineStateLayer({
    environment: [
      { name: "HOME", value: join(root, "home") },
      { name: "PATH", value: join(root, "bin") },
    ],
    credentialDirectory: join(root, "credentials"),
  });

const sourceApplicationLayer = (
  database: string,
  machine: ReturnType<typeof linuxMachineStateLayer>,
) =>
  Layer.merge(stateRepositoryLayer(database), machine);

const fixture = (): Fixture => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-enrollment-"));
  temporaryDirectories.push(root);
  const sourceDatabase = join(root, "source.sqlite");
  const sourceMachine = machineLayer(join(root, "source"));
  const followerMachine = machineLayer(join(root, "follower"));
  const sourceRuntime = ManagedRuntime.make(
    sourceApplicationLayer(sourceDatabase, sourceMachine),
  );
  sourceRuntimes.push(sourceRuntime);
  return {
    root,
    sourceDatabase,
    sourceMachine,
    followerMachine,
    sourceRuntime,
  };
};

const runSource = <Value, Failure>(
  setup: Fixture,
  effect: Effect.Effect<Value, Failure, MachineState | StateRepository>,
): Promise<Value> => setup.sourceRuntime.runPromise(effect);

const runFollower = <Value, Failure>(
  setup: Fixture,
  effect: Effect.Effect<Value, Failure, MachineState>,
): Promise<Value> => Effect.runPromise(effect.pipe(Effect.provide(setup.followerMachine)));

const start = async (
  setup: Fixture,
  hostname = "127.0.0.1",
  hold?: () => () => void,
): Promise<SourceServerHandle> => {
  const server = await runSource(
    setup,
    Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.initializeSource();
      return yield* startSourceServer({ hostname, hold });
    }),
  );
  openServers.push(server);
  return server;
};

const invitation = (
  setup: Fixture,
  server: SourceServerHandle,
  expiresInMilliseconds = 60_000,
  groups: ReadonlyArray<typeof GroupName.Type> = [],
): Promise<EnrollmentInvitationGrant> =>
  runSource(
    setup,
    Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      return yield* enrollment.createInvitation({
        endpoint: server.endpoint,
        expiresInMilliseconds,
        groups,
      });
    }),
  );

const failure = <Value>(
  effect: Effect.Effect<Value, EnrollmentError>,
): Promise<EnrollmentError> => Effect.runPromise(Effect.flip(effect));

const malformedRequest = (
  server: SourceServerHandle,
): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolveRequest, rejectRequest) => {
    const endpoint = new URL(server.endpoint);
    const request = httpsRequest({
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: "/v1/enrollment",
      method: "POST",
      rejectUnauthorized: false,
      headers: {
        "content-type": "application/json",
        "content-length": 1,
        [canonfigVersionHeader]: buildIdentity.packageVersion,
      },
    }, (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolveRequest({
          status: response.statusCode ?? 500,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    request.once("error", rejectRequest);
    request.end("{");
  });

describe("loopback HTTPS enrollment", () => {
  it("serves the Source's saved card look only to an enrolled Follower", async () => {
    const setup = fixture();
    const server = await start(setup);
    const enrolled = await runFollower(setup, enrollFollower({
      invitation: await invitation(setup, server), followerName: "Look Host",
    }));
    const input = { endpoint: server.endpoint, tlsFingerprint: enrolled.tlsFingerprint, credentialReference: enrolled.credentialReference };
    expect(await runFollower(setup, fetchSourceLook(input))).toBeUndefined();

    const look = { name: "ashburnVPS", icon: "server", accent: "custom", customAccent: "#ff6300" };
    await runSource(setup, writeSourceLook(look));
    expect(await runFollower(setup, fetchSourceLook(input))).toEqual(look);

    // Without a Follower credential the Source answers nothing about its card.
    const { promise: anonymous, resolve: resolveStatus, reject: rejectStatus } = Promise.withResolvers<number>();
    const endpoint = new URL(server.endpoint);
    const request = httpsRequest({
      hostname: endpoint.hostname, port: endpoint.port, path: "/v1/source/look", method: "GET", rejectUnauthorized: false,
      headers: { [canonfigVersionHeader]: buildIdentity.packageVersion },
    }, (response) => { response.resume(); resolveStatus(response.statusCode ?? 0); });
    request.once("error", rejectStatus);
    request.end();
    expect(await anonymous).toBeGreaterThanOrEqual(400);

    // A reset removes the saved look, so Followers fall back to their defaults.
    await runSource(setup, writeSourceLook(undefined));
    expect(await runFollower(setup, fetchSourceLook(input))).toBeUndefined();
  });

  it("allows concurrent Source initialization to publish only one immutable identity", async () => {
    const setup = fixture();
    const attempts = await runSource(setup, Effect.flatMap(makeEnrollment(), (enrollment) =>
      Effect.all([
        Effect.result(enrollment.initializeSource()),
        Effect.result(enrollment.initializeSource()),
      ], { concurrency: 2 })));
    const winners = attempts.flatMap((attempt) => attempt._tag === "Success" ? [attempt.success] : []);
    expect(winners.length).toBeGreaterThanOrEqual(1);
    const stored = await runSource(setup, Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.source()));
    expect(winners.every((winner) => winner.source.publicKeyFingerprint === stored.source.publicKeyFingerprint)).toBe(true);
    expect(readdirSync(join(setup.root, "source", "credentials"))).toHaveLength(3);
  });

  it("validates runtime server hosts independently of typed callers", async () => {
    const setup = fixture();
    const valid = await runSource(
      setup,
      Effect.gen(function*() {
        const enrollment = yield* makeEnrollment();
        yield* enrollment.initializeSource();
        return yield* startSourceServer({ hostname: "LOCALHOST" });
      }),
    );
    openServers.push(valid);
    expect(valid.endpoint).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/u);

    for (const hostname of [
      "0.0.0.0",
      "::",
      "example.com",
      "127.0.0.1 ",
      "::1%lo0",
      "127.0.0.1%2e",
    ]) {
      const invalid = await runSource(
        setup,
        Effect.gen(function*() {
          const enrollment = yield* makeEnrollment();
          yield* enrollment.initializeSource();
          return yield* startSourceServer({ hostname }).pipe(Effect.flip);
        }),
      );
      expect(invalid).toBeInstanceOf(EnrollmentConfigurationError);
    }
  });

  it.each(["127.0.0.1", "::1"])("enrolls and authenticates a pinned follower over %s with initial groups", async (hostname) => {
    const setup = fixture();
    const server = await start(setup, hostname);
    const groups = [
      decode(GroupName)("base"),
      decode(GroupName)("operators"),
    ];
    const grant = await invitation(setup, server, 60_000, groups);

    const enrolled = await runFollower(
      setup,
      enrollFollower({ invitation: grant, followerName: "Build Host" }),
    );
    const authenticated = await runFollower(
      setup,
      authenticateFollower({
        endpoint: server.endpoint,
        tlsFingerprint: grant.tlsFingerprint,
        credentialReference: enrolled.credentialReference,
      }),
    );

    expect(new URL(server.endpoint).hostname).toBe(hostname === "::1" ? "[::1]" : hostname);
    expect(server.fingerprint).toBe(grant.tlsFingerprint);
    expect(enrolled.follower.id).toMatch(/^follower-[a-f0-9]{32}$/u);
    expect(enrolled.follower.groups).toEqual(groups);
    expect(enrolled.source.publicKeyFingerprint).toBe(grant.sourceFingerprint);
    expect(authenticated.follower).toEqual(enrolled.follower);
  });

  it.each(["inspect", "separate process", "second server"])("preserves pending enrollment during a concurrent Source %s", async (operation) => {
    const setup = fixture();
    const server = await start(setup);
    const prepared = await runFollower(setup, enrollFollower({
      invitation: await invitation(setup, server), followerName: "Live Pending Host", finalize: false,
    }));
    const otherRuntime = ManagedRuntime.make(sourceApplicationLayer(setup.sourceDatabase, setup.sourceMachine));
    sourceRuntimes.push(otherRuntime);
    if (operation === "inspect") {
      await otherRuntime.runPromise(Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.source()));
    } else if (operation === "separate process") {
      const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../../src", file)).href);
      const code = `import { Effect, Layer, ManagedRuntime } from "effect";
        import { makeEnrollment } from ${moduleUrl("enrollment/enrollment.ts")};
        import { stateRepositoryLayer } from ${moduleUrl("state/state-repository.layer.ts")};
        import { linuxMachineStateLayer } from ${moduleUrl("machine/linux.layer.ts")};
        const machine = linuxMachineStateLayer({ environment: [
          {name:"HOME",value:${JSON.stringify(join(setup.root, "source", "home"))}},
          {name:"PATH",value:${JSON.stringify(join(setup.root, "source", "bin"))}}
        ], credentialDirectory:${JSON.stringify(join(setup.root, "source", "credentials"))} });
        const runtime = ManagedRuntime.make(Layer.merge(
          stateRepositoryLayer(${JSON.stringify(setup.sourceDatabase)}), machine));
        try { await runtime.runPromise(Effect.flatMap(makeEnrollment(), service => service.source())); }
        finally { await runtime.dispose(); }`;
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", code], {
        cwd: resolve(import.meta.dirname, "../.."), encoding: "utf8", timeout: 30000,
      });
      expect(child.status, child.stderr).toBe(0);
    } else {
      const result = await otherRuntime.runPromise(Effect.result(startSourceServer()));
      if (result._tag === "Success") openServers.push(result.success);
      expect(result._tag).toBe("Failure");
    }
    await runFollower(setup, finalizeFollowerEnrollment({
      endpoint: server.endpoint, tlsFingerprint: prepared.tlsFingerprint,
      credentialReference: prepared.credentialReference,
    }));
    const authenticated = await runFollower(setup, authenticateFollower({
      endpoint: server.endpoint, tlsFingerprint: prepared.tlsFingerprint,
      credentialReference: prepared.credentialReference,
    }));
    expect(authenticated.follower.id).toBe(prepared.follower.id);
  });

  it.each(["partial request", "unfinished TLS"])("bounds shutdown and releases its lease with an open %s", async (kind) => {
    const setup = fixture();
    const server = await start(setup);
    const address = new URL(server.endpoint);
    const socket = kind === "unfinished TLS"
      ? tcpConnect({ host: address.hostname, port: Number(address.port) })
      : tlsConnect({ host: address.hostname, port: Number(address.port), rejectUnauthorized: false });
    socket.on("error", () => {});
    try {
      await new Promise<void>((ready, failed) => {
        socket.once(kind === "unfinished TLS" ? "connect" : "secureConnect", ready);
        socket.once("error", failed);
      });
      if (kind === "partial request") socket.write("POST /enroll/prepare HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10000\r\nConnection: keep-alive\r\n\r\n{");
      const began = Date.now();
      await server.close();
      expect(Date.now() - began).toBeLessThan(4_000);
      openServers.splice(openServers.indexOf(server), 1);
      const restarted = await start(setup);
      expect(restarted.endpoint).toMatch(/^https:/u);
    } finally { socket.destroy(); }
  });

  it("retains the Source lease until admitted enrollment effects settle after socket shutdown", async () => {
    const setup = fixture();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const started = new Promise<void>((resolveStarted) => { entered = resolveStarted; });
    const server = await runSource(setup, Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.initializeSource();
      const delayed = { ...enrollment, enrollFollower: (input: Parameters<typeof enrollment.enrollFollower>[0]) => Effect.gen(function*() {
        entered();
        yield* Effect.promise(() => gate);
        return yield* enrollment.enrollFollower(input);
      }) };
      return yield* startSourceServer({}, delayed);
    }));
    openServers.push(server);
    const pending = runFollower(setup, enrollFollower({ invitation: await invitation(setup, server), followerName: "Slow credential store", finalize: false })).then(() => "completed" as const, () => "disconnected" as const);
    let closed = false;
    let closing: Promise<void> | undefined;
    try {
      await started;
      closing = server.close().then(() => { closed = true; });
      // The request fails when the bounded socket shutdown fires, but its
      // already-admitted effect still owns the session until the gate opens.
      expect(await pending).toBe("disconnected");
      expect(closed).toBe(false);
      const other = ManagedRuntime.make(sourceApplicationLayer(setup.sourceDatabase, setup.sourceMachine));
      sourceRuntimes.push(other);
      const attempted = await other.runPromise(Effect.result(startSourceServer()));
      if (attempted._tag === "Success") openServers.push(attempted.success);
      expect(attempted._tag).toBe("Failure");
      release();
      await closing;
      openServers.splice(openServers.indexOf(server), 1);
      const replacement = await start(setup);
      expect(replacement.endpoint).toMatch(/^https:/u);
    } finally {
      release();
      await closing;
      await pending;
    }
  });

  it("releases a failed server start lease and makes close idempotent", async () => {
    const first = fixture();
    const occupied = await start(first);
    const setup = fixture();
    await runSource(setup, Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.initializeSource()));
    const failed = await runSource(setup, Effect.result(startSourceServer({ port: Number(new URL(occupied.endpoint).port) })));
    expect(failed._tag).toBe("Failure");
    const server = await start(setup);
    await server.close();
    await server.close();
    openServers.splice(openServers.indexOf(server), 1);
    const restarted = await start(setup);
    expect(restarted.endpoint).toMatch(/^https:/u);
  });

  it("fails closed across a source restart after prepare and permits a safe retry", async () => {
    const setup = fixture();
    const server = await start(setup);
    const grant = await invitation(setup, server);
    const prepared = await runFollower(
      setup,
      enrollFollower({
        invitation: grant,
        followerName: "Restart-safe Host",
        finalize: false,
      }),
    );
    const preparedCredential = await runFollower(
      setup,
      Effect.flatMap(MachineState, (machine) =>
        machine.loadCredential({ reference: prepared.credentialReference })
      ),
    );
    const beforeRestart = await runSource(
      setup,
      Effect.flip(Effect.flatMap(makeEnrollment(), (enrollment) =>
        enrollment.authenticate(Redacted.value(preparedCredential))
      )),
    );
    expect(beforeRestart).toBeInstanceOf(InvalidFollowerCredentialError);

    const port = Number(new URL(server.endpoint).port);
    await server.close();
    openServers.splice(openServers.indexOf(server), 1);
    await setup.sourceRuntime.dispose();
    sourceRuntimes.splice(sourceRuntimes.indexOf(setup.sourceRuntime), 1);
    const restartedRuntime = ManagedRuntime.make(
      sourceApplicationLayer(setup.sourceDatabase, setup.sourceMachine),
    );
    sourceRuntimes.push(restartedRuntime);
    const restartedSetup: Fixture = { ...setup, sourceRuntime: restartedRuntime };
    const restartedServer = await runSource(
      restartedSetup,
      Effect.gen(function*() {
        const enrollment = yield* makeEnrollment();
        yield* enrollment.initializeSource();
        return yield* startSourceServer({ port });
      }),
    );
    openServers.push(restartedServer);

    await expect(runFollower(setup, finalizeFollowerEnrollment({
      endpoint: restartedServer.endpoint, tlsFingerprint: prepared.tlsFingerprint,
      credentialReference: prepared.credentialReference,
    }))).rejects.toBeInstanceOf(InvalidFollowerCredentialError);

    const retried = await runFollower(
      setup,
      enrollFollower({ invitation: grant, followerName: "Restart-safe Host" }),
    );
    const authenticated = await runFollower(
      setup,
      authenticateFollower({
        endpoint: restartedServer.endpoint,
        tlsFingerprint: grant.tlsFingerprint,
        credentialReference: retried.credentialReference,
      }),
    );
    expect(authenticated.follower.id).toBe(prepared.follower.id);
  });

  it("rejects expired invitations, replay, nonce mismatch and active-name takeover", async () => {
    const setup = fixture();
    const server = await start(setup);
    const expired = await invitation(setup, server, 1);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    const expiredError = await failure(
      enrollFollower({ invitation: expired, followerName: "Expired Host" }).pipe(
        Effect.provide(setup.followerMachine),
      ),
    );
    expect(expiredError).toBeInstanceOf(InvitationExpiredError);

    const first = await invitation(setup, server, 60_000, [decode(GroupName)("retained-group")]);
    const primary = await runFollower(
      setup,
      enrollFollower({ invitation: first, followerName: "Primary Host" }),
    );
    const replayError = await failure(
      enrollFollower({ invitation: first, followerName: "Other Host" }).pipe(
        Effect.provide(setup.followerMachine),
      ),
    );
    expect(replayError).toBeInstanceOf(InvitationReplayError);

    const nonceGrant = await invitation(setup, server);
    const nonceError = await failure(
      enrollFollower({
        invitation: { ...nonceGrant, nonce: "wrong-nonce" },
        followerName: "Nonce Host",
      }).pipe(Effect.provide(setup.followerMachine)),
    );
    expect(nonceError).toBeInstanceOf(EnrollmentSourceMismatchError);

    const primaryCredential = await runFollower(setup, Effect.flatMap(MachineState, (machine) =>
      machine.loadCredential({ reference: primary.credentialReference })));
    const duplicateGrant = await invitation(setup, server);
    const duplicate = await failure(enrollFollower({
      invitation: duplicateGrant, followerName: "Primary Host",
    }).pipe(Effect.provide(setup.followerMachine)));
    expect(duplicate).toBeInstanceOf(DuplicateFollowerIdentityError);
    const authenticated = await runSource(setup, Effect.flatMap(makeEnrollment(), (enrollment) =>
      enrollment.authenticate(Redacted.value(primaryCredential))));
    expect(authenticated.follower).toEqual(primary.follower);
    // Rejection does not spend the invitation; a distinct name can use it.
    const second = await runFollower(setup, enrollFollower({
      invitation: duplicateGrant, followerName: "Distinct Host",
    }));
    expect(second.follower.id).not.toBe(primary.follower.id);

  });

  it("reserves a pending name against a different invitation", async () => {
    const setup = fixture();
    const server = await start(setup);
    const prepared = await runFollower(setup, enrollFollower({
      invitation: await invitation(setup, server), followerName: "Pending Host", finalize: false,
    }));
    const other = await invitation(setup, server);
    const duplicate = await failure(enrollFollower({ invitation: other, followerName: "Pending Host" })
      .pipe(Effect.provide(setup.followerMachine)));
    expect(duplicate).toBeInstanceOf(DuplicateFollowerIdentityError);
    await runFollower(setup, finalizeFollowerEnrollment({ endpoint: server.endpoint,
      tlsFingerprint: prepared.tlsFingerprint, credentialReference: prepared.credentialReference }));
    const authenticated = await runFollower(setup, authenticateFollower({ endpoint: server.endpoint,
      tlsFingerprint: prepared.tlsFingerprint, credentialReference: prepared.credentialReference }));
    expect(authenticated.follower.id).toBe(prepared.follower.id);
  });

  it("cleans up pending enrollment on invitation removal so the follower name can enroll with a fresh invitation", async () => {
    const setup = fixture();
    const server = await start(setup);
    const firstGrant = await invitation(setup, server);
    const prepared = await runFollower(setup, enrollFollower({
      invitation: firstGrant, followerName: "Reinvitable Host", finalize: false,
    }));
    await runSource(setup, Effect.flatMap(makeEnrollment(), (enrollment) =>
      enrollment.removeInvitation(firstGrant.code)));

    const finalizeError = await failure(finalizeFollowerEnrollment({
      endpoint: server.endpoint,
      tlsFingerprint: prepared.tlsFingerprint,
      credentialReference: prepared.credentialReference,
    }).pipe(Effect.provide(setup.followerMachine)));
    expect(finalizeError).toBeInstanceOf(InvalidFollowerCredentialError);

    const freshGrant = await invitation(setup, server);
    const enrolled = await runFollower(setup, enrollFollower({
      invitation: freshGrant, followerName: "Reinvitable Host",
    }));
    const authenticated = await runFollower(setup, authenticateFollower({
      endpoint: server.endpoint,
      tlsFingerprint: enrolled.tlsFingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    expect(authenticated.follower.id).toBe(enrolled.follower.id);
  });

  it.each(["cancel", "reprepare", "revoke", "restart"] as const)(
    "retries %s credential retirement after a real deletion failure",
    async (operation) => {
      const setup = fixture();
      const server = await start(setup);
      const grant = await invitation(setup, server);
      const prepared = await runFollower(setup, enrollFollower({
        invitation: grant, followerName: "Cleanup Retry", finalize: operation === "revoke",
      }));
      const database = new DatabaseSync(setup.sourceDatabase, { readOnly: true });
      const reference = String(database.prepare(operation === "revoke"
        ? "SELECT credential_reference FROM followers" : "SELECT credential_reference FROM pending_enrollments")
        .get()?.credential_reference);
      database.close();
      const path = reference.slice("local-file:".length);
      const held = `${path}.held`;
      // A directory at the credential path makes unlink fail even as root.
      renameSync(path, held);
      mkdirSync(path);
      if (operation === "restart") {
        await server.close();
        openServers.splice(openServers.indexOf(server), 1);
      }
      const failed = operation === "cancel"
        ? await runFollower(setup, cancelFollowerEnrollment({
          endpoint: server.endpoint, tlsFingerprint: prepared.tlsFingerprint,
          credentialReference: prepared.credentialReference,
        }).pipe(Effect.result))
        : operation === "reprepare"
        ? await runFollower(setup, enrollFollower({
          invitation: grant, followerName: "Cleanup Retry", finalize: false,
        }).pipe(Effect.result))
        : operation === "revoke"
        ? await runSource(setup, Effect.flatMap(makeEnrollment(), (enrollment) =>
          enrollment.revokeFollower(prepared.follower.id)).pipe(Effect.result))
        : await runSource(setup, startSourceServer({ hostname: "127.0.0.1" }).pipe(Effect.result));
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") {
        expect(failed.failure).toBeInstanceOf(operation === "restart" ? EnrollmentConfigurationError : CredentialStorageError);
      }
      const retained = new DatabaseSync(setup.sourceDatabase, { readOnly: true });
      expect(retained.prepare("SELECT reference, state FROM enrollment_credential_retirements").all())
        .toEqual([{ reference, state: "Retiring" }]);
      expect(retained.prepare("SELECT count(*) AS count FROM pending_enrollments").get()?.count)
        .toBe(operation === "reprepare" ? 1 : 0);
      retained.close();
      rmSync(path, { recursive: true });
      renameSync(held, path);
      if (operation !== "restart") {
        await server.close();
        openServers.splice(openServers.indexOf(server), 1);
      }
      await start(setup);
      expect(existsSync(path)).toBe(false);
      const cleaned = new DatabaseSync(setup.sourceDatabase, { readOnly: true });
      expect(cleaned.prepare("SELECT count(*) AS count FROM enrollment_credential_retirements").get()?.count).toBe(0);
      cleaned.close();
    },
  );

  it("does not leak Source credentials on duplicate, cancelled or revoked enrollments", async () => {
    const setup = fixture();
    const server = await start(setup);
    const sourceCredentials = join(setup.root, "source", "credentials");
    // Three items hold the Source identity itself.
    expect(readdirSync(sourceCredentials)).toHaveLength(3);

    const enrolled = await runFollower(
      setup,
      enrollFollower({ invitation: await invitation(setup, server), followerName: "Kept Host" }),
    );
    expect(readdirSync(sourceCredentials)).toHaveLength(4);

    const duplicateGrant = await invitation(setup, server);
    const duplicate = await failure(enrollFollower({ invitation: duplicateGrant, followerName: "Kept Host" })
      .pipe(Effect.provide(setup.followerMachine)));
    expect(duplicate).toBeInstanceOf(DuplicateFollowerIdentityError);
    expect(readdirSync(sourceCredentials)).toHaveLength(4);

    const prepared = await runFollower(
      setup,
      enrollFollower({
        invitation: await invitation(setup, server),
        followerName: "Cancelled Host",
        finalize: false,
      }),
    );
    expect(readdirSync(sourceCredentials)).toHaveLength(5);
    await runFollower(
      setup,
      cancelFollowerEnrollment({
        endpoint: server.endpoint,
        tlsFingerprint: prepared.tlsFingerprint,
        credentialReference: prepared.credentialReference,
      }),
    );
    expect(readdirSync(sourceCredentials)).toHaveLength(4);

    await runSource(
      setup,
      Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.revokeFollower(enrolled.follower.id)),
    );
    expect(readdirSync(sourceCredentials)).toHaveLength(3);
  });

  it("refuses enrollment before spending the invitation when no credential store is usable", async () => {
    const setup = fixture();
    const server = await start(setup);
    const grant = await invitation(setup, server);

    // A machine with the secure-store policy and no Secret Service session has
    // nowhere to keep a credential. This used to be discovered only after the
    // source had already consumed the invitation, so the operator lost it and
    // got exit 6, which blamed the transport although the transport worked.
    const noCredentialStore = linuxMachineStateLayer({
      environment: [
        { name: "HOME", value: join(setup.root, "home") },
        { name: "PATH", value: join(setup.root, "bin") },
      ],
      credentialAvailable: false,
    });
    const refused = await Effect.runPromise(Effect.flip(
      enrollFollower({ invitation: grant, followerName: "No Store Host" }).pipe(
        Effect.provide(noCredentialStore),
      ),
    ));
    expect(refused._tag).toBe("CredentialStorageError");

    // The invitation was never spent, so the same grant still enrolls once the
    // machine can keep a credential.
    const enrolled = await runFollower(
      setup,
      enrollFollower({ invitation: grant, followerName: "No Store Host" }),
    );
    expect(enrolled.follower.name).toBe("No Store Host");
  });

  it("classifies source credential-store failures as human action required", async () => {
    const setup = fixture();
    const noCredentialStore = linuxMachineStateLayer({
      environment: [
        { name: "HOME", value: join(setup.root, "source-no-store-home") },
        { name: "PATH", value: join(setup.root, "bin") },
      ],
      credentialAvailable: false,
    });
    const runtime = ManagedRuntime.make(
      sourceApplicationLayer(
        join(setup.root, "source-no-store.sqlite"),
        noCredentialStore,
      ),
    );
    sourceRuntimes.push(runtime);

    const refused = await runtime.runPromise(Effect.flip(
      Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.initializeSource()),
    ));

    expect(refused).toBeInstanceOf(CredentialStorageError);
  });

  it("preserves source credential-store failures across the enrollment transport", () => {
    const stored = new CredentialStorageError({
      operation: "store credential",
      reference: "follower credential",
      message: "secure credential storage is unavailable",
    });
    expect(asEnrollmentError(stored)).toBe(stored);
    const rebuilt = reconstructEnrollmentWireError(
      "CredentialStorageError",
      "secure credential storage is unavailable",
    );
    expect(rebuilt).toBeInstanceOf(CredentialStorageError);
    expect(rebuilt._tag).toBe("CredentialStorageError");
    const described = describeRuntimeError(rebuilt);
    expect(described.category).toBe("human-action-required");
    expect(exitCodeForFailure(described.category)).toBe(3);
  });

  it("rejects TLS pin and intended source identity mismatches before enrollment", async () => {
    const setup = fixture();
    const server = await start(setup);
    const grant = await invitation(setup, server);
    const wrongFingerprint = decode(CertificateFingerprint)("0".repeat(64));
    const pinError = await failure(
      enrollFollower({
        invitation: { ...grant, tlsFingerprint: wrongFingerprint },
        followerName: "Pinned Host",
      }).pipe(Effect.provide(setup.followerMachine)),
    );
    expect(pinError).toBeInstanceOf(EnrollmentFingerprintMismatchError);

    const wrongSource = decode(CertificateFingerprint)("1".repeat(64));
    const sourceError = await failure(
      enrollFollower({
        invitation: { ...grant, sourceFingerprint: wrongSource },
        followerName: "Source Host",
      }).pipe(Effect.provide(setup.followerMachine)),
    );
    expect(sourceError).toBeInstanceOf(EnrollmentSourceMismatchError);
  });

  it("durably revokes follower credentials and updates group membership", async () => {
    const setup = fixture();
    const server = await start(setup);
    const grant = await invitation(setup, server, 60_000, [
      decode(GroupName)("base"),
    ]);
    const enrolled = await runFollower(
      setup,
      enrollFollower({ invitation: grant, followerName: "Mutable Host" }),
    );
    const updatedGroups = [
      decode(GroupName)("production"),
      decode(GroupName)("audited"),
    ];
    await runSource(
      setup,
      Effect.gen(function*() {
        const enrollment = yield* makeEnrollment();
        yield* enrollment.updateFollowerGroups(enrolled.follower.id, updatedGroups);
      }),
    );
    const updated = await runFollower(
      setup,
      authenticateFollower({
        endpoint: server.endpoint,
        tlsFingerprint: grant.tlsFingerprint,
        credentialReference: enrolled.credentialReference,
      }),
    );
    expect(updated.follower.groups).toEqual(updatedGroups);

    await runSource(
      setup,
      Effect.gen(function*() {
        const enrollment = yield* makeEnrollment();
        yield* enrollment.revokeFollower(enrolled.follower.id);
      }),
    );
    const revoked = await failure(
      authenticateFollower({
        endpoint: server.endpoint,
        tlsFingerprint: grant.tlsFingerprint,
        credentialReference: enrolled.credentialReference,
      }).pipe(Effect.provide(setup.followerMachine)),
    );
    expect(revoked).toBeInstanceOf(RevokedFollowerCredentialError);

    const follower = await runSource(
      setup,
      Effect.gen(function*() {
        const enrollment = yield* makeEnrollment();
        return yield* enrollment.getFollower(decode(FollowerId)(enrolled.follower.id));
      }),
    );
    expect(follower.revoked).toBe(true);
    expect(follower.groups).toEqual(updatedGroups);
  });

  it.each(["original", "recovered"])("rotates revoked credentials on a %s Source and persists re-enrollment across restart", async (source) => {
    const setup = fixture();
    const server = await start(setup);
    const firstGrant = await invitation(setup, server, 60_000, [
      decode(GroupName)("base"),
    ]);
    const first = await runFollower(
      setup,
      enrollFollower({ invitation: firstGrant, followerName: "Rotating Host" }),
    );
    const firstCredential = await runFollower(
      setup,
      Effect.flatMap(MachineState, (machine) =>
        machine.loadCredential({ reference: first.credentialReference })
      ),
    );
    await runSource(
      setup,
      Effect.flatMap(makeEnrollment(), (enrollment) =>
        enrollment.revokeFollower(first.follower.id)
      ),
    );

    if (source === "recovered") {
      // Recovery keeps revoked identities but never copies the retired credentials.
      const database = new DatabaseSync(setup.sourceDatabase);
      try {
        expect(database.prepare("DELETE FROM follower_credentials WHERE follower_id = ?").run(first.follower.id).changes).toBe(1);
      } finally { database.close(); }
    }

    const secondGrant = await invitation(setup, server, 60_000, [
      decode(GroupName)("production"),
      decode(GroupName)("audited"),
    ]);
    const second = await runFollower(
      setup,
      enrollFollower({ invitation: secondGrant, followerName: "Rotating Host" }),
    );
    expect(second.follower.id).toBe(first.follower.id);
    expect(second.follower.revoked).toBe(false);
    expect(second.follower.groups).toEqual(secondGrant.groups);
    const secondCredential = await runFollower(
      setup,
      Effect.flatMap(MachineState, (machine) =>
        machine.loadCredential({ reference: second.credentialReference })
      ),
    );
    expect(Redacted.value(secondCredential)).not.toBe(Redacted.value(firstCredential));
    expect(Redacted.value(firstCredential)).toHaveLength(43);

    const oldCredentialError = await runSource(
      setup,
      Effect.flip(Effect.flatMap(makeEnrollment(), (enrollment) =>
        enrollment.authenticate(Redacted.value(firstCredential))
      )),
    );
    expect(oldCredentialError).toBeInstanceOf(InvalidFollowerCredentialError);
    const authenticated = await runSource(
      setup,
      Effect.flatMap(makeEnrollment(), (enrollment) =>
        enrollment.authenticate(Redacted.value(secondCredential))
      ),
    );
    expect(authenticated.follower.groups).toEqual(secondGrant.groups);

    const replayError = await failure(
      enrollFollower({
        invitation: secondGrant,
        followerName: "Rotating Host",
      }).pipe(Effect.provide(setup.followerMachine)),
    );
    expect(replayError).toBeInstanceOf(InvitationReplayError);

    await server.close();
    openServers.splice(openServers.indexOf(server), 1);
    await setup.sourceRuntime.dispose();
    sourceRuntimes.splice(sourceRuntimes.indexOf(setup.sourceRuntime), 1);
    const restartedRuntime = ManagedRuntime.make(
      sourceApplicationLayer(setup.sourceDatabase, setup.sourceMachine),
    );
    sourceRuntimes.push(restartedRuntime);
    const restartedSetup: Fixture = { ...setup, sourceRuntime: restartedRuntime };
    const restartedServer = await start(restartedSetup);
    const afterRestart = await runFollower(
      setup,
      authenticateFollower({
        endpoint: restartedServer.endpoint,
        tlsFingerprint: secondGrant.tlsFingerprint,
        credentialReference: second.credentialReference,
      }),
    );
    expect(afterRestart.follower.revoked).toBe(false);
    expect(afterRestart.follower.groups).toEqual(secondGrant.groups);
  });

  it("reloads source trust and follower authorization after restart", async () => {
    const setup = fixture();
    const firstServer = await start(setup);
    const grant = await invitation(setup, firstServer);
    const enrolled = await runFollower(
      setup,
      enrollFollower({ invitation: grant, followerName: "Persistent Host" }),
    );
    await firstServer.close();
    openServers.splice(openServers.indexOf(firstServer), 1);
    await setup.sourceRuntime.dispose();
    sourceRuntimes.splice(sourceRuntimes.indexOf(setup.sourceRuntime), 1);

    const restartedRuntime = ManagedRuntime.make(
      sourceApplicationLayer(setup.sourceDatabase, setup.sourceMachine),
    );
    sourceRuntimes.push(restartedRuntime);
    const restartedSetup: Fixture = {
      ...setup,
      sourceRuntime: restartedRuntime,
    };
    const secondServer = await start(restartedSetup);
    const authenticated = await runFollower(
      setup,
      authenticateFollower({
        endpoint: secondServer.endpoint,
        tlsFingerprint: grant.tlsFingerprint,
        credentialReference: enrolled.credentialReference,
      }),
    );

    expect(secondServer.fingerprint).toBe(firstServer.fingerprint);
    expect(authenticated.follower.id).toBe(enrolled.follower.id);
  });

  it("rejects malformed HTTPS requests with a typed redacted response", async () => {
    const setup = fixture();
    const server = await start(setup);
    const response = await malformedRequest(server);

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toEqual({
      error: "MalformedEnrollmentRequestError",
      message: "the enrollment request is malformed",
    });
  });

  it("stores only credential references and digests in durable records and errors", async () => {
    const setup = fixture();
    const server = await start(setup);
    const grant = await invitation(setup, server);
    const enrolled: FollowerEnrollment = await runFollower(
      setup,
      enrollFollower({ invitation: grant, followerName: "Secret Host" }),
    );
    const rawCredential = await runFollower(
      setup,
      Effect.gen(function*() {
        const machine = yield* MachineState;
        return Redacted.value(yield* machine.loadCredential({
          reference: enrolled.credentialReference,
        }));
      }),
    );
    const replay = await failure(
      enrollFollower({ invitation: grant, followerName: "Replay Host" }).pipe(
        Effect.provide(setup.followerMachine),
      ),
    );

    const database = new DatabaseSync(setup.sourceDatabase, { readOnly: true });
    const durableText = [
      ...database.prepare("SELECT * FROM source_identity").all(),
      ...database.prepare("SELECT * FROM enrollment_source").all(),
      ...database.prepare("SELECT * FROM enrollment_invitations").all(),
      ...database.prepare("SELECT * FROM followers").all(),
      ...database.prepare("SELECT * FROM follower_credentials").all(),
    ].map((row) => JSON.stringify(row)).join("\n");
    database.close();

    expect(durableText).not.toContain(grant.code);
    expect(durableText).not.toContain(grant.nonce);
    expect(durableText).not.toContain(rawCredential);
    expect(JSON.stringify(replay)).not.toContain(grant.code);
    expect(JSON.stringify(replay)).not.toContain(grant.nonce);
    expect(JSON.stringify(replay)).not.toContain(rawCredential);
  });
});

describe("Source credentials shared by one OS account", () => {
  interface StateDirectory {
    readonly path: string;
    readonly run: <Value, Failure>(
      effect: Effect.Effect<Value, Failure, MachineState | StateRepository>,
    ) => Promise<Value>;
  }

  // One credential store stands for the OS account's keyring; each database
  // stands for a Canonfig state directory (a HOME) of that account.
  const accountStore = () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-source-namespace-"));
    temporaryDirectories.push(root);
    const machine = machineLayer(join(root, "account"));
    const stateDirectory = (name: string): StateDirectory => {
      const path = join(root, name, ".canonfig", "state.sqlite");
      mkdirSync(dirname(path), { recursive: true });
      const runtime = ManagedRuntime.make(sourceApplicationLayer(path, machine));
      sourceRuntimes.push(runtime);
      return { path, run: (effect) => runtime.runPromise(effect) };
    };
    return { root, stateDirectory, credentialDirectory: join(root, "account", "credentials") };
  };

  const legacyNames = {
    signingKeyReference: "canonfig-source-signing-key",
    tlsKeyReference: "canonfig-source-tls-key",
    tlsCertificateReference: "canonfig-source-tls-certificate",
  } as const;

  // What an earlier release left behind: the Source's items under the
  // account-global names and a state record with no credential namespace.
  const writeLegacySource = (
    directory: StateDirectory,
    original: SourceCredentials,
  ) => {
    return directory.run(Effect.gen(function*() {
      const machine = yield* MachineState;
      const repository = yield* StateRepository;
      const store = (name: string, value: Redacted.Redacted<string>) =>
        machine.storeCredential({ name, value });
      const references = {
        signingKeyReference: yield* store(legacyNames.signingKeyReference, original.signingPrivateKey),
        tlsKeyReference: yield* store(legacyNames.tlsKeyReference, original.tlsPrivateKey),
        tlsCertificateReference: yield* store(
          legacyNames.tlsCertificateReference,
          original.tlsCertificate,
        ),
      };
      yield* repository.saveEnrollmentSource({
        identity: original.material.source,
        ...references,
        tlsFingerprint: original.material.tlsFingerprint,
        credentialNamespace: "a".repeat(32),
      });
      const database = new DatabaseSync(directory.path);
      try {
        database.prepare("UPDATE enrollment_source SET credential_namespace = NULL").run();
      } finally {
        database.close();
      }
      return references;
    }));
  };

  const credentialsOf = (directory: StateDirectory) =>
    directory.run(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.initializeSource();
      return yield* enrollment.sourceCredentials();
    }));

  it("keeps a separate Source identity for each state directory", async () => {
    const account = accountStore();
    const first = await credentialsOf(account.stateDirectory("first"));
    const second = await credentialsOf(account.stateDirectory("second"));

    expect(second.material.tlsFingerprint).not.toBe(first.material.tlsFingerprint);
    expect(second.material.tlsCertificateReference).not.toBe(first.material.tlsCertificateReference);
    // The first directory still reads its own certificate after the second
    // initialized: nothing of it was overwritten.
    const firstDirectory = account.stateDirectory("first");
    const stored = await firstDirectory.run(Effect.gen(function*() {
      const machine = yield* MachineState;
      return yield* machine.loadCredential({ reference: first.material.tlsCertificateReference });
    }));
    const fingerprint = new X509Certificate(Redacted.value(stored)).fingerprint256
      .replaceAll(":", "").toLowerCase();
    expect(fingerprint).toBe(first.material.tlsFingerprint);
    // And the first directory's server presents its own certificate.
    const server = await firstDirectory.run(startSourceServer());
    openServers.push(server);
    const endpoint = new URL(server.endpoint);
    const served = await new Promise<string>((resolveServed, rejectServed) => {
      const socket = tlsConnect({
        host: endpoint.hostname,
        port: Number(endpoint.port),
        rejectUnauthorized: false,
      }, () => {
        resolveServed(socket.getPeerCertificate().fingerprint256.replaceAll(":", "").toLowerCase());
        socket.end();
      });
      socket.once("error", rejectServed);
    });
    expect(served).toBe(first.material.tlsFingerprint);
  });

  it("refuses legacy Source state without copying or deleting native credentials", async () => {
    const account = accountStore();
    const original = await credentialsOf(account.stateDirectory("original"));
    const legacy = account.stateDirectory("legacy");
    const references = await writeLegacySource(legacy, original);
    const itemsBefore = readdirSync(account.credentialDirectory).sort();

    const refused = await legacy.run(Effect.flip(Effect.flatMap(makeEnrollment(), (enrollment) =>
      enrollment.sourceCredentials()
    )));
    expect(refused).toBeInstanceOf(SourceCredentialMismatchError);
    expect(refused.message).toContain("predates namespaced credentials");
    expect(refused.message).toContain("canonfig source init");
    expect(describeRuntimeError(refused).category).toBe("conflict-or-drift");
    expect(await legacy.run(Effect.flip(startSourceServer()))).toBeInstanceOf(SourceCredentialMismatchError);
    expect(readdirSync(account.credentialDirectory).sort()).toEqual(itemsBefore);

    const database = new DatabaseSync(legacy.path, { readOnly: true });
    try {
      expect(database.prepare("SELECT signing_key_reference, credential_namespace FROM enrollment_source").get())
        .toMatchObject({ signing_key_reference: references.signingKeyReference, credential_namespace: null });
    } finally {
      database.close();
    }
    const preserved = await legacy.run(Effect.flatMap(MachineState, (machine) =>
      machine.loadCredential({ reference: references.tlsCertificateReference })
    ));
    expect(Redacted.value(preserved)).toBe(Redacted.value(original.tlsCertificate));
  });

  it.runIf(process.platform === "linux")(
    "reports legacy Source recovery in setup and service status before calling the credential store",
    async () => {
      const account = accountStore();
      const original = await credentialsOf(account.stateDirectory("original"));
      const legacy = account.stateDirectory("legacy");
      await writeLegacySource(legacy, original);

      const home = join(account.root, "legacy");
      const bin = join(home, "bin");
      const credentialCall = join(home, "credential-call");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "secret-tool"),
        `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(credentialCall)}, process.argv[2]);\nprocess.exit(1);\n`,
        { mode: 0o755 },
      );
      const invoke = (...args: ReadonlyArray<string>) => {
        const result = spawnSync(process.execPath, [
          "--import", "tsx", resolve(import.meta.dirname, "../../src/runtime/main.ts"), "--json", ...args,
        ], {
          encoding: "utf8",
          timeout: 15_000,
          env: {
            HOME: home,
            PATH: bin,
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/canonfig-test-bus",
            CANONFIG_LOG_FILE: join(home, "command.log"),
            CANONFIG_SYSTEMCTL: join(bin, "systemctl"),
            CANONFIG_TAILSCALE_EXECUTABLE: join(bin, "tailscale"),
          },
        });
        expect(result.status, result.stdout + result.stderr).toBeGreaterThan(0);
        return JSON.parse(result.stdout || result.stderr);
      };
      const setup = invoke("setup", "plan", "--role", "source");
      expect(setup.message).toContain("predates namespaced credentials");
      expect(setup.message).toContain("canonfig source init");
      expect(existsSync(credentialCall)).toBe(false);

      writeFileSync(join(home, ".canonfig", "source-service.json"), JSON.stringify({
        version: 2,
        registration: {
          _tag: "Removing",
          operationId: "interrupted-removal",
          requested: { hostname: "127.0.0.1", port: 23456 },
        },
      }));
      const service = invoke("source", "service", "status");
      expect(service.message).toContain("predates namespaced credentials");
      expect(service.exitCode).toBe(exitCodeForFailure("conflict-or-drift"));
      expect(service.message).toContain("canonfig source init");
      expect(service.data).toMatchObject({
        state: "not-installed",
        manager: { installed: false },
        serving: false,
        endpoint: "https://127.0.0.1:23456",
        detail: expect.stringContaining("removing (interrupted-removal)"),
      });
      expect(service.data.detail).toContain("inspect the native service and retry that operation");

      const unit = join(home, ".config", "systemd", "user", "canonfig-source.service");
      mkdirSync(dirname(unit), { recursive: true });
      writeFileSync(unit, "[Service]\nExecStart=/unused\n");
      writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n", {
        mode: 0o755,
      });
      const unavailable = invoke("source", "service", "status");
      expect(unavailable.exitCode).toBe(exitCodeForFailure("conflict-or-drift"));
      expect(unavailable.message).toContain("canonfig source init");
      expect(unavailable.message).toContain("no user session bus");
      expect(existsSync(credentialCall)).toBe(false);
    },
  );

  it("refuses when a namespaced Source's signing key does not match the recorded identity", async () => {
    const account = accountStore();
    const firstDirectory = account.stateDirectory("first");
    const first = await credentialsOf(firstDirectory);
    const second = await credentialsOf(account.stateDirectory("second"));
    const database = new DatabaseSync(firstDirectory.path);
    try {
      database.prepare("UPDATE enrollment_source SET signing_key_reference = ?").run(second.material.signingKeyReference);
    } finally {
      database.close();
    }
    const refused = await firstDirectory.run(Effect.flip(Effect.flatMap(makeEnrollment(), (enrollment) =>
      enrollment.sourceCredentials()
    )));
    expect(refused).toBeInstanceOf(SourceCredentialMismatchError);
    expect(refused.message).toContain(String(first.material.source.publicKeyFingerprint));
  });
});
