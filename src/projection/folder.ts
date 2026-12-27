import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, posix, relative, sep } from "node:path";

import { parse as parseJsonc, type ParseError, printParseErrorCode } from "jsonc-parser";
import { Array as EffectArray, Iterable, Predicate, Schema } from "effect";
import { BackupPolicies } from "../backup/backup.types.ts";

import { type ContentDigest, ProfileId } from "../domain/brand.ts";
import { configPathIssue, configPathsOverlap } from "../domain/config-path.ts";
import { AuthoredVerificationInputSchema } from "../domain/profile.ts";
import { AgentInstallBounds, ConfigValue, EnvironmentName, LoginRequirement, Platform, StoredSecretBinding, ToolEnvironment, ToolRecipeRef } from "../domain/resource.ts";
import { mergeChange, type LocalChange, type MergedChange } from "./local-changes.ts";
import { isRuntimeArtifact } from "../domain/runtime-artifacts.ts";
import { TaggedError } from "../domain/tagged-error.ts";
import { readWindowsMode } from "../machine/temporary-entries.ts";
import { canonicalJson, sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import { isConfigScalar } from "../synchronization/config-value.ts";
import { parseMarkdownDocument } from "./frontmatter.ts";
import { NativePluginManifest, nativePluginDigest, nativePluginIssue, type NativePlugin } from "./native-plugin.ts";
import { isMcpProxyUpstream, usesSharedSecret } from "./mcp-launcher.ts";
import type { McpDiagnosticInput } from "./mcp-diagnostics.ts";
import {
  APPEND_LOCAL_CATEGORIES,
  CAPABILITIES,
  HOOK_EVENTS,
  SURFACE_CATEGORIES,
  TARGET_IDS,
  preservedMcpHarnesses,
  type AgentDocument,
  type CanonicalModel,
  type CommandDocument,
  type FolderResource,
  type FolderResourceTarget,
  type HarnessSettings,
  type Hook,
  type McpServer,
  type RuleDocument,
  type SettingsKey,
  type SkillFile,
  type SkillTree,
  type TargetId,
} from "./model.ts";

/**
 * Loads the Canonical Folder (`~/.canonfig/`) into the Canonical Model.
 *
 * Only the authoring allowlist is read: `canonfig.jsonc`, `AGENTS.md`,
 * `rules/`, `skills/`, `plugins/`, `agents/`, `commands/`, `hooks/` and `files/`, plus `local/`.
 * Everything else in the folder (state, backups, logs) is machine-local and
 * never read here. Every file read must resolve inside the folder, and the
 * authored trees hold regular files and directories only.
 *
 * On a follower the authoring entries are a managed mirror: the run that
 * writes them also projects them, so it loads the mirror it is about to write
 * from memory and only `local/` from disk.
 */

/** The folder or one of its files is not valid authoring input. */
export class CanonicalFolderError extends TaggedError<CanonicalFolderError>()(
  "CanonicalFolderError",
  { path: Schema.String, message: Schema.String },
) {}



const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const identifier = Schema.String.check(
  Schema.isPattern(namePattern, { expected: "letters, digits, '-' or '_'" }),
);
const SecretValueInput = Schema.Union([
  Schema.String,
  Schema.Struct({ fromEnv: EnvironmentName, default: Schema.optional(Schema.String) }),
  StoredSecretBinding,
]);
const SecretMap = Schema.Record(Schema.String, SecretValueInput);
const ToolList = Schema.Array(Schema.NonEmptyString);
const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));

/** Categories whose items `groups` can name, as `<category>/<name>`, plus `instructions`. */
export const GROUPABLE_CATEGORIES = [
  "rules", "skills", "plugins", "agents", "commands", "hooks", "mcp", "settings", "tools", "credentials", "resources", "backupPolicies",
] as const;
const itemReference = Schema.String.check(Schema.isPattern(
  new RegExp(`^(?:instructions|(?:${GROUPABLE_CATEGORIES.join("|")})/[A-Za-z0-9][A-Za-z0-9_-]*)$`, "u"),
  { expected: "instructions or <category>/<name>, for example mcp/docs" },
));
const toolReference = Schema.String.check(
  Schema.isPattern(/^tools\/[A-Za-z0-9][A-Za-z0-9_-]*$/u, { expected: "tools/<id>" }),
);

const McpCommon = {
  enabled: Schema.optional(Schema.Boolean),
  harnesses: Schema.optional(Schema.NonEmptyArray(Schema.Literals(TARGET_IDS))),
  timeoutMs: Schema.optional(positiveInteger),
  enabledTools: Schema.optional(ToolList),
  disabledTools: Schema.optional(ToolList),
  /** Tools the server needs; each is installed before the server is projected. */
  requires: Schema.optional(Schema.Array(toolReference)),
};

const McpServerInput = Schema.Union([
  Schema.Struct({
    transport: Schema.Literal("stdio"),
    command: Schema.NonEmptyString,
    args: Schema.optional(Schema.Array(Schema.String)),
    env: Schema.optional(SecretMap),
    cwd: Schema.optional(Schema.NonEmptyString),
    ...McpCommon,
  }),
  Schema.Struct({
    transport: Schema.Literals(["streamable-http", "sse"]),
    url: Schema.NonEmptyString,
    headers: Schema.optional(SecretMap),
    proxy: Schema.optional(Schema.Literal(true)),
    ...McpCommon,
  }).check(Schema.makeFilter((server) => {
    if (!server.proxy) return undefined;
    if (server.transport !== "streamable-http" || !usesSharedSecret({ ...server, headers: server.headers ?? {} })) {
      return { path: ["proxy"], issue: "requires Streamable HTTP with a fromSecret header" };
    }
    return !isMcpProxyUpstream(server.url)
      ? { path: ["url"], issue: "the proxy requires an HTTPS URL or a loopback HTTP URL without userinfo or a fragment" }
      : undefined;
  })),
]);
const McpMap = Schema.Record(identifier, McpServerInput);

const HookInput = Schema.Struct({
  id: identifier,
  event: Schema.Literals(HOOK_EVENTS),
  enabled: Schema.optional(Schema.Boolean),
  matcher: Schema.optional(Schema.Struct({
    capabilities: Schema.optional(Schema.Array(Schema.Literals(CAPABILITIES))),
    tools: Schema.optional(Schema.Array(Schema.NonEmptyString)),
    inputRegex: Schema.optional(Schema.NonEmptyString),
  })),
  run: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  timeoutMs: Schema.optional(positiveInteger),
  onFailure: Schema.optional(Schema.Literals(["block", "warn", "ignore"])),
});

const SettingsMap = Schema.Record(Schema.String, Schema.Record(Schema.String, ConfigValue));

/**
 * A tool entry: the executable followers verify, platform recipes with exact
 * versions, and the optional login, bounded agent install and verification
 * of a `tool` Profile Resource.
 */
const ToolInput = Schema.Struct({
  executable: Schema.NonEmptyString,
  recipes: Schema.Array(ToolRecipeRef),
  env: Schema.optional(ToolEnvironment),
  login: Schema.optional(LoginRequirement),
  agentInstall: Schema.optional(AgentInstallBounds),
  verify: Schema.optional(AuthoredVerificationInputSchema),
});

/** `daily@HH:mm` or `weekly:Mon,Thu@HH:mm`, the calendars `canonfig schedule set` accepts. */
const ScheduleInput = Schema.String.check(Schema.isPattern(
  /^(?:daily|weekly:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:,(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun))*)@(?:[01]\d|2[0-3]):[0-5]\d$/u,
  { expected: "daily@HH:mm or weekly:Mon,Thu@HH:mm" },
));

/** Categories `local/` may hold; local items always apply and shadow published items of the same name. */
export const LOCAL_CATEGORIES = ["instructions", "rules", "skills", "plugins", "agents", "commands", "mcp", "settings"] as const;
type LocalCategory = (typeof LOCAL_CATEGORIES)[number];

const LocalConfig = Schema.Struct({
  /** Harness outputs whose machine-owned content survives every sync; see model `appendLocal`. */
  appendLocal: Schema.optional(Schema.Array(Schema.Literals(APPEND_LOCAL_CATEGORIES))),
});

