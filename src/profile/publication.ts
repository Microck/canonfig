import type { HistoryError } from "../history/history-config.ts";
import type { HistoryCapture, HistoryFile } from "../history/history-repository.ts";
import { validateBackupPolicy } from "../backup/backup-config.ts";
import { assertProfileMetadataBudget } from "./metadata-budget.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";

import { Effect, Schema } from "effect";

import {
  BlobId,
  ProfileRevisionId,
  Timestamp,
  type SourceSignature,
} from "../domain/brand.ts";
import {
  normalizeMachineProfile,
  ProfileContractError,
  type MachineProfile,
  type ProfileGroup,
  type ProfileResourceInput,
  type ProfileRevision,
  type PublishedResource,
  type PublishedMachineProfileSchema,
  type ScheduleDefault,
  validateMachineProfile,
} from "../domain/profile.ts";
import { ConfigValue } from "../domain/resource.ts";
import { sourceBytesIssue, sourceChunksIssue, sourceTextIssue } from "../domain/text-composition.ts";
import {
  CanonicalFolderError,
  hookScript,
  intendedExecutable,
  itemResourceId,
  listFolderFiles,
  loadAuthoredFolder,
  type FolderFile,
} from "../projection/folder.ts";
import { emptyModel } from "../projection/detect.ts";
import { TARGET_IDS } from "../projection/model.ts";
import { surfaceSelectionIssue } from "../projection/plan.ts";
import { RevisionImmutableError } from "../state/state-repository.errors.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  compileProfileCandidate,
  type ResolvedSourceFile,
  type ResolvedSourceFiles,
} from "./compiler.ts";
import { publicationCredentialIssue } from "./publication-credentials.ts";
import {
  InvalidPublicationInputError,
  InvalidPublicationResourcesError,
  InvalidPublicationSignatureError,
  PublicationSigningError,
  PublicationSourceError,
  type ProfileCatalogPublishError,
} from "./profile-catalog.errors.ts";
import { asJson, canonicalJson, sha256BytesHex } from "./profile-codec.ts";

/**
 * Publication: `canonfig source publish` compiles the Canonical Folder into
 * one Profile Resource per item and signs the result as the next Profile
 * Revision. Only the authoring allowlist is read, every file must resolve
 * inside the folder, MCP and hook secrets stay environment references, and a
 * credential-looking literal stops publication before anything is signed.
 */

export interface PublicationHistoryInput {
  readonly revision: ProfileRevision;
  /** There are authored bytes to stage only when SQLite is about to publish a new revision. */
  readonly candidate?: {
    readonly previous: ProfileRevision | undefined;
    readonly files: ReadonlyArray<HistoryFile>;
    readonly reviewer: string;
  };
}

export interface PublishFolderInput {
  /** The Canonical Folder, `~/.canonfig/`. */
  readonly folder: string;
  /** Who reviewed the folder content being published. */
  readonly reviewer: string;
  /**
   * The compiled content digest the reviewer approved.
   * When set, publication refuses any other content, so an edit made after
   * the review needs a new review.
   */
  readonly reviewedDigest?: string | undefined;
  readonly publishedAt: string;
  /**
   * Runs before the revision is stored; its failure stops the publication.
   * The effect it returns runs once the revision is stored and cannot fail it.
   */
  readonly prepareHistory?: (input: PublicationHistoryInput) => Effect.Effect<Effect.Effect<HistoryCapture | undefined>, HistoryError>;
}

export type PublishedFolder = ProfileRevision & { readonly history?: HistoryCapture };

/**
 * Signing owns credential access behind this boundary. Callers supply only a
 * key identifier plus sign/verify operations, never private key material.
 */
export interface ProfileRevisionSigner {
  readonly keyId: string;
  readonly sign: (
    payload: string,
  ) => Effect.Effect<SourceSignature, PublicationSigningError>;
  readonly verify: (
    payload: string,
    signature: SourceSignature,
  ) => Effect.Effect<boolean, PublicationSigningError>;
}

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Mode of every published file: private, executable when the authored file is. */
const fileMode = (executable: boolean): number => executable ? 0o700 : 0o600;

/**
 * Where a JSON item lives in `canonfig.jsonc`. Each such item is a `config`
 * resource whose single key is its place in the file; followers render their
 * own `canonfig.jsonc` from the items they are authorized to see.
 */
