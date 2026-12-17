import { Predicate } from "effect";

import type { ConfigValue } from "../../domain/resource.ts";
import { scheduleCommand } from "../../schedule/schedule-command.ts";
import { trimMarkdownBody } from "../frontmatter.ts";
import type { Diagnostic, HarnessAdapter, SurfaceContent } from "../harness.ts";
import { mcpRunLauncher, usesEnvReference } from "../mcp-launcher.ts";
import type { AgentDocument, CommandDocument, McpServer } from "../model.ts";
import {
  byEvent,
  type ConfigEntry,
  type ConfigTable,
  documentFiles,
  hookCommand,
  instructionsText,
  mcpGapDiagnostics,
  mcpTable,
  nativeHooks,
  under,
  VERIFIED_AT,
  ZCODE_EVENTS,
} from "./shared.ts";
import { nativeTools } from "./tools.ts";

const PLAIN_YAML_SCALAR_UNSAFE = /^(?:true|false|yes|no|on|off|null|~|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$|^[#\-?[\]{}>|!&*%@,`'"]|:\s|:$|\s#|\n/iu;

/**
 * ZCode's agent and command frontmatter parsers read one line per key, skip
 * indented block-scalar lines, and strip only outer quotes without decoding
 * backslash-escaped quotes or backslashes (agents additionally decode `\n`).
 * Keep every scalar on one line and avoid backslash escapes whenever possible.
 */
function zcodeSingleLineScalar(value: string): string {
  const normalized = value.replace(/\r\n?/gu, "\n");
  if (normalized.length > 0 && normalized.trim() === normalized && !PLAIN_YAML_SCALAR_UNSAFE.test(normalized)) {
    return normalized;
  }
  if (!normalized.includes("\n")) {
    if (!normalized.includes('"') && !normalized.includes("\\")) return `"${normalized}"`;
    if (!normalized.includes("'")) return `'${normalized}'`;
  }
  return JSON.stringify(normalized);
}

function zcodeFrontmatter(
  entries: ReadonlyArray<readonly [string, string | ReadonlyArray<string>]>,
  content: string,
): string {
  const lines: Array<string> = [];
  for (const [key, value] of entries) {
    if (Predicate.isString(value)) {
      lines.push(`${key}: ${zcodeSingleLineScalar(value)}`);
    } else if (value.length === 0) {
      lines.push(`${key}: []`);
    } else {
      lines.push(`${key}:`, ...value.map((item) => `  - ${zcodeSingleLineScalar(item)}`));
    }
  }
  return `---\n${lines.join("\n")}\n---\n${trimMarkdownBody(content)}\n`;
}

function isMcpRunLauncher(server: McpServer, name: string): boolean {
  const binding = scheduleCommand();
  return server.transport === "stdio"
    && server.command === binding.executable
    && server.args.length === 4
    && server.args[0] === binding.arguments[0]
    && server.args[1] === "mcp"
    && server.args[2] === "run"
    && server.args[3] === name;
}

/**
 * `mcp.servers.<name>` per apps/zcode-cli/packages/adapters/src/config/schema.ts:
 * strict discriminated union on `type` (`stdio`, `http`, `sse`) with `timeoutMs`.
 * ZCode passes `env` and `headers` literally without `${VAR}` expansion, so any
 * server with `fromEnv` (or `fromSecret`, already wrapped by `mcpTable`) runs
 * through `canonfig mcp run <name>` without placeholder `env` overrides.
 */
function zcodeMcpServer(server: McpServer, name: string): ConfigTable {
  if (isMcpRunLauncher(server, name) || usesEnvReference(server)) {
    const launcher = isMcpRunLauncher(server, name) ? server : mcpRunLauncher(name, server);
    if (launcher.transport !== "stdio") throw new Error("Expected stdio launcher for ZCode MCP server");
    const fields: Array<[string, ConfigValue]> = [
      ["type", "stdio"],
      ["command", launcher.command],
      ["args", launcher.args],
    ];
    if (launcher.timeoutMs !== undefined) fields.push(["timeoutMs", launcher.timeoutMs]);
    return Object.fromEntries(fields);
  }
  const fields: Array<[string, ConfigValue]> = [];
  if (server.transport === "stdio") {
    fields.push(["type", "stdio"], ["command", server.command]);
    if (server.args.length > 0) fields.push(["args", server.args]);
    if (server.cwd) fields.push(["cwd", server.cwd]);
    const literalEnv = Object.entries(server.env).filter((entry): entry is [string, string] => Predicate.isString(entry[1]));
    if (literalEnv.length > 0) fields.push(["env", Object.fromEntries(literalEnv)]);
  } else {
    fields.push(["type", server.transport === "sse" ? "sse" : "http"], ["url", server.url]);
    const literalHeaders = Object.entries(server.headers).filter((entry): entry is [string, string] => Predicate.isString(entry[1]));
    if (literalHeaders.length > 0) fields.push(["headers", Object.fromEntries(literalHeaders)]);
  }
  if (server.timeoutMs !== undefined) fields.push(["timeoutMs", server.timeoutMs]);
  return Object.fromEntries(fields);
}

/**
 * Subagent markdown per packages/shared/src/subagent-profile-parser.ts:
 * requires single-line `name` and `description` (which unescapes `\n`), and
 * never writes `tools: []` because ZCode treats an empty allowlist as inheriting
 * every parent tool. ZCode's `selectMcpTools` checks exact concrete tool names
 * without wildcard expansion, so coarse `mcp` capability cannot be admitted
 * statically without opening parent inheritance and is reported as a warning.
 */
function zcodeAgentMarkdown(agent: AgentDocument, diagnostics: Array<Diagnostic>): string {
  if (agent.tools.includes("mcp")) {
    diagnostics.push({
      level: "warning",
      code: "AGENT_OPTION_UNSUPPORTED",
      harness: "zcode",
      message: `ZCode subagent tool allowlists match concrete mcp__<server>__<tool> names rather than wildcards, so the coarse mcp capability for agent ${agent.id} was omitted to avoid inheriting every parent tool.`,
    });
  }
  const tools = nativeTools("zcode", agent);
  // ZCode appends RespondToCoordinator to every subagent anyway; emitting it alone keeps an empty allowlist closed without inheriting parent tools.
  const effectiveTools = tools.length > 0 ? tools : ["RespondToCoordinator"];
  const data: Array<[string, string | ReadonlyArray<string>]> = [
    ["name", agent.id],
    ["description", agent.description],
  ];
  if (agent.model !== "inherit") data.push(["model", agent.model]);
  data.push(["tools", effectiveTools]);
  if (!agent.writable) data.push(["disallowedTools", ["Edit", "Write", "ApplyPatch"]]);
  return zcodeFrontmatter(data, agent.content);
}

/**
 * Slash-command markdown per apps/zcode-cli/packages/adapters/src/commands/index.ts:
 * `parseFlatYaml` skips indented lines and `parseScalar` does not unescape `\n`,
 * so collapse multiline descriptions and argument hints onto one line.
 */
function zcodeCommandMarkdown(command: CommandDocument): string {
  const collapse = (value: string) => value.replace(/\s*\r?\n\s*/gu, " ").trim();
  const data: Array<[string, string]> = [["description", collapse(command.description)]];
  if (command.argumentHint) data.push(["argument-hint", collapse(command.argumentHint)]);
  return zcodeFrontmatter(data, command.content);
}

export const zcodeAdapter: HarnessAdapter = {
  descriptor: {
    id: "zcode",
    name: "ZCode",
    executables: ["zcode"],
    docs: [
      "https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/03-config.md",
      "https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/07-mcp.md",
      "https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/08-skills.md",
      "https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/09-hooks.md",
      "https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/11-memory.md",
      "https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/packages/zcode-guide-plugin/skills/zcode-configuration-guide/SKILL.md",
    ],
    verifiedAt: VERIFIED_AT,
    capabilities: {
      instructions: "native", rules: "translated", skills: "portable", mcp: "native",
      hooks: "native", agents: "native", commands: "native",
    },
    notes: ["Rules are linked from AGENTS.md; skills go to the shared ~/.agents/skills/."],
  },
  layout(context) {
    const root = context.join(context.home, ".zcode");
    return {
      root,
      surfaces: [
        { id: "instructions", kind: "file", target: context.join(root, "AGENTS.md") },
        { id: "agents", kind: "directory", target: context.join(root, "agents") },
        { id: "commands", kind: "directory", target: context.join(root, "commands") },
        {
          id: "config", kind: "config", target: context.join(root, "cli", "config.json"), format: "json",
          keys: ["mcp.servers", "hooks.enabled", "hooks.events"], settings: { reserved: [] },
        },
      ],
      neverTouch: [
        ...under(context, root, ["v2", "logs", "runtime", "server", "sessions", "credentials"]),
        context.join(root, "cli", "db"),
        context.join(root, "cli", "plugins"),
        context.join(root, "cli", "browser-state.json"),
      ],
      credentials: [
        context.join(root, "v2"),
        context.join(root, "cli", "browser-state.json"),
      ],
      sharedSkills: true,
      // User skill roots in ZCode discovery order (apps/zcode-cli/packages/adapters/src/skills/roots.ts).
      skillSources: [
        { path: context.join(root, "skills"), depth: 64 },
        { path: context.join(context.home, ".agents", "skills"), depth: 64, shared: true },
      ],
    };
  },
  project(model, _layout, runtime) {
    const contents: Array<SurfaceContent> = [];
    const diagnostics = mcpGapDiagnostics("zcode", model.mcp, ["enabledTools", "disabledTools"]);

    const instructions = instructionsText(model, true);
    if (instructions) contents.push({ kind: "file", surface: "instructions", content: instructions });

    if (model.agents.length > 0) {
      contents.push({
        kind: "directory",
        surface: "agents",
        files: documentFiles(model.agents, ".md", (agent) => zcodeAgentMarkdown(agent, diagnostics)),
      });
    }

    if (model.commands.length > 0) {
      contents.push({
        kind: "directory",
        surface: "commands",
        files: documentFiles(model.commands, ".md", zcodeCommandMarkdown),
      });
    }

    // ZCode hook timeouts accept milliseconds via `timeoutMs` and config-file hooks require `hooks.enabled: true`.
    const hooks = byEvent(nativeHooks("zcode", model.hooks, ZCODE_EVENTS, diagnostics).map(({ hook, event }) => [
      event,
      {
        matcher: ".*",
        hooks: [{
          type: "command",
          command: hookCommand(runtime, "zcode", hook),
          timeoutMs: hook.timeoutMs,
        }],
      },
    ]));

    const keys: Array<ConfigEntry> = [];
    if (model.mcp.length > 0) keys.push({ path: "mcp.servers", value: mcpTable(model.mcp, zcodeMcpServer) });
    if (Object.keys(hooks).length > 0) {
      keys.push({ path: "hooks.enabled", value: true }, { path: "hooks.events", value: hooks });
    }
    if (keys.length > 0) contents.push({ kind: "config", surface: "config", keys });

    return { contents, diagnostics };
  },
};
