import { arch, release, userInfo } from "node:os";
import { dirname, join, posix, win32 } from "node:path";

import { Effect, Schema } from "effect";

import type { SetupImportRequest } from "../cli/setup-commands.ts";
import { makeEnrollment, type EnrollmentService } from "../enrollment/enrollment.ts";
import { detectTailnet } from "../enrollment/tailnet.ts";
import type { MachineStateError } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { MachinePath, ProcessResult } from "../machine/machine-state.types.ts";
import { scanDiscovery } from "../profile/discovery.ts";
import { canonicalJson, sha256BytesHex, sha256Hex, type JsonValue } from "../profile/profile-codec.ts";
import type { DiscoveredTool, InstallationRecipe } from "../profile/tool-catalog.ts";
import { nodeRuntimeIsSupported, supportedNodeVersions } from "../runtime/build-identity.ts";
import { proveCredentialStorage } from "../runtime/readiness.ts";
import { refuseOnFollower, refuseOnSource } from "../state/machine-role.ts";
import { MachineRoleConflictError } from "../state/state-repository.errors.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { SetupError } from "./setup.errors.ts";
import {
  executeFolderScaffold,
  executeHarnessImport,
  planSourceFolder,
  type SourceFolderPlan,
} from "./setup.folder.ts";
import {
  decodeSetupPlan,
  encodeSetupPlan,
  maxSetupDiscoveryFileBytes,
  maxSetupDiscoveryFiles,
  maxSetupPlanBytes,
  maxSetupProcessBytes,
  maxSetupRecipeOutputBytes,
  maxSetupTools,
  SetupRecipe,
  SetupRequestScope,
  SetupRole,
  setupProcessTimeoutMilliseconds,
  setupRecipeTimeoutMilliseconds,
  setupToolMethodsFor,
  type SetupDiscoveryInput,
  type SetupImportReview,
  type SetupInventory,
  type SetupItemResult,
  type SetupPhase,
  type SetupPlan,
  type SetupPlanItem,
} from "./setup.types.ts";

/** The setup plan lives next to the state database. */
export const setupPlanPath = (statePath: string): string =>
  join(dirname(statePath), "setup.json");

const fail = (
  operation: string,
  message: string,
  category: SetupError["category"],
  recovery?: string,
): SetupError => new SetupError({ operation, message, category, recovery });

const asJson = <Value>(value: Value): JsonValue =>
  Schema.decodeUnknownSync(Schema.MutableJson)(JSON.parse(JSON.stringify(value)));

/**
 * Deterministic digest covering everything the operator reviews before apply:
 * role, scope, intent, exclusions, bounded inventory, discovery inputs,
 * structured import review, and exact executable items.
 */
export const setupPlanDigest = (input: {
  readonly role: SetupRole;
  readonly scope: SetupRequestScope;
  readonly intent: string;
  readonly exclusions: ReadonlyArray<string>;
  readonly inventory: SetupInventory;
  readonly items: ReadonlyArray<SetupPlanItem>;
  readonly discoveryInputs: ReadonlyArray<SetupDiscoveryInput>;
  readonly imports?: SetupImportReview;
}): string =>
  sha256Hex(canonicalJson(asJson({
    role: input.role,
    scope: input.scope,
    intent: input.intent,
    exclusions: input.exclusions,
    inventory: input.inventory,
    items: input.items,
    discoveryInputs: input.discoveryInputs,
    imports: input.imports,
  })));

const withSetupLock = <A, R>(planPath: string, operation: string, effect: Effect.Effect<A, SetupError, R>) =>
  withRunLock(planPath, operation, effect).pipe(Effect.mapError((cause) =>
    cause instanceof SetupError ? cause
      : cause._tag === "RunLockHeldError"
        ? fail(operation, "Another process is running setup. Retry after it finishes.", "conflict")
        : fail(operation, cause.message, "state"),
  ));

const checkPlanDigest = (plan: SetupPlan, expectedDigest: string | undefined, operation: string) =>
  expectedDigest === undefined || plan.planDigest === expectedDigest ? Effect.void
    : Effect.fail(fail(operation, "The setup plan changed. Reload and review the current plan before applying it.", "conflict"));

/** Establish the requested role before running role-specific inspection. */
export const establishSetupRole = (value: string): Effect.Effect<SetupRole, SetupError> =>
  Schema.decodeUnknownEffect(SetupRole)(value).pipe(
    Effect.mapError(() =>
      fail(
        "setup role",
        `unknown setup role: ${value}`,
        "usage",
        "Run setup with --role source or --role follower.",
      )
    ),
  );

/** Establish how much of the machine setup establishes. Defaults to full. */
export const establishSetupScope = (value: string): Effect.Effect<SetupRequestScope, SetupError> =>
  Schema.decodeUnknownEffect(SetupRequestScope)(value).pipe(
    Effect.mapError(() =>
      fail(
        "setup scope",
        `unknown setup scope: ${value}`,
        "usage",
        "Run setup with --scope full or --scope cli-only.",
      )
    ),
  );

const isEarlierSetupFile = Schema.is(Schema.Struct({
  schema: Schema.Literals(["canonfig.setup/v2", "canonfig.setup/v3"]),
}));

