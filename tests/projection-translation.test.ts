import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { ConfigValue } from "../src/domain/resource.ts";
import {
  adapterFor,
  hookCommand,
} from "../src/projection/adapters/index.ts";
import { commandSkill } from "../src/projection/adapters/shared-documents.ts";
import YAML from "yaml";
import { markdownWithoutFrontmatter, markdownWithFrontmatter, parseMarkdownDocument } from "../src/projection/frontmatter.ts";
import type {
  HarnessProjection,
  ProjectionRuntime,
  RootContext,
  SurfaceContent,
} from "../src/projection/harness.ts";
import { HOOK_EVENTS, type CanonicalModel, type Hook, type HookEvent, type McpServer, type TargetId } from "../src/projection/model.ts";
import {
  hookRegistryJson,
  hookRunnerSource,
  openCodePluginSource,
} from "../src/projection/templates/runtime.ts";

// The translators are pure: a model and a runtime in, surface contents out.
// Only the plugin and runner cases touch the disk, inside a temporary directory.

const FOLDER = "/home/user/.canonfig";
const RUNNER = `${FOLDER}/.runtime/hook-runner.mjs`;
const runtime: ProjectionRuntime = { folder: FOLDER, hookRunner: RUNNER, platform: "linux" };
const context: RootContext = {
  platform: "linux",
  home: "/home/user",
  appData: "/home/user/.config",
  environment: () => undefined,
  join: (...segments) => path.posix.join(...segments),
};

const guard: Hook = {
  id: "guard-shell",
  event: "before_tool",
  matcher: { capabilities: ["shell"], tools: [], inputRegex: "git\\s+push" },
  run: ["node", `${FOLDER}/hooks/guard.mjs`],
  timeoutMs: 5_000,
  onFailure: "block",
};

const promptHook: Hook = {
  id: "rank-skills",
  event: "prompt_submit",
  matcher: { capabilities: [], tools: [] },
  run: ["node", "-e", "process.stdout.write(JSON.stringify({ additionalContext: 'Use release-notes.' }))"],
  timeoutMs: 5_000,
  onFailure: "ignore",
};

const servers: ReadonlyArray<readonly [string, McpServer]> = [
  ["docs", {
    transport: "streamable-http",
    url: "https://example.invalid/mcp",
    headers: { Authorization: { fromEnv: "DOCS_MCP_TOKEN" }, "X-Static": "safe-value" },
    timeoutMs: 10_000,
  }],
  ["local", {
    transport: "stdio",
    command: "fixture-tool",
    args: ["serve"],
    env: { API_KEY: { fromEnv: "API_KEY" }, PLAIN_SETTING: "safe-value" },
    timeoutMs: 15_000,
    enabledTools: ["read"],
    disabledTools: ["delete"],
  }],
];

function model(overrides: Partial<CanonicalModel> = {}): CanonicalModel {
  return {
    folder: FOLDER,
    harnesses: [],
    rules: [],
    skills: [],
    plugins: [],
    agents: [],
    commands: [],
    hooks: [],
    mcp: [],
    settings: {},
    ...overrides,
  };
}

function project(harness: TargetId, input: CanonicalModel, projectionRuntime = runtime): HarnessProjection {
  const adapter = adapterFor(harness);
  return adapter.project({ ...input, mcpPermissionNames: input.mcp.map(([name]) => name) }, adapter.layout(context, input), projectionRuntime);
}

function content(projection: HarnessProjection, surface: string): SurfaceContent {
  const found = projection.contents.find((entry) => entry.surface === surface);
  expect(found, surface).toBeDefined();
  return found!;
}

function configValue(projection: HarnessProjection, surface: string, key: string): ConfigValue {
  const found = content(projection, surface);
  if (found.kind !== "config") throw new Error(`${surface} is not a config surface`);
  const entry = found.keys.find((candidate) => candidate.path === key);
  expect(entry, key).toBeDefined();
  return entry!.value;
}

function fileText(projection: HarnessProjection, surface: string): string {
  const found = content(projection, surface);
  if (found.kind !== "file") throw new Error(`${surface} is not a file surface`);
  return String(found.content);
}

const codes = (projection: HarnessProjection) => projection.diagnostics.map((diagnostic) => diagnostic.code);

describe("markdown body indentation", () => {
  it("preserves line-1 indentation while stripping leading and trailing blank lines", () => {
    const indented = "---\ndescription: List build steps\n---\n    make lint\n    make test\n";
    const parsed = parseMarkdownDocument(indented);
    expect(parsed).toEqual({
      data: { description: "List build steps" },
      content: "    make lint\n    make test",
    });
    expect(markdownWithFrontmatter(parsed.data, parsed.content)).toBe(indented);

    expect(parseMarkdownDocument("---\ndescription: Blank wrap\n---\n\n  \n\tmake lint\n\tmake test\n  \n\n").content)
      .toBe("\tmake lint\n\tmake test");
    expect(parseMarkdownDocument("    plain code\n    line two\n").content).toBe("    plain code\n    line two");
    expect(parseMarkdownDocument("---\ndescription: Empty\n---\n   \n\t\n").content).toBe("");
    expect(markdownWithFrontmatter({ description: "Empty" }, "   \n\t\n")).toBe("---\ndescription: Empty\n---\n\n");
  });

  it("handles UTF-8 BOM, embedded CR/LS/PS delimiters, trailing YAML spaces, and trailing lone CR", () => {
    const withBom = "\uFEFF---\ndescription: With BOM\n---\nBody text\n";
    expect(parseMarkdownDocument(withBom)).toEqual({
      data: { description: "With BOM" },
      content: "Body text",
    });

    // \r---, \u2028---, and \u2029--- inside YAML scalars must not prematurely split frontmatter.
    const tricky = [
      "---",
      'note: "foo\r---"',
      "ls: before\u2028---",
      "ps: before\u2029---",
      "---",
      "Real body",
    ].join("\n");
    const parsedTricky = parseMarkdownDocument(tricky);
    expect(parsedTricky.data).toEqual({
      note: "foo\r---",
      ls: "before\u2028---",
      ps: "before\u2029---",
    });
    expect(parsedTricky.content).toBe("Real body");

    // Trailing newlines in YAML block scalars and embedded --- lines round-trip without trimEnd corruption.
    const multilineData = { trailing: "hello\n\n", separator: "line1\n---\nline2", space: "keep space " };
    expect(parseMarkdownDocument(markdownWithFrontmatter(multilineData, "Body"))).toEqual({
      data: multilineData,
      content: "Body",
    });

    // Empty frontmatter emits an explicit delimiter block so a body starting with --- round-trips.
    const thematicBody = "---\nHeading\n";
    const emptyDelimited = markdownWithFrontmatter({}, thematicBody);
    expect(emptyDelimited.startsWith("---\n---\n")).toBe(true);
    expect(parseMarkdownDocument(emptyDelimited)).toEqual({
      data: {},
      content: "---\nHeading",
    });
    expect(parseMarkdownDocument(markdownWithoutFrontmatter("---\nSection\n"))).toEqual({
      data: {},
      content: "---\nSection",
    });

    // A body ending with a lone \r is not mutated into \r\n on write and round-trips cleanly.
    const loneCr = markdownWithFrontmatter({ description: "cr" }, "hello\r");
    expect(loneCr.endsWith("hello\r")).toBe(true);
    expect(parseMarkdownDocument(loneCr)).toEqual({ data: { description: "cr" }, content: "hello\r" });
  });

  it("round-trips Claude always-on rules whose body starts with a horizontal rule", () => {
    const projected = project("claude-code", model({
      rules: [{ id: "thematic", content: "---\nAlways follow this.\n", paths: [], activation: "always" }],
    }));
    const rulesSurface = content(projected, "rules");
    if (rulesSurface.kind !== "directory") throw new Error("expected rules directory surface");
    const thematic = rulesSurface.files.find((entry) => entry.path === "thematic.md");
    expect(thematic).toBeDefined();
    const raw = String(thematic!.content);
    expect(raw.startsWith("---\n---\n")).toBe(true);
    const reparsed = parseMarkdownDocument(raw);
    expect(reparsed.data).toEqual({});
    expect(reparsed.content).toBe("---\nAlways follow this.");
  });

  it("safely serializes YAML 1.2 typed scalars and control characters in ZCode frontmatter", () => {
    const edgeCases = [
      "0x10",
      "0o77",
      ".Inf",
      "-.Inf",
      ".NaN",
      "true",
      "null",
      "~",
      "line1\rline2",
      "line1\nline2",
      "nel\u0085break",
      "ls\u2028break",
      "ps\u2029break",
      "plain safe description",
    ];
    const projected = project("zcode", model({
      agents: edgeCases.map((value, index) => ({
        id: `agent-${index}`,
        description: value,
        model: "inherit",
        tools: ["read"],
        writable: false,
        content: "Follow instructions.\r",
      })),
    }));
    const agentsSurface = content(projected, "agents");
    if (agentsSurface.kind !== "directory") throw new Error("expected zcode agents directory surface");
    for (const [index, value] of edgeCases.entries()) {
      const agentFile = agentsSurface.files.find((entry) => entry.path === `agent-${index}.md`);
      expect(agentFile).toBeDefined();
      const text = String(agentFile!.content);
      const parsed = parseMarkdownDocument(text);
      expect(parsed.data.description).toBe(value);
      expect(parsed.content).toBe("Follow instructions.\r");
      const fmBlock = text.slice(4, text.indexOf("\n---\n", 4));
      const direct: unknown = YAML.parse(fmBlock);
      expect(direct).toMatchObject({ description: value });
    }
  });

  it("preserves indented first lines across command, rule, agent, and instruction adapters", () => {
    const body = "    make lint\n    make test";
    const input = model({
      instructions: body,
      commands: [{ id: "check", description: "List build steps", content: body }],
      rules: [{ id: "code-block", paths: [], activation: "always", content: body, source: `${FOLDER}/rules/code-block.md` }],
      agents: [{ id: "runner", description: "Runs checks", model: "inherit", tools: ["read"], writable: false, content: body }],
    });

    const directoryFile = (projection: HarnessProjection, surface: string, filePath: string): string => {
      const directory = content(projection, surface);
      if (directory.kind !== "directory") throw new Error(`${surface} is not a directory`);
      const file = directory.files.find((entry) => entry.path === filePath);
      expect(file, filePath).toBeDefined();
      return String(file!.content);
    };

    const claude = project("claude-code", input);
    expect(directoryFile(claude, "commands", "check.md")).toBe("---\ndescription: List build steps\n---\n    make lint\n    make test\n");
    expect(directoryFile(claude, "rules", "code-block.md")).toBe("    make lint\n    make test\n");
    expect(fileText(claude, "instructions")).toBe("    make lint\n    make test\n");

    const pi = project("pi", input);
    expect(directoryFile(pi, "prompts", "check.md")).toBe("---\ndescription: List build steps\n---\n    make lint\n    make test\n");

    const zcode = project("zcode", input);
    expect(directoryFile(zcode, "commands", "check.md")).toBe("---\ndescription: List build steps\n---\n    make lint\n    make test\n");

    const codex = project("codex", input);
    expect(directoryFile(codex, "agents", "runner.toml")).toContain('developer_instructions = "    make lint\\n    make test"');

    const amp = project("amp", input);
    expect(fileText(amp, "plugin")).toContain(JSON.stringify(body));
  });
});