/** A home-relative path segment list: no empty, `.` or `..` segment, no backslash or NUL. */
const relativeSegments = /^(?:[^/\\\0]+\/)*[^/\\\0]+$/u;
const ResourcePath = Schema.String.check(Schema.isPattern(
  new RegExp(`^~/${relativeSegments.source.slice(1)}`, "u"),
  { expected: "a path under the home directory, written ~/..." },
));
const ResourceTarget = Schema.Union([
  ResourcePath,
  Schema.Struct({ linux: Schema.optional(ResourcePath), macos: Schema.optional(ResourcePath), windows: Schema.optional(ResourcePath) })
    .check(Schema.makeFilter((targets) => Object.keys(targets).length > 0 || "Expected at least one platform target")),
]);
const ResourceSource = Schema.String.check(Schema.isPattern(
  new RegExp(`^files/${relativeSegments.source.slice(1)}`, "u"),
  { expected: "a path under files/, for example files/gitconfig" },
));
const ResourcePolicy = Schema.Literals(["replace", "append-local"]);

/** `resources.<id>`: a file, directory or config file outside every harness. */
const ResourceInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("file"), target: ResourceTarget, source: ResourceSource, policy: Schema.optional(ResourcePolicy) }),
  Schema.Struct({ kind: Schema.Literal("directory"), target: ResourceTarget, source: ResourceSource, policy: Schema.optional(ResourcePolicy) }),
  Schema.Struct({
    kind: Schema.Literal("config"),
    target: ResourceTarget,
    format: Schema.Literals(["json", "toml", "yaml"]),
    keys: Schema.Record(Schema.String, ConfigValue),
  }),
]);
export type FolderResourceInput = Schema.Schema.Type<typeof ResourceInput>;

const CanonfigJsonc = Schema.Struct({
  version: Schema.Literal(1),
  /** The Machine Profile this folder publishes; required to publish, unused by projection. */
  profile: Schema.optional(Schema.Struct({ id: ProfileId, name: Schema.NonEmptyString })),
  harnesses: Schema.Array(Schema.Literals(TARGET_IDS)),
  mcp: Schema.optional(McpMap),
  hooks: Schema.optional(Schema.Array(HookInput)),
  settings: Schema.optional(SettingsMap),
  /** Per-harness category allowlists; checked against `harnesses` when the model is built. */
  surfaces: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.Literals(SURFACE_CATEGORIES)))),
  tools: Schema.optional(Schema.Record(identifier, ToolInput)),
  credentials: Schema.optional(Schema.Record(identifier, Schema.Struct({ reference: Schema.NonEmptyString }))),
  groups: Schema.optional(Schema.Record(identifier, Schema.Array(itemReference))),
  scheduleDefault: Schema.optional(ScheduleInput),
  backupPolicies: Schema.optional(BackupPolicies),
  local: Schema.optional(LocalConfig),
  resources: Schema.optional(Schema.Record(identifier, ResourceInput)),
});

/** `canonfig.jsonc` as authored, after schema decoding. */
export type FolderConfig = typeof CanonfigJsonc.Type;
export type FolderMcpServer = Schema.Schema.Type<typeof McpServerInput>;
export type FolderHook = Schema.Schema.Type<typeof HookInput>;
export type FolderTool = Schema.Schema.Type<typeof ToolInput>;

export const keptLocalSkillName = /^[a-z0-9][a-z0-9-]*$/u;
const LocalExclusions = Schema.Struct({
  /** Harnesses this machine never projects, even when listed. */
  harnesses: Schema.optional(Schema.Array(Schema.Literals(TARGET_IDS))),
  /** Authored resources this machine never projects; `restore` adds the ones it gives back. */
  resources: Schema.optional(Schema.Array(identifier)),
  /** Native Plugins this machine declines, without editing the Source's mirror. */
  plugins: Schema.optional(Schema.Array(identifier)),
  /** Skill names this machine leaves local in every projected skill directory. */
  skills: Schema.optional(Schema.Array(Schema.String.check(Schema.isPattern(keptLocalSkillName)))),
  /** Leave selected harnesses' native MCP configuration outside projection. */
  mcp: Schema.optional(Schema.Union([Schema.Boolean, Schema.NonEmptyArray(Schema.Literals(TARGET_IDS))])),
});
const ShieldPolicy = Schema.Struct({ enabled: Schema.Boolean, hard: Schema.Boolean });
const LocalJsonc = Schema.Struct({
  mcp: Schema.optional(McpMap),
  settings: Schema.optional(SettingsMap),
  exclusions: Schema.optional(LocalExclusions),
  backups: Schema.optional(Schema.Boolean),
  shield: Schema.optional(ShieldPolicy),
});

const RuleFrontmatter = Schema.Struct({
  description: Schema.optional(Schema.NonEmptyString),
  paths: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  activation: Schema.optional(Schema.Literals(["always", "path", "manual", "model"])),
});
const AgentFrontmatter = Schema.Struct({
  description: Schema.NonEmptyString,
  model: Schema.optional(Schema.NonEmptyString),
  tools: Schema.optional(Schema.Array(Schema.Literals(CAPABILITIES))),
  writable: Schema.optional(Schema.Boolean),
});
const CommandFrontmatter = Schema.Struct({
  description: Schema.NonEmptyString,
  argumentHint: Schema.optional(Schema.NonEmptyString),
});
const SkillFrontmatter = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
});

/** One published item or setting shadowed by this machine's `local/` folder. */
export interface ShadowedLocalItem {
  readonly category: Exclude<LocalCategory, "instructions">;
  readonly item: string;
  readonly detail: string;
}

/** Machine-local policy from `local/local.jsonc`. */
export interface LocalPolicy {
  /** Harnesses this machine never projects, even when listed. */
  readonly excludeHarnesses: ReadonlyArray<TargetId>;
  /** Authored resources this machine never projects. */
  readonly excludeResources: ReadonlyArray<string>;
  /** Skill names this machine never projects, checks, or removes. */
  readonly excludeSkills: ReadonlyArray<string>;
  /** Plugin ids this machine never projects; Shield also leaves their native installs where they are. */
  readonly excludePlugins: ReadonlyArray<string>;
  /** Native MCP settings remain machine-owned, including unrepresentable options. */
  readonly preserveMcp: ReadonlySet<TargetId>;
  /** False turns takeover snapshots off on this machine. */
  readonly backups: boolean;
  readonly shield?: typeof ShieldPolicy.Type | undefined;
}

export interface LoadedFolder {
  readonly model: CanonicalModel;
  /** Full authored resources, before this machine's exclusions, for authoring validation. */
  readonly authoredResources: CanonicalModel["resources"];
  readonly local: LocalPolicy;
  /** Full local copies, separate from edits stored under local/changes/. */
  readonly localItems: ReadonlyArray<string>;
  /** Digest of the model, the identity a local run records as its origin. */
  readonly digest: ContentDigest;
  /** Published items or setting keys shadowed by this machine's `local/` items. */
  readonly shadowed: ReadonlyArray<ShadowedLocalItem>;
  /** This machine's edits to published items, as merged into `model`. */
  readonly changes: ReadonlyArray<AppliedLocalChange>;
  /** Raw published/local MCP and tool declarations for non-blocking MCP diagnostics. */
  readonly mcpDiagnostics: McpDiagnosticInput;
}

/** An authored file: its bytes and whether its owner may execute it. */
export interface FolderFile {
  readonly content: Uint8Array;
  readonly executable: boolean;
}

/** A file's place and mode, without its bytes: what publication compiles skill files from. */
export interface ListedFile {
  /** Relative to the listed directory, forward slashes. */
  readonly path: string;
  readonly executable: boolean;
}

/** Where the loader reads authored entries from. */
export interface FolderSource {
  readonly folder: string;
  /** Presence only: excluded local categories must not be decoded. */
  readonly holdsEntries: (path: string) => Promise<boolean>;
  /** A regular file, or undefined when absent. */
  readonly file: (path: string) => Promise<FolderFile | undefined>;
  /**
   * Whether a regular file is executable, or undefined when absent, with the
   * same checks as `file` but without reading it. Publication streams file
   * bytes itself, so listing a skill must not hold them in memory.
   */
  readonly executable: (path: string) => Promise<boolean | undefined>;
  /** A directory's entries sorted by name, or none when it is absent. */
  readonly entries: (directory: string) => Promise<ReadonlyArray<{
    readonly name: string;
    readonly kind: "directory" | "regular" | "special";
  }>>;
}

const failure = (path: string, message: string) => new CanonicalFolderError({ path, message });
const nonRegularFile = (path: string) => failure(path, "is not a regular file; links and special files are not authoring input");