const validatePlanIntegrity = (plan: SetupPlan): Effect.Effect<void, SetupError> => {
  const digest = setupPlanDigest({
    role: plan.role,
    scope: plan.scope,
    intent: plan.intent,
    exclusions: plan.exclusions,
    inventory: plan.inventory,
    items: plan.items,
    discoveryInputs: plan.discoveryInputs,
    imports: plan.imports,
  });
  const ids = new Set(plan.items.map((item) => item.id));
  const resultIds = new Set(plan.results.map((result) => result.id));
  if (
    digest !== plan.planDigest
    || ids.size !== plan.items.length
    || resultIds.size !== plan.results.length
    || plan.items.some((item) => !resultIds.has(item.id))
    || plan.results.some((result) => !ids.has(result.id))
  ) {
    return Effect.fail(fail(
      "setup plan",
      "The saved setup plan is inconsistent or tampered. Run setup plan again before applying. Do not remove state.sqlite.",
      "prerequisite",
      "Run setup plan again before applying. Do not remove state.sqlite.",
    ));
  }
  return Effect.void;
};

const readPlan = (
  machine: MachineState["Service"],
  planPath: string,
): Effect.Effect<SetupPlan | undefined, SetupError> =>
  Effect.gen(function*() {
    const path = yield* machine.normalizePath({ path: planPath }).pipe(
      Effect.mapError((cause) => fail("setup plan", `the setup plan path is invalid: ${cause.message}`, "state")),
    );
    const bytes = yield* machine.readFile({ path, maximumBytes: maxSetupPlanBytes }).pipe(
      Effect.catchTag("MachineFilesystemError", (cause) =>
        /\b(?:ENOENT|ENOTDIR)\b/u.test(cause.message)
          ? Effect.succeed(undefined)
          : Effect.fail(fail("setup plan", `the setup plan could not be read: ${cause.message}`, "state"))),
      Effect.catchTag("FileSizeLimitError", (cause) =>
        Effect.fail(fail(
          "setup plan",
          `the setup plan at ${cause.path} exceeds its size bound; remove it and run setup plan again`,
          "state",
        ))),
      Effect.mapError((cause) =>
        cause instanceof SetupError
          ? cause
          : fail("setup plan", `the setup plan could not be read: ${cause.message}`, "state")),
    );
    if (bytes === undefined) return undefined;
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => fail("setup plan", "the setup plan is not valid UTF-8", "state"),
    });
    const plan = yield* Effect.try({
      try: () => {
        const document = JSON.parse(text);
        if (isEarlierSetupFile(document)) {
          throw fail(
            "setup plan",
            `The setup file at ${planPath} was written by an earlier Canonfig. Run setup plan again to replace it. Do not remove state.sqlite.`,
            "prerequisite",
            "Run setup plan again to replace it. Do not remove state.sqlite.",
          );
        }
        return decodeSetupPlan(document);
      },
      catch: (cause) => cause instanceof SetupError ? cause : fail(
        "setup plan",
        `The saved setup plan at ${planPath} is invalid. Run setup plan again to replace it. Do not remove state.sqlite.`,
        "prerequisite",
        `Run setup plan again to replace ${planPath}. Do not remove state.sqlite.`,
      ),
    });
    yield* validatePlanIntegrity(plan);
    return plan;
  });

const writePlan = (
  machine: MachineState["Service"],
  planPath: string,
  plan: SetupPlan,
): Effect.Effect<void, SetupError> =>
  Effect.gen(function*() {
    const path = yield* machine.normalizePath({ path: planPath }).pipe(
      Effect.mapError((cause) => fail("setup plan", `the setup plan path is invalid: ${cause.message}`, "state")),
    );
    const encoded = yield* Effect.try({
      try: () => encodeSetupPlan({ ...plan, updatedAt: new Date().toISOString() }),
      catch: (cause) => fail("setup plan", `the setup plan could not be encoded: ${String(cause)}`, "state"),
    });
    const content = new TextEncoder().encode(`${canonicalJson(asJson(encoded))}\n`);
    if (content.length > maxSetupPlanBytes) {
      return yield* fail("setup plan", "the setup plan exceeds its size bound", "state");
    }
    yield* machine.atomicWrite({ path, content, mode: 0o600 }).pipe(
      Effect.mapError((cause) => fail("setup plan", `the setup plan could not be written: ${cause.message}`, "state")),
    );
  });

const credentialInventory = (
  machine: MachineState["Service"],
): Effect.Effect<SetupInventory["credentialStorage"], SetupError> =>
  machine.credentialCapability().pipe(
    Effect.mapError((cause) =>
      fail("setup preflight", `credential storage could not be inspected: ${cause.message}`, "state")),
    Effect.map((capability) => {
      switch (capability.kind) {
        case "local-file":
          return { kind: capability.kind };
        case "unavailable":
          return { kind: capability.kind, recovery: capability.recovery };
      }
    }),
  );

/**
 * Operation-specific preflight, including Source signing/TLS key storage.
 * A fresh headless Source reports the precise missing prerequisites here,
 * before setup attempts initialization.
 */