const jsonItem = <Authored>(
  id: string,
  key: string,
  authored: Authored,
  dependsOn: ReadonlyArray<string> = [],
): ProfileResourceInput => ({
  id,
  kind: "config",
  policy: "merge",
  target: `canonfig.jsonc#${key}`,
  dependsOn,
  // Decoded authoring values never hold null; the JSON round trip drops
  // absent optional fields.
  spec: { kind: "config", format: "json", keys: [{ path: key, value: Schema.decodeUnknownSync(ConfigValue)(asJson(authored)) }] },
  verify: { method: "digest" },
});

/** A file item the follower mirrors at the same place in its folder. */
const fileItem = (id: string, path: string, executable: boolean): ProfileResourceInput => ({
  id,
  kind: "file",
  policy: "replace-if-unmodified",
  target: path,
  spec: { kind: "file", source: path, executable, mode: fileMode(executable) },
  verify: { method: "digest" },
});

/**
 * The resource id of a file item under `directory`, one segment per path
 * segment: `hooks/lib/run.sh` is `hook-scripts:lib:run.sh`, `files/a/b` is
 * `files:a:b`. Followers map the id back to exactly that path, so a segment
 * may not hold `:` (it would split into two segments there) and may not be
 * only dots (`mirrorItem` refuses those, and with them the whole revision).
 */
const pathItemId = (category: string, directory: string, file: string, path: string): string => {
  const segments = file.slice(`${directory}/`.length).split("/");
  if (segments.some((segment) => !/^[A-Za-z0-9._-]+$/u.test(segment) || /^\.+$/u.test(segment))) {
    throw new CanonicalFolderError({
      path,
      message: `${file} needs path segments of letters, digits, '.', '_' or '-', none of them only dots`,
    });
  }
  return `${category}:${segments.join(":")}`;
};

const hookScriptId = (script: string, path: string): string => pathItemId("hook-scripts", "hooks", script, path);

/** `daily@HH:mm` or `weekly:Mon,Thu@HH:mm` as the schedule a revision suggests. */
const scheduleDefaultOf = (calendar: string): ScheduleDefault => {
  const weekly = /^weekly:(?<days>[^@]+)@(?<at>.+)$/u.exec(calendar)?.groups;
  const at = calendar.slice(calendar.indexOf("@") + 1);
  return weekly === undefined
    ? { type: "daily", at, timezone: "local" }
    : { type: "weekly", days: [...new Set(weekly.days!.toLowerCase().split(","))], at, timezone: "local" };
};

/**
 * The Machine Profile a folder publishes: one resource per item, with file
 * sources relative to the folder. Groups and `requires` must name items the
 * folder declares, and every file under `hooks/` must be a script a hook runs.
 */
