import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect, Fiber, Layer, ManagedRuntime, Redacted, Schema } from "effect";
import { parse as parseJsonc } from "jsonc-parser";
import { afterEach, describe, expect, it } from "vitest";

import { runCli, runCliWithCommands } from "../../src/cli/cli.ts";
import { CliExitCode } from "../../src/cli/exit-codes.ts";
import { runShield } from "../../src/cli/shield.ts";
import { installedSystemdCommand } from "../../src/machine/installed-scheduler-command.ts";
import { createRuntimeCommands } from "../../src/runtime/layers.ts";
import type { AgentResolver } from "../../src/agent/agent-resolution.ts";
import { DeniedAgentCapabilityError } from "../../src/agent/agent-resolution.errors.ts";
import {
  ActionId,
  AgentTaskId,
  GroupName,
  ProfileId,
  ProfileRevisionId,
  ResourceId,
  RunId,
  SourceSignature,
} from "../../src/domain/brand.ts";
import type { ProfileRevision } from "../../src/domain/profile.ts";
import type { ConfigValue } from "../../src/domain/resource.ts";
import { makeEnrollment } from "../../src/enrollment/enrollment.ts";
import { enrollFollower } from "../../src/enrollment/follower-client.ts";
import { startSourceServer } from "../../src/enrollment/source-server.ts";
import type { FollowerEnrollment, SourceServerHandle } from "../../src/enrollment/enrollment.types.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { MachineFilesystemError } from "../../src/machine/machine-state.errors.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import type { RenderedSchedulerJob, SchedulerBackend } from "../../src/machine/machine-state.types.ts";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { decideLocalChange, listLocalChanges, type LocalChangeAction } from "../../src/projection/local-change-actions.ts";
import type { TargetId } from "../../src/projection/model.ts";
import { nativePluginDigest } from "../../src/projection/native-plugin.ts";
import { canonicalJson, sha256Hex } from "../../src/profile/profile-codec.ts";
import { makePublication, type ProfileRevisionSigner } from "../../src/profile/publication.ts";
import { makeScheduleManager, type ScheduleManagerService } from "../../src/schedule/schedule-manager.ts";
import { SyncScheduleSchema, type SyncSchedule } from "../../src/schedule/schedule-manager.types.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import {
  defaultScheduledInvocation,
  FollowerSynchronizationConfiguration,
} from "../../src/synchronization/follower-sync-config.ts";
import {
  resolveAgentTasks,
  synchronizeFollower,
} from "../../src/synchronization/follower-orchestration.ts";
import { parseConfigDocument } from "../../src/synchronization/config-codec.ts";
import { followerConvergence } from "../../src/synchronization/run-status.ts";

/**
 * Follower orchestration in process: a Source publishes a real
 * `~/.canonfig/` through the real publication path, signed with its enrolled
 * key, and serves it over loopback HTTPS; each follower enrolls against that
 * server and syncs with its state at `<home>/.canonfig/state.sqlite`, so the
 * mirror lands in its own `~/.canonfig/`. Nothing is mocked; schedulers are
 * in-memory backends behind the real ScheduleManager, or a fixture service.
 */

const decode = Schema.decodeUnknownSync;
const roots: Array<string> = [];
const servers: Array<SourceServerHandle> = [];
const runtimes: Array<{ readonly dispose: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temporaryRoot = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), `canonfig-orchestration-${name}-`));
  roots.push(root);
  return root;
};

const write = (path: string, content: string, mode?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
};

const read = (path: string) => readFileSync(path, "utf8");

const profileId = decode(ProfileId)("workstation");

/** The Source's canonfig.jsonc: the one profile and Claude Code, plus `config`. */
const writeConfig = (folder: string, config: Readonly<Record<string, ConfigValue>> = {}) =>
  write(join(folder, "canonfig.jsonc"), `// The Source's folder\n${JSON.stringify({
    version: 1,
    profile: { id: profileId, name: "Workstation" },
    harnesses: ["claude-code"],
    ...config,
  }, undefined, 2)}\n`);

/** Author a Source folder: canonfig.jsonc plus `files`, relative to the folder. */
const authorFolder = (
  folder: string,
  config: Readonly<Record<string, ConfigValue>> = {},
  files: Readonly<Record<string, string>> = {},
) => {
  writeConfig(folder, config);
  for (const [path, content] of Object.entries(files)) write(join(folder, path), content);
};

/**
 * One machine under `root`: HOME at `root/home` and a PATH of `root/bin`
 * plus `path`, so nothing installed on the host running the tests is seen.
 */
const machineLayer = (
  root: string,
  options: { readonly path?: ReadonlyArray<string>; readonly schedulerBackend?: SchedulerBackend } = {},
) =>
  linuxMachineStateLayer({
    environment: [
      { name: "HOME", value: join(root, "home") },
      { name: "PATH", value: [join(root, "bin"), ...options.path ?? []].join(":") },
    ],
    credentialDirectory: join(root, "credentials"),
    schedulerBackend: options.schedulerBackend,
  });

interface SourceMachine {
  /** The Source's `~/.canonfig/`. */
  readonly folder: string;
  readonly server: SourceServerHandle;
  /** Run an effect against the Source's enrollment, machine and state. */
  readonly run: <Value, Error>(effect: Effect.Effect<Value, Error, MachineState | StateRepository>) => Promise<Value>;
  /** `canonfig source publish`: compile and sign the folder as it is now. */
  readonly publish: () => Promise<ProfileRevision>;
}

/** A Source under `root/source` with `author`'s folder published once and served. */
const startSource = async (root: string, author: (folder: string) => void): Promise<SourceMachine> => {
  const folder = join(root, "source", "home", ".canonfig");
  author(folder);
  const layer = Layer.merge(
    stateRepositoryLayer(join(folder, "state.sqlite")),
    machineLayer(join(root, "source")),
  );
  const runtime = ManagedRuntime.make(layer);
  runtimes.push(runtime);
  const run: SourceMachine["run"] = (effect) => runtime.runPromise(effect);
  const source = await run(Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.initializeSource()));
  // The signer `source publish` builds from the Source's enrolled signing key.
  const privateKey = createPrivateKey(Redacted.value(
    await run(Effect.flatMap(MachineState, (machine) => machine.loadCredential({ reference: source.signingKeyReference }))),
  ));
  const publicKey = createPublicKey(privateKey);
  const signer: ProfileRevisionSigner = {
    keyId: source.source.keyId,
    sign: (payload) => Effect.sync(() =>
      decode(SourceSignature)(`ed25519:${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`)
    ),
    verify: (payload, signature) => Effect.sync(() =>
      verify(null, Buffer.from(payload), publicKey, Buffer.from(signature.slice("ed25519:".length), "base64url"))
    ),
  };
  let minute = 0;
  const publish = () => {
    minute += 1;
    return run(Effect.flatMap(StateRepository, (repository) =>
      makePublication(signer, repository).publish({
        folder,
        reviewer: "reviewer@example.test",
        publishedAt: `2026-11-03T00:${String(minute).padStart(2, "0")}:00Z`,
      })
    ));
  };
  await publish();
  const server = await runtime.runPromise(startSourceServer().pipe(Effect.provide(layer)));
  servers.push(server);
  return { folder, server, run, publish };
};

interface FollowerOptions {
  readonly name: string;
  readonly groups?: ReadonlyArray<string>;
  /** Harnesses with a fake executable on the follower PATH. */
  readonly harnesses?: ReadonlyArray<TargetId>;
  /** More PATH entries after the follower's own `bin`. */
  readonly path?: ReadonlyArray<string>;
  readonly schedulerBackend?: SchedulerBackend;
  /** The ScheduleManager a sync reconciles through; true uses the real manager, none skips schedule reconciliation. */
  readonly schedules?: true | ScheduleManagerService;
  /** Follower-owned settings saved with the enrollment configuration. */
  readonly configuration?: Partial<FollowerSynchronizationConfiguration>;
}

/**
 * Enroll a follower under `root/<name>` against `source`'s server, then save
 * the configuration `follower enroll` records: the Source's one profile, the
 * state at `~/.canonfig/state.sqlite` and the cache beside it.
 */
const enroll = async (root: string, source: SourceMachine, options: FollowerOptions) => {
  const machineRoot = join(root, options.name.toLowerCase().replaceAll(" ", "-"));
  const home = join(machineRoot, "home");
  const bin = join(machineRoot, "bin");
  const folder = join(home, ".canonfig");
  const state = join(folder, "state.sqlite");
  // An empty folder authors nothing; enrolling refuses one that does.
  mkdirSync(folder, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const harness of options.harnesses ?? []) {
    write(join(bin, adapterFor(harness).descriptor.executables[0]!), "#!/bin/sh\nexit 0\n", 0o755);
  }
  const machine = machineLayer(machineRoot, { path: options.path, schedulerBackend: options.schedulerBackend });
  const invitation = await source.run(Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.createInvitation({
    endpoint: source.server.endpoint,
    expiresInMilliseconds: 60_000,
    groups: options.groups?.map((group) => decode(GroupName)(group)),
  })));
  const enrolled: FollowerEnrollment = await Effect.runPromise(
    enrollFollower({ invitation, followerName: options.name }).pipe(Effect.provide(machine)),
  );
  const repository = stateRepositoryLayer(state);
  const withRepository = <Value, Error>(effect: Effect.Effect<Value, Error, StateRepository>) =>
    Effect.runPromise(effect.pipe(Effect.provide(repository)));
  const follower = { ...enrolled.follower, credentialReference: enrolled.credentialReference };
  const configuration: FollowerSynchronizationConfiguration = {
    schemaVersion: 1,
    lifecycle: { _tag: "Active" },
    follower,
    profile: profileId,
    source: {
      endpoint: source.server.endpoint,
      tlsFingerprint: enrolled.tlsFingerprint,
      signingFingerprint: enrolled.source.publicKeyFingerprint,
    },
    credentialReference: enrolled.credentialReference,
    cacheDirectory: join(folder, "cache"),
    stateLocation: state,
    agentPolicy: "deterministic-only",
    scheduledInvocation: defaultScheduledInvocation,
    updatedAt: "2026-11-03T00:00:00Z",
    ...options.configuration,
  };
  /** Save the enrolled configuration with `overrides` (an undefined field is cleared). */
  const configure = (overrides: Partial<FollowerSynchronizationConfiguration> = {}) =>
    withRepository(Effect.gen(function*() {
      const stored = yield* StateRepository;
      const expectedConfiguration = yield* stored.getFollowerSynchronizationConfiguration();
      yield* stored.saveFollowerSynchronizationConfiguration({
        sourceIdentity: enrolled.source,
        expectedConfiguration,
        configuration: { ...configuration, ...overrides },
      });
    }));
  await configure();
  const application = Layer.merge(repository, machine);
  const scheduleOverride: ScheduleManagerService | null | undefined =
    options.schedules === undefined
      ? null
      : options.schedules === true
      ? undefined
      : options.schedules;
  const sync = (mode: "plan" | "apply") =>
    Effect.runPromise(
      synchronizeFollower(
        state,
        mode,
        { environment: () => undefined, noBackup: false },
        undefined,
        false,
        undefined,
        { scheduleManager: scheduleOverride },
      ).pipe(Effect.provide(application)),
    );
  // Only a plan-mode run carries `plan`.
  const plan = async () => {
    const planned = await sync("plan");
    if (!("plan" in planned)) throw new Error("sync --plan returned no plan");
    return planned;
  };
  return {
    home, bin, folder, state, machine, application, enrolled, follower,
    configure, withRepository, plan, apply: () => sync("apply"),
  };
};

/** The plan's action kinds for one resource. */
const kindsOf = (plan: { readonly actions: ReadonlyArray<{ readonly resource: string; readonly kind: string }> }, resource: string) =>
  plan.actions.filter((action) => action.resource === resource).map((action) => action.kind);

/**
 * A uv that keeps isort's installed version in `state`, as `uv tool list`
 * reports it, logs each call to `calls`, and installs the requested
 * `isort==<version>` when `honorsPin` (otherwise it exits 0 and changes nothing).
 */
const versionKeepingUv = (state: string, calls: string, honorsPin: boolean) => `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
if (args[0] === "tool" && args[1] === "list") {
  process.stdout.write("isort v" + fs.readFileSync(${JSON.stringify(state)}, "utf8") + "\\n- isort\\n");
} else if (args[0] === "python" && args[1] === "find") {
  process.stdout.write(process.execPath + "\\n");
} else if (args[0] === "venv") {
  fs.mkdirSync(args[1], { recursive: true });
} else if (args[0] === "pip") {
  if (args[1] === "freeze") process.stdout.write("isort==5.13.2\\n");
} else if (args[0] === "tool" && args[1] === "install") {
  const requested = args.find((arg) => arg.startsWith("isort=="));
  if (${String(honorsPin)}) fs.writeFileSync(${JSON.stringify(state)}, requested.slice("isort==".length));
} else {
  process.exit(42);
}
`;

/** Parse a mirror or projected JSON file as JSONC, the way Canonfig reads it. */
const readJson = (path: string) => parseConfigDocument("json", read(path));

const asJson = <Value>(value: Value) =>
  decode(Schema.MutableJson)(JSON.parse(JSON.stringify(value)));

