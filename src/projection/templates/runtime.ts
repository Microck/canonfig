import { CLAUDE_EVENTS, type NativeHook } from "../adapters/shared-hooks.ts";
import { trimMarkdownBody } from "../frontmatter.ts";
import type { AgentDocument, Hook, HookEvent, TargetId } from "../model.ts";

/**
 * Generated runtime files. The hook runner lives at
 * `~/.canonfig/.runtime/hook-runner.<version>.mjs` beside its versioned registry;
 * harness hook configs and plugins call it by absolute path.
 */

/** Amp plugin events: https://ampcode.com/docs/plugin-api */
export const AMP_PLUGIN_EVENTS: ReadonlyMap<HookEvent, string> = new Map([
  ["before_tool", "tool.call"],
  ["after_tool", "tool.result"],
  ["session_start", "session.start"],
  ["prompt_submit", "agent.start"],
  ["before_agent", "agent.start"],
  ["after_agent", "agent.end"],
  ["stop", "agent.end"],
]);

/** Pi extension events: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md */
export const PI_PLUGIN_EVENTS: ReadonlyMap<HookEvent, string> = new Map([
  ["before_tool", "tool_call"],
  ["after_tool", "tool_result"],
  ["session_start", "session_start"],
  ["session_end", "session_shutdown"],
  ["prompt_submit", "before_agent_start"],
  ["before_agent", "before_agent_start"],
  ["after_agent", "agent_end"],
  ["before_compact", "session_before_compact"],
  ["after_compact", "session_compact"],
  ["stop", "agent_end"],
]);

/** Oh My Pi extension events, extending Pi with native stop and subagent spawn hooks. */
export const OMP_PLUGIN_EVENTS: ReadonlyMap<HookEvent, string> = new Map([
  ...PI_PLUGIN_EVENTS,
  ["stop", "session_stop"],
  ["subagent_start", "before_subagent_spawn"],
]);

/** OpenCode v1 and Kilo plugin hooks and event-bus mappings. */
export const OPENCODE_PLUGIN_EVENTS: ReadonlyMap<HookEvent, string> = new Map([
  ["session_start", "session.created"],
  ["session_end", "session.deleted"],
  ["prompt_submit", "chat.message"],
  ["before_agent", "chat.params"],
  ["after_agent", "session.idle"],
  ["before_tool", "tool.execute.before"],
  ["after_tool", "tool.execute.after"],
  ["before_compact", "experimental.session.compacting"],
  ["after_compact", "session.compacted"],
  ["stop", "session.idle"],
  ["subagent_start", "subagent.created"],
  ["subagent_stop", "subagent.idle"],
]);

/** Kilo keeps the OpenCode v1 plugin API. */
export const KILO_PLUGIN_EVENTS = OPENCODE_PLUGIN_EVENTS;

/**
 * Canonical events on which a hook's `additionalContext` reaches the model,
 * per harness, from each harness's own hook docs or source. The runner writes
 * the native shape for these and drops context, with a warning on stderr,
 * everywhere else. Stop events are left out on purpose: a hook keeps the agent
 * going by denying the stop with a `reason`, which every stop event that can
 * resume the agent takes (Pi, OpenCode, Kilo and Hermes only observe a stop).
 *
 * Left out because the harness has no context channel there:
 * Kimi, Antigravity and Amp `after_tool` can only replace the whole tool
 * result; Hermes `post_tool_call` and `on_session_start` ignore hook output;
 * Grok Build reads only tool-event context; Factory and Devin read
 * `PreToolUse` context nowhere.
 */
export const HOOK_CONTEXT_EVENTS = {
  "codex": ["session_start", "prompt_submit", "before_tool", "after_tool", "subagent_start"],
  "claude-code": ["session_start", "prompt_submit", "before_tool", "after_tool", "subagent_start"],
  "qwen": ["session_start", "prompt_submit", "before_tool", "after_tool", "subagent_start"],
  "zcode": ["session_start", "prompt_submit", "before_tool", "after_tool"],
  "grok-build": ["before_tool", "after_tool"],
  "factory-droid": ["session_start", "prompt_submit", "after_tool"],
  "devin": ["session_start", "prompt_submit", "after_tool"],
  "kimi": ["session_start", "prompt_submit"],
  "cursor": ["session_start", "after_tool"],
  "copilot-cli": ["session_start", "prompt_submit", "after_tool", "subagent_start"],
  "antigravity": ["session_start", "prompt_submit", "before_agent", "after_agent"],
  "hermes": ["prompt_submit"],
  "amp": ["prompt_submit"],
  "pi": ["prompt_submit", "after_tool"],
  "oh-my-pi": ["prompt_submit", "before_tool", "after_tool"],
  "opencode": ["session_start", "prompt_submit", "after_tool"],
  "kilo": ["session_start", "prompt_submit", "after_tool"],
} as const satisfies Record<TargetId, ReadonlyArray<HookEvent>>;

export function hookRegistryJson(hooks: ReadonlyArray<Hook>): string {
  return `${JSON.stringify({ version: 1, hooks }, null, 2)}\n`;
}

