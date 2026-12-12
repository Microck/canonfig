import { Schema } from "effect";
import { TARGET_IDS } from "../projection/model.ts";

/** The machine role setup establishes before any role-specific inspection. */
export const SetupRole = Schema.Literals(["source", "follower"]);
export type SetupRole = typeof SetupRole.Type;

/**
 * How much of the machine setup establishes. `full` is the default.
 * `cli-only` verifies the CLI runs without creating identities, installing
 * recipes, scaffolding the Canonical Folder, or touching schedules and remote
 * connections.
 */
export const SetupRequestScope = Schema.Literals(["full", "cli-only"]);
export type SetupRequestScope = typeof SetupRequestScope.Type;

/** Current lifecycle phase of a saved setup plan. */
export const SetupPhase = Schema.Literals(["planned", "applied", "failed"]);
export type SetupPhase = typeof SetupPhase.Type;

/** Bounds that keep setup inspection deterministic on any machine. */
export const maxSetupTools = 16;
export const maxSetupDiscoveryFiles = 32;
export const maxSetupDiscoveryFileBytes = 256 * 1024;
export const maxSetupPlanBytes = 16 * 1024 * 1024;
export const maxSetupProcessBytes = 16 * 1024;
export const setupProcessTimeoutMilliseconds = 5_000;
export const setupRecipeTimeoutMilliseconds = 5 * 60_000;
export const maxSetupRecipeOutputBytes = 64 * 1024;

/** Installer methods setup probes, per platform. */
export const setupToolMethodsFor = (
  platform: "linux" | "macos" | "windows",
): ReadonlyArray<string> => {
  switch (platform) {
    case "linux":
      return ["apt", "npm", "pnpm", "bun", "uv", "cargo"];
    case "macos":
      return ["brew", "npm", "pnpm", "bun", "uv", "cargo"];
    case "windows":
      return ["winget", "npm", "pnpm", "bun", "uv", "cargo"];
  }
};

export const SetupInventoryTool = Schema.Struct({
  method: Schema.String,
  executable: Schema.String,
  version: Schema.optional(Schema.String),
  verified: Schema.Boolean,
  reason: Schema.optional(Schema.String),
});
export type SetupInventoryTool = typeof SetupInventoryTool.Type;

/**
 * Bounded typed inventory: verified OS, account, transport, runtime, and tool
 * identities. Every probe is a structured native invocation or a direct
 * machine query; setup never generates shell syntax.
 */
export const SetupInventory = Schema.Struct({
  schema: Schema.Literal("canonfig.setup-inventory/v1"),
  platform: Schema.Literals(["linux", "macos", "windows"]),
  home: Schema.String,
  account: Schema.String,
  osRelease: Schema.String,
  nodeRuntime: Schema.String,
  credentialStorage: Schema.Struct({
    kind: Schema.Literals(["local-file", "unavailable"]),
    verification: Schema.optional(Schema.String),
    recovery: Schema.optional(Schema.String),
  }),
  transport: Schema.Struct({
    policy: Schema.Literal("loopback"),
    initialized: Schema.Boolean,
    tlsFingerprint: Schema.optional(Schema.String),
  }),
  tools: Schema.Array(SetupInventoryTool),
  discoveryFiles: Schema.Number,
  discoveryEvidence: Schema.Number,
  discoveryDigest: Schema.String,
});
export type SetupInventory = typeof SetupInventory.Type;

export const SetupRecipe = Schema.Struct({
  resource: Schema.String,
  installerMethod: Schema.String,
  installerExecutable: Schema.String,
  arguments: Schema.Array(Schema.String),
  verifyExecutable: Schema.String,
  /** Absent: the verifier is checked for presence only and never run. */
  verifyArguments: Schema.optional(Schema.Array(Schema.String)),
  version: Schema.String,
  source: Schema.String,
  upstream: Schema.optional(Schema.String),
  integrity: Schema.optional(Schema.String),
});
export type SetupRecipe = typeof SetupRecipe.Type;

export const SetupItemKind = Schema.Literals([
  "source-init",
  "ensure-directory",
  "tool-verify",
  "recipe-install",
  "toolchain-verify",
  "folder-scaffold",
  "harness-import",
]);
export type SetupItemKind = typeof SetupItemKind.Type;

