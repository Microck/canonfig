import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  type PathLike,
  type StatsFs,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { access, mkdir, readFile, writeFile, type statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect, Fiber, Layer, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { describeRuntimeError } from "../../src/cli/failure-taxonomy.ts";
import { temporaryEntryName } from "../../src/machine/temporary-entries.ts";
import {
  ActionId,
  AgentTaskId,
  ContentDigest,
  FollowerId,
  ProfileId,
  ProfileRevisionId,
  ResourceId,
  RunId,
  resourcesOwner,
  surfaceResourceId,
} from "../../src/domain/brand.ts";
import { FollowerIdentity } from "../../src/domain/identity.ts";
import type { ProfileRevision, PublishedResource } from "../../src/domain/profile.ts";
import type {
  AutomaticRecipeMethod,
  RecipeIndexPolicy,
  RecipeSource,
} from "../../src/domain/resource.ts";
import type {
  ActionDetail,
  SynchronizationOutcome,
} from "../../src/domain/synchronization.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { ExecutableNotFoundError, FileSizeLimitError, MachineFilesystemError, UnconfirmedPublicationError } from "../../src/machine/machine-state.errors.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import {
  canonicalJson,
  directoryEntriesDigest,
  directoryVerificationDigest,
  sha256BytesHex,
  sha256Hex,
} from "../../src/profile/profile-codec.ts";
import type { JsonValue } from "../../src/profile/profile-codec.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import { observeFollowerResource } from "../../src/synchronization/observation.ts";
import { planSynchronization } from "../../src/synchronization/planner.ts";
import { RollbackCleanupError } from "../../src/synchronization/synchronization.errors.ts";
import {
  defaultSynchronizationExecutionLimits,
  executionContexts,
  removeRunTemporaryEntries,
  preflightDisk,
  preflightPathLengths,
} from "../../src/synchronization/executor.ts";
import {
  getConfigPath,
  parseConfigDocument,
  serializeConfigDocument,
  setConfigPath,
} from "../../src/synchronization/config-codec.ts";
import {
  prepareResourceAction,
  restoreRollbackReference,
  verifyResource,
  type ResourceExecutionContext,
} from "../../src/synchronization/resource-executors.ts";
import { runSynchronization } from "../../src/synchronization/synchronization.ts";
import type {
  DesiredResource,
  PlanningProfileRevision,
  SynchronizationArtifact,
  SynchronizationRunInput,
} from "../../src/synchronization/synchronization.types.ts";
import type { AgentResolutionOutcome } from "../../src/agent/agent-resolution.types.ts";

const decode = Schema.decodeUnknownSync;
const temporaryDirectories: Array<string> = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "canonfig-run-"));
  temporaryDirectories.push(directory);
  return directory;
};

interface Fixture {
  readonly root: string;
  readonly database: string;
  readonly target: string;
  readonly revision: PlanningProfileRevision;
  readonly artifact: SynchronizationArtifact;
  readonly input: SynchronizationRunInput;
}

const fileFixture = (
  root: string,
  run = "run-1",
  observedDigest?: string | undefined,
  content = new TextEncoder().encode("canonical content"),
): Fixture => {
  const digest = sha256BytesHex(content);
  const target = join(root, "home", "settings.json");
  const resource: PublishedResource = {
    id: decode(ResourceId)("settings"),
    kind: "file",
    policy: "replace",
    target,
    dependsOn: [],
    blobs: [],
  };
  const baseRevision: ProfileRevision = {
    id: decode(ProfileRevisionId)("revision-1"),
    profileId: decode(ProfileId)("profile-1"),
    sequence: 1,
    canonicalBytes: "{}",
    digest,
    signature: "test-signature",
    publishedAt: "2026-08-15T00:00:00Z",
    resources: [resource],
    groups: [],
  };
  const desired: DesiredResource = {
    kind: "file",
    digest,
    executable: false,
    mode: 0o600,
  };
  const revision: PlanningProfileRevision = {
    ...baseRevision,
    desired: [{
      resource: resource.id,
      desired,
      verification: { method: "digest", digest },
    }],
    blobs: [],
  };
  const follower = decode(FollowerId)("follower-1");
  const plan = Effect.runSync(planSynchronization({
    revision,
    follower,
    observedState: {
      platform: "linux",
      resources: [{
        resource: resource.id,
        observed: observedDigest === undefined
          ? { state: "absent" }
          : {
            state: "present",
            objectKind: "regular",
            digest: decode(ContentDigest)(observedDigest),
            executable: false,
            mode: 0o600,
          },
      }],
      availableBlobs: [],
    },
    appliedResources: [],
  }));
  const artifact = { digest, content };
  return {
    root,
    database: join(root, "state.sqlite"),
    target,
    revision,
    artifact,
    input: {
      id: decode(RunId)(run),
      plan,
      revision,
      artifacts: [artifact],
    },
  };
};

const agentFixture = (root: string): Fixture => {
  const target = join(root, "home", "agent-tool");
  const resource: PublishedResource = {
    id: decode(ResourceId)("agent-tool"),
    kind: "tool",
    policy: "ensure",
    target,
    dependsOn: [],
    blobs: [],
  };
  const revision: PlanningProfileRevision = {
    id: decode(ProfileRevisionId)("revision-agent"),
    profileId: decode(ProfileId)("profile-agent"),
    sequence: 1,
    canonicalBytes: "{}",
    digest: decode(ContentDigest)(sha256Hex("{}")),
    signature: "test-signature",
    publishedAt: "2026-08-15T00:00:00Z",
    resources: [resource],
    groups: [],
    desired: [{
      resource: resource.id,
      desired: {
        kind: "tool",
        toolId: "agent-tool",
        recipes: [],
        loginRequired: false,
      },
      verification: {
        method: "executable-present",
        executable: "agent-tool",
      },
    }],
    blobs: [],
  };
  const task = {
    id: decode(AgentTaskId)("agent:agent-tool:0"),
    resource: resource.id,
    summary: "Resolve agent tool",
    desiredOutcome: "Make agent-tool available",
    observedEvidence: ["Observed state: absent"],
    allowedPaths: [target],
    allowedExecutables: ["agent-tool"],
    executableAuthorizations: [{
      executable: "agent-tool",
      behavior: "leaf" as const,
    }],
    allowedOrigins: [],
    forbidden: ["elevation", "login", "restart", "reboot"] as const,
    timeLimitSeconds: 30,
    outputLimitBytes: 4096,
    verification: { command: ["agent-tool", "--version"] },
  };
  const action = {
    id: decode(ActionId)("action:agent-tool:0:agent-task"),
    resource: resource.id,
    kind: "agent-task" as const,
    detail: {
      kind: "agent-task" as const,
      taskId: task.id,
      summary: task.summary,
    },
    before: [],
  };
  const body = {
    revision: revision.id,
    follower: follower.id,
    requiredBlobs: [],
    actions: [action],
    agentTasks: [task],
  };
  const encoded = canonicalJson(Schema.decodeUnknownSync(Schema.MutableJson)(body));
  const persistedPlan = {
    ...body,
    encoded,
    digest: sha256Hex(encoded),
  };
  return {
    root,
    database: join(root, "state.sqlite"),
    target,
    revision,
    artifact: { digest: "unused", content: new Uint8Array() },
    input: {
      id: decode(RunId)("run-agent"),
      plan: persistedPlan,
      revision,
      artifacts: [],
    },
  };
};

const mirrorContext = (
  root: string,
  target: string,
  relative: string,
  content: string,
): ResourceExecutionContext => {
  const bytes = new TextEncoder().encode(content);
  const digest = decode(ContentDigest)(sha256BytesHex(bytes));
  const resource = decode(ResourceId)("managed-directory");
  return {
    run: decode(RunId)("run-mirror"),
    action: {
      id: decode(ActionId)("action:managed-directory:0:mirror"),
      resource,
      kind: "mirror-directory",
      detail: {
        kind: "mirror-directory",
        target,
        adds: [relative],
        removes: [],
      },
      before: [],
    },
    resource: {
      id: resource,
      kind: "directory",
      policy: "mirror-owned",
      target,
      dependsOn: [],
      blobs: [],
    },
    desired: {
      kind: "directory",
      mode: 0o755,
      directories: [],
      files: [{ path: relative, digest, executable: false, mode: 0o644 }],
    },
    verification: { method: "digest", digest },
    artifacts: new Map([[digest, { digest, content: bytes }]]),
    limits: defaultSynchronizationExecutionLimits,
  };
};

const follower = decode(FollowerIdentity)({
  id: "follower-1",
  name: "Follower",
  groups: [],
  revoked: false,
  credentialReference: "secure-store://follower",
  enrolledAt: "2026-08-15T00:00:00Z",
});

const machineLayer = (root: string) =>
  linuxMachineStateLayer({
    environment: [
      { name: "HOME", value: join(root, "home") },
      { name: "PATH", value: join(root, "bin") },
    ],
    credentialDirectory: join(root, "credentials"),
  });

const applicationLayer = (
  fixture: Fixture,
  machine = machineLayer(fixture.root),
) =>
  Layer.merge(stateRepositoryLayer(fixture.database), machine);

const seedAndRun = (
  fixture: Fixture,
  machine = machineLayer(fixture.root),
): Promise<SynchronizationOutcome> =>
  Effect.runPromise(
    Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.registerFollower({ follower });
      const {
        removedResources: _,
        desired: __,
        blobs: ___,
        ...persistableRevision
      } = fixture.revision;
      yield* repository.publishRevision({ revision: persistableRevision });
      return yield* runSynchronization(fixture.input);
    }).pipe(
      Effect.provide(applicationLayer(fixture, machine)),
    ),
  );

const actionRows = (databasePath: string) => {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const rows = database.prepare(`
    SELECT state, verification_json, rollback_reference, removed_resource_json
    FROM action_journal
    ORDER BY sequence
  `).all();
  database.close();
  return rows;
};

const decorateMachine = (
  root: string,
  transform: (service: MachineState["Service"]) => MachineState["Service"],
) =>
  Layer.effect(
    MachineState,
    Effect.map(MachineState, transform),
  ).pipe(Layer.provide(machineLayer(root)));

const windowsNativeShim = '@ECHO off\r\n"%~dp0node_modules\\agent-browser\\bin\\agent-browser-win32-x64.exe" %*\r\n';

