import { Effect, Layer } from "effect";
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse as toml } from "smol-toml";
import { parse as yaml } from "yaml";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import type { HarnessAdapter } from "../../src/projection/harness.ts";
import { synchronizeLocal } from "../../src/projection/sync.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { sampleFiles } from "./surfaces.ts";
import { hasControl } from "./repair.ts";

export async function syncFixture(adapter: HarnessAdapter, config: string) {
  if (isAbsolute(config) || config.split("/").includes("..")) throw new Error("Config outside fixture home");
  await using root = await mkdtempDisposable(join(tmpdir(), "canonfig-sync-"));
  const home = root.path;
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
  const path = join(home, config);
  await put(path, path.endsWith(".toml") ? 'local_key = "keep"\n' : '{"local_key":"keep"}\n');
  async function apply() {
    const run = await Effect.runPromise(synchronizeLocal(state, "apply", {
      noBackup: true, environment: key => env.get(key),
    }).pipe(Effect.provide(layer)));
    if (run.outcome?.outcome !== "Converged") throw new Error(JSON.stringify(run.outcome));
    return readFile(path, "utf8");
  }
  const first = await apply();
  const document = path.endsWith(".toml") ? toml(first) : path.endsWith(".yaml") ? yaml(first) : JSON.parse(first);
  if (document.local_key !== "keep" || !first.includes("check-server") || first !== await apply()) {
    throw new Error("Sync lost a setting, missed the server or changed repeated output");
  }
  const files: Record<string, string> = {};
  if (!hasControl(adapter.descriptor.id)) return files;
  for (const file of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const relative = join(file.parentPath, file.name).slice(home.length + 1);
    if (relative.startsWith("bin/") || relative.startsWith(".canonfig/") &&
      !relative.startsWith(".canonfig/.runtime/") && relative !== ".canonfig/hooks/check.sh") continue;
    if (relative.includes("/plugins/") || relative.includes("/plugin/")) continue;
    if (relative === config && ["opencode", "kilo"].includes(adapter.descriptor.id)) {
      // The unrelated preservation sentinel isn't part of either CLI's strict schema.
      delete document.local_key;
      files[relative] = JSON.stringify(document);
      continue;
    }
    files[relative] = (await readFile(join(home, relative), "utf8")).replaceAll(home, "/home/node");
  }
  return files;
}