const readPublication = async (folder: string, observedFiles?: ReadonlyMap<string, FolderFile>) => {
  const authored = await loadAuthoredFolder(folder, observedFiles);
  const config = authored.config;
  const configPath = resolve(folder, "canonfig.jsonc");
  const refuse = (message: string) => new CanonicalFolderError({ path: configPath, message });
  if (config.profile === undefined) {
    throw refuse("needs \"profile\": { \"id\": ..., \"name\": ... } to publish; the id names the Machine Profile followers sync");
  }
  const resources: Array<ProfileResourceInput> = [];
  if (authored.instructions !== undefined) resources.push(fileItem("instructions", "AGENTS.md", false));
  for (const [category, ids] of [
    ["rules", authored.rules.map((rule) => rule.id)],
    ["agents", authored.agents.map((agent) => agent.id)],
    ["commands", authored.commands.map((command) => command.id)],
  ] as const) {
    for (const id of ids) resources.push(fileItem(`${category}:${id}`, `${category}/${id}.md`, false));
  }
  for (const skill of authored.skills) {
    resources.push({
      id: `skills:${skill.name}`,
      kind: "skill",
      policy: "replace-if-unmodified",
      target: `skills/${skill.name}`,
      spec: {
        kind: "skill",
        name: skill.name,
        files: skill.files.map((file) => ({
          path: file.path,
          source: `skills/${skill.name}/${file.path}`,
          executable: file.executable,
          mode: fileMode(file.executable),
        })),
      },
      verify: { method: "digest" },
    });
  }

  // One manifest owns every payload file, so group filtering cannot expose a
  // partial package. The existing blob digests and revision signature cover code.
  // Each file declares the digest of the bytes the review checked, so a file that
  // changes on disk before signing fails publication instead of shipping unreviewed.
  const reviewed = (item: ProfileResourceInput, content: Uint8Array): ProfileResourceInput => ({ ...item, verify: { method: "digest", digest: sha256BytesHex(content) } });
  const pluginFileUsers = new Map<string, ReadonlyArray<string>>();
  for (const plugin of authored.plugins) {
    if (!plugin.reviewed) throw refuse(`plugins/${plugin.id} needs review of digest ${plugin.digest}; run 'canonfig shield review ${plugin.id} --digest ${plugin.digest} --reviewer <name>' after inspecting its files`);
    const requires = [...new Set(plugin.manifest.variants.flatMap((variant) => variant.requires ?? []))];
    for (const reference of requires) {
      if (config.tools?.[reference.slice("tools/".length)] === undefined) throw refuse(`plugins/${plugin.id} requires undeclared ${reference}`);
    }
    const tools = requires.map(itemResourceId);
    const dependencies = [...tools];
    for (const file of plugin.files) {
      if (file.path === "plugin.jsonc") continue;
      const id = `plugin-files:${plugin.id}:${Buffer.from(file.path).toString("base64url")}`;
      resources.push({ ...reviewed(fileItem(id, `plugins/${plugin.id}/${file.path}`, file.executable), file.content), dependsOn: tools });
      dependencies.push(id);
      pluginFileUsers.set(id, [`plugins:${plugin.id}`]);
    }
    const manifest = plugin.files.find((file) => file.path === "plugin.jsonc");
    if (manifest === undefined) throw refuse(`plugins/${plugin.id} has no plugin.jsonc`);
    resources.push({ ...reviewed(fileItem(`plugins:${plugin.id}`, `plugins/${plugin.id}/plugin.jsonc`, false), manifest.content), dependsOn: dependencies });
  }

  // Hooks: the definition is a JSON item, the script it runs a file item.
  const scripts = new Map((await listFolderFiles(folder, "hooks", observedFiles)).map((file) => [`hooks/${file.path}`, file.executable]));
  const scriptUsers = new Map<string, Array<string>>();
  const enabledScripts = new Set<string>();
  for (const [position, hook] of (config.hooks ?? []).entries()) {
    const script = hookScript(hook, configPath);
    const dependsOn: Array<string> = [];
    if (script !== undefined) {
      if (!scripts.has(script)) throw refuse(`hook ${hook.id} runs ${script}, which does not exist`);
      const id = hookScriptId(script, configPath);
      dependsOn.push(id);
      scriptUsers.set(script, [...scriptUsers.get(script) ?? [], `hooks:${hook.id}`]);
      if (hook.enabled !== false) enabledScripts.add(script);
    }
    resources.push(jsonItem(`hooks:${hook.id}`, `hooks.${hook.id}`, { position, hook: asJson(hook) }, dependsOn));
  }
  for (const [script, executable] of [...scripts].sort(([left], [right]) => compareText(left, right))) {
    if (!scriptUsers.has(script)) {
      throw new CanonicalFolderError({
        path: resolve(folder, script),
        message: "is not run by any hook in canonfig.jsonc, so it would never reach a follower; reference it from a hook or remove it",
      });
    }
    // Windows cannot report POSIX execute bits; see `intendedExecutable`.
    const executableIntent = intendedExecutable(script, executable, enabledScripts);
    resources.push(fileItem(hookScriptId(script, configPath), script, executableIntent));
  }

  // Authored resources: the definition is a JSON item, each file it reads a
  // file item under files/. Like a hook script, a file goes wherever one of
  // its resources goes, and a file no resource reads is refused.
  const files = new Map((await listFolderFiles(folder, "files", observedFiles, true)).map((file) => [`files/${file.path}`, file.executable]));
  const fileUsers = new Map<string, Array<string>>();
  for (const resource of authored.resources) {
    // A named file source is explicit input, independent of directory scans.
    if (resource.kind === "file") files.set(resource.source, resource.file.executable);
    const used = resource.kind === "file"
      ? [resource.source]
      : resource.kind === "directory"
      ? resource.files.map((file) => `${resource.source}/${file.path}`)
      : [];
    for (const path of used) fileUsers.set(path, [...fileUsers.get(path) ?? [], `resources:${resource.id}`]);
    if (resource.kind === "file" && resource.policy === "append-local") {
      const issue = observedFiles === undefined
        ? await sourceChunksIssue(sourceChunks(resolve(folder, resource.source)))
        : sourceBytesIssue(observedSource(observedFiles, resource.id, resource.source));
      if (issue !== undefined) throw refuse(`resources.${resource.id} cannot use append-local: ${issue}`);
    }
    resources.push(jsonItem(
      `resources:${resource.id}`,
      `resources.${resource.id}`,
      asJson(config.resources![resource.id]),
      [...new Set(used.map((path) => pathItemId("files", "files", path, configPath)))].sort(compareText),
    ));
  }
  for (const [path, executable] of [...files].sort(([left], [right]) => compareText(left, right))) {
    if (!fileUsers.has(path)) {
      throw new CanonicalFolderError({
        path: resolve(folder, path),
        message: "is not read by any resource in canonfig.jsonc, so it would never reach a follower; reference it from a resource or remove it",
      });
    }
    resources.push(fileItem(pathItemId("files", "files", path, configPath), path, executable));
  }
  if (authored.instructions !== undefined && config.local?.appendLocal?.includes("instructions") === true) {
    const issue = sourceTextIssue(authored.instructions);
    if (issue !== undefined) throw refuse(`AGENTS.md cannot be shared with followers' own text (local.appendLocal): ${issue}`);
  }

  const tools = config.tools ?? {};
  for (const [name, server] of Object.entries(config.mcp ?? {})) {
    const requires = server.requires ?? [];
    const missing = requires.find((reference) => tools[reference.slice("tools/".length)] === undefined);
    if (missing !== undefined) throw refuse(`mcp.${name} requires ${missing}, which "tools" does not declare`);
    resources.push(jsonItem(`mcp:${name}`, `mcp.${name}`, asJson(server), requires.map(itemResourceId)));
  }
  for (const [harness, keys] of Object.entries(config.settings ?? {})) {
    resources.push(jsonItem(`settings:${harness}`, `settings.${harness}`, asJson(keys)));
  }
  resources.push(jsonItem("harnesses", "harnesses", [...new Set(config.harnesses)]));
  if (config.local !== undefined) resources.push(jsonItem("local-policy", "local", asJson(config.local)));
  // Followers project with the same per-harness category limits the Source does,
  // so refuse here what every follower would refuse: an unlisted harness, or a
  // category the harness cannot take. Support does not depend on the machine,
  // so a fixed POSIX context stands in for one.
  for (const [harness, selected] of Object.entries(config.surfaces ?? {})) {
    const target = TARGET_IDS.find((id) => id === harness);
    if (target === undefined || !config.harnesses.includes(target)) throw refuse(`surfaces names ${harness}, which harnesses does not list`);
    const context = { platform: "linux" as const, home: "/home/canonfig", appData: "/home/canonfig/.config", environment: () => undefined, join: posix.join };
    const issue = surfaceSelectionIssue(target, selected, context, emptyModel(folder));
    if (issue !== undefined) throw refuse(issue);
  }
  if (config.surfaces !== undefined) resources.push(jsonItem("surfaces", "surfaces", asJson(config.surfaces)));
  for (const [id, tool] of Object.entries(tools)) {
    resources.push({
      id: `tools:${id}`,
      kind: "tool",
      policy: "ensure",
      target: tool.executable,
      spec: {
        kind: "tool",
        toolId: id,
        recipes: tool.recipes,
        env: tool.env,
        login: tool.login ?? { required: false },
        agentInstall: tool.agentInstall,
      },
      verify: tool.verify ?? { method: "executable-present", executable: tool.executable },
    });
  }
  for (const [id, credential] of Object.entries(config.credentials ?? {})) {
    resources.push({
      id: `credentials:${id}`,
      kind: "credential",
      policy: "require-local",
      target: credential.reference,
      spec: { kind: "credential", reference: credential.reference },
      verify: { method: "credential-present", reference: credential.reference },
    });
  }
  for (const [name, policy] of Object.entries(config.backupPolicies ?? {})) {
    const problem = validateBackupPolicy(policy, { crossPlatform: true });
    if (problem !== undefined) throw refuse(`backupPolicies.${name}: ${problem}`);
    resources.push(jsonItem(`backupPolicies:${name}`, `backupPolicies.${name}`, policy));
  }

  // A grouped item reaches only followers in one of its groups. A script
  // goes wherever one of the hooks running it goes, a file under files/
  // wherever one of the resources reading it goes.
  const byId = new Map(resources.map((resource) => [resource.id, resource]));
  const groupsOf = new Map<string, Array<string>>();
  for (const [group, references] of Object.entries(config.groups ?? {})) {
    for (const reference of references) {
      const id = itemResourceId(reference);
      if (!byId.has(id)) throw refuse(`groups.${group} names ${reference}, which the folder does not declare`);
      groupsOf.set(id, [...new Set([...groupsOf.get(id) ?? [], group])].sort(compareText));
    }
  }
  for (const [id, users] of [
    ...[...scriptUsers].map(([script, users]) => [hookScriptId(script, configPath), users] as const),
    ...[...fileUsers].map(([path, users]) => [pathItemId("files", "files", path, configPath), users] as const),
    ...pluginFileUsers,
  ]) {
    if (users.some((user) => !groupsOf.has(user))) continue;
    groupsOf.set(id, [...new Set(users.flatMap((user) => groupsOf.get(user)!))].sort(compareText));
  }
  const profile = normalizeMachineProfile({
    id: config.profile.id,
    version: 2,
    name: config.profile.name,
    groups: Object.keys(config.groups ?? {}).sort(compareText).map((name): ProfileGroup => ({ name })),
    resources: resources.map((resource) => {
      const groups = groupsOf.get(resource.id);
      return groups === undefined ? resource : { ...resource, groups };
    }),
    scheduleDefault: config.scheduleDefault === undefined ? undefined : scheduleDefaultOf(config.scheduleDefault),
  });
  return { profile, configFile: authored.configFile };
};

