import { Schema } from "effect";
import { parseDocument } from "yaml";
import type { Resource, ItemCategory } from "@/shared/metadata";
import type { GuiProfileSnapshot, GuiProfileConfigWrite } from "../../../src/gui/contract/profile";

export const object = (value: Schema.Json | undefined): Record<string, Schema.Json> => value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
export const strings = (value: Schema.Json | undefined): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
export function encodeText(text: string) {
  const bytes = new TextEncoder().encode(text);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  return btoa(chunks.join(""));
}
export const decodeText = (base64: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)));
export interface DraftFile { path: string; content: string; encoding: "text" | "base64"; executable: boolean }
export interface ExactDraft { json?: string; files: DraftFile[] }
export interface AuthoredItem { resource: Resource; configPath?: (string | number)[]; value?: Schema.Json; itemPath?: string; exact?: ExactDraft }
export const MCP_HARNESSES_LABEL = "Target harnesses";
export const RESOURCE_TARGET_PLATFORMS = [
  ["linux", "Linux target"], ["macos", "macOS target"], ["windows", "Windows target"],
] as const;

export const hasPlatformTargets = (detail: Resource["detail"]) =>
  RESOURCE_TARGET_PLATFORMS.some(([, label]) => Object.hasOwn(detail, label));

export function authoredTarget(detail: Resource["detail"]): string | Record<string, string> | undefined {
  if (!hasPlatformTargets(detail)) return detail.Target;
  return Object.fromEntries(RESOURCE_TARGET_PLATFORMS.flatMap(([platform, label]) => {
    const path = detail[label]?.trim();
    return path ? [[platform, path]] : [];
  }));
}

