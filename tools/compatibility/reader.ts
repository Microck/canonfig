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
  mkdirSync("work");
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
      "-m", "gpt-5.4", "--ephemeral", "--skip-git-repo-check", "probe"], {
    cwd: "work", stdio: "ignore", env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:3111",
      ANTHROPIC_API_KEY: "fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
  });
  const [code] = await once(child, "exit");
  server.close();
  const [first, second] = turns;
  if (!first || (claude && (code !== 0 || !second?.includes("file-read-marker")))) throw new Error("Missing model turn");
  return {
    instructions: first.includes("check-instructions"),
    skills: first.includes("Check skill discovery"),
    agents: first.includes("agent-discovered"),
    commands: first.includes("command-triggered"),
    rules: !first.includes("Use check-rule.") && second?.includes("Use check-rule.") === (extension === "ts"),
    hooks: existsSync("/tmp/canonfig-hook-ran"),
  };
}

console.log(JSON.stringify(extension ? await behavior() : await discover()));

async function discover() {
  if (id === "pi") {
    const modulePath = "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
    const pi = await import(modulePath);
    const loader = new pi.DefaultResourceLoader({ cwd: "/tmp", agentDir: pi.getAgentDir(), noExtensions: true });
    await loader.reload();
    return {
      instructions: loader.getAgentsFiles().agentsFiles.some((file: { content: string }) => file.content.includes("check-instructions")),
      skills: loader.getSkills().skills.some((skill: { name: string }) => skill.name === "check-skill"),
      commands: loader.getPrompts().prompts.some((prompt: { content: string }) => prompt.content.includes("command-triggered")),
      paths: Object.hasOwn(files, pi.getAgentDir().slice("/home/node/".length) + "/AGENTS.md"),
    };
  }
  const qwen = id === "qwen";
  const configRun = spawnSync(id!, qwen ? ["mcp", "list"] : ["debug", "config"], { encoding: "utf8" });
  if (configRun.error) throw configRun.error;
  if (configRun.status !== 0) {
    // A config rejection blocks the other reads. Only the named feature can qualify for repair.
    const diagnostic = configRun.stderr + configRun.stdout;
    if (configRun.status === 1 && /invalid config|config(?:uration)? is invalid/i.test(diagnostic) &&
      /\bmcp(?:Servers)?\.check-server\b/.test(diagnostic)) return { mcp: false };
    throw new Error(diagnostic.slice(0, 400));
  }
  if (qwen) return { mcp: configRun.stdout.includes("check-server: node check-server.mjs") };
  const debug = (what: string) => execFileSync(id!, ["debug", what], { encoding: "utf8" });
  const config = JSON.parse(configRun.stdout);
  return {
    paths: Object.hasOwn(files, /^config\s+\/home\/node\/(.+)$/m.exec(debug("paths"))?.[1] + "/AGENTS.md"),
    agents: config.agent?.["check-agent"]?.prompt?.includes("Run check-agent.") === true,
    commands: config.command?.["check-command"]?.template?.includes("command-triggered") === true,
    skills: JSON.parse(debug("skill")).some((skill: { name: string }) => skill.name === "check-skill"),
    mcp: config.mcp?.["check-server"]?.command?.includes("check-server.mjs") === true,
  };
}