/** `..` as a whole path segment, in either separator style. */
const parentSegment = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;

/**
 * Resolve a `source` strictly inside the folder. The containment check runs
 * on the real path, so neither `..` nor a symlink at any depth can make the
 * Source sign content from elsewhere on its disk.
 */
const resolveSourcePath = async (
  resource: string,
  directory: string,
  source: string,
): Promise<string> => {
  const failure = (reason: string) =>
    new PublicationSourceError({ resource, path: source, reason });
  if (isAbsolute(source) || win32.isAbsolute(source) || parentSegment.test(source)) {
    throw failure("a source must be a relative path inside the Canonical Folder");
  }
  const root = await realpath(directory);
  const path = resolve(root, source);
  let target: string;
  try {
    target = await realpath(path);
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? String(cause.code) : String(cause);
    throw failure(`${path} cannot be resolved (${code})`);
  }
  const fromRoot = relative(root, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw failure(`${path} resolves to ${target}, outside the Canonical Folder ${root}; copy the content into the folder`);
  }
  return path;
};

/** A file's bytes as a stream, so memory stays bounded by the stream buffer. */
async function* sourceChunks(path: string): AsyncGenerator<Buffer> {
  for await (const chunk of createReadStream(path)) {
    // Without an encoding, a file read stream yields Buffers.
    if (!Buffer.isBuffer(chunk)) throw new TypeError(`${path} read stream yielded text`);
    yield chunk;
  }
}

