import { readFileSync } from "node:fs";
import { controlled } from "./repair.ts";
import { checkSurfaces } from "./surfaces.ts";
import { syncFixture } from "./sync.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { posix } from "node:path";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { emptyModel } from "../../src/projection/detect.ts";
import { renderConfigDocument } from "../../src/synchronization/config-codec.ts";

const clients = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
};

const discovery = {
  pi: "@earendil-works/pi-coding-agent", opencode: "opencode-ai", qwen: "@qwen-code/qwen-code", kilo: "@kilocode/cli",
  "oh-my-pi": "@oh-my-pi/pi-coding-agent", "grok-build": "@xai-official/grok", "copilot-cli": "@github/copilot",
};
export const packages = { ...clients, ...discovery };
export type NativeTarget = keyof typeof packages;
export function isNativeTarget(id: string): id is NativeTarget {
  return Object.hasOwn(packages, id);
}
type Files = Record<string, string>;
type Findings = Record<string, boolean>;

const home = "/home/node";
const marker = "canonfig-fixture.mjs";
const name = "canonfig-check";

export function fixture(id: keyof typeof clients) {
  const adapter = adapterFor(id);
  const folder = home + "/.canonfig";
  const model = {
    ...emptyModel(folder), harnesses: [id],
    mcp: [[name, { transport: "stdio", command: "node", args: [marker], env: {} }]] as const,
    mcpPermissionNames: [name],
  };
  const layout = adapter.layout({
    platform: "linux", home, appData: home + "/.config", environment: () => undefined, join: posix.join,
  }, model);
  const projection = adapter.project(model, layout, { platform: "linux", folder, hookRunner: folder + "/runner" });
  const config = projection.contents.find(item => item.kind === "config");
  const surface = layout.surfaces.find(item => item.id === config?.surface);
  if (!config || surface?.kind !== "config") throw new Error("Missing MCP projection for " + id);
  return { path: surface.target, bytes: renderConfigDocument({ format: surface.format, keys: config.keys }) };
}

function buildImage(id: NativeTarget, version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable version");
  const pkg = packages[id];
  const dockerfile = id === "oh-my-pi"
    ? `FROM oven/bun:1-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
ENV BUN_INSTALL=/usr/local HOME=/home/node
RUN bun install -g ${pkg}@${version} && mkdir -p /home/node && chown bun:bun /home/node
WORKDIR /home/node
USER bun
`
    : `FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN npm install -g --no-audit --no-fund ${pkg}@${version}
WORKDIR /home/node
USER node
`;
  return execFileSync("docker", ["build", "--quiet", "-"], {
    encoding: "utf8", timeout: 240_000, input: dockerfile,
  }).trim();
}

function inspectFile(image: string, script: string, args: string[], input: string | Uint8Array) {
  const run = spawnSync("docker", ["run", "--rm", "-i", "--network=none", "--cap-drop=ALL",
    "--memory=1g", "--pids-limit=128", image, "timeout", "45", "sh", "-ec", script, "probe", ...args],
    { input, encoding: "utf8", timeout: 60_000 });
  if (run.error || run.status === null || run.status >= 124) throw new Error("Native inspection unavailable");
  return run;
}

function inspectMcp(id: keyof typeof clients, image: string) {
  const { path, bytes } = fixture(id);
  const cli = id === "codex" ? "codex" : "claude";
  function inspect(native: boolean) {
    const run = inspectFile(image,
      native ? `"$1" mcp add ${id === "claude-code" ? "-s user" : ""} "$2" -- node "$3" >/dev/null; "$1" mcp get "$2"` :
        'mkdir -p "$(dirname "$4")"; cat > "$4"; "$1" mcp get "$2"',
      [cli, name, marker, path], bytes);
    return run.status === 0 && run.stdout.includes(marker);
  }
  if (inspect(false)) return "pass";
  if (!inspect(true)) return "inconclusive";
  return inspect(false) ? "inconclusive" : "rejected";
}

