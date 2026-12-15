import type { NativePlugin } from "./native-plugin.ts";
import type { ConfigValue, Platform } from "../domain/resource.ts";

/**
 * The Canonical Model: everything `~/.canonfig/` says, after `local/` is
 * merged in. `folder.ts` builds it; adapters read it and never touch the disk.
 */

export const TARGET_IDS = [
  "codex", "claude-code", "amp", "oh-my-pi", "pi", "factory-droid",
  "cursor", "devin", "opencode", "grok-build", "antigravity", "copilot-cli",
  "kimi", "kilo", "hermes", "qwen", "zcode",
] as const;

export type TargetId = (typeof TARGET_IDS)[number];

/** Expand the authored shorthand once; projection uses only harness membership. */
export const preservedMcpHarnesses = (value: boolean | ReadonlyArray<TargetId> | undefined): ReadonlySet<TargetId> =>
  new Set(value === true ? TARGET_IDS : value === false || value === undefined ? [] : TARGET_IDS.filter((id) => value.includes(id)));

/** Stable local.jsonc shorthand, including all harnesses rather than only installed ones. */
export const preservedMcpConfig = (harnesses: ReadonlySet<TargetId>): boolean | TargetId[] =>
  harnesses.size === TARGET_IDS.length ? true : harnesses.size === 0 ? false : TARGET_IDS.filter((id) => harnesses.has(id));

export const HOOK_EVENTS = [
  "session_start", "session_end", "prompt_submit", "before_agent", "after_agent",
  "before_tool", "after_tool", "before_compact", "after_compact", "stop",
  "subagent_start", "subagent_stop",
] as const;

export const CAPABILITIES = [
  "read", "write", "search", "shell", "web", "mcp", "subagent", "test", "git",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];
export type Capability = (typeof CAPABILITIES)[number];

/** What a harness can be given; `surfaces.<harness>` in canonfig.jsonc picks from these. */
export const SURFACE_CATEGORIES = [
  "instructions", "rules", "skills", "plugins", "agents", "commands", "hooks", "mcp", "settings",
] as const;

export type SurfaceCategory = (typeof SURFACE_CATEGORIES)[number];

/** An environment reference; MCP secrets stay references and are never copied. */
export interface SecretReference {
  readonly fromEnv: string;
  readonly default?: string | undefined;
}

export interface StoredSecretReference {
  readonly fromSecret: string;
}

export type SecretValue = string | SecretReference | StoredSecretReference;

interface McpBase {
  /** An omitted list allows every eligible harness. */
  readonly harnesses?: ReadonlyArray<TargetId> | undefined;
  readonly requires?: ReadonlyArray<string> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly enabledTools?: ReadonlyArray<string> | undefined;
  readonly disabledTools?: ReadonlyArray<string> | undefined;
}

export interface StdioMcpServer extends McpBase {
  readonly transport: "stdio";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env: Readonly<Record<string, SecretValue>>;
}

export interface RemoteMcpServer extends McpBase {
  readonly transport: "streamable-http" | "sse";
  readonly url: string;
  readonly headers: Readonly<Record<string, SecretValue>>;
  readonly proxy?: true | undefined;
}

export type McpServer = StdioMcpServer | RemoteMcpServer;

export interface HookMatcher {
  readonly capabilities: ReadonlyArray<Capability>;
  readonly tools: ReadonlyArray<string>;
  readonly inputRegex?: string | undefined;
}

/**
 * One enabled hook. `run[0]` is absolute when it names a script under the
 * folder's `hooks/` directory, so the hook runner works from any directory.
 */
export interface Hook {
  readonly id: string;
  readonly event: HookEvent;
  readonly matcher: HookMatcher;
  readonly run: ReadonlyArray<string>;
  readonly timeoutMs: number;
  readonly onFailure: "block" | "warn" | "ignore";
}

export interface RuleDocument {
  readonly id: string;
  readonly description?: string | undefined;
  readonly paths: ReadonlyArray<string>;
  readonly activation?: "always" | "path" | "manual" | "model" | undefined;
  /** Body without frontmatter. */
  readonly content: string;
  /** Absolute path of the authored file, for harnesses that link rules by path. */
  readonly source: string;
}

export interface AgentDocument {
  readonly id: string;
  readonly description: string;
  /** `inherit` leaves the harness default. */
  readonly model: string;
  readonly tools: ReadonlyArray<Capability>;
  readonly writable: boolean;
  readonly content: string;
}

export interface CommandDocument {
  readonly id: string;
  readonly description: string;
  readonly argumentHint?: string | undefined;
  readonly content: string;
}