/** Hash a regular file by streaming it. */
const digestSourceFile = async (path: string): Promise<{ readonly blob: string; readonly bytes: number }> => {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of sourceChunks(path)) {
    hash.update(chunk);
    bytes += chunk.byteLength;
  }
  return { blob: hash.digest("hex"), bytes };
};

const observedSource = (files: ReadonlyMap<string, FolderFile>, resource: string, source: string): Uint8Array => {
  const file = files.get(source);
  if (file === undefined) {
    throw new PublicationSourceError({ resource, path: source, reason: "file is missing from the reviewed folder" });
  }
  return file.content;
};

/** Hash one `source` found inside the folder. Links are never published. */
const resolveSource = async (
  resource: string,
  source: string,
  directory: string,
  sources: Map<string, ResolvedSourceFile>,
  observedFiles?: ReadonlyMap<string, FolderFile>,
): Promise<void> => {
  if (observedFiles !== undefined) {
    const content = observedSource(observedFiles, resource, source);
    sources.set(source, {
      path: resolve(directory, source),
      blob: Schema.decodeUnknownSync(BlobId)(sha256BytesHex(content)),
      bytes: content.byteLength,
    });
    return;
  }
  const path = await resolveSourcePath(resource, directory, source);
  if (!(await lstat(path)).isFile()) {
    throw new PublicationSourceError({
      resource,
      path: source,
      reason: `${path} is not a regular file; links are not published`,
    });
  }
  const digested = await digestSourceFile(path);
  sources.set(source, {
    path,
    blob: Schema.decodeUnknownSync(BlobId)(digested.blob),
    bytes: digested.bytes,
  });
};

