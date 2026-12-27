import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Schema } from "effect";
import { configPathsOverlap, formatConfigPath } from "../domain/config-path.ts";
import type { AppliedResourceRecord } from "../domain/synchronization.ts";
import { editNativeConfigText, getNativeConfigPath, parseNativeConfigDocument } from "../synchronization/config-codec.ts";
import type { AuthoringChange } from "./authoring.ts";
import { isCodexOwnMarketplace } from "../domain/runtime-artifacts.ts";
import { adapterFor } from "./adapters/index.ts";
import type { RootContext } from "./harness.ts";
import { modelFor, type CanonicalModel, type SkillFile } from "./model.ts";
import { NATIVE_PLUGIN_HARNESSES, nativeManifestPath, nativePluginDigest, nativePluginIssue, type NativePluginManifest, type NativePluginVariant } from "./native-plugin.ts";

export class LinkedPluginDependency extends Error {}

/** Preserve executable intent and bundled dependencies without following links into private state. */
const readNativePackage = async (directory: string, operation: "copy" | "move"): Promise<ReadonlyArray<SkillFile>> => {
  const files: SkillFile[] = [];
  let bytes = 0;
  const walk = async (root: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") {
        if (operation === "move") throw new Error(`${root}: Shield cannot move a Git checkout. Use shield add-plugin to copy it and move the checkout out of the harness folder.`);
        continue;
      }
      const path = join(root, entry.name);
      const relative = prefix + entry.name;
      const stat = await lstat(path);
      if (stat.isDirectory()) await walk(path, `${relative}/`);
      else {
        if (stat.isSymbolicLink() && relative.startsWith("node_modules/")) {
          throw new LinkedPluginDependency(`${directory}: left in place because ${path} is a linked dependency`);
        }
        if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${path}: plugin payloads require independent regular files, not links`);
        bytes += stat.size;
        if (bytes > 128 * 1024 * 1024 || files.length >= 10000) throw new Error(`${directory}: plugin exceeds 128 MiB or 10000 files`);
        files.push({ path: relative, content: await readFile(path), executable: (stat.mode & 0o100) !== 0 });
      }
    }
  };
  if (await realpath(directory) !== resolve(directory)) throw new Error(`${directory}: plugin root must not have linked ancestors`);
  await walk(directory, "");
  return files;
};

const packageIdentity = Schema.Struct({ name: Schema.NonEmptyString, main: Schema.optional(Schema.String) });
const piMetadata = Schema.Struct({ pi: Schema.optional(Schema.Struct({ extensions: Schema.optional(Schema.Array(Schema.String)) })) });
export interface NativeInstall {
  readonly path: string;
  readonly harness: NativePluginVariant["harness"];
  readonly entry?: string | undefined;
  readonly disable?: { readonly path: string; readonly format: "json" | "toml"; readonly key: string };
}

export class AmbiguousPiExtension extends Error {}

/** Every admission clears review, even if a package shipped its own Canonfig manifest. */
/** A native package's canonical plugin id: `<harness>-<package name>`, the folder under `plugins/`. */
const nativePluginId = (harness: NativeInstall["harness"], name: string) =>
  `${harness}-${name.replace(/^@/u, "").replace(/[^a-z0-9-]/gu, "-")}`;

/**
 * The canonical id a native install would be admitted under, read from its manifest alone so an install this
 * machine excludes is never moved. Undefined when the manifest is missing or unreadable: admission then reports why.
 */
export const nativeInstallId = async (install: NativeInstall): Promise<string | undefined> => {
  try {
    if ((await lstat(install.path)).isFile()) return nativePluginId(install.harness, basename(install.path).replace(/\.[^.]+$/u, ""));
    const manifest = await readFile(join(install.path, nativeManifestPath(install.harness)), "utf8").catch(() => undefined);
    // A Pi package without package.json is named after its folder, as admission names it.
    if (manifest === undefined) return install.harness === "pi" ? nativePluginId(install.harness, basename(install.path)) : undefined;
    return nativePluginId(install.harness, Schema.decodeUnknownSync(packageIdentity)(JSON.parse(manifest)).name);
  } catch {
    return undefined;
  }
};

/**
 * Whether this cached plugin is switched off now and still is after the sync, so none of its code runs. The sync gives
 * up the keys it wrote before and writes the settings this harness takes from the profile. An unreadable file counts as on.
 */
export const staysSwitchedOff = async (
  { harness, disable }: NativeInstall,
  model: CanonicalModel,
  applied: ReadonlyArray<AppliedResourceRecord>,
): Promise<boolean> => {
  if (disable === undefined) return false;
  const isOff = (text: string) => getNativeConfigPath(parseNativeConfigDocument(disable.format, text), disable.key) === false;
  const sets = modelFor(model, harness).settings[harness] ?? [];
  // As in planning, a key the new settings overlap is rewritten rather than given up.
  const removes = applied.flatMap((record) => record.ownership === "ConfigKeys" && record.target === disable.path ? record.ownedKeys : [])
    .filter((key) => !sets.some(({ path }) => configPathsOverlap(path, key)));
  try {
    const text = await readFile(disable.path, "utf8");
    return isOff(text) && isOff(editNativeConfigText(disable.format, text, { removes, sets }));
  } catch {
    return false;
  }
};

export const nativeInstallChange = async (install: NativeInstall, platform: RootContext["platform"], operation: "copy" | "move") => {
  const stat = await lstat(install.path);
  let files: ReadonlyArray<SkillFile>;
  if (stat.isFile()) {
    if (stat.nlink !== 1 || stat.size > 16 * 1024 * 1024 || await realpath(install.path) !== resolve(install.path)) throw new Error(`${install.path}: module must be an independent regular file under 16 MiB`);
    const content = await readFile(install.path);
    if (/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["']\.{1,2}\//u.test(content.toString("utf8"))) {
      throw new Error(`${install.path}: relative imports need a complete package directory. Add the package with shield add-plugin.`);
    }
    const name = basename(install.path).replace(/\.[^.]+$/u, "");
    files = [
      { path: "package.json", content: new TextEncoder().encode(JSON.stringify({ name })), executable: false },
      { path: basename(install.path), content, executable: (stat.mode & 0o100) !== 0 },
    ];
  } else files = await readNativePackage(install.path, operation);
  if (install.harness === "pi" && !files.some(file => file.path === "package.json")) {
    files = [...files, { path: "package.json", content: new TextEncoder().encode(JSON.stringify({ name: basename(install.path) })), executable: false }];
  }
  const manifest = files.find((file) => file.path === nativeManifestPath(install.harness));
  if (manifest === undefined) throw new Error(`${install.path}: missing ${nativeManifestPath(install.harness)}`);
  const metadata: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest.content));
  const pkg = Schema.decodeUnknownSync(packageIdentity)(metadata);
  const extensions = install.harness === "pi" ? Schema.decodeUnknownSync(piMetadata)(metadata).pi?.extensions : undefined;
  if (extensions && extensions.length > 1 && !install.entry) throw new AmbiguousPiExtension(`${install.path}: left in place. Select one Pi extension with shield add-plugin --entry`);
  const path = `plugins/${nativePluginId(install.harness, pkg.name)}`;
  const moduleHarness = !["claude-code", "codex", "qwen"].includes(install.harness);
  const entry = moduleHarness ? install.entry ?? (stat.isFile() ? basename(install.path) : (extensions?.[0] ?? pkg.main)?.replace(/^\.\//u, "") ?? files.find((file) => /^(index|plugin)\.(ts|js|mjs)$/u.test(file.path))?.path) : undefined;
  const declaration = { version: 1, variants: [{ id: install.harness, harness: install.harness, platforms: [platform], directory: "package", entry }] } satisfies NativePluginManifest;
  const payload = files.map((file) => ({ ...file, path: `package/${file.path}` }));
  const issue = nativePluginIssue(declaration, payload);
  if (issue !== undefined) throw new Error(`${install.path}: ${issue}`);
  const digest = nativePluginDigest(declaration, payload);
  const change: AuthoringChange = { path, expectedDigest: null, files: [
    { path: `${path}/plugin.jsonc`, content: new TextEncoder().encode(JSON.stringify(declaration, null, 2) + "\n"), executable: false },
    ...payload.map((file) => ({ ...file, path: `${path}/${file.path}` })),
  ] };
  return { change, digest };
};

const entries = (directory: string) => readdir(directory, { withFileTypes: true }).catch((error) => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
  throw error;
});

/**
 * Claude Code writes `.in_use/<pid>` into each cached plugin when a session starts and deletes it when the session
 * ends. These markers are not plugin content, so they never mean an install.
 */
export const isPluginSessionMarker = (path: string): boolean => {
  const segments = path.split(sep);
  const cache = segments.findIndex((segment, index) => segment === "plugins" && segments[index + 1] === "cache");
  return cache !== -1 && segments.indexOf(".in_use", cache) !== -1;
};

/** Discover whole packages before skill discovery, including disabled packages awaiting review. */
export const scanNativeInstalls = async (context: RootContext, model: CanonicalModel, applied: ReadonlyArray<AppliedResourceRecord>) => {
  const installs: NativeInstall[] = [];
  const warnings: string[] = [];
  const roots: string[] = [];
  const managed = (path: string) => applied.some((record) => path === record.target || record.ownership === "DirectoryEntries" && record.ownedFiles.some((file) => join(record.target, file.path).startsWith(path + sep)));
  for (const harness of NATIVE_PLUGIN_HARNESSES.filter((id) => model.harnesses.includes(id))) {
    const layout = adapterFor(harness).layout(context, model);
    const collect = (install: NativeInstall, candidates = installs) => {
      roots.push(install.path);
      if (!managed(install.path)) candidates.push(install);
    };
    if (harness === "claude-code" || harness === "codex") {
      const cache = join(layout.root, "plugins", "cache");
      // A Canonfig plugin has one destination per harness and name, regardless of marketplace.
      const cached = new Map<string, NativeInstall[]>();
      for (const market of await entries(cache)) {
        if (!market.isDirectory()) continue;
        for (const plugin of await entries(join(cache, market.name))) {
          if (!plugin.isDirectory()) continue;
          const directory = join(cache, market.name, plugin.name);
          const copies = cached.get(plugin.name) ?? [];
          for (const version of await entries(directory)) {
            if (!version.isDirectory()) continue;
            // Codex's own plugins come back after every move, so they stay where they are. Their skills still count as plugin content.
            if (harness === "codex" && isCodexOwnMarketplace(market.name)) {
              roots.push(join(directory, version.name));
              continue;
            }
            collect({ path: join(directory, version.name), harness,
              disable: harness === "claude-code"
                ? { path: join(layout.root, "settings.json"), format: "json", key: formatConfigPath(["enabledPlugins", `${plugin.name}@${market.name}`]) }
                : { path: join(layout.root, "config.toml"), format: "toml", key: formatConfigPath(["plugins", `${plugin.name}@${market.name}`, "enabled"]) } }, copies);
          }
          cached.set(plugin.name, copies);
        }
      }
      for (const copies of cached.values()) {
        if (copies.length > 1) {
          warnings.push(`${copies.map(copy => copy.path).join(", ")}: multiple cached versions or marketplaces. Select one with canonfig shield add-plugin before removing old copies.`);
        } else installs.push(...copies);
      }
      if (harness === "claude-code") {
        const skills = join(layout.root, "skills");
        for (const plugin of await entries(skills)) {
          if (!plugin.isDirectory()) continue;
          if ((await entries(join(skills, plugin.name, ".claude-plugin"))).some((file) => file.name === "plugin.json")) collect({ path: join(skills, plugin.name), harness });
        }
      }
    } else if (harness === "qwen") {
      const directory = join(layout.root, "extensions");
      for (const plugin of await entries(directory)) if (plugin.isDirectory()) collect({ path: join(directory, plugin.name), harness });
    } else {
      const loader = layout.surfaces.find((surface) => surface.id === "plugin" || surface.id === "extension");
      if (loader === undefined) continue;
      const directory = dirname(loader.target);
      for (const plugin of await entries(directory)) {
        if (plugin.isDirectory() || plugin.isFile() && /\.(ts|js|mjs)$/u.test(plugin.name)) collect({ path: join(directory, plugin.name), harness });
      }
    }
  }
  return { installs, roots, warnings };
};
