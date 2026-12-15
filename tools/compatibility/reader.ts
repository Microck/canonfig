import { createServer, type ServerResponse } from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { once } from "node:events";

const [id, extension] = process.argv.slice(2);
const files: Record<string, string> = JSON.parse(readFileSync(0, "utf8"));
for (const [path, text] of Object.entries(files)) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: path.endsWith(".sh") ? 0o755 : 0o644 });
}

function writeAlt(dir: string, entries: Record<string, string>) {
  mkdirSync("/tmp/empty-home", { recursive: true });
  for (const [rel, text] of Object.entries(entries)) {
    const dest = dir + "/" + rel;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text, { mode: 0o644 });
  }
}

function respond(res: ServerResponse, read: boolean, stream: boolean) {
  const input = { file_path: "/home/node/work/probe." + extension };
  const block = read ? { type: "tool_use", id: "toolu_111", name: "Read", input } : { type: "text", text: "finished" };
  const message = {
    id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [block],
    stop_reason: read ? "tool_use" : "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(message));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  function send(type: string, extra = {}) {
    res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...extra }) + "\n\n");
  }
  send("message_start", { message: { ...message, content: [], stop_reason: null } });
  send("content_block_start", { index: 0, content_block: read ? { ...block, input: {} } : { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: read ?
    { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "finished" } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: message.stop_reason }, usage: message.usage });
  send("message_stop");
  res.end();
}