export const runSetupPreflight = (
  role: SetupRole,
  requestScope: SetupRequestScope = "full",
): Effect.Effect<
  Pick<SetupInventory, "platform" | "home" | "credentialStorage">,
  SetupError,
  MachineState
> =>
  Effect.gen(function*() {
    if (!nodeRuntimeIsSupported(process.versions.node)) {
      return yield* fail(
        "setup preflight",
        `Node.js ${process.versions.node} is unsupported; Canonfig requires Node.js ${supportedNodeVersions}`,
        "prerequisite",
        `Install Node.js ${supportedNodeVersions}, then restart setup.`,
      );
    }
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories().pipe(
      Effect.mapError((cause) =>
        fail("setup preflight", `machine directories could not be read: ${cause.message}`, "state")),
    );
    const capability = yield* credentialInventory(machine);
    const needsKeyStorage = role === "source" && requestScope === "full";
    const keyStorageBlocked = (recovery: string | undefined, detail: string) =>
      fail(
        "setup preflight",
        `This machine cannot be a Source yet. ${detail}. Canonfig needs to save keys that identify `
        + `the Source and protect its connections before setup can continue. ${recovery ?? "Unlock or configure this machine's credential storage, then try setup again."}`,
        "prerequisite",
        recovery,
      );
    if (needsKeyStorage && capability.kind === "unavailable") {
      return yield* keyStorageBlocked(capability.recovery, "Key storage is unavailable");
    }
    const credentialStorage = needsKeyStorage && capability.kind === "local-file"
      ? yield* proveCredentialStorage(machine).pipe(
        Effect.as({ ...capability, verification: "session-probe" }),
        Effect.catch((cause) =>
          Effect.fail(keyStorageBlocked(
            "Ensure this user's private credential directory is writable, then try setup again.",
            `Canonfig could not save and read a test value in private credential storage (${cause})`,
          ))
        ),
      )
      : capability;
    return {
      platform: directories.home.platform,
      home: directories.home.absolute,
      credentialStorage,
    };
  });

const probeOsRelease = (
  platform: SetupInventory["platform"],
): Effect.Effect<string, SetupError> =>
  Effect.try({
    try: () => `${platform} ${release()} ${arch()}`,
    catch: () => fail("setup inventory", "the OS release identity could not be read", "state"),
  });

/** Probe installer versions without letting Corepack or rustup trigger downloads. */
const probeVersion = (
  machine: MachineState["Service"],
  executable: MachinePath,
): Effect.Effect<
  { readonly ran: true; readonly result: ProcessResult } | { readonly ran: false; readonly reason: string },
  MachineStateError
> =>
  Effect.gen(function*() {
    const result = yield* machine.runProcess({
      executable,
      arguments: ["--version"],
      environment: [
        { name: "COREPACK_ENABLE_NETWORK", value: "0" },
        { name: "COREPACK_ENABLE_AUTO_PIN", value: "0" },
        { name: "COREPACK_ENABLE_DOWNLOAD_PROMPT", value: "0" },
        { name: "RUSTUP_AUTO_INSTALL", value: "0" },
      ],
      timeoutMilliseconds: setupProcessTimeoutMilliseconds,
      maximumOutputBytes: maxSetupProcessBytes,
    });
    return { ran: true, result } as const;
  });

/** The installer inventory of a setup plan. Probes read state only. */
export const probeTools = (
  machine: MachineState["Service"],
  platform: SetupInventory["platform"],
): Effect.Effect<SetupInventory["tools"], SetupError> =>
  Effect.gen(function*() {
    const tools: Array<SetupInventory["tools"][number]> = [];
    for (const method of setupToolMethodsFor(platform)) {
      if (tools.length >= maxSetupTools) break;
      const found = yield* machine.findExecutable({ name: method }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (found === undefined) continue;
      const probe = yield* probeVersion(machine, found.path).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      const result = probe?.ran ? probe.result : undefined;
      if (result === undefined || result.exitCode !== 0) {
        tools.push({
          method,
          executable: found.path.absolute,
          verified: false,
          reason: probe?.ran === false ? probe.reason : undefined,
        });
        continue;
      }
      const version = new TextDecoder().decode(result.standardOutput).split("\n")[0]!.trim().slice(0, 200);
      tools.push({
        method,
        executable: found.path.absolute,
        version: version.length === 0 ? undefined : version,
        verified: version.length > 0,
      });
    }
    return tools;
  });

const probeTransport = (
  enrollment: EnrollmentService,
): Effect.Effect<SetupInventory["transport"], SetupError> =>
  enrollment.source().pipe(
    Effect.map((material) => ({
      policy: "loopback" as const,
      initialized: true as const,
      tlsFingerprint: material.tlsFingerprint,
    })),
    Effect.catchTag("SourceNotInitializedError", () =>
      Effect.succeed({ policy: "loopback" as const, initialized: false as const })),
    Effect.mapError((cause) =>
      fail("setup inventory", `source enrollment state could not be read: ${cause.message}`, "state")),
  );

const collectSetupInventory = (
  preflight: Pick<SetupInventory, "platform" | "home" | "credentialStorage">,
  transport: SetupInventory["transport"],
): Effect.Effect<
  Omit<SetupInventory, "discoveryFiles" | "discoveryEvidence" | "discoveryDigest">,
  SetupError,
  MachineState
> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const osRelease = yield* probeOsRelease(preflight.platform);
    const account = yield* Effect.try({
      try: () => {
        const identity = userInfo().username;
        if (identity.length === 0) throw new Error("empty username");
        return identity;
      },
      catch: () => fail("setup inventory", "the current account identity could not be read", "state"),
    });
    const tools = yield* probeTools(machine, preflight.platform);
    return {
      schema: "canonfig.setup-inventory/v1" as const,
      platform: preflight.platform,
      home: preflight.home,
      account,
      osRelease,
      nodeRuntime: `${process.version} (${process.execPath})`,
      credentialStorage: preflight.credentialStorage,
      transport,
      tools,
    };
  });