const windowsVerifierFixture = (
  shim: string,
  options: {
    readonly object?: "symlink" | "reparse-point" | "directory";
    readonly objectPath?: string;
    readonly exitCode?: number;
    readonly output?: string;
    readonly shimDirectory?: string;
  } = {},
) => {
  const home = "C:\\Users\\fixture";
  const prefix = win32.join(home, "AppData", "Roaming", "npm");
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const npmCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
  const packagePrefix = options.shimDirectory ?? prefix;
  const launcher = win32.join(packagePrefix, "agent-browser.cmd");
  const native = win32.join(packagePrefix, "node_modules", "agent-browser", "bin", "agent-browser-win32-x64.exe");
  const npmCmd = "C:\\Program Files\\nodejs\\npm.cmd";
  const files = new Map([
    [npmCmd, "@echo off\r\n"],
    [node, "native Node fixture"],
    [npmCli, "npm entrypoint fixture"],
    [launcher, shim],
    [native, "native verifier fixture"],
  ]);
  const invocations: Array<{ readonly executable: string; readonly arguments: ReadonlyArray<string> }> = [];
  const machine = decorateMachine(temporaryDirectory(), (service) => ({
    ...service,
    userDirectories: () => Effect.succeed({
      home: { platform: "windows", absolute: home },
      config: { platform: "windows", absolute: win32.join(home, "AppData", "Roaming") },
      data: { platform: "windows", absolute: win32.join(home, "AppData", "Local") },
      cache: { platform: "windows", absolute: win32.join(home, "AppData", "Local", "Cache") },
    }),
    normalizePath: ({ path, base }) => Effect.succeed({
      platform: "windows",
      absolute: win32.resolve(base?.absolute ?? home, path),
    }),
    inspectPath: (path) => {
      if (options.object !== undefined && path.absolute === (options.objectPath ?? native)) {
        return Effect.succeed({ kind: options.object });
      }
      if (files.has(path.absolute)) return Effect.succeed({ kind: "regular" });
      if ([...files.keys()].some((file) => file.startsWith(`${path.absolute}\\`))) {
        return Effect.succeed({ kind: "directory" });
      }
      return Effect.fail(new MachineFilesystemError({
        operation: "inspect fixture path", path: path.absolute, message: "ENOENT",
      }));
    },
    readFile: ({ path, maximumBytes, prefixBytes }) => {
      const text = files.get(path.absolute);
      if (text === undefined) return Effect.fail(new MachineFilesystemError({
        operation: "read fixture file", path: path.absolute, message: "ENOENT",
      }));
      const bytes = new TextEncoder().encode(text);
      if (bytes.length > maximumBytes) return Effect.fail(new FileSizeLimitError({
        path: path.absolute, maximumBytes,
      }));
      return Effect.succeed(prefixBytes === undefined ? bytes : bytes.slice(0, prefixBytes));
    },
    findExecutable: (query) => {
      if (query.name === "npm") {
        return Effect.succeed({ name: "npm", path: { platform: "windows", absolute: npmCmd } });
      }
      expect(["agent-browser", "agent-browser.cmd"]).toContain(query.name);
      expect(query.installMethods).toEqual([{ method: "npm", installer: { platform: "windows", absolute: node } }]);
      if (query.searchPath !== undefined && packagePrefix !== prefix) {
        return Effect.fail(new ExecutableNotFoundError({ executable: query.name, searched: [prefix] }));
      }
      return Effect.succeed({ name: query.name, path: { platform: "windows", absolute: launcher } });
    },
    runProcess: (input) => {
      invocations.push({ executable: input.executable.absolute, arguments: input.arguments });
      // Only model the package's native verifier or its bound Node interpreter.
      // Running a shell, the shim, or a PATH shadow is a fixture failure.
      expect([native, node]).toContain(input.executable.absolute);
      return Effect.succeed({
        exitCode: options.exitCode ?? 0, signal: null,
        standardOutput: new TextEncoder().encode(options.output ?? "agent-browser 1.2.3"),
        standardError: new Uint8Array(),
      });
    },
  }));
  const id = decode(ResourceId)("agent-browser");
  const context: ResourceExecutionContext = {
    run: decode(RunId)("run-windows-native-verifier"),
    action: {
      id: decode(ActionId)("action:agent-browser:0"), resource: id, kind: "no-op",
      detail: { kind: "no-op", reason: "tool already present" }, before: [],
    },
    resource: { id, kind: "tool", policy: "ensure", target: "agent-browser", dependsOn: [], blobs: [] },
    desired: {
      kind: "tool", toolId: "agent-browser", loginRequired: false,
      recipes: [{ platform: "windows", method: "npm", package: "agent-browser", version: "1.2.3" }],
    },
    verification: { method: "command", command: ["agent-browser", "--version"], expectContains: "1.2.3" },
    artifacts: new Map(), limits: defaultSynchronizationExecutionLimits,
  };
  return { context, machine, invocations, native, node };
};

const reencodePlan = (
  plan: SynchronizationRunInput["plan"],
): SynchronizationRunInput["plan"] => {
  const encoded = canonicalJson(Schema.decodeUnknownSync(Schema.MutableJson)(
    JSON.parse(JSON.stringify({
      revision: plan.revision,
      follower: plan.follower,
      requiredBlobs: plan.requiredBlobs,
      actions: plan.actions,
      agentTasks: plan.agentTasks,
    })),
  ));
  return { ...plan, encoded, digest: sha256Hex(encoded) };
};

const installerInvocation = async (
  method: string,
  packageName: string,
  version?: string | undefined,
  onInvocation?: () => void,
  onLookup?: () => void,
  source?: RecipeSource | undefined,
  _unused?: undefined,
  indexPolicy?: RecipeIndexPolicy | undefined,
) => {
  const root = temporaryDirectory();
  const executableQueries: Array<string> = [];
  const invocations: Array<{ readonly executable: string; readonly arguments: ReadonlyArray<string> }> = [];
  const environments: Array<ReadonlyArray<{ readonly name: string; readonly value: string }>> = [];
  const machine = decorateMachine(root, (service) => ({
    ...service,
    findExecutable: ({ name }) => {
      onLookup?.();
      executableQueries.push(name);
      return Effect.succeed({
        name,
        path: { platform: "linux", absolute: join(root, "bin", name) },
      });
    },
    runProcess: (input) => {
      onInvocation?.();
      invocations.push({
        executable: input.executable.absolute,
        arguments: input.arguments,
      });
      environments.push(input.environment ?? []);
      return Effect.succeed({
        exitCode: 0,
        signal: null,
        standardOutput: new Uint8Array(),
        standardError: new Uint8Array(),
      });
    },
  }));
  const resourceId = decode(ResourceId)("tool");
  let detail: Extract<ActionDetail, { readonly kind: "install-tool" }>;
  if (version === undefined) {
    detail = {
      kind: "install-tool" as const,
      toolId: "tool",
      // SAFETY: This helper deliberately injects hostile method strings to
      // verify the execution boundary rejects them before lookup or spawn.
      method: method as AutomaticRecipeMethod,
      package: packageName,
    };
  } else {
    detail = {
      kind: "install-tool" as const,
      toolId: "tool",
      method,
      package: packageName,
      version,
    };
  }
  if (source !== undefined) Object.assign(detail, { source });
  if (indexPolicy !== undefined) Object.assign(detail, { indexPolicy });
  const context: ResourceExecutionContext = {
    run: decode(RunId)(`run-${method}`),
    action: {
      id: decode(ActionId)(`action:tool:0:install-${method}`),
      resource: resourceId,
      kind: "install-tool",
      detail,
      before: [],
    },
    resource: {
      id: resourceId,
      kind: "tool",
      policy: "ensure",
      target: "tool",
      dependsOn: [],
      blobs: [],
    },
    desired: {
      kind: "tool",
      toolId: "tool",
      recipes: [],
      loginRequired: false,
    },
    verification: { method: "executable-present", executable: "tool" },
    artifacts: new Map(),
    limits: defaultSynchronizationExecutionLimits,
  };
  await Effect.runPromise(
    Effect.gen(function*() {
      const prepared = yield* prepareResourceAction(context);
      yield* prepared.execute;
    }).pipe(Effect.provide(machine)),
  );
  return { executableQueries, invocations, environments };
};

const realUvInstallerContext = (
  root: string,
  packageName: string,
  indexPolicy?: RecipeIndexPolicy | undefined,
): ResourceExecutionContext => {
  const resourceId = decode(ResourceId)("uv-tool");
  const baseDetail = {
    kind: "install-tool" as const,
    toolId: "uv-tool",
    method: "uv" as const,
    package: packageName,
    version: "1.2.3",
  };
  const detail = indexPolicy === undefined
    ? baseDetail
    : { ...baseDetail, indexPolicy };
  return {
    run: decode(RunId)("run-uv-real"),
    action: {
      id: decode(ActionId)("action:uv-tool:0:install-uv"),
      resource: resourceId,
      kind: "install-tool",
      detail,
      before: [],
    },
    resource: {
      id: resourceId,
      kind: "tool",
      policy: "ensure",
      target: join(root, "home", "uv-tool"),
      dependsOn: [],
      blobs: [],
    },
    desired: {
      kind: "tool",
      toolId: "uv-tool",
      recipes: [],
      loginRequired: false,
    },
    verification: { method: "executable-present", executable: "uv-tool" },
    artifacts: new Map(),
    limits: defaultSynchronizationExecutionLimits,
  };
};