async function behavior() {
  const claude = id === "claude-code";
  mkdirSync("work", { recursive: true });
  writeFileSync("work/probe." + extension, "file-read-marker");
  const turns: string[] = [];
  const server = createServer(async (req, res) => {
    const path = req.url?.split("?")[0];
    if (path !== (claude ? "/v1/messages" : "/v1/responses")) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    turns.push(body);
    if (claude) respond(res, turns.length === 1, JSON.parse(body).stream);
    else res.writeHead(400).end("Inspection complete");
  });
  server.listen(3111, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(claude ? "claude" : "codex", claude ?
    ["-p", "/check-command sample", "--allowedTools", "Read", "--no-session-persistence"] :
    ["exec", "-c", 'model_provider="fixture"', "-c",
      'model_providers.fixture={name="fixture",base_url="http://127.0.0.1:3111/v1",wire_api="responses",supports_websockets=false}',
      "--ephemeral", "--skip-git-repo-check", "probe"], {
    cwd: "work", stdio: "ignore", env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:3111",
      ANTHROPIC_API_KEY: "fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
  });
  const [code] = await once(child, "exit");
  server.close();
  const [first, second] = turns;
  if (!first || (claude && (code !== 0 || !second?.includes("file-read-marker")))) throw new Error("Missing model turn");
  const hookMarker = existsSync("/tmp/canonfig-hook-ran") ? readFileSync("/tmp/canonfig-hook-ran", "utf8").trim() : undefined;
  let paths = false;
  if (claude && files[".claude.json"]) {
    writeAlt("/tmp/alt-claude", { ".claude.json": files[".claude.json"] });
    const alt = spawnSync("claude", ["mcp", "get", "check-server"], {
      encoding: "utf8", env: { ...process.env, HOME: "/tmp/empty-home", CLAUDE_CONFIG_DIR: "/tmp/alt-claude" },
    });
    paths = first.includes("check-instructions") && alt.status === 0 && alt.stdout.includes("check-server.mjs");
  } else if (!claude && files[".codex/config.toml"]) {
    writeAlt("/tmp/alt-codex", { "config.toml": files[".codex/config.toml"] });
    const alt = spawnSync("codex", ["mcp", "get", "check-server"], {
      encoding: "utf8", env: { ...process.env, HOME: "/tmp/empty-home", CODEX_HOME: "/tmp/alt-codex" },
    });
    paths = first.includes("check-instructions") && alt.status === 0 && alt.stdout.includes("check-server.mjs");
  }
  return {
    instructions: first.includes("check-instructions"),
    skills: first.includes("Check skill discovery"),
    agents: first.includes("agent-discovered"),
    commands: first.includes("command-triggered"),
    rules: claude
      ? !first.includes("Use check-rule.") && second?.includes("Use check-rule.") === (extension === "ts")
      : first.includes("check-rule"),
    hooks: hookMarker !== undefined,
    preservation: claude ? hookMarker === "keep" : first.includes("gpt-5.4-preserved"),
    paths,
  };
}

async function discoverQwen() {
  const mcpRun = spawnSync("qwen", ["mcp", "list"], { encoding: "utf8" });
  if (mcpRun.error) throw mcpRun.error;
  if (mcpRun.status !== 0) {
    const diagnostic = mcpRun.stderr + mcpRun.stdout;
    if (mcpRun.status === 1 && /invalid config|config(?:uration)? is invalid/i.test(diagnostic) &&
      /\bmcp(?:Servers)?\.check-server\b/.test(diagnostic)) return { mcp: false };
    throw new Error(diagnostic.slice(0, 400));
  }
  let paths = false;
  if (files[".qwen/settings.json"]) {
    writeAlt("/tmp/alt-qwen", { "settings.json": files[".qwen/settings.json"] });
    const alt = spawnSync("qwen", ["mcp", "list"], {
      encoding: "utf8", env: { ...process.env, HOME: "/tmp/empty-home", QWEN_HOME: "/tmp/alt-qwen" },
    });
    paths = alt.status === 0 && alt.stdout.includes("check-server: node check-server.mjs");
  }
  mkdirSync("work", { recursive: true });
  writeFileSync("work/probe.txt", "file-read-marker");
  const turns: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    turns.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (turns.length === 1) {
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "preserved-model",
        choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: {
          name: "read_file", arguments: JSON.stringify({ file_path: "/home/node/work/probe.txt" }),
        } }] }, finish_reason: null }],
      }) + "\n\n");
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "preserved-model",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      }) + "\n\n");
      res.end("data: [DONE]\n\n");
    } else {
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-2", object: "chat.completion.chunk", created: 1, model: "preserved-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      }) + "\n\n");
      res.end("data: [DONE]\n\n");
    }
  });
  server.listen(3111, "127.0.0.1");
  await once(server, "listening");
  const child = spawn("qwen", [
    "-p", "/check-command sample", "--auth-type", "openai",
    "--openai-base-url", "http://127.0.0.1:3111/v1", "--openai-api-key", "fixture",
  ], { cwd: "work", stdio: "ignore" });
  const [code] = await once(child, "exit");
  server.close();
  const [first, second] = turns;
  if (!first || code !== 0 || !second?.includes("file-read-marker")) throw new Error("Missing Qwen model turn");
  return {
    mcp: mcpRun.stdout.includes("check-server: node check-server.mjs"),
    hooks: existsSync("/tmp/canonfig-hook-ran"),
    paths,
    instructions: first.includes("check-instructions"),
    rules: first.includes("check-rule"),
    commands: first.includes("command-triggered"),
    preservation: first.includes("preserved-model"),
  };
}

