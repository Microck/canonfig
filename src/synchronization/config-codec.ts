import { stringify as stringifyToml } from "smol-toml";
import {
  Document,
  isMap,
  isNode,
  isScalar,
  parseDocument,
  Scalar,
  visit,
  type Pair,
  type YAMLMap,
  type ToStringOptions,
} from "yaml";
import { Predicate, Schema } from "effect";

import type { ResourceSpecInput } from "../domain/profile.ts";
import type { AppliedResourceRecord } from "../domain/synchronization.ts";
import { configPathSegments } from "../domain/config-path.ts";
import { sha256BytesHex } from "../profile/profile-codec.ts";
import { parseJsoncObject, removeJsoncValue, setJsoncValue } from "./config-jsonc.ts";
import { readTomlNativeDocument, rejectNull, removeTomlValue, setTomlValue } from "./config-toml.ts";
import {
  cloneNativeObject,
  cloneNativeValue,
  type ConfigJson,
  type ConfigObject,
  ConfigRepresentationError,
  configValueAt,
  configValuesEqual,
  isConfigObject,
  isNativeBigInt,
  isNativeNumber,
  isNativeObject,
  type NativeConfigObject,
  type NativeConfigValue,
  nativeToConfigJson,
  nativeValueAt,
  nativeValuesEqual,
  nestNativeValue,
  segmentsEqual,
  segmentsStartWith,
} from "./config-value.ts";

export { ConfigRepresentationError } from "./config-value.ts";

export type ConfigFormat =
  Extract<ResourceSpecInput, { readonly kind: "config" }>["format"];

const ConfigDocumentSchema = Schema.Record(Schema.String, Schema.MutableJson);
export interface ConfigDocument {
  [key: string]: typeof Schema.MutableJson.Type;
}

const formatName = { json: "JSON", toml: "TOML", yaml: "YAML" } satisfies Record<ConfigFormat, string>;

/** The owner-only mode of a config file that holds values resolved from the secret store. */
export const secretConfigMode = 0o600;

/** Failed verification can report the requested paths without quoting file contents. */
export class ConfigOwnershipError extends ConfigRepresentationError {
  constructor(format: ConfigFormat, paths: ReadonlyArray<string>) {
    super(`cannot edit the ${formatName[format]} file in place without changing values outside the owned keys. Check the requested paths ${paths.map((path) => JSON.stringify(path)).join(", ")} for shared YAML anchors or inline tables, then run synchronization again`);
  }
}

/**
 * The detail of a failure to parse, edit or verify a config file. A file that
 * holds resolved secrets gets none of the parser's message: the YAML and TOML
 * parsers quote the offending line, which can be a secret, and the message
 * reaches plans, logs and the state database. Ownership failures contain
 * only the paths the resource requested, so those diagnostics are safe.
 */
export const configFailureDetail = (holdsSecrets: boolean | undefined, failure: string | Error): string => {
  if (holdsSecrets === true && !(failure instanceof ConfigOwnershipError)) {
    return "the details are withheld because the file holds shared secrets";
  }
  return failure instanceof Error ? failure.message : failure;
};

/**
 * YAML 1.1 readers (PyYAML, and so Python clients) resolve these plain scalars
 * to booleans, null, numbers or timestamps. YAML 1.2 writers leave most of them
 * plain, so Canonfig quotes every string it writes that matches one.
 */
const yaml11NonString = new RegExp(
  [
    "y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF",
    "~|null|Null|NULL|<<|=",
    "[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+",
    "[-+]?(?:[0-9][0-9_]*)?\\.[0-9.]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\\.[0-9_]*",
    "[-+]?\\.(?:inf|Inf|INF)|\\.(?:nan|NaN|NAN)",
    "\\d{4}-\\d\\d?-\\d\\d?(?:(?:[Tt]|[ \\t]+)\\d\\d?:\\d\\d:\\d\\d(?:\\.\\d*)?(?:[ \\t]*(?:Z|[-+]\\d\\d?(?::\\d\\d)?))?)?",
  ].map((alternative) => `(?:${alternative})`).join("|").replace(/^/u, "^(?:").concat(")$"),
  "u",
);