describe("rule activation on Claude Code and Copilot CLI", () => {
  it("honors explicit always even with paths and warns while skipping manual, model, and empty-path rules", () => {
    const input = model({
      rules: [
        { id: "formatting", paths: ["src/**/*.ts"], activation: "always", content: "Use concise examples.", source: `${FOLDER}/rules/formatting.md` },
        { id: "scoped", paths: ["src/**/*.ts"], activation: "path", content: "Check types.", source: `${FOLDER}/rules/scoped.md` },
        { id: "release", description: "Release checklist", paths: [], activation: "manual", content: "Update release notes.", source: `${FOLDER}/rules/release.md` },
        { id: "sql", description: "SQL style", paths: [], activation: "model", content: "Use parameters.", source: `${FOLDER}/rules/sql.md` },
        { id: "empty-path", paths: [], activation: "path", content: "Needs globs.", source: `${FOLDER}/rules/empty-path.md` },
      ],
    });

    const claude = project("claude-code", input);
    const claudeRules = content(claude, "rules");
    expect(claudeRules.kind).toBe("directory");
    if (claudeRules.kind === "directory") {
      expect(claudeRules.files).toEqual([
        { path: "formatting.md", content: "Use concise examples.\n" },
        { path: "scoped.md", content: "---\npaths:\n  - src/**/*.ts\n---\nCheck types.\n" },
      ]);
    }
    expect(claude.diagnostics).toEqual([
      {
        level: "warning", code: "RULE_ACTIVATION_UNSUPPORTED", harness: "claude-code",
        message: "Claude Code supports only always and path rule activation, so manual rule release was not projected.",
      },
      {
        level: "warning", code: "RULE_ACTIVATION_UNSUPPORTED", harness: "claude-code",
        message: "Claude Code supports only always and path rule activation, so model rule sql was not projected.",
      },
      {
        level: "warning", code: "RULE_ACTIVATION_UNSUPPORTED", harness: "claude-code",
        message: "Claude Code requires at least one path pattern for path-scoped rules, so rule empty-path was not projected.",
      },
    ]);

    const copilot = project("copilot-cli", input);
    const copilotRules = content(copilot, "rules");
    expect(copilotRules.kind).toBe("directory");
    if (copilotRules.kind === "directory") {
      expect(copilotRules.files).toEqual([
        { path: "formatting.instructions.md", content: '---\ndescription: "Canonfig rule: formatting"\napplyTo: "**"\n---\nUse concise examples.\n' },
        { path: "scoped.instructions.md", content: '---\ndescription: "Canonfig rule: scoped"\napplyTo: src/**/*.ts\n---\nCheck types.\n' },
      ]);
    }
    expect(copilot.diagnostics).toEqual([
      {
        level: "warning", code: "RULE_ACTIVATION_UNSUPPORTED", harness: "copilot-cli",
        message: "GitHub Copilot CLI supports only always and path rule activation, so manual rule release was not projected.",
      },
      {
        level: "warning", code: "RULE_ACTIVATION_UNSUPPORTED", harness: "copilot-cli",
        message: "GitHub Copilot CLI supports only always and path rule activation, so model rule sql was not projected.",
      },
      {
        level: "warning", code: "RULE_ACTIVATION_UNSUPPORTED", harness: "copilot-cli",
        message: "GitHub Copilot CLI requires at least one path pattern for path-scoped rules, so rule empty-path was not projected.",
      },
    ]);

    const onlyManual = model({
      rules: [{ id: "release", paths: [], activation: "manual", content: "Update release notes.", source: `${FOLDER}/rules/release.md` }],
    });
    expect(project("claude-code", onlyManual).contents.filter((entry) => entry.surface === "rules")).toEqual([]);
    expect(project("copilot-cli", onlyManual).contents.filter((entry) => entry.surface === "rules")).toEqual([]);
  });
});

it("renders valid skill names and descriptions for long command IDs", () => {
  const sharedPrefix = "Release__".repeat(8);
  const description = "Review the release. ".repeat(60);
  const first = commandSkill({ id: `${sharedPrefix}Linux`, description, content: "Check Linux." });
  const second = commandSkill({ id: `${sharedPrefix}Windows`, description, content: "Check Windows." });
  expect(first.name).toMatch(/^command-(?:[a-z0-9]+-)*[a-z0-9]+$/u);
  expect(first.name).toHaveLength(64);
  expect(first.name).not.toBe(second.name);
  expect(parseMarkdownDocument(new TextDecoder().decode(first.files[0]?.content))).toEqual({
    data: { name: first.name, description: description.slice(0, 1024) },
    content: "Check Linux.",
  });
});