/**
 * The hook runner. It reads `hooks.json` next to itself, applies the hook's
 * canonical matcher to the harness payload, and runs the hook in the
 * harness's working directory with `CANONFIG_ROOT` set to the folder.
 *
 * Prompt hooks: Antigravity names the prompt `lastUserInput` and Hermes
 * `extra.user_message`; other harnesses and Canonfig's plugins send `prompt`.
 * Antigravity has no prompt event. Its PreInvocation runs before every model
 * call of a turn and restarts `invocationNum` at 0 for each user prompt, so a
 * prompt hook runs on the first call only. Antigravity's PreInvocation and
 * Hermes's pre_llm_call ignore exit code 2, so blocks on those events are
 * written as the stdout JSON they honor. A denied `stop` or `subagent_stop`
 * keeps the agent going with `reason`: exit code 2 does that for Claude-style
 * harnesses, and Copilot, Devin, ZCode, Antigravity and Cursor get their own
 * continuation JSON. Hermes's stop event (`post_llm_call`) only observes, so
 * a block there cannot resume the agent. A hook's `additionalContext` is written in the shape each
 * harness adds to the model's context on the events in `HOOK_CONTEXT_EVENTS`;
 * the generated plugins (`pluginTargets`) read plain JSON and translate it.
 *
 * Comments here stay out of the template: it ships as text in the package,
 * which has a size budget (tools/release/validate-release.ts).
 */
export function hookRunnerSource(registryFile: string): string {
  return `#!/usr/bin/env node
// Generated by Canonfig. Edit hooks in ~/.canonfig/canonfig.jsonc instead.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
const folder = path.dirname(runtimeDir);
const args = process.argv.slice(2);
const arg = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const hookId = arg("--hook");
const target = arg("--target") || "unknown";
const event = arg("--event") || "unknown";
const pluginTargets = new Set(["amp", "pi", "oh-my-pi", "kilo", "opencode"]);
const runnerFailure = pluginTargets.has(target) ? 1 : 2;
let registry;
try { registry = JSON.parse(fs.readFileSync(path.join(runtimeDir, ${JSON.stringify(registryFile)}), "utf8")); }
catch (error) { console.error("Cannot read Canonfig hook registry: " + error.message); process.exit(runnerFailure); }
const hooks = Array.isArray(registry?.hooks) ? registry.hooks : [];
const hook = hooks.find((candidate) => candidate.id === hookId);
if (!hook) process.exit(0);

let rawText = "";
try { rawText = fs.readFileSync(0, "utf8"); } catch { rawText = ""; }
let raw;
try { raw = rawText.trim() ? JSON.parse(rawText) : {}; } catch { raw = { raw: rawText }; }
const toolName = String(raw.tool_name ?? raw.toolName ?? raw.toolCall?.name ?? raw.tool ?? raw.name ?? raw.input?.tool ?? raw.input?.toolName ?? "");
const toolInput = raw.tool_input ?? raw.toolInput ?? raw.toolCall?.args ?? raw.toolArgs ?? raw.input ?? raw.args ?? {};
const prompt = event === "prompt_submit" ? raw.prompt ?? raw.lastUserInput ?? raw.extra?.user_message : undefined;
if (event === "prompt_submit" && target === "antigravity" && raw.invocationNum > 0) process.exit(0);
const serialized = JSON.stringify({ toolName, toolInput, raw });

const capabilityPatterns = {
  shell: /(bash|shell|terminal|execute|exec|command|run_command)/i,
  read: /(read|view|cat|glob|grep|search|list|find)/i,
  write: /(write|edit|patch|create|delete|move|replace)/i,
  search: /(grep|glob|search|find|list)/i,
  web: /(web|fetch|browser|http)/i,
  mcp: /(mcp|server)/i,
  subagent: /(task|agent|subagent)/i,
  test: /(test|spec|check|verify)/i,
  git: /(git|commit|branch|diff|push|pull)/i,
};
const matchesTool = !hook.matcher?.tools?.length || hook.matcher.tools.some((name) => {
  if (name === toolName) return true;
  try { return new RegExp(name).test(toolName); } catch { return false; }
});
const matchesCapability = !hook.matcher?.capabilities?.length || hook.matcher.capabilities.some((capability) => capabilityPatterns[capability]?.test(toolName));
let matchesInput = true;
if (hook.matcher?.inputRegex) {
  try { matchesInput = new RegExp(hook.matcher.inputRegex).test(serialized); }
  catch (error) { console.error(\`Invalid inputRegex for hook \${hook.id}: \${error.message}\`); process.exit(runnerFailure); }
}
if (!matchesTool || !matchesCapability || !matchesInput) process.exit(0);

const normalized = {
  version: 1,
  hookId: hook.id,
  target,
  event,
  cwd: process.cwd(),
  toolName,
  toolInput,
  ...(typeof prompt === "string" ? { prompt } : {}),
  raw,
};
const [command, ...commandArgs] = hook.run;
const result = spawnSync(command, commandArgs, {
  cwd: process.cwd(),
  env: {
    ...process.env,
    CANONFIG_ROOT: folder,
    CANONFIG_HOOK_ID: hook.id,
    CANONFIG_TARGET: target,
    CANONFIG_EVENT: event,
    CANONFIG_TOOL_NAME: toolName,
  },
  input: JSON.stringify(normalized),
  encoding: "utf8",
  timeout: hook.timeoutMs,
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
});

let output;
try { output = result.stdout?.trim() ? JSON.parse(result.stdout) : undefined; } catch { output = undefined; }
const outputReason = output?.reason !== undefined && output?.reason !== null && String(output.reason).trim() ? String(output.reason) : "";
const reason = outputReason || result.stderr?.trim() || result.error?.message || \`Canonfig hook \${hook.id} failed\`;
const denied = result.status === 2 || output?.decision === "deny" || output?.permission === "deny" || output?.block === true;
const failed = result.error || result.status === null || (result.status !== 0 && result.status !== 2);
const modelEvent = event === "prompt_submit" || event === "before_agent";
const stopEvent = event === "stop" || event === "subagent_stop";
const deny = (response) => { console.log(JSON.stringify(response)); process.exit(0); };
if (denied || (failed && hook.onFailure === "block")) {
  if (target === "copilot-cli" && event === "before_tool") deny({ permissionDecision: "deny", permissionDecisionReason: reason });
  if (target === "antigravity" && event === "before_tool") deny({ decision: "deny", reason });
  if (target === "cursor" && event === "before_tool") deny({ permission: "deny", user_message: reason, agent_message: reason });
  if (modelEvent && target === "antigravity") deny({ injectSteps: [{ errorMessage: { userMessage: reason } }], terminationBehavior: "terminate" });
  if (modelEvent && target === "hermes") deny({ decision: "block", reason });
  if (stopEvent && (target === "copilot-cli" || target === "devin" || target === "zcode")) deny({ decision: "block", reason });
  if (stopEvent && target === "antigravity") deny({ decision: "continue", reason });
  if (stopEvent && target === "cursor") deny({ followup_message: reason });
  console.error(reason);
  process.exit(2);
}
if (failed && hook.onFailure === "warn") console.error(reason);

const contextEvent = (${JSON.stringify(HOOK_CONTEXT_EVENTS)}[target] ?? []).includes(event);
const additionalContext = failed ? undefined : output?.additionalContext;
let advisory;
if (typeof additionalContext === "string" && additionalContext.trim()) {
  if (!contextEvent) console.error(\`\${target} has no way to add hook context on \${event}, so the additionalContext from hook \${hook.id} was dropped.\`);
  else if (pluginTargets.has(target)) advisory = { additionalContext };
  else if (target === "antigravity") advisory = { injectSteps: [{ systemMessage: { systemMessage: additionalContext } }] };
  else if (target === "hermes") advisory = { context: additionalContext };
  else if (target === "cursor") advisory = { additional_context: additionalContext };
  // userPromptTransformed replaces the model-facing content; the displayed prompt stays as typed.
  else if (target === "copilot-cli" && event === "prompt_submit") {
    if (typeof raw.transformedPrompt === "string") advisory = { modifiedTransformedPrompt: \`\${raw.transformedPrompt}\\n\\n\${additionalContext}\` };
  }
  else if (target === "copilot-cli") advisory = { additionalContext };
  else advisory = { hookSpecificOutput: { hookEventName: ${JSON.stringify(Object.fromEntries(CLAUDE_EVENTS))}[event], additionalContext } };
}
if (advisory) console.log(JSON.stringify(advisory));
else if (!contextEvent || !pluginTargets.has(target)) {
  // Cursor and Antigravity read stdout as exactly one JSON permission object, so a hook's own text goes to stderr there.
  const permission = event === "before_tool" && (target === "cursor" || target === "antigravity");
  const say = permission ? (text) => process.stderr.write(text) : (text) => process.stdout.write(text);
  if (output?.message) say(String(output.message) + "\\n");
  else if (result.stdout && !output) say(result.stdout);
  if (target === "cursor" && permission) console.log(JSON.stringify({ permission: "allow" }));
  if (target === "antigravity" && permission) console.log(JSON.stringify({ decision: "allow" }));
}
process.exit(0);
`;
}