/** Decode authored frontmatter; unknown fields are errors, so typos surface. */
const decodeFrontmatter = <S extends Schema.Decoder<unknown>>(
  schema: S,
  data: Readonly<Record<string, ConfigValue>>,
  path: string,
): S["Type"] => {
  try {
    return Schema.decodeUnknownSync(schema)(data, { onExcessProperty: "error" });
  } catch (error) {
    throw failure(path, error instanceof Error ? error.message : String(error));
  }
};

const isMissing = (error: Error): boolean =>
  "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

const byName = <Entry extends { readonly name: string }>(left: Entry, right: Entry) =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

/**
 * The folder on disk. Every path read must resolve inside it, and links are
 * refused, so neither `..` nor a symlink can make Canonfig read or publish
 * content from elsewhere. Containment compares real paths on both sides: the
 * folder's own path can pass through a link (macOS `/var` is `/private/var`,
 * or a home directory on another volume), and that must not reject every file.
 */
export const diskSource = (folder: string): FolderSource => {
  let realFolder: Promise<string> | undefined;
  const insideFolder = async (path: string): Promise<void> => {
    realFolder ??= realpath(folder);
    const fromRoot = relative(await realFolder, await realpath(path));
    if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw failure(path, "resolves outside the Canonical Folder");
    }
  };
  const status = async (path: string) => {
    try {
      return await lstat(path);
    } catch (error) {
      if (error instanceof Error && isMissing(error)) return undefined;
      throw error;
    }
  };
  const executable = async (path: string) => {
    const found = await status(path);
    if (found === undefined) return undefined;
    if (!found.isFile()) throw nonRegularFile(path);
    await insideFolder(path);
    const mode = process.platform === "win32" ? await readWindowsMode(path, 0o600) : found.mode;
    return (mode & 0o100) !== 0;
  };
  return {
    folder,
    holdsEntries,
    file: async (path) => {
      const intent = await executable(path);
      return intent === undefined ? undefined : { content: await readFile(path), executable: intent };
    },
    executable,
    entries: async (directory) => {
      const found = await status(directory);
      if (found === undefined) return [];
      if (!found.isDirectory()) throw failure(directory, "is not a directory");
      await insideFolder(directory);
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.map((entry) => {
        if (entry.isSymbolicLink()) throw failure(join(directory, entry.name), "is a link; links are not authoring input");
        const kind = entry.isDirectory() ? "directory" : entry.isFile() ? "regular" : "special";
        return { name: entry.name, kind } as const;
      })
        .sort(byName);
    },
  };
};

/**
 * A follower's mirror: authoring entries come from `files` (keyed by path
 * relative to the folder, `/`-separated), `local/` from disk.
 */
const mirrorSource = (folder: string, files: ReadonlyMap<string, FolderFile>, includeLocal = false,
  directories: ReadonlySet<string> = new Set()): FolderSource => {
  const disk = diskSource(folder);
  const key = (path: string) => relative(folder, path).split(sep).join("/");
  const local = (relativePath: string) => !includeLocal && (relativePath === "local" || relativePath.startsWith("local/"));
  // A mirror can omit parent paths, while snapshots also name empty directories.
  // Index both once instead of scanning the whole mirror for each listing.
  type Kind = "directory" | "regular";
  const children = new Map<string, Map<string, Kind>>();
  const index = (path: string, kind: Kind) => {
    let parent = posix.dirname(path);
    while (parent !== ".") {
      const name = posix.basename(path);
      const siblings = children.get(parent);
      if (siblings !== undefined) {
        if (siblings.get(name) !== "directory") siblings.set(name, kind);
        break;
      }
      children.set(parent, new Map([[name, kind]]));
      path = parent;
      kind = "directory";
      parent = posix.dirname(path);
    }
  };
  for (const path of files.keys()) index(path, "regular");
  for (const path of directories) index(path, "directory");
  return {
    folder,
    holdsEntries: (path) => {
      const relativePath = key(path);
      return local(relativePath) ? disk.holdsEntries(path)
        : Promise.resolve(files.has(relativePath) || children.has(relativePath));
    },
    file: (path) => {
      const relativePath = key(path);
      return local(relativePath) ? disk.file(path) : Promise.resolve(files.get(relativePath));
    },
    executable: (path) => {
      const relativePath = key(path);
      return local(relativePath) ? disk.executable(path) : Promise.resolve(files.get(relativePath)?.executable);
    },
    entries: (directory) => {
      const directoryKey = key(directory);
      if (local(directoryKey)) return disk.entries(directory);
      const listed = children.get(directoryKey);
      return Promise.resolve(listed === undefined ? [] : [...listed].map(([name, kind]) => ({ name, kind })).sort(byName));
    },
  };
};

const decodeText = (path: string, bytes: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw failure(path, "is not valid UTF-8");
  }
};

const readText = async (source: FolderSource, path: string): Promise<string | undefined> => {
  const file = await source.file(path);
  return file === undefined ? undefined : decodeText(path, file.content);
};

/** Parse and decode JSONC text. */
const decodeJsonc = <S extends Schema.Decoder<unknown>>(path: string, text: string, schema: S): S["Type"] => {
  const errors: Array<ParseError> = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  const first = errors[0];
  if (first !== undefined) {
    throw failure(path, `is not valid JSONC: ${printParseErrorCode(first.error)} at offset ${first.offset}`);
  }
  try {
    return Schema.decodeUnknownSync(schema)(value, { onExcessProperty: "error" });
  } catch (error) {
    throw failure(path, error instanceof Error ? error.message : String(error));
  }
};

/** Read and decode a JSONC file, or undefined when it does not exist. */
const readJsonc = async <S extends Schema.Decoder<unknown>>(
  source: FolderSource,
  path: string,
  schema: S,
): Promise<S["Type"] | undefined> => {
  const text = await readText(source, path);
  return text === undefined ? undefined : decodeJsonc(path, text, schema);
};

const documentId = (path: string, name: string): string => {
  const id = name.slice(0, -".md".length);
  if (!namePattern.test(id)) {
    throw failure(path, "file names must be letters, digits, '-' or '_' followed by .md");
  }
  return id;
};

// Bound open files and report the first error in folder order, even when a
// later read fails sooner.
const readInBatches = async <Entry, Value>(
  entries: ReadonlyArray<Entry>,
  read: (entry: Entry) => Promise<Value>,
): Promise<Array<Value>> => {
  const values: Array<Value> = [];
  for (const group of Iterable.chunksOf(entries, 8)) {
    const batch = await Promise.allSettled(EffectArray.map(group, read));
    for (const value of batch) {
      if (value.status === "rejected") throw value.reason;
      values.push(value.value);
    }
  }
  return values;
};

/** Every `<id>.md` in a document directory, as frontmatter plus body. */
const loadDocuments = async <S extends Schema.Decoder<unknown>, Document>(
  source: FolderSource,
  directory: string,
  schema: S,
  project: (document: { readonly id: string; readonly path: string; readonly data: S["Type"]; readonly content: string }) => Document,
  ignoreArtifacts = false,
) => {
  const entries = await source.entries(directory);
  const documents = ignoreArtifacts ? EffectArray.filter(entries, (entry) => !isRuntimeArtifact(entry.name, entry.kind)) : entries;
  return readInBatches(documents, async (entry) => {
    const path = join(directory, entry.name);
    if (entry.kind === "directory" || !entry.name.endsWith(".md")) throw failure(path, "only <id>.md documents belong here");
    const id = documentId(path, entry.name);
    const text = (await readText(source, path))!;
    let parsed;
    try {
      parsed = parseMarkdownDocument(text);
    } catch (error) {
      throw failure(path, `has invalid frontmatter: ${error instanceof Error ? error.message : String(error)}`);
    }
    return project({ id, path, data: decodeFrontmatter(schema, parsed.data, path), content: parsed.content });
  });
};

const loadRules = (source: FolderSource, directory: string): Promise<ReadonlyArray<RuleDocument>> =>
  loadDocuments(source, directory, RuleFrontmatter, (document) => ({
    id: document.id,
    description: document.data.description,
    paths: document.data.paths ?? [],
    activation: document.data.activation,
    content: document.content,
    source: document.path,
  }));

const loadAgents = (source: FolderSource, directory: string): Promise<ReadonlyArray<AgentDocument>> =>
  loadDocuments(source, directory, AgentFrontmatter, (document) => ({
    id: document.id,
    description: document.data.description,
    model: document.data.model ?? "inherit",
    tools: document.data.tools ?? ["read", "search"],
    writable: document.data.writable ?? false,
    content: document.content,
  }), true);