export interface SkillFile {
  /** Relative to the skill directory, forward slashes. */
  readonly path: string;
  readonly content: Uint8Array;
  readonly executable: boolean;
}

export interface SkillTree {
  readonly name: string;
  readonly description: string;
  readonly files: ReadonlyArray<SkillFile>;
}

export interface SettingsKey {
  /** Config key path with `.` between segments (`\.` escapes a dot). */
  readonly path: string;
  readonly value: ConfigValue;
}

/** Declared `settings.<harness>` keys, sorted by path, per harness. */
export type HarnessSettings = Readonly<Partial<Record<TargetId, ReadonlyArray<SettingsKey>>>>;

/** Categories whose harness outputs `local.appendLocal` can share with the machine. */
export const APPEND_LOCAL_CATEGORIES = ["instructions", "skills"] as const;
export type AppendLocalCategory = (typeof APPEND_LOCAL_CATEGORIES)[number];

/**
 * A file, directory or config file the folder authors outside every harness
 * (`resources.<id>` in canonfig.jsonc). `target` is home-relative as
 * authored (`~/.gitconfig`); projection resolves it on each machine.
 */
export type FolderResourceTarget = string | Readonly<Partial<Record<Platform, string>>>;

export type FolderResource<File = SkillFile> =
  | {
    readonly id: string;
    readonly kind: "file";
    readonly target: FolderResourceTarget;
    readonly policy: "replace" | "append-local";
    /** The authored file, relative to the folder (`files/gitconfig`). */
    readonly source: string;
    readonly file: File;
  }
  | {
    readonly id: string;
    readonly kind: "directory";
    readonly target: FolderResourceTarget;
    readonly policy: "replace" | "append-local";
    readonly source: string;
    /** Relative to `source`, forward slashes. */
    readonly files: ReadonlyArray<File>;
  }
  | {
    readonly id: string;
    readonly kind: "config";
    readonly target: FolderResourceTarget;
    readonly format: "json" | "toml" | "yaml";
    /** A value may hold `{ "fromSecret": name }`; projection resolves it on each machine. */
    readonly keys: ReadonlyArray<SettingsKey>;
  };

export interface CanonicalModel {
  /** Absolute path of the Canonical Folder. */
  readonly folder: string;
  /** Selected harnesses: listed in `canonfig.jsonc`, minus local exclusions. */
  readonly harnesses: ReadonlyArray<TargetId>;
  readonly instructions?: string | undefined;
  readonly rules: ReadonlyArray<RuleDocument>;
  readonly skills: ReadonlyArray<SkillTree>;
  readonly plugins: ReadonlyArray<NativePlugin>;
  readonly agents: ReadonlyArray<AgentDocument>;
  readonly commands: ReadonlyArray<CommandDocument>;
  /** Enabled hooks only. */
  readonly hooks: ReadonlyArray<Hook>;
  /** Enabled servers only, sorted by name. */
  readonly mcp: ReadonlyArray<readonly [string, McpServer]>;
  readonly settings: HarnessSettings;
  /** Per-harness category allowlists; a harness not named here gets every category. */
  readonly surfaces: Readonly<Partial<Record<TargetId, ReadonlyArray<SurfaceCategory>>>>;
  /**
   * Categories whose harness outputs Canonfig shares with the machine
   * (`local.appendLocal`): a marked Source section in instructions files,
   * only Canonfig's own entries in skills directories.
   */
  readonly appendLocal: ReadonlyArray<AppendLocalCategory>;
  /** Authored resources, minus the ones this machine excludes. Harness adapters never read them. */
  readonly resources: ReadonlyArray<FolderResource>;
}

/**
 * The model one harness projects: categories its `surfaces` entry leaves out
 * are emptied, so its adapter writes nothing for them and outputs it wrote
 * before retire through the normal removal path.
 */
export const modelFor = (model: CanonicalModel, harness: TargetId): CanonicalModel => {
  const selected = model.surfaces[harness];
  if (selected === undefined) return model;
  const has = (category: SurfaceCategory) => selected.includes(category);
  return {
    ...model,
    instructions: has("instructions") ? model.instructions : undefined,
    rules: has("rules") ? model.rules : [],
    skills: has("skills") ? model.skills : [],
    plugins: has("plugins") ? model.plugins : [],
    agents: has("agents") ? model.agents : [],
    commands: has("commands") ? model.commands : [],
    hooks: has("hooks") ? model.hooks : [],
    mcp: has("mcp") ? model.mcp : [],
    settings: has("settings") ? model.settings : {},
  };
};
