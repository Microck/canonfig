import { readFileSync } from "node:fs";
import { controlled, liveFeatures } from "./repair.ts";
import { checkSurfaces } from "./surfaces.ts";
import { syncFixture } from "./sync.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { posix } from "node:path";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { emptyModel } from "../../src/projection/detect.ts";
import { renderConfigDocument } from "../../src/synchronization/config-codec.ts";

const NODE_IMAGE = "node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const BUN_IMAGE = "oven/bun:1-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643";
const PYTHON_IMAGE = "python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016";

const clients = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
};

const discovery = {
  pi: "@earendil-works/pi-coding-agent", opencode: "opencode-ai", qwen: "@qwen-code/qwen-code", kilo: "@kilocode/cli",
  "oh-my-pi": "@oh-my-pi/pi-coding-agent", "grok-build": "@xai-official/grok", "copilot-cli": "@github/copilot",
  "factory-droid": "@factory/cli", amp: "@sourcegraph/amp",
};
export const packages = { ...clients, ...discovery };
export type NativeTarget = keyof typeof packages | "hermes" | "zcode";
export type LiveTarget = keyof typeof liveFeatures;
export function isNativeTarget(id: string): id is NativeTarget {
  return Object.hasOwn(packages, id) || id === "hermes" || id === "zcode";
}
export function isLiveTarget(id: string): id is LiveTarget {
  return Object.hasOwn(liveFeatures, id);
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

function dockerBuild(dockerfile: string) {
  return execFileSync("docker", ["build", "--quiet", "-"], {
    encoding: "utf8", timeout: 240_000, input: dockerfile,
  }).trim();
}

function buildImage(id: NativeTarget, version: string) {
  if (!/^\d+\.\d+\.\d+(?:-g[0-9a-f]+)?$/.test(version)) throw new Error("Expected a stable version");
  if (id === "oh-my-pi") {
    return dockerBuild(`FROM ${BUN_IMAGE}
ENV BUN_INSTALL=/usr/local HOME=/home/node
RUN bun install -g @oh-my-pi/pi-coding-agent@${version} && mkdir -p /home/node && chown bun:bun /home/node
WORKDIR /home/node
USER bun
`);
  }
  if (id === "hermes") {
    return dockerBuild(`FROM ${PYTHON_IMAGE}
RUN apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir -q pyyaml ruamel.yaml
RUN mkdir -p /app && curl -fsSL --retry 3 https://codeload.github.com/NousResearch/hermes-agent/tar.gz/refs/tags/v${version} | tar -xz --strip-components=1 -C /app
RUN useradd -m -d /home/node node
WORKDIR /home/node
USER node
`);
  }
  if (id === "zcode") {
    return dockerBuild(`FROM ${NODE_IMAGE}
RUN apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /deps && npm install --prefix /deps --no-audit --no-fund zod tsx
RUN mkdir -p /app && curl -fsSL --retry 3 https://codeload.github.com/zai-org/ZCode/tar.gz/refs/tags/v${version} | tar -xz --strip-components=1 -C /app
RUN ln -s /deps/node_modules /app/node_modules && mkdir -p /deps/node_modules/@zcode/contracts /deps/node_modules/@zcode/shared && ln -s /app/apps/zcode-cli/packages/contracts/src /deps/node_modules/@zcode/contracts/src && ln -s /app/packages/shared/src /deps/node_modules/@zcode/shared/src && printf '%s' 'export * from "./src/time/local-date.ts"; export * from "./src/interfaces/context-source.port.ts"; export * from "./src/skills/index.ts";' > /deps/node_modules/@zcode/contracts/entry.ts && printf '%s' '{"name":"@zcode/contracts","type":"module","exports":{".":"./entry.ts"}}' > /deps/node_modules/@zcode/contracts/package.json && printf '%s' '{"name":"@zcode/shared","type":"module","exports":{".":"./src/skill-scan-policy.ts","./*":"./src/*.ts"}}' > /deps/node_modules/@zcode/shared/package.json
WORKDIR /home/node
USER node
`);
  }
  if (id === "factory-droid") {
    return dockerBuild(`FROM ${NODE_IMAGE}
RUN apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://downloads.factory.ai/factory-cli/releases/${version}/linux/x64/droid -o /usr/local/bin/droid && chmod 755 /usr/local/bin/droid
WORKDIR /home/node
USER node
`);
  }
  const pkg = packages[id];
  return dockerBuild(`FROM ${NODE_IMAGE}
RUN npm install -g --no-audit --no-fund ${pkg}@${version}
WORKDIR /home/node
USER node
`);
}

function buildLiveImage(id: LiveTarget) {
  const installer = id === "kimi"
    ? "curl -fsSL https://code.kimi.com/kimi-code/install.sh | KIMI_NO_MODIFY_PATH=1 bash"
    : id === "devin"
      ? "(curl -fsSL https://cli.devin.ai/install.sh | bash || true) && test -x /home/node/.local/bin/devin"
      : id === "cursor"
        ? "curl -fsSL https://cursor.com/install | bash"
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
  return dockerBuild(`FROM ${NODE_IMAGE}
RUN apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /home/node
USER node
ENV PATH="/home/node/.local/bin:/home/node/.kimi-code/bin:$PATH"
ARG LIVE_RUN=${Date.now()}
RUN ${installer}
`);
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

const hermesReader = `
import json, os, pathlib, sys
sys.path.insert(0, "/app")
files = json.load(sys.stdin)
for rel, text in files.items():
  p = pathlib.Path("/home/node") / rel
  p.parent.mkdir(parents=True, exist_ok=True)
  p.write_text(text)
import hermes_constants as hc
from hermes_cli import config as hcfg
default_home = str(hc.get_hermes_home())
doc = hcfg.load_config() or {}
alt_dir = pathlib.Path("/tmp/alt-hermes")
alt_dir.mkdir(parents=True, exist_ok=True)
if ".hermes/config.yaml" in files:
  (alt_dir / "config.yaml").write_text(files[".hermes/config.yaml"])
os.environ["HERMES_HOME"] = str(alt_dir)
alt_home = str(hc.get_hermes_home())
mcp_server = (doc.get("mcp_servers") or {}).get("check-server") or {}
hooks = (doc.get("hooks") or {}).get("post_tool_call") or []
print(json.dumps({
  "paths": default_home == "/home/node/.hermes" and alt_home == "/tmp/alt-hermes",
  "mcp": isinstance(mcp_server.get("args"), list) and "check-server.mjs" in mcp_server.get("args"),
  "hooks": isinstance(hooks, list) and len(hooks) > 0,
  "preservation": doc.get("local_key") == "keep",
}))
`;

function read(image: string, id: NativeTarget | LiveTarget, files: Files, extension = ""): Findings {
  if (id === "hermes") {
    const run = inspectFile(image, 'python3 -c "$1"', [hermesReader], JSON.stringify(files));
    if (run.status !== 0) throw new Error("Native reader failed: " + run.stderr.slice(0, 400));
    return JSON.parse(run.stdout);
  }
  const script = readFileSync(new URL("./reader.ts", import.meta.url), "utf8");
  const cmd = id === "oh-my-pi"
    ? 'printf "%s" "$1" > /tmp/reader.ts && bun /tmp/reader.ts "$2" "$3"'
    : id === "zcode"
      ? 'printf "%s" "$1" > /tmp/reader.mts && /deps/node_modules/.bin/tsx /tmp/reader.mts "$2" "$3"'
      : 'node --input-type=module-typescript -e "$1" -- probe "$2" "$3"';
  const run = inspectFile(image, cmd, [script, id, extension], JSON.stringify(files));
  if (run.status !== 0) throw new Error("Native reader failed: " + run.stderr.slice(0, 400));
  return JSON.parse(run.stdout);
}

const openCodeControl = (id: "opencode" | "kilo") => ({
  [`.config/${id}/AGENTS.md`]: "Follow check-instructions.\nSee check-rule.\n",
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
    ".copilot/agents/check-agent.agent.md": "---\ndescription: agent-discovered\ntools: [read]\n---\nRun check-agent.\n",
    ".copilot/hooks/canonfig.json": JSON.stringify({
      version: 1,
      hooks: { postToolUse: [{ type: "command", bash: "touch /tmp/canonfig-hook-ran", powershell: "echo ok", matcher: ".*" }] },
    }),
    ".copilot/mcp-config.json": JSON.stringify({ mcpServers: { "check-server": { type: "local", command: "node", args: ["check-server.mjs"], tools: ["*"] } } }),
    ".copilot/settings.json": JSON.stringify({ banner: "never", theme: "dim" }),
  },
  "factory-droid": {
    ".factory/mcp.json": JSON.stringify({ mcpServers: { "check-server": { type: "stdio", command: "node", args: ["check-server.mjs"] } } }),
    ".factory/settings.json": JSON.stringify({ model: "check-model" }),
    ".factory/hooks.json": JSON.stringify({ PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "touch /tmp/canonfig-hook-ran" }] }] }),
  },
  hermes: {
    ".hermes/config.yaml": "local_key: keep\nmcp_servers:\n  check-server:\n    command: node\n    args:\n      - check-server.mjs\nhooks:\n  post_tool_call:\n    - command: touch /tmp/canonfig-hook-ran\n      timeout: 5\n",
  },
  amp: {
    ".config/amp/settings.json": JSON.stringify({ "amp.mcpServers": { "check-server": { command: "node", args: ["check-server.mjs"] } } }),
  },
  kimi: {
    ".kimi-code/config.toml": 'default_model = "check-model"\n[[hooks]]\nevent = "PostToolUse"\ncommand = "touch /tmp/canonfig-hook-ran"\ntimeout = 5\n',
  },
  devin: {
    ".config/devin/AGENTS.md": "Follow check-instructions.\n",
    ".devin/rules/check-rule.md": '---\ndescription: check-rule\nglobs: ["**/*.ts"]\n---\nUse check-rule.\n',
    ".agents/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.\n",
    ".agents/skills/check-command/SKILL.md": "---\nname: check-command\ndescription: check-command\n---\nUse command-triggered.\n",
    ".config/devin/mcp_config.json": JSON.stringify({ mcpServers: { "check-server": { command: "node", args: ["check-server.mjs"] } } }),
  },
  cursor: {
    ".cursor/mcp.json": JSON.stringify({ mcpServers: { "check-server": { command: "node", args: ["check-server.mjs"] } } }),
  },
  antigravity: {
    ".gemini/antigravity-cli/agents/check-agent.md": "---\nname: check-agent\ndescription: agent-discovered\n---\nRun check-agent.\n",
  },
  zcode: {
    ".zcode/AGENTS.md": "Follow check-instructions.\nSee check-rule.\n",
    ".zcode/agents/check-agent.md": "---\nname: check-agent\ndescription: agent-discovered\ntools: [Read, Grep]\n---\nRun check-agent.\n",
    ".zcode/commands/check-command.md": "---\ndescription: check-command\n---\nUse command-triggered.\n",
    ".agents/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.\n",
    ".zcode/cli/config.json": JSON.stringify({
      ui: { locale: "en-US", theme: "dark" },
      mcp: { servers: { "check-server": { type: "stdio", command: "node", args: ["check-server.mjs"] } } },
      hooks: {
        enabled: true,
        events: { PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "touch /tmp/canonfig-hook-ran", timeoutMs: 5000 }] }] },
      },
    }),
  },
} satisfies Record<NativeTarget | LiveTarget, Files>;