describe("hook mapping", () => {
  it("maps prompt hooks to every harness with a prompt or pre-model event", () => {
    const input = model({ hooks: [promptHook, guard] });
    expect(JSON.parse(fileText(project("antigravity", input), "hooks"))).toMatchObject({
      "canonfig-rank-skills": { enabled: true, PreInvocation: [{ command: hookCommand(runtime, "antigravity", promptHook) }] },
    });
    const opencode = project("opencode", input);
    expect(fileText(opencode, "plugin")).toContain("tool.execute.before");
    expect(fileText(opencode, "prompt-plugin")).toContain('session.hook("prompt"');
    expect(fileText(project("kilo", input), "plugin")).toContain('"chat.message"');
    expect(fileText(project("amp", input), "plugin")).toContain('amp.on("agent.start", async (event, ctx)');
    expect(fileText(project("pi", input), "extension")).toContain('pi.on("input", async (event, ctx)');
    expect(JSON.parse(fileText(project("copilot-cli", input), "hooks")).hooks).toHaveProperty("userPromptTransformed");
    expect(fileText(project("oh-my-pi", input), "extension")).toContain('pi.on("before_agent_start", async (event)');
    const hermes = project("hermes", input);
    expect(configValue(hermes, "config", "hooks")).toMatchObject({
      pre_llm_call: [{ command: hookCommand(runtime, "hermes", promptHook) }],
    });
    for (const harness of ["opencode", "kilo", "amp", "pi", "oh-my-pi", "hermes", "copilot-cli"] as const) {
      expect(codes(project(harness, input)), harness).not.toContain("HOOK_EVENT_UNSUPPORTED");
    }
  });

  it("calls the runner by absolute path", () => {
    expect(hookCommand(runtime, "codex", guard)).toBe(
      `node "${RUNNER}" --hook guard-shell --target codex --event before_tool`,
    );
  });

  it.each([
    ["claude-code", "before_agent"], ["claude-code", "after_agent"],
    ["factory-droid", "before_agent"], ["factory-droid", "after_compact"], ["factory-droid", "subagent_start"],
  ] as const)("reports unsupported %s event %s and writes no hooks", (harness, event) => {
    const result = project(harness, model({ hooks: [{ ...guard, event }] }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "HOOK_EVENT_UNSUPPORTED", harness, level: "warning" }));
    expect(result.contents.filter((entry) => entry.surface === "hooks" || entry.surface === "settings")).toEqual([]);
  });

  it("keys a standalone Factory hooks.json by event name", () => {
    const hooks = JSON.parse(fileText(project("factory-droid", model({ hooks: [guard] })), "hooks"));
    expect(hooks).toEqual({
      PreToolUse: [{
        matcher: ".*",
        hooks: [{ type: "command", command: hookCommand(runtime, "factory-droid", guard), timeout: 5 }],
      }],
    });
  });

  it("writes Kimi `[[hooks]]` tables and Hermes shell hooks", () => {
    expect(configValue(project("kimi", model({ hooks: [guard] })), "config", "hooks")).toEqual([
      { event: "PreToolUse", command: hookCommand(runtime, "kimi", guard), timeout: 5 },
    ]);
    expect(configValue(project("hermes", model({ hooks: [guard] })), "config", "hooks")).toEqual({
      pre_tool_call: [{ command: hookCommand(runtime, "hermes", guard), timeout: 5, fail_closed: true }],
    });
  });

  it("rounds hook timeouts up to whole seconds and says so", () => {
    const result = project("claude-code", model({ hooks: [{ ...guard, timeoutMs: 1_500 }] }));
    expect(configValue(result, "settings", "hooks")).toMatchObject({ PreToolUse: [{ hooks: [{ timeout: 2 }] }] });
    expect(codes(result)).toContain("HOOK_TIMEOUT_ROUNDED");
  });

  it("keeps Qwen timeouts in milliseconds", () => {
    expect(configValue(project("qwen", model({ hooks: [guard] })), "settings", "hooks")).toEqual({
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand(runtime, "qwen", guard), timeout: 5_000 }] }],
    });
  });

  it("maps every native lifecycle event across Codex, Qwen, Kimi, Cursor, and Hermes", () => {
    const hookFor = (event: HookEvent): Hook => ({ ...guard, id: `h-${event}`, event, matcher: { capabilities: [], tools: [] } });
    const codexHooks = JSON.parse(fileText(project("codex", model({ hooks: [hookFor("before_agent"), hookFor("after_agent")] })), "hooks")).hooks;
    expect(Object.keys(codexHooks)).toEqual(["PreModelRequest", "PostModelRequest"]);

    expect(configValue(project("qwen", model({ hooks: [hookFor("after_compact")] })), "settings", "hooks")).toEqual({
      PostCompact: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand(runtime, "qwen", hookFor("after_compact")), timeout: 5_000 }] }],
    });

    expect(configValue(project("kimi", model({ hooks: [hookFor("before_agent")] })), "config", "hooks")).toEqual([
      { event: "TurnStarted", command: hookCommand(runtime, "kimi", hookFor("before_agent")), timeout: 5 },
    ]);

    const cursorHooks = JSON.parse(fileText(project("cursor", model({ hooks: [hookFor("after_agent")] })), "hooks")).hooks;
    expect(Object.keys(cursorHooks)).toEqual(["afterAgentResponse"]);

    expect(configValue(project("hermes", model({ hooks: [hookFor("stop")] })), "config", "hooks")).toEqual({
      post_llm_call: [{ command: hookCommand(runtime, "hermes", hookFor("stop")), timeout: 5 }],
    });
  });

  it.each([
    ["codex", []],
    ["opencode", []],
    ["kilo", []],
    ["oh-my-pi", ["subagent_stop"]],
    ["kimi", ["after_agent"]],
    ["hermes", ["before_compact"]],
    ["claude-code", ["before_agent", "after_agent"]],
    ["grok-build", ["before_agent", "after_agent"]],
    ["pi", ["subagent_start", "subagent_stop"]],
    ["cursor", ["before_agent", "after_compact"]],
    ["qwen", ["before_agent", "after_agent"]],
    ["copilot-cli", ["before_agent", "after_agent", "after_compact"]],
    ["factory-droid", ["before_agent", "after_agent", "after_compact", "subagent_start"]],
    ["devin", ["before_agent", "after_agent", "before_compact", "subagent_start", "subagent_stop"]],
    ["antigravity", ["session_end", "before_compact", "after_compact", "subagent_start", "subagent_stop"]],
    ["amp", ["session_end", "before_compact", "after_compact", "subagent_start", "subagent_stop"]],
    ["zcode", ["session_end", "before_agent", "after_agent", "before_compact", "after_compact", "subagent_start", "subagent_stop"]],
  ] satisfies ReadonlyArray<readonly [TargetId, ReadonlyArray<HookEvent>]>)("projects every supported hook event for %s", (harness, expectedUnsupported) => {
    const allHooks: Array<Hook> = HOOK_EVENTS.map((event) => ({
      ...guard,
      id: `all-${event}`,
      event,
      matcher: { capabilities: [], tools: [] },
    }));
    const projection = project(harness, model({ hooks: allHooks }));
    const unsupported = projection.diagnostics
      .filter((diagnostic) => diagnostic.code === "HOOK_EVENT_UNSUPPORTED")
      .map((diagnostic) => HOOK_EVENTS.find((event) => diagnostic.message.includes(`for ${event},`)));
    expect(unsupported).toEqual(expectedUnsupported);
  });
});