const loadCommands = (source: FolderSource, directory: string): Promise<ReadonlyArray<CommandDocument>> =>
  loadDocuments(source, directory, CommandFrontmatter, (document) => ({
    id: document.id,
    description: document.data.description,
    argumentHint: document.data.argumentHint,
    content: document.content,
  }));

/** Visit in name order. Each reader checks the file and its containment once. */
async function* filePaths(
  source: FolderSource,
  directory: string,
  ignoreArtifacts: boolean,
  prefix = "",
  directories?: Set<string>,
): AsyncGenerator<{ path: string; relativePath: string }> {
  for (const entry of await source.entries(directory)) {
    if (ignoreArtifacts && isRuntimeArtifact(entry.name, entry.kind)) continue;
    const path = join(directory, entry.name);
    if (entry.kind === "special") throw nonRegularFile(path);
    const relativePath = `${prefix}${entry.name}`;
    if (entry.kind === "directory") {
      directories?.add(relativePath);
      yield* filePaths(source, path, ignoreArtifacts, `${relativePath}/`, directories);
    } else {
      yield { path, relativePath };
    }
  }
}

/** Publication needs paths and modes. Projection also needs the file bytes. */
type FileReader<File> = (source: FolderSource, path: string, relativePath?: string) => Promise<File | undefined>;

const listFile: FileReader<ListedFile> = async (source, path, relativePath = basename(path)) => {
  const executable = await source.executable(path);
  return executable === undefined ? undefined : { path: relativePath, executable };
};

const loadFile: FileReader<SkillFile> = async (source, path, relativePath = basename(path)) => {
  const file = await source.file(path);
  return file === undefined ? undefined : { path: relativePath, content: file.content, executable: file.executable };
};

const readTree = async <File>(
  source: FolderSource,
  directory: string,
  read: FileReader<File>,
  ignoreArtifacts = true,
): Promise<Array<File>> => {
  const files: Array<File> = [];
  for await (const { path, relativePath } of filePaths(source, directory, ignoreArtifacts)) {
    const file = await read(source, path, relativePath);
    if (file !== undefined) files.push(file);
  }
  return files;
};

/** A skill directory checked against its SKILL.md. */
type LoadedSkill<File> = Omit<SkillTree, "files"> & { readonly files: ReadonlyArray<File> };

const loadSkills = async <File>(
  source: FolderSource,
  directory: string,
  read?: FileReader<File>,
): Promise<ReadonlyArray<LoadedSkill<File>>> => {
  const entries = EffectArray.filter(await source.entries(directory), (entry) => !isRuntimeArtifact(entry.name, entry.kind));
  return readInBatches(entries, async (entry) => {
    const path = join(directory, entry.name);
    if (entry.kind !== "directory") throw failure(path, "every entry of skills/ is a skill directory");
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(entry.name)) {
      throw failure(path, "skill directory names are lowercase letters, digits and '-'");
    }
    const manifest = await readText(source, join(path, "SKILL.md"));
    if (manifest === undefined) throw failure(path, "has no SKILL.md");
    let data;
    try {
      data = parseMarkdownDocument(manifest).data;
    } catch (error) {
      throw failure(join(path, "SKILL.md"), `has invalid frontmatter: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Agent Skills frontmatter carries more fields (license, metadata, ...);
    // only the two Canonfig reads are checked here.
    let frontmatter;
    try {
      frontmatter = Schema.decodeUnknownSync(SkillFrontmatter)(data);
    } catch (error) {
      throw failure(join(path, "SKILL.md"), `needs a name and a description: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (frontmatter.name !== entry.name) {
      throw failure(join(path, "SKILL.md"), `names the skill ${frontmatter.name}, but its directory is ${entry.name}`);
    }
    return {
      name: entry.name,
      description: frontmatter.description,
      files: read === undefined ? [] : await readTree(source, path, read),
    };
  });
};

const loadPlugins = async (source: FolderSource, directory: string): Promise<ReadonlyArray<NativePlugin>> => {
  const plugins: Array<NativePlugin> = [];
  for (const entry of await source.entries(directory)) {
    if (isRuntimeArtifact(entry.name, entry.kind)) continue;
    const path = join(directory, entry.name);
    if (entry.kind !== "directory" || !/^[a-z0-9][a-z0-9-]*$/u.test(entry.name)) {
      throw failure(path, "every plugin must be a directory named with lowercase letters, digits and '-'");
    }
    const manifestPath = join(path, "plugin.jsonc");
    const manifest = await readJsonc(source, manifestPath, NativePluginManifest);
    if (manifest === undefined) throw failure(path, "has no plugin.jsonc");
    // Review covers every packaged byte, including metadata ignored in skill trees.
    const files = await readTree(source, path, loadFile, false);
    try {
      const issue = nativePluginIssue(manifest, files);
      if (issue !== undefined) throw failure(manifestPath, issue);
    } catch (error) {
      if (error instanceof CanonicalFolderError) throw error;
      throw failure(manifestPath, String(error));
    }
    const digest = nativePluginDigest(manifest, files);
    plugins.push({ id: entry.name, manifest, files, digest, reviewed: manifest.review?.digest === digest });
  }
  return plugins;
};

const mcpServer = (input: FolderMcpServer): McpServer => {
  const common = {
    harnesses: input.harnesses && [...new Set(input.harnesses)].sort(),
    requires: input.requires,
    timeoutMs: input.timeoutMs,
    enabledTools: input.enabledTools,
    disabledTools: input.disabledTools,
  };
  return input.transport === "stdio"
    ? {
      ...common,
      transport: "stdio",
      command: input.command,
      args: input.args ?? [],
      cwd: input.cwd,
      env: input.env ?? {},
    }
    : {
      ...common,
      transport: input.transport,
      url: input.url,
      headers: input.headers ?? {},
      proxy: input.proxy,
    };
};

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC_PATH = /^\\\\[^\\/]+[\\/][^\\/]+/u;

/**
 * Whether `path` is an absolute POSIX path (`/a/b`) or Windows path
 * (`C:\a`, `C:/a`, `\\server\share...`). Drive-relative Windows paths
 * (`C:a`, `\a`) and incomplete UNC roots (`\\server`) return false.
 */
export const isCrossPlatformAbsolutePath = (path: string): boolean =>
  posix.isAbsolute(path) || WINDOWS_DRIVE_PATH.test(path) || WINDOWS_UNC_PATH.test(path);

/**
 * The script a hook runs from the folder's `hooks/` directory, relative to
 * the folder (`hooks/format.sh`), or undefined for a command name or an
 * absolute path. Anything else is refused.
 */
export const hookScript = (hook: FolderHook, path: string): string | undefined => {
  const command = hook.run[0]!;
  if (isCrossPlatformAbsolutePath(command)) return undefined;
  if (!/[\\/]/u.test(command) && !/^[A-Za-z]:/u.test(command)) return undefined;
  const normalized = command.replaceAll("\\", "/");
  if (!normalized.startsWith("hooks/") || normalized.split("/").some((segment) => segment === ".." || segment === "." || segment === "")) {
    throw failure(path, `hook command ${command} must be a command name, an absolute path, or a script under hooks/`);
  }
  return normalized;
};

/**
 * Whether a folder file should carry execute permission when it leaves this
 * machine. Windows cannot report POSIX execute bits, so an enabled hook that
 * names a script directly expresses the author's intent to run it, and that
 * intent is kept for Unix machines. A script only disabled hooks name keeps
 * its observed mode, as does every file on a Unix machine. Publication and
 * export both apply this, so a script leaves a Windows Source the same way
 * whichever path it takes.
 */
export const intendedExecutable = (
  script: string,
  observedExecutable: boolean,
  enabledScripts: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): boolean => observedExecutable || (platform === "win32" && enabledScripts.has(script));

/**
 * A relative `run[0]` names a script in the folder's `hooks/` directory and
 * becomes absolute, so harnesses can run it from any working directory. A bare
 * command name is looked up on PATH when the hook runs.
 */
const loadHooks = async (
  source: FolderSource,
  inputs: ReadonlyArray<FolderHook>,
  path: string,
): Promise<ReadonlyArray<Hook>> => {
  const seen = new Set<string>();
  const hooks: Array<Hook> = [];
  for (const input of inputs) {
    if (seen.has(input.id)) throw failure(path, `hook id ${input.id} is declared twice`);
    seen.add(input.id);
    if (input.enabled === false) continue;
    const [command, ...rest] = input.run;
    const script = hookScript(input, path);
    if (script !== undefined && await source.file(join(source.folder, ...script.split("/"))) === undefined) {
      throw failure(path, `hook script ${command} does not exist`);
    }
    hooks.push({
      id: input.id,
      event: input.event,
      matcher: {
        capabilities: input.matcher?.capabilities ?? [],
        tools: input.matcher?.tools ?? [],
        inputRegex: input.matcher?.inputRegex,
      },
      run: [script === undefined ? command! : join(source.folder, ...script.split("/")), ...rest],
      timeoutMs: input.timeoutMs ?? 30_000,
      onFailure: input.onFailure ?? "warn",
    });
  }
  return hooks;
};

/** Checked `<key path>: value` entries, sorted by path; `label` names their place in the file. */
const checkedKeys = (
  keys: Readonly<Record<string, ConfigValue>>,
  label: string,
  path: string,
): ReadonlyArray<SettingsKey> => {
  const entries = Object.entries(keys).map(([key, value]) => {
    const issue = configPathIssue(key);
    if (issue !== undefined) throw failure(path, `${label} key ${key}: ${issue}`);
    return { path: key, value };
  });
  for (const [index, entry] of entries.entries()) {
    const overlap = entries.slice(index + 1).find((other) => configPathsOverlap(entry.path, other.path));
    if (overlap !== undefined) {
      throw failure(path, `${label} keys ${entry.path} and ${overlap.path} overlap`);
    }
  }
  return entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
};

const isConfigArray = (value: ConfigValue): value is ReadonlyArray<ConfigValue> => Array.isArray(value);
const isStoredSecret = Schema.is(StoredSecretBinding);

/**
 * A config resource value may hold `{ "fromSecret": "<name>" }` anywhere a
 * string fits; projection replaces it with this machine's stored secret. An
 * object that names `fromSecret` beside other fields, or a name the secret
 * store cannot hold, would otherwise be written into the file as it is.
 */
const checkSecretReferences = (value: ConfigValue, label: string, path: string): void => {
  if (isConfigScalar(value)) return;
  if (!isConfigArray(value) && "fromSecret" in value) {
    if (Object.keys(value).length === 1 && isStoredSecret(value)) return;
    throw failure(path, `${label}: write a shared secret as { "fromSecret": "<name>" } with nothing beside it; a name starts with a letter or digit and holds letters, digits, '.', '_', ':' or '-'`);
  }
  for (const entry of isConfigArray(value) ? value : Object.values(value)) checkSecretReferences(entry, label, path);
};

/** The secret names a config resource value references, in document order. */
export const storedSecretNames = (value: ConfigValue): ReadonlyArray<string> =>
  isConfigScalar(value)
    ? []
    : isStoredSecret(value)
    ? [value.fromSecret]
    : (isConfigArray(value) ? value : Object.values(value)).flatMap(storedSecretNames);

/**
 * A config resource value with each `{ "fromSecret": name }` replaced by
 * `replace(name)`. The loader has refused every other object naming
 * `fromSecret`, so a match is always a whole reference.
 */
export const mapStoredSecrets = (value: ConfigValue, replace: (name: string) => ConfigValue): ConfigValue =>
  isConfigScalar(value)
    ? value
    : isStoredSecret(value)
    ? replace(value.fromSecret)
    : isConfigArray(value)
    ? value.map((entry) => mapStoredSecrets(entry, replace))
    : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mapStoredSecrets(entry, replace)]));