/** One executable plan step. */
export const SetupPlanItem = Schema.Struct({
  id: Schema.String,
  kind: SetupItemKind,
  scope: Schema.String,
  optional: Schema.Boolean,
  dependsOn: Schema.Array(Schema.String),
  detail: Schema.Record(Schema.String, Schema.Unknown),
});
export type SetupPlanItem = typeof SetupPlanItem.Type;

/** Recorded outcome of one setup item. */
export const SetupItemResult = Schema.Union([
  Schema.Struct({ id: Schema.String, status: Schema.Literal("pending") }),
  Schema.Struct({
    id: Schema.String,
    status: Schema.Literals(["completed", "failed"]),
    evidence: Schema.String,
  }),
  Schema.Struct({
    id: Schema.String,
    status: Schema.Literal("skipped"),
    evidence: Schema.optionalKey(Schema.String),
  }),
]);
export type SetupItemResult = typeof SetupItemResult.Type;

export const SetupDiscoveryInput = Schema.Struct({
  path: Schema.String,
  digest: Schema.String,
});
export type SetupDiscoveryInput = typeof SetupDiscoveryInput.Type;

export const SetupImportSource = Schema.Literals([...TARGET_IDS, "agents"]);
export const SetupImportCategory = Schema.Literals(["instructions", "rules", "skills", "agents", "commands", "mcp"]);
export const SetupImportLocation = Schema.Struct({
  id: Schema.String,
  source: SetupImportSource,
  path: Schema.String,
});
export const SetupImportSkip = Schema.Struct({
  source: SetupImportSource,
  path: Schema.String,
  reason: Schema.String,
});
export const SetupImportCollision = Schema.Struct({
  kind: Schema.Literals(["candidates", "folder", "projected-skill"]),
  target: Schema.String,
  candidates: Schema.Array(SetupImportLocation),
  folderItems: Schema.optional(Schema.Array(Schema.String)),
});
export type SetupImportCollision = typeof SetupImportCollision.Type;

/** One importable item a selected harness holds, as the plan lists it for review. */
export const SetupImportOffer = Schema.Struct({
  id: Schema.String,
  source: SetupImportSource,
  harnesses: Schema.Array(Schema.Literals(TARGET_IDS)),
  category: SetupImportCategory,
  name: Schema.String,
  /** Display path, relative to the machine's home where possible. */
  path: Schema.String,
  target: Schema.String,
  /** Literal credentials the import turns into `fromEnv` references: `env.TOKEN -> fromEnv TOKEN`. */
  secrets: Schema.Array(Schema.String),
  notes: Schema.Array(Schema.String),
});
export type SetupImportOffer = typeof SetupImportOffer.Type;

/**
 * The structured harness import review shared by CLI and GUI. The CLI alone
 * formats skipped items and collisions as command-line guidance.
 */
export const SetupImportReview = Schema.Struct({
  request: Schema.Literals(["offer", "none", "all", "some"]),
  offered: Schema.Array(SetupImportOffer),
  /** Offered ids identical to what the folder already holds. */
  present: Schema.Array(Schema.String),
  skipped: Schema.Array(SetupImportSkip),
  collisions: Schema.Array(SetupImportCollision),
});
export type SetupImportReview = typeof SetupImportReview.Type;

/**
 * The persisted two-phase setup plan (`setup.json`). `setup plan` writes it
 * with `phase: "planned"`; `setup apply` executes the planned items in order
 * and updates `phase` and `results`.
 */
export const SetupPlan = Schema.Struct({
  schema: Schema.Literal("canonfig.setup/v4"),
  phase: SetupPhase,
  role: SetupRole,
  scope: SetupRequestScope,
  discoveryPaths: Schema.Array(Schema.String),
  discoveryInputs: Schema.Array(SetupDiscoveryInput),
  planDigest: Schema.String,
  intent: Schema.String,
  inventory: SetupInventory,
  items: Schema.Array(SetupPlanItem),
  decisions: Schema.Array(Schema.String),
  exclusions: Schema.Array(Schema.String),
  imports: Schema.optional(SetupImportReview),
  evidence: Schema.Array(Schema.String),
  results: Schema.Array(SetupItemResult),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type SetupPlan = typeof SetupPlan.Type;

export const decodeSetupPlan = Schema.decodeUnknownSync(SetupPlan, { onExcessProperty: "error" });
export const encodeSetupPlan = Schema.encodeUnknownSync(SetupPlan);
