import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { Effect, Schema } from "effect";
import { formatConfigPath } from "../domain/config-path.ts";
import type { AppliedResourceRecord } from "../domain/synchronization.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { asJson, canonicalJson, sha256BytesHex, sha256Hex } from "../profile/profile-codec.ts";
import { codexAppServers, editConfigText, getConfigPath, parseConfigDocument } from "../synchronization/config-codec.ts";
import { adapterFor } from "./adapters/index.ts";
import { authoringItemsOf, previewAuthoringItems, readAuthoringSnapshot, writeAuthoringItemsLocked, type AuthoringChange, type AuthoringTarget } from "./authoring.ts";
import { CanonicalFolderError, type FolderFile, type LoadedFolder } from "./folder.ts";
import type { RootContext } from "./harness.ts";
import { scanImports, readImportContent, type ImportCandidate } from "./import.ts";
import type { TargetId } from "./model.ts";
import type { KeptPath } from "./plan.ts";
import { NativePluginManifest, nativePluginDigest } from "./native-plugin.ts";
import { AmbiguousPiExtension, LinkedPluginDependency, nativeInstallChange, nativeInstallId, scanNativeInstalls, staysSwitchedOff } from "./shield-plugins.ts";
import { homeRelative, recordShieldLog } from "./shield-log.ts";

const failure = (path: string, message: string) => new CanonicalFolderError({ path, message: `Shield: ${message}` });

/**
 * Every path Canonfig's applied records own: a target it wrote, and in a shared directory each owned entry and the
 * folders above it. Built once per check, since a scan asks about thousands of paths.
 */
const managedPaths = (records: ReadonlyArray<AppliedResourceRecord>): ReadonlySet<string> => {
  const paths = new Set<string>();
  for (const record of records) {
    if (record.ownership !== "DirectoryEntries") {
      paths.add(record.target);
      continue;
    }
    if (record.ownedFiles.length > 0) paths.add(record.target);
    for (const file of record.ownedFiles) {
      for (let path = join(record.target, file.path); path !== record.target && !paths.has(path); path = dirname(path)) paths.add(path);
    }
  }
  return paths;
};

/** Caller holds the sync lock. Read, validate and admit the whole batch before removing any foreign entry. */
interface ShieldInput {
  readonly target: AuthoringTarget;
  readonly context: RootContext;
  readonly loaded: LoadedFolder;
  readonly installed?: ReadonlySet<TargetId>;
  readonly mirror?: ReadonlyMap<string, FolderFile>;
  readonly applied: ReadonlyArray<AppliedResourceRecord>;
  /** Installer staging homes are also admitted through this same reader. */
  readonly installer?: boolean;
  /** A Follower must defer admission until the new policy is on disk, but still check for destructive conversions. */
  readonly projection?: "apply" | "inspect";
  /** Digests of MCP entries earlier installer runs admitted; their config stays in the staging home, so skip them. */
  readonly unchanged?: ReadonlySet<string>;
  /** The folder's files once the same run has stored this machine's edits, which it does first. Read from disk unless given. */
  readonly files?: ReadonlyMap<string, FolderFile> | undefined;
}

const emptyAdmission = (warnings: string[] = [], held: ReadonlyArray<KeptPath> = []) => ({
  held,
  digest: undefined,
  preview: undefined,
  files: undefined,
  removed: [],
  warnings,
  apply: Effect.succeed({ imported: [], digests: [], warnings }),
});