const settingsFor = (
  input: Readonly<Record<string, Readonly<Record<string, ConfigValue>>>> | undefined,
  path: string,
): HarnessSettings => {
  const settings: Partial<Record<TargetId, ReadonlyArray<SettingsKey>>> = {};
  for (const [harness, keys] of Object.entries(input ?? {})) {
    const target = TARGET_IDS.find((candidate) => candidate === harness);
    if (target === undefined) throw failure(path, `settings names unknown harness ${harness}`);
    settings[target] = checkedKeys(keys, `settings.${harness}`, path);
  }
  return settings;
};

type ShadowCategory = Exclude<LocalCategory, "instructions">;

/**
 * Adds local items by name. When a local item shares a published item's name,
 * the local item automatically wins on this machine and records a shadowing
 * notice so plans make the override visible.
 */
const addLocal = <Item>(
  published: ReadonlyArray<Item>,
  local: ReadonlyArray<Item>,
  name: (item: Item) => string,
  category: ShadowCategory,
  label: string,
  shadowed: Array<ShadowedLocalItem>,
): ReadonlyArray<Item> => {
  const localNames = new Set(local.map(name));
  const replaced = new Set<string>();
  for (const item of published) {
    const itemName = name(item);
    if (!localNames.has(itemName)) continue;
    replaced.add(itemName);
    shadowed.push({
      category,
      item: `${category}/${itemName}`,
      detail: `local ${label} ${itemName} overrides published ${label} ${itemName} on this machine`,
    });
  }
  return [...published.filter((item) => !replaced.has(name(item))), ...local];
};

/**
 * Adds local settings keys. Any local key overlapping a published key replaces
 * the overlapped published key(s) on this machine and records a shadowing
 * notice, leaving unrelated published keys intact.
 */
const mergeLocalSettings = (
  published: HarnessSettings,
  local: HarnessSettings,
  shadowed: Array<ShadowedLocalItem>,
): HarnessSettings =>
  Object.fromEntries(TARGET_IDS.flatMap((harness) => {
    const localKeys = local[harness] ?? [];
    const kept = (published[harness] ?? []).filter((entry) => {
      const collision = localKeys.find((other) => configPathsOverlap(entry.path, other.path));
      if (collision === undefined) return true;
      shadowed.push({
        category: "settings",
        item: `settings/${harness}`,
        detail: `local setting ${harness} ${collision.path} overrides published setting ${entry.path} on this machine`,
      });
      return false;
    });
    const entries = [...kept, ...localKeys]
      .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    return entries.length === 0 ? [] : [[harness, entries] as const];
  }));

/** A file's place, mode and content digest: what the model digest records instead of bytes. */
const fileIdentity = (file: SkillFile) => ({ path: file.path, executable: file.executable, digest: sha256BytesHex(file.content) });

/** A stable digest of everything the model holds, file content included by digest. */
const modelDigest = (model: CanonicalModel, local: LocalPolicy): ContentDigest => {
  const skills = model.skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    files: skill.files.map(fileIdentity),
  }));
  const plugins = model.plugins.map((plugin) => ({ ...plugin, files: plugin.files.map(fileIdentity) }));
  const resources = model.resources.map((resource) =>
    resource.kind === "file"
      ? { ...resource, file: fileIdentity(resource.file) }
      : resource.kind === "directory"
      ? { ...resource, files: resource.files.map(fileIdentity) }
      : resource
  );
  const value = JSON.parse(JSON.stringify({ ...model, skills, plugins, resources, local: { ...local, preserveMcp: [...local.preserveMcp] } }));
  return sha256Hex(canonicalJson(value));
};

/** The harness list in `canonfig.jsonc` and this machine's exclusions in `local/local.jsonc`. */
export interface HarnessSelection {
  /** Undefined when `canonfig.jsonc` does not exist yet. */
  readonly listed: ReadonlyArray<TargetId> | undefined;
  readonly excluded: ReadonlyArray<TargetId>;
}

/**
 * Read only the harness selection, for `canonfig harnesses`, doctor and setup.
 * Both files are decoded against their full schemas, so an invalid file is
 * reported here too, but no authored document, skill or hook is loaded.
 */
export const readHarnessSelection = async (folder: string): Promise<HarnessSelection> => {
  const source = diskSource(folder);
  const config = await readJsonc(source, join(folder, "canonfig.jsonc"), CanonfigJsonc);
  const local = await readJsonc(source, join(folder, "local", "local.jsonc"), LocalJsonc);
  return {
    listed: config === undefined ? undefined : [...new Set(config.harnesses)],
    excluded: local?.exclusions?.harnesses ?? [],
  };
};

/**
 * Read only `canonfig.jsonc` and `local/local.jsonc` for MCP diagnostics
 * (`canonfig doctor`), without loading rules, skills, agents, commands,
 * hooks, or files. Returns undefined when neither file exists yet.
 */