describe("production follower orchestration", () => {
  it("hands one local skill to the Source for separate import and whole-profile reviews", async () => {
    const root = realpathSync(temporaryRoot("handoff"));
    const source = await startSource(root, (folder) => authorFolder(folder, {}, {
      "AGENTS.md": "Base instructions",
      "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy\n---\n",
    }));
    const follower = await enroll(root, source, { name: "Laptop", harnesses: ["claude-code"] });
    const revisions = () => source.run(Effect.flatMap(StateRepository, (repository) => repository.listRevisions()));
    const cliResult = async (machine: typeof source | typeof follower, args: string[], status = 0) => {
      let output = "";
      const writeOutput = (text: string) => { output += text; };
      const run = Effect.gen(function*() {
        const commands = yield* createRuntimeCommands({ statePath: join(machine.folder, "state.sqlite") });
        return yield* runCliWithCommands([...args, "--json"], {
          writeStdout: writeOutput, writeStderr: writeOutput, setExitCode: () => undefined,
        }, commands);
      });
      const code = "run" in machine ? await machine.run(run) : await Effect.runPromise(run.pipe(Effect.provide(machine.application)));
      expect(code, output).toBe(status);
      return JSON.parse(output);
    };
    const cli = async (...input: Parameters<typeof cliResult>) => (await cliResult(...input)).data;
    const path = join("skills", "release");
    const local = join(follower.folder, "local", path);
    const manifest = "---\nname: release\ndescription: Release\n---\nCheck first.\n";
    write(join(local, "SKILL.md"), manifest);
    write(join(local, "scripts", "run.sh"), "#!/bin/sh\nexit 0\n", 0o700);
    writeFileSync(join(local, "image.bin"), Buffer.from([255, 0, 100]));
    write(join(follower.folder, "local", "AGENTS.md"), "Private notes");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(read(join(follower.home, ".claude", path, "SKILL.md"))).toBe(manifest);
    const file = join(follower.home, "release.skill.json");
    const exported = await cli(follower, ["local", "skills", "export", "release", "--output", file]);
    expect(exported).toMatchObject({ comparison: "unavailable", scope: expect.stringContaining("This machine only") });
    expect(JSON.stringify(exported)).not.toContain("Check first.");
    const transfer = read(file);
    expect(JSON.parse(transfer).files).toContainEqual(expect.objectContaining({ path: "scripts/run.sh", executable: true }));
    expect(transfer).not.toContain("Private notes");
    expect(transfer).not.toContain("deploy");
    const importing = ["source", "import-skill", file];
    await cli(follower, importing, 2);
    const preview = await cli(source, importing);
    expect(preview).toMatchObject({ path: "skills/release", applied: false, conflict: null });
    expect(existsSync(join(source.folder, path))).toBe(false);
    const apply = [...importing, "--apply", "--reviewed-digest", String(preview?.reviewDigest)];
    for (const unsafe of ["../outside", "nested/../../outside", ".env", "C:/private", ".git/config", "skill.md"]) {
      write(file, transfer.replace("scripts/run.sh", unsafe));
      await cli(source, importing, 2);
    }
    expect(existsSync(join(source.folder, "skills", "outside"))).toBe(false);
    write(file, transfer.replace("Check first.", "Changed."));
    await cli(source, apply, 4);
    expect(existsSync(join(source.folder, path))).toBe(false);
    write(file, transfer);
    await cli(source, apply);
    expect(read(join(source.folder, path, "SKILL.md"))).toBe(manifest);
    expect(readFileSync(join(source.folder, path, "image.bin"))).toEqual(Buffer.from([255, 0, 100]));
    if (process.platform !== "win32") expect(lstatSync(join(source.folder, path, "scripts", "run.sh")).mode & 0o100).toBe(0o100);
    expect((await cli(source, importing)).conflict).toContain("already exists");
    await cli(source, apply, 4);
    expect(await revisions()).toHaveLength(1);

    const publication = () => cli(source, ["source", "preview"]);
    const publish = (digest: string, status = 0) => cli(source, ["source", "publish", "--reviewer", "Dana", "--reviewed-digest", digest], status);
    const before = await publication();
    write(join(source.folder, "AGENTS.md"), "Unrelated change");
    await publish(before.reviewDigest, 2);
    expect(await revisions()).toHaveLength(1);
    const reviewed = await publication();
    expect(reviewed).toMatchObject({ added: ["skills:release"], changed: ["instructions"], removed: [] });
    expect(JSON.stringify(reviewed)).not.toContain("Unrelated change");
    expect(JSON.stringify(reviewed)).not.toContain("Check first.");
    const published = await publish(reviewed.reviewDigest);
    expect(published.sequence).toBe(2);
    expect(await publication()).toMatchObject({ previousRevision: published.id, added: [], changed: [], removed: [] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const compare = () => cli(follower, ["local", "skills", "compare", "release"]);
    expect(await compare()).toMatchObject({ comparison: "matches", revision: published.id });
    const stored = join(follower.folder, "local", "changes", path);
    write(join(stored, "base", "SKILL.md"), manifest);
    write(join(stored, "edited", "SKILL.md"), manifest + "Older private edit.");
    expect(await listLocalChanges(follower.folder)).toContainEqual(expect.objectContaining({ item: "skills/release", state: "shadowed" }));
    expect(await cliResult(follower, ["local", "skills", "compare", "release"])).toMatchObject({
      data: { comparison: "shadowed", revision: published.id },
      next: [{ command: "canonfig local changes", mutates: false, why: expect.stringContaining("older edit") }],
    });
    const copy = join(follower.home, "second.skill.json");
    expect((await cli(follower, ["local", "skills", "export", "release", "--output", copy])).comparison).toBe("shadowed");
    expect(read(copy)).toBe(transfer);
    expect(read(join(stored, "edited", "SKILL.md"))).toBe(manifest + "Older private edit.");
    await cli(follower, ["local", "changes", "drop", "skills/release"]);
    expect((await compare()).comparison).toBe("matches");
    write(join(local, "SKILL.md"), manifest + "Edited.");
    expect((await compare()).comparison).toBe("different");
    write(join(follower.folder, path, "SKILL.md"), manifest + "Edited.");
    expect((await compare()).comparison).toBe("mirror-drift");
    expect(read(join(local, "SKILL.md"))).toBe(manifest + "Edited.");
  }, 60_000);

  it("keeps Shield ingestion and plugin exclusion local to an enrolled follower", async () => {
    const root = realpathSync(temporaryRoot("shield-local"));
    const declaration = { version: 1, variants: [{
      id: "linux", harness: "claude-code", platforms: ["linux"], directory: "package",
    }] } as const;
    const payload = [
      { path: "package/.claude-plugin/plugin.json", content: new TextEncoder().encode('{"name":"native-proof"}'), executable: false },
      { path: "package/skills/native/SKILL.md", content: new TextEncoder().encode("---\nname: native\ndescription: Native skill\n---\nUse the native command.\n"), executable: false },
    ];
    const manifest = JSON.stringify({ ...declaration, review: { reviewer: "fixture", digest: nativePluginDigest(declaration, payload) } });
    const source = await startSource(root, (folder) => authorFolder(folder, {}, {
      "plugins/native-proof/plugin.jsonc": manifest,
      ...Object.fromEntries(payload.map((file) => [`plugins/native-proof/${file.path}`, new TextDecoder().decode(file.content)])),
    }));
    const follower = await enroll(root, source, { name: "Shield follower", harnesses: ["claude-code"] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const projectedPlugin = join(follower.home, ".claude", "skills", "native-proof");
    expect(read(join(projectedPlugin, "skills", "native", "SKILL.md"))).toBe(new TextDecoder().decode(payload[1]!.content));
    const mirroredConfig = read(join(follower.folder, "canonfig.jsonc"));
    const foreign = "---\nname: local-proof\ndescription: Local skill\n---\nKeep this on the follower.\n";
    write(join(follower.folder, "local", "local.jsonc"), JSON.stringify({
      shield: { enabled: true, hard: false }, exclusions: { plugins: ["native-proof"] },
    }));
    const before = await follower.plan();
    const pending = join(follower.home, ".claude", "skills", "local-proof", "SKILL.md");
    write(pending, foreign);
    const applyReviewed = (expectedPlanDigest: string, expectedFollower?: string) => Effect.runPromise(synchronizeFollower(follower.state, "apply",
      { environment: () => undefined, noBackup: false, expectedPlanDigest }, undefined, false, undefined, { scheduleManager: null, expectedFollower })
      .pipe(Effect.provide(follower.application)));
    await expect(applyReviewed(before.planDigest, "previous-enrollment")).rejects.toThrow("Follower enrollment changed");
    await expect(applyReviewed(before.planDigest)).rejects.toMatchObject({ _tag: "SynchronizationPlanChangedError" });
    expect(read(pending)).toBe(foreign);
    expect(existsSync(join(follower.folder, "local", "skills", "local-proof", "SKILL.md"))).toBe(false);

    const reviewed = await follower.plan();
    expect(reviewed.plan.actions).toContainEqual(expect.objectContaining({
      kind: "mirror-directory",
      detail: expect.objectContaining({
        target: join(follower.home, ".claude", "skills"), adds: expect.arrayContaining(["local-proof/SKILL.md"]),
      }),
    }));
    expect(read(pending)).toBe(foreign);
    expect((await applyReviewed(reviewed.planDigest)).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(projectedPlugin)).toBe(false);
    expect(read(join(follower.folder, "plugins", "native-proof", "plugin.jsonc"))).toBe(manifest);
    expect(read(join(follower.folder, "canonfig.jsonc"))).toBe(mirroredConfig);
    expect(read(join(follower.folder, "local", "skills", "local-proof", "SKILL.md"))).toBe(foreign);
    expect(read(join(follower.home, ".claude", "skills", "local-proof", "SKILL.md"))).toBe(foreign);
    expect(existsSync(join(follower.folder, "skills", "local-proof"))).toBe(false);
    expect(existsSync(join(source.folder, "skills", "local-proof"))).toBe(false);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
  });

  describe("local changes", () => {
    const skill = (...lines: ReadonlyArray<string>) => `---\nname: review\ndescription: Review code\n---\n${lines.join("\n")}\n`;
    const lines = ["Read the diff.", "", "Run the tests.", "", "Write the summary."];
    const instructions = "# Rules\n\nUse short words.\n\nAsk before a release.\n";
    const local = JSON.stringify({ shield: { enabled: true, hard: false } });

    /** A converged Follower with Shield on, for two harnesses that read the same skill and instructions. */
    const start = async (name: string, config: Readonly<Record<string, ConfigValue>> = {}) => {
      const root = realpathSync(temporaryRoot(name));
      const source = await startSource(root, (folder) => authorFolder(folder, { harnesses: ["claude-code", "codex"], ...config }, {
        "AGENTS.md": instructions, "skills/review/SKILL.md": skill(...lines), "skills/review/notes.md": "One\n",
      }));
      const follower = await enroll(root, source, { name: "Editing follower", harnesses: ["claude-code", "codex"] });
      write(join(follower.folder, "local", "local.jsonc"), local);
      const converge = async () => {
        const result = await follower.apply();
        expect(result.outcome).toMatchObject({ outcome: "Converged" });
        return (result.diagnostics ?? []).map(({ code }) => code).filter((code) => code.startsWith("LOCAL_CHANGE"));
      };
      await converge();
      const update = async (path: string, content: string) => {
        write(join(source.folder, path), content);
        await source.publish();
      };
      const decide = (action: LocalChangeAction, item: string) => Effect.runPromise(
        decideLocalChange({ folder: follower.folder, statePath: follower.state, scope: "local" }, action, item).pipe(Effect.provide(follower.application)));
      return {
        source, follower, converge, update, decide,
        claudeSkill: join(follower.home, ".claude", "skills", "review", "SKILL.md"),
        sharedSkill: join(follower.home, ".agents", "skills", "review", "SKILL.md"),
        claude: join(follower.home, ".claude", "CLAUDE.md"),
        codex: join(follower.home, ".codex", "AGENTS.md"),
        stored: join(follower.folder, "local", "changes"),
      };
    };

    it("shows saved local instructions as pending before the first authorized mirror", async () => {
      const root = realpathSync(temporaryRoot("first-delivery"));
      const source = await startSource(root, folder => authorFolder(folder, { local: { appendLocal: ["instructions"] } }));
      const follower = await enroll(root, source, { name: "New follower", harnesses: ["claude-code"] });
      write(join(follower.folder, "local/AGENTS.md"), "Use this laptop.\n");
      const changes = () => Effect.runPromise(runShield(follower.state, { action: "changes" }).pipe(Effect.provide(follower.application)));
      expect(await changes()).toMatchObject({ delivery: [{ item: "AGENTS.md", state: "pending" }] });
      expect(existsSync(join(follower.home, ".claude/CLAUDE.md"))).toBe(false);
      expect(await follower.apply()).toMatchObject({ delivery: [{ item: "AGENTS.md", state: "delivered" }] });
    });

    it("counts only selected categories and installed owners for local delivery", async () => {
      const root = realpathSync(temporaryRoot("delivery-targets"));
      const source = await startSource(root, folder => authorFolder(folder, {
        harnesses: ["claude-code", "codex", "amp"],
        surfaces: { "claude-code": ["skills"], codex: ["rules", "commands"], amp: ["skills"] },
      }, {
        "rules/review.md": "Review changes.\n",
        "commands/review.md": "---\ndescription: Review a change\n---\nReview the diff.\n",
      }));
      const follower = await enroll(root, source, { name: "Selective follower", harnesses: ["claude-code", "codex"] });
      write(join(follower.folder, "local/AGENTS.md"), instructions);
      write(join(follower.folder, "local/skills/review/SKILL.md"), skill(...lines));
      const changes = () => Effect.runPromise(runShield(follower.state, { action: "changes" }).pipe(Effect.provide(follower.application)));
      const delivery = [
        { item: "AGENTS.md", state: "pending", reason: "No installed harness is selected for this item." },
        { item: "skills/review", state: "delivered" },
      ];
      const applied = await follower.apply();
      expect(read(join(follower.home, ".codex/AGENTS.md"))).toContain("review.md");
      expect(read(join(follower.home, ".claude/skills/review/SKILL.md"))).toBe(skill(...lines));
      const shared = join(follower.home, ".agents/skills");
      expect(readdirSync(shared)).toEqual(["command-review"]);
      expect(applied).toMatchObject({ outcome: { outcome: "Converged" }, delivery });
      expect(await changes()).toMatchObject({ delivery });

      // Amp now requests authored skills on the directory that held only Codex commands.
      write(join(follower.bin, "amp"), "#!/bin/sh\nexit 0\n", 0o755);
      expect(await changes()).toMatchObject({ delivery: [delivery[0], { item: "skills/review", state: "pending" }] });
      expect(await follower.apply()).toMatchObject({ delivery });
      expect(read(join(shared, "review/SKILL.md"))).toBe(skill(...lines));
    });

    it("keeps intact local skills delivered during a sibling's interrupted update", async () => {
      const { follower, converge } = await start("delivery-checkpoint");
      for (const name of ["mine", "mine-two"]) {
        write(join(follower.folder, "local/skills", name, "SKILL.md"), skill("Local only.").replace("name: review", "name: " + name));
      }
      await converge();
      const changes = () => Effect.runPromise(runShield(follower.state, { action: "changes" }).pipe(Effect.provide(follower.application)));
      const checkpoint = (path: string) => follower.withRepository(Effect.gen(function*() {
        const repository = yield* StateRepository;
        const records = yield* repository.loadAppliedResources(follower.follower.id);
        const shared = records.find(record => record.target === join(follower.home, ".agents/skills"));
        if (shared?.ownership !== "DirectoryEntries") throw new Error("Missing shared skill ownership");
        // A deletion was journaled but the process stopped before touching the files.
        yield* repository.replaceAppliedResource(follower.follower.id, { ...shared, pendingEntry: { kind: "entry", path } });
      }));
      for (const path of ["mine/SKILL.md", "mine"]) {
        await checkpoint(path);
        expect(await changes()).toMatchObject({ delivery: [
          { item: "skills/mine", state: "pending" },
          { item: "skills/mine-two", state: "delivered" },
        ] });
      }
      await converge();
      expect(await changes()).toMatchObject({ delivery: [
        { item: "skills/mine", state: "delivered" },
        { item: "skills/mine-two", state: "delivered" },
      ] });
    });

    it("reports local delivery only after authorized sync, independently of other held items", async () => {
      const { follower, source, claudeSkill, codex } = await start("delivery", { local: { appendLocal: ["instructions", "skills"] } });
      const changes = () => Effect.runPromise(runShield(follower.state, { action: "changes" }).pipe(Effect.provide(follower.application)));
      const localSkill = join(follower.folder, "local/skills/mine/SKILL.md");
      const manifest = skill("Local only.").replace("name: review", "name: mine");
      const shared = join(follower.home, ".agents/skills/mine/SKILL.md");
      const pending = [
        { item: "AGENTS.md", state: "pending" },
        { item: "skills/mine", state: "pending" },
      ];
      write(localSkill, manifest);
      write(join(follower.folder, "local/AGENTS.md"), "Use this laptop.\n");
      write(claudeSkill, "Invalid skill.\n");
      const offline = synchronizeFollower(follower.state, "apply", { environment: () => undefined }, undefined, false, "https://127.0.0.1:1");
      await expect(Effect.runPromise(offline.pipe(Effect.provide(follower.application)))).rejects.toThrow();
      expect(await changes()).toMatchObject({ delivery: pending });
      expect(read(localSkill)).toBe(manifest);
      expect(existsSync(shared)).toBe(false);
      expect(read(codex)).not.toContain("Use this laptop.");

      await follower.plan();
      expect(await changes()).toMatchObject({ delivery: pending });
      const delivered = pending.map(({ item }) => ({ item, state: "delivered" }));
      expect(await follower.apply()).toMatchObject({ outcome: { outcome: "FollowerDrift" }, delivery: delivered });
      expect(read(shared)).toBe(manifest);
      expect(read(codex)).toContain("Use this laptop.");
      expect(await changes()).toMatchObject({ delivery: delivered });
      write(join(dirname(localSkill), "notes.txt"), "A second edit.");
      await source.run(Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.revokeFollower(follower.follower.id)));
      await expect(follower.apply()).rejects.toMatchObject({ _tag: "RevokedFollowerCredentialError" });
      expect(await changes()).toMatchObject({ delivery: [delivered[0], pending[1]] });
      expect(existsSync(join(dirname(shared), "notes.txt"))).toBe(false);
    });

    it("keeps an edited skill, gives it to every harness and merges later updates into it", async () => {
      const { follower, converge, update, claudeSkill, sharedSkill, stored } = await start("edit");
      const edited = skill("Read the diff twice.", ...lines.slice(1));
      write(claudeSkill, edited);
      write(join(dirname(claudeSkill), "extra.md"), "Mine\n");
      // A plan names the change and stores nothing.
      const planned = await follower.plan();
      expect(planned.diagnostics?.map(({ code }) => code)).toContain("LOCAL_CHANGE_STORED");
      expect(existsSync(stored)).toBe(false);

      expect(await converge()).toEqual(["LOCAL_CHANGE", "LOCAL_CHANGE_STORED"]);
      expect(read(sharedSkill)).toBe(edited);
      expect(read(join(dirname(sharedSkill), "extra.md"))).toBe("Mine\n");
      // The mirror still holds what the Source published.
      expect(read(join(follower.folder, "skills", "review", "SKILL.md"))).toBe(skill(...lines));
      expect(kindsOf((await follower.plan()).plan, "harness:claude-code:skills")).toEqual(["no-op"]);

      await update("skills/review/SKILL.md", skill(...lines.slice(0, 4), "Write a short summary."));
      expect(await converge()).toEqual(["LOCAL_CHANGE"]);
      const merged = skill("Read the diff twice.", ...lines.slice(1, 4), "Write a short summary.");
      expect(read(claudeSkill)).toBe(merged);
      expect(read(sharedSkill)).toBe(merged);

      // The Source takes the change over, so there is nothing left to keep.
      await update("skills/review/SKILL.md", merged);
      await update("skills/review/extra.md", "Mine\n");
      await converge();
      expect(existsSync(join(stored, "skills", "review", "edited", "SKILL.md"))).toBe(false);
    });

    it("keeps a newer version an installer links into a harness over the published one", async () => {
      const { converge, update, claudeSkill, sharedSkill } = await start("linked");
      const newer = skill("Read the diff twice.", ...lines.slice(1));
      write(sharedSkill, newer);
      rmSync(dirname(claudeSkill), { recursive: true });
      symlinkSync(dirname(sharedSkill), dirname(claudeSkill), "dir");
      expect(await converge()).toEqual(["LOCAL_CHANGE", "LOCAL_CHANGE_STORED"]);
      expect(lstatSync(dirname(claudeSkill)).isSymbolicLink()).toBe(false);
      expect(read(claudeSkill)).toBe(newer);
      await update("skills/review/SKILL.md", skill(...lines.slice(0, 4), "Write a short summary."));
      await converge();
      expect(read(claudeSkill)).toBe(skill("Read the diff twice.", ...lines.slice(1, 4), "Write a short summary."));
    });

    it("merges an update that arrives together with the edit", async () => {
      const { converge, update, claudeSkill } = await start("together");
      write(claudeSkill, skill("Read the diff twice.", ...lines.slice(1)));
      await update("skills/review/SKILL.md", skill(...lines.slice(0, 4), "Write a short summary."));
      await converge();
      expect(read(claudeSkill)).toBe(skill("Read the diff twice.", ...lines.slice(1, 4), "Write a short summary."));
    });

    it("keeps this machine's version of a skill the Source changed in the same place, and syncs the rest", async () => {
      const { follower, converge, update, decide, claudeSkill, claude } = await start("conflict");
      const mine = skill("Read the diff twice.", ...lines.slice(1));
      write(claudeSkill, mine);
      await update("skills/review/SKILL.md", skill("Skim the diff.", ...lines.slice(1)));
      await update("AGENTS.md", `${instructions}\nNew rule.\n`);
      expect(await converge()).toEqual(["LOCAL_CHANGE_CONFLICT", "LOCAL_CHANGE_STORED"]);
      expect(read(claudeSkill)).toBe(mine);
      expect(read(claude)).toContain("New rule.");
      // Another edit does not settle the conflict by itself.
      const again = skill("Read the diff three times.", ...lines.slice(1));
      write(claudeSkill, again);
      expect(await converge()).toContain("LOCAL_CHANGE_CONFLICT");
      expect(read(claudeSkill)).toBe(again);

      // Keeping it settles the conflict, and later updates merge again.
      const [listed] = await listLocalChanges(follower.folder);
      expect(listed).toMatchObject({ item: "skills/review", state: "conflict", conflicts: ["SKILL.md"] });
      expect(listed!.difference).toBe("SKILL.md\n-Skim the diff.\n+Read the diff three times.");
      await decide("keep", "skills/review");
      await update("skills/review/SKILL.md", skill("Skim the diff.", ...lines.slice(1, 4), "Write a short summary."));
      expect(await converge()).toEqual(["LOCAL_CHANGE"]);
      expect(read(claudeSkill)).toBe(skill("Read the diff three times.", ...lines.slice(1, 4), "Write a short summary."));
    });

    it("drops a change, or turns it into a copy that gets no more updates", async () => {
      const { converge, update, decide, follower, claudeSkill, claude } = await start("decide");
      write(claudeSkill, skill("Read the diff twice.", ...lines.slice(1)));
      write(claude, read(claude).replace("Use short words.", "Use very short words."));
      await converge();
      await decide("drop", "instructions");
      await expect(decide("drop", "instructions")).rejects.toThrow("no local change to instructions");
      await expect(decide("detach", "instructions")).rejects.toThrow("cannot be detached");
      await decide("detach", "skills/review");
      await update("skills/review/SKILL.md", skill("Skim the diff."));
      expect(await converge()).toEqual([]);
      expect(read(claude)).toContain("Use short words.");
      expect(read(claudeSkill)).toBe(skill("Read the diff twice.", ...lines.slice(1)));
      expect(await listLocalChanges(follower.folder)).toEqual([]);
    });

    it("removes a change the Source published while Shield is off", async () => {
      const { follower, converge, update, claudeSkill } = await start("landed-off");
      const mine = skill("Read the diff twice.", ...lines.slice(1));
      write(claudeSkill, mine);
      await converge();
      write(join(follower.folder, "local", "local.jsonc"), "{}");
      await update("skills/review/SKILL.md", mine);
      await converge();
      const next = skill("Skim the diff.", ...lines.slice(1));
      await update("skills/review/SKILL.md", next);
      expect(await converge()).toEqual([]);
      expect(read(claudeSkill)).toBe(next);
    });

    it("leaves an edit in an excluded harness where it is", async () => {
      const { follower, converge, claudeSkill, sharedSkill, claude, codex, stored } = await start("excluded");
      write(join(follower.folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { harnesses: ["claude-code"] } }));
      const mine = skill("Read the diff twice.", ...lines.slice(1));
      write(claudeSkill, mine);
      write(claude, `${read(claude)}\nOnly for Claude.\n`);
      await converge();
      expect(read(claudeSkill)).toBe(mine);
      expect(read(sharedSkill)).toBe(skill(...lines));
      expect(read(codex)).not.toContain("Only for Claude.");
      expect(existsSync(stored)).toBe(false);
    });

    it("refuses a decision made on an older version", async () => {
      const { follower, converge, claudeSkill } = await start("stale");
      const target = { folder: follower.folder, statePath: follower.state, scope: "local" as const };
      const drop = (digest: string) => Effect.runPromise(decideLocalChange(target, "drop", "skills/review", digest).pipe(Effect.provide(follower.application)));
      write(claudeSkill, skill("Read the diff twice.", ...lines.slice(1)));
      await converge();
      const [seen] = await listLocalChanges(follower.folder);
      write(claudeSkill, skill("Read the diff three times.", ...lines.slice(1)));
      await converge();
      await expect(drop(seen!.digest)).rejects.toThrow("changed since you opened it");
      const [current] = await listLocalChanges(follower.folder);
      await drop(current!.digest);
      expect(await listLocalChanges(follower.folder)).toEqual([]);
    });

    it("keeps an edited skill that the Source stopped publishing", async () => {
      const { source, converge, decide, claudeSkill, sharedSkill } = await start("removed");
      const mine = skill("Read the diff twice.", ...lines.slice(1));
      write(claudeSkill, mine);
      rmSync(join(source.folder, "skills", "review"), { recursive: true });
      await source.publish();
      expect(await converge()).toContain("LOCAL_CHANGE_CONFLICT");
      expect(read(sharedSkill)).toBe(mine);
      await expect(decide("keep", "skills/review")).rejects.toThrow("no longer publishes");
      await decide("drop", "skills/review");
      await converge();
      expect(existsSync(claudeSkill)).toBe(false);
    });

    it("keeps a second edit made after a sync stored the first one but could not finish", async () => {
      const { follower, converge, claudeSkill, claude } = await start("retry");
      write(claudeSkill, skill("Read the diff twice.", ...lines.slice(1)));
      // Generated text is not this machine's to change, so this file is held.
      const rendered = read(claude);
      write(claude, rendered.replace("## Canonfig Shield", "## Something else"));
      expect((await follower.apply()).outcome).toMatchObject({ outcome: "FollowerDrift" });
      const second = skill("Read the diff three times.", ...lines.slice(1));
      write(claudeSkill, second);
      write(claude, rendered);
      await converge();
      expect(read(claudeSkill)).toBe(second);
    });

    it("holds harness copies that disagree", async () => {
      const { follower, converge, claudeSkill, sharedSkill } = await start("disagree");
      write(claudeSkill, skill("Read the diff twice.", ...lines.slice(1)));
      write(sharedSkill, skill(...lines.slice(0, 4), "Write a short summary."));
      await converge();
      const both = skill("Read the diff twice.", ...lines.slice(1, 4), "Write a short summary.");
      expect(read(sharedSkill)).toBe(both);
      write(claudeSkill, both.replace("twice", "three times"));
      write(sharedSkill, both.replace("twice", "once"));
      expect((await follower.apply()).outcome).toMatchObject({ outcome: "FollowerDrift" });
      expect(read(claudeSkill)).toContain("three times");
      expect(read(sharedSkill)).toContain("once");
    });

    it("writes an edit to this machine's own skill into that skill", async () => {
      const { follower, converge, claudeSkill, sharedSkill, stored } = await start("own-copy");
      const own = join(follower.folder, "local", "skills", "review", "SKILL.md");
      write(own, skill("Mine."));
      await converge();
      write(claudeSkill, skill("Mine, edited."));
      await converge();
      expect(read(own)).toBe(skill("Mine, edited."));
      expect(read(sharedSkill)).toBe(skill("Mine, edited."));
      expect(existsSync(stored)).toBe(false);
    });

    it.each([{ config: {} }, { config: { local: { appendLocal: ["instructions"] } } }])("keeps edits to the global instructions ($config)", async ({ config }) => {
      const { follower, converge, update, claude, codex, stored } = await start("instructions", config);
      write(claude, read(claude).replace("Use short words.", "Use very short words."));
      await converge();
      expect(read(codex)).toContain("Use very short words.");
      expect(read(join(stored, "instructions", "edited", "AGENTS.md"))).toBe(instructions.replace("short", "very short"));
      await update("AGENTS.md", instructions.replace("a release", "any release"));
      await converge();
      expect(read(claude)).toContain("Use very short words.\n\nAsk before any release.\n");
      expect(read(codex)).toContain("Use very short words.\n\nAsk before any release.\n");
      expect(existsSync(join(follower.folder, "local", "AGENTS.md"))).toBe(false);
    });

    it("moves text added after the instructions into this machine's own", async () => {
      const { follower, converge, claude, codex, stored } = await start("added");
      const own = join(follower.folder, "local", "AGENTS.md");
      write(claude, `${read(claude)}\n- This machine has no GPU.\n`);
      write(codex, `${read(codex)}\n- Port 80 is taken.\n`);
      await converge();
      expect(read(own)).toBe("- This machine has no GPU.\n\n- Port 80 is taken.\n");
      expect(read(claude).split("no GPU")).toHaveLength(2);
      expect(read(codex)).toBe(read(claude));
      expect(existsSync(stored)).toBe(false);
      write(claude, read(claude).replace("no GPU", "one GPU"));
      await converge();
      expect(read(own)).toContain("one GPU");
    });
  });

  it("observes the installed tool independently of its verifier runtime without running commands", async () => {
    const root = temporaryRoot("tool-observation");
    const followerHome = join(root, "tool-follower", "home");
    const entry = join(followerHome, "tool-entry.js");
    const verifierMarker = join(root, "verifier-ran");
    const commandVerification = {
      method: "command",
      command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(verifierMarker)}, 'ran')`],
    };
    const cases = [
      { id: "missing-entry", executable: join(followerHome, "missing.js"), verify: commandVerification, expected: "install-tool" },
      { id: "present-entry", executable: entry, verify: commandVerification, expected: "no-op" },
      { id: "missing-command", executable: "missing-tool", verify: commandVerification, expected: "install-tool" },
      { id: "present-command", executable: "installed-tool", verify: commandVerification, expected: "no-op" },
      { id: "explicit-executable", executable: "logical-target", verify: { method: "executable-present", executable: "installed-tool" }, expected: "no-op" },
    ] as const;
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: Object.fromEntries(cases.map(({ id, executable, verify: toolVerify }) => [id, {
        executable,
        recipes: [{ platform: "linux", method: "npm", package: id, version: "1.0.0" }],
        verify: toolVerify,
      }])),
    }));
    const follower = await enroll(root, source, { name: "Tool follower" });
    await writeFile(entry, "export {};\n");
    write(join(follower.bin, "installed-tool"), "#!/bin/sh\nexit 0\n", 0o700);

    const planned = await follower.plan();
    for (const testCase of cases) {
      expect(kindsOf(planned.plan, `tools:${testCase.id}`), testCase.id).toEqual([testCase.expected]);
    }
    await expect(readFile(verifierMarker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(followerHome, "missing.js"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { installerHonorsPin: true, outcome: "Converged" },
    { installerHonorsPin: false, outcome: "Failed" },
  ])("reinstalls a present uv tool at its new exact pin and checks the installed version (installer honors pin: $installerHonorsPin)", async ({ installerHonorsPin, outcome }) => {
    const root = temporaryRoot("tool-pin");
    const state = join(root, "installed-version");
    const calls = join(root, "uv-calls");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: { isort: { executable: "isort", recipes: [{ platform: "linux", method: "uv", package: "isort", version: "5.13.2", versionPolicy: "exact" }] } },
    }));
    const follower = await enroll(root, source, { name: "Pin follower" });
    // The tool installed by an earlier revision that pinned 6.0.1.
    write(join(follower.home, ".local", "bin", "isort"), "#!/bin/sh\nexit 0\n", 0o755);
    await writeFile(state, "6.0.1");
    write(join(follower.bin, "uv"), versionKeepingUv(state, calls, installerHonorsPin), 0o755);

    const planned = await follower.plan();
    expect(planned.plan.actions.filter((action) => action.resource === "tools:isort")).toEqual([
      expect.objectContaining({
        kind: "install-tool",
        detail: expect.objectContaining({ version: "5.13.2", replaces: "6.0.1" }),
      }),
    ]);
    // Planning only listed the installed tools.
    expect((await readFile(calls, "utf8")).trim().split("\n").every((call) => call.startsWith("tool list"))).toBe(true);

    const applied = await follower.apply();
    expect(applied.outcome).toMatchObject({ outcome });
    if (installerHonorsPin) {
      expect(await readFile(state, "utf8")).toBe("5.13.2");
      expect(kindsOf((await follower.plan()).plan, "tools:isort")).toEqual(["no-op"]);
    } else {
      expect(applied.outcome).toMatchObject({
        reason: expect.stringContaining("reports isort 6.0.1 installed, not the pinned 5.13.2"),
      });
    }
  });

  it.each([
    { installed: "6.0.1", expected: "no-op", after: "6.0.1" },
    { installed: "5.0.0", expected: "install-tool", after: "5.13.2" },
  ])("keeps a newer uv tool and upgrades an older one under the default at-least pin (installed $installed)", async ({ installed, expected, after }) => {
    const root = temporaryRoot("tool-at-least");
    const state = join(root, "installed-version");
    const calls = join(root, "uv-calls");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: { isort: { executable: "isort", recipes: [{ platform: "linux", method: "uv", package: "isort", version: "5.13.2" }] } },
    }));
    const follower = await enroll(root, source, { name: "At-least follower" });
    write(join(follower.home, ".local", "bin", "isort"), "#!/bin/sh\nexit 0\n", 0o755);
    await writeFile(state, installed);
    write(join(follower.bin, "uv"), versionKeepingUv(state, calls, true), 0o755);

    const planned = (await follower.plan()).plan.actions.filter((action) => action.resource === "tools:isort");
    expect(planned).toEqual([expected === "no-op"
      ? expect.objectContaining({
        kind: "no-op",
        detail: { kind: "no-op", keptNewerThan: "5.13.2", versionNotice: expect.stringContaining("Keeps isort 6.0.1, which is newer than the pinned 5.13.2") },
      })
      : expect.objectContaining({ kind: "install-tool", detail: expect.objectContaining({ version: "5.13.2", replaces: installed }) })]);

    const applied = await follower.apply();
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(await readFile(state, "utf8")).toBe(after);
    const installs = (await readFile(calls, "utf8")).split("\n").filter((call) => call.startsWith("tool install"));
    expect(installs).toHaveLength(expected === "no-op" ? 0 : 1);
  });

  it("explains a kept newer tool's failed assertion in CLI, JSON and scheduled runs", async () => {
    const root = temporaryRoot("tool-assertion");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: { isort: {
        executable: "isort",
        recipes: [{ platform: "linux", method: "uv", package: "isort", version: "5.13.2" }],
        verify: { method: "command", command: ["isort", "--version"], expectContains: "5.13.2" },
      } },
    }));
    const follower = await enroll(root, source, { name: "Assertion follower" });
    const state = join(root, "installed-version");
    write(state, "6.0.1");
    write(join(follower.bin, "uv"), versionKeepingUv(state, join(root, "uv-calls"), true), 0o755);
    const tool = join(follower.home, ".local", "bin", "isort");
    write(tool, "#!/bin/sh\necho 'isort 6.0.1 private-stdout'\necho private-stderr >&2\n", 0o755);

    const apply = (...flags: string[]) => Effect.runPromise(Effect.gen(function*() {
      const commands = yield* createRuntimeCommands({ statePath: follower.state });
      const output: string[] = [];
      const exit = yield* runCliWithCommands(["sync", "--apply", ...flags], {
        writeStdout: (text) => output.push(text), writeStderr: (text) => output.push(text), setExitCode: () => {},
      }, commands);
      expect(exit).toBe(CliExitCode.verificationOrApplyFailure);
      expect(output.join("")).not.toContain("private-");
      return output.join("");
    }).pipe(Effect.provide(follower.application)));

    const reason = /tools:isort.*exited with code 0.*expected text.*newer version.*verify\.expectContains.*Source/u;
    expect(await apply()).toMatch(reason);
    expect(JSON.parse(await apply("--scheduled", "--json")).data.outcome.reason).toMatch(reason);
    const fires = await follower.withRepository(Effect.flatMap(StateRepository, (repository) => repository.listScheduledInvocations()));
    expect(fires).toMatchObject([{ _tag: "Failed", reason: expect.stringMatching(reason) }]);
    expect(JSON.stringify(fires)).not.toContain("private-");

    write(tool, "#!/bin/sh\necho private-stderr >&2\nexit 23\n", 0o755);
    const failure = await apply();
    expect(failure).toContain("exited with code 23");
    expect(failure).not.toContain("verify.expectContains");
  });

  // A profile's `agentInstall.paths` is written once for every follower, so it
  // uses `~`. The follower's `--allow-path` reaches Canonfig already expanded
  // by the shell. Both have to mean the same directory, or the agent is
  // refused a path the profile and the operator both allowed.
  it("lets a bounded agent install into a `~` agentInstall path the harness allows by its absolute path", async () => {
    const root = temporaryRoot("agent-home-path");
    const machineRoot = join(root, "agent-follower");
    const vendor = join(machineRoot, "vendor");
    const localBin = join(machineRoot, "home", ".local", "bin");
    const installed = join(localBin, "agent-tool");
    // A copy that installs itself. Only the harness PATH reaches it, so the
    // follower observes the tool as absent and plans an Agent Task; the task
    // may run only the tool itself.
    write(
      join(vendor, "agent-tool"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agent-tool 1.0"; exit 0; fi\ncp "$0" ${JSON.stringify(installed)}\nchmod 755 ${JSON.stringify(installed)}\n`,
      0o755,
    );
    mkdirSync(localBin, { recursive: true });
    const agent = join(machineRoot, "agent");
    write(agent, `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify({
      summary: "Install agent-tool into ~/.local/bin",
      actions: [{
        kind: "process",
        executable: "agent-tool",
        arguments: ["install"],
        paths: [installed],
        origins: [],
        capabilities: [],
      }],
    }))}));
`, 0o755);
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: {
        "agent-tool": {
          executable: "agent-tool",
          recipes: [],
          agentInstall: { paths: ["~/.local/bin"], origins: ["https://packages.example.test"] },
        },
      },
    }));
    const follower = await enroll(root, source, {
      name: "Agent follower",
      // The operator's PATH holds ~/.local/bin, so the follower's own check
      // finds the tool once the agent has installed it there.
      path: [localBin],
      configuration: {
        agentPolicy: "agent-apply",
        agentHarness: {
          kind: "custom",
          executable: agent,
          environment: [{ name: "PATH", value: `${vendor}:/usr/bin:/bin` }],
          maximumInputBytes: 65_536,
          // What `--allow-path ~/.local/bin` stores after the shell expands it.
          allowedPaths: [localBin],
          allowedExecutables: ["agent-tool"],
          executableAuthorizations: [{ executable: "agent-tool", behavior: "leaf" }],
          allowedOrigins: ["https://packages.example.test"],
          allowedCapabilities: [],
        },
      },
    });

    const planned = await follower.plan();
    expect(planned.agentResolutions).toEqual([
      expect.objectContaining({ outcome: "proposed", task: expect.objectContaining({ allowedPaths: [localBin] }) }),
    ]);

    const applied = await follower.apply();
    expect(applied.outcome, JSON.stringify(applied.outcome)).toMatchObject({ outcome: "Converged" });
    expect(await readFile(installed, "utf8")).toContain("agent-tool 1.0");
  });

  // A folder item's resource id names its path, so renaming a rule retires
  // one mirror item and adds another while the projected rules directory
  // keeps one owner. Canonfig owns that whole directory surface; an unowned
  // file beside it, in the harness root, stays.
  it.each(["rename", "same-content rename", "deleted file", "local edit"] as const)("hands a renamed rule's mirror and projection over: %s", async (change) => {
    const root = temporaryRoot("handover");
    const source = await startSource(root, (folder) => authorFolder(folder, {}, { "rules/old.md": "Source one\n" }));
    const follower = await enroll(root, source, { name: "Rule follower", harnesses: ["claude-code"] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const mirrorOld = join(follower.folder, "rules", "old.md");
    const mirrorNew = join(follower.folder, "rules", "new.md");
    const projectedOld = join(follower.home, ".claude", "rules", "old.md");
    const projectedNew = join(follower.home, ".claude", "rules", "new.md");
    const unowned = join(follower.home, ".claude", "notes.md");
    expect(read(mirrorOld)).toBe("Source one\n");
    expect(read(projectedOld)).toContain("Source one");
    write(unowned, "Unowned local notes\n");

    if (change === "local edit") write(mirrorOld, "Local edit\n");
    if (change === "deleted file") {
      // A deleted mirror file is restored from the revision it came from.
      rmSync(mirrorOld);
      const restored = await follower.apply();
      expect(restored.outcome, JSON.stringify(restored.outcome)).toMatchObject({ outcome: "Converged" });
      expect(read(mirrorOld)).toBe("Source one\n");
      rmSync(mirrorOld);
    }
    const nextContent = change === "same-content rename" ? "Source one\n" : "Source two\n";
    rmSync(join(source.folder, "rules", "old.md"));
    write(join(source.folder, "rules", "new.md"), nextContent);
    await source.publish();

    const planned = await follower.plan();
    // Planning changes nothing.
    expect(existsSync(mirrorNew)).toBe(false);
    if (change === "deleted file") expect(existsSync(mirrorOld)).toBe(false);
    else expect(read(mirrorOld)).toBe(change === "local edit" ? "Local edit\n" : "Source one\n");
    // The renamed content is the blob the follower already holds.
    if (change === "same-content rename") expect(planned.downloadedBlobs).toBe(0);

    const applied = await follower.apply();
    if (change === "local edit") {
      // A retired mirror file that was edited here is released, not deleted:
      // the edit stays as this machine's own file and the run converges on
      // the renamed rule.
      expect(applied.outcome, JSON.stringify(applied.outcome)).toMatchObject({ outcome: "Converged" });
      expect(kindsOf(planned.plan, "rules:old")).toEqual([]);
      expect(read(mirrorOld)).toBe("Local edit\n");
      expect(read(mirrorNew)).toBe(nextContent);
      expect(read(projectedNew)).toContain(nextContent.trim());
      expect(existsSync(projectedOld)).toBe(false);
      expect(kindsOf((await follower.plan()).plan, "rules:old")).toEqual([]);
    } else {
      expect(kindsOf(planned.plan, "rules:old")).toEqual(["remove-resource"]);
      expect(kindsOf(planned.plan, "rules:new")).toEqual(["write-file"]);
      expect(applied.outcome, JSON.stringify(applied.outcome)).toMatchObject({ outcome: "Converged" });
      expect(read(mirrorNew)).toBe(nextContent);
      expect(existsSync(mirrorOld)).toBe(false);
      expect(read(projectedNew)).toContain(nextContent.trim());
      expect(existsSync(projectedOld)).toBe(false);
      const repeat = await follower.plan();
      expect(kindsOf(repeat.plan, "rules:new")).toEqual(["no-op"]);
      expect(kindsOf(repeat.plan, "rules:old")).toEqual([]);
    }
    expect(read(unowned)).toBe("Unowned local notes\n");
  });

  it("re-renders a follower-local schedule override's binding and keeps its cadence", async () => {
    const root = temporaryRoot("schedule-override");
    // The profile default differs from the override, so a reconciler that
    // reached for the inherited cadence would show up in the timer.
    const source = await startSource(root, (folder) => authorFolder(folder, { scheduleDefault: "daily@04:30" }));
    // An in-memory native scheduler: the real ScheduleManager renders and
    // compares against it, and the test can seed a job whose binding the
    // current renderer no longer produces.
    let installedJob: RenderedSchedulerJob | undefined;
    let installs = 0;
    const scheduler: SchedulerBackend = {
      inspect: (expected) => Effect.sync(() => ({
        installed: installedJob !== undefined, enabled: installedJob !== undefined,
        matches: installedJob?.service === expected.service && installedJob.schedule === expected.schedule,
      })),
      snapshot: (expected) => Effect.sync(() => installedJob === undefined
        ? { state: "absent" as const, platform: expected.platform, mechanism: expected.mechanism, serviceName: expected.serviceName }
        : {
          state: "present" as const, platform: expected.platform, mechanism: expected.mechanism, serviceName: expected.serviceName,
          enabled: true, servicePresent: true, schedulePresent: true, service: installedJob.service, schedule: installedJob.schedule,
        }),
      install: (definition) => Effect.sync(() => { installedJob = definition; installs += 1; }),
      start: () => Effect.die("unused"),
      remove: () => Effect.sync(() => { installedJob = undefined; }),
      restore: () => Effect.die("unused"),
    };
    const operatorSchedule: SyncSchedule = { kind: "weekly", weekdays: ["Mon"], localTime: "12:30" };
    const follower = await enroll(root, source, {
      name: "Schedule follower",
      schedulerBackend: scheduler,
      schedules: true,
      configuration: { scheduleOverride: { kind: "schedule", schedule: operatorSchedule } },
    });
    const withSchedules = <Value, Error>(effect: (manager: ScheduleManagerService) => Effect.Effect<Value, Error>) =>
      Effect.runPromise(Effect.flatMap(makeScheduleManager(), effect).pipe(Effect.provide(follower.machine)));
    // The job as an earlier renderer bound it: the operator's cadence, but a
    // binding the current renderer no longer produces. The stale executable
    // is a real probe-passing script: the set-time probe runs `<executable>
    // --version` under the unit PATH, so a non-existent path would (correctly)
    // refuse install instead of seeding the stale job (Microck/canonfig#132).
    const staleExecutable = join(follower.bin, "old-canonfig");
    write(staleExecutable, "#!/bin/sh\nexit 0\n", 0o755);
    await withSchedules((manager) => manager.install({ schedule: operatorSchedule, executable: staleExecutable }));
    const staleJob = installedJob!;
    const status = () => withSchedules((manager) => manager.status({ schedule: operatorSchedule }));
    const drifted = await status();
    expect(drifted.state).toBe("drifted");

    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    // Re-rendered to exactly the job `schedule status` was comparing against:
    // same timer as the operator's cadence, new binding.
    expect(installs).toBe(2);
    expect(installedJob).toEqual(drifted.definition);
    expect(installedJob!.schedule).toBe(staleJob.schedule);
    expect(installedJob!.service).not.toBe(staleJob.service);
    expect((await status()).state).toBe("current");
    const configuration = await follower.withRepository(Effect.flatMap(StateRepository, (repository) => repository.getFollowerSynchronizationConfiguration()));
    expect(configuration?.scheduleOverride).toEqual({ kind: "schedule", schedule: operatorSchedule });
    expect(configuration?.scheduleDefault).toEqual({ type: "daily", at: "04:30", timezone: "local" });

    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(installs).toBe(2);
  });

  it.skipIf(process.platform !== "linux")("checks a Nix-only tool before saving and syncs under the rendered timer PATH", async () => {
    const root = temporaryRoot("timer-tools");
    const artifact = readFileSync("/bin/sh");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      scheduleDefault: "daily@04:30",
      tools: {
        // The published executable is not a PATH dependency for a managed binary.
        artifact: {
          executable: "unused-artifact-alias",
          recipes: [{
            platform: "linux", method: "binary", package: "fixture-shell", version: "1.0.0", architecture: process.arch,
            source: { source: "https://example.test/releases/1.0.0/fixture-shell", integrity: `sha256-${createHash("sha256").update(artifact).digest("base64")}` },
          }],
          verify: { method: "command", command: ["fixture-shell", "-c", "exit 0"] },
        },
        image: {
          executable: "fixture-convert",
          recipes: [{ platform: "linux", method: "apt", package: "fixture-image", version: "1.0" }],
          verify: { method: "command", command: ["fixture-convert", "--version"] },
        },
        other: { executable: "unselected-tool", recipes: [{ platform: "linux", method: "source", package: "other", version: "1.0" }] },
      },
      groups: { restricted: ["tools/other"] },
    }));
    const profile = join(root, "nix", "home", ".nix-profile", "bin");
    const aptCalls = join(root, "apt-calls");
    const toolCalls = join(root, "tool-calls");
    const binary = join(root, "nix", "store", "image", "bin", "fixture-convert");
    write(binary, `#!/bin/sh\necho "$1" >> "${toolCalls}"\n`, 0o755);
    write(join(profile, "apt-get"), `#!/bin/sh\necho called >> "${aptCalls}"\nexit 1\n`, 0o755);
    symlinkSync(binary, join(profile, "fixture-convert"));
    let installed: RenderedSchedulerJob | undefined;
    const schedulerBackend: SchedulerBackend = {
      inspect: (job) => Effect.sync(() => ({
        installed: installed !== undefined, enabled: installed !== undefined,
        matches: installed?.service === job.service && installed.schedule === job.schedule,
      })),
      install: (job) => Effect.sync(() => { installed = job; }),
      start: () => Effect.die("unused"),
      snapshot: () => Effect.die("unused"),
      restore: () => Effect.die("unused"),
      remove: () => Effect.die("unused"),
    };
    const follower = await enroll(root, source, { name: "Nix", path: [profile], schedulerBackend, schedules: true });
    mkdirSync(join(follower.home, ".local", "bin"), { recursive: true });
    writeFileSync(join(follower.home, ".local", "bin", "fixture-shell"), artifact, { mode: 0o700 });
    const first = await follower.apply();
    expect(first.outcome, JSON.stringify(first.outcome)).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(toolCalls, "utf8")).toContain("--version");
    rmSync(toolCalls);

    const cli = (args: readonly string[], machine = follower.machine) => Effect.runPromise(Effect.gen(function*() {
      const commands = yield* createRuntimeCommands({ statePath: follower.state });
      let output = "";
      let exitCode = -1;
      yield* runCli([...args, "--json"], {
        writeStdout: (text) => { output += text; }, writeStderr: (text) => { output += text; },
        setExitCode: (code) => { exitCode = code; },
      }, commands);
      return { exitCode, output };
    }).pipe(Effect.provide(Layer.merge(machine, stateRepositoryLayer(follower.state)))));

    for (const invalid of ["relative", `${profile}:/other`, `${profile}\nExecStart=/bin/false`, join(profile, "fixture-convert")]) {
      const bad = await cli(["schedule", "set", "daily@04:30", "--tool-dir", invalid]);
      expect(bad.exitCode, bad.output).toBe(2);
    }
    const refused = await cli(["schedule", "set", "daily@04:30"]);
    expect(refused.exitCode, refused.output).toBe(3);
    expect(refused.output).toContain("fixture-convert");
    expect(refused.output).toContain(profile);
    const shadow = join(root, "shadow");
    mkdirSync(join(shadow, "fixture-convert"), { recursive: true });
    const shadowed = await cli(["schedule", "set", "daily@04:30", "--tool-dir", shadow]);
    expect(shadowed.exitCode, shadowed.output).toBe(3);
    expect(installed).toBeUndefined();
    expect((await cli(["schedule", "status"])).output).toContain("not-selected");

    const saved = await cli(["schedule", "set", "--default", "--tool-dir", profile]);
    expect(saved.exitCode, saved.output).toBe(0);
    expect(existsSync(toolCalls)).toBe(false);
    const command = installedSystemdCommand(installed!.service)!;
    expect(command.searchPath).toEqual([...new Set([dirname(command.executable), profile, "/usr/local/bin", "/usr/bin", "/bin"])]);
    const timer = linuxMachineStateLayer({
      environment: [{ name: "HOME", value: follower.home }, { name: "PATH", value: command.searchPath!.join(":") }],
      credentialDirectory: join(root, "nix", "credentials"), schedulerBackend,
    });
    const scheduled = await cli(command.arguments.slice(1), timer);
    expect(scheduled.exitCode, scheduled.output).toBe(0);
    expect(JSON.parse(scheduled.output).data).toMatchObject({
      outcome: { outcome: "Converged", verified: expect.arrayContaining(["tools:image", "tools:artifact"]) },
      schedule: { action: "unchanged" },
    });
    expect(readFileSync(toolCalls, "utf8")).toContain("--version");
    expect(existsSync(aptCalls)).toBe(false);
    const status = await cli(["schedule", "status"]);
    expect(JSON.parse(status.output).data).toMatchObject({ state: "current", toolDirectory: profile, profileDefault: true });

    // A later profile or a removed executable can still require an installer after setup.
    rmSync(join(profile, "fixture-convert"));
    rmSync(join(profile, "apt-get"));
    const absent = await cli(command.arguments.slice(1), follower.machine);
    expect(absent.exitCode, absent.output).toBe(7);
    expect(absent.output).toContain("fixture-convert");
    expect(absent.output).toContain("apt-get");
    expect(absent.output).toContain("choose a recipe supported on this machine");
  });

  it("offers a profile default without installing it, and never recreates a job disabled or deleted outside Canonfig", async () => {
    const root = temporaryRoot("schedule-consent");
    const source = await startSource(root, (folder) => authorFolder(folder, { scheduleDefault: "daily@04:30" }));
    // An in-memory native scheduler whose job the test can delete or disable
    // the way `rm` or `systemctl --user disable --now` would.
    let installedJob: RenderedSchedulerJob | undefined;
    let disabled = false;
    let installs = 0;
    const scheduler: SchedulerBackend = {
      inspect: (expected) => Effect.sync(() => ({
        installed: installedJob !== undefined, enabled: installedJob !== undefined && !disabled,
        active: installedJob !== undefined && !disabled,
        matches: installedJob?.service === expected.service && installedJob.schedule === expected.schedule,
      })),
      snapshot: () => Effect.die("unused"),
      install: (definition) => Effect.sync(() => { installedJob = definition; disabled = false; installs += 1; }),
      start: () => Effect.die("unused"),
      remove: () => Effect.sync(() => { installedJob = undefined; }),
      restore: () => Effect.die("unused"),
    };
    const follower = await enroll(root, source, {
      name: "Consent follower",
      schedulerBackend: scheduler,
      schedules: true,
    });
    const installDefault = () => Effect.runPromise(Effect.flatMap(makeScheduleManager(), (manager) => manager.install({
      schedule: { kind: "daily", localTime: "04:30" },
    })).pipe(Effect.provide(follower.machine)));

    // CF-47: the follower never ran `schedule set`, so the default is only offered.
    expect((await follower.plan()).schedule).toMatchObject({ action: "available" });
    const offered = await follower.apply();
    expect(offered.outcome).toMatchObject({ outcome: "Converged" });
    expect(offered.schedule?.detail).toContain("canonfig schedule set --default");
    expect(installs).toBe(0);
    expect(installedJob).toBeUndefined();

    // Consent (`schedule set --default`) installs the inherited default.
    await follower.configure({ scheduleOverride: { kind: "inherit" } });
    await installDefault();
    expect((await follower.apply()).schedule).toMatchObject({ action: "unchanged", state: "current" });
    expect(installs).toBe(1);

    // CF-46: deleted outside Canonfig stays deleted, and is reported.
    installedJob = undefined;
    const afterDelete = await follower.apply();
    expect(afterDelete.schedule).toMatchObject({ action: "left-as-is", state: "not-installed" });
    expect(afterDelete.schedule?.detail).toContain("automation disabled outside Canonfig");
    expect(installedJob).toBeUndefined();
    expect(installs).toBe(1);

    // CF-46: disabled outside Canonfig stays disabled.
    await installDefault();
    disabled = true;
    const afterDisable = await follower.apply();
    expect(afterDisable.schedule).toMatchObject({ action: "left-as-is", state: "disabled" });
    expect(disabled).toBe(true);
    expect(installs).toBe(2);
  });

  it("routes emitted agent tasks through configured bounded policy and preserves human fallback", async () => {
    const taskId = decode(AgentTaskId)("agent:tool:0");
    const actionId = decode(ActionId)("action:tool:0:agent-task");
    const resource = decode(ResourceId)("tools:agent-tool");
    const task = {
      id: taskId,
      resource,
      summary: "Resolve agent tool",
      desiredOutcome: "Make agent-tool available",
      observedEvidence: ["Observed state: absent"],
      allowedPaths: ["/tmp/canonfig-agent"],
      allowedExecutables: ["agent-tool"],
      executableAuthorizations: [{
        executable: "agent-tool",
        behavior: "leaf" as const,
      }],
      allowedOrigins: ["https://packages.example.test"],
      forbidden: ["elevation", "login", "restart", "reboot"] as const,
      timeLimitSeconds: 30,
      outputLimitBytes: 4096,
      verification: { command: ["agent-tool", "--version"] },
    };
    const body = {
      revision: "revision-agent",
      follower: "follower-agent",
      requiredBlobs: [],
      actions: [{
        id: actionId,
        resource,
        kind: "agent-task" as const,
        detail: {
          kind: "agent-task" as const,
          taskId,
          summary: task.summary,
        },
        before: [],
      }],
      agentTasks: [task],
    };
    const encoded = canonicalJson(asJson(body));
    const plan = {
      ...body,
      encoded,
      digest: sha256Hex(encoded),
    };
    const baseConfiguration = decode(FollowerSynchronizationConfiguration)({
      schemaVersion: 1,
      lifecycle: { _tag: "Active" },
      follower: {
        id: "follower-agent",
        name: "Agent follower",
        groups: [],
        revoked: false,
        credentialReference: "secure-store://agent-follower",
        enrolledAt: "2026-08-16T00:00:00Z",
      },
      profile: "profile-agent",
      source: {
        endpoint: "https://127.0.0.1:17342",
        tlsFingerprint: "tls-agent",
        signingFingerprint: "signing-agent",
      },
      credentialReference: "secure-store://agent-follower",
      cacheDirectory: "/tmp/canonfig-agent-cache",
      stateLocation: "/tmp/canonfig-agent-state.sqlite",
      agentPolicy: "agent-apply",
      agentHarness: {
        kind: "codex",
        executable: "/opt/codex",
        maximumInputBytes: 8192,
        allowedPaths: ["/tmp/canonfig-agent"],
        allowedExecutables: ["agent-tool"],
        executableAuthorizations: [{
          executable: "agent-tool",
          behavior: "leaf",
        }],
        allowedOrigins: ["https://packages.example.test"],
        allowedCapabilities: [],
      },
      scheduledInvocation: defaultScheduledInvocation,
      updatedAt: "2026-08-16T00:00:01Z",
    });
    const recordingAgent: AgentResolver = {
      resolve: (input) => Effect.succeed({
        outcome: "applied" as const,
        task: input.task,
        proposal: { summary: "Install agent tool", actions: [] },
        harness: {
          executable: "/opt/codex",
          arguments: [],
          exitCode: 0,
          signal: null,
          outputBytes: 0,
          stdout: "",
          stderr: "",
        },
        executions: [],
        verification: {
          command: input.task.verification.command,
          exitCode: 0,
          stdout: "agent-tool 1.0",
          stderr: "",
          matched: true,
        },
      }),
    };
    const applied = await Effect.runPromise(
      resolveAgentTasks(baseConfiguration, plan, false, undefined, false, recordingAgent),
    );
    expect(applied.plan.actions[0]).toMatchObject({
      kind: "no-op",
      detail: { kind: "no-op" },
    });
    expect(applied.agentResolutions).toHaveLength(1);

    const missingHarness = await Effect.runPromise(
      resolveAgentTasks(
        {
          ...baseConfiguration,
          agentHarness: undefined,
        },
        plan,
        true,
        undefined,
        false,
        recordingAgent,
      ),
    );
    expect(missingHarness.plan.actions[0]).toMatchObject({
      kind: "human-action",
      detail: {
        kind: "human-action",
        reason: expect.stringContaining("not configured"),
      },
    });

    // A persisted harness that classifies a nested-command launcher must fail
    // closed at synchronization time, routing the task to Human Action
    // Required instead of trusting the stored classification.
    const launcherClassified = await Effect.runPromise(
      resolveAgentTasks(
        {
          ...baseConfiguration,
          agentHarness: {
            ...baseConfiguration.agentHarness!,
            executableAuthorizations: [{
              executable: "xargs",
              behavior: "leaf",
            }],
          },
        },
        plan,
        true,
        undefined,
        false,
        recordingAgent,
      ),
    );
    expect(launcherClassified.plan.actions[0]).toMatchObject({
      kind: "human-action",
      detail: {
        kind: "human-action",
        reason: expect.stringContaining("nested-command launcher"),
      },
    });
    expect(launcherClassified.agentResolutions).toHaveLength(0);

    // A harness that refuses is reported rather than dropped. `sync --plan`
    // used to compute this and discard it, so the agent task showed unchanged
    // with an empty agentResolutions and no reason at all, while the same
    // failure during apply ended the run.
    const refusingAgent: AgentResolver = {
      resolve: () =>
        Effect.fail(
          new DeniedAgentCapabilityError({
            capability: "path",
            value: "/tmp/canonfig-agent",
          }),
        ),
    };
    const refused = await Effect.runPromise(
      resolveAgentTasks(baseConfiguration, plan, false, undefined, true, refusingAgent),
    );
    expect(refused.agentResolutions).toEqual([
      expect.objectContaining({
        outcome: "refused",
        reason: expect.stringContaining("could not safely resolve"),
      }),
    ]);
    // A plan still shows the agent task, because a plan describes what would
    // be attempted; the refusal is reported alongside it rather than silently
    // dropped.
    expect(refused.plan.actions[0]).toMatchObject({ kind: "agent-task" });
  });

  it("persists enrollment config, transfers the revision, converges, reuses cache, detects drift, and rejects revocation", async () => {
    const root = temporaryRoot("lifecycle");
    const content = "canonical follower content\n";
    const lifecycleConfig = {
      mcp: { docs: { transport: "stdio", command: "docs-server" } },
      groups: { alpha: ["rules/alpha-only"] },
      scheduleDefault: "daily@00:00",
    };
    const source = await startSource(root, (folder) => authorFolder(folder, lifecycleConfig, {
      "AGENTS.md": content,
      "rules/alpha-only.md": "alpha-only content\n",
      "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy\n---\nDeploy carefully.\n",
      "skills/deploy/kept.txt": "kept\n",
      "skills/deploy/removed.txt": "remove later\n",
      "skills/deploy/東京.txt": "unicode path\n",
    }));
    const revision = (await source.run(Effect.flatMap(StateRepository, (repository) => repository.getLatestRevision(profileId))))!;
    const publicBlobCount = new Set(revision.resources
      .filter((resource) => resource.groups === undefined)
      .flatMap((resource) => resource.blobs)).size;
    const authorizedBlobCount = new Set(revision.resources.flatMap((resource) => resource.blobs)).size;
    expect(authorizedBlobCount).toBeGreaterThan(publicBlobCount);

    const profileScheduleCalls: Array<unknown> = [];
    let profileSchedule: SyncSchedule | undefined = { kind: "daily", localTime: "00:00" };
    const definition = {
      platform: "linux" as const,
      mechanism: "systemd-user-timer" as const,
      serviceName: "test",
      service: "",
      schedule: "",
    };
    // A fixture ScheduleManager holding one job that exists without any
    // decision of this follower.
    const profileScheduleManager: ScheduleManagerService = {
      install: () => Effect.die("unused"),
      run: () => Effect.die("unused"),
      inspect: () => Effect.die("unused"),
      reconcile: () => Effect.die("unused"),
      update: (input) => Effect.sync(() => {
        profileScheduleCalls.push(input?.schedule);
        const schedule = input?.schedule ?? { kind: "daily" as const, localTime: "00:00" };
        profileSchedule = schedule;
        return {
          change: "updated" as const,
          status: {
            state: "current" as const, platform: "linux" as const, schedule, definition,
            detail: "fixture", timezone: "UTC", warnings: [],
          },
        };
      }),
      status: (input) => Effect.sync(() => {
        const schedule = input?.schedule ?? { kind: "daily" as const, localTime: "00:00" };
        return {
          state: profileSchedule === undefined
            ? "not-installed" as const
            : JSON.stringify(profileSchedule) === JSON.stringify(schedule)
              ? "current" as const
              : "drifted" as const,
          platform: "linux" as const, schedule, definition,
          detail: "fixture", timezone: "UTC", warnings: [],
        };
      }),
      snapshot: () => Effect.sync(() => profileSchedule === undefined
        ? { state: "absent" as const, platform: "linux" as const, mechanism: "systemd-user-timer" as const, serviceName: "test" }
        : {
          state: "present" as const, platform: "linux" as const, mechanism: "systemd-user-timer" as const, serviceName: "test",
          enabled: true, servicePresent: true, schedulePresent: true, service: "", schedule: JSON.stringify(profileSchedule),
        }),
      restore: (_input, snapshot) => Effect.sync(() => {
        profileSchedule = snapshot.state === "absent"
          ? undefined
          : decode(SyncScheduleSchema)(JSON.parse(snapshot.schedule ?? "{}"));
      }),
      remove: () => Effect.sync(() => {
        profileScheduleCalls.push(undefined);
        profileSchedule = undefined;
        return { change: "removed" as const };
      }),
    };
    const follower = await enroll(root, source, {
      name: "Production follower",
      harnesses: ["claude-code"],
      schedules: profileScheduleManager,
    });
    const { folder, home } = follower;
    expect(follower.enrolled.authorizedProfiles?.map((entry) => entry.profileId)).toEqual([profileId]);
    // A new repository connection reads the persisted enrollment configuration.
    expect(await Effect.runPromise(Effect.flatMap(StateRepository, (repository) =>
      repository.getFollowerSynchronizationConfiguration()
    ).pipe(Effect.provide(stateRepositoryLayer(follower.state))))).toMatchObject({
      profile: profileId,
      stateLocation: follower.state,
      follower: { id: follower.follower.id },
    });
    const appliedResources = () => follower.withRepository(Effect.flatMap(StateRepository, (repository) =>
      repository.loadAppliedResources(follower.follower.id)
    ));

    const planOnly = await follower.plan();
    expect(planOnly.plan.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ resource: "instructions", kind: "write-file" }),
    ]));
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(false);
    expect(await appliedResources()).toEqual([]);

    // Planning fetched the revision, so the apply reuses every blob.
    const first = await follower.apply();
    expect(first).toMatchObject({
      revision: revision.id,
      downloadedBlobs: 0,
      reusedBlobs: publicBlobCount,
      outcome: { outcome: "Converged" },
    });
    expect(read(join(folder, "AGENTS.md"))).toBe(content);
    expect(read(join(folder, "skills", "deploy", "removed.txt"))).toBe("remove later\n");
    expect(read(join(folder, "skills", "deploy", "東京.txt"))).toBe("unicode path\n");
    expect(existsSync(join(folder, "rules", "alpha-only.md"))).toBe(false);
    expect(read(join(home, ".claude", "CLAUDE.md"))).toContain("canonical follower content");
    expect(read(join(home, ".claude", "skills", "deploy", "kept.txt"))).toBe("kept\n");
    expect(readJson(join(home, ".claude.json"))).toMatchObject({ mcpServers: { docs: { command: "docs-server" } } });

    const second = await follower.apply();
    expect(second).toMatchObject({
      downloadedBlobs: 0,
      reusedBlobs: publicBlobCount,
      outcome: { outcome: "Converged" },
    });
    expect(source.server.revisionRequests()).toBeGreaterThanOrEqual(2);

    // Joining `alpha` widens the view of the same revision: only the new
    // grouped blobs are written into the local cache.
    await source.run(Effect.flatMap(makeEnrollment(), (enrollment) =>
      enrollment.updateFollowerGroups(follower.follower.id, [decode(GroupName)("alpha")])
    ));
    const alphaViewSync = await follower.apply();
    expect(alphaViewSync).toMatchObject({
      revision: revision.id,
      downloadedBlobs: authorizedBlobCount - publicBlobCount,
      reusedBlobs: publicBlobCount,
      outcome: { outcome: "Converged" },
    });
    expect(read(join(folder, "rules", "alpha-only.md"))).toBe("alpha-only content\n");
    expect(read(join(home, ".claude", "rules", "alpha-only.md"))).toContain("alpha-only content");

    await source.run(Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.updateFollowerGroups(follower.follower.id, [])));
    const publicViewAgain = await follower.apply();
    expect(publicViewAgain).toMatchObject({
      revision: revision.id,
      downloadedBlobs: 0,
      reusedBlobs: publicBlobCount,
      outcome: { outcome: "Converged" },
    });
    expect(existsSync(join(folder, "rules", "alpha-only.md"))).toBe(false);
    expect(existsSync(join(home, ".claude", "rules", "alpha-only.md"))).toBe(false);
    expect((await follower.withRepository(Effect.flatMap(StateRepository, (repository) =>
      repository.getFollowerSynchronizationConfiguration()
    )))?.scheduleDefault).toEqual({ type: "daily", at: "00:00", timezone: "local" });

    // The next revision drops a skill file, the grouped rule and its group,
    // and moves the schedule default.
    rmSync(join(source.folder, "skills", "deploy", "removed.txt"));
    rmSync(join(source.folder, "rules", "alpha-only.md"));
    writeConfig(source.folder, { ...lifecycleConfig, groups: {}, scheduleDefault: "daily@01:15" });
    const next = await source.publish();
    expect(next.sequence).toBe(2);
    expect(next.resources.some((resource) => resource.id === "rules:alpha-only")).toBe(false);
    const ownershipPlan = await follower.plan();
    expect(ownershipPlan.revision).toBe(next.id);
    expect(kindsOf(ownershipPlan.plan, "skills:deploy")).not.toEqual(["no-op"]);
    const ownershipApplied = await follower.apply();
    expect(ownershipApplied).toMatchObject({ outcome: { outcome: "Converged" } });
    // This follower never consented to scheduling (no `schedule set`), so
    // the profile default is not installed (CF-47). The job that already
    // exists without a decision is kept, never deleted (UF-D6).
    expect(profileScheduleCalls).toEqual([]);
    expect(ownershipApplied).toMatchObject({ schedule: { action: "kept-unmanaged" } });
    expect((await follower.withRepository(Effect.flatMap(StateRepository, (repository) =>
      repository.getFollowerSynchronizationConfiguration()
    )))?.scheduleDefault).toEqual({ type: "daily", at: "01:15", timezone: "local" });
    expect(existsSync(join(folder, "skills", "deploy", "removed.txt"))).toBe(false);
    expect(existsSync(join(home, ".claude", "skills", "deploy", "removed.txt"))).toBe(false);
    expect(read(join(folder, "skills", "deploy", "kept.txt"))).toBe("kept\n");
    expect(read(join(home, ".claude", "skills", "deploy", "kept.txt"))).toBe("kept\n");
    expect(readJson(join(folder, "canonfig.jsonc"))).not.toHaveProperty("groups");
    const ownershipReplan = await follower.plan();
    expect(ownershipReplan.plan.actions.filter((action) => action.kind !== "no-op")).toEqual([]);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });

    // An edited mirror file is Follower Drift: kept, and it holds up nothing else.
    write(join(folder, "AGENTS.md"), "local drift\n");
    expect(await follower.apply()).toMatchObject({ outcome: { outcome: "FollowerDrift" } });
    expect(read(join(folder, "AGENTS.md"))).toBe("local drift\n");
    expect(read(join(home, ".claude", "CLAUDE.md"))).toContain("canonical follower content");

    await source.run(Effect.flatMap(makeEnrollment(), (enrollment) => enrollment.revokeFollower(follower.follower.id)));
    const revoked = await Effect.runPromise(Effect.flip(
      synchronizeFollower(follower.state, "apply", { environment: () => undefined, noBackup: false })
        .pipe(Effect.provide(follower.application)),
    ));
    expect(revoked._tag).toBe("RevokedFollowerCredentialError");
  }, 120_000);

  // The only rule goes and comes back, so the projected rules directory is
  // retired and then written again at the same place.
  it("hands a follower older content re-published as the latest revision", async () => {
    const root = temporaryRoot("republish");
    const source = await startSource(root, (folder) => authorFolder(folder, {}, {
      "AGENTS.md": "Shared instructions\n",
      "rules/extra.md": "extra\n",
    }));
    const first = (await source.run(Effect.flatMap(StateRepository, (repository) => repository.getLatestRevision(profileId))))!;
    const follower = await enroll(root, source, { name: "Restoring follower", harnesses: ["claude-code"] });
    const extra = join(follower.folder, "rules", "extra.md");

    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(read(extra)).toBe("extra\n");

    rmSync(join(source.folder, "rules", "extra.md"));
    await source.publish();
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(extra)).toBe(false);

    write(join(source.folder, "rules", "extra.md"), "extra\n");
    const restored = await source.publish();
    expect(restored.sequence).toBe(3);
    expect(restored.canonicalBytes).toBe(first.canonicalBytes);
    expect(restored.id).not.toBe(first.id);
    expect((await follower.plan()).revision).toBe(restored.id);
    const restoredRun = await follower.apply();
    expect(restoredRun.outcome, JSON.stringify(restoredRun.outcome)).toMatchObject({ outcome: "Converged" });
    expect(read(extra)).toBe("extra\n");
    expect(read(join(follower.home, ".claude", "rules", "extra.md"))).toContain("extra");
  });

  it("merges projected MCP servers into a commented ~/.claude.json and blocks only the resource whose file does not parse", async () => {
    const root = temporaryRoot("claude-json");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      mcp: { docs: { transport: "stdio", command: "docs", args: ["--a"], env: { B: "2", A: "1" } } },
    }, { "rules/style.md": "Use two spaces.\n" }));
    const follower = await enroll(root, source, { name: "JSON follower", harnesses: ["claude-code"] });
    const claudeJson = join(follower.home, ".claude.json");
    write(claudeJson, "{\n  // user comment: keep my theme\n  \"theme\": \"Dracula\",\n  \"numStartups\": 3,\n}\n");

    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const merged = read(claudeJson);
    // Canonfig owns the `mcpServers` key it projects; the comment and the
    // user's other keys stay as written.
    expect(merged).toContain("// user comment: keep my theme");
    expect(merged).toContain("\"theme\": \"Dracula\"");
    expect(readJson(claudeJson)).toMatchObject({
      theme: "Dracula",
      numStartups: 3,
      mcpServers: { docs: { command: "docs", args: ["--a"], env: { A: "1", B: "2" } } },
    });
    // An unchanged follow-up plans nothing.
    const unchanged = await follower.plan();
    expect(unchanged.plan.actions.filter((action) => action.kind !== "no-op")).toEqual([]);
    const mcpResource = unchanged.plan.actions.find((action) =>
      action.resource.startsWith("harness:claude-code:") && action.resource.includes("mcp")
    )!.resource;

    const broken = "{\n  // user comment\n  \"theme\": \n}\n";
    write(claudeJson, broken);
    rmSync(join(follower.folder, "rules", "style.md"));
    const planned = await follower.plan();
    expect(planned.plan.actions.find((action) => action.resource === mcpResource)).toMatchObject({
      kind: "human-action",
      detail: { reason: expect.stringContaining(`${claudeJson} is not valid JSON`) },
    });
    expect(kindsOf(planned.plan, "rules:style")).toEqual(["write-file"]);
    expect(read(claudeJson)).toBe(broken);
  });

  it("syncs independent files and snapshots the waiting MCP map only when its tool is ready", async () => {
    const root = temporaryRoot("tool-blocked-takeover");
    const skill = "---\nname: deploy\ndescription: Deploy\n---\nDeploy carefully.\n";
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: { probe: { executable: "probe-tool", recipes: [{
        platform: "linux", method: "binary", package: "probe-tool", version: "1.0.0",
        architecture: process.arch === "arm64" ? "x64" : "arm64",
        entrypoint: "probe-tool", source: { source: "https://example.invalid/probe", integrity: `sha256-${Buffer.alloc(32).toString("base64")}` },
      }] } },
      mcp: { probe: { transport: "stdio", command: "probe-tool", requires: ["tools/probe"] } },
      resources: { notes: { kind: "file", target: "~/notes.md", source: "files/notes.md" } },
    }, {
      "AGENTS.md": "Prefer small diffs.\n",
      "skills/deploy/SKILL.md": skill,
      "files/notes.md": "Shared notes.\n",
    }));
    const follower = await enroll(root, source, { name: "Blocked follower", harnesses: ["claude-code"] });
    const instructions = join(follower.home, ".claude", "CLAUDE.md");
    const config = join(follower.home, ".claude.json");
    const original = { mcpServers: { previous: { command: "old-tool" } } };
    write(config, JSON.stringify({ ...original, theme: "dark" }));
    write(instructions, "old instructions\n");
    const backups = join(follower.folder, ".backups");
    const takeovers = () => follower.withRepository(Effect.flatMap(StateRepository, (repository) => repository.loadHarnessTakeovers()));

    const blocked = await follower.apply();
    expect(blocked.outcome).toMatchObject({
      outcome: "HumanActionRequired",
      actions: [
        { resource: "tools:probe", reason: expect.stringContaining("No binary recipe matches") },
        { resource: "harness:claude-code:mcp", target: config, reason: expect.stringContaining("waits for tools:probe") },
      ],
    });
    expect(readJson(config)).toEqual({ ...original, theme: "dark" });
    expect(read(instructions)).toContain("Prefer small diffs.");
    expect(read(join(follower.home, ".claude", "skills", "deploy", "SKILL.md"))).toBe(skill);
    expect(read(join(follower.home, "notes.md"))).toBe("Shared notes.\n");
    expect(await takeovers()).not.toContainEqual(expect.objectContaining({ surface: "mcp#mcpServers" }));
    const [first] = readdirSync(backups);
    expect(read(join(backups, first!, "claude-code", "files", ".claude", "CLAUDE.md"))).toBe("old instructions\n");
    expect(existsSync(join(backups, first!, "claude-code", "keys.json"))).toBe(false);

    write(join(follower.bin, "probe-tool"), "#!/bin/sh\nexit 0\n", 0o755);
    const retry = await follower.plan();
    expect(retry.plan.actions.filter((action) => action.kind !== "no-op").map((action) => action.resource))
      .toEqual(["harness:claude-code:mcp"]);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readJson(config)).toMatchObject({ theme: "dark", mcpServers: { probe: { command: "probe-tool" } } });
    expect(await takeovers()).toContainEqual(expect.objectContaining({ surface: "mcp#mcpServers", _tag: "Owned" }));
    const second = readdirSync(backups).find((name) => name !== first);
    expect(readJson(join(backups, second!, "claude-code", "keys.json"))).toEqual({ [config]: original });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
  });

  it("holds a shared config and its old hook runtime only where the adapter registers the server", async () => {
    const root = temporaryRoot("mcp-shared-config");
    const harnesses = ["pi", "qwen"] as const;
    const source = await startSource(root, (folder) => authorFolder(folder, {
      harnesses,
      hooks: [{ id: "check", event: "before_tool", run: ["hooks/check.sh"], onFailure: "block" }],
    }, { "hooks/check.sh": "#!/bin/sh\nexit 0\n" }));
    const follower = await enroll(root, source, { name: "Shared config follower", harnesses });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const qwen = join(follower.home, ".qwen", "settings.json");
    const previous = read(qwen);
    const runtime = join(follower.folder, ".runtime");
    const oldFiles = readdirSync(runtime);
    expect(oldFiles.some((file) => previous.includes(file))).toBe(true);

    writeConfig(source.folder, {
      harnesses,
      tools: { probe: { executable: "probe-tool", recipes: [] } },
      mcp: {
        // Pi skips SSE, so its native map can still register the other server.
        legacy: { transport: "sse", url: "https://example.invalid/events", requires: ["tools/probe"] },
        docs: { transport: "stdio", command: "docs-server" },
      },
      resources: { local: { kind: "config", target: "~/app.json", format: "json", keys: { mcpServers: { legacy: true } } } },
    });
    rmSync(join(source.folder, "hooks", "check.sh"));
    await source.publish();
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "HumanActionRequired" });
    expect(read(qwen)).toBe(previous);
    expect(readdirSync(runtime)).toEqual(oldFiles);
    expect(readJson(join(follower.home, ".pi", "agent", "mcp.json"))).toEqual({ mcpServers: { docs: { command: "docs-server", args: [] } } });
    expect(readJson(join(follower.home, "app.json"))).toEqual({ mcpServers: { legacy: true } });

    write(join(follower.bin, "probe-tool"), "#!/bin/sh\nexit 0\n", 0o755);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readJson(qwen)).toHaveProperty("mcpServers.legacy");
    expect(readJson(qwen)).not.toHaveProperty("hooks");
    for (const file of oldFiles) expect(existsSync(join(runtime, file))).toBe(false);
  });

  it("projects a harness while a tool required only by an excluded MCP server needs action", async () => {
    const root = temporaryRoot("scoped-mcp-tool-follower");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      tools: { probe: { executable: "probe-tool", recipes: [{ platform: "linux", method: "cargo", package: "probe-tool", version: "1.0.0" }] } },
      mcp: { probe: { transport: "stdio", command: "probe-tool", requires: ["tools/probe"], harnesses: ["codex"] } },
    }, { "AGENTS.md": "Prefer small diffs.\n" }));
    const follower = await enroll(root, source, { name: "Scoped tool follower", harnesses: ["claude-code"] });

    expect((await follower.apply()).outcome).toMatchObject({ outcome: "HumanActionRequired" });
    expect(read(join(follower.home, ".claude", "CLAUDE.md"))).toContain("Prefer small diffs.");
    expect(existsSync(join(follower.home, ".claude.json"))).toBe(false);
  });

  it("keeps applied takeovers and releases unapplied surfaces after a partial failure", async () => {
    const root = temporaryRoot("partial-failure-takeover");
    const source = await startSource(root, (folder) => authorFolder(folder, { harnesses: ["amp", "claude-code", "qwen"] }, {
      "AGENTS.md": "Prefer small diffs.\n",
    }));
    const follower = await enroll(root, source, { name: "Partial failure follower", harnesses: ["amp", "claude-code", "qwen"] });
    const instructions = join(follower.home, ".claude", "CLAUDE.md");
    const qwen = join(follower.home, ".qwen", "QWEN.md");
    write(join(follower.home, ".config", "amp", "AGENTS.md"), "old amp\n");
    write(instructions, "old instructions\n");
    write(qwen, "old qwen\n");
    // Writing CLAUDE.md fails: amp sorts before it and converges, qwen sorts
    // after it and never runs. Unapplied takeovers are released automatically.
    let failedOnce = false;
    const failing = Layer.effect(MachineState, Effect.map(MachineState, (service) => ({
      ...service,
      atomicWrite: (input: Parameters<typeof service.atomicWrite>[0]) => {
        if (failedOnce || input.path.absolute !== instructions) return service.atomicWrite(input);
        failedOnce = true;
        return Effect.fail(new MachineFilesystemError({
          operation: "atomicWrite",
          path: instructions,
          message: "EACCES: simulated write failure",
        }));
      },
    }))).pipe(Layer.provide(follower.machine));
    const repository = stateRepositoryLayer(follower.state);
    const failedRun = await Effect.runPromise(
      synchronizeFollower(follower.state, "apply", { environment: () => undefined, noBackup: false }).pipe(
        Effect.provide(Layer.mergeAll(
          repository,
          failing,
        )),
      ),
    );
    expect(failedRun.outcome).toMatchObject({ outcome: "Failed" });
    const database = new DatabaseSync(follower.state, { readOnly: true });
    const rowsAfterFailure = database.prepare("SELECT harness, surface FROM harness_takeovers").all();
    database.close();
    expect(rowsAfterFailure.map((row) => row.harness)).toContain("amp");
    expect(rowsAfterFailure.map((row) => row.harness)).not.toContain("qwen");

    const retried = await follower.apply();
    expect(retried.outcome).toMatchObject({ outcome: "Converged" });
    expect(read(instructions)).toContain("Prefer small diffs.");
    expect(read(qwen)).toContain("Prefer small diffs.");
    const backups = join(follower.folder, ".backups");
    const allSnapshots = readdirSync(backups).sort();
    expect(allSnapshots).toHaveLength(2);
    const firstSnapshot = join(backups, allSnapshots[0]!);
    const retrySnapshot = join(backups, allSnapshots[1]!);
    // claude-code started mutating in run 1 so its original pre-Canonfig copy stays in run 1's snapshot;
    // qwen never started so its takeover snapshot is captured cleanly on retry.
    expect(read(join(firstSnapshot, "claude-code", "files", ".claude", "CLAUDE.md"))).toBe("old instructions\n");
    expect(read(join(retrySnapshot, "qwen", "files", ".qwen", "QWEN.md"))).toBe("old qwen\n");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
  });

  it("retains a removed hook script until its drifted plugin is updated", async () => {
    const root = temporaryRoot("hook-script-retirement");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      harnesses: ["amp"],
      hooks: [{ id: "check", event: "before_tool", run: ["hooks/check.sh"], onFailure: "block" }],
    }, {
      "hooks/check.sh": "#!/bin/sh\nexit 0\n",
      // Keep the plugin active after removing its only hook so this exercises a plugin update.
      "agents/reviewer.md": "---\ndescription: Reviews changes\n---\nReview the change.\n",
    }));
    const follower = await enroll(root, source, { name: "Hook follower", harnesses: ["amp"] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const plugin = join(follower.home, ".config", "amp", "plugins", "canonfig.ts");
    const original = read(plugin);
    expect(original).toContain('runCanonfig("check"');
    const edited = `${original}\n// Local edit\n`;
    write(plugin, edited);
    writeConfig(source.folder, { harnesses: ["amp"], hooks: [] });
    rmSync(join(source.folder, "hooks", "check.sh"));
    await source.publish();
    const script = join(follower.folder, "hooks", "check.sh");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(read(plugin)).toBe(edited);
    expect(read(script)).toBe("#!/bin/sh\nexit 0\n");
    write(plugin, original);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(script)).toBe(false);
    expect(read(plugin)).not.toContain('runCanonfig("check"');
  });

  it.each(["excluded", "undetected"] as const)("retains linked rules while Amp is %s", async (held) => {
    const root = temporaryRoot(`held-rule-${held}`);
    const source = await startSource(root, (folder) => authorFolder(folder, { harnesses: ["amp"] }, {
      "AGENTS.md": "Follow the linked rules.\n",
      "rules/style.md": "Use two spaces.\n",
    }));
    const follower = await enroll(root, source, { name: "Rule follower", harnesses: ["amp"] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const instructions = join(follower.home, ".config", "amp", "AGENTS.md");
    const original = read(instructions);
    expect(original).toContain("rules/style.md");
    const executable = join(root, "rule-follower", "bin", "amp");
    const local = join(follower.folder, "local", "local.jsonc");
    if (held === "excluded") write(local, JSON.stringify({ exclusions: { harnesses: ["amp"] } }));
    else rmSync(executable);
    rmSync(join(source.folder, "rules", "style.md"));
    await source.publish();
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(read(instructions)).toBe(original);
    const rule = join(follower.folder, "rules", "style.md");
    expect(read(rule)).toBe("Use two spaces.\n");
    if (held === "excluded") write(local, "{}");
    else write(executable, "#!/bin/sh\nexit 0\n", 0o755);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(read(instructions)).not.toContain("rules/style.md");
    expect(existsSync(rule)).toBe(false);
  });

  it("applies the Source's per-harness surfaces on the follower", async () => {
    const root = temporaryRoot("surfaces-follower");
    const source = await startSource(root, (folder) => authorFolder(folder, {
      harnesses: ["claude-code"],
      mcp: { git: { transport: "stdio", command: "uvx", args: ["mcp-server-git"] } },
      surfaces: { "claude-code": ["mcp"] },
    }, {
      "AGENTS.md": "Prefer small diffs.\n",
      "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy\n---\nDeploy.\n",
    }));
    const follower = await enroll(root, source, { name: "Surfaces follower", harnesses: ["claude-code"] });
    // Hand-written files in surfaces the follower does not get must survive.
    const instructions = join(follower.home, ".claude", "CLAUDE.md");
    write(instructions, "my own notes\n");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(parseJsonc(read(join(follower.folder, "canonfig.jsonc"))).surfaces).toEqual({ "claude-code": ["mcp"] });
    expect(Object.keys(JSON.parse(read(join(follower.home, ".claude.json"))).mcpServers)).toEqual(["git"]);
    expect(read(instructions)).toBe("my own notes\n");
    expect(existsSync(join(follower.home, ".claude", "skills", "deploy"))).toBe(false);
  });

  it("retains the MCP scope through signed publication and follower projection", async () => {
    const root = temporaryRoot("mcp-scope-follower");
    const harnesses = ["claude-code", "codex"] as const;
    const docs = { transport: "stdio", command: "docs-server" };
    const source = await startSource(root, (folder) => authorFolder(folder, { harnesses, mcp: { docs } }));
    const follower = await enroll(root, source, { name: "MCP follower", harnesses });
    const claude = join(follower.home, ".claude.json");
    const codex = join(follower.home, ".codex", "config.toml");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readJson(claude)).toHaveProperty("mcpServers.docs.command", "docs-server");

    const scoped = { ...docs, harnesses: ["codex"] };
    writeConfig(source.folder, { harnesses, mcp: { docs: scoped } });
    const revision = await source.publish();
    expect(revision.resources.find(({ id }) => id === "mcp:docs")?.spec).toMatchObject({
      keys: [{ path: "mcp.docs", value: scoped }],
    });

    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readJson(join(follower.folder, "canonfig.jsonc"))).toHaveProperty("mcp.docs", scoped);
    expect(readJson(claude)).not.toHaveProperty("mcpServers");
    expect(parseConfigDocument("toml", read(codex))).toHaveProperty("mcp_servers.docs.command", "docs-server");
  });

  it("updates and retires a published skill with follower runtime artifacts", async () => {
    const root = temporaryRoot("skill-runtime-artifacts");
    const source = await startSource(root, (folder) => authorFolder(folder, {}, {
      "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Deploy\n---\nDeploy.\n",
      "skills/deploy/scripts/helper.py": "version = 1\n",
    }));
    const follower = await enroll(root, source, { name: "Skill follower", harnesses: ["claude-code"] });
    const mirror = join(follower.folder, "skills", "deploy");
    const projected = join(follower.home, ".claude", "skills", "deploy");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });

    for (const skill of [mirror, projected]) {
      write(join(skill, ".DS_Store"), "generated metadata");
      write(join(skill, "scripts", "__pycache__", "helper.pyc"), "generated bytecode");
    }
    const helper = join("scripts", "helper.py");
    write(join(source.folder, "skills", "deploy", helper), "version = 2\n");
    await source.publish();

    write(join(mirror, helper), "local edit\n");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "FollowerDrift" });
    write(join(mirror, helper), "version = 1\n");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    for (const skill of [mirror, projected]) {
      expect(read(join(skill, helper))).toBe("version = 2\n");
      expect(read(join(skill, ".DS_Store"))).toBe("generated metadata");
    }

    rmSync(join(source.folder, "skills", "deploy"), { recursive: true });
    await source.publish();
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(mirror)).toBe(false);
    expect(existsSync(projected)).toBe(false);
  });

  it("makes new hooks wait for an edited hook script, which harnesses run from the mirror", async () => {
    const root = temporaryRoot("mirror-hook-script");
    const hook = (id: string) => ({ id, event: "before_tool", run: ["hooks/check.sh"], onFailure: "warn" });
    const files = { "AGENTS.md": "Prefer small diffs.\n", "hooks/check.sh": "#!/bin/sh\nexit 0\n" };
    const source = await startSource(root, (folder) => authorFolder(folder, { harnesses: ["claude-code"], hooks: [hook("check")] }, files));
    const follower = await enroll(root, source, { name: "Hook follower", harnesses: ["claude-code"] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const settings = join(follower.home, ".claude", "settings.json");
    const before = read(settings);
    const script = join(follower.folder, "hooks", "check.sh");
    write(script, "#!/bin/sh\nexit 1\n");
    writeConfig(source.folder, { harnesses: ["claude-code"], hooks: [hook("check"), hook("second")] });
    write(join(source.folder, "AGENTS.md"), "Prefer tiny diffs.\n");
    await source.publish();
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "FollowerDrift", conflicts: [{ target: script }] });
    expect(read(settings)).toBe(before);
    expect(read(join(follower.home, ".claude", "CLAUDE.md"))).toContain("Prefer tiny diffs.");
    rmSync(script);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(read(settings)).toContain("second");
  });

  it("keeps an edited mirror file and still applies the rest of the revision", async () => {
    const root = temporaryRoot("mirror-drift-retirement");
    const source = await startSource(root, (folder) => authorFolder(folder, {}, {
      "AGENTS.md": "Prefer small diffs.\n",
      "rules/style.md": "Use two spaces.\n",
    }));
    const follower = await enroll(root, source, { name: "Drifted follower", harnesses: ["claude-code"] });
    const projectedRule = join(follower.home, ".claude", "rules", "style.md");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(read(projectedRule)).toContain("Use two spaces.");

    // The next revision drops the last rule and changes the instructions, while the follower has edited its mirrored
    // AGENTS.md. Projections come from the revision, so the edited file holds up only itself.
    rmSync(join(source.folder, "rules", "style.md"));
    await source.publish();
    write(join(follower.folder, "AGENTS.md"), "local drift\n");
    write(join(source.folder, "AGENTS.md"), "Prefer tiny diffs.\n");
    await source.publish();
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "FollowerDrift", conflicts: [{ target: join(follower.folder, "AGENTS.md") }] });
    expect(read(join(follower.folder, "AGENTS.md"))).toBe("local drift\n");
    expect(read(join(follower.home, ".claude", "CLAUDE.md"))).toContain("Prefer tiny diffs.");
    expect(existsSync(projectedRule)).toBe(false);

    write(join(follower.folder, "AGENTS.md"), "Prefer small diffs.\n");
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(projectedRule)).toBe(false);
  });

  it("never reports convergence for a partially applied or uncompleted revision", async () => {
    const reportedA = { reached: true, detail: "applied revision prof:revA", revision: "prof:revA" };
    const reportedB = { reached: true, detail: "applied revision prof:revB", revision: "prof:revB" };

    // First-ever interrupted sync with no completed run.
    expect(followerConvergence(reportedA, undefined, true).reached).toBe(false);
    expect(followerConvergence(reportedA, undefined, false).reached).toBe(false);

    // Revision A converged, then Revision B partially committed without completing.
    const completedA = { revision: "prof:revA", outcome: "Converged" as const, completedAt: "2026-12-11T00:00:00.000Z" };
    expect(followerConvergence(reportedB, completedA, true).reached).toBe(false);
    expect(followerConvergence(reportedB, completedA, false).reached).toBe(false);

    // Same revision with a subsequent incomplete resource commit.
    expect(followerConvergence(reportedA, completedA, true).reached).toBe(false);
    expect(followerConvergence(reportedA, completedA, false).reached).toBe(true);

    // Verify StateRepository.hasIncompleteResourceCommits tracks uncommitted per-action runs.
    const root = temporaryRoot("partial-convergence");
    const source = await startSource(root, (folder) => authorFolder(folder, {}, {
      "AGENTS.md": "Revision A\n",
    }));
    const follower = await enroll(root, source, { name: "Partial follower", harnesses: ["claude-code"] });
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    const repoLayer = stateRepositoryLayer(follower.state);
    const applied = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) => repo.loadAppliedResources(follower.follower.id)).pipe(Effect.provide(repoLayer)),
    );
    expect(await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) => repo.hasIncompleteResourceCommits(follower.follower.id)).pipe(Effect.provide(repoLayer)),
    )).toBe(false);

    // Simulate a killed sync that committed one resource under a run id absent from synchronization_runs.
    const interruptedRun = Schema.decodeUnknownSync(RunId)("run-killed-midway");
    await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) =>
        repo.recordAppliedResourceChange(follower.follower.id, interruptedRun, { kind: "applied", record: applied[0]! })
      ).pipe(Effect.provide(repoLayer)),
    );
    expect(await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) => repo.hasIncompleteResourceCommits(follower.follower.id)).pipe(Effect.provide(repoLayer)),
    )).toBe(true);

    // A subsequent converged sync clears incomplete-commit tracking.
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) => repo.hasIncompleteResourceCommits(follower.follower.id)).pipe(Effect.provide(repoLayer)),
    )).toBe(false);

    // Removal-only partial commits (deleting an applied_resources row before run completion)
    // must also mark the follower as having incomplete commits until a converged run reconciles it.
    const interruptedRemovalRun = Schema.decodeUnknownSync(RunId)("run-killed-during-removal");
    await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) =>
        repo.recordAppliedResourceChange(follower.follower.id, interruptedRemovalRun, {
          kind: "removed",
          resource: applied[0]!.resource,
        })
      ).pipe(Effect.provide(repoLayer)),
    );
    expect(await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) => repo.hasIncompleteResourceCommits(follower.follower.id)).pipe(Effect.provide(repoLayer)),
    )).toBe(true);
    expect((await follower.apply()).outcome).toMatchObject({ outcome: "Converged" });
    expect(await Effect.runPromise(
      Effect.flatMap(StateRepository, (repo) => repo.hasIncompleteResourceCommits(follower.follower.id)).pipe(Effect.provide(repoLayer)),
    )).toBe(false);
  });
});
