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
import { parseMarkdownDocument } from "../src/projection/frontmatter.ts";
import type {
  HarnessProjection,
  ProjectionRuntime,
  RootContext,
  SurfaceContent,
} from "../src/projection/harness.ts";
import type { CanonicalModel, Hook, McpServer, TargetId } from "../src/projection/model.ts";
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

  it("leaves failed and non-prompt advice out of model context while preserving message output", async () => {
    const { folder, runner } = await folderWithRunner();
    const hooks: Hook[] = [
      { ...promptHook, run: ["node", "-e", `${promptHook.run[2]}; process.exitCode = 1`] },
      { ...promptHook, id: "legacy", event: "before_tool", run: ["node", "-e", 'console.log(JSON.stringify({ additionalContext: "ignored", message: "tool note" }))'] },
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
      { status: 0, stdout: "tool note", stderr: "" },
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
      "const piHandlers = new Map(); const piSent = [];",
      "pi({ on: (name, handler) => piHandlers.set(name, handler), sendMessage: (message, options) => piSent.push({ message, options }) });",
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
      "  piSent, calls, kiloTurn, kiloAfterSynthetic: await system(\"one\"), kiloBlocked,",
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
      piSent: [
        { message: { customType: "canonfig", content: "Advice for Queued.", display: false }, options: { deliverAs: "followUp" } },
        { message: { customType: "canonfig", content: "Advice for Steered.", display: false }, options: { deliverAs: "steer" } },
      ],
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
});