export const readMcpDiagnosticInput = async (folder: string): Promise<McpDiagnosticInput | undefined> => {
  const source = diskSource(folder);
  const config = await readJsonc(source, join(folder, "canonfig.jsonc"), CanonfigJsonc);
  const local = await readJsonc(source, join(folder, "local", "local.jsonc"), LocalJsonc);
  if (config === undefined && local === undefined) return undefined;

  const publishedMcp = config?.mcp ?? {};
  const localMcp = local?.mcp ?? {};

  const merged = new Map<string, FolderMcpServer>(Object.entries(publishedMcp));
  for (const [name, server] of Object.entries(localMcp)) merged.set(name, server);
  const effectiveMcp = [...merged.entries()]
    .filter(([, server]) => server.enabled !== false)
    .map(([name, server]) => [name, mcpServer(server)] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);

  const excluded = new Set(local?.exclusions?.harnesses ?? []);
  const harnesses = [...new Set(config?.harnesses ?? [])].filter((harness) => !excluded.has(harness));
  return {
    harnesses,
    preserveMcp: preservedMcpHarnesses(local?.exclusions?.mcp),
    publishedMcp,
    localMcp,
    effectiveMcp,
    tools: config?.tools ?? {},
  };
};

/** `canonfig.jsonc` as authored, or undefined when it does not exist. */
export const readFolderConfig = (folder: string): Promise<FolderConfig | undefined> =>
  readJsonc(diskSource(folder), join(folder, "canonfig.jsonc"), CanonfigJsonc);

/** Decode `canonfig.jsonc` text, for a caller that edits the file and checks the result. */
export const decodeFolderConfig = (path: string, text: string): FolderConfig => decodeJsonc(path, text, CanonfigJsonc);

/** Decode `local/local.jsonc` text, for a caller that read the bytes itself. */
export const decodeLocalConfig = (path: string, text: string): typeof LocalJsonc.Type => decodeJsonc(path, text, LocalJsonc);

/** Every regular file under one of the folder's directories, relative to it, `/`-separated, unread. */
export const listFolderFiles = (folder: string, directory: string, files?: ReadonlyMap<string, FolderFile>, ignoreArtifacts = false): Promise<ReadonlyArray<ListedFile>> =>
  readTree(files === undefined ? diskSource(folder) : mirrorSource(folder, files, true), join(folder, directory), listFile, ignoreArtifacts);

/** The authoring allowlist: the only top-level entries of `~/.canonfig/` that are published or mirrored. */
export const AUTHORING_ENTRIES = ["canonfig.jsonc", "AGENTS.md", "rules", "skills", "plugins", "agents", "commands", "hooks", "files"] as const;

/**
 * One read of every authored file, so a standalone apply projects and records
 * the same bytes. It keeps OS artifacts and empty directories because the
 * loader judges them exactly as it does on disk.
 */
export const readSelectedAuthoredFiles = async (folder: string) => {
  const source = diskSource(folder);
  const files = new Map<string, FolderFile>();
  const directories = new Set<string>();
  for (const entry of AUTHORING_ENTRIES) {
    const location = join(folder, entry);
    if (entry === "canonfig.jsonc" || entry === "AGENTS.md") {
      const file = await source.file(location);
      if (file !== undefined) files.set(entry, file);
      continue;
    }
    const paths = [];
    for await (const file of filePaths(source, location, false, `${entry}/`, directories)) paths.push(file);
    const contents = await readInBatches(paths, async ({ path, relativePath }) => {
      const file = await source.file(path);
      if (file === undefined) throw failure(relativePath, "disappeared while reading the Canonical Folder");
      return [relativePath, file] as const;
    });
    for (const [path, file] of contents) files.set(path, file);
  }
  return { files, directories };
};

/**
 * Whether a path holds something: any file, and any directory with something
 * in it. Nothing beneath it is read or checked.
 */
export const holdsEntries = async (path: string): Promise<boolean> => {
  try {
    const stat = await lstat(path);
    return !stat.isDirectory() || (await readdir(path)).length > 0;
  } catch (error) {
    if (error instanceof Error && isMissing(error)) return false;
    throw error;
  }
};

/**
 * The authoring entries a folder holds, in allowlist order. An empty
 * directory holds no item, so the mirror can fill it. `follower enroll`
 * refuses a folder with entries, because on a follower those places hold the
 * Source's mirror.
 */
export const authoredEntries = async (folder: string): Promise<ReadonlyArray<string>> => {
  const present: Array<string> = [];
  for (const name of AUTHORING_ENTRIES) {
    if (await holdsEntries(join(folder, name))) present.push(name);
  }
  return present;
};

/** The resource id of a folder item reference: `mcp/docs` is `mcp:docs`. */
export const itemResourceId = (reference: string): string => reference.replace("/", ":");

/**
 * The authored items of a folder, without `local/`. Projection loads skill
 * and resource files with their bytes; publication lists them and streams
 * the bytes itself.
 */
export interface AuthoredFolder<File = SkillFile> {
  readonly configFile: FolderFile;
  readonly config: FolderConfig;
  readonly instructions?: string | undefined;
  readonly rules: ReadonlyArray<RuleDocument>;
  readonly skills: ReadonlyArray<LoadedSkill<File>>;
  readonly plugins: ReadonlyArray<NativePlugin>;
  readonly agents: ReadonlyArray<AgentDocument>;
  readonly commands: ReadonlyArray<CommandDocument>;
  /** Enabled hooks only, scripts resolved to absolute paths. */
  readonly hooks: ReadonlyArray<Hook>;
  /** Declared `settings.<harness>` keys, checked. */
  readonly settings: HarnessSettings;
  /** `resources.<id>`, sorted by id, with their files from `files/`. */
  readonly resources: ReadonlyArray<FolderResource<File>>;
}

const dotSegment = (segment: string) => segment === "." || segment === "..";

/**
 * `~/a/b` and `~/a` overlap; `~/a` and `~/ab` do not. Case is ignored: a
 * folder is published to every follower, and macOS and Windows file systems
 * treat `~/.Notes` and `~/.notes` as one path.
 */
const targetsOverlap = (left: string, right: string) => {
  const [a, b] = [left.toLowerCase(), right.toLowerCase()];
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};

export const resourceTargetFor = (target: FolderResourceTarget, platform: Platform): string | undefined =>
  Predicate.isString(target) ? target : target[platform];

const validateResourceTargets = (
  id: string, authoredTarget: FolderResourceTarget, resources: ReadonlyArray<Pick<FolderResource, "id" | "target">>, path: string,
): void => {
  for (const platform of Platform.literals) {
    const target = resourceTargetFor(authoredTarget, platform);
    if (target === undefined) continue;
    if (target.slice(2).split("/").some(dotSegment)) throw failure(path, `resources.${id}.target ${target} has a . or .. segment`);
    for (const other of resources) {
      const existing = resourceTargetFor(other.target, platform);
      if (existing !== undefined && targetsOverlap(existing, target)) {
        throw failure(path, `resources.${id}.target ${target} overlaps resources.${other.id}.target ${existing} on ${platform}`);
      }
    }
  }
};

/**
 * `resources.<id>`: each target is a home-relative path with no `.` or `..`
 * segment, no two targets overlap, and every file source exists under
 * `files/`. An append-local file is never executable.
 */
const loadResources = async <File extends { readonly executable: boolean }>(
  source: FolderSource,
  inputs: Readonly<Record<string, FolderResourceInput>> | undefined,
  path: string,
  reader: FileReader<File>,
): Promise<ReadonlyArray<FolderResource<File>>> => {
  const resources: Array<FolderResource<File>> = [];
  for (const [id, input] of Object.entries(inputs ?? {}).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    const label = `resources.${id}`;
    validateResourceTargets(id, input.target, resources, path);
    if (input.kind === "config") {
      const keys = checkedKeys(input.keys, label, path);
      for (const key of keys) checkSecretReferences(key.value, `${label} key ${key.path}`, path);
      resources.push({ id, kind: "config", target: input.target, format: input.format, keys });
      continue;
    }
    if (input.source.split("/").some(dotSegment)) throw failure(path, `${label}.source ${input.source} has a . or .. segment`);
    const location = join(source.folder, ...input.source.split("/"));
    const policy = input.policy ?? "replace";
    if (input.kind === "file") {
      const file = await reader(source, location);
      if (file === undefined) throw failure(path, `${label}.source ${input.source} does not exist`);
      if (policy === "append-local" && file.executable) {
        throw failure(path, `${label} uses append-local, which needs a text file that is not executable`);
      }
      resources.push({ id, kind: "file", target: input.target, policy, source: input.source, file });
      continue;
    }
    const files = await readTree(source, location, reader);
    if (files.length === 0) throw failure(path, `${label}.source ${input.source} is not a directory holding files`);
    resources.push({ id, kind: "directory", target: input.target, policy, source: input.source, files });
  }
  return resources;
};

