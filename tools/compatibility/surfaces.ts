import { NATIVE_PLUGIN_HARNESSES, nativeManifestPath, nativePluginDigest, type NativePluginManifest } from "../../src/projection/native-plugin.ts";
import { checkSchema, checkSkill } from "./references.ts";
import { parseMarkdownDocument } from "../../src/projection/frontmatter.ts";
import { Effect } from "effect";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { loadCanonicalFiles } from "../../src/projection/folder.ts";
import type { HarnessAdapter, RootContext } from "../../src/projection/harness.ts";
import { supportedCategories } from "../../src/projection/layout-metadata.ts";
import type { SurfaceCategory } from "../../src/projection/model.ts";
import { projectSurfaces } from "../../src/projection/plan.ts";
import { editConfigText, parseConfigDocument, serializeConfigDocument } from "../../src/synchronization/config-codec.ts";

const markers = {
  plugins: "check-plugin",
  instructions: "check-instructions",
  rules: "check-rule",
  skills: "check-skill",
  agents: "check-agent",
  commands: "check-command",
  hooks: "check-hook",
  mcp: "check-server",
  settings: "check-model",
} satisfies Record<SurfaceCategory, string>;

const nativeSettings = new Map<string, Record<string, string | boolean>>([
  ["pi", { defaultModel: "check-model" }],
  ["opencode", { model: "openai/check-model" }],
  ["kilo", { model: "openai/check-model" }],
  ["oh-my-pi", { hideThinkingBlock: true }],
  ["grok-build", { "compat.claude.skills": false }],
  ["copilot-cli", { banner: "never" }],
  ["factory-droid", { model: "check-model" }],
  ["kimi", { default_model: "check-model" }],
  ["zcode", { "ui.locale": "en-US" }],
]);

export function sampleFiles(adapter: HarnessAdapter) {
  const id = adapter.descriptor.id;
  const settings = nativeSettings.get(id);
  const base = {
    version: 1, harnesses: [id],
    hooks: [{ id: "check-hook", event: "after_tool", run: ["hooks/check.sh"], timeoutMs: 5000 }],
    mcp: { "check-server": { transport: "stdio", command: "node", args: ["check-server.mjs"], env: { SAMPLE: "fixture" } } },
  };
  const config = settings ? { ...base, settings: { [id]: settings } } : base;
  return {
    "canonfig.jsonc": JSON.stringify(config),
    "AGENTS.md": "Follow check-instructions.\n",
    "rules/check-rule.md": '---\ndescription: check-rule\npaths: ["**/*.ts"]\n---\nUse check-rule.\n',
    "skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nApply check-skill.\n",
    "agents/check-agent.md": id === "zcode"
      ? "---\ndescription: |-\n  check-agent agent-discovered\n  second line detail\ntools: [read, search, mcp]\n---\nRun check-agent.\n"
      : "---\ndescription: check-agent agent-discovered\ntools: [read, search]\n---\nRun check-agent.\n",
    "commands/check-command.md": id === "zcode"
      ? "---\ndescription: |-\n  check-command\n  second line detail\nargumentHint: |-\n  [scope]\n  [target]\n---\nUse check-command command-triggered.\n"
      : "---\ndescription: check-command\n---\nUse check-command command-triggered.\n",
    "hooks/check.sh": '#!/bin/sh\nprintf "%s" "${CANONFIG_PRESERVED:-ran}" > /tmp/canonfig-hook-ran\n',
  };
}

async function sample(home: string, adapter: HarnessAdapter) {
  const files: Record<string, string> = sampleFiles(adapter);
  const harness = NATIVE_PLUGIN_HARNESSES.find(id => id === adapter.descriptor.id);
  if (harness) {
    const module = nativeManifestPath(harness) === "package.json";
    const manifest: NativePluginManifest = { version: 1, variants: [{ id: harness, harness, platforms: ["linux"], directory: "package", entry: module ? "index.ts" : undefined }] };
    const payload = { [`package/${nativeManifestPath(harness)}`]: JSON.stringify({ name: "check-plugin" }) };
    if (module) payload["package/index.ts"] = "export default function check() {}";
    const digest = nativePluginDigest(manifest, Object.entries(payload).map(([path, text]) => ({ path, content: new TextEncoder().encode(text), executable: false })));
    files["plugins/check-plugin/plugin.jsonc"] = JSON.stringify({ ...manifest, review: { reviewer: "fixture", digest } });
    for (const [path, content] of Object.entries(payload)) files[`plugins/check-plugin/${path}`] = content;
  }
  return loadCanonicalFiles(posix.join(home, ".canonfig"), new Map(Object.entries(files).map(([path, value]) =>
    [path, { content: new TextEncoder().encode(value), executable: path.endsWith(".sh") }])));
}