async function discoverOmp() {
  const base = "/usr/local/install/global/node_modules/@oh-my-pi/pi-coding-agent/src";
  const omp = await import(base + "/index.ts");
  const cap = await import(base + "/capability/index.ts");
  await import(base + "/discovery/index.ts");
  const home = "/home/node";
  const agentDir: string = omp.getAgentDir();
  const contextFiles: Array<{ content: string }> = await omp.discoverContextFiles("/tmp", home);
  const rules: { items: Array<{ name: string }> } = await cap.loadCapability("rules", { cwd: "/tmp", home });
  const skills: { skills: Array<{ name: string }> } = await omp.discoverSkills("/tmp", home);
  const agents: { items?: Array<{ name: string }>; agents?: Array<{ name: string }> } = await omp.discoverAgents("/tmp", home);
  const commands: Array<{ name: string; content: string }> = await omp.discoverSlashCommands("/tmp", home);
  const mcps: { items: Array<{ name: string; args?: string[] }> } = await cap.loadCapability("mcps", { cwd: "/tmp", home });
  const ext: { extensions: Array<{ path: string; handlers: Map<string, unknown> }>; errors: unknown[] } =
    await omp.discoverAndLoadExtensions([], "/tmp", agentDir);
  const settings = await omp.Settings.init({ cwd: "/tmp", agentDir });
  const globalSettings = settings.getGlobalSettings();
  const agentList = agents.items ?? agents.agents ?? [];
  return {
    paths: Object.hasOwn(files, agentDir.slice("/home/node/".length) + "/AGENTS.md"),
    instructions: contextFiles.some(file => file.content.includes("check-instructions")),
    rules: rules.items.some(rule => rule.name === "check-rule"),
    skills: skills.skills.some(skill => skill.name === "check-skill"),
    agents: agentList.some(agent => agent.name === "check-agent"),
    commands: commands.some(cmd => cmd.name === "check-command" && cmd.content.includes("command-triggered")),
    hooks: ext.errors.length === 0 && ext.extensions.some(item => item.path.endsWith("/extensions/canonfig.ts") && item.handlers.has("tool_result")),
    mcp: mcps.items.some(server => server.name === "check-server" && server.args?.includes("check-server.mjs") === true),
    settings: globalSettings.hideThinkingBlock === true,
    preservation: globalSettings.defaultThinkingLevel === "low",
  };
}

function discoverGrok() {
  mkdirSync("work", { recursive: true });
  const inspect = JSON.parse(execFileSync("grok", ["inspect", "--json"], { cwd: "work", encoding: "utf8" }));
  const mcpList = execFileSync("grok", ["mcp", "list"], { cwd: "work", encoding: "utf8" });
  let altOk = false;
  if (files[".grok/config.toml"]) {
    writeAlt("/tmp/alt-grok", { "config.toml": files[".grok/config.toml"] });
    const alt = spawnSync("grok", ["inspect", "--json"], {
      cwd: "work", encoding: "utf8", env: { ...process.env, HOME: "/tmp/empty-home", GROK_HOME: "/tmp/alt-grok" },
    });
    if (alt.status === 0) {
      const altJson = JSON.parse(alt.stdout);
      altOk = altJson.configSources?.layers?.some((layer: { path: string }) => layer.path === "/tmp/alt-grok/config.toml") === true;
    }
  }
  const hasAgentsMd = inspect.projectInstructions?.some((item: { path: string }) => item.path === "/home/node/.grok/AGENTS.md") === true;
  const agentsText = existsSync("/home/node/.grok/AGENTS.md") ? readFileSync("/home/node/.grok/AGENTS.md", "utf8") : "";
  const noWarnings = !inspect.configWarnings?.length;
  const compatCell = (vendor: string) => inspect.externalCompat?.cells?.some(
    (cell: { vendor: string; surface: string; enabled: boolean; source: string }) =>
      cell.vendor === vendor && cell.surface === "skills" && cell.enabled === false && cell.source === "config",
  ) === true;
  return {
    paths: inspect.configSources?.layers?.some((layer: { path: string }) => layer.path === "/home/node/.grok/config.toml") === true && altOk,
    instructions: hasAgentsMd && agentsText.includes("check-instructions"),
    rules: hasAgentsMd && agentsText.includes("check-rule"),
    skills: inspect.skills?.some((skill: { name: string }) => skill.name === "check-skill") === true,
    commands: inspect.skills?.some((skill: { name: string; source?: { path?: string } }) =>
      skill.name === "check-command" && skill.source?.path?.endsWith("/commands/check-command.md")) === true,
    agents: inspect.agents?.some((agent: { name: string; description?: string }) =>
      agent.name === "check-agent" && agent.description?.includes("agent-discovered")) === true,
    hooks: inspect.hooks?.some((hook: { event: string; hookType: string }) =>
      hook.event === "post_tool_use" && hook.hookType === "command") === true,
    mcp: inspect.mcpServers?.some((server: { name: string }) => server.name === "check-server") === true &&
      mcpList.includes("check-server: node check-server.mjs"),
    settings: noWarnings && compatCell("claude"),
    preservation: noWarnings && compatCell("cursor"),
  };
}