const fields: Partial<Record<ItemCategory, Record<string, string>>> = {
  rules: { description: "Description", paths: "Paths", activation: "Activation" },
  skills: { name: "Name", description: "Description" },
  agents: { description: "Description", model: "Model", tools: "Tools", writable: "Writable" },
  commands: { description: "Description", argumentHint: "Argument hint" },
  mcp: { transport: "Transport", command: "Command", args: "Args", url: "URL", harnesses: MCP_HARNESSES_LABEL },
  hooks: { id: "Name", event: "Event", run: "Run", matcher: "Capabilities", onFailure: "On failure" },
  credentials: { reference: "Reference" },
  resources: { kind: "Type", target: "Target", source: "Source", policy: "Policy", format: "Format", keys: "Keys" },
};
const FRONTMATTER_PATTERN = /^---\r?\n(?:---(?:\r?\n|$)|([\s\S]*?)\r?\n---(?:\r?\n|$))([\s\S]*)$/;
const listFields: Record<string, true> = { paths: true, tools: true, capabilities: true, harnesses: true };
function representable(category: ItemCategory, value: Record<string, Schema.Json>) {
  const known = fields[category];
  return known !== undefined && Object.entries(value).every(([key, entry]) => {
    if (!(key in known)) return false;
    if (key === "target" && entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      return Object.entries(entry).every(([platform, path]) =>
        RESOURCE_TARGET_PLATFORMS.some(([name]) => name === platform) && typeof path === "string" && path.trim() === path);
    }
    if (key === "keys") return entry !== null && typeof entry === "object" && !Array.isArray(entry);
    if (key === "matcher") return entry !== null && typeof entry === "object" && !Array.isArray(entry) && Object.entries(entry).every(([name, values]) => name === "capabilities" && Array.isArray(values) && values.every((value) => typeof value === "string" && !value.includes(",") && value.trim() === value));
    if (key === "writable") return typeof entry === "boolean";
    if (listFields[key]) return Array.isArray(entry) && entry.every((part) => typeof part === "string" && !part.includes(",") && part.trim() === part);
    if (key === "args" || key === "run") return Array.isArray(entry) && entry.every((part) => typeof part === "string" && part.length > 0 && !/\s/.test(part));
    return typeof entry === "string" && entry.trim() === entry;
  });
}
function details(category: ItemCategory, value: Record<string, Schema.Json>): Record<string, string> {
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
    const label = fields[category]?.[key];
    if (!label || key === "keys" || key === "name" || key === "id") return [];
    if (key === "matcher") return [[label, strings(object(entry).capabilities).join(", ")]];
    if (Array.isArray(entry)) return [[label, entry.join(key === "args" || key === "run" ? " " : ", ")]];
    if (key === "target" && typeof entry === "object") {
      const targets = object(entry);
      return RESOURCE_TARGET_PLATFORMS.flatMap(([platform, label]) => typeof targets[platform] === "string" ? [[label, targets[platform]]] : []);
    }
    return [[label, String(entry)]];
  }));
}
export function draftFiles(files: GuiProfileSnapshot["items"][number]["files"]): DraftFile[] {
  return files.map((file) => { try { return { path: file.path, content: decodeText(file.base64), encoding: "text", executable: file.executable }; } catch { return { path: file.path, content: file.base64, encoding: "base64", executable: file.executable }; } });
}
export function authoredItems(snapshot: GuiProfileSnapshot): AuthoredItem[] {
  const membership = (id: string) => Object.entries(object(snapshot.config.groups)).filter(([, members]) => strings(members).includes(id)).map(([group]) => group);
  const items: AuthoredItem[] = snapshot.items.filter((item) => item.path !== "canonfig.jsonc").map((item) => {
    const category = (item.path === "AGENTS.md" ? "instructions" : item.path.startsWith("files/") ? "resources" : item.path.split("/")[0]) as ItemCategory;
    const id = category === "instructions"
      ? "instructions"
      : category === "rules" || category === "agents" || category === "commands"
        ? item.path.replace(/\.md$/, "")
        : item.path;
    const files = draftFiles(item.files);
    let detail: Record<string, string> = {};
    let exact = true;
    if (files.length === 1 && files[0]!.encoding === "text" && (category === "instructions" || category in fields && !["hooks", "resources"].includes(category))) {
      const text = files[0]!.content;
      if (category === "instructions") { detail = { Body: text }; exact = false; }
      else {
        const match = FRONTMATTER_PATTERN.exec(text);
        const document = parseDocument(match?.[1]?.trim() ? match[1] : "{}");
        const decoded = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Json))(document.toJS());
        if (!document.errors.length && decoded._tag === "Success" && representable(category, decoded.success)) {
          detail = { ...details(category, decoded.success), Body: match?.[2] ?? text }; exact = false;
        }
      }
    }
    return { itemPath: item.path, resource: { id, category, path: category === "skills" || category === "plugins" ? `${item.path}/` : item.path, groups: membership(id), detail, summary: `${files.length} ${files.length === 1 ? "file" : "files"}` }, ...(exact ? { exact: { files } } : {}) };
  });
  for (const category of ["mcp", "hooks", "settings", "tools", "credentials", "resources"] as const) {
    const value = snapshot.config[category];
    const entries = category === "hooks" && Array.isArray(value) ? value.map((hook, index) => ({ name: String(object(hook).id), value: hook, path: [category, index] })) : Object.entries(object(value)).map(([name, value]) => ({ name, value, path: [category, name] }));
    for (const entry of entries) {
      const id = `${category}/${entry.name}`;
      const values = object(entry.value);
      const fieldEditor = entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value) && (category === "settings" || representable(category, values) && (category !== "resources" || values.kind === "config"));
      const keys = category === "settings" ? values : category === "resources" ? object(values.keys) : undefined;
      const sourcePath = typeof values.source === "string" ? values.source : undefined;
      const associated = sourcePath ? snapshot.items.filter((item) => item.path === sourcePath || item.path.startsWith(`${sourcePath}/`)).flatMap((item) => item.files) : [];
      items.push({ configPath: entry.path, value: entry.value, resource: { id, category, path: `canonfig.jsonc → ${category}.${entry.name}`, groups: membership(id), detail: details(category, values), summary: category === "settings" ? `${Object.keys(values).length} keys` : "Authored configuration", ...(keys ? { keys: Object.fromEntries(Object.entries(keys).map(([key, value]) => [key, JSON.stringify(value)])) } : {}) }, ...(fieldEditor ? {} : { exact: { json: JSON.stringify(entry.value, null, 2), files: draftFiles(associated) } }) });
    }
  }
  return items;
}
export function configEdits(path: readonly (string | number)[], before: Schema.Json | undefined, after: Schema.Json | undefined): typeof GuiProfileConfigWrite.Type.edits[number][] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (before !== null && after !== null && typeof before === "object" && typeof after === "object" && !Array.isArray(before) && !Array.isArray(after)) {
    const left = object(before), right = object(after);
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) => configEdits([...path, key], left[key], right[key]));
  }
  return [{ path, ...(after === undefined ? {} : { value: after }) }];
}
function fieldSkippedForCategory(resource: Resource, key: string): boolean {
  if (resource.category === "mcp") {
    const isStdio = (resource.detail.Transport ?? "stdio") === "stdio";
    return isStdio ? key === "url" : key === "command" || key === "args";
  }
  if (resource.category === "resources") {
    const isConfig = resource.detail.Type === "config";
    return key === "target" || (isConfig ? key === "source" || key === "policy" : key === "format");
  }
  return false;
}

