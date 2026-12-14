import { Schema } from "effect";

import { SecretNameSchema, ToolId } from "./brand.ts";
import { isReservedConfigSegment } from "./config-path.ts";
import {
  AutomaticRecipeMethod as AutomaticRecipeMethodSchema,
  RecipeSourceMetadata as RecipeSourceMetadataSchema,
  RecipeIndexPolicy as RecipeIndexPolicySchema,
  RecipeMethod as RecipeMethodSchema,
  RecipeVersionPolicy,
  recipeValidationIssue,
} from "./recipe-versions.ts";

/**
 * Profile Resource kinds and Apply Policies from the architecture contract.
 * The defaults table is the single source of truth for policy-kind defaults.
 */

export const ResourceKind = Schema.Literals([
  "file",
  "directory",
  "config",
  "skill",
  "tool",
  "credential",
]);
export type ResourceKind = Schema.Schema.Type<typeof ResourceKind>;

export const ApplyPolicy = Schema.Literals([
  "replace",
  "mirror-owned",
  "merge",
  "replace-if-unmodified",
  /**
   * Canonfig owns only what it writes: a marked Source section of a text
   * file, or the entries of a directory. The rest belongs to the machine.
   */
  "append-local",
  "ensure",
  "require-local",
]);
export type ApplyPolicy = Schema.Schema.Type<typeof ApplyPolicy>;

/** The default Apply Policy for each resource kind, per the architecture contract. */
export const defaultPolicyForKind = {
  file: "replace",
  directory: "mirror-owned",
  config: "merge",
  skill: "replace-if-unmodified",
  tool: "ensure",
  credential: "require-local",
} satisfies Readonly<Record<ResourceKind, ApplyPolicy>>;

/** Which policies are compatible with which kinds. `ensure` and `require-local` are kind-specific. */
const compatiblePolicies = {
  file: ["replace", "replace-if-unmodified", "append-local"],
  directory: ["mirror-owned", "replace", "replace-if-unmodified", "append-local"],
  config: ["merge", "replace", "replace-if-unmodified"],
  skill: ["replace-if-unmodified", "replace"],
  tool: ["ensure"],
  credential: ["require-local"],
} satisfies Readonly<Record<ResourceKind, ReadonlyArray<ApplyPolicy>>>;

export const policyCompatibleWithKind = (kind: ResourceKind, policy: ApplyPolicy): boolean =>
  compatiblePolicies[kind].some((candidate) => candidate === policy);

/** Platform selector for installation recipes and path mapping. */
export const Platform = Schema.Literals(["linux", "macos", "windows"]);
export type Platform = Schema.Schema.Type<typeof Platform>;

export const EnvironmentName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, { expected: "an environment variable name" }),
);
export const StoredSecretBinding = Schema.Struct({ fromSecret: SecretNameSchema });
const isEnvironmentName = Schema.is(EnvironmentName);
export const ToolEnvironment = Schema.Record(Schema.String, StoredSecretBinding).check(
  Schema.makeFilter((env) => {
    const names = Object.keys(env);
    const invalid = names.find((name) => !isEnvironmentName(name) || isReservedConfigSegment(name));
    if (invalid !== undefined) return { path: [invalid], issue: "Invalid or reserved environment variable name" };
    return new Set(names.map((name) => name.toUpperCase())).size === names.length
      || "Environment variable names must be distinct even on Windows, where case is ignored";
  }),
);
export type ToolEnvironment = Schema.Schema.Type<typeof ToolEnvironment>;

export const RecipeMethod = RecipeMethodSchema;
export type RecipeMethod = Schema.Schema.Type<typeof RecipeMethod>;
export const AutomaticRecipeMethod = AutomaticRecipeMethodSchema;
export type AutomaticRecipeMethod = Schema.Schema.Type<typeof AutomaticRecipeMethod>;

/**
 * A build policy is part of the reviewed recipe contract. The default keeps
 * package lifecycle hooks disabled. A required build policy records the
 * bounds a future sandboxed builder would need; the current process executor
 * deliberately escalates this mode to Human Action Required.
 */
export const BuildCapability = Schema.Literals([
  "read-files",
  "write-files",
  "network",
  "execute",
]);
export type BuildCapability = Schema.Schema.Type<typeof BuildCapability>;

export const BuildStep = Schema.Struct({
  executable: Schema.NonEmptyString,
  arguments: Schema.Array(Schema.String),
});
export type BuildStep = Schema.Schema.Type<typeof BuildStep>;

export const BuildPolicy = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("scripts-disabled"),
  }),
  Schema.Struct({
    mode: Schema.Literal("required"),
    reviewedBy: Schema.NonEmptyString,
    reviewedAt: Schema.NonEmptyString,
    executables: Schema.Array(Schema.NonEmptyString),
    paths: Schema.Array(Schema.NonEmptyString),
    origins: Schema.Array(Schema.NonEmptyString),
    capabilities: Schema.Array(BuildCapability),
    steps: Schema.Array(BuildStep),
  }),
]);
export type BuildPolicy = Schema.Schema.Type<typeof BuildPolicy>;

export type { RecipeSource } from "./recipe-versions.ts";
export { RecipeSourceMetadataSchema as RecipeSourceMetadata };
export const RecipeIndexPolicy = RecipeIndexPolicySchema;
export type RecipeIndexPolicy = Schema.Schema.Type<typeof RecipeIndexPolicySchema>;

/** Portable POSIX mode bits accepted by authoring and published resource contracts. */
export const FilesystemMode = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(0o7777),
);