/**
 * Shared plugin prelude, after the plugin's own `imports`. `runCanonfig` runs
 * the hook runner at its absolute path with the system `node`, because some
 * clients embed a different runtime in `process.execPath`. A hook with
 * onFailure "warn" fails without blocking: the runner exits 0 with the warning
 * on stderr, which `runCanonfig` relays with `console.warn`.
 */
function pluginPreamble(target: string, runner: string, imports: ReadonlyArray<string>, payloadCwd = false): string {
  return `// Generated by Canonfig. Edit hooks in ~/.canonfig/canonfig.jsonc instead.
import { execFile } from "node:child_process";${imports.map((line) => `\n${line}`).join("")}

const runner = ${JSON.stringify(runner)};
function runCanonfig(hookId, event, payload, timeoutMs, onFailure) {
  return new Promise((resolve) => {
    const failed = (timedOut) => {
      const reason = "Canonfig hook " + hookId + " runner " + (timedOut ? "timed out" : "failed");
      if (onFailure === "warn") console.warn(reason);
      resolve({ blocked: onFailure === "block", reason, stdout: "" });
    };
    let child;
    try {
      child = execFile(
        "node",
        [runner, "--hook", hookId, "--target", ${JSON.stringify(target)}, "--event", event],
        {
          cwd: ${payloadCwd ? "payload.cwd" : "process.cwd()"},
          encoding: "utf8",
          timeout: Math.max(1, timeoutMs + 1000),
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error && error.code !== 2) return failed(error.killed);
          if (!error && stderr.trim()) console.warn(stderr.trim());
          resolve({ blocked: !!error, reason: stderr.trim() || "Blocked by Canonfig hook", stdout });
        },
      );
    } catch {
      return failed(false);
    }
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload ?? {}));
  });
}
function adviceOf(result) {
  try { const output = JSON.parse(result.stdout); return typeof output?.additionalContext === "string" ? output.additionalContext : undefined; } catch { return undefined; }
}
`;
}