export const prepareShield = Effect.fn("Shield.prepare")(function*(input: ShieldInput) {
  const { target, context, loaded } = input;
  if (!loaded.local.shield?.enabled) return emptyAdmission();
  const machine = yield* MachineState;
  const managed = managedPaths(input.applied);
  // An existing managed item is drift, never a newly installed item to adopt.
  const wasManaged = (candidate: ImportCandidate): boolean => candidate.category === "mcp"
    ? loaded.model.mcp.some(([name]) => name === candidate.name)
      || input.applied.some((record) => record.target === candidate.path && record.ownership === "ConfigKeys" && record.mcpNames?.includes(candidate.name))
    : managed.has(candidate.path);
  const native = yield* Effect.tryPromise({
    try: () => scanNativeInstalls(context, loaded.model, input.applied),
    catch: (error) => failure(target.folder, String(error)),
  });
  const scan = yield* Effect.tryPromise({
    try: () => scanImports({ context, harnesses: loaded.model.harnesses, folder: target.folder,
      // Installer staging homes admit managed paths too, so only they need every skill read.
      isManaged: input.installer ? undefined : (path) => managed.has(path) }),
    catch: (error) => failure(target.folder, String(error)),
  });
  // A machine's excludeSkills and preserveMcp keep those items native on purpose, so Shield leaves them where they are
  // rather than moving them into the folder and deleting the native copy.
  const keptLocal = (candidate: ImportCandidate) => (candidate.category === "skills" && loaded.local.excludeSkills.includes(candidate.name))
    || (candidate.category === "mcp" && (!input.installer && candidate.source === "codex" && codexAppServers.includes(candidate.name)
      || candidate.harnesses.some((id) => loaded.local.preserveMcp.has(id))));
  const insidePlugin = (path: string) => native.roots.some(root => path === root || path.startsWith(root + sep));
  const warnings = [...native.warnings, ...scan.skipped.filter(entry => !insidePlugin(entry.path)).map((entry) => `${entry.path}: ${entry.reason}`)];
  const selected = (candidate: ImportCandidate) => input.installer || candidate.harnesses.some(id =>
    loaded.model.surfaces[id]?.includes(candidate.category) ?? true);
  const held = new Map<string, KeptPath>();
  /**
   * An item sync can neither import nor write over. A sync leaves it exactly as it is and goes on; an installer or
   * `shield ingest` was run for this very item, so there it is the result.
   */
  const refuse = (path: string, message: string, keep = path) => input.projection === undefined ? Effect.fail(failure(path, message))
    : Effect.sync(() => {
      if (!held.has(keep)) held.set(keep, { path: keep, reason: message });
    });
  const candidates = [...new Map(scan.candidates.filter((candidate) =>
    selected(candidate) && !insidePlugin(candidate.path)
    && (!wasManaged(candidate) || input.installer)
    && !keptLocal(candidate)
    && !(input.unchanged?.has(candidate.digest) && candidate.category === "mcp" && loaded.model.mcp.some(([name]) => name === candidate.name)))
    .map((candidate) => [`${candidate.path}\0${candidate.name}`, candidate])).values()];
  for (const candidate of candidates) {
    if (candidate.notes.length === 0) continue;
    if (input.projection) {
      yield* refuse(candidate.path, `Canonfig cannot import this without losing something. ${candidate.notes.join(" ")} Import it by hand, or move it out of the harness folder.`);
      continue;
    }
    warnings.push(`${candidate.path}: left in place for manual import. ${candidate.notes.join(" ")}`);
  }
  if (input.projection === "inspect" || (candidates.length === 0 && native.installs.length === 0)) return emptyAdmission(warnings, [...held.values()]);
  const { items, files: currentFiles } = input.files === undefined ? yield* readAuthoringSnapshot(target)
    : { items: authoringItemsOf(target, input.files), files: input.files };
  const changes = new Map<string, AuthoringChange>();
  const candidatesToAdmit: Array<ImportCandidate> = [];
  const plugins: Array<{
    install: typeof native.installs[number]; digest: string; target: string; aliases: Map<string, string>;
  }> = [];
  const packageSkills = new Set<string>();
  const excludedInstalls: string[] = [];
  for (const install of native.installs) {
    if (!input.installer && loaded.model.surfaces[install.harness]?.includes("plugins") === false) continue;
    // An excluded plugin is the machine's own, like an excluded skill: leave the native install in place rather than
    // admitting it. A harness can keep reinstalling packages its user cannot uninstall, such as Codex's default plugins.
    if (loaded.local.excludePlugins.length > 0) {
      const id = yield* Effect.promise(() => nativeInstallId(install));
      if (id !== undefined && loaded.local.excludePlugins.includes(id)) {
        excludedInstalls.push(install.path);
        continue;
      }
    }
    // Sync writes to no marketplace cache but Codex's `canonfig` one, so a plugin in the others can't be in its way.
    const mayBeReplaced = install.disable === undefined || basename(dirname(dirname(install.path))) === "canonfig";
    // One that also stays switched off runs no code either, so there is nothing for a person to settle.
    const switchedOff = !mayBeReplaced && (yield* Effect.promise(() => staysSwitchedOff(install, loaded.model, input.applied)));
    const admission = yield* Effect.tryPromise({
      try: () => nativeInstallChange(install, context.platform, "move").catch((error) => {
        // Only marketplace caches sit outside the directories projection can replace.
        const cached = !input.installer && install.disable !== undefined;
        if (!(error instanceof AmbiguousPiExtension) && !(cached && error instanceof LinkedPluginDependency)
          && !(input.projection !== undefined && switchedOff)) throw error;
        warnings.push(error.message);
        return undefined;
      }),
      catch: (error) => failure(install.path, String(error)),
    }).pipe(Effect.catch((error) => input.projection === undefined ? Effect.fail(error) : refuse(install.path, String(error.message).replace(/^Shield: /u, ""))));
    if (!admission) continue;
    const previous = changes.get(admission.change.path) ?? items.find((item) => item.path === admission.change.path);
    if (previous !== undefined) {
      const priorDigest = yield* Effect.try({
        try: () => {
          const files = previous.files.map((file) => ({ ...file, path: file.path.slice(admission.change.path.length + 1) }));
          const manifestFile = files.find((file) => file.path === "plugin.jsonc");
          if (manifestFile === undefined) throw new Error("missing plugin.jsonc");
          const manifest = Schema.decodeUnknownSync(NativePluginManifest)(parseConfigDocument("json", new TextDecoder().decode(manifestFile.content)));
          return nativePluginDigest(manifest, files);
        }, catch: (error) => failure(install.path, String(error)),
      }).pipe(Effect.catch((error) => refuse(install.path, error.message)));
      if (priorDigest === undefined) continue;
      if (priorDigest !== admission.digest) {
        // A stale plugin that sync never writes over can't stop it. Any other install may sit where its reviewed copy
        // projects to, and an installer was run to get this result: both still refuse.
        if (input.installer || mayBeReplaced) {
          yield* refuse(install.path, `${admission.change.path} has different canonical code; review a deliberate update, nothing was replaced`);
          continue;
        }
        warnings.push(`${admission.change.path} has different canonical code; both copies stay as they are. Exclude ${basename(admission.change.path)} in Shield to keep the installed one, or update ${admission.change.path} and review it. Installed copy: ${install.path}`);
        continue;
      }
    } else changes.set(admission.change.path, admission.change);
    plugins.push({ install, digest: admission.digest, target: admission.change.path, aliases: new Map() });
  }
  const nativeSkills = [...scan.candidates.filter((item) => item.category === "skills"), ...scan.managedSkills];
  const projectedDirectories = new Set<string>();
  // Directories this sync replaces wholesale: a selected category that the machine does not share via appendLocal.
  const replacedDirectories = new Set<string>();
  const sharedRoot = join(context.home, ".agents", "skills");
  let writesSharedSkills = false;
  for (const harness of loaded.model.harnesses) {
    const layout = adapterFor(harness).layout(context, loaded.model);
    if (layout.sharedSkills) {
      projectedDirectories.add(sharedRoot);
      if (input.installed?.has(harness) && (loaded.model.surfaces[harness]?.includes("skills") ?? true)) writesSharedSkills = true;
    }
    for (const surface of layout.surfaces) {
      if (surface.kind !== "directory") continue;
      projectedDirectories.add(surface.target);
      // Directory surface ids are their category names (skills, rules, agents...).
      const selected = loaded.model.surfaces[harness]?.some((category) => category === surface.id) ?? true;
      if (selected && !loaded.model.appendLocal.some((category) => category === surface.id)) replacedDirectories.add(surface.target);
    }
  }
  const inProjection = (path: string) => {
    for (const root of projectedDirectories) {
      if (path.startsWith(root + sep)) return true;
    }
    return false;
  };
  // An excluded package is never copied into the folder, so a projection that replaces its parent directory, such
  // as Claude's skills folder at takeover, would delete the only copy. Hold it when this run projects: a plain
  // `shield ingest` replaces nothing.
  if (input.projection !== undefined) {
    for (const path of excludedInstalls) {
      if ([...replacedDirectories].some((root) => path.startsWith(root + sep))) {
        yield* refuse(path, "This excluded plugin sits in a directory Canonfig manages. Move it outside that directory to keep using it.");
      }
    }
  }
  // A skill linked into a package must stay behind the package's review gate.
  if (native.roots.length) {
    const admitted = new Set(candidates.map(candidate => candidate.path));
    for (const candidate of nativeSkills) {
      if (insidePlugin(candidate.path)) continue;
      const path = yield* Effect.tryPromise({ try: () => realpath(candidate.path), catch: error => failure(candidate.path, String(error)) });
      if (!insidePlugin(path)) continue;
      packageSkills.add(candidate.path);
      const owner = plugins.find(({ install }) => path === install.path || path.startsWith(install.path + sep));
      if (owner) {
        if (!admitted.has(candidate.path)) {
          // Moving the plugin would break the link, so both stay, with any other link into the plugin.
          yield* refuse(candidate.path, "This skill is kept on this machine but links into a plugin. Replace the link with an independent copy so the plugin can be imported.");
          for (const path of [owner.install.path, ...owner.aliases.keys()]) {
            yield* refuse(path, `${candidate.path} links into this plugin and is kept on this machine, so the plugin stays too.`);
          }
          plugins.splice(plugins.indexOf(owner), 1);
          // An identical install elsewhere is still imported through the same change.
          if (!plugins.some((plugin) => plugin.target === owner.target)) changes.delete(owner.target);
          continue;
        }
        owner.aliases.set(candidate.path, path);
      } else if (input.projection !== undefined && !loaded.model.appendLocal.includes("skills") && inProjection(candidate.path)) {
        yield* refuse(candidate.path, "This skill link points into a plugin that was not imported. Move the link outside the managed directory.");
      }
    }
  }
  const retained = new Set<string>();
  const linkedParents = new Set<string>();
  const sharedSkills = new Set(nativeSkills.filter(item => item.source === "agents").map(item => item.path));
  const configPath = target.scope === "local" ? "local.jsonc" : "canonfig.jsonc";
  const configItem = items.find((item) => item.path === configPath);
  const configBefore = configItem?.files[0]?.content;
  let config = configBefore === undefined ? "{}\n" : new TextDecoder().decode(configBefore);
  for (const candidate of candidates) {
    if (candidate.notes.length > 0 || packageSkills.has(candidate.path)) continue;
    if (candidate.category !== "mcp") {
      // Only the shared reader may remove a skill reached through a directory junction.
      const parent = yield* Effect.tryPromise({ try: () => realpath(dirname(candidate.path)), catch: error => failure(candidate.path, String(error)) });
      if (parent !== dirname(candidate.path)) {
        if (candidate.category === "skills" && candidate.source !== "agents"
          && !inProjection(candidate.path) && sharedSkills.has(join(parent, basename(candidate.path)))) {
          // Only hand off a path the active shared writer will recreate.
          const sharedPath = join(parent, basename(candidate.path));
          if (!writesSharedSkills || sharedPath !== join(sharedRoot, candidate.name)) retained.add(sharedPath);
          continue;
        }
        // The directory leads somewhere else, so writing or removing anything through it would change that place.
        yield* refuse(candidate.path, `it has a linked parent, ${dirname(candidate.path)}; replace that link with a real directory`, dirname(candidate.path));
        linkedParents.add(parent);
        continue;
      }
    }
    if (candidate.secrets.length > 0) {
      yield* refuse(candidate.path, `move ${candidate.name}'s credentials to the named environment references before ingestion; no credential literal was copied`);
      continue;
    }
    const content = yield* Effect.tryPromise({ try: () => readImportContent(candidate, context, target.folder), catch: (error) => failure(candidate.path, String(error)) })
      .pipe(Effect.catch((error) => refuse(candidate.path, error.message)));
    if (content === undefined) continue;
    if (content.kind === "mcp") {
      const key = formatConfigPath(["mcp", candidate.name]);
      const previous = getConfigPath(parseConfigDocument("json", config), key);
      const server = Schema.decodeUnknownSync(Schema.MutableJson)(content.server);
      if (previous !== undefined && canonicalJson(asJson(previous)) !== canonicalJson(server)) {
        yield* refuse(input.projection === undefined ? configPath : candidate.path, `${candidate.name} collides with an existing MCP entry; review it or choose a different name`);
        continue;
      }
      config = editConfigText("json", config, { sets: [{ path: key, value: server }] });
    } else {
      const files = content.kind === "tree" ? content.files.map((file) => ({ ...file, path: `${candidate.target}/${file.path}` }))
        : [{ path: candidate.target, content: new TextEncoder().encode(content.content), executable: false }];
      const previous = items.find((item) => item.path === candidate.target);
      const existing = changes.get(candidate.target)?.files ?? previous?.files;
      if (existing !== undefined && (existing.length !== files.length || files.some((file) => {
        const prior = existing.find((entry) => entry.path === file.path);
        return prior === undefined || prior.executable !== file.executable || sha256BytesHex(prior.content) !== sha256BytesHex(file.content);
      }))) {
        const message = `${candidate.target} has different canonical content; nothing was replaced`;
        // Codex reads its private skills but Canonfig projects only to the shared directory.
        if (input.installer || candidate.category !== "skills" || candidate.source !== "codex") {
          yield* refuse(candidate.path, message);
          continue;
        }
        warnings.push(`${candidate.path}: ${message}. Review private copies with canonfig shield duplicates.`);
        continue;
      }
      if (existing === undefined) changes.set(candidate.target, { path: candidate.target, expectedDigest: null, files });
    }
    candidatesToAdmit.push(candidate);
  }
  if (config !== (configBefore === undefined ? "{}\n" : new TextDecoder().decode(configBefore))) {
    changes.set(configPath, { path: configPath, expectedDigest: configItem?.digest ?? null,
      files: [{ path: configPath, content: new TextEncoder().encode(config), executable: false }] });
  }
  // A harness still reads these through its linked directory, so they are copied, not moved.
  for (const { path } of candidatesToAdmit) if (linkedParents.has(dirname(path))) retained.add(path);
  const sources = candidatesToAdmit.filter(item => !retained.has(item.path) || changes.has(item.target));
  if (!sources.length && !plugins.length) return emptyAdmission(warnings, [...held.values()]);
  const pending = [...sources.map(({ path, target, digest }) => ({ path, target, digest })), ...plugins.map(({ install, target, digest }) => ({ path: install.path, target, digest }))];
  const aliases = plugins.flatMap(plugin => [...plugin.aliases]);
  const preview = input.projection && changes.size > 0
    ? yield* previewAuthoringItems(target, currentFiles, [...changes.values()], input.mirror)
    : undefined;
  const removable = sources.filter(source => source.category !== "mcp" && !retained.has(source.path));
  const removed = [
    ...removable.map(source => source.path),
    ...plugins.map(plugin => plugin.install.path),
    ...aliases.map(([path]) => path),
  ];
  const digest = sha256Hex(canonicalJson(asJson({ pending, aliases, removed })));
  // A reviewed sync checks the digest before running any authoring or native cleanup.
  const apply = Effect.gen(function*() {
    if (changes.size > 0) yield* writeAuthoringItemsLocked(target, [...changes.values()]);
    for (const plugin of plugins) {
      yield* Effect.tryPromise({
        try: async () => {
          const current = await nativeInstallChange(plugin.install, context.platform, "move");
          if (current.digest !== plugin.digest) throw new Error("native package changed after admission");
        }, catch: (error) => failure(plugin.install.path, `canonical copy saved, but native cleanup refused: ${String(error)}`),
      });
      for (const [alias, destination] of plugin.aliases) {
        yield* Effect.tryPromise({
          try: async () => {
            if (await realpath(dirname(alias)) !== dirname(alias) || !(await lstat(alias)).isSymbolicLink() || await realpath(alias) !== destination) {
              throw new Error("plugin skill link changed during admission");
            }
            await rm(alias);
          }, catch: error => failure(alias, String(error)),
        });
      }
      // Disable the old cache identity so the harness cannot fetch it again before review.
      const disable = plugin.install.disable;
      if (disable !== undefined) {
        const text = yield* Effect.tryPromise({ try: () => readFile(disable.path, "utf8").catch((error) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
          throw error;
        }), catch: (error) => failure(disable.path, String(error)) });
        if (text !== undefined) {
          const updated = editConfigText(disable.format, text, { sets: [{ path: disable.key, value: false }] });
          yield* machine.atomicWrite({ path: yield* machine.normalizePath({ path: disable.path }), content: new TextEncoder().encode(updated), mode: 0o600 });
        }
      }
      yield* Effect.tryPromise({ try: () => rm(plugin.install.path, { recursive: true }), catch: (error) => failure(plugin.install.path, `canonical copy saved, native cleanup failed: ${String(error)}`) });
    }
    // Copies are durable before cleanup. A failed cleanup leaves the admitted copy and reports the source.
    // Config keys stay for the normal three-way planner; matching desired values are adopted, never force-written.
    const removals = yield* Effect.tryPromise({
      try: async () => Promise.all(removable.map(async (candidate) => {
        await readImportContent(candidate, context, target.folder);
        return { candidate, stat: await lstat(candidate.path) };
      })), catch: (error) => failure(target.folder, `canonical copies saved, native cleanup refused: ${String(error)}`),
    });
    // Remove aliases before their shared targets; every source was rechecked while both still existed.
    removals.sort((left, right) => Number(right.stat.isSymbolicLink()) - Number(left.stat.isSymbolicLink())
      || right.candidate.path.length - left.candidate.path.length);
    for (const { candidate, stat } of removals) {
      yield* Effect.tryPromise({
        try: async () => {
          if (stat.isSymbolicLink()) await rm(candidate.path);
          else {
            const anchor = await realpath(dirname(candidate.path));
            if (anchor !== dirname(candidate.path)) throw new Error("native parent changed during ingestion");
            await rm(candidate.path, { recursive: stat.isDirectory() });
          }
        },
        catch: (error) => failure(candidate.path, `canonical copy saved, but native cleanup failed: ${String(error)}`),
      });
    }
    // A receipt contains only paths and hashes, never native configuration or credential bytes.
    const receipt = { at: new Date().toISOString(), scope: target.scope, items: pending };
    const directory = yield* machine.normalizePath({ path: join(target.folder, ".shield") });
    yield* machine.ensureDirectory({ path: directory, mode: 0o700 });
    const path = yield* machine.normalizePath({ path: join(directory.absolute, "last-ingestion.json") });
    yield* machine.atomicWrite({ path, content: new TextEncoder().encode(JSON.stringify(receipt, null, 2) + "\n"), mode: 0o600 });
    // Installer staging homes are logged once by `shield install` with the installer's kind; this logs what sync found.
    if (input.installer !== true) {
      const at = receipt.at;
      const entries = [
        ...sources.map((entry) => ({ at, kind: "ingested" as const, path: homeRelative(entry.path, context.home), item: entry.category === "mcp" ? `mcp/${entry.name}` : entry.target })),
        ...plugins.map((entry) => ({ at, kind: "ingested" as const, path: homeRelative(entry.install.path, context.home), item: entry.target })),
      ];
      yield* recordShieldLog(target.folder, entries);
    }
    return {
      imported: [...new Set([...sources.map((entry) => entry.target), ...plugins.map((entry) => entry.target)])],
      /**
       * What this call admitted that stays in the installer's staging home: MCP entries, whose config keys remain.
       * Files and folders are removed after admission, so a later install that recreates one is admitted again.
       */
      digests: sources.filter((entry) => entry.category === "mcp").map((entry) => entry.digest),
      warnings,
    };
  });
  // `files` is the complete folder this admission projects, so History can record exactly those bytes.
  return { digest, preview: preview?.loaded, files: preview?.files, removed, warnings, held: [...held.values()], apply };
});

export const ingestShield = (input: ShieldInput) => prepareShield(input).pipe(Effect.flatMap(admission => admission.apply));