function parseFieldText(key: string, text: string): Schema.Json {
  if (key === "matcher") return { capabilities: text.split(",").map((value) => value.trim()).filter(Boolean) };
  if (listFields[key]) return text.split(",").map((value) => value.trim()).filter(Boolean);
  if (key === "args" || key === "run") {
    const trimmed = text.trim();
    return trimmed === "" ? [] : trimmed.split(/\s+/);
  }
  if (key === "writable") return text === "true";
  return text;
}

function parseResourceKeys(resource: Resource): Record<string, Schema.Json> {
  return Object.fromEntries(Object.entries(resource.keys ?? {}).map(([key, text]) => {
    try { return [key, Schema.decodeUnknownSync(Schema.Json)(JSON.parse(text))]; }
    catch { return [key, text]; }
  }));
}

export function fieldValue(resource: Resource): Record<string, Schema.Json> {
  const values: Record<string, Schema.Json> = {};
  for (const [key, label] of Object.entries(fields[resource.category] ?? {})) {
    if (fieldSkippedForCategory(resource, key) || key === "keys") continue;
    const text = resource.detail[label];
    if (text === undefined || text === "" || ((key === "args" || key === "run") && text.trim() === "")) continue;
    values[key] = parseFieldText(key, text);
  }
  if (resource.category === "skills") values.name = resource.id.slice(7);
  if (resource.category === "hooks") values.id = resource.id.slice(6);
  const keys = parseResourceKeys(resource);
  if (resource.category === "settings") return keys;
  if (resource.category === "resources") {
    const target = authoredTarget(resource.detail);
    if (target !== undefined) values.target = target;
    if (values.kind === "config") values.keys = keys;
  }
  return values;
}

type ConfigEdit = typeof GuiProfileConfigWrite.Type.edits[number];
type FileChange = typeof GuiProfileConfigWrite.Type.changes[number];
type SnapshotItem = GuiProfileSnapshot["items"][number];

const CONFIG_CATEGORIES: ReadonlySet<ItemCategory> = new Set([
  "mcp", "hooks", "settings", "tools", "credentials", "resources",
]);

function encodeDraftFile(file: DraftFile, path = file.path) {
  return {
    path,
    base64: file.encoding === "text" ? encodeText(file.content) : file.content,
    executable: file.executable,
  };
}