function runCall(hook: Hook): string {
  return `const result = await runCanonfig(${JSON.stringify(hook.id)}, ${JSON.stringify(hook.event)}, payload, ${hook.timeoutMs}, ${JSON.stringify(hook.onFailure)});`;
}

/**
 * Plugin code that runs context-producing hooks (`prompt_submit` or `session_start`)
 * in order with `payload` and collects their `additionalContext` in `advice`.
 * The first block runs `onBlock`, which must leave or log in the handler.
 */
function contextHookLoop(
  event: "prompt_submit" | "session_start",
  hooks: ReadonlyArray<Hook>,
  onBlock: string,
  indent: string,
): string {
  const list = JSON.stringify(hooks.map(({ id, timeoutMs, onFailure }) => ({ id, timeoutMs, onFailure })));
  return [
    "const advice = [];",
    `for (const hook of ${list}) {`,
    `  const result = await runCanonfig(hook.id, ${JSON.stringify(event)}, payload, hook.timeoutMs, hook.onFailure);`,
    `  if (result.blocked) ${onBlock}`,
    "  const text = adviceOf(result);",
    "  if (text !== undefined) advice.push(text);",
    "}",
  ].map((line) => indent + line).join("\n");
}

function runHooksLines(hooks: ReadonlyArray<Hook>, onBlock: string, indent: string): Array<string> {
  return hooks.map((hook) => `${indent}{ ${runCall(hook)} if (result.blocked) ${onBlock} }`);
}

/** Splits mapped hooks into prompt hooks, which a plugin runs together, and the rest. */
function splitPromptHooks(hooks: ReadonlyArray<NativeHook>) {
  return {
    prompts: hooks.filter(({ hook }) => hook.event === "prompt_submit").map(({ hook }) => hook),
    others: hooks.filter(({ hook }) => hook.event !== "prompt_submit"),
  };
}

/** A subagent for the Amp plugin with its native tool names. */
export interface AmpAgent {
  readonly agent: AgentDocument;
  readonly tools: ReadonlyArray<string>;
}

function ampAgentRegistration({ agent, tools }: AmpAgent): Array<string> {
  // Escape underscores as well as hyphens so distinct canonical IDs stay distinct.
  const identifier = agent.id.replaceAll("_", "_u").replaceAll("-", "_h");
  const variable = `canonfigAgent_${identifier}`;
  const toolName = `canonfig_${identifier}_subagent`;
  const model = agent.model === "inherit" ? [] : [`    model: ${JSON.stringify(agent.model)},`];
  return [
    `  const ${variable} = amp.createAgent({`,
    `    name: ${JSON.stringify(agent.id)},`,
    ...model,
    `    instructions: ${JSON.stringify(trimMarkdownBody(agent.content))},`,
    `    tools: ${JSON.stringify(tools)},`,
    "  });",
    "  amp.registerTool({",
    `    name: ${JSON.stringify(toolName)},`,
    `    description: ${JSON.stringify(agent.description)},`,
    "    inputSchema: { type: \"object\", properties: { request: { type: \"string\" } }, required: [\"request\"] },",
    "    async execute(input, ctx) {",
    "      const request = typeof input.request === \"string\" ? input.request : \"\";",
    "      if (!request.trim()) return \"Missing subagent request.\";",
    `      const result = await ${variable}.run(request, { parentThreadID: ctx.thread.id, timeoutMs: 10 * 60 * 1000 });`,
    "      return result.text;",
    "    },",
    "  });",
  ];
}

/** Amp plugin carrying hooks and subagents. */
export function ampPluginSource(
  runner: string,
  hooks: ReadonlyArray<NativeHook>,
  agents: ReadonlyArray<AmpAgent>,
): string {
  const { prompts, others } = splitPromptHooks(hooks);
  const registrations = others.map(({ hook, event }) => {
    const rejection = event === "tool.call"
      ? "if (result.blocked) return { action: \"reject-and-continue\", message: result.reason };"
      : hook.event === "stop"
        ? "if (result.blocked) return { action: \"continue\", userMessage: result.reason };"
        : "if (result.blocked) throw new Error(result.reason);";
    return `  amp.on(${JSON.stringify(event)}, async (payload) => { ${runCall(hook)} ${rejection} });`;
  });
  // agent.start fires once per submitted prompt. A returned message is appended,
  // hidden, to the user message; ctx.thread.cancel() keeps the turn from starting.
  const promptRegistration = prompts.length === 0 ? [] : [
    "  amp.on(\"agent.start\", async (event, ctx) => {",
    "    const payload = { ...event, prompt: event.message };",
    contextHookLoop("prompt_submit", prompts, "{ await ctx.ui.notify(result.reason); await ctx.thread.cancel(); return; }", "    "),
    "    if (advice.length > 0) return { message: { content: advice.join(\"\\n\\n\"), display: false } };",
    "  });",
  ];
  const body = [
    ...registrations,
    ...promptRegistration,
    ...agents.flatMap(ampAgentRegistration),
  ];
  return `${pluginPreamble("amp", runner, ['import type { PluginAPI } from "@ampcode/plugin";'])}\nexport default function canonfig(amp: PluginAPI) {\n${body.join("\n")}\n}\n`;
}