export const ConfigFormat = Schema.Literals(["toml", "json", "yaml"]);
export type ConfigFormat = Schema.Schema.Type<typeof ConfigFormat>;

/** The portable JSON/YAML/TOML value subset. Array order is always semantic. */
export type ConfigValue =
  | string
  | number
  | boolean
  | ReadonlyArray<ConfigValue>
  | { readonly [key: string]: ConfigValue };

// Null is deliberately excluded because TOML has no null value. Never coerce it.
export const ConfigValue: Schema.Codec<ConfigValue> = Schema.suspend(() => Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(ConfigValue),
  Schema.Record(Schema.String, ConfigValue).check(Schema.makeFilter((value) => {
    const reserved = Object.keys(value).find(isReservedConfigSegment);
    return reserved === undefined
      ? undefined
      : { path: [reserved], issue: "config value contains a reserved prototype field" };
  })),
]));

const ToolRecipeRefSchema = Schema.Struct({
  platform: Platform,
  method: RecipeMethod,
  package: Schema.NonEmptyString,
  version: Schema.optional(Schema.NonEmptyString),
  versionPolicy: Schema.optional(RecipeVersionPolicy),
  indexPolicy: Schema.optional(RecipeIndexPolicySchema),
  buildPolicy: Schema.optional(BuildPolicy),
  source: Schema.optional(Schema.Union([
    Schema.NonEmptyString,
    RecipeSourceMetadataSchema,
  ])),
  upstream: Schema.optional(Schema.NonEmptyString),
  architecture: Schema.optional(Schema.NonEmptyString),
  artifactDigest: Schema.optional(Schema.NonEmptyString),
  entrypoint: Schema.optional(Schema.NonEmptyString),
  dependencyPolicy: Schema.optional(Schema.NonEmptyString),
  executionContext: Schema.optional(Schema.NonEmptyString),
});

export const ToolRecipeRef = ToolRecipeRefSchema.check(
  Schema.makeFilter(recipeValidationIssue),
);
export type ToolRecipeRef = Schema.Schema.Type<typeof ToolRecipeRef>;

export const LoginRequirement = Schema.Union([
  Schema.Struct({ required: Schema.Literal(false) }),
  Schema.Struct({
    required: Schema.Literal(true),
    howTo: Schema.NonEmptyString,
  }),
]);
export type LoginRequirement = Schema.Schema.Type<typeof LoginRequirement>;

/**
 * Where a bounded Configuration Agent may install this tool, and from where.
 *
 * Declared, never inferred. An Agent Task used to be given the resource target
 * as its only writable path, which for a tool is the bare executable name
 * rather than a path, and no origins at all: the controlled executor could
 * authorize no install action, so the task could only "succeed" if the tool
 * turned out to be present already.
 *
 * A tool that omits this is simply not installable by an agent, and says so as
 * a human action rather than dispatching a task that cannot be satisfied.
 */
/**
 * An exact HTTPS origin, with no path, query, credentials or trailing slash.
 *
 * Checked here rather than only where the agent runs: an `http://` origin in a
 * profile can never authorize anything, because the harness filters it out
 * before execution, so accepting it at publication only defers the discovery
 * to a follower that then reports bounds it does not have.
 */
const isExactHttpsOrigin = (value: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && parsed.origin === value;
};

export const AgentInstallBounds = Schema.Struct({
  /** Paths or roots the agent may write, as authored targets. */
  paths: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  /** Exact HTTPS origins the agent may fetch from. */
  origins: Schema.optional(
    Schema.Array(Schema.NonEmptyString).check(
      Schema.makeFilter((origins) => {
        const rejected = origins.find((origin) => !isExactHttpsOrigin(origin));
        return rejected === undefined ? undefined : {
          path: ["origins"],
          issue: `agent install origin must be an exact HTTPS origin: ${rejected}`,
        };
      }),
    ),
  ),
});
export type AgentInstallBounds = Schema.Schema.Type<typeof AgentInstallBounds>;

/** A discovered tool entry from the source scan, per the profile contract. */
export const InvocationEvidence = Schema.Struct({
  source: Schema.NonEmptyString,
  line: Schema.Int.check(Schema.isGreaterThan(0)),
  invocation: Schema.NonEmptyString,
  resolvedExecutable: Schema.optional(Schema.NonEmptyString),
  packageManager: Schema.optional(Schema.NonEmptyString),
});
export type InvocationEvidence = Schema.Schema.Type<typeof InvocationEvidence>;

const ToolRecipeSchema = Schema.Struct({
  platform: Platform,
  method: RecipeMethod,
  package: Schema.NonEmptyString,
  version: Schema.optional(Schema.NonEmptyString),
  source: Schema.optional(Schema.Union([
    Schema.NonEmptyString,
    RecipeSourceMetadataSchema,
  ])),
});
export const ToolRecipe = ToolRecipeSchema.check(
  Schema.makeFilter(recipeValidationIssue),
);
export type ToolRecipe = Schema.Schema.Type<typeof ToolRecipe>;

export const DiscoveredTool = Schema.Struct({
  id: ToolId,
  upstream: Schema.NonEmptyString,
  evidence: Schema.Array(InvocationEvidence),
  recipes: Schema.Array(ToolRecipe),
  verify: Schema.Struct({
    command: Schema.Array(Schema.NonEmptyString),
    expectContains: Schema.optional(Schema.String),
  }),
  login: LoginRequirement,
});
export type DiscoveredTool = Schema.Schema.Type<typeof DiscoveredTool>;