function read(image: string, id: NativeTarget, files: Files, extension = ""): Findings {
  const script = readFileSync(new URL("./reader.ts", import.meta.url), "utf8");
  const cmd = id === "oh-my-pi"
    ? 'printf "%s" "$1" > /tmp/reader.ts && bun /tmp/reader.ts "$2" "$3"'
    : 'node --input-type=module-typescript -e "$1" -- probe "$2" "$3"';
  const run = inspectFile(image, cmd, [script, id, extension], JSON.stringify(files));
  if (run.status !== 0) throw new Error("Native reader failed: " + run.stderr.slice(0, 400));
  return JSON.parse(run.stdout);
}

const openCodeControl = (id: "opencode" | "kilo") => ({
  [`.config/${id}/AGENTS.md`]: "Read.",
  [`.config/${id}/agents/check-agent.md`]: "---\ndescription: Check\nmode: subagent\n---\nRun check-agent.",
  [`.config/${id}/commands/check-command.md`]: "command-triggered",
  [`.config/${id}/skills/check-skill/SKILL.md`]: "---\nname: check-skill\ndescription: Check\n---\nRead.",
  [`.config/${id}/${id}.json`]: JSON.stringify({
    username: "canonfig-keep",
    model: "openai/check-model",
    mcp: { "check-server": { type: "local", command: ["node", "check-server.mjs"] } },
  }),
});

const controls = {
  opencode: openCodeControl("opencode"),
  kilo: openCodeControl("kilo"),
  pi: {
    ".pi/agent/AGENTS.md": "check-instructions\nSee check-rule.",
    ".pi/agent/prompts/check-command.md": "command-triggered",
    ".pi/agent/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check\n---\nRead.",
    ".pi/agent/extensions/canonfig.ts": 'export default function(pi) { pi.on("tool_result", () => {}); }\n',
    ".pi/agent/mcp.json": JSON.stringify({ mcpServers: { "check-server": { command: "node", args: ["check-server.mjs"] } } }),
    ".pi/agent/settings.json": JSON.stringify({ defaultModel: "check-model", theme: "dark" }),
  },
  qwen: {
    ".qwen/QWEN.md": "Follow check-instructions.\nSee check-rule.\n",
    ".qwen/commands/check-command.md": "---\ndescription: check-command\n---\nUse command-triggered.\n",
    ".qwen/settings.json": JSON.stringify({
      model: { name: "preserved-model" },
      mcpServers: { "check-server": { command: "node", args: ["check-server.mjs"] } },
      hooks: { PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "touch /tmp/canonfig-hook-ran" }] }] },
    }),
  },
  codex: {
    ".codex/AGENTS.md": "check-instructions\nSee check-rule.",
    ".codex/agents/check-agent.toml": 'name="check-agent"\ndescription="agent-discovered"\ndeveloper_instructions="Read."',
    ".codex/config.toml": 'model = "gpt-5.4-preserved"\n[mcp_servers.check-server]\ncommand = "node"\nargs = ["check-server.mjs"]\n',
  },
  "claude-code": {
    ".claude.json": JSON.stringify({ mcpServers: { "check-server": { type: "stdio", command: "node", args: ["check-server.mjs"] } } }),
    ".claude/CLAUDE.md": "check-instructions",
    ".claude/agents/check-agent.md": "---\nname: check-agent\ndescription: agent-discovered\n---\nRead.",
    ".claude/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.",
    ".claude/commands/check-command.md": "command-triggered",
    ".claude/rules/check-rule.md": '---\npaths: ["**/*.ts"]\n---\nUse check-rule.',
    ".claude/settings.json": JSON.stringify({
      env: { CANONFIG_PRESERVED: "keep" },
      hooks: { PostToolUse: [
        { matcher: "Read", hooks: [{ type: "command", command: 'printf "%s" "${CANONFIG_PRESERVED:-ran}" > /tmp/canonfig-hook-ran' }] },
      ] },
    }),
  },
  "oh-my-pi": {
    ".omp/agent/AGENTS.md": "Follow check-instructions.\n",
    ".omp/agent/rules/check-rule.md": '---\ndescription: check-rule\nglobs:\n  - "**/*.ts"\n---\nUse check-rule.\n',
    ".omp/agent/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.",
    ".omp/agent/agents/check-agent.md": "---\nname: check-agent\ndescription: agent-discovered\n---\nRun check-agent.",
    ".omp/agent/commands/check-command.md": "---\ndescription: check-command\n---\nUse command-triggered.",
    ".omp/agent/extensions/canonfig.ts": 'export default function(pi) { pi.on("tool_result", () => {}); }\n',
    ".omp/agent/mcp.json": JSON.stringify({ mcpServers: { "check-server": { type: "stdio", command: "node", args: ["check-server.mjs"] } } }),
    ".omp/agent/config.yml": "hideThinkingBlock: true\ndefaultThinkingLevel: low\n",
  },
  "grok-build": {
    ".grok/AGENTS.md": "Follow check-instructions.\nSee check-rule.\n",
    ".grok/commands/check-command.md": "---\ndescription: check-command\n---\nUse command-triggered.\n",
    ".grok/agents/check-agent.md": "---\nname: check-agent\ndescription: agent-discovered\n---\nRun check-agent.\n",
    ".agents/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.\n",
    ".grok/hooks/canonfig.json": JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "touch /tmp/canonfig-hook-ran" }] }] },
    }),
    ".grok/config.toml": '[compat.claude]\nskills = false\n[compat.cursor]\nskills = false\n[mcp_servers.check-server]\ncommand = "node"\nargs = ["check-server.mjs"]\n',
  },
  "copilot-cli": {
    ".copilot/copilot-instructions.md": "Follow check-instructions.\n",
    ".copilot/instructions/check-rule.instructions.md": '---\ndescription: check-rule\napplyTo: "**/*.ts"\n---\nUse check-rule.\n',
    ".copilot/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.\n",
    ".copilot/skills/check-command/SKILL.md": "---\nname: check-command\ndescription: check-command\n---\nUse command-triggered.\n",
    ".copilot/mcp-config.json": JSON.stringify({ mcpServers: { "check-server": { type: "local", command: "node", args: ["check-server.mjs"], tools: ["*"] } } }),
    ".copilot/settings.json": JSON.stringify({ banner: "never", theme: "dim" }),
  },
} satisfies Record<NativeTarget, Files>;