function exactFileChanges(
  snapshot: GuiProfileSnapshot,
  existingPaths: readonly string[],
  nextFiles: readonly DraftFile[],
  remove: boolean,
): FileChange[] {
  const changes: FileChange[] = [];
  for (const filePath of new Set([...existingPaths, ...nextFiles.map((file) => file.path)])) {
    const file = remove ? undefined : nextFiles.find((candidate) => candidate.path === filePath);
    changes.push({
      path: filePath,
      expectedDigest: snapshot.items.find((item) => item.path === filePath)?.digest ?? null,
      files: file ? [encodeDraftFile(file, filePath)] : [],
    });
  }
  return changes;
}

function preserveUnchangedConfigFields(
  category: ItemCategory,
  before: Resource,
  next: Resource,
  originalValue: Schema.Json | undefined,
  nextValue: Schema.Json,
): Schema.Json {
  if (nextValue === null || typeof nextValue !== "object" || Array.isArray(nextValue)) return nextValue;
  const prior = object(originalValue);
  const updated = object(nextValue);
  for (const [key, label] of Object.entries(fields[category] ?? {})) {
    if (!fieldSkippedForCategory(next, key) && key !== "id" && key !== "keys" && key !== "target" && Object.hasOwn(prior, key) && before.detail[label] === next.detail[label]) {
      updated[key] = prior[key]!;
    }
  }
  return updated;
}

function writeConfigItem(
  snapshot: GuiProfileSnapshot,
  original: AuthoredItem | undefined,
  before: Resource | undefined,
  next: Resource,
  exact: ExactDraft | undefined,
  remove: boolean,
): { edits: ConfigEdit[]; changes: FileChange[]; nextId: string } {
  const edits: ConfigEdit[] = [];
  const name = next.id.slice(next.category.length + 1);
  const path = original?.configPath
    ?? (next.category === "hooks" ? ["hooks", Array.isArray(snapshot.config.hooks) ? snapshot.config.hooks.length : 0] : [next.category, name]);
  let value: Schema.Json | undefined = remove
    ? undefined
    : exact?.json !== undefined
    ? Schema.decodeUnknownSync(Schema.Json)(JSON.parse(exact.json))
    : fieldValue(next);
  let nextId = next.id;
  if (!remove && next.category === "hooks" && exact?.json !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = object(value);
    if (before === undefined || before.id !== next.id) {
      value = { ...entries, id: name };
    } else if (typeof entries.id === "string" && entries.id.length > 0) {
      nextId = `hooks/${entries.id}`;
    }
  }
  if (!remove && exact?.json === undefined && before && value !== undefined) {
    value = preserveUnchangedConfigFields(next.category, before, next, original?.value, value);
  }
  if (original && before?.id !== next.id && next.category !== "hooks") {
    edits.push({ path });
    edits.push({ path: [next.category, name], value });
  } else {
    edits.push(...configEdits(path, original?.value, value));
  }
  const changes = exact && !remove
    ? exactFileChanges(snapshot, (original?.exact?.files ?? []).map((file) => file.path), exact.files, false)
    : [];
  return { edits, changes, nextId };
}

function itemFilePath(original: AuthoredItem | undefined, next: Resource): string {
  if (next.category === "instructions") return "AGENTS.md";
  if (next.category === "skills" || next.category === "plugins") return next.id;
  if (original?.exact) return original.itemPath!;
  return `${next.id}.md`;
}

function rewriteRenamedPath(filePath: string, previousPath: string, nextPath: string): string {
  if (filePath === previousPath) return nextPath;
  if (filePath.startsWith(`${previousPath}/`)) return `${nextPath}${filePath.slice(previousPath.length)}`;
  return filePath;
}