/** Pi or Oh My Pi extension carrying hooks. */
export function piPluginSource(target: "pi" | "oh-my-pi", runner: string, hooks: ReadonlyArray<NativeHook>): string {
  const { prompts, others } = splitPromptHooks(hooks);
  // Pi can only add a text part to the tool result; Oh My Pi takes additionalContext on both tool events.
  const toolAdvice = target === "pi"
    ? "{ content: [...payload.content, { type: \"text\", text: advice }], structuredContent: payload.structuredContent }"
    : "{ additionalContext: advice }";
  const withAdvice = `const advice = adviceOf(result); if (advice) return ${toolAdvice};`;
  const contextEvents: ReadonlyArray<HookEvent> = HOOK_CONTEXT_EVENTS[target];
  const outcome = (hook: Hook, event: string): string => {
    const block = "if (result.blocked) return { block: true, reason: result.reason };";
    const fail = "if (result.blocked) throw new Error(result.reason);";
    const advise = contextEvents.includes(hook.event) ? ` ${withAdvice}` : "";
    if (hook.event === "before_tool") return `${block}${advise}`;
    if (hook.event === "after_tool") return `${fail}${advise}`;
    if (hook.event === "subagent_start") return block;
    if (hook.event === "before_compact") return "if (result.blocked) return { cancel: true };";
    if (hook.event === "stop" && event === "session_stop") return "if (result.blocked) return { decision: \"block\", reason: result.reason };";
    return fail;
  };
  const registrations = others.map(({ hook, event }) => {
    const result = outcome(hook, event);
    return `  pi.on(${JSON.stringify(event)}, async (payload) => { ${runCall(hook)} ${result} });`;
  });
  // before_agent_start adds a hidden message to the run, but it reports a thrown
  // error and starts the run anyway. Pi also has `input`, which sees every
  // submitted prompt and can stop it, so Pi runs the hooks there and hands the
  // advice to the run it starts. Oh My Pi fires `input` only in interactive and
  // RPC modes, so it runs them on before_agent_start and cannot block; it revives
  // parked subagents with an empty prompt and discards the result.
  //
  // A Pi prompt sent while a run is going, or still starting with its own advice,
  // is queued and starts no run. Pi 0.77 and later set streamingBehavior; older Pi
  // only reports it through ctx.isIdle(). Pi cannot attach hidden context to a
  // queued message: a separate custom message drains on its own and gets its own
  // model turn first. So a queued prompt can be blocked, but its advice is dropped.
  const message = "{ message: { customType: \"canonfig\", content: advice.join(\"\\n\\n\"), display: false } }";
  if (prompts.length > 0 && target === "pi") {
    registrations.push([
      "  let pendingAdvice = [];",
      "  pi.on(\"input\", async (event, ctx) => {",
      "    const queued = Boolean(event.streamingBehavior) || !ctx.isIdle();",
      "    if (!queued) pendingAdvice = [];",
      "    const payload = { prompt: event.text, source: event.source };",
      contextHookLoop("prompt_submit", prompts, "{ ctx.ui.notify(result.reason, \"error\"); return { action: \"handled\" }; }", "    "),
      "    if (!queued) pendingAdvice = advice;",
      "  });",
      "  pi.on(\"before_agent_start\", async (event) => {",
      "    if (event.messageType === \"custom\") return;",
      "    const advice = pendingAdvice;",
      "    pendingAdvice = [];",
      `    if (advice.length > 0) return ${message};`,
      "  });",
    ].join("\n"));
  } else if (prompts.length > 0) {
    registrations.push([
      "  pi.on(\"before_agent_start\", async (event) => {",
      "    if (event.reason === \"revive\") return;",
      "    const payload = { prompt: event.prompt };",
      contextHookLoop("prompt_submit", prompts, "throw new Error(result.reason);", "    "),
      `    if (advice.length > 0) return ${message};`,
      "  });",
    ].join("\n"));
  }
  const packageName = target === "pi" ? "@earendil-works/pi-coding-agent" : "@oh-my-pi/pi-coding-agent";
  return `${pluginPreamble(target, runner, [`import type { ExtensionAPI } from ${JSON.stringify(packageName)};`])}\nexport default function canonfig(pi: ExtensionAPI) {\n${registrations.join("\n")}\n}\n`;
}

function groupOpenCodeHooks(hooks: ReadonlyArray<Hook>) {
  const by = (event: HookEvent): Array<Hook> => hooks.filter((hook) => hook.event === event);
  const sessionStart = by("session_start");
  const sessionEnd = by("session_end");
  const prompts = by("prompt_submit");
  const beforeAgent = by("before_agent");
  const afterAgent = by("after_agent");
  const beforeTool = by("before_tool");
  const afterTool = by("after_tool");
  const beforeCompact = by("before_compact");
  const afterCompact = by("after_compact");
  const stop = by("stop");
  const subagentStart = by("subagent_start");
  const subagentStop = by("subagent_stop");
  const idle = [...afterAgent, ...stop];
  const trackChildren = subagentStart.length > 0 || subagentStop.length > 0 || sessionEnd.length > 0 || idle.length > 0;
  const hasEvents = sessionStart.length > 0 || sessionEnd.length > 0 || afterCompact.length > 0
    || idle.length > 0 || subagentStart.length > 0 || subagentStop.length > 0;
  return {
    sessionStart, sessionEnd, prompts, beforeAgent, beforeTool, afterTool,
    beforeCompact, afterCompact, idle, subagentStart, subagentStop, trackChildren, hasEvents,
  };
}