const requireFolderConfig = async (source: FolderSource) => {
  const configPath = join(source.folder, "canonfig.jsonc");
  const configFile = await source.file(configPath);
  if (configFile === undefined) {
    throw failure(configPath, "does not exist; scaffold the folder with 'canonfig setup plan --role source', or enroll this machine as a follower");
  }
  return { config: decodeFolderConfig(configPath, decodeText(configPath, configFile.content)), configFile };
};

const loadAuthored = async <File extends { readonly executable: boolean }>(
  source: FolderSource,
  reader: FileReader<File>,
): Promise<AuthoredFolder<File>> => {
  const folder = source.folder;
  const configPath = join(folder, "canonfig.jsonc");
  const { config, configFile } = await requireFolderConfig(source);
  return {
    config,
    configFile,
    instructions: await readText(source, join(folder, "AGENTS.md")),
    rules: await loadRules(source, join(folder, "rules")),
    skills: await loadSkills(source, join(folder, "skills"), reader),
    plugins: await loadPlugins(source, join(folder, "plugins")),
    agents: await loadAgents(source, join(folder, "agents")),
    commands: await loadCommands(source, join(folder, "commands")),
    hooks: await loadHooks(source, config.hooks ?? [], configPath),
    settings: settingsFor(config.settings, configPath),
    resources: await loadResources(source, config.resources, configPath, reader),
  };
};

/** Load and check the folder's authored items, ignoring `local/`, with skill and resource files listed but unread. */
export const loadAuthoredFolder = (folder: string, files?: ReadonlyMap<string, FolderFile>): Promise<AuthoredFolder<ListedFile>> =>
  loadAuthored(files === undefined ? diskSource(folder) : mirrorSource(folder, files, true), listFile);

/** One edit this machine keeps on top of a published item. See local-changes.ts. */
export interface AppliedLocalChange {
  /** `skills/<name>` or `instructions`. */
  readonly item: string;
  /** `shadowed`: a full local copy of the same skill wins, so the change does nothing. */
  readonly state: MergedChange["state"] | "shadowed";
  /** Item-relative files a person has to settle, for a conflict. */
  readonly conflicts: ReadonlyArray<string>;
}

/** Every file below a directory, keyed by its path relative to it. */
export const readItemFiles = async (source: FolderSource, directory: string): Promise<ReadonlyMap<string, FolderFile>> => {
  const files = new Map<string, FolderFile>();
  for await (const { path, relativePath } of filePaths(source, directory, true)) {
    const file = await source.file(path);
    if (file !== undefined) files.set(relativePath, file);
  }
  return files;
};

/** Whether a skill's files still make a skill Canonfig can load under this name. */
const loadsAsSkill = (name: string) => (files: ReadonlyMap<string, FolderFile>): boolean => {
  const manifest = files.get("SKILL.md");
  if (manifest === undefined) return false;
  try {
    const { data } = parseMarkdownDocument(new TextDecoder("utf-8", { fatal: true }).decode(manifest.content));
    return Schema.decodeUnknownSync(SkillFrontmatter)(data).name === name;
  } catch {
    return false;
  }
};

/** Whether a changed item is still usable: instructions always are. */
export const loadsFor = (item: string) => item === "instructions" ? () => true : loadsAsSkill(item.slice("skills/".length));

/** Where `local/changes/` keeps an item, and the published files it changes. */
const changeStore = (folder: string, item: string) => join(folder, "local", "changes", ...item.split("/"));

/** The change stored for one item, or undefined. */
export const readLocalChange = async (source: FolderSource, item: string): Promise<LocalChange | undefined> => {
  const store = changeStore(source.folder, item);
  const [base, edited] = await Promise.all([readItemFiles(source, join(store, "base")), readItemFiles(source, join(store, "edited"))]);
  return base.size === 0 && edited.size === 0 ? undefined : { base, edited };
};

/**
 * The published entries with this machine's changes merged in. The loader reads through it, so merged content passes
 * the same checks as published content and no caller sees the difference.
 */
const withLocalChanges = async (source: FolderSource): Promise<{ readonly source: FolderSource; readonly changes: ReadonlyArray<AppliedLocalChange> }> => {
  const root = changeStore(source.folder, "");
  const items: Array<string> = [];
  for (const entry of await source.entries(root)) {
    if (isRuntimeArtifact(entry.name, entry.kind)) continue;
    if (entry.name === "instructions") items.push("instructions");
    else if (entry.name === "skills") {
      for (const skill of await source.entries(join(root, "skills"))) {
        if (!isRuntimeArtifact(skill.name, skill.kind)) items.push(`skills/${skill.name}`);
      }
    } else throw failure(join(root, entry.name), "local/changes holds only skills/ and instructions/");
  }
  if (items.length === 0) return { source, changes: [] };
  const changes: Array<AppliedLocalChange> = [];
  // Merged files by absolute directory: a skill's own directory, or the folder itself for AGENTS.md.
  const skills = new Map<string, ReadonlyMap<string, FolderFile>>();
  let instructions: ReadonlyMap<string, FolderFile> | undefined;
  for (const item of items) {
    const change = await readLocalChange(source, item);
    if (change === undefined) continue;
    if (item === "instructions") {
      const published = await source.file(join(source.folder, "AGENTS.md"));
      const merged = mergeChange(change, new Map(published === undefined ? [] : [["AGENTS.md", published]]), () => true);
      instructions = merged.files;
      changes.push({ item, state: merged.state, conflicts: merged.state === "conflict" ? merged.paths : [] });
      continue;
    }
    const name = item.slice("skills/".length);
    if (await source.holdsEntries(join(source.folder, "local", "skills", name))) {
      changes.push({ item, state: "shadowed", conflicts: [] });
      continue;
    }
    const directory = join(source.folder, "skills", name);
    const merged = mergeChange(change, await readItemFiles(source, directory), loadsAsSkill(name));
    skills.set(directory, merged.files);
    changes.push({ item, state: merged.state, conflicts: merged.state === "conflict" ? merged.paths : [] });
  }
  const merged = (path: string): { readonly files: ReadonlyMap<string, FolderFile>; readonly key: string } | undefined => {
    if (instructions !== undefined && path === join(source.folder, "AGENTS.md")) return { files: instructions, key: "AGENTS.md" };
    for (const [directory, files] of skills) {
      if (path === directory || path.startsWith(directory + sep)) return { files, key: relative(directory, path).split(sep).join("/") };
    }
    return undefined;
  };
  const skillsDirectory = join(source.folder, "skills");
  return {
    changes,
    source: {
      ...source,
      file: (path) => {
        const found = merged(path);
        return found === undefined ? source.file(path) : Promise.resolve(found.files.get(found.key));
      },
      executable: (path) => {
        const found = merged(path);
        return found === undefined ? source.executable(path) : Promise.resolve(found.files.get(found.key)?.executable);
      },
      entries: async (directory) => {
        const found = merged(directory);
        if (found !== undefined) {
          const prefix = found.key === "" ? "" : `${found.key}/`;
          const children = new Map<string, "directory" | "regular">();
          for (const path of found.files.keys()) {
            if (!path.startsWith(prefix)) continue;
            const [name, ...rest] = path.slice(prefix.length).split("/");
            children.set(name!, rest.length > 0 ? "directory" : "regular");
          }
          return [...children].map(([name, kind]) => ({ name, kind })).sort(byName);
        }
        const listed = await source.entries(directory);
        if (directory !== skillsDirectory) return listed;
        // A conflict keeps a skill the Source has removed, so its directory may not be listed.
        const names = new Set(listed.map((entry) => entry.name));
        const kept = [...skills.keys()].map((path) => relative(skillsDirectory, path)).filter((name) => !names.has(name));
        return [...listed, ...kept.map((name) => ({ name, kind: "directory" as const }))].sort(byName);
      },
    },
  };
};

/** Instructions followed by this machine's own: `local/AGENTS.md` after the published text. */
const withLocalInstructions = (published: string | undefined, local: string | undefined): string | undefined => {
  if (local === undefined) return published;
  if (published === undefined) return local;
  return `${published}${published.endsWith("\n") ? "\n" : "\n\n"}${local}`;
};

/**
 * Load `~/.canonfig/` and its `local/` items into the Canonical Model. With
 * `mirror`, the authored entries are those files instead of the disk's.
 */
