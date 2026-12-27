import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Effect, Schema } from "effect";
import { localProjectionFollower } from "../domain/synchronization.ts";
import { terminateProcessTree } from "../machine/process-tree.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { withRunLock } from "../synchronization/run-lock.ts";
import { parseConfigDocument } from "../synchronization/config-codec.ts";
import { detectHarnesses } from "../projection/detect.ts";
import { adapterFor } from "../projection/adapters/index.ts";
import { editAuthoringConfig, readAuthoringItem, writeAuthoringItems, type AuthoringTarget } from "../projection/authoring.ts";
import { mcpConfigDigests } from "../projection/import.ts";
import { CanonicalFolderError, decodeLocalConfig, loadCanonicalFolder } from "../projection/folder.ts";
import { NativePluginManifest, NATIVE_PLUGIN_HARNESSES, nativePluginDigest } from "../projection/native-plugin.ts";
import { parseSurfaceResourceId } from "../domain/brand.ts";
import { rootContext } from "../projection/plan.ts";
import { decideLocalChange, listLocalChanges, type LocalChangeAction } from "../projection/local-change-actions.ts";
import { archiveCodexDuplicates, reviewCodexDuplicates, type CodexSelection } from "../projection/codex-duplicates.ts";
import { readLocalReview } from "../projection/local-delivery.ts";
import { dropHeldItem, listHeldItems } from "../projection/held-items.ts";
import { TARGET_IDS } from "../projection/model.ts";
import { ingestShield, prepareShield } from "../projection/shield-ingest.ts";
import { addNativePlugin, installerKind, redirectInstaller, shieldLaunch } from "../projection/shield-install.ts";
import { isPluginSessionMarker } from "../projection/shield-plugins.ts";
import { shieldExemptPaths, shieldPaths } from "../projection/shield.ts";

export type ShieldInput =
  | { readonly action: "status" }
  | { readonly action: "duplicates" }
  | { readonly action: "archive"; readonly selected: ReadonlyArray<CodexSelection> }
  | { readonly action: "disable" }
  | { readonly action: "ingest" }
  | { readonly action: "enable"; readonly hard: boolean }
  | { readonly action: "install"; readonly argv: ReadonlyArray<string> }
  | { readonly action: "run"; readonly argv: ReadonlyArray<string> }
  | { readonly action: "review"; readonly id: string; readonly digest: string; readonly reviewer: string }
  | { readonly action: "exclude"; readonly id: string }
  | { readonly action: "include"; readonly id: string }
  /** `canonfig local changes`: edits this machine keeps on top of published items. They outlive a disabled Shield. */
  | { readonly action: "changes" }
  /** What the last sync left alone, and going back to the synced version of one such path. */
  | { readonly action: "held" }
  | { readonly action: "drop-held"; readonly path: string; readonly digest?: string | undefined }
  | { readonly action: "decide-change"; readonly decision: LocalChangeAction; readonly item: string; readonly digest?: string | undefined }
  | { readonly action: "add-plugin"; readonly directory: string; readonly harness: typeof NATIVE_PLUGIN_HARNESSES[number]; readonly entry?: string | undefined };