describe("synchronization apply run", () => {
  it("reports the installer's own last output lines, redacted, when it fails", async () => {
    const root = temporaryDirectory();
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "uv"),
      `#!${process.execPath}
for (let line = 1; line <= 30; line += 1) process.stderr.write("resolver noise " + line + "\\n");
process.stderr.write("  auth token=hunter2-secret\\n");
process.stderr.write("error: Distribution sqlparse==0.1.19 can't be installed because it has no usable wheels\\n");
process.exit(1);
`,
    );
    chmodSync(join(bin, "uv"), 0o755);
    const machine = linuxMachineStateLayer({
      environment: [
        { name: "HOME", value: join(root, "home") },
        { name: "PATH", value: bin },
      ],
    });
    const error = await Effect.runPromise(
      Effect.gen(function*() {
        const prepared = yield* prepareResourceAction(realUvInstallerContext(root, "sqlparse"));
        return yield* prepared.execute;
      }).pipe(Effect.provide(machine), Effect.flip),
    );

    expect(error.message).toContain("installer uv exited with 1");
    expect(error.message).toContain("sqlparse==0.1.19 can't be installed because it has no usable wheels");
    expect(error.message).toContain("token=[REDACTED]");
    expect(error.message).not.toContain("hunter2-secret");
    // Bounded to the tail: the earliest lines are dropped.
    expect(error.message).not.toContain("resolver noise 1\n");
    expect(error.message).toContain("resolver noise 30");
  });

  describe("tool verifier lookup", () => {
    const ruffContext = (root: string): ResourceExecutionContext => {
      const context = realUvInstallerContext(root, "ruff");
      return {
        ...context,
        desired: {
          kind: "tool",
          toolId: "ruff",
          recipes: [{ platform: "linux", method: "uv", package: "ruff", version: "0.6.9" }],
          loginRequired: false,
        },
        verification: {
          method: "command",
          command: ["ruff", "rule", "F401"],
          expectContains: "unused-import",
        },
      };
    };
    const machineWithoutLocalBin = (root: string) => {
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      // A scheduler-bounded PATH: nothing under the home directory.
      return linuxMachineStateLayer({
        environment: [
          { name: "HOME", value: join(root, "home") },
          { name: "PATH", value: bin },
        ],
      });
    };

    it("finds a tool that exists only in the uv tool bin directory", async () => {
      const root = temporaryDirectory();
      const localBin = join(root, "home", ".local", "bin");
      mkdirSync(localBin, { recursive: true });
      writeFileSync(join(localBin, "ruff"), "#!/bin/sh\necho 'unused-import (F401)'\n");
      chmodSync(join(localBin, "ruff"), 0o755);

      const verification = await Effect.runPromise(
        verifyResource(ruffContext(root)).pipe(Effect.provide(machineWithoutLocalBin(root))),
      );

      expect(verification).toMatchObject({ passed: true, method: "command:ruff", exitCode: 0 });
    });

    it("keeps an unrelated output assertion private when a newer tool stays installed", async () => {
      const root = temporaryDirectory();
      const context = ruffContext(root);
      const verification = await Effect.runPromise(verifyResource({
        ...context,
        action: { ...context.action, kind: "no-op", detail: { kind: "no-op", keptNewerThan: "0.6.9" } },
        verification: { method: "command", command: ["/bin/echo", "private-output"], expectContains: "private-check" },
      }).pipe(Effect.provide(machineWithoutLocalBin(root))));
      expect(verification).toEqual({
        passed: false, method: "command:/bin/echo", exitCode: 0,
        reason: "verification command exited with code 0 but its output did not contain the expected text.",
      });
    });

    it("names every directory it searched when the tool is missing", async () => {
      const root = temporaryDirectory();

      const verification = await Effect.runPromise(
        verifyResource(ruffContext(root)).pipe(Effect.provide(machineWithoutLocalBin(root))),
      );

      expect(verification.passed).toBe(false);
      expect(verification.reason).toBe(
        `verification executable ruff was not found (searched: ${join(root, "home", ".local", "bin")}, ${
          join(root, "bin")
        })`,
      );
    });
  });

  it.each([
    "http://packages.example.test/repository/simple",
    "https://packages.example.test/repository/simple#fragment",
    "https://user:password@packages.example.test/repository/simple",
    "https://packages.example.test/repository/packages",
    "https://packages.example.test/simple/extra",
  ])("rejects an unreviewed or unsafe uv index before lookup or spawn: %s", async (url) => {
    let lookedUp = false;
    let spawned = false;
    await expect(installerInvocation(
      "uv",
      "tool",
      "1.2.3",
      () => {
        spawned = true;
      },
      () => {
        lookedUp = true;
      },
      undefined,
      undefined,
      {
        url,
        reviewedBy: "security-reviewer",
        reviewedAt: "2026-08-18T00:00:00Z",
      },
    )).rejects.toMatchObject({
      _tag: "InvalidExecutionPlanError",
    });
    expect(lookedUp).toBe(false);
    expect(spawned).toBe(false);
  });

  it("bounds a command verification by the local process limit, not the transport timeout", async () => {
    // The follower used to pass scheduledInvocation.timeoutMilliseconds here,
    // a 10 second HTTP timeout, so any installer or `command` verification that
    // ran longer was killed and the run ended Failed.
    const root = temporaryDirectory();
    const context: ResourceExecutionContext = {
      run: decode(RunId)("run-command-timeout"),
      action: {
        id: decode(ActionId)("action:slow-tool:0"),
        resource: decode(ResourceId)("slow-tool"),
        kind: "no-op",
        detail: { kind: "no-op", reason: "tool already present" },
        dependsOn: [],
      },
      resource: {
        id: decode(ResourceId)("slow-tool"),
        kind: "tool",
        policy: "ensure",
        target: "slow-tool",
        dependsOn: [],
        blobs: [],
      },
      desired: {
        kind: "tool",
        toolId: "slow-tool",
        recipes: [],
        loginRequired: false,
      },
      verification: { method: "command", command: ["/bin/sleep", "1.5"] },
      artifacts: new Map(),
      limits: defaultSynchronizationExecutionLimits,
    };

    const passed = await Effect.runPromise(
      verifyResource(context).pipe(Effect.provide(machineLayer(root))),
    );
    expect(passed.passed).toBe(true);

    // The limit is genuinely what bounds it: a limit below the runtime fails.
    const timedOut = await Effect.runPromise(
      verifyResource({
        ...context,
        limits: { ...defaultSynchronizationExecutionLimits, processTimeoutMilliseconds: 200 },
      }).pipe(Effect.provide(machineLayer(root))),
    );
    expect(timedOut).toEqual({ passed: false, method: "command:/bin/sleep", reason: "verification command timed out after 200 ms" });

    // The agent executor holds just this item on a process error. A negative
    // verification result would instead stop the rest of the run.
    const agent = await Effect.runPromise(verifyResource({
      ...context,
      action: {
        ...context.action, kind: "agent-task",
        detail: { kind: "agent-task", taskId: decode(AgentTaskId)("agent:slow-tool:0"), summary: "Install slow-tool" },
      },
      limits: { ...defaultSynchronizationExecutionLimits, processTimeoutMilliseconds: 200 },
    }).pipe(Effect.flip, Effect.provide(machineLayer(root))));
    expect(agent).toMatchObject({ _tag: "ProcessTimeoutError", timeoutMilliseconds: 200 });
  });

  it("verifies a standard Windows npm native shim without a shell and preserves argument boundaries", async () => {
    const fixture = windowsVerifierFixture(windowsNativeShim);
    const arguments_ = ["--version", "two words", "", "literal&|<>^", "%PATH%", '"quoted"', "trailing\\"];
    const result = await Effect.runPromise(verifyResource({
      ...fixture.context,
      verification: { method: "command", command: ["agent-browser", ...arguments_], expectContains: "1.2.3" },
    }).pipe(Effect.provide(fixture.machine)));
    expect(result.passed).toBe(true);
    expect(fixture.invocations).toEqual([{ executable: fixture.native, arguments: arguments_ }]);
  });

  it.each([
    ["conflicting native entrypoints", windowsNativeShim + '"%~dp0node_modules\\agent-browser\\other.exe" %*\r\n'],
    ["mixed native and Node entrypoints", windowsNativeShim + 'node "%~dp0\\node_modules\\agent-browser\\cli.js" %*\r\n'],
    ["shell prelude", "echo unexpected\r\n" + windowsNativeShim],
    ["shell suffix", windowsNativeShim.trimEnd() + " & calc.exe\r\n"],
    ["fixed extra arguments", windowsNativeShim.replace(" %*", " --unsafe %*")],
    ["environment expansion", windowsNativeShim.replace("bin\\", "%PAYLOAD%\\")],
    ["delayed expansion", windowsNativeShim.replace("bin\\", "!PAYLOAD!\\")],
    ["parent traversal", windowsNativeShim.replace("bin\\", "bin\\..\\..\\..\\")],
    ["absolute entrypoint", '@ECHO off\r\n"C:\\outside\\tool.exe" %*\r\n'],
    ["different package", windowsNativeShim.replace("node_modules\\agent-browser\\", "node_modules\\other-package\\")],
    ["package prefix collision", windowsNativeShim.replace("node_modules\\agent-browser\\", "node_modules\\agent-browser-extra\\")],
    ["alternate data stream", windowsNativeShim.replace("bin\\", "bin:stream\\")],
    ["unsupported batch script", windowsNativeShim.replace(".exe", ".bat")],
    ["unsupported launcher variable", '@ECHO off\r\n"%NATIVE%" %*\r\n'],
  ])("rejects a Windows npm native shim with %s before spawning", async (_reason, shim) => {
    const fixture = windowsVerifierFixture(shim);
    await expect(Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine))))
      .rejects.toMatchObject({ _tag: "InvalidExecutionPlanError" });
    expect(fixture.invocations).toEqual([]);
  });

  it("rejects a Windows npm native shim whose shell suffix is beyond the bounded header", async () => {
    const fixture = windowsVerifierFixture(windowsNativeShim + "\r\n".repeat(2048) + "calc.exe\r\n");
    await expect(Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine))))
      .rejects.toMatchObject({ _tag: "FileSizeLimitError" });
    expect(fixture.invocations).toEqual([]);
  });

  it("rejects a Windows npm shim with a native launch beyond the bounded Node prefix", async () => {
    const fixture = windowsVerifierFixture(
      'node "%~dp0\\node_modules\\agent-browser\\cli.js" %*\r\n' + "\r\n".repeat(2048) + windowsNativeShim,
    );
    await expect(Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine))))
      .rejects.toMatchObject({ _tag: "FileSizeLimitError" });
    expect(fixture.invocations).toEqual([]);
  });

  it("rejects a Windows npm native package from an unrelated PATH directory", async () => {
    const fixture = windowsVerifierFixture(windowsNativeShim, { shimDirectory: "C:\\unrelated" });
    await expect(Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine))))
      .rejects.toMatchObject({ _tag: "InvalidExecutionPlanError" });
    expect(fixture.invocations).toEqual([]);
  });

  it.each(["symlink", "reparse-point", "directory"] as const)(
    "rejects a Windows npm native entrypoint that is a %s",
    async (object) => {
      const fixture = windowsVerifierFixture(windowsNativeShim, { object });
      await expect(Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine))))
        .rejects.toMatchObject({ _tag: "InvalidExecutionPlanError" });
      expect(fixture.invocations).toEqual([]);
    },
  );

  it("rejects a Windows npm native package directory that redirects outside its tree", async () => {
    const fixture = windowsVerifierFixture(windowsNativeShim, {
      object: "reparse-point",
      objectPath: "C:\\Users\\fixture\\AppData\\Roaming\\npm\\node_modules\\agent-browser",
    });
    await expect(Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine))))
      .rejects.toMatchObject({ _tag: "InvalidExecutionPlanError" });
    expect(fixture.invocations).toEqual([]);
  });

  it.each([
    { exitCode: 1, output: "agent-browser 1.2.3" },
    { exitCode: 0, output: "agent-browser wrong-version" },
  ])("keeps Windows npm native verifier failure visible: %j", async (options) => {
    const fixture = windowsVerifierFixture(windowsNativeShim, options);
    const result = await Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine)));
    expect(result.passed).toBe(false);
    expect(fixture.invocations).toEqual([{ executable: fixture.native, arguments: ["--version"] }]);
  });

  it("keeps Windows npm Node-script verification bound to the approved Node executable", async () => {
    const fixture = windowsVerifierFixture('@ECHO off\r\nnode "%~dp0\\node_modules\\agent-browser\\cli.js" %*\r\n');
    const result = await Effect.runPromise(verifyResource(fixture.context).pipe(Effect.provide(fixture.machine)));
    expect(result.passed).toBe(true);
    expect(fixture.invocations).toEqual([{
      executable: fixture.node,
      arguments: ["C:\\Users\\fixture\\AppData\\Roaming\\npm\\node_modules\\agent-browser\\cli.js", "--version"],
    }]);
  });

  it("verifies an executable-present check that names a path", async () => {
    // Observation reports such a tool present by inspecting the path, so the
    // planner plans a no-op. Verification called findExecutable, which searches
    // PATH and refuses any name containing a separator, so the no-op could
    // never pass and the run ended Failed.
    const root = temporaryDirectory();
    const toolPath = join(root, "opt", "vendor-tool");
    await mkdir(dirname(toolPath), { recursive: true });
    await writeFile(toolPath, "#!/bin/sh\nexit 0\n");
    chmodSync(toolPath, 0o755);

    const context: ResourceExecutionContext = {
      run: decode(RunId)("run-executable-path"),
      action: {
        id: decode(ActionId)("action:vendor-tool:0"),
        resource: decode(ResourceId)("vendor-tool"),
        kind: "no-op",
        detail: { kind: "no-op", reason: "tool already present" },
        dependsOn: [],
      },
      resource: {
        id: decode(ResourceId)("vendor-tool"),
        kind: "tool",
        policy: "ensure",
        target: toolPath,
        dependsOn: [],
        blobs: [],
      },
      desired: {
        kind: "tool",
        toolId: "vendor-tool",
        recipes: [],
        loginRequired: false,
      },
      verification: { method: "executable-present", executable: toolPath },
      artifacts: new Map(),
      limits: defaultSynchronizationExecutionLimits,
    };

    const verification = await Effect.runPromise(
      verifyResource(context).pipe(Effect.provide(machineLayer(root))),
    );
    expect(verification.passed).toBe(true);
    // npm links global bin entries to scripts in its package tree on POSIX.
    const npmShim = join(root, "opt", "npm-tool");
    symlinkSync(toolPath, npmShim);
    const linked = await Effect.runPromise(
      verifyResource({
        ...context,
        resource: { ...context.resource, target: npmShim },
        verification: { method: "executable-present", executable: npmShim },
      }).pipe(Effect.provide(machineLayer(root))),
    );
    expect(linked.passed).toBe(true);

    // A path that exists but is not executable still fails.
    const dataPath = join(root, "opt", "not-a-tool");
    await writeFile(dataPath, "data\n");
    chmodSync(dataPath, 0o644);
    const rejected = await Effect.runPromise(
      verifyResource({
        ...context,
        verification: { method: "executable-present", executable: dataPath },
      }).pipe(Effect.provide(machineLayer(root))),
    );
    expect(rejected.passed).toBe(false);
    const unsafeShim = join(root, "opt", "non-executable-shim");
    symlinkSync(dataPath, unsafeShim);
    const unsafe = await Effect.runPromise(
      verifyResource({
        ...context,
        verification: { method: "executable-present", executable: unsafeShim },
      }).pipe(Effect.provide(machineLayer(root))),
    );
    expect(unsafe.passed).toBe(false);

    const cyclicShim = join(root, "opt", "cyclic-shim");
    symlinkSync(cyclicShim, cyclicShim);
    const cyclic = await Effect.runPromise(
      verifyResource({
        ...context,
        verification: { method: "executable-present", executable: cyclicShim },
      }).pipe(Effect.provide(machineLayer(root))),
    );
    expect(cyclic.passed).toBe(false);
  });

  it("observes sibling files in order without reading through a symlink ancestor", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const outside = join(root, "outside");
    mkdirSync(managed);
    mkdirSync(join(outside, "nested"), { recursive: true });
    writeFileSync(join(outside, "nested", "private"), "outside");
    symlinkSync(outside, join(managed, "linked"));
    writeFileSync(join(managed, "first"), "one");
    writeFileSync(join(managed, "last"), "two");
    const context = mirrorContext(root, managed, "linked/nested/private", "expected");
    const observed = await Effect.runPromise(observeFollowerResource(
      { resource: { ...context.resource, policy: "replace" } }, context.desired, context.verification,
    ).pipe(Effect.provide(machineLayer(root))));
    expect(observed).toMatchObject({
      state: "directory",
      files: [
        { path: "linked", objectKind: "symlink", symlinkTo: outside },
        { path: "linked/nested", state: "absent" },
        { path: "first", digest: sha256Hex("one") },
        { path: "last", digest: sha256Hex("two") },
        { path: "linked/nested/private", state: "absent" },
      ],
    });
  });

  it("does not follow an intermediate mirror symlink outside the managed root", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const outside = join(root, "outside");
    const outsideFile = join(outside, "settings.json");
    mkdirSync(managed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(outsideFile, "outside content");
    symlinkSync(outside, join(managed, "sub"));
    const context = mirrorContext(
      root,
      managed,
      "sub/settings.json",
      "managed content",
    );

    const prepared = await Effect.runPromise(
      prepareResourceAction(context).pipe(Effect.provide(machineLayer(root))),
    );
    await expect(
      Effect.runPromise(prepared.execute.pipe(Effect.provide(machineLayer(root)))),
    ).rejects.toMatchObject({
      _tag: "MachineFilesystemError",
      operation: "mutate managed path",
    });
    expect(await readFile(outsideFile, "utf8")).toBe("outside content");
  });

  it("writes nested mirror files in-root and replaces only a final symlink", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const outside = join(root, "outside.txt");
    const target = join(managed, "nested", "settings.json");
    mkdirSync(join(managed, "nested"), { recursive: true });
    writeFileSync(outside, "outside content");
    symlinkSync(outside, target);
    const context = mirrorContext(
      root,
      managed,
      "nested/settings.json",
      "managed content",
    );

    const prepared = await Effect.runPromise(
      prepareResourceAction(context).pipe(Effect.provide(machineLayer(root))),
    );
    await Effect.runPromise(
      prepared.execute.pipe(Effect.provide(machineLayer(root))),
    );

    expect(await readFile(target, "utf8")).toBe("managed content");
    expect(await readFile(outside, "utf8")).toBe("outside content");
  });

  it("removes managed descendants before replacing their directory with a leaf", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const child = join(managed, "entry", "child.txt");
    mkdirSync(dirname(child), { recursive: true });
    writeFileSync(child, "previous child");
    const context = mirrorContext(root, managed, "entry", "replacement leaf");
    const transitionContext: ResourceExecutionContext = {
      ...context,
      action: {
        ...context.action,
        detail: {
          kind: "mirror-directory",
          target: managed,
          adds: ["entry"],
          removes: ["entry/child.txt"],
        },
      },
    };
    const layer = machineLayer(root);

    const prepared = await Effect.runPromise(
      prepareResourceAction(transitionContext).pipe(Effect.provide(layer)),
    );
    await Effect.runPromise(prepared.execute.pipe(Effect.provide(layer)));
    expect(await readFile(join(managed, "entry"), "utf8")).toBe("replacement leaf");
  });

  it.each(["regular", "executable", "symlink"] as const)(
    "does not restore an implicit directory mode onto its replacement %s",
    async (kind) => {
      const root = temporaryDirectory();
      const managed = join(root, "managed");
      const child = join(managed, "entry", "child.txt");
      mkdirSync(dirname(child), { recursive: true });
      writeFileSync(child, "previous child");
      chmodSync(dirname(child), 0o755);
      const outside = join(root, "outside-private-fixture");
      writeFileSync(outside, "synthetic private content", { mode: 0o600 });
      const base = mirrorContext(root, managed, "entry", "replacement leaf");
      const file = base.desired.files[0]!;
      const desiredFile = kind === "symlink"
        ? { ...file, digest: decode(ContentDigest)(sha256BytesHex(
          new TextEncoder().encode("../outside-private-fixture"),
        )), symlinkTo: "../outside-private-fixture" }
        : { ...file, executable: kind === "executable", mode: kind === "executable" ? 0o700 : 0o600 };
      const context: ResourceExecutionContext = {
        ...base,
        desired: { ...base.desired, files: [desiredFile] },
        action: { ...base.action, detail: {
          kind: "mirror-directory", target: managed,
          adds: ["entry"], removes: ["entry/child.txt"],
        } },
      };
      const layer = machineLayer(root);
      const prepared = await Effect.runPromise(prepareResourceAction(context).pipe(Effect.provide(layer)));
      await Effect.runPromise(prepared.execute.pipe(Effect.provide(layer)));
      expect(statSync(outside).mode & 0o7777).toBe(0o600);
      expect(readFileSync(outside, "utf8")).toBe("synthetic private content");
      if (kind === "symlink") {
        expect(readlinkSync(join(managed, "entry"))).toBe("../outside-private-fixture");
      } else {
        expect(statSync(join(managed, "entry")).mode & 0o7777)
          .toBe(kind === "executable" ? 0o700 : 0o600);
        expect(readFileSync(join(managed, "entry"), "utf8")).toBe("replacement leaf");
      }
    },
  );

  it("preserves exact file, directory, empty-directory, and relative-symlink state", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const context = mirrorContext(root, managed, "bin/tool", "#!/bin/sh\n");
    const linkDigest = decode(ContentDigest)(sha256BytesHex(new TextEncoder().encode("../bin/tool")));
    const desired = {
      kind: "directory" as const,
      mode: 0o755,
      directories: [
        { path: "bin", mode: 0o755 },
        { path: "empty", mode: 0o750 },
        { path: "links", mode: 0o755 },
      ],
      files: [
        { ...context.desired.files[0]!, mode: 0o755, executable: true },
        {
          path: "links/tool",
          digest: linkDigest,
          executable: false,
          mode: 0o777,
          symlinkTo: "../bin/tool",
        },
      ],
    };
    const exactContext: ResourceExecutionContext = {
      ...context,
      action: {
        ...context.action,
        detail: {
          kind: "mirror-directory",
          target: managed,
          adds: ["bin", "empty", "links", "bin/tool", "links/tool"],
          removes: [],
        },
      },
      desired,
      artifacts: new Map(context.artifacts),
    };

    const prepared = await Effect.runPromise(
      prepareResourceAction(exactContext).pipe(Effect.provide(machineLayer(root))),
    );
    await Effect.runPromise(prepared.execute.pipe(Effect.provide(machineLayer(root))));

    expect(statSync(managed).mode & 0o7777).toBe(0o755);
    expect(statSync(join(managed, "bin", "tool")).mode & 0o7777).toBe(0o755);
    expect(statSync(join(managed, "empty")).mode & 0o7777).toBe(0o750);
    expect(readlinkSync(join(managed, "links", "tool"))).toBe("../bin/tool");
  });

  it("defers restrictive directory modes until child mutations finish", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const context = mirrorContext(root, managed, "locked/value.txt", "managed content");
    const desired = {
      kind: "directory" as const,
      mode: 0o600,
      directories: [{ path: "locked", mode: 0o600 }],
      files: context.desired.files,
    };
    const restrictiveContext: ResourceExecutionContext = {
      ...context,
      action: {
        ...context.action,
        detail: {
          kind: "mirror-directory",
          target: managed,
          adds: ["locked", "locked/value.txt"],
          removes: [],
        },
      },
      desired,
    };

    const prepared = await Effect.runPromise(
      prepareResourceAction(restrictiveContext).pipe(Effect.provide(machineLayer(root))),
    );
    await Effect.runPromise(prepared.execute.pipe(Effect.provide(machineLayer(root))));

    expect(statSync(managed).mode & 0o7777).toBe(0o600);
    chmodSync(managed, 0o700);
    expect(statSync(join(managed, "locked")).mode & 0o7777).toBe(0o600);
    chmodSync(join(managed, "locked"), 0o700);
    expect(await readFile(join(managed, "locked", "value.txt"), "utf8"))
      .toBe("managed content");
  });

  it.each([
    {
      case: "surviving",
      adds: [],
      directories: [{ path: "locked", mode: 0o500 }],
      desiredFile: undefined,
      removes: ["locked/obsolete.txt"],
    },
    {
      case: "removed",
      adds: [],
      directories: [],
      desiredFile: undefined,
      removes: ["locked/obsolete.txt", "locked"],
    },
    {
      case: "implicitly surviving",
      adds: [],
      directories: [],
      desiredFile: { exists: true, path: "locked/keep.txt" },
      removes: ["locked/obsolete.txt"],
    },
    {
      case: "implicit add",
      adds: ["locked/new.txt"],
      directories: [],
      desiredFile: { exists: false, path: "locked/new.txt" },
      removes: [],
    },
  ])("widens restrictive $case mirror directories before mutating descendants", async ({
    adds,
    directories,
    desiredFile,
    removes,
  }) => {
    const root = temporaryDirectory();
    const managed = join(root, "managed");
    const locked = join(managed, "locked");
    const obsolete = join(locked, "obsolete.txt");
    mkdirSync(locked, { recursive: true });
    if (removes.includes("locked/obsolete.txt")) {
      writeFileSync(obsolete, "obsolete content");
    }
    if (desiredFile?.exists === true) {
      writeFileSync(join(managed, desiredFile.path), "managed content");
    }
    chmodSync(locked, 0o500);
    chmodSync(managed, 0o500);
    const baseContext = mirrorContext(
      root,
      managed,
      desiredFile?.path ?? "unused.txt",
      "managed content",
    );
    if (baseContext.desired.kind !== "directory") throw new Error("expected directory context");
    const context: ResourceExecutionContext = {
      ...baseContext,
      action: {
        ...baseContext.action,
        detail: {
          kind: "mirror-directory",
          target: managed,
          adds,
          removes,
        },
      },
      desired: {
        kind: "directory",
        mode: 0o500,
        directories,
        files: desiredFile === undefined ? [] : baseContext.desired.files,
      },
    };
    const layer = machineLayer(root);
    const prepared = await Effect.runPromise(
      prepareResourceAction(context).pipe(Effect.provide(layer)),
    );

    await Effect.runPromise(prepared.execute.pipe(Effect.provide(layer)));

    const managedMode = statSync(managed).mode & 0o7777;
    const lockedSurvives = !removes.includes("locked");
    const lockedMode = lockedSurvives ? statSync(locked).mode & 0o7777 : undefined;
    // Leave the temporary fixture removable after proving exact restoration.
    chmodSync(managed, 0o700);
    if (lockedSurvives) chmodSync(locked, 0o700);
    if (removes.length > 0) {
      await expect(access(lockedSurvives ? obsolete : locked)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    if (adds.length > 0) {
      expect(await readFile(join(managed, adds[0]!), "utf8")).toBe("managed content");
    }
    expect(managedMode).toBe(0o500);
    if (lockedSurvives) expect(lockedMode).toBe(0o500);
  });

  it("persists and later removes an explicitly owned empty directory", async () => {
    const root = temporaryDirectory();
    const base = fileFixture(root, "run-empty-directory");
    const target = join(root, "managed");
    const resource: PublishedResource = {
      id: decode(ResourceId)("managed-tree"),
      kind: "directory",
      policy: "mirror-owned",
      target,
      dependsOn: [],
      blobs: [],
    };
    const desired: DesiredResource = {
      kind: "directory",
      mode: 0o755,
      directories: [{ path: "empty", mode: 0o750 }],
      files: [],
    };
    const digest = directoryVerificationDigest([]);
    const revision: PlanningProfileRevision = {
      ...base.revision,
      resources: [resource],
      desired: [{
        resource: resource.id,
        desired,
        verification: { method: "digest", digest },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{ resource: resource.id, observed: { state: "absent" } }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const fixture: Fixture = {
      ...base,
      target,
      revision,
      input: {
        ...base.input,
        plan,
        revision,
        artifacts: [],
      },
    };

    const first = await seedAndRun(fixture);
    expect(first.outcome).toBe("Converged");
    expect(statSync(join(target, "empty")).isDirectory()).toBe(true);
    const applied = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) =>
        repository.loadAppliedResources(follower.id)
      ).pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    expect(applied[0]).toMatchObject({
      resource: resource.id,
      mode: 0o755,
      ownedFiles: [{
        path: "empty",
        digest: sha256Hex("canonfig:directory"),
        executable: true,
        mode: 0o750,
        objectKind: "directory",
      }],
    });

    const removedRevision: PlanningProfileRevision = {
      ...revision,
      id: decode(ProfileRevisionId)("revision-empty-directory-removed"),
      sequence: 2,
      removedResources: [resource.id],
    };
    const removalPlan = Effect.runSync(planSynchronization({
      revision: removedRevision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{
          resource: resource.id,
          observed: {
            state: "directory",
            objectKind: "directory",
            mode: 0o755,
            files: [{
              path: "empty",
              digest: decode(ContentDigest)(sha256Hex("canonfig:directory")),
              executable: true,
              mode: 0o750,
              objectKind: "directory",
            }],
          },
        }],
        availableBlobs: [],
      },
      appliedResources: applied,
    }));
    expect(removalPlan.actions[0]?.detail).toMatchObject({
      kind: "remove-resource",
      paths: ["empty"],
    });

    const removed = await seedAndRun({
      ...fixture,
      revision: removedRevision,
      input: {
        ...fixture.input,
        id: decode(RunId)("run-empty-directory-removed"),
        plan: removalPlan,
        revision: removedRevision,
        appliedResources: applied,
      },
    });
    expect(removed.outcome).toBe("Converged");
    await expect(access(join(target, "empty"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each(["SKILL.md", "references/guide.md"])(
    "recreates a missing managed skill directory containing %s",
    async (relativePath) => {
      const root = temporaryDirectory();
      const base = fileFixture(root, "run-skill-initial");
      const target = join(root, "managed-skill");
      const resource: PublishedResource = {
        id: decode(ResourceId)("managed-skill"),
        kind: "skill",
        policy: "replace-if-unmodified",
        target,
        dependsOn: [],
        blobs: [],
      };
      const files = [{
        path: relativePath,
        digest: base.artifact.digest,
        executable: false,
        mode: 0o600,
      }];
      const desired: DesiredResource = {
        kind: "skill",
        digest: directoryEntriesDigest(files.map(file => ({ ...file, objectKind: "regular" as const }))),
        mode: 0o700,
        directories: [],
        files,
      };
      const revision: PlanningProfileRevision = {
        ...base.revision,
        resources: [resource],
        desired: [{
          resource: resource.id,
          desired,
          verification: { method: "digest", digest: directoryVerificationDigest(files) },
        }],
      };
      const input = {
        revision,
        follower: follower.id,
        observedState: {
          platform: "linux" as const,
          resources: [{ resource: resource.id, observed: { state: "absent" as const } }],
          availableBlobs: [],
        },
        appliedResources: [],
      };
      const fixture: Fixture = {
        ...base,
        target,
        revision,
        input: { ...base.input, revision, plan: Effect.runSync(planSynchronization(input)) },
      };
      expect((await seedAndRun(fixture)).outcome).toBe("Converged");
      const applied = await Effect.runPromise(
        Effect.flatMap(StateRepository, repository => repository.loadAppliedResources(follower.id))
          .pipe(Effect.provide(stateRepositoryLayer(base.database))),
      );
      renameSync(target, join(root, "removed-skill"));

      const plan = Effect.runSync(planSynchronization({ ...input, appliedResources: applied }));
      const recreated = await seedAndRun({
        ...fixture,
        input: {
          ...fixture.input,
          id: decode(RunId)("run-skill-recreated"),
          plan,
          appliedResources: applied,
        },
      });
      expect(recreated.outcome).toBe("Converged");
      expect(statSync(target).isDirectory()).toBe(true);
      expect(statSync(target).mode & 0o7777).toBe(0o700);
      expect(await readFile(join(target, relativePath), "utf8")).toBe("canonical content");
    },
  );

  it("refuses a run that cannot fit before recording it", async () => {
    const fixture = fileFixture(temporaryDirectory(), "run-disk-full");
    // Larger than any filesystem the suite runs on. Only the preflight reads it.
    const content = new Uint8Array(1);
    Object.defineProperty(content, "byteLength", { value: 2 ** 50 });
    const input = { ...fixture.input, artifacts: [{ digest: fixture.artifact.digest, content }] };

    const error = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.registerFollower({ follower });
      const { desired: _, blobs: __, ...persistable } = fixture.revision;
      yield* repository.publishRevision({ revision: persistable });
      return yield* runSynchronization(input);
    }).pipe(Effect.provide(applicationLayer(fixture)))));

    expect(error).toMatchObject({ _tag: "InsufficientDiskError", path: fixture.target });
    // The message used to throw "Do not know how to serialize a BigInt".
    expect(String(error)).toContain("requiredBytes=");
    const described = describeRuntimeError(error);
    expect(described.category).toBe("verification-or-apply-failure");
    expect(described.message).toContain(`the filesystem holding ${fixture.target} needs`);
    const latest = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) => repository.latestCompletedRun(follower.id))
        .pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    expect(latest).toBeUndefined();
    await expect(access(fixture.target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  const separateFilesystem = (() => {
    try {
      return statSync("/dev/shm").dev !== statSync(tmpdir()).dev ? "/dev/shm" : undefined;
    } catch {
      return undefined;
    }
  })();

  it.skipIf(separateFilesystem === undefined)(
    "measures a target's own filesystem, not only HOME's",
    async () => {
      const home = temporaryDirectory();
      const elsewhere = mkdtempSync(join(separateFilesystem!, "canonfig-target-"));
      temporaryDirectories.push(elsewhere);
      const fixture = fileFixture(home);
      const target = join(elsewhere, "settings.json");
      const action = fixture.input.plan.actions[0]!;
      if (action.detail.kind !== "write-file") throw new Error("file fixture did not produce a write");
      const input: SynchronizationRunInput = {
        ...fixture.input,
        plan: reencodePlan({
          ...fixture.input.plan,
          actions: [{ ...action, detail: { ...action.detail, target } }],
        }),
      };
      // HOME's filesystem has room; the target's has none.
      const statfsByFilesystem = async (path: PathLike): Promise<StatsFs> =>
        // SAFETY: only bsize and bavail feed the estimate.
        ({ bsize: 4096, bavail: String(path).startsWith(separateFilesystem!) ? 0 : 1_000_000 }) as StatsFs;

      // SAFETY: probe() in src/machine/disk-space.ts calls statfsImpl(path) without
      // `{ bigint: true }`, so only the Promise<StatsFs> overload is ever exercised.
      const error = await Effect.runPromise(Effect.flip(
        preflightDisk(input, statfsByFilesystem as typeof statfs).pipe(
          Effect.provide(machineLayer(home)),
        ),
      ));

      expect(error).toMatchObject({ _tag: "InsufficientDiskError", path: target, availableBytes: 0n });
    },
  );

  it("retires an authored read-only directory and restores the surviving parent mode", async () => {
    const root = temporaryDirectory();
    const managed = join(root, "home", "managed");
    const nested = join(managed, "nested");
    const target = join(nested, "settings.json");
    mkdirSync(nested, { recursive: true });
    writeFileSync(target, "owned content");
    // An entry Canonfig does not own keeps the root, so its restored mode is
    // observable; an emptied root is removed with the resource.
    writeFileSync(join(managed, "unowned.txt"), "follower data");
    chmodSync(nested, 0o500);
    chmodSync(managed, 0o500);
    const baseContext = mirrorContext(
      root,
      managed,
      "nested/settings.json",
      "owned content",
    );
    if (baseContext.desired.kind !== "directory") throw new Error("expected directory context");
    const resource = surfaceResourceId(resourcesOwner, "managed-directory");
    const context: ResourceExecutionContext = {
      ...baseContext,
      resource: { ...baseContext.resource, id: resource },
      action: {
        ...baseContext.action,
        resource,
        kind: "remove-resource",
        detail: {
          kind: "remove-resource",
          target: managed,
          paths: ["nested/settings.json", "nested"],
          keys: [],
        },
      },
      desired: {
        ...baseContext.desired,
        mode: 0o500,
        directories: [{ path: "nested", mode: 0o500 }],
      },
    };
    const layer = machineLayer(root);
    const prepared = await Effect.runPromise(
      prepareResourceAction(context).pipe(Effect.provide(layer)),
    );

    await Effect.runPromise(prepared.execute.pipe(Effect.provide(layer)));

    await expect(access(nested)).rejects.toMatchObject({ code: "ENOENT" });
    expect(statSync(managed).mode & 0o7777).toBe(0o500);
    expect(readFileSync(join(managed, "unowned.txt"), "utf8")).toBe("follower data");
    // afterEach cannot delete the unowned file from a read-only directory.
    chmodSync(managed, 0o700);
  });

  it("persists, atomically applies, verifies, and journals a successful plan", async () => {
    const fixture = fileFixture(temporaryDirectory());
    const outcome = await seedAndRun(fixture);

    expect(outcome).toEqual({
      outcome: "Converged",
      run: "run-1",
      verified: ["settings"],
    });
    expect(await readFile(fixture.target, "utf8")).toBe("canonical content");
    const evidence = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) => repository.loadRunEvidence(decode(RunId)("run-1")))
        .pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    expect(evidence).toMatchObject({
      outcome: "Converged",
      verifiedActions: 1,
      passedVerifications: 1,
    });
  });

  it("verifies a no-op without rewriting the target", async () => {
    const root = temporaryDirectory();
    const first = fileFixture(root);
    mkdirSync(dirname(first.target), { recursive: true });
    writeFileSync(first.target, first.artifact.content);
    chmodSync(first.target, 0o600);
    const fixture = fileFixture(root, "run-no-op", first.artifact.digest);

    const outcome = await seedAndRun(fixture);
    expect(outcome.outcome).toBe("Converged");
    const evidence = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) => repository.loadRunEvidence(decode(RunId)("run-no-op")))
        .pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    expect(evidence).toMatchObject({
      outcome: "Converged",
      mutatingActions: 0,
      passedVerifications: 1,
    });
  });

  it.each([8, 17 * 1024 * 1024])("removes a %i-byte owned resource once and preserves unowned files", async (size) => {
    const fixture = fileFixture(temporaryDirectory(), "run-remove-resource-initial", undefined, Buffer.alloc(size, 0x61));
    const unowned = join(dirname(fixture.target), "unowned.txt");
    const first = await seedAndRun(fixture);
    expect(first.outcome).toBe("Converged");
    await writeFile(unowned, "keep me\n");

    const applied = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) =>
        repository.loadAppliedResources(follower.id)
      ).pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    const removedRevision: PlanningProfileRevision = {
      ...fixture.revision,
      id: decode(ProfileRevisionId)("revision-removed"),
      sequence: 2,
      canonicalBytes: "{\"removed\":true}",
      digest: decode(ContentDigest)(sha256Hex("{\"removed\":true}")),
      removedResources: [fixture.revision.resources[0]!.id],
    };
    const removalPlan = Effect.runSync(planSynchronization({
      revision: removedRevision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{
          resource: fixture.revision.resources[0]!.id,
          observed: {
            state: "present",
            objectKind: "regular",
            digest: fixture.artifact.digest,
            executable: false,
            mode: 0o600,
          },
        }],
        availableBlobs: [],
      },
      appliedResources: applied,
    }));
    expect(removalPlan.actions.map((action) => action.kind)).toContain("remove-resource");

    const removed = await seedAndRun({
      ...fixture,
      revision: removedRevision,
      input: {
        ...fixture.input,
        id: decode(RunId)("run-remove-resource"),
        plan: removalPlan,
        revision: removedRevision,
        appliedResources: applied,
      },
    });
    expect(removed.outcome).toBe("Converged");
    await expect(readFile(fixture.target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(unowned, "utf8")).toBe("keep me\n");
    const evidence = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) => repository.loadRunEvidence(decode(RunId)("run-remove-resource")))
        .pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    expect(evidence?.passedVerificationMethods).toContain("owned-resource-removed");

    const remainingApplied = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) =>
        repository.loadAppliedResources(follower.id)
      ).pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    const repeatedPlan = Effect.runSync(planSynchronization({
      revision: removedRevision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{
          resource: fixture.revision.resources[0]!.id,
          observed: { state: "absent" },
        }],
        availableBlobs: [],
      },
      appliedResources: remainingApplied,
    }));
    expect(repeatedPlan.actions).toEqual([]);
    const repeated = await seedAndRun({
      ...fixture,
      revision: removedRevision,
      input: {
        ...fixture.input,
        id: decode(RunId)("run-remove-resource-again"),
        plan: repeatedPlan,
        revision: removedRevision,
      },
    });
    expect(repeated.outcome).toBe("Converged");
    expect(await readFile(unowned, "utf8")).toBe("keep me\n");
  });

  it("applies and verifies executable file intent", async () => {
    const base = fileFixture(temporaryDirectory(), "run-executable");
    const resource = base.revision.resources[0]!;
    const desired: DesiredResource = {
      kind: "file",
      digest: base.artifact.digest,
      executable: true,
      mode: 0o700,
    };
    const revision: PlanningProfileRevision = {
      ...base.revision,
      desired: [{
        resource: resource.id,
        desired,
        verification: {
          method: "digest",
          digest: base.artifact.digest,
        },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{ resource: resource.id, observed: { state: "absent" } }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const outcome = await seedAndRun({
      ...base,
      revision,
      input: { ...base.input, plan, revision },
    });

    expect(outcome.outcome).toBe("Converged");
    expect(statSync(base.target).mode & 0o100).toBe(0o100);
  });

  it.each([
    { fromExecutable: false, toExecutable: true },
    { fromExecutable: true, toExecutable: false },
  ] as const)(
    "converges same-byte file mode transition $fromExecutable to $toExecutable and is idempotent",
    async ({ fromExecutable, toExecutable }) => {
      const root = temporaryDirectory();
      const base = fileFixture(
        root,
        `run-mode-${fromExecutable ? "x" : "-"}-${toExecutable ? "x" : "-"}`,
      );
      mkdirSync(dirname(base.target), { recursive: true });
      writeFileSync(base.target, base.artifact.content);
      chmodSync(base.target, fromExecutable ? 0o700 : 0o600);
      const resource = base.revision.resources[0]!;
      const desired: DesiredResource = {
        kind: "file",
        digest: base.artifact.digest,
        executable: toExecutable,
        mode: toExecutable ? 0o700 : 0o600,
      };
      const revision: PlanningProfileRevision = {
        ...base.revision,
        id: decode(ProfileRevisionId)(
          `revision-mode-${fromExecutable ? "x" : "-"}-${toExecutable ? "x" : "-"}`,
        ),
        desired: [{
          resource: resource.id,
          desired,
          verification: { method: "digest", digest: base.artifact.digest },
        }],
      };
      const firstPlan = Effect.runSync(planSynchronization({
        revision,
        follower: follower.id,
        observedState: {
          platform: "linux",
          resources: [{
            resource: resource.id,
            observed: {
              state: "present",
              objectKind: "regular",
              digest: decode(ContentDigest)(base.artifact.digest),
              executable: fromExecutable,
              mode: fromExecutable ? 0o700 : 0o600,
            },
          }],
          availableBlobs: [],
        },
        appliedResources: [],
      }));
      const first = await seedAndRun({
        ...base,
        revision,
        input: { ...base.input, plan: firstPlan, revision },
      });
      expect(first.outcome).toBe("Converged");
      expect((statSync(base.target).mode & 0o100) !== 0).toBe(toExecutable);

      const applied = await Effect.runPromise(
        Effect.flatMap(StateRepository, (repository) =>
          repository.loadAppliedResources(follower.id)
        ).pipe(Effect.provide(stateRepositoryLayer(base.database))),
      );
      expect(applied[0]?.executable).toBe(toExecutable);
      const secondPlan = Effect.runSync(planSynchronization({
        revision,
        follower: follower.id,
        observedState: {
          platform: "linux",
          resources: [{
            resource: resource.id,
            observed: {
              state: "present",
              objectKind: "regular",
              digest: decode(ContentDigest)(base.artifact.digest),
              executable: toExecutable,
              mode: toExecutable ? 0o700 : 0o600,
            },
          }],
          availableBlobs: [],
        },
        appliedResources: applied,
      }));
      expect(secondPlan.actions.map((action) => action.kind)).toEqual(["no-op"]);
      const second = await seedAndRun({
        ...base,
        revision,
        input: {
          ...base.input,
          id: decode(RunId)(
            `run-mode-second-${fromExecutable ? "x" : "-"}-${toExecutable ? "x" : "-"}`,
          ),
          plan: secondPlan,
          revision,
          appliedResources: applied,
        },
      });
      expect(second.outcome).toBe("Converged");
    },
  );

  it("rejects a tampered file mode action before any partial apply", async () => {
    const base = fileFixture(temporaryDirectory(), "run-mode-contract");
    const resource = base.revision.resources[0]!;
    const revision: PlanningProfileRevision = {
      ...base.revision,
      desired: [{
        resource: resource.id,
        desired: {
          kind: "file",
          digest: base.artifact.digest,
          executable: true,
        },
        verification: { method: "digest", digest: base.artifact.digest },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{ resource: resource.id, observed: { state: "absent" } }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const action = plan.actions.find((candidate) => candidate.kind === "write-file");
    expect(action?.detail.kind).toBe("write-file");
    if (action?.detail.kind !== "write-file") return;
    const tampered = reencodePlan({
      ...plan,
      actions: plan.actions.map((candidate) =>
        candidate.id === action.id
          ? {
            ...candidate,
            detail: { ...candidate.detail, executable: false },
          }
          : candidate
      ),
    });
    const error = await seedAndRun({
      ...base,
      revision,
      input: { ...base.input, plan: tampered, revision },
    }).catch((cause) => cause);
    expect(String(error)).toContain("write-file executable intent does not match");
    expect(await readFile(base.target).catch(() => undefined)).toBeUndefined();
  });

  it("applies and verifies symlink file intent", async () => {
    const base = fileFixture(temporaryDirectory(), "run-symlink");
    const destination = join(base.root, "home", "destination.txt");
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, "destination");
    const resource = base.revision.resources[0]!;
    const digest = decode(ContentDigest)(sha256Hex(destination));
    const desired: DesiredResource = {
      kind: "file",
      digest,
      executable: false,
      symlinkTo: destination,
    };
    const revision: PlanningProfileRevision = {
      ...base.revision,
      desired: [{
        resource: resource.id,
        desired,
        verification: { method: "symlink", target: destination },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{ resource: resource.id, observed: { state: "absent" } }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const outcome = await seedAndRun({
      ...base,
      revision,
      input: { ...base.input, plan, revision, artifacts: [] },
    });

    expect(outcome.outcome).toBe("Converged");
    expect(readlinkSync(base.target)).toBe(destination);
  });

  it("reinstalls a follower deletion of a previously applied replace-if-unmodified file", async () => {
    const base = fileFixture(temporaryDirectory(), "run-missing-owned");
    const original = base.revision.resources[0]!;
    const resource: PublishedResource = {
      ...original,
      policy: "replace-if-unmodified",
    };
    const desired = base.revision.desired[0]!.desired;
    if (desired.kind !== "file") throw new Error("file fixture produced a non-file resource");
    const revision: PlanningProfileRevision = {
      ...base.revision,
      resources: [resource],
      desired: [{
        resource: resource.id,
        desired,
        verification: { method: "digest", digest: desired.digest },
      }],
    };
    const applied = {
      resource: resource.id,
      revision: "revision-previous",
      digest: desired.digest,
      appliedAt: "2026-08-15T00:00:00Z",
      kind: "file" as const,
      ownership: "WholeFile" as const,
      policy: "replace-if-unmodified" as const,
      target: resource.target,
      executable: desired.executable,
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{ resource: resource.id, observed: { state: "absent" } }],
        availableBlobs: [],
      },
      appliedResources: [applied],
    }));
    // Absence is not a local edit, so Canonfig repairs it. Refusing meant a
    // deleted managed target stopped every run forever and was never restored.
    expect(plan.actions.map((action) => action.kind)).toEqual(["write-file"]);
    const outcome = await seedAndRun({
      ...base,
      revision,
      input: {
        ...base.input,
        plan,
        revision,
        appliedResources: [applied],
      },
    });

    expect(outcome.outcome).toBe("Converged");
    expect(await readFile(base.target, "utf8")).toBe(
      new TextDecoder().decode(base.artifact.content),
    );
  });

  it("runs the declared verification command instead of the tool id", async () => {
    const base = fileFixture(temporaryDirectory(), "run-declared-verification");
    const tool: PublishedResource = {
      id: decode(ResourceId)("declared-tool"),
      kind: "tool",
      policy: "ensure",
      target: "declared-tool",
      dependsOn: [],
      blobs: [],
    };
    const desired: DesiredResource = {
      kind: "tool",
      toolId: "package-identity-not-an-executable",
      recipes: [],
      loginRequired: false,
    };
    const revision: PlanningProfileRevision = {
      ...base.revision,
      resources: [tool],
      desired: [{
        resource: tool.id,
        desired,
        verification: {
          method: "command",
          command: [
            process.execPath,
            "-e",
            "process.stdout.write('declared-verification')",
          ],
          expectContains: "declared-verification",
          proves: "client-load",
        },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{
          resource: tool.id,
          observed: { state: "tool" },
        }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const outcome = await seedAndRun({
      ...base,
      revision,
      input: { ...base.input, plan, revision, artifacts: [] },
    });

    expect(outcome.outcome).toBe("Converged");
    const evidence = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) => repository.loadRunEvidence(decode(RunId)("run-declared-verification")))
        .pipe(Effect.provide(stateRepositoryLayer(base.database))),
    );
    expect(evidence?.passedVerificationMethods.some((method) => method.startsWith("client-load:"))).toBe(true);
  });

  it.each([
    ["json", "{\n  \"local\": true\n}\n"],
    ["toml", "local = true\n"],
    ["yaml", "local: true\n"],
  ] as const)("merges dotted config keys with the declared %s codec", async (
    format,
    current,
  ) => {
    const base = fileFixture(temporaryDirectory(), `run-config-${format}`);
    mkdirSync(dirname(base.target), { recursive: true });
    writeFileSync(base.target, current);
    const desiredDocument = {};
    setConfigPath(desiredDocument, "agent.model", "review-model");
    const desiredBytes = new TextEncoder().encode(
      serializeConfigDocument(format, desiredDocument),
    );
    const digest = sha256BytesHex(desiredBytes);
    const resource: PublishedResource = {
      ...base.revision.resources[0]!,
      kind: "config",
      policy: "merge",
    };
    const desired: DesiredResource = {
      kind: "config",
      digest,
      format,
      keys: ["agent.model"],
    };
    const revision: PlanningProfileRevision = {
      ...base.revision,
      resources: [resource],
      desired: [{
        resource: resource.id,
        desired,
        verification: { method: "digest", digest },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{
          resource: resource.id,
          observed: {
            state: "present",
            objectKind: "regular",
            digest: sha256BytesHex(new TextEncoder().encode(current)),
            executable: false,
          },
        }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const artifact = { digest, content: desiredBytes };
    const outcome = await seedAndRun({
      ...base,
      revision,
      artifact,
      input: { ...base.input, plan, revision, artifacts: [artifact] },
    });
    const document = parseConfigDocument(
      format,
      await readFile(base.target, "utf8"),
    );

    expect(outcome.outcome).toBe("Converged");
    expect(getConfigPath(document, "local")).toBe(true);
    expect(getConfigPath(document, "agent.model")).toBe("review-model");
  });

  it.each(["json", "jsonc", "toml", "yaml"] as const)(
    "preserves newly unowned sibling fields when %s ownership narrows to child keys",
    async (syntax) => {
      const format = syntax === "jsonc" ? "json" : syntax;
      const base = fileFixture(temporaryDirectory(), `run-config-narrow-${syntax}`);
      mkdirSync(dirname(base.target), { recursive: true });
      const serialized = serializeConfigDocument(format, {
        theme: "dark",
        mcpServers: {
          a: { command: "node", args: ["b", "a"], timeout: 30, env: { LOCAL: "2" } },
          sibling: { command: "mine" },
          ab: { command: "retired" },
        },
      });
      const current = syntax === "jsonc" ? `// local config comment\n${serialized}` : serialized;
      writeFileSync(base.target, current);
      const desiredDocument = {};
      setConfigPath(desiredDocument, "mcpServers.a.command", "uvx");
      setConfigPath(desiredDocument, "mcpServers.a.args", ["new", "old"]);
      const desiredBytes = new TextEncoder().encode(
        serializeConfigDocument(format, desiredDocument),
      );
      const digest = sha256BytesHex(desiredBytes);
      const resource: PublishedResource = {
        ...base.revision.resources[0]!,
        kind: "config",
        policy: "merge",
      };
      const desired: DesiredResource = {
        kind: "config",
        digest,
        format,
        keys: ["mcpServers.a.command", "mcpServers.a.args"],
      };
      const revision: PlanningProfileRevision = {
        ...base.revision,
        resources: [resource],
        desired: [{
          resource: resource.id,
          desired,
          verification: { method: "digest", digest },
        }],
      };
      const plan = Effect.runSync(planSynchronization({
        revision,
        follower: follower.id,
        observedState: {
          platform: "linux",
          resources: [{
            resource: resource.id,
            observed: {
              state: "present",
              objectKind: "regular",
              digest: sha256BytesHex(new TextEncoder().encode(current)),
              executable: false,
            },
          }],
          availableBlobs: [],
        },
        appliedResources: [{
          resource: resource.id,
          revision: "previous",
          digest: sha256BytesHex(new TextEncoder().encode(current)),
          appliedAt: "2026-08-15T00:00:00Z",
          kind: "config",
          ownership: "ConfigKeys",
          policy: "merge",
          target: resource.target,
          ownedKeys: ["mcpServers.a", "mcpServers.ab"],
          configFormat: format,
        }],
      }));
      const artifact = { digest, content: desiredBytes };
      const outcome = await seedAndRun({
        ...base,
        revision,
        artifact,
        input: { ...base.input, plan, revision, artifacts: [artifact] },
      });

      expect(outcome.outcome).toBe("Converged");
      expect(parseConfigDocument(format, await readFile(base.target, "utf8"))).toEqual({
        theme: "dark",
        mcpServers: {
          a: { command: "uvx", args: ["new", "old"], timeout: 30, env: { LOCAL: "2" } },
          sibling: { command: "mine" },
        },
      });
    },
  );

  it("fails the action when an owned config key crosses a scalar on disk", async () => {
    const base = fileFixture(temporaryDirectory(), "run-config-scalar");
    mkdirSync(dirname(base.target), { recursive: true });
    const current = '{"mcp":"disabled"}\n';
    writeFileSync(base.target, current);
    const desiredDocument = {};
    setConfigPath(desiredDocument, "mcp.server", "review-server");
    const desiredBytes = new TextEncoder().encode(
      serializeConfigDocument("json", desiredDocument),
    );
    const digest = sha256BytesHex(desiredBytes);
    const resource: PublishedResource = {
      ...base.revision.resources[0]!,
      kind: "config",
      policy: "merge",
    };
    const desired: DesiredResource = {
      kind: "config",
      digest,
      format: "json",
      keys: ["mcp.server"],
    };
    const revision: PlanningProfileRevision = {
      ...base.revision,
      resources: [resource],
      desired: [{
        resource: resource.id,
        desired,
        verification: { method: "digest", digest },
      }],
    };
    const plan = Effect.runSync(planSynchronization({
      revision,
      follower: follower.id,
      observedState: {
        platform: "linux",
        resources: [{
          resource: resource.id,
          observed: {
            state: "present",
            objectKind: "regular",
            digest: sha256BytesHex(new TextEncoder().encode(current)),
            executable: false,
          },
        }],
        availableBlobs: [],
      },
      appliedResources: [],
    }));
    const artifact = { digest, content: desiredBytes };
    const outcome = await seedAndRun({
      ...base,
      revision,
      artifact,
      input: { ...base.input, plan, revision, artifacts: [artifact] },
    });

    // A typed action failure rather than a defect: the run reports Failed with
    // the reason, which the CLI maps to verification-or-apply-failure.
    expect(outcome).toMatchObject({
      outcome: "Failed",
      reason: `resource settings could not be applied to ${base.target}: InvalidExecutionPlanError: cannot merge config ${base.target}: config key path crosses a non-object value: mcp.server. The file was left unchanged.`,
    });
    expect(await readFile(base.target, "utf8")).toBe(current);
  });

  it.each([8, 17 * 1024 * 1024])("returns Failed when verification fails on %i-byte owned file", async (size) => {
    const fixture = fileFixture(temporaryDirectory(), "run-verification");
    mkdirSync(dirname(fixture.target), { recursive: true });
    await writeFile(fixture.target, Buffer.alloc(size, 0x61));
    chmodSync(fixture.target, 0o750);
    const wrongDigest = decode(ContentDigest)("f".repeat(64));
    const revision: PlanningProfileRevision = {
      ...fixture.revision,
      desired: fixture.revision.desired.map((entry) => ({
        ...entry, verification: { method: "digest", digest: wrongDigest },
      })),
    };
    const outcome = await seedAndRun({ ...fixture, revision, input: { ...fixture.input, revision } });
    expect(outcome.outcome).toBe("Failed");
  });

  it("names the blocked resource and its target, not a temporary file, when a target is unwritable", async () => {
    const fixture = fileFixture(temporaryDirectory(), "run-unwritable-target");
    const locked = dirname(fixture.target);
    // The rollback cache lives under this HOME; only new entries in it are blocked.
    mkdirSync(join(locked, ".cache", "canonfig", "rollback"), { recursive: true });
    chmodSync(locked, 0o555);
    try {
      const outcome = await seedAndRun(fixture);

      expect(outcome.outcome).toBe("Failed");
      if (outcome.outcome !== "Failed") return;
      expect(outcome.reason).toContain(
        `resource settings could not be applied to ${fixture.target}: atomically write file failed: EACCES`,
      );
      expect(outcome.reason).not.toMatch(/\.cf-[0-9a-f]{12}\.tmp|canonfig-[0-9a-f]{24}/u);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("returns Failed and rolls back an owned-file action failure", async () => {
    const fixture = fileFixture(temporaryDirectory(), "run-action-failure");
    mkdirSync(dirname(fixture.target), { recursive: true });
    await writeFile(fixture.target, "original");
    let targetWrites = 0;
    const machine = decorateMachine(fixture.root, (service) => ({
      ...service,
      atomicWrite: (input) => {
        if (input.path.absolute !== fixture.target) return service.atomicWrite(input);
        targetWrites += 1;
        return targetWrites === 1
          ? Effect.fail({
            _tag: "MachineFilesystemError",
            operation: "test write",
            path: input.path.absolute,
            message: "injected failure",
          })
          : service.atomicWrite(input);
      },
    }));

    const outcome = await seedAndRun(fixture, machine);
    expect(outcome.outcome).toBe("Failed");
    expect(await readFile(fixture.target, "utf8")).toBe("original");
  });

  /** The file fixture, retargeted at a path below parents that may not exist. */
  const nestedFileFixture = (root: string, run: string, ...parents: ReadonlyArray<string>): Fixture => {
    const base = fileFixture(root, run);
    const target = join(root, "home", ...parents, "settings.json");
    const action = base.input.plan.actions[0]!;
    if (action.detail.kind !== "write-file") throw new Error("file fixture did not produce a write");
    const resource = { ...base.revision.resources[0]!, target };
    const revision = { ...base.revision, resources: [resource] };
    return {
      ...base,
      target,
      revision,
      input: {
        ...base.input,
        revision,
        plan: reencodePlan({
          ...base.input.plan,
          actions: [{ ...action, detail: { ...action.detail, target } }],
        }),
      },
    };
  };

  /**
   * Writes the target for real, parents included, then reports a failure
   * after publication, as the layer does when a later step such as the
   * Windows ACL fails with the file already in place.
   */
  const failAfterWriting = (fixture: Fixture) =>
    decorateMachine(fixture.root, (service) => ({
      ...service,
      atomicWrite: (input) =>
        input.path.absolute === fixture.target
          ? service.atomicWrite(input).pipe(Effect.flatMap((published) => Effect.fail(new UnconfirmedPublicationError({
            path: input.path.absolute,
            state: "in-place",
            published,
            message: "its permissions could not be finalized: icacls did not apply the requested current-user ACL",
          }))))
          : service.atomicWrite(input),
    }));

  it("cleans an interrupted authored mirror while its directory replacement is still a file", async () => {
    const root = temporaryDirectory();
    const home = join(root, "home");
    const target = join(home, "notes");
    const temporary = join(home, ".cf-123456789abc.tmp");
    const resourceId = decode(ResourceId)("harness:resources:notes");
    const base = mirrorContext(root, target, "nested/settings.json", "managed");
    const context = {
      ...base,
      action: { ...base.action, resource: resourceId },
      resource: { ...base.resource, id: resourceId },
    };
    mkdirSync(home, { recursive: true });
    await writeFile(target, "previous");
    await writeFile(temporary, "interrupted");
    const layer = machineLayer(root);
    const prepared = await Effect.runPromise(prepareResourceAction(context).pipe(Effect.provide(layer)));
    await Effect.runPromise(removeRunTemporaryEntries([context.action], context.run).pipe(Effect.provide(layer)));
    expect(existsSync(temporary)).toBe(false);
    expect(await readFile(target, "utf8")).toBe("previous");
    await Effect.runPromise(prepared.execute.pipe(Effect.provide(layer)));
    expect(await readFile(join(target, "nested", "settings.json"), "utf8")).toBe("managed");
  });

  const pathLimitMachine = (root: string, limit: { readonly maximum: number; readonly longPathsEnabled: boolean }) =>
    decorateMachine(root, (service) => ({ ...service, pathLengthLimit: () => Effect.succeed(limit) }));

  it("refuses a target beyond MAX_PATH before recording or creating anything", async () => {
    const root = temporaryDirectory();
    const parents = Array.from({ length: 30 }, (_, index) => `parent-${String(index).padStart(2, "0")}`);
    const fixture = nestedFileFixture(root, "run-long-path", ...parents);
    expect(fixture.target.length).toBeGreaterThan(260);

    const error = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
      const repository = yield* StateRepository;
      yield* repository.registerFollower({ follower });
      const { desired: _, blobs: __, ...persistable } = fixture.revision;
      yield* repository.publishRevision({ revision: persistable });
      return yield* runSynchronization(fixture.input);
    }).pipe(Effect.provide(applicationLayer(fixture, pathLimitMachine(root, { maximum: 260, longPathsEnabled: false }))))));

    // The staging directory beside the target is the first path to break the
    // 248-character directory limit (MAX_PATH less room for an 8.3 name).
    expect(error).toMatchObject({ _tag: "PathTooLongError", path: fixture.target, maximumLength: 247 });
    const described = describeRuntimeError(error);
    expect(described.category).toBe("usage-or-configuration");
    expect(described.message).toContain("MAX_PATH is 260");
    expect(described.message).toContain("LongPathsEnabled");
    expect(described.message).toContain("Nothing was changed");
    const latest = await Effect.runPromise(
      Effect.flatMap(StateRepository, (repository) => repository.latestCompletedRun(follower.id))
        .pipe(Effect.provide(stateRepositoryLayer(fixture.database))),
    );
    expect(latest).toBeUndefined();
    expect(existsSync(join(root, "home"))).toBe(false);
  });

  it("counts the staging names the writer adds, not only the target", async () => {
    const root = temporaryDirectory();
    // The target alone fits in MAX_PATH; its staged content file does not.
    const fill = 259 - join(root, "home", "x", "settings.json").length - 5;
    const fixture = nestedFileFixture(root, "run-staging-path", "x".repeat(fill + 1));
    expect(fixture.target.length).toBeLessThan(260);

    const error = await Effect.runPromise(Effect.flip(
      preflightPathLengths(fixture.input.plan.actions, fixture.revision.desired).pipe(
        Effect.provide(pathLimitMachine(root, { maximum: 260, longPathsEnabled: false })),
      ),
    ));
    expect(error).toMatchObject({ _tag: "PathTooLongError", path: fixture.target });
    expect(error.requiredLength).toBeGreaterThan(259);
  });

  it("applies a target beyond MAX_PATH when long paths are enabled", async () => {
    const root = temporaryDirectory();
    const parents = Array.from({ length: 30 }, (_, index) => `parent-${String(index).padStart(2, "0")}`);
    const fixture = nestedFileFixture(root, "run-long-path-enabled", ...parents);

    const outcome = await seedAndRun(fixture, pathLimitMachine(root, { maximum: 32_767, longPathsEnabled: true }));

    expect(outcome.outcome).toBe("Converged");
    expect(await readFile(fixture.target, "utf8")).toBe("canonical content");
  });

  it("serializes mutations that share a target", async () => {
    const fixture = fileFixture(temporaryDirectory(), "run-serialized");
    const firstAction = fixture.input.plan.actions[0]!;
    const secondAction = {
      ...firstAction,
      id: decode(ActionId)("action:settings:second:write-file"),
      before: [firstAction.id],
    };
    const serializedFixture: Fixture = {
      ...fixture,
      input: {
        ...fixture.input,
        plan: reencodePlan({
          ...fixture.input.plan,
          actions: [firstAction, secondAction],
        }),
      },
    };
    let active = 0;
    let maximum = 0;
    const machine = decorateMachine(fixture.root, (service) => ({
      ...service,
      atomicWrite: (input) =>
        Effect.gen(function*() {
          active += 1;
          maximum = Math.max(maximum, active);
          yield* service.atomicWrite(input);
          active -= 1;
        }),
    }));
    await seedAndRun(serializedFixture, machine);
    expect(maximum).toBe(1);
  });


  it.each([
    ["npm", "npm"],
    ["pnpm", "pnpm"],
    ["bun", "bun"],
  ] as const)(
    "rejects unversioned %s recipes before lookup or spawn",
    async (method, executable) => {
      let lookups = 0;
      let invocations = 0;
      await expect(installerInvocation(
        method,
        "tool",
        undefined,
        () => {
          invocations += 1;
        },
        () => {
          lookups += 1;
        },
      )).rejects.toMatchObject({
        message: expect.stringContaining(
          "require an exact version or a reviewed tarball with integrity",
        ),
      });
      expect(lookups).toBe(0);
      expect(invocations).toBe(0);
      expect(executable).toBe(method);
    },
  );

  it.each([
    "homebrew",
    "winget",
    "uv",
    "apt",
  ] as const)(
    "rejects unversioned %s recipes before lookup or spawn",
    async (method) => {
      let lookups = 0;
      let invocations = 0;
      await expect(installerInvocation(
        method,
        "tool",
        undefined,
        () => {
          invocations += 1;
        },
        () => {
          lookups += 1;
        },
      )).rejects.toMatchObject({
        _tag: "InvalidExecutionPlanError",
        message: `automatic installer ${method} requires an exact version`,
      });

      expect(lookups).toBe(0);
      expect(invocations).toBe(0);
    },
  );

  it.each(["npm", "pnpm", "bun"] as const)(
    "rejects %s recipes with custom tarball source/integrity before lookup or spawn",
    async (method) => {
      let lookedUp = false;
      let spawned = false;
      await expect(installerInvocation(
        method,
        "tool",
        "1.2.3",
        () => {
          spawned = true;
        },
        () => {
          lookedUp = true;
        },
        { source: "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz", integrity: "sha512-c2FtcGxl" },
      )).rejects.toMatchObject({ _tag: "InvalidExecutionPlanError" });
      expect(lookedUp).toBe(false);
      expect(spawned).toBe(false);
    },
  );

  it.each([
    "HTTPS://registry.npmjs.org/tool/-/tool-1.2.3.tgz",
    "https://REGISTRY.NPMJS.ORG/tool/-/tool-1.2.3.tgz",
    "https://registry.npmjs.org:443/tool/-/tool-1.2.3.tgz",
    "https://registry.npmjs.org/tool/../tool/-/tool-1.2.3.tgz",
    "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz%23fragment",
    "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz#fragment",
    "https://user:password@registry.npmjs.org/tool/-/tool-1.2.3.tgz",
  ])("rejects noncanonical npm sources before executable lookup: %s", async (source) => {
    let lookedUp = false;
    let spawned = false;
    await expect(installerInvocation(
      "npm",
      "tool",
      "1.2.3",
      () => {
        spawned = true;
      },
      () => {
        lookedUp = true;
      },
      { source, integrity: "sha512-c2FtcGxl" },
    )).rejects.toMatchObject({ _tag: "InvalidExecutionPlanError" });
    expect(lookedUp).toBe(false);
    expect(spawned).toBe(false);
  });

  it("rejects Cargo scripts-disabled recipes before lookup or spawn", async () => {
    let lookedUp = false;
    let spawned = false;
    await expect(installerInvocation(
      "cargo",
      "tool",
      "1.2.3",
      () => {
        spawned = true;
      },
      () => {
        lookedUp = true;
      },
    )).rejects.toMatchObject({
      _tag: "InvalidExecutionPlanError",
      message: "cargo recipe tool requires Human Action Required because Cargo has no disable-scripts mode",
    });
    expect(lookedUp).toBe(false);
    expect(spawned).toBe(false);
  });

  it("rejects source recipes before executable lookup or spawn", async () => {
    let lookedUp = false;
    let spawned = false;
    await expect(installerInvocation(
      "source",
      "https://github.com/example/tool",
      "v1.2.3",
      () => {
        spawned = true;
      },
      () => {
        lookedUp = true;
      },
    )).rejects.toMatchObject({
      _tag: "InvalidExecutionPlanError",
      message: "source recipe https://github.com/example/tool requires Human Action Required; no bounded source installer is available",
    });
    expect(lookedUp).toBe(false);
    expect(spawned).toBe(false);
  });

  it.each([
    ["npm", "@scope/tool", "latest"],
    ["pnpm", "@scope/tool", "^1.2.3"],
    ["bun", "@scope/tool", "1.2"],
    ["brew", "tool", "1.2/3"],
    ["homebrew", "tool", "1.2/3"],
    ["winget", "Example.Tool", "1.2/3"],
    ["uv", "tool", "1.2/3"],
    ["cargo", "tool", "latest"],
    ["apt", "tool", "1.2/3"],
    ["source", "tool", "../bad"],
  ] as const)(
    "rejects malformed %s versions before lookup or spawn",
    async (method, packageName, version) => {
      let lookedUp = false;
      let spawned = false;
      await expect(installerInvocation(
        method,
        packageName,
        version,
        () => {
          spawned = true;
        },
        () => {
          lookedUp = true;
        },
      )).rejects.toMatchObject({
        _tag: "InvalidExecutionPlanError",
      });
      expect(lookedUp).toBe(false);
      expect(spawned).toBe(false);
    },
  );

  it.each([undefined, "1.2.3"] as const)(
    "rejects unknown %s methods before lookup or spawn",
    async (version) => {
      let lookedUp = false;
      let spawned = false;
      await expect(installerInvocation(
        "unknown-installer",
        "tool",
        version,
        () => {
          spawned = true;
        },
        () => {
          lookedUp = true;
        },
      )).rejects.toMatchObject({
        _tag: "InvalidExecutionPlanError",
      });
      expect(lookedUp).toBe(false);
      expect(spawned).toBe(false);
    },
  );

  it.each([
    ["git URL", "git+https://github.com/example/tool.git#v1.2.3"],
    ["GitHub shorthand", "github:example/tool"],
    ["GitHub repository shorthand", "example/tool"],
    ["GitLab shorthand", "gitlab:example/tool"],
    ["Bitbucket shorthand", "bitbucket:example/tool"],
    ["git SSH URL", "git+ssh://git@github.com/example/tool.git"],
    ["hosted tarball", "https://github.com/example/tool/archive/v1.2.3.tgz"],
    ["npm alias", "alias@npm:real-tool"],
    ["scoped npm alias", "@scope/alias@npm:@scope/real-tool"],
    ["alias with remote", "alias@github:example/tool"],
    ["scoped alias with remote", "@scope/alias@git+https://github.com/example/tool.git"],
    ["credential-bearing remote", "https://user:pass@github.com/example/tool.tgz"],
    ["local file", "file:../tool"],
    ["linked package", "link:../tool"],
    ["workspace package", "workspace:*"],
    ["leading option", "--ignore-scripts"],
    ["separator variant", "tool --ignore-scripts"],
  ])("rejects npm %s dependency forms before spawn", async (_name, packageName) => {
    let descendantExecuted = false;
    await expect(installerInvocation(
      "npm",
      packageName,
      undefined,
      () => {
        descendantExecuted = true;
      },
    )).rejects.toMatchObject({
      _tag: "InvalidExecutionPlanError",
    });
    expect(descendantExecuted).toBe(false);
  });

  it.each([
    ["dist-tag", "latest"],
    ["range", "^1.2.3"],
    ["range wildcard", "1.2.x"],
    ["URL", "https://registry.npmjs.org/tool/-/tool-1.2.3.tgz"],
    ["Git URL", "git+https://github.com/example/tool.git#v1.2.3"],
    ["GitHub spec", "github:example/tool"],
    ["alias", "npm:real-tool"],
    ["file spec", "file:../tool"],
    ["workspace spec", "workspace:*"],
    ["link spec", "link:../tool"],
    ["encoded separator", "1.2.3%2F--ignore-scripts"],
    ["option", "--ignore-scripts"],
    ["separator", "1.2.3;--ignore-scripts"],
    ["control", "1.2.3\n--ignore-scripts"],
  ])("rejects npm %s versions before spawn", async (_name, version) => {
    let descendantExecuted = false;
    await expect(installerInvocation(
      "npm",
      "@scope/tool",
      version,
      () => {
        descendantExecuted = true;
      },
    )).rejects.toMatchObject({
      _tag: "InvalidExecutionPlanError",
    });
    expect(descendantExecuted).toBe(false);
  });
});