export const loadCanonicalFolder = async (
  folder: string,
  mirror?: ReadonlyMap<string, FolderFile>,
  directories?: ReadonlySet<string>,
): Promise<LoadedFolder> => loadFolderSource(mirror === undefined ? diskSource(folder) : mirrorSource(folder, mirror, false, directories));

/** Validate a complete candidate in memory, including local edits, before publishing any file. */
export const loadCanonicalFiles = (folder: string, files: ReadonlyMap<string, FolderFile>): Promise<LoadedFolder> =>
  loadFolderSource(mirrorSource(folder, files, true));

const loadLocalFolder = async (source: FolderSource) => {
  const folder = source.folder;
  const localPath = join(folder, "local", "local.jsonc");
  const localConfig = (await readJsonc(source, localPath, LocalJsonc)) ?? {};
  const localDirectory = join(folder, "local");
  const shadowed: Array<ShadowedLocalItem> = [];

  const mergeItems = async <Item>(
    category: ShadowCategory,
    label: string,
    published: ReadonlyArray<Item>,
    name: (item: Item) => string,
    load: (directory: string) => Promise<ReadonlyArray<Item>>,
  ) => {
    const local = await load(join(localDirectory, category));
    return { local, effective: addLocal(published, local, name, category, label, shadowed) };
  };
  return { localPath, localDirectory, localConfig, shadowed, mergeItems };
};

const effectiveMcp = (
  config: FolderConfig,
  { localConfig, shadowed }: Awaited<ReturnType<typeof loadLocalFolder>>,
) => {
  const published = Object.entries(config.mcp ?? {});
  const local = Object.entries(localConfig.mcp ?? {});
  const servers = addLocal(published, local, ([name]) => name, "mcp", "MCP server", shadowed);
  return { published, local, servers };
};

/** A proxy request uses the same local override rules as projection, without loading unrelated files. */
export const loadMcpServer = async (folder: string, name: string): Promise<McpServer | undefined> => {
  const source = diskSource(folder);
  const configPath = join(folder, "canonfig.jsonc");
  const localPath = join(folder, "local", "local.jsonc");
  const stamp = async (path: string) => {
    try {
      const file = await lstat(path, { bigint: true });
      return `${file.dev}:${file.ino}:${file.ctimeNs}:${file.mtimeNs}:${file.size}`;
    } catch (error) {
      if (error instanceof Error && isMissing(error)) return "";
      throw error;
    }
  };
  const stamps = () => Promise.all([stamp(configPath), stamp(localPath)]).then((files) => files.join("|"));
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await stamps();
    try {
      const { config } = await requireFolderConfig(source);
      const localFolder = await loadLocalFolder(source);
      const { servers } = effectiveMcp(config, localFolder);
      const server = servers.find(([candidate]) => candidate === name)?.[1];
      if (before === await stamps()) return server === undefined || server.enabled === false ? undefined : mcpServer(server);
    } catch (error) {
      if (before === await stamps()) throw error;
    }
  }
  throw failure(configPath, "MCP configuration changed while it was read. Retry the request.");
};

export interface FolderSkillNames {
  readonly items: ReadonlyArray<{
    readonly category: "skills" | "commands";
    readonly name: string;
    readonly path: string;
  }>;
  readonly excluded: ReadonlySet<string>;
}

/** Read the effective skill namespace for import, including before a folder is scaffolded. */
export const readFolderSkillNames = async (folder: string): Promise<FolderSkillNames> => {
  const source = diskSource(folder);
  const { mergeItems, localConfig } = await loadLocalFolder(source);
  const skills = (directory: string) => loadSkills(source, directory);
  const commands = (directory: string) => loadCommands(source, directory);
  const { effective: effectiveSkills, local: localSkills } =
    await mergeItems("skills", "skill", await skills(join(folder, "skills")), (skill) => skill.name, skills);
  const { effective: effectiveCommands, local: localCommands } =
    await mergeItems("commands", "command", await commands(join(folder, "commands")), (command) => command.id, commands);
  const localSkillItems = new Set(localSkills);
  const localCommandItems = new Set(localCommands);
  return {
    items: [
      ...effectiveSkills.map((skill) => ({
        category: "skills" as const, name: skill.name,
        path: `${localSkillItems.has(skill) ? "local/" : ""}skills/${skill.name}`,
      })),
      ...effectiveCommands.map((command) => ({
        category: "commands" as const, name: command.id,
        path: `${localCommandItems.has(command) ? "local/" : ""}commands/${command.id}.md`,
      })),
    ],
    excluded: new Set(localConfig.exclusions?.skills),
  };
};

const loadFolderSource = async (published: FolderSource): Promise<LoadedFolder> => {
  const { source, changes } = await withLocalChanges(published);
  const folder = source.folder;
  const authored = await loadAuthored(source, loadFile);
  const config = authored.config;
  const localFolder = await loadLocalFolder(source);
  const { localPath, localDirectory, localConfig, shadowed, mergeItems } = localFolder;

  const { effective: rules } =
    await mergeItems("rules", "rule", authored.rules, (rule) => rule.id, (directory) => loadRules(source, directory));
  const { effective: skills, local: localSkills } =
    await mergeItems("skills", "skill", authored.skills, (skill) => skill.name, (directory) => loadSkills(source, directory, loadFile));
  const { effective: agents } =
    await mergeItems("agents", "agent", authored.agents, (agent) => agent.id, (directory) => loadAgents(source, directory));
  const { effective: commands } =
    await mergeItems("commands", "command", authored.commands, (command) => command.id, (directory) => loadCommands(source, directory));

  const localInstructions = await readText(source, join(localDirectory, "AGENTS.md"));

  const { local: localMcp, servers } = effectiveMcp(config, localFolder);
  const { effective: mergedPlugins } = await mergeItems("plugins", "plugin", authored.plugins, (plugin) => plugin.id, (directory) => loadPlugins(source, directory));
  const plugins = mergedPlugins.filter((plugin) => !localConfig.exclusions?.plugins?.includes(plugin.id));
  const mcp = servers
    .filter(([, server]) => server.enabled !== false)
    .map(([name, server]) => [name, mcpServer(server)] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);

  const localSettings = settingsFor(localConfig.settings, localPath);
  const settings = mergeLocalSettings(authored.settings, localSettings, shadowed);

  const exclusions = localConfig.exclusions;
  const excluded = new Set(exclusions?.harnesses ?? []);
  const excludedResources = new Set(exclusions?.resources ?? []);
  const listed = [...new Set(config.harnesses)];
  for (const harness of Object.keys(config.surfaces ?? {})) {
    if (!listed.some((candidate) => candidate === harness)) {
      throw failure(join(folder, "canonfig.jsonc"), `surfaces names ${harness}, which harnesses does not list`);
    }
  }
  const model: CanonicalModel = {
    folder,
    harnesses: listed.filter((harness) => !excluded.has(harness)),
    instructions: withLocalInstructions(authored.instructions, localInstructions),
    rules,
    skills,
    plugins,
    agents,
    commands,
    hooks: authored.hooks,
    mcp,
    settings,
    surfaces: Object.fromEntries(
      Object.entries(config.surfaces ?? {}).map(([harness, categories]) => [harness, [...new Set(categories)].sort()]),
    ),
    appendLocal: [...new Set(config.local?.appendLocal ?? [])].sort(),
    resources: authored.resources.filter((resource) => !excludedResources.has(resource.id)),
  };
  const local: LocalPolicy = {
    shield: localConfig.shield,
    excludeHarnesses: exclusions?.harnesses ?? [],
    excludeResources: [...excludedResources].sort(),
    excludeSkills: [...new Set(exclusions?.skills ?? [])].sort(),
    excludePlugins: [...new Set(exclusions?.plugins ?? [])].sort(),
    preserveMcp: preservedMcpHarnesses(exclusions?.mcp),
    backups: localConfig.backups ?? true,
  };
  const mcpDiagnostics: McpDiagnosticInput = {
    harnesses: model.harnesses,
    preserveMcp: local.preserveMcp,
    publishedMcp: config.mcp ?? {},
    localMcp: Object.fromEntries(localMcp),
    effectiveMcp: model.mcp,
    tools: config.tools ?? {},
  };
  const localItems = [
    ...(localInstructions === undefined ? [] : ["AGENTS.md"]),
    ...localSkills.map((skill) => `skills/${skill.name}`),
  ];
  return { model, authoredResources: authored.resources, local, localItems, digest: modelDigest(model, local), shadowed, changes, mcpDiagnostics };
};
