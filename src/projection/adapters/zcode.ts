import type { ConfigValue } from "../../domain/resource.ts";
import { markdownWithFrontmatter } from "../frontmatter.ts";
import type { HarnessAdapter, SurfaceContent } from "../harness.ts";
import type { AgentDocument, McpServer } from "../model.ts";
import {
  byEvent,
  commandMarkdown,
  type ConfigEntry,
  type ConfigTable,
  documentFiles,
  hookCommand,
  instructionsText,
  mcpGapDiagnostics,
  mcpTable,
  nativeHooks,
  secretTable,
  under,
  VERIFIED_AT,
  ZCODE_EVENTS,
} from "./shared.ts";
import { nativeTools } from "./tools.ts";

/**
 * `mcp.servers.<name>` per apps/zcode-cli/packages/adapters/src/config/schema.ts:
 * strict discriminated union on `type` (`stdio`, `http`, `sse`) with `timeoutMs`.
 */
function zcodeMcpServer(server: McpServer): ConfigTable {
  const fields: Array<[string, ConfigValue]> = [];
  if (server.transport === "stdio") {
    fields.push(["type", "stdio"], ["command", server.command]);
    if (server.args.length > 0) fields.push(["args", server.args]);
    if (server.cwd) fields.push(["cwd", server.cwd]);
    if (Object.keys(server.env).length > 0) fields.push(["env", secretTable(server.env, "shell")]);
  } else {
    fields.push(["type", server.transport === "sse" ? "sse" : "http"], ["url", server.url]);
    if (Object.keys(server.headers).length > 0) fields.push(["headers", secretTable(server.headers, "shell")]);
  }
  if (server.timeoutMs !== undefined) fields.push(["timeoutMs", server.timeoutMs]);
  return Object.fromEntries(fields);
}

/**
 * Subagent markdown per packages/shared/src/subagent-profile-parser.ts:
 * requires `name` and `description`, and scopes MCP access via `mcpServers`.
 */
function zcodeAgentMarkdown(agent: AgentDocument, mcpPermissionNames: ReadonlyArray<string>): string {
  const tools = nativeTools("zcode", agent);
  const data: Array<[string, ConfigValue]> = [
    ["name", agent.id],
    ["description", agent.description],
  ];
  if (agent.model !== "inherit") data.push(["model", agent.model]);
  data.push(["tools", tools]);
  if (!agent.writable) data.push(["disallowedTools", ["Edit", "Write", "ApplyPatch"]]);
  if (agent.tools.includes("mcp") && mcpPermissionNames.length > 0) {
    data.push(["mcpServers", [...mcpPermissionNames]]);
  }
  return markdownWithFrontmatter(Object.fromEntries(data), agent.content);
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
        files: documentFiles(model.agents, ".md", (agent) => zcodeAgentMarkdown(agent, model.mcpPermissionNames)),
      });
    }

    if (model.commands.length > 0) {
      contents.push({
        kind: "directory",
        surface: "commands",
        files: documentFiles(model.commands, ".md", commandMarkdown),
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