const checkDiscoverySizes = (
  machine: MachineState["Service"],
  files: ReadonlyArray<string>,
): Effect.Effect<
  {
    readonly accepted: ReadonlyArray<string>;
    readonly inputs: ReadonlyArray<SetupDiscoveryInput>;
    readonly exclusions: ReadonlyArray<string>;
  },
  SetupError
> =>
  Effect.gen(function*() {
    const accepted: Array<string> = [];
    const exclusions: Array<string> = [];
    const inputs: Array<SetupDiscoveryInput> = [];
    for (const file of files.slice(0, maxSetupDiscoveryFiles)) {
      const path = yield* machine.normalizePath({ path: file }).pipe(
        Effect.mapError((cause) =>
          fail("setup discovery", `discovery file ${file} is invalid: ${cause.message}`, "usage")),
      );
      const bytes = yield* machine.readFile({ path, maximumBytes: maxSetupDiscoveryFileBytes }).pipe(
        Effect.catchTag("FileSizeLimitError", () => Effect.succeed("oversized" as const)),
        Effect.catchTag("MachineFilesystemError", (cause) =>
          /\b(?:ENOENT|ENOTDIR)\b/u.test(cause.message)
            ? Effect.succeed(undefined)
            : Effect.fail(fail("setup discovery", `discovery file ${file} could not be read: ${cause.message}`, "usage"))),
        Effect.mapError((cause) =>
          cause instanceof SetupError
            ? cause
            : fail("setup discovery", `discovery file ${file} could not be read: ${cause.message}`, "usage")),
      );
      if (bytes === undefined) exclusions.push(`${file}: file not found`);
      else if (bytes === "oversized") {
        exclusions.push(`${file}: file exceeds the ${maxSetupDiscoveryFileBytes} byte discovery bound`);
      } else {
        accepted.push(path.absolute);
        inputs.push({ path: path.absolute, digest: sha256BytesHex(bytes) });
      }
    }
    if (files.length > maxSetupDiscoveryFiles) {
      exclusions.push(
        `${files.length - maxSetupDiscoveryFiles} file(s) exceed the ${maxSetupDiscoveryFiles} file discovery bound`,
      );
    }
    return { accepted, inputs, exclusions };
  });

const installerMethodFor = (recipe: InstallationRecipe): string | undefined => {
  switch (recipe.method) {
    case "homebrew": return "brew";
    case "npm":
    case "winget":
    case "uv":
    case "cargo":
      return recipe.method;
    case "source":
      return undefined;
  }
};

const setupRecipeFor = (
  tool: DiscoveredTool,
  inventoryTools: SetupInventory["tools"],
): SetupRecipe | undefined => {
  if (tool.reviewStatus !== "accepted") return undefined;
  const verifyExecutable = tool.verify.method === "command"
    ? tool.verify.command[0]
    : tool.verify.executable;
  if (verifyExecutable === undefined) return undefined;
  for (const recipe of tool.recipes) {
    const installerMethod = installerMethodFor(recipe);
    if (installerMethod === undefined || recipe.method === "source") continue;
    const installer = inventoryTools.find((candidate) => candidate.method === installerMethod);
    if (
      installer === undefined
      || recipe.command[0] !== installerMethod
      || recipe.command.length < 2
    ) {
      continue;
    }
    return {
      resource: tool.id,
      installerMethod,
      installerExecutable: installer.executable,
      arguments: recipe.command.slice(1),
      verifyExecutable,
      verifyArguments: tool.verify.method === "command" ? tool.verify.command.slice(1) : undefined,
      version: recipe.version,
      source: recipe.source,
      upstream: tool.upstream,
      integrity: recipe.integrity,
    };
  }
  return undefined;
};

const setupDiscoveryInputsUnchanged = (
  machine: MachineState["Service"],
  inputs: ReadonlyArray<SetupDiscoveryInput>,
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    for (const input of inputs) {
      const unchanged = yield* machine.normalizePath({ path: input.path }).pipe(
        Effect.flatMap((path) => machine.readFile({ path, maximumBytes: maxSetupDiscoveryFileBytes })),
        Effect.map((bytes) => sha256BytesHex(bytes) === input.digest),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!unchanged) return false;
    }
    return true;
  });

/**
 * Run discovery over the bounded file set. Files the operator passes that
 * setup cannot take become exclusions, not failures.
 */