/**
 * Hash each resource source. For review, use the captured bytes. For disk
 * publication, stream the files and verify their hashes again during storage.
 */
const resolveResourceSources = (
  resources: ReadonlyArray<ProfileResourceInput>,
  directory: string,
  observedFiles?: ReadonlyMap<string, FolderFile>,
): Effect.Effect<ResolvedSourceFiles, PublicationSourceError | InvalidPublicationInputError> =>
  Effect.tryPromise({
    try: async () => {
      const sources = new Map<string, ResolvedSourceFile>();
      for (const resource of resources) {
        const files = resource.spec.kind === "file"
          ? [resource.spec.source]
          : resource.spec.kind === "skill" ? resource.spec.files.map((file) => file.source) : [];
        for (const source of files) {
          if (source !== undefined) await resolveSource(resource.id, source, directory, sources, observedFiles);
        }
      }
      return sources;
    },
    catch: (cause) =>
      cause instanceof PublicationSourceError
        ? cause
        : new InvalidPublicationInputError({
          reason: `resource source could not be read: ${String(cause)}`,
        }),
  });

const compileFolderInputs = (folder: string, observedFiles?: ReadonlyMap<string, FolderFile>) =>
  Effect.gen(function*() {
    const { profile, configFile } = yield* Effect.tryPromise({
      try: () => readPublication(folder, observedFiles),
      catch: (cause) => new InvalidPublicationInputError({
        reason: cause instanceof CanonicalFolderError
          ? `${cause.path} ${cause.message}`
          : `the Canonical Folder could not be read: ${String(cause)}`,
      }),
    });
    const sources = yield* resolveResourceSources(profile.resources, folder, observedFiles);
    const errors = validateMachineProfile(profile);
    if (errors.length > 0) {
      return yield* Effect.fail(new InvalidPublicationResourcesError(errors));
    }
    const credentialIssue = publicationCredentialIssue(profile.resources);
    if (credentialIssue !== undefined) {
      return yield* new InvalidPublicationInputError({ reason: credentialIssue });
    }
    const encoded = yield* Effect.try({
      try: () => compileProfileCandidate(profile, sources),
      catch: (cause) =>
        cause instanceof ProfileContractError
          ? new InvalidPublicationResourcesError(cause.errors)
          : new InvalidPublicationInputError({
            reason: cause instanceof Error ? cause.message : `resource bytes could not be encoded: ${String(cause)}`,
          }),
    });
    return { profile, configFile, sources, encoded };
  });

/** Compile the Canonical Folder from disk without signing or storing anything. */
export const compileFolder = (folder: string) => compileFolderInputs(folder);

/**
 * Compile what this Source could publish, without signing or storing anything:
 * the folder on disk, or the `observedFiles` a History restore is about to write.
 */
export const preparePublication = (
  folder: string,
  repository: StateRepository["Service"],
  observedFiles?: ReadonlyMap<string, FolderFile>,
) =>
  Effect.gen(function*() {
    const compiled = yield* compileFolderInputs(folder, observedFiles);
    // One Source publishes one Machine Profile. Followers select it by id,
    // so a second id would leave them on the first.
    const published = (yield* repository.listRevisions()).find((revision) => revision.profileId !== compiled.profile.id);
    if (published !== undefined) {
      return yield* new InvalidPublicationInputError({
        reason: `this Source publishes profile ${published.profileId}; set "profile.id" in canonfig.jsonc back to ${published.profileId}`,
      });
    }
    return compiled;
  });