async function discoverCopilot() {
  const instr = execFileSync("copilot", ["instruction", "list"], { encoding: "utf8" });
  const skills = execFileSync("copilot", ["skill", "list"], { encoding: "utf8" });
  const mcp = execFileSync("copilot", ["mcp", "get", "check-server"], { encoding: "utf8" });
  const cfg = JSON.parse(execFileSync("copilot", ["config", "--list", "--json"], { encoding: "utf8" }));
  let altOk = false;
  if (files[".copilot/copilot-instructions.md"]) {
    writeAlt("/tmp/alt-copilot", { "copilot-instructions.md": files[".copilot/copilot-instructions.md"] });
    const alt = spawnSync("copilot", ["instruction", "list"], {
      encoding: "utf8", env: { ...process.env, HOME: "/tmp/empty-home", COPILOT_HOME: "/tmp/alt-copilot" },
    });
    altOk = alt.status === 0 && alt.stdout.includes("/tmp/alt-copilot/copilot-instructions.md");
  }
  mkdirSync("work", { recursive: true });
  writeFileSync("work/probe.txt", "file-read-marker");
  const turns: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    turns.push(body);
    const reqJson = JSON.parse(body);
    const toolNames: string[] = (reqJson.tools ?? []).map((tool: { function?: { name?: string }; name?: string }) => tool.function?.name ?? tool.name ?? "");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (turns.length === 1) {
      const toolName = toolNames.find(name => /view|read/i.test(name)) ?? "view";
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-4o",
        choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: {
          name: toolName, arguments: JSON.stringify({ path: "/home/node/work/probe.txt" }),
        } }] }, finish_reason: null }],
      }) + "\n\n");
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-4o",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }) + "\n\n");
      res.end("data: [DONE]\n\n");
    } else {
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-2", object: "chat.completion.chunk", created: 1, model: "gpt-4o",
        choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }) + "\n\n");
      res.end("data: [DONE]\n\n");
    }
  });
  server.listen(3111, "127.0.0.1");
  await once(server, "listening");
  const child = spawn("copilot", ["-p", "probe", "--agent", "check-agent", "--allow-all"], {
    cwd: "work",
    env: { ...process.env, COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:3111/v1", COPILOT_MODEL: "gpt-4o", COPILOT_PROVIDER_API_KEY: "fixture" },
    stdio: "ignore",
  });
  await once(child, "exit");
  server.close();
  const [first] = turns;
  return {
    paths: instr.includes("/home/node/.copilot/copilot-instructions.md") && altOk,
    instructions: instr.includes("/home/node/.copilot/copilot-instructions.md"),
    rules: instr.includes("check-rule.instructions.md"),
    skills: skills.includes("check-skill"),
    commands: skills.includes("check-command"),
    agents: first?.includes("Run check-agent.") === true,
    hooks: existsSync("/tmp/canonfig-hook-ran"),
    mcp: mcp.includes("check-server.mjs"),
    settings: cfg.banner === "never",
    preservation: cfg.theme === "dim",
  };
}

function discoverDroid() {
  const mcp = spawnSync("droid", ["mcp", "list"], { encoding: "utf8" });
  const doc = spawnSync("droid", ["doctor"], { encoding: "utf8" });
  const mcpOut = mcp.stdout + mcp.stderr;
  const docOut = doc.stdout + doc.stderr;
  return {
    paths: docOut.includes("~/.factory"),
    mcp: mcpOut.includes("check-server") && mcpOut.includes("stdio"),
    hooks: docOut.includes("PostToolUse hook"),
    settings: docOut.includes("Configuration files") && !docOut.includes("× Configuration"),
  };
}

function discoverAmp() {
  const mcp = spawnSync("amp", ["mcp", "list"], { encoding: "utf8" });
  const out = mcp.stdout + mcp.stderr;
  return {
    paths: out.includes("~/.config/amp/settings.json"),
    mcp: out.includes("check-server") && out.includes("check-server.mjs"),
  };
}

