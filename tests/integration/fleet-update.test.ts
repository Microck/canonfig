import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync } from "node:fs";
import { request } from "node:https";
import { canonfigVersionHeader } from "../../src/enrollment/version-handshake.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, ManagedRuntime, Schema } from "effect";
import { expect, it } from "vitest";
import { fakeSsh, stopFakeSsh } from "../fixtures/tunnel-forwarder.ts";
import { runCli } from "../../src/cli/cli.ts";
import { startSourceServer } from "../../src/enrollment/source-server.ts";
import { requestFleetUpdate } from "../../src/enrollment/follower-client.ts";
import { fleetPath, fleetSource, verifyFleetDirective, writeFleetRecord } from "../../src/enrollment/fleet-update.ts";
import { finishFleetSync, followerFleetPath, prepareFleetSync } from "../../src/runtime/follower-fleet-update.ts";
import { SignedFleetDirective, type FleetReport } from "../../src/domain/fleet-update.ts";
import { makeEnrollment } from "../../src/enrollment/enrollment.ts";
import { configureTunnel } from "../../src/enrollment/tunnel.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import { createRuntimeCommands, runtimeLayer } from "../../src/runtime/layers.ts";
import { buildIdentity } from "../../src/runtime/build-identity.ts";

it("admits all active enrolled followers immediately, binds directives to each identity, and halts on failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "canonfig-fleet-control-"));
  const folder = join(home, ".canonfig");
  mkdirSync(folder);
  const machine = linuxMachineStateLayer({
    environment: [{ name: "HOME", value: home }, { name: "PATH", value: join(home, "bin") }],
    credentialDirectory: join(home, "credentials"),
  });
  const statePath = join(folder, "state.sqlite");
  const runtime = ManagedRuntime.make(runtimeLayer({ statePath }, machine));
  const commands = await runtime.runPromise(createRuntimeCommands({ statePath }));
  try {
    await runtime.runPromise(commands.source.initialize());
    writeFileSync(join(folder, "canonfig.jsonc"), JSON.stringify({ version: 1, profile: { id: "fleet", name: "Fleet" }, harnesses: [] }));
    await runtime.runPromise(commands.source.publish({ reviewer: "fleet-test" }));
    const { enrollment, controller, revision } = await runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      const repository = yield* StateRepository;
      return {
        enrollment,
        revision: (yield* repository.listRevisions())[0]!,
        controller: fleetSource({
          repository,
          credentials: enrollment.sourceCredentials,
          authenticate: enrollment.authenticate,
          release: async (version) => ({
            version,
            integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
            tarball: "fixture-only",
          }),
        }),
      };
    }));
    const enroll = async (name: string) => {
      const invitation = await runtime.runPromise(enrollment.createInvitation({ endpoint: "https://127.0.0.1:17342", expiresInMilliseconds: 60_000, groups: [] }));
      const follower = await runtime.runPromise(enrollment.enrollFollower({ ...invitation, followerName: name }));
      await runtime.runPromise(enrollment.finalizeFollower(follower.credential));
      return follower;
    };

    // Starting with no active enrolled followers fails
    expect((await runtime.runPromise(Effect.result(controller.startFleetUpdate({ apply: true }))))._tag).toBe("Failure");
    expect(await runtime.runPromise(controller.fleetStatus())).toBeNull();

    const first = await enroll("first");
    const second = await enroll("second");
    // Preview leaves no stored rollout
    await runtime.runPromise(controller.startFleetUpdate({ apply: false }));
    expect(await runtime.runPromise(controller.fleetStatus())).toBeNull();

    // Starting rollout makes ALL active followers immediately eligible (no canary queue)
    const started = await runtime.runPromise(controller.startFleetUpdate({ apply: true }));
    const firstDirective = (await runtime.runPromise(controller.pollFleetUpdate(first.credential))).directive!;
    const secondDirective = (await runtime.runPromise(controller.pollFleetUpdate(second.credential))).directive!;
    expect(firstDirective.directive.follower).toBe(first.follower.id);
    expect(secondDirective.directive.follower).toBe(second.follower.id);

    const healthy: FleetReport = {
      rollout: started.id,
      attempt: firstDirective.directive.attempt,
      version: started.version,
      status: "healthy",
      detail: "Converged",
      health: {
        run: "run-first",
        revision: revision.id,
        version: started.version,
        outcome: "Converged",
        recordedAt: new Date().toISOString(),
      },
    };
    const server = await runtime.runPromise(startSourceServer({ hostname: "127.0.0.1" }, { ...enrollment, ...controller }));
    const send = (credential: string, path: string, report?: FleetReport) => new Promise<number>((resolve, reject) => {
      const req = request(new URL(path, server.endpoint), {
        method: report === undefined ? "GET" : "POST",
        rejectUnauthorized: false,
        headers: { authorization: `Bearer ${credential}`, [canonfigVersionHeader]: buildIdentity.packageVersion, "content-type": "application/json" },
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode!));
      });
      req.on("error", reject);
      req.end(JSON.stringify(report));
    });
    try {
      expect(await send(first.credential, "/v1/transport/revisions/%E0%A4%A")).toBe(400);
      expect(await Promise.all([first, second].map(({ credential }) => send(credential, "/v1/fleet-update")))).toEqual([200, 200]);
      const fingerprint = first.source.publicKeyFingerprint;
      expect(verifyFleetDirective(firstDirective, fingerprint, first.follower.id).version).toBe(buildIdentity.packageVersion);
      expect(() => verifyFleetDirective({ ...firstDirective, directive: { ...firstDirective.directive, version: "99.0.0" } }, fingerprint, first.follower.id)).toThrow("signature");
      expect(() => verifyFleetDirective(firstDirective, fingerprint, second.follower.id)).toThrow("identity");
      expect(() => Schema.decodeUnknownSync(SignedFleetDirective)({ directive: firstDirective.directive, publicKey: firstDirective.publicKey })).toThrow();

      const invalid = { ...healthy, health: { ...healthy.health!, recordedAt: "invalid" } };
      expect((await runtime.runPromise(Effect.result(controller.reportFleetUpdate(first.credential, invalid))))._tag).toBe("Failure");
      const stale = { ...healthy, health: { ...healthy.health!, recordedAt: "2000-01-01T00:00:00.000Z" } };
      expect((await runtime.runPromise(Effect.result(controller.reportFleetUpdate(first.credential, stale))))._tag).toBe("Failure");
      const report = () => send(first.credential, "/v1/fleet-update/report", healthy);
      expect(await Promise.all([report(), report()])).toEqual([200, 200]);
    } finally {
      await server.close();
    }
    // A conflicting report for an already-healthy attempt is still rejected.
    expect((await runtime.runPromise(Effect.result(controller.reportFleetUpdate(first.credential, { ...healthy, status: "failed", health: null }))))._tag).toBe("Failure");

    // A failure from the second follower halts the rollout
    const failure: FleetReport = {
      rollout: started.id,
      attempt: secondDirective.directive.attempt,
      version: started.version,
      status: "failed",
      detail: "Verification failed",
      health: null,
    };
    await runtime.runPromise(controller.reportFleetUpdate(second.credential, failure));
    await runtime.runPromise(controller.reportFleetUpdate(second.credential, failure));
    const conflict = { ...healthy, attempt: failure.attempt };
    expect((await runtime.runPromise(Effect.result(controller.reportFleetUpdate(second.credential, conflict))))._tag).toBe("Failure");
    expect((await runtime.runPromise(controller.fleetStatus()))?.status).toBe("halted");
    expect((await runtime.runPromise(controller.pollFleetUpdate(first.credential))).directive).toBeNull();

    // Starting a new rollout increments sequence and rejects reports from the previous rollout
    const retry = await runtime.runPromise(controller.startFleetUpdate({ apply: true }));
    expect(retry.sequence).toBe(started.sequence + 1);
    expect((await runtime.runPromise(Effect.result(controller.reportFleetUpdate(first.credential, healthy))))._tag).toBe("Failure");

    // Stopping rollout stops further directives
    await runtime.runPromise(controller.stopFleetUpdate(true));
    expect((await runtime.runPromise(controller.pollFleetUpdate(first.credential))).directive).toBeNull();
  } finally {
    await runtime.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

it("reports the published Source revision after a real follower projection converges over an on-demand tunnel", async () => {
  const home = mkdtempSync(join(tmpdir(), "canonfig-fleet-health-"));
  const machineRuntime = (name: string) => {
    const directory = join(home, name);
    const state = join(directory, ".canonfig", "state.sqlite");
    const machine = linuxMachineStateLayer({
      environment: [{ name: "HOME", value: directory }, { name: "PATH", value: join(directory, "bin") }],
      credentialDirectory: join(directory, "credentials"),
    });
    return { directory, state, runtime: ManagedRuntime.make(runtimeLayer({ statePath: state }, machine)) };
  };
  const source = machineRuntime("source");
  const follower = machineRuntime("follower");
  mkdirSync(follower.directory, { recursive: true });
  const sourceCommands = await source.runtime.runPromise(createRuntimeCommands({ statePath: source.state }));
  const followerCommands = await follower.runtime.runPromise(createRuntimeCommands({ statePath: follower.state }));
  let close: (() => Promise<void>) | undefined;
  const tunnelDirectory = join(follower.directory, ".canonfig", "tunnel");
  const syncFromCli = async (scheduled = false) => {
    let output = "";
    const exitCode = await follower.runtime.runPromise(runCli(
      ["sync", "--apply", "--no-input", "--json", ...(scheduled ? ["--scheduled"] : [])],
      {
        writeStdout: (text) => { output += text; },
        writeStderr: (text) => { output += text; },
        setExitCode: () => undefined,
      },
      followerCommands,
      { fleetUpdate: true },
    ));
    return { exitCode, output };
  };
  try {
    await source.runtime.runPromise(sourceCommands.source.initialize());
    writeFileSync(join(source.directory, ".canonfig", "canonfig.jsonc"), JSON.stringify({ version: 1, profile: { id: "fleet-health", name: "Fleet health" }, harnesses: [] }));
    writeFileSync(join(source.directory, ".canonfig", "AGENTS.md"), "Published instructions.\n");
    await source.runtime.runPromise(sourceCommands.source.publish({ reviewer: "fleet-test" }));
    const control = await source.runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      const repository = yield* StateRepository;
      const controller = fleetSource({
        repository,
        credentials: enrollment.sourceCredentials,
        authenticate: enrollment.authenticate,
        release: async (version) => ({
          version,
          integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
          tarball: "fixture-only",
        }),
      });
      const server = yield* startSourceServer({ hostname: "127.0.0.1" }, { ...enrollment, ...controller });
      close = server.close;
      const credentials = yield* enrollment.sourceCredentials();
      if (process.platform !== "win32") {
        const sshExecutable = yield* Effect.promise(() => fakeSsh(follower.directory));
        yield* configureTunnel({
          sshHost: "source.example",
          sshPort: 22,
          sshUser: "operator",
          sshHostKey: `ssh-ed25519 ${Buffer.alloc(32, 1).toString("base64")}`,
          remoteHost: "127.0.0.1",
          remotePort: Number(new URL(server.endpoint).port),
          tlsFingerprint: credentials.material.tlsFingerprint,
          sourceFingerprint: credentials.material.source.publicKeyFingerprint,
          stateDirectory: tunnelDirectory,
          sshExecutable,
        });
      }
      const invitation = yield* enrollment.createInvitation({ endpoint: server.endpoint, expiresInMilliseconds: 60_000 });
      return { controller, server, invitation, revision: (yield* repository.listRevisions())[0]! };
    }));

    await follower.runtime.runPromise(followerCommands.follower.enroll({ invitation: control.invitation, followerName: "health", replace: false }));
    const configuration = await follower.runtime.runPromise(Effect.flatMap(StateRepository, (repository) => repository.getFollowerSynchronizationConfiguration()));
    if (configuration === undefined) throw new Error("Follower enrollment missing");

    // A broken Fleet Update record makes just the fleet endpoint fail without breaking sync.
    const rolloutPath = fleetPath(source.state);
    const sourceErrorText = "source-supplied-error-text";
    writeFileSync(rolloutPath, JSON.stringify(sourceErrorText));
    const deferred = await syncFromCli(true);
    expect(deferred.exitCode).toBe(0);
    expect(deferred.output).not.toContain(sourceErrorText);
    expect(JSON.parse(deferred.output)).toMatchObject({
      status: "success",
      message: expect.stringContaining("Fleet Update check deferred"),
      data: { outcome: { outcome: "Converged" } },
    });
    const invocations = await follower.runtime.runPromise(Effect.flatMap(StateRepository, (repository) => repository.listScheduledInvocations()));
    expect(JSON.stringify(invocations)).not.toContain(sourceErrorText);
    expect(invocations).toMatchObject([{
      _tag: "Completed",
      outcome: { outcome: "Converged" },
      deferredFleetCheck: "The Source could not complete the Fleet Update request",
    }]);
    unlinkSync(rolloutPath);
    const noDirective = await syncFromCli();
    expect(noDirective.exitCode).toBe(0);
    expect(noDirective.output).not.toContain("Fleet Update check deferred");

    await source.runtime.runPromise(control.controller.startFleetUpdate({ apply: true }));
    const { directive } = await follower.runtime.runPromise(requestFleetUpdate({
      endpoint: configuration.source.endpoint,
      tlsFingerprint: configuration.source.tlsFingerprint,
      sourceFingerprint: configuration.source.signingFingerprint,
      credentialReference: configuration.credentialReference,
    }));
    // Overlapping syncs: older finish must not overwrite a newer rollout attempt record.
    const first = new Date().toISOString();
    writeFleetRecord(followerFleetPath(follower.state), { signed: directive, startedAt: first, report: null, reported: false });
    const sync = () => follower.runtime.runPromise(followerCommands.follower.synchronize({ mode: "apply", noInput: true }));
    await sync();
    const second = new Date().toISOString();
    writeFleetRecord(followerFleetPath(follower.state), { signed: directive, startedAt: second, report: null, reported: false });
    await follower.runtime.runPromise(finishFleetSync(true, first));
    expect(JSON.parse(readFileSync(followerFleetPath(follower.state), "utf8"))).toMatchObject({ startedAt: second, report: null });
    await sync();
    const receipt = await follower.runtime.runPromise(Effect.flatMap(StateRepository, (repository) => repository.latestDeploymentReceipt(configuration.follower.id)));
    await follower.runtime.runPromise(finishFleetSync(true, second));
    const rollout = await source.runtime.runPromise(control.controller.fleetStatus());
    expect(rollout).toMatchObject({ status: "complete", followers: [{ status: "healthy", health: { revision: control.revision.id, run: receipt?.run } }] });

    // An unacknowledged report from a superseded/stopped rollout is retired so subsequent syncs poll and complete a fresh rollout.
    await source.runtime.runPromise(control.controller.startFleetUpdate({ apply: true }));
    writeFleetRecord(followerFleetPath(follower.state), {
      signed: directive,
      startedAt: second,
      report: { rollout: "superseded-rollout", attempt: "superseded-attempt", version: buildIdentity.packageVersion, status: "healthy", detail: "Old", health: null },
      reported: false,
    });
    const afterSuperseded = await syncFromCli();
    expect(afterSuperseded.exitCode).toBe(0);
    expect(afterSuperseded.output).not.toContain("Fleet Update check deferred");
    expect(await source.runtime.runPromise(control.controller.fleetStatus())).toMatchObject({
      status: "complete",
      followers: [{ id: configuration.follower.id, status: "healthy" }],
    });

    // An unreachable Source defers the fleet check cleanly.
    await control.server.close();
    close = undefined;
    expect(await follower.runtime.runPromise(prepareFleetSync(follower.directory))).toEqual({
      restart: false,
      startedAt: null,
      deferredCheck: "The Source could not complete the Fleet Update request",
    });
  } finally {
    try {
      await close?.();
      await follower.runtime.dispose();
      await source.runtime.dispose();
    } finally {
      if (process.platform !== "win32") await stopFakeSsh(follower.directory);
      rmSync(home, { recursive: true, force: true });
    }
  }
});