/** The signed representation includes verification rules omitted from the revision's resource index. */
export const revisionChanges = (
  previous: ProfileRevision | undefined,
  next: Pick<ProfileRevision, "digest" | "canonicalBytes">,
) => {
  const previousRevision = previous?.id ?? null;
  if (previous?.digest === next.digest) return { previousRevision, added: [], changed: [], removed: [] };
  const decode = (bytes: string): typeof PublishedMachineProfileSchema.Type => JSON.parse(bytes);
  const { resources, ...metadata } = decode(next.canonicalBytes);
  if (!previous) return { previousRevision, added: [...resources.map(({ id }) => id), "profile"], changed: [], removed: [] };

  const { resources: before, ...oldMetadata } = decode(previous.canonicalBytes);
  const remaining = new Map(before.map((item) => [item.id, item]));
  const added: string[] = [], changed: string[] = [];
  for (const resource of resources) {
    const old = remaining.get(resource.id);
    if (!old) added.push(resource.id);
    else if (!isDeepStrictEqual(old, resource)) changed.push(resource.id);
    remaining.delete(resource.id);
  }
  if (!isDeepStrictEqual(metadata, oldMetadata)) changed.push("profile");
  return { previousRevision, added, changed, removed: [...remaining.keys()] };
};

/** Use captured browser bytes when supplied, and never expose compiled values in a CLI review. */
export const previewPublication = (
  folder: string, repository: StateRepository["Service"], files?: ReadonlyMap<string, FolderFile>,
) => Effect.gen(function*() {
  const { profile, encoded } = yield* preparePublication(folder, repository, files);
  const previous = yield* repository.getLatestRevision(profile.id);
  return { profile, reviewDigest: encoded.digest, changes: revisionChanges(previous, encoded) };
});

/** The authored files behind a revision, named by the digests it signs. */
const publishedFiles = (
  profile: MachineProfile, configFile: FolderFile, sources: ResolvedSourceFiles,
): ReadonlyArray<HistoryFile> => {
  const executable = new Set(profile.resources.flatMap(({ spec }) =>
    spec.kind === "skill" ? spec.files.filter((file) => file.executable).map((file) => file.source)
      : spec.kind === "file" && spec.executable ? [spec.source] : []));
  return [{ path: "canonfig.jsonc", ...configFile }, ...[...sources].map(([path, file]) => ({
    path, executable: executable.has(path), source: file.path, digest: file.blob,
  }))];
};

interface UnsignedRevision {
  readonly id: ProfileRevision["id"];
  readonly profileId: ProfileRevision["profileId"];
  readonly sequence: number;
  readonly canonicalBytes: string;
  readonly digest: string;
  readonly publishedAt: string;
  readonly resources: ReadonlyArray<PublishedResource>;
  readonly groups: ReadonlyArray<ProfileGroup>;
  readonly scheduleDefault?: ScheduleDefault | undefined;
  readonly signingKeyId: string;
}

export const revisionSigningPayload = (
  revision: UnsignedRevision,
): string => {
  // The profile's canonical bytes already authenticate scheduleDefault. Keep
  // it out of this payload shape so the signed fields stay the transport's.
  const { scheduleDefault: _, ...signed } = revision;
  return canonicalJson(asJson(signed));
};