export const runSetupDiscovery = (
  files: ReadonlyArray<string>,
  inventoryTools: SetupInventory["tools"],
): Effect.Effect<
  {
    readonly files: number;
    readonly paths: ReadonlyArray<string>;
    readonly inputs: ReadonlyArray<SetupDiscoveryInput>;
    readonly evidence: number;
    readonly digest: string;
    readonly recipes: ReadonlyArray<SetupRecipe>;
    readonly exclusions: ReadonlyArray<string>;
  },
  SetupError,
  MachineState
> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const emptyDigest = sha256Hex(canonicalJson(asJson({
      scannedPaths: [],
      resources: [],
      tools: [],
      skills: [],
      evidence: [],
      agentTasks: [],
    })));
    if (files.length === 0) {
      return { files: 0, paths: [], inputs: [], evidence: 0, digest: emptyDigest, recipes: [], exclusions: [] };
    }
    const bounded = yield* checkDiscoverySizes(machine, files);
    if (bounded.accepted.length === 0) {
      return {
        files: 0,
        paths: [],
        inputs: [],
        evidence: 0,
        digest: emptyDigest,
        recipes: [],
        exclusions: bounded.exclusions,
      };
    }
    const result = yield* scanDiscovery({
      files: bounded.accepted.map((path) => ({ path })),
    }).pipe(
      Effect.mapError((cause) => fail("setup discovery", `discovery failed: ${cause.message}`, "state")),
    );
    if (!(yield* setupDiscoveryInputsUnchanged(machine, bounded.inputs))) {
      return yield* fail(
        "setup discovery",
        "the setup discovery files changed or cannot be read during planning",
        "state",
        "Run setup plan again with the selected role, scope and files.",
      );
    }
    const recipes: Array<SetupRecipe> = [];
    const exclusions = [...bounded.exclusions];
    for (const tool of result.tools) {
      const installed = yield* machine.findExecutable({ name: tool.executable }).pipe(
        Effect.map(() => true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (installed) continue;
      const recipe = setupRecipeFor(tool, inventoryTools);
      if (recipe === undefined) {
        exclusions.push(`${tool.id}: no qualified recipe matches an available native installer`);
      } else {
        recipes.push(recipe);
      }
    }
    const digest = sha256Hex(canonicalJson(asJson(result)));
    return {
      files: bounded.accepted.length,
      paths: bounded.accepted,
      inputs: bounded.inputs,
      evidence: result.evidence.length,
      digest,
      recipes,
      exclusions,
    };
  });

const planItemsFor = (
  role: SetupRole,
  requestScope: SetupRequestScope,
  tools: SetupInventory["tools"],
  recipes: ReadonlyArray<SetupRecipe>,
): ReadonlyArray<SetupPlanItem> => {
  const items: Array<SetupPlanItem> = [];
  if (role === "source" && requestScope === "full") {
    items.push({
      id: "source-init",
      kind: "source-init",
      scope: "machine",
      optional: false,
      dependsOn: [],
      detail: {},
    });
  }
  items.push({
    id: "ensure-directories",
    kind: "ensure-directory",
    scope: "machine",
    optional: false,
    dependsOn: [],
    detail: { dir: ".canonfig" },
  });
  const verifiers = tools.map((tool) => `tool-verify:${tool.method}`);
  for (const tool of tools) {
    items.push({
      id: `tool-verify:${tool.method}`,
      kind: "tool-verify",
      scope: `resource:tool:${tool.method}`,
      optional: true,
      dependsOn: [],
      detail: { method: tool.method, executable: tool.executable },
    });
  }
  const installations = requestScope === "cli-only"
    ? []
    : recipes.map((recipe) => `recipe-install:${recipe.resource}`);
  if (requestScope !== "cli-only") {
    for (const recipe of recipes) {
      items.push({
        id: `recipe-install:${recipe.resource}`,
        kind: "recipe-install",
        scope: `resource:tool:${recipe.resource}`,
        optional: true,
        dependsOn: [`tool-verify:${recipe.installerMethod}`],
        detail: { ...recipe },
      });
    }
  }
  const wanted = [...verifiers, ...installations];
  if (wanted.length > 0) {
    items.push({
      id: "toolchain-verify",
      kind: "toolchain-verify",
      scope: "machine",
      optional: true,
      dependsOn: wanted,
      detail: {},
    });
  }
  return items;
};

const defaultSetupIntent = (role: SetupRole, requestScope: SetupRequestScope): string =>
  requestScope === "cli-only" ? "verify the CLI runs without machine changes" : `establish this machine as ${role}`;

export interface SetupPlanInput {
  readonly roleText: string;
  readonly scopeText?: string | undefined;
  readonly files: ReadonlyArray<string>;
  readonly intent?: string | undefined;
  readonly harnesses?: ReadonlyArray<string> | undefined;
  readonly imports?: SetupImportRequest | undefined;
  readonly environment?: ((name: string) => string | undefined) | undefined;
}