/** Read-only status works before setup and does not mistake policy selection for active enforcement. */
export const shieldStatus = Effect.fn("Shield.status")(function*(statePath: string) {
  const repository = yield* StateRepository;
  const configuration = yield* repository.getFollowerSynchronizationConfiguration();
  const folder = dirname(statePath);
  const policy = yield* Effect.tryPromise({
    try: async () => {
      const path = join(folder, "local", "local.jsonc");
      const text = await readFile(path, "utf8").catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return "{}";
        throw error;
      });
      return decodeLocalConfig(path, text);
    }, catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }),
  });
  const applied = yield* repository.loadAppliedResources(configuration?.follower.id ?? localProjectionFollower);
  const registries = applied.filter((record) => record.resource.startsWith("runtime:hooks:"));
  const registered = yield* Effect.tryPromise({
    try: async () => {
      for (const record of registries) {
        const text = await readFile(record.target, "utf8").catch((error) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
          throw error;
        });
        if (text === undefined) continue;
        const registry = Schema.decodeUnknownSync(Schema.Struct({ hooks: Schema.Array(Schema.Struct({ id: Schema.String })) }))(JSON.parse(text));
        if (registry.hooks.some((hook) => hook.id === "canonfig-shield")) return true;
      }
      return false;
    }, catch: (error) => new CanonicalFolderError({ path: folder, message: `Cannot read Shield hook registry: ${String(error)}` }),
  });
  // The selected categories may have changed since sync. Count only applied hook outputs.
  const projected = registered ? [...new Set(applied.flatMap(record => {
    const owner = parseSurfaceResourceId(record.resource);
    if (!owner || !TARGET_IDS.some(id => id === owner.harness)) return [];
    const hooked = record.ownership === "ConfigKeys" ? record.ownedKeys.includes("hooks")
      : ["hooks", "plugin", "extension"].includes(owner.surface);
    return hooked ? [owner.harness] : [];
  }))].sort() : [];
  return { enabled: policy.shield?.enabled ?? false, hard: policy.shield?.hard ?? false,
    scope: configuration === undefined ? "canonical" as const : "local" as const,
    destination: configuration === undefined ? folder : join(folder, "local"),
    projected,
    excludedPlugins: policy.exclusions?.plugins ?? [],
    note: "Hooks apply after sync and client reload. Hard protection applies only to shield run. Mixed config files stay writable for native authentication." };
});