/** Quote strings Canonfig created (nodes without a source range) that YAML 1.1 would not read as strings. */
const quoteCreatedYamlStrings = (document: Document): void => {
  visit(document, {
    Pair(_, pair) {
      if (Schema.is(Schema.String)(pair.key)) pair.key = new Scalar(pair.key);
    },
    Scalar(_, scalar) {
      if (scalar.range === undefined && Schema.is(Schema.String)(scalar.value) && yaml11NonString.test(scalar.value)) {
        scalar.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
};

type YamlExactValue =
  | string
  | number
  | boolean
  | null
  | bigint
  | ReadonlyArray<YamlExactValue>
  | { readonly [key: string]: YamlExactValue };

const YamlExactValueSchema: Schema.Codec<YamlExactValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Finite,
    Schema.Boolean,
    Schema.Null,
    Schema.BigInt,
    Schema.Array(YamlExactValueSchema),
    Schema.Record(Schema.String, YamlExactValueSchema),
  ])
);
const YamlExactDocumentSchema = Schema.Record(Schema.String, YamlExactValueSchema);

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const normalizeYamlExact = (value: NativeConfigValue): NativeConfigValue => {
  if (isNativeBigInt(value)) {
    return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value;
  }
  if (Array.isArray(value)) return value.map(normalizeYamlExact);
  if (isNativeObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalizeYamlExact(entry)]));
  }
  return value;
};

/**
 * Convert a native value to the exact value YAML produces when emitted and
 * re-parsed with `intAsBigInt: true`. Unsafe integral numbers whose JS decimal
 * text has no exponent (such as `1000000000000000100`) emit as those decimal
 * digits and re-parse as `BigInt(String(value))`.
 */
const yamlOwnedExactValue = (value: NativeConfigValue): NativeConfigValue => {
  if (Object.is(value, -0)) return 0;
  if (isNativeNumber(value) && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    const decimal = String(value);
    if (/^-?\d+$/u.test(decimal)) return BigInt(decimal);
  }
  if (Array.isArray(value)) return value.map(yamlOwnedExactValue);
  if (isNativeObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, yamlOwnedExactValue(entry)]));
  }
  return value;
};

// Parse integers as BigInt so 64-bit unowned scalars keep their exact digits on re-serialization.
const parseYaml = (text: string): Document.Parsed => {
  const document = parseDocument(text, { intAsBigInt: true });
  const error = document.errors[0];
  if (error !== undefined) throw new SyntaxError(error.message);
  return document;
};

// Marker-only YAML documents (such as `---\n` or `---\n...\n`) parse as an
// untagged, unanchored empty null scalar rather than `contents === null`.
const isEmptyYamlDocument = (document: Document): boolean =>
  document.contents === null
  || (
    isScalar(document.contents)
    && document.contents.value === null
    && document.contents.source === ""
    && document.contents.tag === undefined
    && document.contents.anchor === undefined
  );

/**
 * The document's root mapping with out-of-range 64-bit integers preserved as
 * BigInt; an empty document is an empty mapping. A root that is not an object
 * is a SyntaxError, checked before its values are decoded.
 */
const yamlExactMapping = (document: Document): NativeConfigObject => {
  if (isEmptyYamlDocument(document)) return {};
  const value: unknown = document.toJS();
  if (!Predicate.isObject(value)) {
    throw new SyntaxError(`the ${formatName.yaml} document root is not a mapping`);
  }
  const decoded = Schema.decodeUnknownSync(YamlExactDocumentSchema)(value);
  return Object.fromEntries(Object.entries(decoded).map(([key, entry]) => [key, normalizeYamlExact(entry)]));
};

const eolOf = (text: string): string => text.includes("\r\n") ? "\r\n" : "\n";

/**
 * Parse config text preserving native TOML `TomlDate` and TOML/YAML 64-bit
 * `bigint` values. JSON files are read as JSONC; whitespace-only text is empty.
 */