function discoverKimi() {
  const doc = spawnSync("kimi", ["doctor"], { encoding: "utf8" });
  const out = doc.stdout + doc.stderr;
  let altOk = false;
  if (files[".kimi-code/config.toml"]) {
    writeAlt("/tmp/alt-kimi", { "config.toml": files[".kimi-code/config.toml"] });
    const alt = spawnSync("kimi", ["doctor"], {
      encoding: "utf8", env: { ...process.env, HOME: "/tmp/empty-home", KIMI_CODE_HOME: "/tmp/alt-kimi" },
    });
    altOk = alt.status === 0 && (alt.stdout + alt.stderr).includes("/tmp/alt-kimi/config.toml");
  }
  const ok = doc.status === 0 && out.includes("OK config.toml") && out.includes("/home/node/.kimi-code/config.toml");
  const text = existsSync("/home/node/.kimi-code/config.toml") ? readFileSync("/home/node/.kimi-code/config.toml", "utf8") : "";
  return {
    paths: ok && altOk,
    settings: ok && text.includes("check-model"),
    hooks: ok && text.includes("PostToolUse"),
  };
}

function discoverDevin() {
  const mcp = spawnSync("devin", ["mcp", "list"], { encoding: "utf8" });
  const rules = spawnSync("devin", ["rules", "list"], { encoding: "utf8" });
  const skills = spawnSync("devin", ["skills", "list"], { encoding: "utf8" });
  const mcpOut = mcp.stdout + mcp.stderr;
  const rulesOut = rules.stdout + rules.stderr;
  const skillsOut = skills.stdout + skills.stderr;
  return {
    paths: rulesOut.includes("/home/node/.config/devin/AGENTS.md") && mcpOut.includes("~/.config/devin/mcp_config.json"),
    instructions: rulesOut.includes("/home/node/.config/devin/AGENTS.md"),
    rules: rulesOut.includes("check-rule"),
    skills: skillsOut.includes("check-skill"),
    commands: skillsOut.includes("check-command"),
    mcp: mcpOut.includes("check-server") && mcpOut.includes("check-server.mjs"),
  };
}

function discoverCursor() {
  const mcp = spawnSync("cursor-agent", ["mcp", "list"], { encoding: "utf8" });
  const out = mcp.stdout + mcp.stderr;
  return {
    paths: out.includes("check-server"),
    mcp: out.includes("check-server"),
  };
}