export interface Evidence {
  feature: SurfaceCategory | "paths" | "preservation";
  local: "verified" | "failed";
  upstream: "verified" | "failed" | "unverifiable";
  level?: "behavioral" | "native" | "schema" | "local";
  detail: string;
}

export async function checkSurfaces(adapter: HarnessAdapter, independent = false) {
  const home = await mkdtemp(posix.join(tmpdir(), "canonfig-check-"));
  const id = adapter.descriptor.id;
  const context: RootContext = { home, appData: home + "/.config", platform: "linux", join: posix.join, environment: () => undefined };
  const machine = linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }], credentialDirectory: home + "/credentials" });
  const rows: Evidence[] = [];
  try {
    const loaded = await sample(home, adapter);
    const layout = adapter.layout(context, loaded.model);
    let mcpPath: string | undefined;
    let settingsPath: string | undefined;
    let configs = 0;
    let repeated = 0;
    const setting = id === "grok-build" ? "model.check-model.base_url" : id === "qwen" ? "model.name" : "model";
    const settingValue = id === "grok-build" ? "http://127.0.0.1:3111" : id === "opencode" ? "openai/check-model" : "check-model";
    for (const feature of supportedCategories(adapter, layout)) {
      const model = {
        ...loaded.model,
        surfaces: { [id]: [feature] },
        settings: { [id]: [{ path: setting, value: settingValue }] },
      };
      const row: Evidence = { feature, local: "verified", upstream: "unverifiable", detail: "" };
      rows.push(row);
      try {
        const plan = await Effect.runPromise(projectSurfaces({ ...loaded, model }, context, [], new Set()).pipe(Effect.provide(machine)));
        row.detail = plan.surfaces.map(item => item.surface.target.replace(home, "~")).join(", ");
        const outputs: string[] = [];
        for (const { surface, content } of plan.surfaces) {
          if (content.kind === "config" && surface.kind === "config") {
            if (feature === "mcp") mcpPath = posix.relative(home, surface.target);
            if (feature === "settings") settingsPath = posix.relative(home, surface.target);
            configs++;
            const original = serializeConfigDocument(surface.format, { local_key: "keep" });
            const edit = { sets: content.keys };
            const text = editConfigText(surface.format, original, edit);
            const document = parseConfigDocument(surface.format, text);
            if (document.local_key !== "keep" || editConfigText(surface.format, text, edit) !== text) {
              throw new Error("Unrelated setting changed or repeat edit differed");
            }
            repeated++;
            outputs.push(text);
            delete document.local_key;
            if (independent) await checkSchema(row, posix.relative(home, surface.target), document);
          } else {
            const files = content.kind === "directory" ? content.files :
              content.kind === "file" ? [{ path: surface.target, content: content.content }] : [];
            for (const file of files) {
              const text = file.content instanceof Uint8Array ? new TextDecoder().decode(file.content) : file.content;
              outputs.push(text);
              if (file.path.endsWith(".md")) parseMarkdownDocument(text);
              if (file.path.endsWith(".json") || file.path.endsWith(".toml")) {
                const document = parseConfigDocument(file.path.endsWith(".json") ? "json" : "toml", text);
                if (independent) await checkSchema(row, posix.relative(home, surface.target), document);
              }
              if (independent && posix.basename(file.path) === "SKILL.md") {
                await checkSkill(row, home, posix.join(surface.target, file.path), file.content);
              }
            }
          }
        }
        if (!outputs.join("").includes(markers[feature])) throw new Error("Missing fixture in projection");
      } catch (error) {
        row.local = "failed";
        row.detail = String(error);
      }
    }
    rows.push({ feature: "paths", local: layout.root.startsWith(home + "/") ? "verified" : "failed", upstream: "unverifiable", detail: layout.root.replace(home, "~") });
    rows.push({ feature: "preservation", local: configs > 0 && repeated === configs ? "verified" : "failed", upstream: "unverifiable", detail: repeated + "/" + configs + " shared config edits repeated" });
    return { rows, mcpPath, settingsPath };
  } finally {
    await rmdir(home);
  }
}