export const parseNativeConfigDocument = (
  format: ConfigFormat,
  text: string,
): NativeConfigObject => {
  if (text.trim().length === 0) return {};
  return format === "json"
    ? { ...Schema.decodeUnknownSync(ConfigDocumentSchema)(parseJsoncObject(text)) }
    : format === "toml"
    ? readTomlNativeDocument(text)
    : yamlExactMapping(parseYaml(text));
};

/** Parse config text. JSON files are read as JSONC; whitespace-only text is an empty document. */
export const parseConfigDocument = (
  format: ConfigFormat,
  text: string,
): ConfigDocument => {
  const native = parseNativeConfigDocument(format, text);
  return {
    ...Schema.decodeUnknownSync(ConfigDocumentSchema)(
      Object.fromEntries(Object.entries(native).map(([key, entry]) => [key, nativeToConfigJson(entry)])),
    ),
  };
};

/** Serialize a native document from scratch, preserving TOML dates and 64-bit bigints. */
export const serializeNativeConfigDocument = (
  format: ConfigFormat,
  document: NativeConfigObject,
): string => {
  switch (format) {
    case "json":
      return `${JSON.stringify(
        Object.fromEntries(Object.entries(document).map(([key, entry]) => [key, nativeToConfigJson(entry)])),
        undefined,
        2,
      )}\n`;
    case "toml":
      rejectNull(document, []);
      return stringifyToml(document);
    case "yaml": {
      const yaml = new Document(cloneNativeObject(document));
      quoteCreatedYamlStrings(yaml);
      return yaml.toString({ lineWidth: 0 });
    }
  }
};

/** Serialize a document from scratch, for a new file or a digest of owned values. */
export const serializeConfigDocument = (
  format: ConfigFormat,
  document: ConfigDocument,
): string => serializeNativeConfigDocument(format, document);

const sortedNativeKeys = (value: NativeConfigValue): NativeConfigValue =>
  Array.isArray(value)
    ? value.map(sortedNativeKeys)
    : isNativeObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedNativeKeys(value[key]!)]))
    : value;

export const getNativeConfigPath = (
  document: NativeConfigObject,
  path: string,
): NativeConfigValue | undefined => nativeValueAt(document, configPathSegments(path));

export const setNativeConfigPath = (
  document: NativeConfigObject,
  path: string,
  value: NativeConfigValue,
): void => {
  const segments = configPathSegments(path);
  const cloned = cloneNativeValue(value);
  let parent = document;
  for (const segment of segments.slice(0, -1)) {
    const child = Object.hasOwn(parent, segment) ? parent[segment] : undefined;
    if (child === undefined || child === null) {
      const created: NativeConfigObject = {};
      parent[segment] = created;
      parent = created;
      continue;
    }
    if (!isNativeObject(child)) {
      throw new TypeError(`config key path crosses a non-object value: ${path}`);
    }
    const mutableNested = cloneNativeObject(child);
    parent[segment] = mutableNested;
    parent = mutableNested;
  }
  parent[segments.at(-1)!] = cloned;
};

export const removeNativeConfigPath = (
  document: NativeConfigObject,
  path: string,
): void => {
  const segments = configPathSegments(path);
  const prefix = segments.slice(0, -1);
  const leaf = segments.at(-1)!;
  let probe: NativeConfigObject = document;
  for (const segment of prefix) {
    if (!Object.hasOwn(probe, segment)) return;
    const nested = probe[segment];
    if (!isNativeObject(nested)) return;
    probe = nested;
  }
  if (!Object.hasOwn(probe, leaf) && (prefix.length === 0 || Object.keys(probe).length > 0)) return;
  const parents: Array<{ readonly document: NativeConfigObject; readonly segment: string }> = [];
  let current = document;
  for (const segment of prefix) {
    const nested = current[segment];
    if (!isNativeObject(nested)) return;
    parents.push({ document: current, segment });
    const mutableNested = cloneNativeObject(nested);
    current[segment] = mutableNested;
    current = mutableNested;
  }
  if (Object.hasOwn(current, leaf)) delete current[leaf];
  for (const parent of parents.reverse()) {
    const child = Object.hasOwn(parent.document, parent.segment) ? parent.document[parent.segment] : undefined;
    if (isNativeObject(child) && Object.keys(child).length === 0) {
      delete parent.document[parent.segment];
    }
  }
};