function renderMarkdownItemFiles(
  previous: SnapshotItem | undefined,
  before: Resource | undefined,
  next: Resource,
  path: string,
): DraftFile[] {
  const oldText = previous?.files[0] ? decodeText(previous.files[0].base64) : "";
  const match = FRONTMATTER_PATTERN.exec(oldText);
  const document = parseDocument(match?.[1]?.trim() ? match[1] : "{}");
  const values = fieldValue(next);
  for (const [key, label] of Object.entries(fields[next.category] ?? {})) {
    if (before && next.detail[label] === before.detail[label] && key !== "name") continue;
    if (values[key] === undefined) document.delete(key);
    else document.set(key, values[key]);
  }
  const unchanged = before && before.id === next.id && JSON.stringify(before.detail) === JSON.stringify(next.detail);
  const serializedFrontmatter = document.toString();
  const frontmatterBody = serializedFrontmatter.trim() === "{}" ? "" : serializedFrontmatter;
  const content = unchanged
    ? oldText
    : next.category === "instructions"
    ? next.detail.Body ?? ""
    : `${Object.keys(values).length || match ? `---\n${frontmatterBody}---\n` : ""}${next.detail.Body ?? ""}`;
  return [{
    path: next.category === "skills" ? `${path}/SKILL.md` : path,
    content,
    encoding: "text",
    executable: previous?.files[0]?.executable ?? false,
  }];
}

function writeFileItem(
  snapshot: GuiProfileSnapshot,
  original: AuthoredItem | undefined,
  before: Resource | undefined,
  next: Resource,
  exact: ExactDraft | undefined,
  remove: boolean,
): FileChange[] {
  const path = itemFilePath(original, next);
  const previous = snapshot.items.find((item) => item.path === original?.itemPath);
  const files = exact?.files ?? renderMarkdownItemFiles(previous, before, next, path);
  if (exact && next.category !== "skills" && next.category !== "plugins") {
    return exactFileChanges(snapshot, previous?.files.map((file) => file.path) ?? [], files, remove);
  }
  const changes: FileChange[] = [];
  const renamed = previous !== undefined && previous.path !== path;
  if (renamed) changes.push({ path: previous.path, expectedDigest: previous.digest, files: [] });
  changes.push({
    path,
    expectedDigest: previous?.path === path ? previous.digest : null,
    files: remove
      ? []
      : files.map((file) => encodeDraftFile(file, renamed && exact ? rewriteRenamedPath(file.path, previous.path, path) : file.path)),
  });
  return changes;
}

function groupMembershipEdits(
  snapshot: GuiProfileSnapshot,
  before: Resource | undefined,
  next: Resource,
  remove: boolean,
): ConfigEdit[] {
  const edits: ConfigEdit[] = [];
  for (const [group, members] of Object.entries(object(snapshot.config.groups))) {
    const current = strings(members);
    const nextMembers = [...new Set(current.flatMap((id) =>
      id === before?.id || id === next.id ? (!remove && next.groups.includes(group) ? [next.id] : []) : [id]
    ))];
    if (!remove && next.groups.includes(group) && !nextMembers.includes(next.id)) nextMembers.push(next.id);
    if (JSON.stringify(current) !== JSON.stringify(nextMembers)) edits.push({ path: ["groups", group], value: nextMembers });
  }
  return edits;
}

export function itemWrite(
  snapshot: GuiProfileSnapshot,
  before: Resource | undefined,
  next: Resource,
  exact?: ExactDraft,
  remove = false,
): typeof GuiProfileConfigWrite.Type {
  const original = before ? authoredItems(snapshot).find((entry) => entry.resource.id === before.id) : undefined;
  const isConfig = original?.configPath !== undefined || (!original?.itemPath && CONFIG_CATEGORIES.has(next.category));
  const edits: ConfigEdit[] = [];
  const changes: FileChange[] = [];
  let nextResource = next;
  if (isConfig) {
    const result = writeConfigItem(snapshot, original, before, next, exact, remove);
    edits.push(...result.edits);
    changes.push(...result.changes);
    if (result.nextId !== next.id) nextResource = { ...next, id: result.nextId };
  } else {
    changes.push(...writeFileItem(snapshot, original, before, next, exact, remove));
  }
  edits.push(...groupMembershipEdits(snapshot, before, nextResource, remove));
  return {
    expectedDigest: snapshot.items.find((item) => item.path === "canonfig.jsonc")?.digest ?? null,
    edits,
    changes,
  };
}