export const runShield = Effect.fn("Shield.command")(function*(statePath: string, input: ShieldInput) {
  const folder = dirname(statePath);
  const local: AuthoringTarget = { folder, statePath, scope: "local" };
  if (input.action === "duplicates") return { duplicates: yield* reviewCodexDuplicates(folder) };
  if (input.action === "archive") return yield* archiveCodexDuplicates(local, input.selected);
  if (input.action === "held") return { held: yield* listHeldItems };
  if (input.action === "drop-held") return yield* dropHeldItem(local, input.path, input.digest);
  if (input.action === "decide-change") return yield* decideLocalChange(local, input.decision, input.item, input.digest);
  if (input.action === "changes") {
    const { loaded, delivery } = yield* readLocalReview(local);
    if (loaded?._tag === "Failure") return yield* loaded.failure;
    return {
      held: (yield* listHeldItems).map(({ digest: _, ...item }) => item),
      delivery,
      changes: !loaded ? [] : yield* Effect.tryPromise({
        // Only the browser sends the digest back with a decision.
        try: async () => (await listLocalChanges(folder, loaded.success)).map(({ digest: _, ...change }) => change),
        catch: (error) => error instanceof CanonicalFolderError ? error : new CanonicalFolderError({ path: folder, message: String(error) }),
      }),
    };
  }
  const status = yield* shieldStatus(statePath);
  if (input.action === "status") return status;
  const target: AuthoringTarget = { ...local, scope: status.scope };
  const machine = yield* MachineState;
  const repository = yield* StateRepository;
  const context = yield* rootContext((name) => process.env[name]);
  const loaded = yield* Effect.tryPromise({ try: () => loadCanonicalFolder(folder), catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }) });
  if (input.action === "enable" || input.action === "disable") {
    if (input.action === "enable" && input.hard) {
      if (context.platform !== "linux") return yield* new CanonicalFolderError({ path: folder, message: "Hard Shield requires Linux bubblewrap; macOS and Windows remain hook/instruction/ingestion only." });
      yield* machine.findExecutable({ name: "bwrap" });
    }
    const current = yield* readAuthoringItem(local, "local.jsonc");
    yield* editAuthoringConfig(local, current.digest, [{ path: ["shield"], value: { enabled: input.action === "enable", hard: input.action === "enable" && input.hard } }]);
    return { enabled: input.action === "enable", hard: input.action === "enable" && input.hard, next: "canonfig sync --apply; then reload running clients", published: false };
  }
  if (!status.enabled) return yield* new CanonicalFolderError({ path: folder, message: "Enable Shield first with 'canonfig shield enable'." });
  if (input.action === "include" || input.action === "exclude") {
    // Build the list from the same snapshot as the digest, so a concurrent exclusion is never dropped.
    const current = yield* readAuthoringItem(local, "local.jsonc");
    const path = join(folder, "local", "local.jsonc");
    const text = current.files[0] === undefined ? "{}" : new TextDecoder().decode(current.files[0].content);
    const excluded = (yield* Effect.try({ try: () => decodeLocalConfig(path, text), catch: (error) => new CanonicalFolderError({ path, message: String(error) }) })).exclusions?.plugins ?? [];
    const exclusions = input.action === "exclude" ? [...new Set([...excluded, input.id])] : excluded.filter((id) => id !== input.id);
    yield* editAuthoringConfig(local, current.digest, [{ path: ["exclusions", "plugins"], value: exclusions }]);
    return { excludedPlugins: exclusions, next: "canonfig sync --apply" };
  }
  if (input.action === "review") {
    const path = `plugins/${input.id}`;
    const item = yield* readAuthoringItem(target, path);
    const manifestFile = item.files.find((file) => file.path === `${path}/plugin.jsonc`);
    if (manifestFile === undefined) return yield* new CanonicalFolderError({ path, message: "No plugin to review in the writable folder." });
    const manifest = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(NativePluginManifest)(parseConfigDocument("json", new TextDecoder().decode(manifestFile.content))),
      catch: (error) => new CanonicalFolderError({ path, message: String(error) }),
    });
    const digest = nativePluginDigest(manifest, item.files.map((file) => ({ ...file, path: file.path.slice(path.length + 1) })));
    if (input.digest !== digest) return yield* new CanonicalFolderError({ path, message: `Review digest changed. Inspect the package again; current digest is ${digest}.` });
    yield* writeAuthoringItems(target, [{ path, expectedDigest: item.digest, files: item.files.map((file) => file === manifestFile
      ? { ...file, content: new TextEncoder().encode(JSON.stringify({ ...manifest, review: { digest, reviewer: input.reviewer } }, null, 2) + "\n") } : file) }]);
    return { plugin: input.id, digest, reviewer: input.reviewer, published: false, next: "canonfig sync --apply" };
  }
  if (input.action === "add-plugin") return yield* addNativePlugin({ target, directory: input.directory, harness: input.harness, entry: input.entry });
  if (input.action === "install" || input.action === "run" && installerKind(input.argv) !== undefined) return yield* redirectInstaller({ target, context, loaded, argv: input.argv });
  if (input.action === "ingest") {
    const configuration = yield* repository.getFollowerSynchronizationConfiguration();
    const applied = yield* repository.loadAppliedResources(configuration?.follower.id ?? localProjectionFollower);
    return yield* withRunLock(statePath, "shield ingest", ingestShield({ target, context, loaded, applied }));
  }
  // A launcher owns its PATH shims and optional mount namespace, never a resident daemon.
  const temporary = yield* Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "canonfig-shield-run-")), catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }) });
  return yield* Effect.gen(function*() {
    const node = process.execPath;
    const originalPath = process.env.PATH ?? "";
    for (const name of ["npx", "skills", "claude", "codex", "qwen"]) {
      const executable = yield* machine.findExecutable({ name }).pipe(Effect.option);
      if (executable._tag === "None") continue;
      // A Windows command shim that only a shell could start keeps reaching its program without a Shield shim.
      const launch = yield* shieldLaunch(executable.value.path.absolute).pipe(Effect.option);
      if (launch._tag === "None") continue;
      const source = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const name = ${JSON.stringify(name)};
const skillsArgs = name === "npx" ? args.filter((arg) => arg !== "--yes" && arg !== "-y") : args;
const install = name === "skills" ? /^(add|install)$/.test(args[0] ?? "")
  : name === "npx" ? /^skills(?:@[a-zA-Z0-9.^~+-]+)?$/.test(skillsArgs[0] ?? "") && /^(add|install)$/.test(skillsArgs[1] ?? "")
  : args[0] === "mcp" && args[1] === "add"
    || name === "claude" && args[0] === "plugin" && (args[1] === "install" || args[1] === "marketplace" && args[2] === "add")
    || name === "qwen" && args[0] === "extensions" && /^(install|link)$/.test(args[1] ?? "");
const run = install ? ${JSON.stringify([node, ...process.execArgv, process.argv[1], "shield", "install", "--", executable.value.path.absolute])} : ${JSON.stringify([launch.value.executable.absolute, ...launch.value.arguments])};
const result = spawnSync(run[0], [...run.slice(1), ...args], { stdio: "inherit", env: install ? { ...process.env, PATH: ${JSON.stringify(originalPath)} } : process.env });
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
`;
      yield* Effect.tryPromise({ try: async () => {
        await writeFile(join(temporary, name), source, { mode: 0o700 });
        if (context.platform === "windows") {
          await writeFile(join(temporary, `${name}.cjs`), source, { mode: 0o600 });
          await writeFile(join(temporary, `${name}.cmd`), `@"${node}" "${join(temporary, name + ".cjs")}" %*\r\n`);
        }
      }, catch: (error) => new CanonicalFolderError({ path: temporary, message: String(error) }) });
    }
    const program = yield* shieldLaunch(input.argv[0]!);
    let executable = program.executable;
    let args = [...program.arguments, ...input.argv.slice(1)];
    if (status.hard) {
      if (context.platform !== "linux") return yield* new CanonicalFolderError({ path: folder, message: "Hard Shield requires Linux bubblewrap." });
      executable = (yield* machine.findExecutable({ name: "bwrap" })).path;
      const mounts: string[] = [];
      const mixed = new Set(loaded.model.harnesses.flatMap((harness) => adapterFor(harness).layout(context, loaded.model).surfaces
        .flatMap((surface) => surface.kind === "config" ? [surface.target, ...(surface.alternatives ?? [])] : [])));
      const files = new Set(loaded.model.harnesses.flatMap((harness) => adapterFor(harness).layout(context, loaded.model).surfaces
        .flatMap((surface) => surface.kind === "file" ? [surface.target] : [])));
      for (const path of shieldPaths(loaded.model, context)) {
        if (mixed.has(path)) continue;
        const present = yield* Effect.tryPromise({ try: () => lstat(path).then(() => true, (error) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
          throw error;
        }), catch: (error) => new CanonicalFolderError({ path, message: String(error) }) });
        if (!present && files.has(path)) continue;
        if (!present) yield* Effect.tryPromise({ try: () => mkdir(path, { recursive: true, mode: 0o700 }), catch: (error) => new CanonicalFolderError({ path, message: String(error) }) });
        mounts.push("--ro-bind", path, path);
      }
      // Skills this machine keeps with excludeSkills stay writable, as the hook allows: bubblewrap applies mounts in
      // order, so a writable bind of the skill's own folder after its directory's read-only bind keeps only that
      // folder writable. A missing one is not created, and a symlinked one keeps the read-only view of its target.
      const exemptions = yield* Effect.tryPromise({
        try: () => shieldExemptPaths(loaded.model, context, loaded.local.excludeSkills),
        catch: (error) => new CanonicalFolderError({ path: loaded.model.folder, message: String(error) }),
      });
      for (const path of exemptions) {
        const writable = yield* Effect.tryPromise({ try: () => lstat(path).then((info) => info.isDirectory() || info.isFile(), (error) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
          throw error;
        }), catch: (error) => new CanonicalFolderError({ path, message: String(error) }) });
        if (writable) mounts.push("--bind", path, path);
      }
      // `--bind / /` remounts the host /dev nodev, which makes /dev/null and the terminal unusable; `--dev` mounts a fresh one.
      args = ["--die-with-parent", "--unshare-pid", "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--cap-drop", "ALL", ...mounts, "--", program.executable.absolute, ...args];
    }
    // `shield run` wraps agent sessions, so the child shares this terminal: inherited stdin, stdout and stderr, and
    // no deadline. machine.runProcess captures output for bounded commands, which an interactive harness can't use.
    const command = { executable: executable.absolute, args };
    const exitCode = yield* Effect.callback<number, CanonicalFolderError>((resume) => {
      const child = spawn(command.executable, command.args, { stdio: "inherit", detached: process.platform !== "win32", env: { ...process.env, PATH: `${temporary}${delimiter}${originalPath}` } });
      child.once("error", (error) => resume(Effect.fail(new CanonicalFolderError({ path: command.executable, message: String(error) }))));
      child.once("exit", (code, signal) => resume(Effect.succeed(code ?? (signal === null ? 1 : 128))));
      return Effect.promise(async () => {
        if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
        await new Promise<void>(resolve => {
          child.once("exit", () => resolve());
          terminateProcessTree(child);
        });
      });
    });
    if (exitCode !== 0) return yield* new CanonicalFolderError({ path: folder, message: `Shield command exited ${exitCode}` });
    return { exitCode, hard: status.hard };
  }).pipe(Effect.ensuring(Effect.promise(() => rm(temporary, { recursive: true, force: true }))));
});

// A projection writes back into watched paths. Preview admission before
// contacting the Source so those writes don't trigger another sync.
export const followerShieldWatch = Effect.fn("Shield.watch")(function*(statePath: string) {
  const repository = yield* StateRepository;
  const configuration = yield* repository.getFollowerSynchronizationConfiguration();
  if (!configuration) return undefined;
  const folder = dirname(statePath);
  const loaded = yield* Effect.tryPromise({ try: () => loadCanonicalFolder(folder), catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }) });
  if (!loaded.local.shield?.enabled) return yield* new CanonicalFolderError({ path: folder, message: "Enable Shield before watching installs on a Follower." });
  const context = yield* rootContext(name => process.env[name]);
  const paths = [...shieldPaths(loaded.model, context), join(folder, "canonfig.jsonc"), join(folder, "local", "local.jsonc")];
  // Taken before the caller scans, so a server added during the scan still differs from it.
  const readServers = () => mcpConfigDigests({ context, harnesses: loaded.model.harnesses, folder });
  const servers = yield* Effect.tryPromise({ try: readServers, catch: (error) => new CanonicalFolderError({ path: folder, message: String(error) }) });
  /** Whether changes at these paths could add an install. Harnesses rewrite their configs and markers all day. */
  const mayInstall = async (changes: ReadonlySet<string>): Promise<boolean> => {
    const paths = [...changes].filter((path) => !isPluginSessionMarker(path));
    if (paths.some((path) => !servers.has(path))) return true;
    if (paths.length === 0) return false;
    const current = await readServers();
    return paths.some((path) => current.get(path) !== servers.get(path));
  };
  const pending = Effect.gen(function*() {
    const applied = yield* repository.loadAppliedResources(configuration.follower.id);
    const installed = new Set((yield* detectHarnesses(context, folder)).filter(entry => entry.installed).map(entry => entry.harness));
    const admission = yield* prepareShield({ target: { folder, statePath, scope: "local" }, context, loaded, installed, applied, projection: "apply" });
    return admission.digest !== undefined;
  });
  return { paths, pending, mayInstall, follower: configuration.follower.id };
});