describe("MCP mapping", () => {
  it("writes each client's reference syntax and never a secret value", () => {
    const input = model({ mcp: servers });
    expect(configValue(project("codex", input), "config", "mcp_servers")).toEqual({
      docs: {
        url: "https://example.invalid/mcp",
        http_headers: { "X-Static": "safe-value" },
        env_http_headers: { Authorization: "DOCS_MCP_TOKEN" },
      },
      local: {
        command: "fixture-tool",
        args: ["serve"],
        env: { PLAIN_SETTING: "safe-value" },
        env_vars: ["API_KEY"],
        enabled_tools: ["read"],
        disabled_tools: ["delete"],
      },
    });
    expect(configValue(project("cursor", input), "mcp", "mcpServers")).toMatchObject({
      docs: { type: "http", headers: { Authorization: "${env:DOCS_MCP_TOKEN}" } },
      local: { type: "stdio", env: { API_KEY: "${env:API_KEY}" } },
    });
    expect(configValue(project("opencode", input), "config", "mcp")).toEqual({
      docs: {
        type: "remote",
        url: "https://example.invalid/mcp",
        enabled: true,
        headers: { Authorization: "{env:DOCS_MCP_TOKEN}", "X-Static": "safe-value" },
        timeout: 10_000,
      },
      local: {
        type: "local",
        command: ["fixture-tool", "serve"],
        enabled: true,
        environment: { API_KEY: "{env:API_KEY}", PLAIN_SETTING: "safe-value" },
        timeout: 15_000,
      },
    });
    expect(configValue(project("claude-code", input), "mcp", "mcpServers")).toMatchObject({
      docs: { type: "http", headers: { Authorization: "${DOCS_MCP_TOKEN}" } },
    });
  });

  it("projects the Kimi, Qwen, Antigravity and Grok native fields", () => {
    const input = model({ mcp: servers });
    expect(configValue(project("kimi", input), "mcp", "mcpServers")).toMatchObject({
      docs: { transport: "http", bearerTokenEnvVar: "DOCS_MCP_TOKEN", headers: { "X-Static": "safe-value" } },
      local: { transport: "stdio", startupTimeoutMs: 15_000, toolTimeoutMs: 15_000, enabledTools: ["read"], disabledTools: ["delete"] },
    });
    expect(configValue(project("qwen", input), "settings", "mcpServers")).toMatchObject({
      docs: { httpUrl: "https://example.invalid/mcp", timeout: 10_000 },
      local: { includeTools: ["read"], excludeTools: ["delete"] },
    });
    expect(configValue(project("antigravity", input), "mcp", "mcpServers")).toMatchObject({
      docs: { serverUrl: "https://example.invalid/mcp", timeoutSeconds: 10 },
      local: { enabledTools: ["read"], disabledTools: ["delete"], timeoutSeconds: 15 },
    });
    expect(configValue(project("grok-build", input), "config", "mcp_servers")).toMatchObject({
      local: { env: { API_KEY: "${API_KEY}" }, startup_timeout_sec: 15, tool_timeout_sec: 15 },
    });
    const zcode = project("zcode", input);
    const zcodeServers = configValue(zcode, "config", "mcp.servers");
    expect(zcodeServers).toEqual({
      docs: { type: "stdio", command: expect.any(String), args: [expect.any(String), "mcp", "run", "docs"], timeoutMs: 10_000 },
      local: { type: "stdio", command: expect.any(String), args: [expect.any(String), "mcp", "run", "local"], timeoutMs: 15_000 },
    });
    expect(JSON.stringify(zcodeServers)).not.toContain("${");
    expect(codes(zcode)).toContain("MCP_OPTION_UNSUPPORTED");

    const literalOnly = project("zcode", model({
      mcp: [
        ["plain-http", { transport: "streamable-http", url: "https://example.invalid/mcp", headers: { "X-Static": "safe-value" }, timeoutMs: 8_000 }],
        ["plain-stdio", { transport: "stdio", command: "fixture-tool", args: ["serve"], env: { PLAIN_SETTING: "safe-value" }, timeoutMs: 12_000 }],
        ["docs", { transport: "stdio", command: "node", args: ["server.mjs", "mcp", "run", "docs"], cwd: "/srv/mcp", env: { MODE: "literal" } }],
      ],
    }));
    expect(configValue(literalOnly, "config", "mcp.servers")).toEqual({
      "plain-http": { type: "http", url: "https://example.invalid/mcp", headers: { "X-Static": "safe-value" }, timeoutMs: 8_000 },
      "plain-stdio": { type: "stdio", command: "fixture-tool", args: ["serve"], env: { PLAIN_SETTING: "safe-value" }, timeoutMs: 12_000 },
      docs: { type: "stdio", command: "node", args: ["server.mjs", "mcp", "run", "docs"], cwd: "/srv/mcp", env: { MODE: "literal" } },
    });
  });

  it("reports Codex environment renames and SSE servers Pi cannot load", () => {
    const renamed: McpServer = { transport: "stdio", command: "tool", args: [], env: { API_KEY: { fromEnv: "OTHER_KEY" } } };
    const codex = project("codex", model({ mcp: [["local", renamed]] }));
    expect(codes(codex)).toContain("MCP_ENV_RENAME_UNSUPPORTED");
    expect(configValue(codex, "config", "mcp_servers")).toEqual({ local: { command: "tool" } });

    const sse: McpServer = { transport: "sse", url: "https://example.invalid/sse", headers: {} };
    const pi = project("pi", model({ mcp: [["legacy", sse]] }));
    expect(codes(pi)).toContain("MCP_TRANSPORT_UNSUPPORTED");
    expect(pi.contents.filter((entry) => entry.surface === "mcp")).toEqual([]);
  });

  it("keeps ZCode subagent allowlists closed, warns on coarse MCP, and serializes flat frontmatter cleanly", () => {
    const fileText = (projection: HarnessProjection, surface: string, filePath: string): string => {
      const directory = projection.contents.find((entry) => entry.kind === "directory" && entry.surface === surface);
      if (!directory || directory.kind !== "directory") throw new Error(`Missing directory surface ${surface}`);
      const file = directory.files.find((item) => item.path === filePath);
      if (!file) throw new Error(`Missing file ${filePath}`);
      return file.content instanceof Uint8Array ? new TextDecoder().decode(file.content) : file.content;
    };

    const withServers = project("zcode", model({
      mcp: [["docs", { transport: "stdio", command: "node", args: ["docs.mjs"], env: {} }]],
      agents: [
        { id: "mcp-only", description: "Query MCP only.\nReport #1: findings", model: "inherit", tools: ["mcp"], writable: false, content: "Use MCP." },
        { id: "read-and-mcp", description: 'Run "check"', model: "inherit", tools: ["read", "mcp"], writable: false, content: "Read then query." },
        { id: "closed", description: "No tools", model: "inherit", tools: [], writable: false, content: "Answer from prompt only." },
      ],
      commands: [
        { id: "ship", description: 'Ship "check".\nCheck notes.', argumentHint: '"[version]"\nC:\\dir', content: "Ship it." },
      ],
    }));

    expect(codes(withServers)).toContain("AGENT_OPTION_UNSUPPORTED");

    const mcpOnlyRaw = fileText(withServers, "agents", "mcp-only.md");
    expect(mcpOnlyRaw).not.toMatch(/^description:\s*[|>]/mu);
    const mcpOnly = parseMarkdownDocument(mcpOnlyRaw);
    expect(mcpOnly.data).toEqual({
      name: "mcp-only",
      description: "Query MCP only.\nReport #1: findings",
      tools: ["RespondToCoordinator"],
      disallowedTools: ["Edit", "Write", "ApplyPatch"],
    });

    const readAndMcpRaw = fileText(withServers, "agents", "read-and-mcp.md");
    expect(readAndMcpRaw).toContain('description: Run "check"');
    const readAndMcp = parseMarkdownDocument(readAndMcpRaw);
    expect(readAndMcp.data.tools).toEqual(["Read"]);
    expect(readAndMcp.data.mcpServers).toBeUndefined();

    const closed = parseMarkdownDocument(fileText(withServers, "agents", "closed.md"));
    expect(closed.data.tools).toEqual(["RespondToCoordinator"]);
    expect(closed.data.mcpServers).toBeUndefined();

    const shipRaw = fileText(withServers, "commands", "ship.md");
    expect(shipRaw).not.toMatch(/^(?:description|argument-hint):\s*[|>]/mu);
    expect(shipRaw).toContain('description: Ship "check". Check notes.');
    expect(shipRaw).toContain(`argument-hint: '"[version]" C:\\dir'`);
    expect(parseMarkdownDocument(shipRaw).data).toEqual({
      description: 'Ship "check". Check notes.',
      "argument-hint": '"[version]" C:\\dir',
    });
  });
});