function openCodeEventBranches(
  grouped: ReturnType<typeof groupOpenCodeHooks>,
  variant: "v1" | "v2",
): Array<string> {
  const indent = variant === "v1" ? "    " : "        ";
  const inner = `${indent}  `;
  const deep = `${indent}    `;
  const onBlock = "console.warn(result.reason);";
  const onContextBlock = "{ console.warn(result.reason); continue; }";
  const eventVar = variant === "v1" ? "event" : "item";
  const cwdField = variant === "v2" ? ", cwd: location.directory" : "";
  const compactType = variant === "v1" ? "session.compacted" : "session.compaction.ended";
  const idleType = variant === "v1" ? "session.idle" : "session.execution.succeeded";
  const branches: Array<string> = [];

  const dispatch = (lines: ReadonlyArray<string>, pad: string): Array<string> => variant === "v1"
    ? [...lines]
    : [`${pad}enqueueSession(sessionID, async () => {`, ...lines.flatMap((line) => line.split("\n")).map((line) => `  ${line}`), `${pad}});`,];
  const onStartError = "console.warn(error instanceof Error ? error.message : String(error));";

  const sessionStartBlock = (): Array<string> => [
    `${deep}let finish;`,
    `${deep}const ready = new Promise((resolve) => { finish = resolve; });`,
    `${deep}if (sessionID) sessionAdviceBySession.set(sessionID, ready);`,
    ...dispatch([
      `${deep}try {`,
      `${deep}  const payload = { ...${eventVar}, session_id: sessionID${cwdField} };`,
      contextHookLoop("session_start", grouped.sessionStart, onContextBlock, `${deep}  `),
      `${deep}  finish(advice);`,
      `${deep}  if (sessionID && advice.length === 0 && sessionAdviceBySession.get(sessionID) === ready) sessionAdviceBySession.delete(sessionID);`,
      `${deep}} catch (error) {`,
      `${deep}  finish([]);`,
      `${deep}  if (sessionID && sessionAdviceBySession.get(sessionID) === ready) sessionAdviceBySession.delete(sessionID);`,
      `${deep}  ${onStartError}`,
      `${deep}}`,
    ], deep),
  ];

  if (grouped.sessionStart.length > 0 || grouped.trackChildren) {
    const body: Array<string> = [];
    if (grouped.trackChildren) {
      body.push(`${inner}if (parentID) {`);
      body.push(`${deep}if (sessionID) childSessions.add(sessionID);`);
      if (grouped.subagentStart.length > 0) {
        body.push(...dispatch([
          `${deep}const payload = { ...${eventVar}, session_id: sessionID, parent_session_id: parentID${cwdField} };`,
          ...runHooksLines(grouped.subagentStart, onBlock, deep),
        ], deep));
      }
      if (grouped.sessionStart.length > 0) {
        body.push(`${inner}} else {`);
        body.push(...sessionStartBlock());
      }
      body.push(`${inner}}`);
    } else {
      body.push(`${inner}if (!parentID) {`);
      body.push(...sessionStartBlock());
      body.push(`${inner}}`);
    }
    branches.push(`if (${eventVar}?.type === "session.created") {\n${body.join("\n")}\n${indent}}`);
  }

  const needsDeleteCleanup = grouped.sessionEnd.length > 0 || grouped.sessionStart.length > 0
    || grouped.trackChildren || (variant === "v1" && grouped.prompts.length > 0);
  if (needsDeleteCleanup) {
    const body: Array<string> = [];
    if (variant === "v1" && grouped.prompts.length > 0) body.push(`${inner}if (sessionID) adviceBySession.delete(sessionID);`);
    if (grouped.sessionStart.length > 0) body.push(`${inner}if (sessionID) sessionAdviceBySession.delete(sessionID);`);
    if (grouped.trackChildren) body.push(`${inner}const isChild = sessionID ? childSessions.delete(sessionID) : false;`);
    if (grouped.sessionEnd.length > 0) {
      body.push(`${inner}if (!isChild) {`);
      body.push(...dispatch([
        `${deep}const payload = { ...${eventVar}, session_id: sessionID${cwdField} };`,
        ...runHooksLines(grouped.sessionEnd, onBlock, deep),
      ], deep));
      body.push(`${inner}}`);
    }
    branches.push(`if (${eventVar}?.type === "session.deleted") {\n${body.join("\n")}\n${indent}}`);
  }

  if (grouped.afterCompact.length > 0) {
    const body = dispatch([
      `${inner}const payload = { ...${eventVar}, session_id: sessionID${cwdField} };`,
      ...runHooksLines(grouped.afterCompact, onBlock, inner),
    ], inner);
    branches.push(`if (${eventVar}?.type === ${JSON.stringify(compactType)}) {\n${body.join("\n")}\n${indent}}`);
  }

  if (grouped.idle.length > 0 || grouped.subagentStop.length > 0) {
    const body: Array<string> = [];
    body.push(`${inner}const isChild = sessionID ? childSessions.has(sessionID) : false;`);
    if (grouped.subagentStop.length > 0) {
      body.push(`${inner}if (isChild) {`);
      body.push(...dispatch([
        `${deep}const payload = { ...${eventVar}, session_id: sessionID${cwdField} };`,
        ...runHooksLines(grouped.subagentStop, onBlock, deep),
      ], deep));
      if (grouped.idle.length > 0) {
        body.push(`${inner}} else {`);
        body.push(...dispatch([
          `${deep}const payload = { ...${eventVar}, session_id: sessionID${cwdField} };`,
          ...runHooksLines(grouped.idle, onBlock, deep),
        ], deep));
      }
      body.push(`${inner}}`);
    } else {
      body.push(`${inner}if (!isChild) {`);
      body.push(...dispatch([
        `${deep}const payload = { ...${eventVar}, session_id: sessionID${cwdField} };`,
        ...runHooksLines(grouped.idle, onBlock, deep),
      ], deep));
      body.push(`${inner}}`);
    }
    branches.push(`if (${eventVar}?.type === ${JSON.stringify(idleType)}) {\n${body.join("\n")}\n${indent}}`);
  }

  return branches.length === 0 ? [] : [`${indent}${branches.join(" else ")}`];
}