async function discoverZcode() {
  mkdirSync("work", { recursive: true });
  const cli = "/app/apps/zcode-cli/packages/adapters/src";
  const [{ parseConfigFileToRuntimePatchWithDiagnostics }, { createNodeCustomCommandAdapter }, { NodeSkillAdapter }, { createNodeContextSourceAdapter }, { parseAgentProfileFromMarkdown }, { resolveUserSubagentRoot }] = await Promise.all([
    import(cli + "/config/schema.ts"),
    import(cli + "/commands/index.ts"),
    import(cli + "/skills/index.ts"),
    import(cli + "/context/index.ts"),
    import("/app/packages/shared/src/subagent-profile-parser.ts"),
    import("/app/packages/services/src/subagents/subagentStorage.ts"),
  ]);
  const configPath = "/home/node/.zcode/cli/config.json";
  const parsed = existsSync(configPath)
    ? parseConfigFileToRuntimePatchWithDiagnostics(JSON.parse(readFileSync(configPath, "utf8")), "user")
    : { config: {}, diagnostics: [{ severity: "error" }] };
  const noConfigErrors = parsed.diagnostics.every((item: { severity: string }) => item.severity !== "error");
  const server = parsed.config.mcp?.servers?.["check-server"];
  const postHooks = parsed.config.hooks?.events?.PostToolUse ?? [];
  const contextSnapshot = await createNodeContextSourceAdapter().resolveContextSources({
    workingDirectory: "/home/node/work",
    userInstructions: { workingDirectory: "/home/node/work" },
  });
  const instructionsContent = contextSnapshot.userInstructions?.content ?? "";
  const hasUserInstructions = contextSnapshot.userInstructions?.sources?.some(
    (source: { scope: string; filePath: string }) => source.scope === "user" && source.filePath === "/home/node/.zcode/AGENTS.md",
  ) === true;
  const cmdAdapter = createNodeCustomCommandAdapter();
  const cmdOutcome = await cmdAdapter.discoverCommands({ workingDirectory: "/home/node/work" });
  const cmdEntry = cmdOutcome.commands.find((item: { name: string }) => item.name === "check-command");
  const cmdLoaded = cmdEntry ? await cmdAdapter.loadCommand({ name: "check-command", workingDirectory: "/home/node/work" }) : undefined;
  const skillOutcome = await new NodeSkillAdapter().discoverSkills({ workingDirectory: "/home/node/work" });
  const skillEntry = skillOutcome.skills.find((item: { name: string }) => item.name === "check-skill");
  const subagentRoot = await resolveUserSubagentRoot({ homeDir: "/home/node" });
  const agentPath = subagentRoot + "/check-agent.md";
  const agentParsed = existsSync(agentPath)
    ? parseAgentProfileFromMarkdown({ content: readFileSync(agentPath, "utf8"), path: agentPath, source: "user" })
    : {};
  return {
    paths: hasUserInstructions && subagentRoot === "/home/node/.zcode/agents" && existsSync(configPath),
    instructions: hasUserInstructions && instructionsContent.includes("check-instructions"),
    rules: hasUserInstructions && instructionsContent.includes("check-rule"),
    skills: skillEntry?.path === "/home/node/.agents/skills/check-skill/SKILL.md",
    agents: !agentParsed.diagnostic && agentParsed.profile?.name === "check-agent"
      && agentParsed.profile?.description === "check-agent agent-discovered\nsecond line detail"
      && agentParsed.profile?.tools?.includes("mcp__check-server__*") === true
      && agentParsed.profile?.mcpServers?.includes("check-server") === true
      && agentParsed.profile?.systemPrompt?.includes("Run check-agent.") === true,
    commands: cmdEntry?.path === "/home/node/.zcode/commands/check-command.md"
      && cmdEntry?.description === "check-command second line detail"
      && cmdEntry?.argumentHint === "[scope] [target]"
      && cmdLoaded?.content?.includes("command-triggered") === true
      && cmdOutcome.diagnostics.length === 0,
    hooks: noConfigErrors && parsed.config.hooks?.enabled === true
      && postHooks.some((entry: { hooks?: Array<{ command?: string }> }) =>
        entry.hooks?.some(item => item.command?.includes("hook") === true) === true),
    mcp: noConfigErrors && server?.type === "stdio" && Array.isArray(server.args) && server.args.includes("check-server.mjs"),
    settings: noConfigErrors && parsed.config.ui?.locale === "en-US",
    preservation: noConfigErrors && parsed.config.ui?.theme === "dark",
  };
}

function discoverAntigravity() {
  const agents = spawnSync("agy", ["agents"], { encoding: "utf8" });
  const out = agents.stdout + agents.stderr;
  return {
    paths: agents.status === 0 && out.includes("check-agent"),
    agents: agents.status === 0 && out.includes("check-agent"),
  };
}

console.log(JSON.stringify(extension ? await behavior() : await discover()));