export const makePublication = (
  signer: ProfileRevisionSigner,
  repository: StateRepository["Service"],
) => {
  const publish = (
    input: PublishFolderInput,
  ): Effect.Effect<PublishedFolder, ProfileCatalogPublishError> =>
    Effect.gen(function*() {
      if (input.reviewer.trim().length === 0) {
        return yield* new InvalidPublicationInputError({ reason: "reviewer is required" });
      }
      yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Timestamp)(input.publishedAt),
        catch: (cause) => new InvalidPublicationInputError({ reason: `invalid publication timestamp: ${String(cause)}` }),
      });
      const { profile, configFile, sources, encoded } = yield* preparePublication(input.folder, repository);
      // The approval below names this digest, and storing the blobs rejects a
      // file that no longer matches it, so checking it here binds the review
      // to exactly the content the revision carries.
      if (input.reviewedDigest !== undefined && input.reviewedDigest !== encoded.digest) {
        return yield* new InvalidPublicationInputError({
          reason: "the Canonical Folder changed after it was validated. Validate it again and review the changes before publishing",
        });
      }
      const canonicalBytes = encoded.canonicalBytes;
      const digest = encoded.digest;
      const approval = {
        proposalDigest: digest,
        reviewer: input.reviewer,
        reviewedAt: input.publishedAt,
        recordedAt: input.publishedAt,
      };
      const transportResources = encoded.resources.map((resource, index) => ({
        ...resource, verify: encoded.profile.resources[index]!.verify,
      }));
      const validateMetadata = (revision: ProfileRevision) => Effect.try({
        try: () => assertProfileMetadataBudget({
          id: revision.id, profileId: revision.profileId, sequence: revision.sequence,
          publishedAt: revision.publishedAt, resources: transportResources,
          scheduleDefault: revision.scheduleDefault, signingKeyId: signer.keyId,
          sourceSignature: revision.signature,
        }),
        catch: (cause) => new InvalidPublicationInputError({
          reason: cause instanceof Error ? cause.message : "revision metadata exceeds its transport budget",
        }),
      });

      const persist = (publication: PublicationHistoryInput) => Effect.gen(function*() {
        const { revision } = publication;
        yield* validateMetadata(revision);
        const finishHistory = input.prepareHistory === undefined ? undefined : yield* input.prepareHistory(publication);
        yield* repository.publishRevision({ revision, blobs: encoded.blobs, approval });
        const history = finishHistory === undefined ? undefined : yield* finishHistory;
        return history === undefined ? revision : { ...revision, history };
      });

      // Publishing the content that is already latest is idempotent. Storing
      // its blobs again repairs a Source that lost blob rows.
      const latest = yield* repository.getLatestRevision(profile.id);
      if (latest !== undefined && latest.digest === digest) {
        if (latest.canonicalBytes !== canonicalBytes) {
          return yield* new RevisionImmutableError({
            revision: latest.id,
            message: "the latest revision digest names different content",
          });
        }
        return yield* persist({ revision: latest });
      }

      // Any other content becomes the next sequence, including content an
      // older revision already carries: publishing it again is how an author
      // restores it, and followers always take the highest sequence. The id
      // is content-addressed; when that id is taken by the older revision,
      // the new one appends its sequence.
      const sequence = (latest?.sequence ?? 0) + 1;
      const contentId = Schema.decodeUnknownSync(ProfileRevisionId)(
        `${profile.id}:${digest}`,
      );
      const earlier = yield* repository.findRevision(contentId);
      if (
        earlier !== undefined
        && (
          earlier.profileId !== profile.id
          || earlier.digest !== digest
          || earlier.canonicalBytes !== canonicalBytes
        )
      ) {
        return yield* new RevisionImmutableError({
          revision: contentId,
          message: "content-addressed revision identity names different content",
        });
      }
      const id = earlier === undefined
        ? contentId
        : Schema.decodeUnknownSync(ProfileRevisionId)(`${contentId}:${sequence}`);
      const unsigned: UnsignedRevision = {
        id,
        profileId: profile.id,
        sequence,
        canonicalBytes,
        digest,
        publishedAt: input.publishedAt,
        resources: encoded.resources,
        groups: profile.groups,
        scheduleDefault: profile.scheduleDefault,
        signingKeyId: signer.keyId,
      };
      const payload = revisionSigningPayload(unsigned);
      const signature = yield* signer.sign(payload);
      const verified = yield* signer.verify(payload, signature);
      if (!verified) {
        return yield* new InvalidPublicationSignatureError({
          keyId: signer.keyId,
        });
      }
      const revision: ProfileRevision = {
        id: unsigned.id,
        profileId: unsigned.profileId,
        sequence: unsigned.sequence,
        canonicalBytes: unsigned.canonicalBytes,
        digest: unsigned.digest,
        signature,
        publishedAt: unsigned.publishedAt,
        resources: unsigned.resources,
        groups: unsigned.groups,
        scheduleDefault: unsigned.scheduleDefault,
      };
      return yield* persist({ revision, candidate: {
        previous: latest, files: publishedFiles(profile, configFile, sources), reviewer: input.reviewer,
      } });
    });

  return { publish };
};