const planSourceSetup = (
  input: SetupPlanInput,
  role: SetupRole,
  requestScope: SetupRequestScope,
  planPath: string,
): Effect.Effect<SourceFolderPlan | undefined, SetupError, MachineState | StateRepository> => {
  const imports = input.imports ?? { kind: "offer" as const };
  if (role === "source" && requestScope === "full") {
    return planSourceFolder({
      folder: dirname(planPath),
      environment: input.environment ?? ((name) => process.env[name]),
      harnesses: input.harnesses,
      imports,
    });
  }
  if (input.harnesses !== undefined || imports.kind !== "offer") {
    return Effect.fail(fail(
      "setup plan",
      "--harness and --import flags apply only to a full Source setup",
      "usage",
      "Run setup plan --role source (with --scope full) to select harnesses or import their settings.",
    ));
  }
  return Effect.succeed(undefined);
};

const refuseOtherRole = (
  role: SetupRole,
  planPath: string,
  operation: string,
): Effect.Effect<void, SetupError, StateRepository> =>
  Effect.flatMap(StateRepository, (repository) =>
    (role === "source"
      ? refuseOnFollower(repository, "be set up as a Source")
      : refuseOnSource(repository, "be set up as a Follower", dirname(planPath))).pipe(
        Effect.mapError((cause) =>
          cause instanceof MachineRoleConflictError
            ? fail(operation, cause.message, "usage")
            : fail(operation, `the machine's role could not be read: ${cause.message}`, "state")),
      ));

/** Phase 1: inspect this machine and write a deterministic setup plan to `setup.json`. */
export const planSetup = (
  input: SetupPlanInput,
  planPath: string,
): Effect.Effect<SetupPlan, SetupError, MachineState | StateRepository> =>
  withSetupLock(planPath, "setup plan", Effect.gen(function*() {
    const machine = yield* MachineState;
    const role = yield* establishSetupRole(input.roleText);
    yield* refuseOtherRole(role, planPath, "setup plan");
    const requestScope = yield* establishSetupScope(input.scopeText ?? "full");
    const transport = yield* probeTransport(yield* makeEnrollment());
    const preflight = yield* runSetupPreflight(role, requestScope);
    const partial = yield* collectSetupInventory(preflight, transport);
    const discovery = yield* runSetupDiscovery(input.files, partial.tools);
    const inventory: SetupInventory = {
      ...partial,
      discoveryFiles: discovery.files,
      discoveryEvidence: discovery.evidence,
      discoveryDigest: discovery.digest,
    };
    const folder = yield* planSourceSetup(input, role, requestScope, planPath);
    const items = [...planItemsFor(role, requestScope, inventory.tools, discovery.recipes), ...folder?.items ?? []];
    const intent = input.intent ?? defaultSetupIntent(role, requestScope);
    const exclusions = discovery.exclusions;
    const planDigest = setupPlanDigest({
      role,
      scope: requestScope,
      intent,
      exclusions,
      inventory,
      items,
      discoveryInputs: discovery.inputs,
      imports: folder?.imports,
    });
    const timestamp = new Date().toISOString();
    const tailnet = yield* detectTailnet();
    const plan: SetupPlan = {
      schema: "canonfig.setup/v4",
      phase: "planned",
      role,
      scope: requestScope,
      discoveryPaths: [...discovery.paths],
      discoveryInputs: [...discovery.inputs],
      planDigest,
      intent,
      inventory,
      items: [...items],
      decisions: [
        `Setup role: ${role}. Canonfig checked the role before inspecting this machine.`,
        inventory.transport.initialized
          ? "This machine already has a Source identity. Setup keeps its existing connection identity."
          : "Canonfig found no Source identity on this machine. Choose the Source service transport after setup.",
        tailnet.ready
          ? `${tailnet.detail} After setup, choose Tailscale in Settings, Source service, or run canonfig source service install --tailnet.`
          : tailnet.detail,
        ...inventory.tools.flatMap((tool) => tool.reason ? [tool.reason] : []),
        ...folder?.decisions ?? [],
      ],
      exclusions,
      imports: folder?.imports,
      evidence: [
        `Machine checked: ${inventory.platform} ${inventory.osRelease}. Tools found: ${inventory.tools.length}. `
        + `Files checked for required tools: ${discovery.files}. Tool findings: ${discovery.evidence}.`,
      ],
      results: items.map((item): SetupItemResult => ({ id: item.id, status: "pending" })),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    yield* writePlan(machine, planPath, plan);
    return plan;
  }));

const verifySetupRecipe = (recipe: SetupRecipe, installer: MachinePath) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    let searchPath: ReadonlyArray<MachinePath> | undefined;
    if (recipe.installerMethod === "npm") {
      const prefixResult = yield* machine.runProcess({
        executable: installer,
        arguments: ["prefix", "--global"],
        timeoutMilliseconds: setupProcessTimeoutMilliseconds,
        maximumOutputBytes: maxSetupProcessBytes,
      }).pipe(
        Effect.mapError(() =>
          fail("setup apply", "npm installation prefix could not be inspected", "prerequisite")),
      );
      const prefix = new TextDecoder().decode(prefixResult.standardOutput).trim();
      const paths = installer.platform === "windows" ? win32 : posix;
      if (prefixResult.exitCode !== 0 || !paths.isAbsolute(prefix)) {
        return yield* fail(
          "setup apply",
          "npm did not report an absolute global installation prefix",
          "prerequisite",
        );
      }
      const directory = yield* machine.normalizePath({
        path: installer.platform === "windows" ? prefix : paths.join(prefix, "bin"),
      }).pipe(
        Effect.mapError(() =>
          fail("setup apply", "npm installation prefix is invalid", "prerequisite")),
      );
      searchPath = [directory];
    }
    const target = yield* machine.findExecutable({
      name: recipe.verifyExecutable,
      searchPath,
      installMethods: searchPath === undefined
        ? [{ method: recipe.installerMethod, installer }]
        : undefined,
    }).pipe(
      Effect.mapError((cause) =>
        fail(
          "setup apply",
          `recipe ${recipe.resource} did not install its verifier: ${cause.message}`,
          "prerequisite",
        )),
    );
    if (recipe.verifyArguments !== undefined) {
      const verified = yield* machine.runProcess({
        executable: target.path,
        arguments: recipe.verifyArguments,
        timeoutMilliseconds: setupProcessTimeoutMilliseconds,
        maximumOutputBytes: maxSetupProcessBytes,
      }).pipe(
        Effect.mapError((cause) =>
          fail("setup apply", `recipe ${recipe.resource} verification failed: ${cause.message}`, "state")),
      );
      if (verified.exitCode !== 0) {
        return yield* fail(
          "setup apply",
          `recipe ${recipe.resource} verifier exited ${String(verified.exitCode)}`,
          "prerequisite",
        );
      }
    }
    return { evidence: `installed and verified ${recipe.resource} ${recipe.version}` };
  });