describe("generated hook runtime", () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /** A Canonical Folder with the runner, its registry and a hook that records its environment. */
  async function folderWithRunner(): Promise<{ readonly root: string; readonly folder: string; readonly runner: string; readonly hook: Hook }> {
    const root = await mkdtemp(path.join(tmpdir(), "canonfig-runtime-"));
    roots.push(root);
    const folder = path.join(root, ".canonfig");
    const runner = path.join(folder, ".runtime", "hook-runner.mjs");
    const script = path.join(folder, "hooks", "record.mjs");
    await mkdir(path.dirname(runner), { recursive: true });
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, [
      'import { writeFileSync } from "node:fs";',
      'import path from "node:path";',
      "writeFileSync(path.join(process.env.CANONFIG_ROOT, \"hook-hit\"), JSON.stringify({",
      "  cwd: process.cwd(), target: process.env.CANONFIG_TARGET, event: process.env.CANONFIG_EVENT,",
      "}));",
      "",
    ].join("\n"));
    const hook: Hook = { ...guard, run: ["node", script] };
    await writeFile(runner, hookRunnerSource("hooks.json"));
    await chmod(runner, 0o755);
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    return { root, folder, runner, hook };
  }

  it("runs a hook in the caller's directory with CANONFIG_ROOT set to the folder", async () => {
    const { root, folder, runner, hook } = await folderWithRunner();
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", "codex", "--event", "before_tool"], {
      cwd: workspace,
      input: JSON.stringify({ tool_name: "bash", tool_input: { command: "git push" } }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(folder, "hook-hit"), "utf8"))).toEqual({
      cwd: workspace, target: "codex", event: "before_tool",
    });
  });

  it("skips a hook whose canonical matcher does not match", async () => {
    const { folder, runner, hook } = await folderWithRunner();
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", "codex", "--event", "before_tool"], {
      input: JSON.stringify({ tool_name: "bash", tool_input: { command: "git status" } }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status, child.stderr).toBe(0);
    await expect(readFile(path.join(folder, "hook-hit"), "utf8")).rejects.toThrow();
  });

  it.each([
    ["codex", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["claude-code", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["factory-droid", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["devin", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["kimi", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["qwen", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["zcode", { prompt: "Draft release notes." }, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Draft release notes." } }],
    ["antigravity", { lastUserInput: "Draft release notes.", invocationNum: 0 }, { injectSteps: [{ systemMessage: { systemMessage: "Draft release notes." } }] }],
    ["hermes", { extra: { user_message: "Draft release notes." } }, { context: "Draft release notes." }],
    ["kilo", { prompt: "Draft release notes." }, { additionalContext: "Draft release notes." }],
    ["copilot-cli", { prompt: "Draft release notes.", transformedPrompt: "<context/>Draft release notes." }, { modifiedTransformedPrompt: "<context/>Draft release notes.\n\nDraft release notes." }],
  ])("returns native prompt guidance for %s", async (target, input, expected) => {
    const { folder, runner } = await folderWithRunner();
    const hook = {
      ...promptHook,
      run: [process.execPath, "-e", 'const input = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(JSON.stringify({ additionalContext: input.prompt }));'],
    };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", target, "--event", hook.event], {
      input: JSON.stringify(input), encoding: "utf8", timeout: 10_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(expected);
  });

  it("drops failed advice and advice on events without a context channel, keeping message output", async () => {
    const { folder, runner } = await folderWithRunner();
    const hooks: Hook[] = [
      { ...promptHook, run: ["node", "-e", `${promptHook.run[2]}; process.exitCode = 1`] },
      { ...promptHook, id: "session-end", event: "session_end", run: ["node", "-e", 'console.log(JSON.stringify({ additionalContext: "dropped", message: "session note" }))'] },
      { ...promptHook, id: "deny", run: ["node", "-e", 'console.log(JSON.stringify({ additionalContext: "ignored", decision: "deny", reason: "denied" }))'] },
    ];
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson(hooks));
    const outcomes = hooks.map((hook) => {
      const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", "codex", "--event", hook.event], {
        input: JSON.stringify({ prompt: "Draft release notes." }), encoding: "utf8", timeout: 10_000,
      });
      return { status: child.status, stdout: child.stdout.trim(), stderr: child.stderr.trim() };
    });
    expect(outcomes).toEqual([
      { status: 0, stdout: "", stderr: "" },
      { status: 0, stdout: "session note", stderr: "codex has no way to add hook context on session_end, so the additionalContext from hook session-end was dropped." },
      { status: 2, stdout: "", stderr: "denied" },
    ]);
  });

  it("blocks Antigravity and Hermes prompts with JSON and runs once per Antigravity turn", async () => {
    const { folder, runner } = await folderWithRunner();
    const deny = { ...promptHook, run: ["node", "-e", 'console.error("Prompt blocked."); process.exitCode = 2'] };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([deny]));
    const run = (target: TargetId, input: { readonly lastUserInput?: string; readonly invocationNum?: number; readonly extra?: { readonly user_message: string } }) => {
      const child = spawnSync(process.execPath, [runner, "--hook", deny.id, "--target", target, "--event", deny.event], {
        input: JSON.stringify(input), encoding: "utf8", timeout: 10_000,
      });
      return { status: child.status, stdout: child.stdout.trim() ? JSON.parse(child.stdout) : "" };
    };
    expect([
      run("antigravity", { lastUserInput: "Deploy.", invocationNum: 0 }),
      run("antigravity", { lastUserInput: "Deploy.", invocationNum: 1 }),
      run("hermes", { extra: { user_message: "Deploy." } }),
    ]).toEqual([
      { status: 0, stdout: { injectSteps: [{ errorMessage: { userMessage: "Prompt blocked." } }], terminationBehavior: "terminate" } },
      { status: 0, stdout: "" },
      { status: 0, stdout: { decision: "block", reason: "Prompt blocked." } },
    ]);
  });

  it("runs Pi, Amp and Kilo prompt hooks once, adds their advice and blocks", async () => {
    const { root, folder, runner } = await folderWithRunner();
    const rank = {
      ...promptHook,
      run: [process.execPath, "-e", [
        'const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));',
        'if (input.prompt === "Deploy.") { console.error("Prompt blocked."); process.exit(2); }',
        'console.log(JSON.stringify({ additionalContext: `Advice for ${input.prompt}` }));',
      ].join("\n")],
    };
    const warn = { ...promptHook, id: "warn", onFailure: "warn" as const, run: ["node", "-e", 'console.error("Ranker offline."); process.exitCode = 1'] };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([rank, warn]));
    const input = model({ hooks: [rank, warn] });
    const local = { ...runtime, hookRunner: runner };
    const plugins = {
      pi: path.join(root, "pi.ts"),
      amp: path.join(root, "amp.ts"),
      kilo: path.join(root, "kilo.ts"),
    };
    await writeFile(plugins.pi, fileText(project("pi", input, local), "extension"));
    await writeFile(plugins.amp, fileText(project("amp", input, local), "plugin"));
    await writeFile(plugins.kilo, fileText(project("kilo", input, local), "plugin"));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `const { default: pi } = await import(${JSON.stringify(pathToFileURL(plugins.pi).href)});`,
      `const { default: amp } = await import(${JSON.stringify(pathToFileURL(plugins.amp).href)});`,
      `const { CanonfigPlugin } = await import(${JSON.stringify(pathToFileURL(plugins.kilo).href)});`,
      "const piHandlers = new Map(); pi({ on: (name, handler) => piHandlers.set(name, handler) });",
      "const ampHandlers = new Map(); amp({ on: (name, handler) => ampHandlers.set(name, handler) });",
      "const kilo = await CanonfigPlugin();",
      "const calls = [];",
      "const ctx = { isIdle: () => true, ui: { notify: async (text) => calls.push(`notify ${text}`) }, thread: { cancel: async () => calls.push(\"cancel\") } };",
      "const busy = { ...ctx, isIdle: () => false };",
      "const system = async (sessionID) => { const output = { system: [] }; await kilo[\"experimental.chat.system.transform\"]({ sessionID }, output); return output.system; };",
      "const text = (value, synthetic = false) => ({ parts: [{ type: \"text\", text: value, synthetic }] });",
      "await kilo[\"chat.message\"]({ sessionID: \"one\", messageID: \"m1\" }, text(\"Write notes.\"));",
      "const kiloTurn = [await system(\"one\"), await system(\"one\"), await system(\"two\")];",
      "await kilo[\"chat.message\"]({ sessionID: \"one\", messageID: \"m2\" }, text(\"injected\", true));",
      "const kiloBlocked = await kilo[\"chat.message\"]({ sessionID: \"two\", messageID: \"m3\" }, text(\"Deploy.\")).then(() => \"allowed\", (error) => error.message);",
      "console.log(JSON.stringify({",
      "  piInput: await piHandlers.get(\"input\")({ text: \"Write notes.\", source: \"interactive\" }, ctx) ?? null,",
      "  piQueued: await piHandlers.get(\"input\")({ text: \"Queued.\", source: \"rpc\", streamingBehavior: \"followUp\" }, busy) ?? null,",
      "  piQueuedOld: await piHandlers.get(\"input\")({ text: \"Steered.\", source: \"interactive\" }, busy) ?? null,",
      "  pi: await piHandlers.get(\"before_agent_start\")({ messageType: \"user\", prompt: \"Write notes.\" }),",
      "  piNextRun: await piHandlers.get(\"before_agent_start\")({ messageType: \"user\", prompt: \"Other.\" }) ?? null,",
      "  piBlocked: await piHandlers.get(\"input\")({ text: \"Deploy.\", source: \"interactive\" }, ctx),",
      "  amp: await ampHandlers.get(\"agent.start\")({ message: \"Write notes.\" }, ctx),",
      "  ampBlocked: await ampHandlers.get(\"agent.start\")({ message: \"Deploy.\" }, ctx) ?? null,",
      "  calls, kiloTurn, kiloAfterSynthetic: await system(\"one\"), kiloBlocked,",
      "}));",
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      piInput: null,
      piQueued: null,
      piQueuedOld: null,
      pi: { message: { customType: "canonfig", content: "Advice for Write notes.", display: false } },
      piNextRun: null,
      piBlocked: { action: "handled" },
      amp: { message: { content: "Advice for Write notes.", display: false } },
      ampBlocked: null,
      calls: ["notify Prompt blocked.", "notify Prompt blocked.", "cancel"],
      kiloTurn: [["Advice for Write notes."], ["Advice for Write notes."], []],
      kiloAfterSynthetic: [],
      kiloBlocked: "Prompt blocked.",
    });
    expect(child.stderr).toContain("Ranker offline.");
  });

  it("runs the OpenCode plugin through node even when the client embeds its own runtime", async () => {
    const { root, folder, runner, hook } = await folderWithRunner();
    const plugin = path.join(root, "opencode", "plugins", "canonfig.ts");
    await mkdir(path.dirname(plugin), { recursive: true });
    await writeFile(plugin, openCodePluginSource("opencode", runner, [{ hook, event: "tool.execute.before" }]));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `Object.defineProperty(process, "execPath", { value: ${JSON.stringify(path.join(root, "embedded-client"))} });`,
      `const { CanonfigPlugin } = await import(${JSON.stringify(pathToFileURL(plugin).href)});`,
      'await (await CanonfigPlugin())["tool.execute.before"]({ tool: "bash" }, { args: { command: "git push" } });',
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 10_000 });

    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(await readFile(path.join(folder, "hook-hit"), "utf8"))).toMatchObject({ cwd: root, target: "opencode" });
  });

  it("honors the failure policy at the OpenCode runner boundary without ignoring denials", async () => {
    const { root, folder, runner, hook } = await folderWithRunner();
    const slow = path.join(root, "slow.mjs");
    await writeFile(slow, 'console.error("private output"); setTimeout(() => {}, 10000);');
    const check = { ...hook, matcher: { capabilities: [], tools: [] }, timeoutMs: 2000, onFailure: "ignore" as const };
    const deny = { ...check, id: "deny", run: ["node", "-e", 'console.error("Policy refusal"); process.exit(2)'] };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([check, deny]));
    const missing = path.join(root, "missing.mjs");
    const cases = [
      [runner, check], [runner, deny], [runner + "\0", check],
      [missing, check], [missing, { ...check, onFailure: "warn" }], [missing, { ...check, onFailure: "block" }],
      [slow, { ...check, timeoutMs: 100 }], [slow, { ...check, timeoutMs: 100, onFailure: "block" }],
    ] as const;
    const plugins = await Promise.all(cases.map(async ([file, entry], index) => {
      const plugin = path.join(root, `plugin-${index}.mjs`);
      await writeFile(plugin, openCodePluginSource("opencode", file, [{ hook: entry, event: "tool.execute.before" }]));
      return pathToFileURL(plugin).href;
    }));
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `const plugins = ${JSON.stringify(plugins)};`,
      "console.log(JSON.stringify(await Promise.all(plugins.map(async (url) => {",
      "  const handlers = await (await import(url)).CanonfigPlugin();",
      '  return handlers["tool.execute.before"]({ tool: "read" }, { args: { path: "private input" } })',
      '    .then(() => "allowed", (error) => error.message);',
      "}))));",
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 15_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual([
      "allowed", "Policy refusal", "allowed", "allowed", "allowed", "Canonfig hook guard-shell runner failed",
      "allowed", "Canonfig hook guard-shell runner timed out",
    ]);
    expect(child.stderr.trim()).toBe("Canonfig hook guard-shell runner failed");
    expect(JSON.parse(await readFile(path.join(folder, "hook-hit"), "utf8"))).toMatchObject({ target: "opencode" });
  });

  it("adds OpenCode advice for the submitted message without running the hook again", async () => {
    const { root, folder, runner } = await folderWithRunner();
    const worktree = path.join(root, "worktree");
    const plugin = path.join(root, "canonfig-prompt.mjs");
    await mkdir(worktree);
    const rank = {
      ...promptHook,
      run: [process.execPath, "-e", [
        'const fs = require("node:fs");',
        'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
        'fs.appendFileSync("prompts", input.prompt + "\\n");',
        'console.log(JSON.stringify({ additionalContext: "Use release-notes." }));',
      ].join("\n")],
    };
    const projection = project("opencode", model({ hooks: [rank] }), { ...runtime, hookRunner: runner });
    await writeFile(plugin, fileText(projection, "prompt-plugin"));
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([rank]));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `import plugin from ${JSON.stringify(pathToFileURL(plugin).href)};`,
      "const hooks = new Map();",
      `await plugin.setup({ session: { hook: (name, callback) => hooks.set(name, callback) }, location: { directory: ${JSON.stringify(worktree)} } });`,
      'const prompt = { text: "Draft release notes." };',
      'await hooks.get("prompt")({ sessionID: "one", messageID: "turn-one", prompt });',
      'const context = async (id) => { const system = []; await hooks.get("context")({ messages: [{ role: "user", id }], system }); return system; };',
      'const first = await context("turn-one");',
      'first[0].text = "Changed by another plugin.";',
      'console.log(JSON.stringify({ prompt, turns: [first, await context("turn-one"), await context("other-turn")] }));',
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      prompt: { text: "Draft release notes." },
      turns: [[{ type: "text", text: "Changed by another plugin." }], [{ type: "text", text: "Use release-notes." }], []],
    });
    expect(await readFile(path.join(worktree, "prompts"), "utf8")).toBe("Draft release notes.\n");
  });

  it.each([
    ["codex", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Wake context." } }],
    ["claude-code", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Wake context." } }],
    ["factory-droid", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Wake context." } }],
    ["devin", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Wake context." } }],
    ["kimi", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Wake context." } }],
    ["qwen", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Wake context." } }],
    ["antigravity", { injectSteps: [{ systemMessage: { systemMessage: "Wake context." } }] }],
    ["copilot-cli", { additionalContext: "Wake context." }],
    ["opencode", { additionalContext: "Wake context." }],
    ["kilo", { additionalContext: "Wake context." }],
  ] as const)("returns native session_start guidance for %s", async (target, expected) => {
    const { folder, runner } = await folderWithRunner();
    const hook: Hook = {
      ...promptHook,
      id: "wake",
      event: "session_start",
      run: [process.execPath, "-e", 'console.log(JSON.stringify({ additionalContext: "Wake context." }));'],
    };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", target, "--event", hook.event], {
      input: JSON.stringify({ session_id: "s1" }), encoding: "utf8", timeout: 10_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(expected);
  });

  it.each([
    ["codex", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["claude-code", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["grok-build", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["factory-droid", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["devin", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["qwen", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["zcode", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Re-read AGENTS.md." } }],
    ["cursor", { additional_context: "Re-read AGENTS.md." }],
    ["copilot-cli", { additionalContext: "Re-read AGENTS.md." }],
    ["pi", { additionalContext: "Re-read AGENTS.md." }],
    ["opencode", { additionalContext: "Re-read AGENTS.md." }],
  ] as const)("returns native after_tool context for %s", async (target, expected) => {
    const { folder, runner } = await folderWithRunner();
    const hook: Hook = {
      ...promptHook,
      id: "remind",
      event: "after_tool",
      run: [process.execPath, "-e", 'console.log(JSON.stringify({ additionalContext: "Re-read AGENTS.md." }));'],
    };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", target, "--event", hook.event], {
      input: JSON.stringify({ tool_name: "bash" }), encoding: "utf8", timeout: 10_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(expected);
  });

  it.each([
    ["kimi", "after_tool"],
    ["antigravity", "after_tool"],
    ["hermes", "after_tool"],
    ["grok-build", "prompt_submit"],
    ["factory-droid", "before_tool"],
    ["claude-code", "stop"],
  ] as const)("drops %s %s context with a warning instead of showing it", async (target, event) => {
    const { folder, runner } = await folderWithRunner();
    const hook: Hook = { ...promptHook, id: "remind", event, run: [process.execPath, "-e", 'console.log(JSON.stringify({ additionalContext: "Re-read AGENTS.md." }));'] };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", target, "--event", event], {
      input: JSON.stringify({ tool_name: "bash", invocationNum: 0 }), encoding: "utf8", timeout: 10_000,
    });
    expect({ status: child.status, stdout: child.stdout, stderr: child.stderr.trim() }).toEqual({
      status: 0, stdout: "", stderr: `${target} has no way to add hook context on ${event}, so the additionalContext from hook remind was dropped.`,
    });
  });

  it.each([
    ["claude-code", "stop", 2, "", "Run the tests first."],
    ["codex", "subagent_stop", 2, "", "Run the tests first."],
    ["copilot-cli", "stop", 0, { decision: "block", reason: "Run the tests first." }, ""],
    ["copilot-cli", "subagent_stop", 0, { decision: "block", reason: "Run the tests first." }, ""],
    ["devin", "stop", 0, { decision: "block", reason: "Run the tests first." }, ""],
    ["zcode", "stop", 0, { decision: "block", reason: "Run the tests first." }, ""],
    ["antigravity", "stop", 0, { decision: "continue", reason: "Run the tests first." }, ""],
    ["cursor", "stop", 0, { followup_message: "Run the tests first." }, ""],
    ["cursor", "subagent_stop", 0, { followup_message: "Run the tests first." }, ""],
  ] as const)("keeps %s going when a %s hook denies the stop", async (target, event, status, stdout, stderr) => {
    const { folder, runner } = await folderWithRunner();
    const hook: Hook = { ...promptHook, id: "not-done", event, run: [process.execPath, "-e", 'console.log(JSON.stringify({ decision: "deny", reason: "Run the tests first." }));'] };
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    const child = spawnSync(process.execPath, [runner, "--hook", hook.id, "--target", target, "--event", event], {
      input: "{}", encoding: "utf8", timeout: 10_000,
    });
    expect({ status: child.status, stdout: child.stdout.trim() ? JSON.parse(child.stdout) : "", stderr: child.stderr.trim() })
      .toEqual({ status, stdout, stderr });
  });

  it("adds after_tool context to the tool result in Pi, Oh My Pi and OpenCode plugins", async () => {
    const { root, folder, runner } = await folderWithRunner();
    const remind: Hook = {
      ...promptHook,
      id: "remind",
      event: "after_tool",
      run: [process.execPath, "-e", 'console.log(JSON.stringify({ additionalContext: "Re-read AGENTS.md." }));'],
    };
    const guard: Hook = { ...remind, id: "guard", event: "before_tool" };
    const hooks = [remind, guard];
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson(hooks));
    const local = { ...runtime, hookRunner: runner };
    const files = {
      pi: path.join(root, "pi.ts"),
      omp: path.join(root, "omp.ts"),
      v1: path.join(root, "opencode-v1.ts"),
      v2: path.join(root, "opencode-v2.mjs"),
    };
    await writeFile(files.pi, fileText(project("pi", model({ hooks }), local), "extension"));
    await writeFile(files.omp, fileText(project("oh-my-pi", model({ hooks }), local), "extension"));
    await writeFile(files.v1, fileText(project("opencode", model({ hooks }), local), "plugin"));
    await writeFile(files.v2, fileText(project("opencode", model({ hooks }), local), "prompt-plugin"));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `const { default: pi } = await import(${JSON.stringify(pathToFileURL(files.pi).href)});`,
      `const { default: omp } = await import(${JSON.stringify(pathToFileURL(files.omp).href)});`,
      `const { CanonfigPlugin } = await import(${JSON.stringify(pathToFileURL(files.v1).href)});`,
      `const { default: v2 } = await import(${JSON.stringify(pathToFileURL(files.v2).href)});`,
      "const piH = new Map(); pi({ on: (name, fn) => piH.set(name, fn) });",
      "const ompH = new Map(); omp({ on: (name, fn) => ompH.set(name, fn) });",
      "const v1 = await CanonfigPlugin();",
      "const v1Output = { title: \"bash\", output: \"ok\", metadata: {} };",
      "await v1[\"tool.execute.after\"]({ tool: \"bash\", sessionID: \"s\", callID: \"c\", args: {} }, v1Output);",
      "const toolHooks = new Map();",
      `await v2.setup({ tool: { hook: (name, fn) => toolHooks.set(name, fn) }, location: { directory: ${JSON.stringify(root)} } });`,
      "const done = { tool: \"bash\", input: {}, sessionID: \"s\", status: \"completed\", result: { content: [{ type: \"text\", text: \"ok\" }] } };",
      "await toolHooks.get(\"execute.after\")(done);",
      "console.log(JSON.stringify({",
      "  pi: await piH.get(\"tool_result\")({ toolName: \"bash\", content: [{ type: \"text\", text: \"ok\" }], structuredContent: { ok: true }, isError: false }),",
      "  piBefore: await piH.get(\"tool_call\")({ toolName: \"bash\", input: {} }) ?? null,",
      "  omp: await ompH.get(\"tool_result\")({ toolName: \"bash\", content: [], isError: false }),",
      "  ompBefore: await ompH.get(\"tool_call\")({ toolName: \"bash\", input: {} }),",
      "  v1: v1Output.output,",
      "  v2: done.result.content,",
      "}));",
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      pi: { content: [{ type: "text", text: "ok" }, { type: "text", text: "Re-read AGENTS.md." }], structuredContent: { ok: true } },
      piBefore: null,
      omp: { additionalContext: "Re-read AGENTS.md." },
      ompBefore: { additionalContext: "Re-read AGENTS.md." },
      v1: "ok\n\nRe-read AGENTS.md.",
      v2: [{ type: "text", text: "ok" }, { type: "text", text: "Re-read AGENTS.md." }],
    });
    expect(child.stderr).toContain("pi has no way to add hook context on before_tool");
  });

  it("handles Amp stop continuation, Pi compaction cancel, and Oh My Pi stop/subagent blocks", async () => {
    const { root, folder, runner } = await folderWithRunner();
    const deny = (id: string, event: HookEvent, reason: string): Hook => ({
      ...promptHook,
      id,
      event,
      onFailure: "block",
      run: [process.execPath, "-e", `console.error(${JSON.stringify(reason)}); process.exit(2);`],
    });
    const recordCompact: Hook = {
      ...promptHook,
      id: "after-compact",
      event: "after_compact",
      run: [process.execPath, "-e", 'require("node:fs").appendFileSync("hits", process.env.CANONFIG_TARGET + ":" + process.env.CANONFIG_EVENT + "\\n");'],
    };
    const hooks: Array<Hook> = [
      deny("stop-check", "stop", "Keep going."),
      deny("compact-guard", "before_compact", "Skip compact."),
      deny("spawn-guard", "subagent_start", "No spawn."),
      recordCompact,
    ];
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson(hooks));
    const local = { ...runtime, hookRunner: runner };
    const files = {
      amp: path.join(root, "amp-stop.ts"),
      pi: path.join(root, "pi-hooks.ts"),
      omp: path.join(root, "omp-hooks.ts"),
    };
    await writeFile(files.amp, fileText(project("amp", model({ hooks }), local), "plugin"));
    await writeFile(files.pi, fileText(project("pi", model({ hooks }), local), "extension"));
    await writeFile(files.omp, fileText(project("oh-my-pi", model({ hooks }), local), "extension"));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `const { default: amp } = await import(${JSON.stringify(pathToFileURL(files.amp).href)});`,
      `const { default: pi } = await import(${JSON.stringify(pathToFileURL(files.pi).href)});`,
      `const { default: omp } = await import(${JSON.stringify(pathToFileURL(files.omp).href)});`,
      "const ampH = new Map(); amp({ on: (name, fn) => ampH.set(name, fn) });",
      "const piH = new Map(); pi({ on: (name, fn) => piH.set(name, fn) });",
      "const ompH = new Map(); omp({ on: (name, fn) => ompH.set(name, fn) });",
      "await piH.get(\"session_compact\")({ fromExtension: false });",
      "await ompH.get(\"session_compact\")({ fromExtension: false });",
      "console.log(JSON.stringify({",
      "  ampStop: await ampH.get(\"agent.end\")({ status: \"done\" }),",
      "  piCompact: await piH.get(\"session_before_compact\")({}),",
      "  ompStop: await ompH.get(\"session_stop\")({}),",
      "  ompSpawn: await ompH.get(\"before_subagent_spawn\")({ agent: \"explore\" }),",
      "}));",
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      ampStop: { action: "continue", userMessage: "Keep going." },
      piCompact: { cancel: true },
      ompStop: { decision: "block", reason: "Keep going." },
      ompSpawn: { block: true, reason: "No spawn." },
    });
    expect(await readFile(path.join(root, "hits"), "utf8")).toBe("pi:after_compact\noh-my-pi:after_compact\n");
  });

  it("runs all 12 lifecycle events in OpenCode v1/Kilo and OpenCode v2 plugins with child session isolation", async () => {
    const { root, folder, runner } = await folderWithRunner();
    const worktree = path.join(root, "worktree");
    await mkdir(worktree);
    const recorder = path.join(folder, "hooks", "record-all.mjs");
    await writeFile(recorder, [
      'import { appendFileSync, readFileSync } from "node:fs";',
      'const input = JSON.parse(readFileSync(0, "utf8"));',
      'appendFileSync("events.log", JSON.stringify({ target: input.target, event: input.event, session: input.raw?.session_id ?? input.raw?.sessionID ?? null, tool: input.toolName }) + "\\n");',
      'if (input.event === "session_start") console.log(JSON.stringify({ additionalContext: "Session wake." }));',
      'if (input.event === "prompt_submit") console.log(JSON.stringify({ additionalContext: "Prompt tip." }));',
      "",
    ].join("\n"));
    const allHooks: Array<Hook> = HOOK_EVENTS.map((event) => ({
      ...promptHook,
      id: `all-${event}`,
      event,
      run: [process.execPath, recorder],
    }));
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson(allHooks));
    const local = { ...runtime, hookRunner: runner };
    const ocProjection = project("opencode", model({ hooks: allHooks }), local);
    const v1Plugin = path.join(root, "canonfig-v1.mjs");
    const v2Plugin = path.join(root, "canonfig-v2.mjs");
    await writeFile(v1Plugin, fileText(ocProjection, "plugin"));
    await writeFile(v2Plugin, fileText(ocProjection, "prompt-plugin"));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `const { CanonfigPlugin } = await import(${JSON.stringify(pathToFileURL(v1Plugin).href)});`,
      `const { default: v2 } = await import(${JSON.stringify(pathToFileURL(v2Plugin).href)});`,
      "const v1 = await CanonfigPlugin();",
      "await v1.event({ event: { type: \"session.created\", properties: { info: { id: \"root-1\" } } } });",
      "await v1.event({ event: { type: \"session.created\", properties: { info: { id: \"sub-1\", parentID: \"root-1\" } } } });",
      "await v1[\"chat.message\"]({ sessionID: \"root-1\", messageID: \"m1\" }, { parts: [{ type: \"text\", text: \"Hi\" }] });",
      "const v1Sys = { system: [] }; await v1[\"experimental.chat.system.transform\"]({ sessionID: \"root-1\" }, v1Sys);",
      "await v1[\"chat.params\"]({ sessionID: \"root-1\" }, {});",
      "await v1[\"tool.execute.before\"]({ tool: \"bash\", sessionID: \"root-1\" }, { args: {} });",
      "await v1[\"tool.execute.after\"]({ tool: \"bash\", sessionID: \"root-1\" }, { output: \"ok\" });",
      "await v1[\"experimental.session.compacting\"]({ sessionID: \"root-1\" }, { context: [] });",
      "await v1.event({ event: { type: \"session.compacted\", properties: { sessionID: \"root-1\" } } });",
      "await v1.event({ event: { type: \"session.idle\", properties: { sessionID: \"sub-1\" } } });",
      "await v1.event({ event: { type: \"session.idle\", properties: { sessionID: \"root-1\" } } });",
      "await v1.event({ event: { type: \"session.deleted\", properties: { info: { id: \"sub-1\", parentID: \"root-1\" } } } });",
      "await v1.event({ event: { type: \"session.deleted\", properties: { info: { id: \"root-1\" } } } });",
      "const v1SysAfter = { system: [] }; await v1[\"experimental.chat.system.transform\"]({ sessionID: \"root-1\" }, v1SysAfter);",
      "",
      "const toolHooks = new Map(); const sessHooks = new Map();",
      "let aborted = false;",
      "const queue = [",
      "  { type: \"session.created\", sessionID: \"v2-root\" },",
      "  { type: \"session.created\", sessionID: \"v2-sub\", parentID: \"v2-root\" },",
      "  { type: \"session.compaction.ended\", sessionID: \"v2-root\" },",
      "  { type: \"session.execution.succeeded\", sessionID: \"v2-sub\" },",
      "  { type: \"session.execution.succeeded\", sessionID: \"v2-root\" },",
      "  { type: \"session.deleted\", sessionID: \"v2-sub\" },",
      "];",
      "let doneEvents; const eventsReady = new Promise((resolve) => { doneEvents = resolve; });",
      "const cleanup = await v2.setup({",
      "  tool: { hook: (name, fn) => toolHooks.set(name, fn) },",
      "  session: { hook: (name, fn) => sessHooks.set(name, fn) },",
      "  event: { subscribe: ({ signal }) => ({ async *[Symbol.asyncIterator]() { signal.addEventListener(\"abort\", () => { aborted = true; }); for (const item of queue) yield item; doneEvents(); } }) },",
      `  location: { directory: ${JSON.stringify(worktree)} },`,
      "});",
      "await eventsReady;",
      "await sessHooks.get(\"prompt\")({ sessionID: \"v2-root\", messageID: \"m2\", prompt: { text: \"Hi v2\" } });",
      "const v2Sys = []; await sessHooks.get(\"context\")({ sessionID: \"v2-root\", messages: [{ role: \"user\", id: \"m2\" }], system: v2Sys });",
      "await toolHooks.get(\"execute.before\")({ tool: \"bash\", sessionID: \"v2-root\", input: {} });",
      "await toolHooks.get(\"execute.after\")({ tool: \"bash\", sessionID: \"v2-root\", input: {} });",
      "await sessHooks.get(\"compaction\")({ sessionID: \"v2-root\" });",
      "cleanup();",
      "console.log(JSON.stringify({ v1Sys: v1Sys.system, v1SysAfter: v1SysAfter.system, v2Sys, aborted }));",
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 25_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      v1Sys: ["Session wake.", "Prompt tip."],
      v1SysAfter: [],
      v2Sys: [{ type: "text", text: "Session wake." }, { type: "text", text: "Prompt tip." }],
      aborted: true,
    });
    const v1Events = (await readFile(path.join(root, "events.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(v1Events.map((entry: { event: string; session: string | null }) => `${entry.event}@${entry.session}`)).toEqual([
      "session_start@root-1",
      "subagent_start@sub-1",
      "prompt_submit@root-1",
      "before_agent@root-1",
      "before_tool@root-1",
      "after_tool@root-1",
      "before_compact@root-1",
      "after_compact@root-1",
      "subagent_stop@sub-1",
      "after_agent@root-1",
      "stop@root-1",
      "session_end@root-1",
    ]);
    const v2Events = (await readFile(path.join(worktree, "events.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const v2Labels = v2Events.map((entry: { event: string; session: string | null }) => `${entry.event}@${entry.session}`);
    expect([...v2Labels].toSorted()).toEqual([
      "after_agent@v2-root",
      "after_compact@v2-root",
      "after_tool@v2-root",
      "before_agent@v2-root",
      "before_compact@v2-root",
      "before_tool@v2-root",
      "prompt_submit@v2-root",
      "session_start@v2-root",
      "stop@v2-root",
      "subagent_start@v2-sub",
      "subagent_stop@v2-sub",
    ]);
    expect(v2Labels.indexOf("after_agent@v2-root")).toBeLessThan(v2Labels.indexOf("stop@v2-root"));
  });

  it("awaits in-flight session_start advice across concurrent sessions and retains lifecycle state past 128 sessions", async () => {
    const { root, folder, runner } = await folderWithRunner();
    const slowWake: Hook = {
      ...promptHook,
      id: "slow-wake",
      event: "session_start",
      run: [process.execPath, "-e", 'const fs = require("node:fs"); const input = JSON.parse(fs.readFileSync(0, "utf8")); const id = input.raw.session_id; const done = () => { fs.appendFileSync("wake-done.log", id + "\\n"); console.log(JSON.stringify({ additionalContext: "Wake " + id })); }; if (id === "v2-b") { done(); } else { const gate = "release-" + id; const deadline = Date.now() + 5000; const wait = () => { if (fs.existsSync(gate) || Date.now() >= deadline) done(); else setTimeout(wait, 15); }; wait(); }'],
    };
    const recordEvent = (event: HookEvent): Hook => ({
      ...promptHook,
      id: `rec-${event}`,
      event,
      run: [process.execPath, "-e", 'const input = JSON.parse(require("node:fs").readFileSync(0, "utf8")); require("node:fs").appendFileSync("lifecycle.log", input.event + "@" + input.raw.session_id + "\\n");'],
    });
    const gatedSubStart: Hook = {
      ...promptHook,
      id: "gated-sub-start",
      event: "subagent_start",
      run: [process.execPath, "-e", 'const fs = require("node:fs"); const input = JSON.parse(fs.readFileSync(0, "utf8")); const id = input.raw.session_id; const done = () => { fs.appendFileSync("lifecycle.log", "subagent_start@" + id + "\\n"); }; if (id !== "v2-sub") { done(); } else { const deadline = Date.now() + 5000; const wait = () => { if (fs.existsSync("release-sub") || Date.now() >= deadline) done(); else setTimeout(wait, 15); }; wait(); }'],
    };
    const v1Hooks: Array<Hook> = [slowWake, recordEvent("stop"), recordEvent("subagent_stop"), recordEvent("session_end")];
    const v2Hooks: Array<Hook> = [...v1Hooks, gatedSubStart];
    await writeFile(path.join(folder, ".runtime", "hooks.json"), hookRegistryJson(v2Hooks));
    const local = { ...runtime, hookRunner: runner };
    const v1Plugin = path.join(root, "v1-race.mjs");
    const v2Plugin = path.join(root, "v2-race.mjs");
    await writeFile(v1Plugin, fileText(project("opencode", model({ hooks: v1Hooks }), local), "plugin"));
    await writeFile(v2Plugin, fileText(project("opencode", model({ hooks: v2Hooks }), local), "prompt-plugin"));

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      `const { CanonfigPlugin } = await import(${JSON.stringify(pathToFileURL(v1Plugin).href)});`,
      `const { default: v2 } = await import(${JSON.stringify(pathToFileURL(v2Plugin).href)});`,
      "const v1 = await CanonfigPlugin();",
      "const fs = await import(\"node:fs\");",
      // Fire session.created WITHOUT awaiting it, then immediately request system prompt.
      "const v1Create = v1.event({ event: { type: \"session.created\", properties: { info: { id: \"r0\" } } } });",
      "const v1Sys = { system: [] }; const v1Wait = v1[\"experimental.chat.system.transform\"]({ sessionID: \"r0\" }, v1Sys);",
      "fs.writeFileSync(\"release-r0\", \"ok\");",
      "await v1Wait; await v1Create;",
      // Create 135 child sessions without deleting them; child c0 must stay routed as a child.
      "for (let i = 0; i < 135; i++) await v1.event({ event: { type: \"session.created\", properties: { info: { id: `c${i}`, parentID: \"r0\" } } } });",
      "fs.writeFileSync(\"lifecycle.log\", \"\");",
      "await v1.event({ event: { type: \"session.idle\", properties: { sessionID: \"c0\" } } });",
      "await v1.event({ event: { type: \"session.deleted\", properties: { info: { id: \"c0\", parentID: \"r0\" } } } });",
      // OpenCode v2: yield v2-a (gated), v2-sub start + immediate completion (gated start), and v2-b (immediate).
      // v2-b must resolve while v2-a is still pending, and v2-sub stop must wait until v2-sub start finishes.
      "const sessHooks = new Map();",
      "let yielded; const started = new Promise((resolve) => { yielded = resolve; });",
      "const cleanup = await v2.setup({",
      "  session: { hook: (name, fn) => sessHooks.set(name, fn) },",
      "  event: { subscribe: () => ({ async *[Symbol.asyncIterator]() { yield { type: \"session.created\", sessionID: \"v2-a\" }; yield { type: \"session.created\", sessionID: \"v2-sub\", parentID: \"v2-a\" }; yield { type: \"session.execution.succeeded\", sessionID: \"v2-sub\" }; yield { type: \"session.created\", sessionID: \"v2-b\" }; yielded(); } }) },",
      `  location: { directory: ${JSON.stringify(root)} },`,
      "});",
      "await started;",
      "const v2SysB = []; await sessHooks.get(\"context\")({ sessionID: \"v2-b\", messages: [], system: v2SysB });",
      "const aDoneWhenBResolved = fs.existsSync(\"wake-done.log\") && fs.readFileSync(\"wake-done.log\", \"utf8\").includes(\"v2-a\");",
      "const subStoppedEarly = fs.readFileSync(\"lifecycle.log\", \"utf8\").includes(\"subagent_stop@v2-sub\");",
      "const v2SysA = []; const v2WaitA = sessHooks.get(\"context\")({ sessionID: \"v2-a\", messages: [], system: v2SysA });",
      "fs.writeFileSync(\"release-v2-a\", \"ok\");",
      "fs.writeFileSync(\"release-sub\", \"ok\");",
      "await v2WaitA;",
      "cleanup();",
      "console.log(JSON.stringify({ v1Sys: v1Sys.system, v2SysB, aDoneWhenBResolved, subStoppedEarly, v2SysA }));",
    ].join("\n")], { cwd: root, encoding: "utf8", timeout: 25_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      v1Sys: ["Wake r0"],
      v2SysB: [{ type: "text", text: "Wake v2-b" }],
      aDoneWhenBResolved: false,
      subStoppedEarly: false,
      v2SysA: [{ type: "text", text: "Wake v2-a" }],
    });
    expect(await readFile(path.join(root, "lifecycle.log"), "utf8")).toBe("subagent_stop@c0\nsubagent_start@v2-sub\nsubagent_stop@v2-sub\n");
  });
});