/**
 * The canonical bytes of a config resource's owned keys, preserving native
 * TOML dates and 64-bit bigints while producing identical bytes for JSON values.
 */
export const renderNativeConfigDocument = (spec: {
  readonly format: ConfigFormat;
  readonly keys: ReadonlyArray<{ readonly path: string; readonly value: NativeConfigValue }>;
}): Uint8Array => {
  const document: NativeConfigObject = {};
  for (const entry of [...spec.keys].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)) {
    setNativeConfigPath(document, entry.path, sortedNativeKeys(entry.value));
  }
  return new TextEncoder().encode(serializeNativeConfigDocument(spec.format, document));
};

/**
 * The canonical bytes of a config resource's owned keys, as published, as
 * desired on a follower, and as observed there. Object keys are sorted the way
 * the signed revision's canonical JSON sorts them, so the digest is the same
 * whether a value comes from the authored profile, the fetched revision or a
 * follower file that lists the same keys in another order.
 */
export const renderConfigDocument = (spec: {
  readonly format: ConfigFormat;
  readonly keys: ReadonlyArray<{ readonly path: string; readonly value: ConfigJson }>;
}): Uint8Array => renderNativeConfigDocument({
  format: spec.format,
  keys: spec.keys.map((entry) => ({ path: entry.path, value: Schema.decodeUnknownSync(Schema.MutableJson)(entry.value) })),
});

export const nativeConfigKeysDigest = (
  format: ConfigFormat,
  document: NativeConfigObject,
  keys: ReadonlyArray<string>,
): string | undefined => {
  const present = keys.flatMap((key) => {
    const value = getNativeConfigPath(document, key);
    return value === undefined ? [] : [{ path: key, value }];
  });
  return present.length === 0 ? undefined : sha256BytesHex(renderNativeConfigDocument({ format, keys: present }));
};

/**
 * The digest of `keys`' values in a document, rendered exactly as a desired
 * config digest is, or undefined when none of them is present. Observation and
 * Applied Resource Records both use it, so they compare like with like.
 */
export const configKeysDigest = (
  format: ConfigFormat,
  document: ConfigObject,
  keys: ReadonlyArray<string>,
): string | undefined => nativeConfigKeysDigest(format, document, keys);

export const setConfigPath = (
  document: ConfigDocument,
  path: string,
  value: ConfigJson,
): void => {
  const segments = configPathSegments(path);
  const parsedValue = Schema.decodeUnknownSync(Schema.MutableJson)(value);
  let parent = document;
  for (const segment of segments.slice(0, -1)) {
    const child = Object.hasOwn(parent, segment) ? parent[segment] : undefined;
    if (child === undefined || child === null) {
      const created: ConfigDocument = {};
      parent[segment] = created;
      parent = created;
      continue;
    }
    if (!isConfigObject(child)) {
      throw new TypeError(`config key path crosses a non-object value: ${path}`);
    }
    const mutableNested = { ...child };
    parent[segment] = mutableNested;
    parent = mutableNested;
  }
  parent[segments.at(-1)!] = parsedValue;
};

export const getConfigPath = (
  document: ConfigObject,
  path: string,
): ConfigJson | undefined => configValueAt(document, configPathSegments(path));

export const removeConfigPath = (
  document: ConfigDocument,
  path: string,
): void => {
  const segments = configPathSegments(path);
  const prefix = segments.slice(0, -1);
  const leaf = segments.at(-1)!;
  let probe: ConfigDocument = document;
  for (const segment of prefix) {
    if (!Object.hasOwn(probe, segment)) return;
    const nested = probe[segment];
    if (!isConfigObject(nested)) return;
    probe = nested;
  }
  if (!Object.hasOwn(probe, leaf) && (prefix.length === 0 || Object.keys(probe).length > 0)) return;
  const parents: Array<{
    readonly document: ConfigDocument;
    readonly segment: string;
  }> = [];
  let current = document;
  for (const segment of prefix) {
    const nested = current[segment];
    if (!isConfigObject(nested)) return;
    parents.push({ document: current, segment });
    const mutableNested = { ...nested };
    current[segment] = mutableNested;
    current = mutableNested;
  }
  if (Object.hasOwn(current, leaf)) delete current[leaf];
  for (const parent of parents.reverse()) {
    const child = Object.hasOwn(parent.document, parent.segment) ? parent.document[parent.segment] : undefined;
    if (isConfigObject(child) && Object.keys(child).length === 0) {
      delete parent.document[parent.segment];
    }
  }
};