/**
 * OpenCode v1 or Kilo plugin carrying tool, prompt, compaction, and session
 * lifecycle hooks. Prompt and session-start advice are kept per session and
 * appended to the system prompt through `experimental.chat.system.transform`.
 */
export function openCodePluginSource(target: "opencode" | "kilo", runner: string, hooks: ReadonlyArray<NativeHook>): string {
  const grouped = groupOpenCodeHooks(hooks.map(({ hook }) => hook));
  const stateLines: Array<string> = [];
  if (grouped.prompts.length > 0) stateLines.push("const adviceBySession = new Map();");
  if (grouped.sessionStart.length > 0) stateLines.push("const sessionAdviceBySession = new Map();");
  if (grouped.trackChildren) stateLines.push("const childSessions = new Set();");

  const directHandler = (nativeEvent: string, entries: ReadonlyArray<Hook>, after = ""): Array<string> => entries.length === 0 ? [] : [
    `  ${JSON.stringify(nativeEvent)}: async (input, output) => {`,
    ...entries.map((hook) => `    { const payload = { ...input, ...output }; ${runCall(hook)} if (result.blocked) throw new Error(result.reason);${after} }`),
    "  },",
  ];

  // The model reads `output.output`, the tool's text result, so tool context is appended there.
  const handlers: Array<string> = [
    ...directHandler("tool.execute.before", grouped.beforeTool),
    ...directHandler("tool.execute.after", grouped.afterTool, " const advice = adviceOf(result); if (advice) output.output = output.output ? `${output.output}\\n\\n${advice}` : advice;"),
    ...directHandler("chat.params", grouped.beforeAgent),
    ...directHandler("experimental.session.compacting", grouped.beforeCompact),
  ];

  if (grouped.prompts.length > 0) {
    handlers.push(
      '  "chat.message": async (input, output) => {',
      "    adviceBySession.delete(input.sessionID);",
      '    const prompt = output.parts.filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\\n");',
      "    if (!prompt.trim()) return;",
      "    const payload = { prompt, session_id: input.sessionID, message_id: input.messageID };",
      contextHookLoop("prompt_submit", grouped.prompts, "throw new Error(result.reason);", "    "),
      "    if (advice.length === 0) return;",
      "    adviceBySession.set(input.sessionID, advice);",
      "    if (adviceBySession.size > 128) adviceBySession.delete(adviceBySession.keys().next().value);",
      "  },",
    );
  }

  if (grouped.prompts.length > 0 || grouped.sessionStart.length > 0) {
    handlers.push('  "experimental.chat.system.transform": async (input, output) => {');
    if (grouped.sessionStart.length > 0) {
      handlers.push(
        "    const sessionAdvice = await sessionAdviceBySession.get(input.sessionID);",
        "    if (sessionAdvice?.length) output.system.push(...sessionAdvice);",
      );
    }
    if (grouped.prompts.length > 0) {
      handlers.push(
        "    const advice = adviceBySession.get(input.sessionID);",
        "    if (advice) output.system.push(...advice);",
      );
    }
    handlers.push("  },");
  }

  if (grouped.hasEvents) {
    handlers.push(
      "  event: async ({ event }) => {",
      "    const sessionID = event?.properties?.sessionID ?? event?.properties?.info?.id;",
      "    const parentID = event?.properties?.info?.parentID;",
      ...openCodeEventBranches(grouped, "v1"),
      "  },",
    );
  }

  const state = stateLines.length === 0 ? "" : `${stateLines.join("\n")}\n`;
  return `${pluginPreamble(target, runner, [])}\n${state}export const CanonfigPlugin = async () => ({\n${handlers.join("\n")}\n});\n`;
}