const executeSetupItem = (
  item: SetupPlanItem,
  completedIds: ReadonlySet<string>,
  environment: (name: string) => string | undefined,
): Effect.Effect<{ readonly evidence: string }, SetupError | MachineRoleConflictError, MachineState | StateRepository> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    switch (item.kind) {
      case "source-init": {
        const enrollment = yield* makeEnrollment();
        const material = yield* enrollment.initializeSource().pipe(
          Effect.mapError((cause) =>
            cause instanceof MachineRoleConflictError
              ? cause
              : fail("setup apply", `source initialization failed: ${cause.message}`, "prerequisite")),
        );
        return { evidence: `source initialized as ${material.source.keyId}` };
      }
      case "ensure-directory": {
        const directories = yield* machine.userDirectories().pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `machine directories could not be read: ${cause.message}`, "state")),
        );
        const path = yield* machine.normalizePath({ path: ".canonfig", base: directories.home }).pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `the setup directory is invalid: ${cause.message}`, "state")),
        );
        yield* machine.ensureDirectory({ path, mode: 0o700 }).pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `the setup directory could not be ensured: ${cause.message}`, "state")),
        );
        return { evidence: `ensured directory ${path.absolute}` };
      }
      case "tool-verify": {
        const method = String(item.detail["method"] ?? "");
        const executableValue = String(item.detail["executable"] ?? "");
        const executable = yield* machine.normalizePath({ path: executableValue }).pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `tool ${method} has an invalid executable: ${cause.message}`, "state")),
        );
        const found = yield* machine.findExecutable({ name: method }).pipe(
          Effect.map((discovered) => discovered.path.absolute),
          Effect.catch(() => Effect.succeed(undefined)),
        );
        if (found !== executable.absolute) {
          return yield* fail(
            "setup apply",
            `tool ${method} moved since planning (${executable.absolute} no longer resolves on PATH)`,
            "state",
          );
        }
        const probe = yield* probeVersion(machine, executable).pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `tool ${method} could not be verified: ${cause.message}`, "state")),
        );
        if (!probe.ran) {
          return yield* fail("setup apply", `tool ${method} was not run: ${probe.reason}`, "prerequisite");
        }
        if (probe.result.exitCode !== 0) {
          return yield* fail(
            "setup apply",
            `tool ${method} failed its bounded --version check with exit ${String(probe.result.exitCode)}`,
            "prerequisite",
          );
        }
        const version = new TextDecoder().decode(probe.result.standardOutput).split("\n")[0]!.trim().slice(0, 200);
        return { evidence: `tool ${method} verified at ${executable.absolute} (${version})` };
      }
      case "recipe-install": {
        const recipe = yield* Schema.decodeUnknownEffect(SetupRecipe)(item.detail).pipe(
          Effect.mapError(() => fail("setup apply", `recipe ${item.id} is invalid`, "state")),
        );
        const installer = yield* machine.normalizePath({ path: recipe.installerExecutable }).pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `recipe installer path is invalid: ${cause.message}`, "state")),
        );
        const currentInstaller = yield* machine.findExecutable({ name: recipe.installerMethod }).pipe(
          Effect.map((found) => found.path.absolute),
          Effect.catch(() => Effect.succeed(undefined)),
        );
        if (currentInstaller !== installer.absolute) {
          return yield* fail(
            "setup apply",
            `installer ${recipe.installerMethod} moved since planning`,
            "state",
          );
        }
        const installed = yield* machine.runProcess({
          executable: installer,
          arguments: recipe.arguments,
          timeoutMilliseconds: setupRecipeTimeoutMilliseconds,
          maximumOutputBytes: maxSetupRecipeOutputBytes,
        }).pipe(
          Effect.mapError((cause) =>
            fail("setup apply", `recipe ${recipe.resource} could not run: ${cause.message}`, "state")),
        );
        if (installed.exitCode !== 0) {
          return yield* fail(
            "setup apply",
            `recipe ${recipe.resource} failed with exit ${String(installed.exitCode)}`,
            "prerequisite",
          );
        }
        return yield* verifySetupRecipe(recipe, installer);
      }
      case "toolchain-verify": {
        const verified = [...completedIds].filter((id) =>
          id.startsWith("tool-verify:") || id.startsWith("recipe-install:"),
        );
        return { evidence: `toolchain verified: ${verified.join(", ") || "no tools"}` };
      }
      case "folder-scaffold": return yield* executeFolderScaffold(item);
      case "harness-import": return yield* executeHarnessImport(item, environment);
    }
  });

