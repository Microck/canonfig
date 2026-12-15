import { Effect, Layer } from "effect";
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseConfigDocument, type ConfigDocument } from "../../src/synchronization/config-codec.ts";
import { Predicate } from "effect";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import type { HarnessAdapter } from "../../src/projection/harness.ts";
import { synchronizeLocal } from "../../src/projection/sync.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { sampleFiles } from "./surfaces.ts";

interface Seed {
  readonly text: string;
  readonly path: readonly string[];
  readonly expected: string | boolean;
}

const nativePreservedSeeds = new Map<string, Seed>([
  ["codex", { text: 'model = "gpt-5.4-preserved"\n', path: ["model"], expected: "gpt-5.4-preserved" }],
  ["claude-code", { text: '{"env":{"CANONFIG_PRESERVED":"keep"}}\n', path: ["env", "CANONFIG_PRESERVED"], expected: "keep" }],
  ["opencode", { text: '{"username":"canonfig-keep"}\n', path: ["username"], expected: "canonfig-keep" }],
  ["kilo", { text: '{"username":"canonfig-keep"}\n', path: ["username"], expected: "canonfig-keep" }],
  ["pi", { text: '{"theme":"dark"}\n', path: ["theme"], expected: "dark" }],
  ["qwen", { text: '{"model":{"name":"preserved-model"}}\n', path: ["model", "name"], expected: "preserved-model" }],
  ["oh-my-pi", { text: "defaultThinkingLevel: low\n", path: ["defaultThinkingLevel"], expected: "low" }],
  ["grok-build", { text: "[compat.cursor]\nskills = false\n", path: ["compat", "cursor", "skills"], expected: false }],
  ["copilot-cli", { text: '{"theme":"dim"}\n', path: ["theme"], expected: "dim" }],
  ["zcode", { text: '{"ui":{"theme":"dark"}}\n', path: ["ui", "theme"], expected: "dark" }],
]);

function readSeedValue(document: ConfigDocument, path: readonly string[]) {
  let current: unknown = document;
  for (const segment of path) {
    if (!Predicate.isObject(current)) return undefined;
    const entry = Object.entries(current).find(([key]) => key === segment);
    if (!entry) return undefined;
    current = entry[1];
  }
  return current;
}

function parseDocument(path: string, text: string): ConfigDocument {
  const format = path.endsWith(".toml") ? "toml" : path.endsWith(".yaml") || path.endsWith(".yml") ? "yaml" : "json";
  return parseConfigDocument(format, text);
}

function defaultSeed(path: string): Seed {
  return {
    text: path.endsWith(".toml") ? 'local_key = "keep"\n' : path.endsWith(".yaml") || path.endsWith(".yml") ? "local_key: keep\n" : '{"local_key":"keep"}\n',
    path: ["local_key"],
    expected: "keep",
  };
}

export async function syncFixture(adapter: HarnessAdapter, config: string, settingsConfig?: string) {
  for (const candidate of [config, settingsConfig].filter((value): value is string => value !== undefined)) {
    if (isAbsolute(candidate) || candidate.split("/").includes("..")) throw new Error("Config outside fixture home");
  }
  await using root = await mkdtempDisposable(join(tmpdir(), "canonfig-sync-"));
  const home = root.path;
  const id = adapter.descriptor.id;
  const state = join(home, ".canonfig/state.sqlite");
  const env = new Map([["HOME", home], ["PATH", join(home, "bin")], ["XDG_CACHE_HOME", join(home, ".cache")]]);
  const layer = Layer.merge(stateRepositoryLayer(state), linuxMachineStateLayer({
    environment: Array.from(env).map(([name, value]) => ({ name, value })),
    credentialDirectory: join(home, "credentials"),
  }));
  async function put(path: string, text: string, mode = 0o644) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { mode });
  }
  await put(join(home, "bin", adapter.descriptor.executables[0]!), "#!/bin/sh\nexit 0\n", 0o755);
  for (const [path, text] of Object.entries(sampleFiles(adapter))) {
    await put(join(home, ".canonfig", path), text, path.endsWith(".sh") ? 0o755 : 0o644);
  }
  const mcpFile = join(home, config);
  const separateSettings = settingsConfig !== undefined && settingsConfig !== config;
  const nativeSeed = nativePreservedSeeds.get(id);
  const usesSharedMcpSettings = ["codex", "opencode", "kilo", "qwen", "grok-build", "zcode"].includes(id);
  const mcpSeed = !separateSettings && usesSharedMcpSettings && nativeSeed ? nativeSeed : defaultSeed(config);
  await put(mcpFile, mcpSeed.text);
  const settingsFile = separateSettings && nativeSeed ? join(home, settingsConfig) : undefined;
  if (settingsFile && nativeSeed) await put(settingsFile, nativeSeed.text);

  async function apply() {
    const run = await Effect.runPromise(synchronizeLocal(state, "apply", {
      noBackup: true, environment: key => env.get(key),
    }).pipe(Effect.provide(layer)));
    if (run.outcome?.outcome !== "Converged") throw new Error(JSON.stringify(run.outcome));
    return {
      mcp: await readFile(mcpFile, "utf8"),
      settings: settingsFile ? await readFile(settingsFile, "utf8") : undefined,
    };
  }
  const first = await apply();
  const second = await apply();
  const mcpDoc = parseDocument(mcpFile, first.mcp);
  if (readSeedValue(mcpDoc, mcpSeed.path) !== mcpSeed.expected || !first.mcp.includes("check-server") || first.mcp !== second.mcp) {
    throw new Error("Sync lost a setting, missed the server or changed repeated output");
  }
  if (settingsFile && nativeSeed && first.settings !== undefined) {
    const settingsDoc = parseDocument(settingsFile, first.settings);
    if (readSeedValue(settingsDoc, nativeSeed.path) !== nativeSeed.expected || first.settings !== second.settings) {
      throw new Error("Sync lost a preserved setting or changed repeated settings output");
    }
  }
  const files: Record<string, string> = {};
  for (const file of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const relative = join(file.parentPath, file.name).slice(home.length + 1);
    if (relative.startsWith("bin/") || relative.startsWith(".canonfig/") &&
      !relative.startsWith(".canonfig/.runtime/") && relative !== ".canonfig/hooks/check.sh") continue;
    if (relative.includes("/plugins/") || relative.includes("/plugin/")) continue;
    files[relative] = (await readFile(join(home, relative), "utf8")).replaceAll(home, "/home/node");
  }
  return files;
}