/** OpenCode v2 plugin carrying all hooks through the server plugin contract. */
export function openCodePromptPluginSource(runner: string, hooks: ReadonlyArray<Hook>): string {
  const grouped = groupOpenCodeHooks(hooks);
  const setupLines: Array<string> = [];

  if (grouped.prompts.length > 0) setupLines.push("    const adviceByMessage = new Map();");
  if (grouped.sessionStart.length > 0) setupLines.push("    const sessionAdviceBySession = new Map();");
  if (grouped.trackChildren) setupLines.push("    const childSessions = new Set();");

  if (grouped.beforeTool.length > 0) {
    setupLines.push(
      '    await tool.hook("execute.before", async (item) => {',
      "      const payload = { ...item, tool_name: item.tool, tool_input: item.input, session_id: item.sessionID, cwd: location.directory };",
      ...runHooksLines(grouped.beforeTool, "throw new Error(result.reason);", "      "),
      "    });",
    );
  }
  if (grouped.afterTool.length > 0) {
    setupLines.push(
      '    await tool.hook("execute.after", async (item) => {',
      "      const payload = { ...item, tool_name: item.tool, tool_input: item.input, session_id: item.sessionID, cwd: location.directory };",
      // Only a completed call has a result to add to; a failed call carries an error instead.
      ...grouped.afterTool.map((hook) => [
        `      { ${runCall(hook)} if (result.blocked) throw new Error(result.reason);`,
        "        const advice = adviceOf(result);",
        '        if (advice && item.status === "completed") {',
        "          const content = item.result.content;",
        '          item.result.content = typeof content === "string" ? `${content}\\n\\n${advice}` : [...content, { type: "text", text: advice }];',
        "        } else if (advice) console.warn(`OpenCode has no result to add hook context to after a failed ${item.tool} call.`);",
        "      }",
      ].join("\n")),
      "    });",
    );
  }
  if (grouped.prompts.length > 0) {
    setupLines.push(
      '    await session.hook("prompt", async ({ sessionID, messageID, prompt }) => {',
      "      if (!prompt.text.trim()) return;",
      "      const payload = {",
      "        prompt: prompt.text,",
      "        session_id: sessionID,",
      "        message_id: messageID,",
      "        cwd: location.directory,",
      "      };",
      contextHookLoop("prompt_submit", grouped.prompts, "throw new Error(result.reason);", "      "),
      "      if (advice.length === 0) return;",
      "      adviceByMessage.set(messageID, advice);",
      "      if (adviceByMessage.size > 128) adviceByMessage.delete(adviceByMessage.keys().next().value);",
      "    });",
    );
  }
  if (grouped.prompts.length > 0 || grouped.sessionStart.length > 0 || grouped.beforeAgent.length > 0) {
    setupLines.push('    await session.hook("context", async (item) => {');
    if (grouped.sessionStart.length > 0) {
      setupLines.push(
        "      const sessionAdvice = await sessionAdviceBySession.get(item.sessionID);",
        '      if (sessionAdvice?.length) item.system.push(...sessionAdvice.map((text) => ({ type: "text", text })));',
      );
    }
    if (grouped.prompts.length > 0) {
      setupLines.push(
        '      const user = item.messages.findLast((message) => message.role === "user");',
        "      const advice = adviceByMessage.get(user?.id);",
        '      if (advice) item.system.push(...advice.map((text) => ({ type: "text", text })));',
      );
    }
    if (grouped.beforeAgent.length > 0) {
      setupLines.push(
        "      const payload = { ...item, session_id: item.sessionID, cwd: location.directory };",
        ...runHooksLines(grouped.beforeAgent, "throw new Error(result.reason);", "      "),
      );
    }
    setupLines.push("    });");
  }
  if (grouped.beforeCompact.length > 0) {
    setupLines.push(
      '    await session.hook("compaction", async (item) => {',
      "      const payload = { ...item, session_id: item.sessionID, cwd: location.directory };",
      ...runHooksLines(grouped.beforeCompact, "throw new Error(result.reason);", "      "),
      "    });",
    );
  }
  if (grouped.hasEvents) {
    const types: Array<string> = [];
    if (grouped.sessionStart.length > 0 || grouped.trackChildren) types.push("session.created");
    if (grouped.sessionEnd.length > 0 || grouped.sessionStart.length > 0 || grouped.trackChildren) types.push("session.deleted");
    if (grouped.afterCompact.length > 0) types.push("session.compaction.ended");
    if (grouped.idle.length > 0 || grouped.subagentStop.length > 0) types.push("session.execution.succeeded");
    setupLines.push(
      "    const sessionQueue = new Map();",
      "    const enqueueSession = (id, fn) => {",
      "      const prev = id ? sessionQueue.get(id) ?? Promise.resolve() : Promise.resolve();",
      "      const next = prev.then(fn, fn);",
      "      if (id) {",
      "        sessionQueue.set(id, next);",
      "        void next.finally(() => { if (sessionQueue.get(id) === next) sessionQueue.delete(id); });",
      "      }",
      "      void next.catch(() => {});",
      "    };",
      "    const controller = new AbortController();",
      "    void (async () => {",
      `      for await (const item of event.subscribe({ types: ${JSON.stringify(types)}, signal: controller.signal })) {`,
      "        const sessionID = item?.sessionID;",
      "        const parentID = item?.parentID;",
      ...openCodeEventBranches(grouped, "v2"),
      "      }",
      "    })().catch(() => {});",
      "    return () => controller.abort();",
    );
  }

  const params: Array<string> = [];
  if (grouped.prompts.length > 0 || grouped.sessionStart.length > 0 || grouped.beforeAgent.length > 0 || grouped.beforeCompact.length > 0) params.push("session");
  if (grouped.beforeTool.length > 0 || grouped.afterTool.length > 0) params.push("tool");
  if (grouped.hasEvents) params.push("event");
  params.push("location");

  return `${pluginPreamble("opencode", runner, [], true)}\nexport default {\n  id: "canonfig.prompt-hooks",\n  async setup({ ${params.join(", ")} }) {\n${setupLines.join("\n")}\n  },\n};\n`;
}