async function discover() {
  if (id === "pi") {
    const root = "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist";
    const pi = await import(root + "/index.js");
    const mcpMod = await import(root + "/core/mcp-servers.js");
    const agentDir: string = pi.getAgentDir();
    const loader = new pi.DefaultResourceLoader({ cwd: "/tmp", agentDir, noExtensions: false });
    await loader.reload();
    const agentsFiles: Array<{ content: string }> = loader.getAgentsFiles().agentsFiles;
    const ext = loader.getExtensions();
    const sm = pi.SettingsManager.create("/tmp", agentDir);
    const globalSettings = sm.getGlobalSettings();
    const mcpPath = agentDir + "/mcp.json";
    let mcpOk = false;
    if (existsSync(mcpPath)) {
      const parsed = JSON.parse(readFileSync(mcpPath, "utf8"));
      const validated = mcpMod.validateMcpServerConfig("check-server", parsed.mcpServers?.["check-server"]);
      mcpOk = Array.isArray(validated?.args) && validated.args.includes("check-server.mjs");
    }
    return {
      instructions: agentsFiles.some(file => file.content.includes("check-instructions")),
      rules: agentsFiles.some(file => file.content.includes("check-rule")),
      skills: loader.getSkills().skills.some((skill: { name: string }) => skill.name === "check-skill"),
      commands: loader.getPrompts().prompts.some((prompt: { content: string }) => prompt.content.includes("command-triggered")),
      hooks: ext.errors.length === 0 && ext.extensions.some((item: { path: string; handlers: Map<string, unknown> }) =>
        item.path.endsWith("/extensions/canonfig.ts") && item.handlers.has("tool_result")),
      mcp: mcpOk,
      settings: globalSettings.defaultModel === "check-model",
      preservation: globalSettings.theme === "dark",
      paths: Object.hasOwn(files, agentDir.slice("/home/node/".length) + "/AGENTS.md"),
    };
  }
  if (id === "qwen") return discoverQwen();
  if (id === "oh-my-pi") return discoverOmp();
  if (id === "grok-build") return discoverGrok();
  if (id === "copilot-cli") return discoverCopilot();
  if (id === "factory-droid") return discoverDroid();
  if (id === "amp") return discoverAmp();
  if (id === "kimi") return discoverKimi();
  if (id === "devin") return discoverDevin();
  if (id === "cursor") return discoverCursor();
  if (id === "antigravity") return discoverAntigravity();
  if (id === "zcode") return discoverZcode();
  const configRun = spawnSync(id!, ["debug", "config"], { encoding: "utf8" });
  if (configRun.error) throw configRun.error;
  if (configRun.status !== 0) {
    // A config rejection blocks the other reads. Only the named feature can qualify for repair.
    const diagnostic = configRun.stderr + configRun.stdout;
    if (configRun.status === 1 && /invalid config|config(?:uration)? is invalid/i.test(diagnostic) &&
      /\bmcp(?:Servers)?\.check-server\b/.test(diagnostic)) return { mcp: false };
    throw new Error(diagnostic.slice(0, 400));
  }
  const debug = (what: string) => execFileSync(id!, ["debug", what], { encoding: "utf8" });
  const config = JSON.parse(configRun.stdout);
  const cfgPath = `.config/${id}/${id}.json`;
  let instructions = false;
  let rules = false;
  if (id === "opencode" && existsSync(cfgPath)) {
    const loopbackCfg = {
      ...JSON.parse(readFileSync(cfgPath, "utf8")),
      provider: { openai: { options: { baseURL: "http://127.0.0.1:3111/v1", apiKey: "fixture" } } },
      model: "openai/gpt-4o",
    };
    writeFileSync(cfgPath, JSON.stringify(loopbackCfg));
    mkdirSync("work", { recursive: true });
    const bodies: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      bodies.push(body);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Inspection complete" } }));
    });
    server.listen(3111, "127.0.0.1");
    await once(server, "listening");
    const child = spawn(id!, ["run", "--pure", "probe"], {
      cwd: "work", env: { ...process.env, OPENAI_API_KEY: "fixture" }, stdio: "ignore",
    });
    const timer = setTimeout(() => { child.kill(); }, 20_000);
    await once(child, "exit");
    clearTimeout(timer);
    server.close();
    const all = bodies.join("\n");
    instructions = all.includes("check-instructions");
    rules = all.includes("check-rule");
  }
  return {
    paths: Object.hasOwn(files, /^config\s+\/home\/node\/(.+)$/m.exec(debug("paths"))?.[1] + "/AGENTS.md"),
    instructions,
    rules,
    agents: config.agent?.["check-agent"]?.prompt?.includes("Run check-agent.") === true,
    commands: config.command?.["check-command"]?.template?.includes("command-triggered") === true,
    skills: JSON.parse(debug("skill")).some((skill: { name: string }) => skill.name === "check-skill"),
    mcp: config.mcp?.["check-server"]?.command?.includes("check-server.mjs") === true,
    settings: config.model === "openai/check-model",
    preservation: config.username === "canonfig-keep",
  };
}