export interface ConfigTextEdit {
  /** Owned paths to delete first; emptied parent objects go with them. */
  readonly removes?: ReadonlyArray<string> | undefined;
  readonly sets: ReadonlyArray<{ readonly path: string; readonly value: ConfigJson }>;
}

export interface NativeConfigTextEdit {
  /** Owned paths to delete first; emptied parent objects go with them. */
  readonly removes?: ReadonlyArray<string> | undefined;
  readonly sets: ReadonlyArray<{ readonly path: string; readonly value: NativeConfigValue }>;
}

export interface ConfigOwnership {
  readonly resource: string;
  readonly applied?: AppliedResourceRecord | undefined;
}

/** MCP servers the Codex and ChatGPT apps write into Codex's config for themselves, and change when they update. */
export const codexAppServers: ReadonlyArray<string> = ["node_repl", "cua_repl"];

/**
 * The app servers in a config that are not Canonfig's. `mcp_servers` stays one ownership and snapshot key, so these are
 * taken out before it is compared, and put back when it is written. One the profile declares is managed like any other.
 */
const nativeAppServers = (resource: string | undefined, document: NativeConfigObject, applied?: AppliedResourceRecord): NativeConfigObject => {
  const servers = resource === "harness:codex:config" && Object.hasOwn(document, "mcp_servers") ? document.mcp_servers : undefined;
  if (servers === undefined || !isNativeObject(servers)) return {};
  const managed = applied?.ownership === "ConfigKeys" ? applied.mcpNames ?? [] : [];
  return Object.fromEntries(Object.entries(servers).filter(([name]) => codexAppServers.includes(name) && !managed.includes(name)));
};

/** A config without the app servers that are not Canonfig's. Pass `desired` once it is written: what it declares is now managed. */
export const managedNativeConfig = (
  resource: string | undefined,
  document: NativeConfigObject,
  applied?: AppliedResourceRecord,
  desired: NativeConfigObject = {},
): NativeConfigObject => {
  const native = Object.keys(nativeAppServers(resource, document, applied))
    .filter((name) => getNativeConfigPath(desired, `mcp_servers.${name}`) === undefined);
  if (native.length === 0 || !isNativeObject(document.mcp_servers)) return document;
  const servers = Object.fromEntries(Object.entries(document.mcp_servers).filter(([name]) => !native.includes(name)));
  const managed = { ...document };
  if (Object.keys(servers).length) managed.mcp_servers = servers;
  else delete managed.mcp_servers;
  return managed;
};

const keepNativeServers = (native: NativeConfigObject, edit: NativeConfigTextEdit): NativeConfigTextEdit => {
  const key = "mcp_servers";
  const removesMcpServers = edit.removes?.some((path) => segmentsEqual(configPathSegments(path), [key])) ?? false;
  const removes = edit.removes?.filter((path) => {
    const segments = configPathSegments(path);
    return !segmentsEqual(segments, [key]) && !Object.keys(native).some((name) => segmentsStartWith(segments, [key, name]));
  });
  let setsMcpServersObject = false;
  const sets = edit.sets.map((entry) => {
    if (segmentsEqual(configPathSegments(entry.path), [key]) && isNativeObject(entry.value)) {
      setsMcpServersObject = true;
      return { path: entry.path, value: { ...native, ...entry.value } };
    }
    return entry;
  });
  if (!removesMcpServers) return { ...edit, removes, sets };
  // Removing mcp_servers must clear previously managed siblings before any
  // desired sets run, without overwriting a desired mcp_servers table or child.
  return {
    removes,
    sets: setsMcpServersObject ? sets : [{ path: key, value: native }, ...sets],
  };
};