/** Phase 2: apply the saved setup plan in deterministic order. */
export const applySetup = (
  planPath: string,
  environment: (name: string) => string | undefined,
  expectedDigest?: string,
): Effect.Effect<SetupPlan, SetupError, MachineState | StateRepository> =>
  withSetupLock(planPath, "setup apply", Effect.gen(function*() {
    const machine = yield* MachineState;
    const stored = yield* readPlan(machine, planPath);
    if (stored === undefined) {
      return yield* fail("setup apply", "no setup plan exists", "usage", "Run setup plan first.");
    }
    yield* checkPlanDigest(stored, expectedDigest, "setup apply");
    yield* refuseOtherRole(stored.role, planPath, "setup apply");
    if (!(yield* setupDiscoveryInputsUnchanged(machine, stored.discoveryInputs))) {
      return yield* fail(
        "setup apply",
        "the setup discovery files changed or cannot be read since planning",
        "prerequisite",
        "Run setup plan again with the selected role, scope and files, then review and apply the new plan.",
      );
    }

    const byId = new Map<string, SetupItemResult>(stored.results.map((result) => [result.id, result]));
    const completedIds = new Set<string>(
      stored.results.filter((result) => result.status === "completed").map((result) => result.id),
    );
    const evidence = [...stored.evidence];

    const save = (phase: SetupPhase): Effect.Effect<SetupPlan, SetupError> => {
      const next: SetupPlan = {
        ...stored,
        phase,
        evidence: [...evidence],
        results: stored.items.map((item) => byId.get(item.id) ?? { id: item.id, status: "pending" }),
        updatedAt: new Date().toISOString(),
      };
      return writePlan(machine, planPath, next).pipe(Effect.as(next));
    };

    for (const item of stored.items) {
      if (completedIds.has(item.id)) continue;
      const blocked = item.dependsOn.filter((dependency) => !completedIds.has(dependency));
      if (blocked.length > 0) {
        byId.set(item.id, {
          id: item.id,
          status: "skipped",
          evidence: `skipped ${item.id}: dependency ${blocked.join(", ")} did not complete`,
        });
        continue;
      }
      const outcome = yield* executeSetupItem(item, completedIds, environment).pipe(
        Effect.map((result) => ({ ok: true as const, evidence: result.evidence })),
        Effect.catch((cause) => Effect.succeed({
          ok: false as const,
          cause: cause instanceof MachineRoleConflictError
            ? fail("setup apply", cause.message, "usage")
            : cause,
        })),
      );
      if (outcome.ok) {
        completedIds.add(item.id);
        byId.set(item.id, { id: item.id, status: "completed", evidence: outcome.evidence });
        evidence.push(outcome.evidence);
      } else {
        const message = `${item.id} failed: ${outcome.cause.message}`;
        byId.set(item.id, { id: item.id, status: "failed", evidence: message });
        evidence.push(message);
        if (!item.optional) {
          yield* save("failed");
          return yield* outcome.cause;
        }
      }
    }

    return yield* save("applied");
  }));

/** Read-only view of the saved setup plan and item results. */
export interface SetupStatus {
  readonly phase: SetupPhase | "unplanned";
  readonly role?: SetupRole | undefined;
  readonly scope?: SetupRequestScope | undefined;
  readonly intent?: string | undefined;
  readonly discoveryPaths: ReadonlyArray<string>;
  readonly discoveryInputs?: ReadonlyArray<SetupDiscoveryInput> | undefined;
  readonly planDigest?: string | undefined;
  readonly items: ReadonlyArray<SetupItemResult>;
}

export const setupStatus = (
  planPath: string,
): Effect.Effect<SetupStatus, SetupError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const plan = yield* readPlan(machine, planPath);
    if (plan === undefined) {
      return {
        phase: "unplanned",
        discoveryPaths: [],
        items: [],
      };
    }
    return {
      phase: plan.phase,
      role: plan.role,
      scope: plan.scope,
      intent: plan.intent,
      discoveryPaths: [...plan.discoveryPaths],
      discoveryInputs: plan.discoveryInputs,
      planDigest: plan.planDigest,
      items: [...plan.results],
    };
  });