export type Verdict = "pass" | "rejected" | "inconclusive";

export function probe(id: NativeTarget, version: string, files: Files) {
  const image = buildImage(id, version);
  const statuses: Record<string, Verdict> = {};
  if (id === "codex" || id === "claude-code") statuses.mcp = inspectMcp(id, image);
  const features = controlled[id].filter(feature => !Object.hasOwn(statuses, feature));
  function exercise(input: Files) {
    if (Object.hasOwn(discovery, id)) return read(image, id, input);
    const positive = read(image, id, input, "ts");
    if (id === "claude-code") {
      const negative = read(image, id, input, "py");
      positive.rules = positive.rules && negative.rules;
    }
    return positive;
  }
  try {
    const first = exercise(files);
    const missing = features.filter(feature => first[feature] !== true);
    for (const feature of features) statuses[feature] = first[feature] === true ? "pass" : "inconclusive";
    if (missing.length) {
      const control = exercise(controls[id]);
      const retry = exercise(files);
      for (const feature of missing) {
        if (first[feature] === false && control[feature] === true && retry[feature] === false) statuses[feature] = "rejected";
      }
    }
  } catch (error) {
    console.error(error);
    for (const feature of features) statuses[feature] ??= "inconclusive";
  }
  return statuses;
}

if (import.meta.main) {
  const [id, ...versions] = process.argv.slice(2);
  if (!id || !isNativeTarget(id) || versions.length !== 2) throw new Error("Supply a native target and two versions");
  const adapter = adapterFor(id);
  const { mcpPath, settingsPath } = await checkSurfaces(adapter);
  if (!mcpPath) throw new Error("Missing MCP destination");
  const files = await syncFixture(adapter, mcpPath, settingsPath);
  for (const version of versions) {
    const statuses = probe(id, version, files);
    console.log(id, version, statuses);
    if (Object.values(statuses).some(status => status !== "pass")) process.exitCode = 1;
  }
}