const yamlOutputOptions = (text: string): ToStringOptions => ({
  lineWidth: 0,
  indent: /\n( +)[^\s#-]/u.exec(text)?.[1]?.length ?? 2,
  indentSeq: !/(?:^|\n)( *)[^\s#][^\n]*:[ \t]*\r?\n\1- /u.test(text),
  flowCollectionPadding: !/[[{][^\s\]}]/u.test(text) || /[[{] \S/u.test(text),
});

const yamlKey = ({ key }: Pair) => isScalar(key) ? String(key.value ?? "") : undefined;

// toJS exposes the last pair when typed and quoted keys stringify alike.
const yamlPath = (document: Document, requested: ReadonlyArray<string>) => {
  const parents: YAMLMap[] = [];
  let existing: unknown = document.contents;
  const path = requested.map((segment) => {
    if (!isMap(existing)) return segment;
    parents.push(existing);
    for (let index = existing.items.length - 1; index >= 0; index -= 1) {
      const pair = existing.items[index]!;
      if (yamlKey(pair) === segment) {
        existing = pair.value;
        return pair.key;
      }
    }
    existing = undefined;
    return segment;
  });
  return { path, parents, existing };
};

const removeYaml = (document: Document, requested: ReadonlyArray<string>): void => {
  const { parents } = yamlPath(document, requested);
  if (parents.length !== requested.length) return;
  for (let depth = parents.length - 1; depth >= 0; depth -= 1) {
    const parent = parents[depth]!;
    parent.items = parent.items.filter((pair) => yamlKey(pair) !== requested[depth]);
    if (parent.items.length > 0) break;
  }
};

const setYaml = (document: Document, requested: ReadonlyArray<string>, desired: NativeConfigValue): void => {
  const { path, parents, existing } = yamlPath(document, requested);
  const depth = parents.length;
  // Write the mapping where the null lived so the parent node's comment and
  // anchor can be preserved by the same replacement code as any other edit.
  const nullParent = depth < requested.length && isScalar(existing) && existing.value === null;
  const segments = nullParent ? requested.slice(0, depth) : requested;
  const value = nullParent ? nestNativeValue(requested.slice(depth), desired) : desired;
  const current = nativeValueAt(yamlExactMapping(document), segments);
  const exactDesired = yamlOwnedExactValue(value);
  if (current !== undefined && nativeValuesEqual(current, exactDesired)) return;
  if (isMap(existing) && isNativeObject(value) && isNativeObject(current)) {
    // Edit a mapping key by key so its anchor, comments and untouched entries stay.
    for (const [key, entry] of Object.entries(value)) setYaml(document, [...segments, key], entry);
    existing.items = existing.items.filter((pair) => {
      const key = yamlKey(pair);
      return key === undefined || Object.hasOwn(value, key);
    });
    return;
  }
  const node = document.createNode(exactDesired);
  if (isNode(existing)) {
    node.comment = existing.comment;
    node.commentBefore = existing.commentBefore;
    node.spaceBefore = existing.spaceBefore;
    // Keeping the anchor keeps aliases resolvable; verification then rejects
    // the edit if it would change what an alias elsewhere reads.
    node.anchor = existing.anchor;
    if (
      isScalar(existing)
      && isScalar(node)
      && Schema.is(Schema.Number)(existing.value)
      && Schema.is(Schema.Number)(value)
      && Number.isSafeInteger(value)
      && (!Number.isInteger(existing.value) || (existing.minFractionDigits ?? 0) > 0 || existing.format === "EXP")
    ) {
      if (existing.format === "EXP") node.format = "EXP";
      else node.minFractionDigits = Math.max(1, existing.minFractionDigits ?? 0);
    }
  }
  document.setIn(path.slice(0, segments.length), node);
};

const editYaml = (
  text: string,
  removes: ReadonlyArray<ReadonlyArray<string>>,
  sets: ReadonlyArray<{ readonly segments: ReadonlyArray<string>; readonly value: NativeConfigValue }>,
): string => {
  const document: Document = parseYaml(text);
  if (isEmptyYamlDocument(document)) {
    const empty = document.createNode({});
    if (document.contents !== null) {
      empty.commentBefore = document.contents.commentBefore;
      empty.comment = document.contents.comment;
    }
    document.contents = empty;
  }
  for (const segments of removes) removeYaml(document, segments);
  for (const { segments, value } of sets) setYaml(document, segments, value);
  quoteCreatedYamlStrings(document);
  const output = document.toString(yamlOutputOptions(text));
  return eolOf(text) === "\n" ? output : output.replaceAll("\n", "\r\n");
};

/**
 * Apply owned-key edits to existing config text in place, preserving native
 * TOML `TomlDate` and TOML/YAML 64-bit `bigint` values. Comments, anchors,
 * layout and the literal spelling of every value outside the owned keys are
 * kept. The result is parsed again and must equal the parsed original with
 * exactly these edits applied; otherwise this throws a
 * ConfigRepresentationError rather than write a file that means something else.
 * `undefined` or whitespace-only text is written as a fresh document.
 */
export const editNativeConfigText = (
  format: ConfigFormat,
  text: string | undefined,
  edit: NativeConfigTextEdit,
  ownership?: ConfigOwnership,
): string => {
  const current = text === undefined ? {} : parseNativeConfigDocument(format, text);
  const native = nativeAppServers(ownership?.resource, current, ownership?.applied);
  if (Object.keys(native).length > 0) edit = keepNativeServers(native, edit);
  const expected: NativeConfigObject = cloneNativeObject(current);
  const removes = edit.removes ?? [];
  for (const path of removes) removeNativeConfigPath(expected, path);
  for (const entry of edit.sets) {
    const nextValue = format === "yaml"
      ? yamlOwnedExactValue(entry.value)
      : format === "json"
      ? Schema.decodeUnknownSync(Schema.MutableJson)(nativeToConfigJson(entry.value))
      : entry.value;
    setNativeConfigPath(expected, entry.path, nextValue);
  }
  if (text !== undefined && nativeValuesEqual(current, expected)) return text;
  if (text === undefined || text.trim().length === 0) return serializeNativeConfigDocument(format, expected);
  const removeSegments = removes.map(configPathSegments);
  const sets = edit.sets.map((entry) => ({
    segments: configPathSegments(entry.path),
    value: cloneNativeValue(entry.value),
  }));
  let output = text;
  try {
    switch (format) {
      case "json":
        for (const segments of removeSegments) output = removeJsoncValue(output, segments);
        for (const { segments, value } of sets) {
          const jsonValue = Schema.decodeUnknownSync(Schema.MutableJson)(nativeToConfigJson(value));
          const present = configValueAt(parseJsoncObject(output), segments);
          if (present === undefined || !configValuesEqual(present, jsonValue)) {
            output = setJsoncValue(output, segments, jsonValue);
          }
        }
        break;
      case "toml":
        for (const segments of removeSegments) output = removeTomlValue(output, segments, expected);
        for (const { segments, value } of sets) output = setTomlValue(output, segments, value, expected);
        break;
      case "yaml":
        output = editYaml(text, removeSegments, sets);
        break;
    }
  } catch (error) {
    if (error instanceof ConfigRepresentationError) throw error;
    throw new ConfigRepresentationError(
      `cannot edit the ${formatName[format]} file in place: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let written: NativeConfigObject;
  try {
    written = parseNativeConfigDocument(format, output);
  } catch (error) {
    throw new ConfigRepresentationError(
      `editing the ${formatName[format]} file in place produced invalid ${formatName[format]} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!nativeValuesEqual(written, expected)) {
    throw new ConfigOwnershipError(format, [...removes, ...edit.sets.map(({ path }) => path)]);
  }
  return output;
};

/**
 * Apply owned-key edits to existing config text in place. Comments, anchors,
 * layout and the literal spelling of every value outside the owned keys are
 * kept.
 */
export const editConfigText = (
  format: ConfigFormat,
  text: string | undefined,
  edit: ConfigTextEdit,
  ownership?: ConfigOwnership,
): string => editNativeConfigText(format, text, edit, ownership);