export type Verdict = "pass" | "rejected" | "inconclusive";

function runControlled(id: NativeTarget | LiveTarget, image: string, features: readonly string[], files: Files, statuses: Record<string, Verdict>) {
  function exercise(input: Files) {
    if (id !== "codex" && id !== "claude-code") return read(image, id, input);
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
}

export function probe(id: NativeTarget, version: string, files: Files) {
  const image = buildImage(id, version);
  const statuses: Record<string, Verdict> = {};
  if (id === "codex" || id === "claude-code") statuses.mcp = inspectMcp(id, image);
  const features = controlled[id].filter(feature => !Object.hasOwn(statuses, feature));
  runControlled(id, image, features, files, statuses);
  return statuses;
}

export function probeLive(id: LiveTarget, files: Files) {
  const image = buildLiveImage(id);
  const statuses: Record<string, Verdict> = {};
  runControlled(id, image, liveFeatures[id], files, statuses);
  return statuses;
}

if (import.meta.main) {
  const [id, ...versions] = process.argv.slice(2);
  if (!id || (!isNativeTarget(id) && !isLiveTarget(id))) throw new Error("Supply a native or live target");
  const adapter = adapterFor(id);
  const { mcpPath, settingsPath } = await checkSurfaces(adapter);
  if (!mcpPath) throw new Error("Missing MCP destination");
  const files = await syncFixture(adapter, mcpPath, settingsPath);
  if (isLiveTarget(id)) {
    const statuses = probeLive(id, files);
    console.log(id, "latest", statuses);
    if (Object.values(statuses).some(status => status !== "pass")) process.exitCode = 1;
  } else {
    if (versions.length !== 2) throw new Error("Supply two versions for a native target");
    for (const version of versions) {
      const statuses = probe(id, version, files);
      console.log(id, version, statuses);
      if (Object.values(statuses).some(status => status !== "pass")) process.exitCode = 1;
    }
  }
}
