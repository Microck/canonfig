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
import { Schema } from "effect";

import type { ResourceSpecInput } from "../domain/profile.ts";
import type { AppliedResourceRecord } from "../domain/synchronization.ts";
import { configPathSegments } from "../domain/config-path.ts";
import { sha256BytesHex } from "../profile/profile-codec.ts";
import { parseJsoncObject, removeJsoncValue, setJsoncValue } from "./config-jsonc.ts";
import { readTomlDocument, rejectNull, removeTomlValue, setTomlValue } from "./config-toml.ts";
import {
  type ConfigJson,
  type ConfigObject,
  ConfigRepresentationError,
  configValueAt,
  configValuesEqual,
  isConfigObject,
  nestConfigValue,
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

type ExactConfigValue =
  | string
  | number
  | boolean
  | null
  | bigint
  | ReadonlyArray<ExactConfigValue>
  | { readonly [key: string]: ExactConfigValue };

type MutableExactDocument = { [key: string]: ExactConfigValue };

const ExactConfigValueSchema: Schema.Codec<ExactConfigValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Finite,
    Schema.Boolean,
    Schema.Null,
    Schema.BigInt,
    Schema.Array(ExactConfigValueSchema),
    Schema.Record(Schema.String, ExactConfigValueSchema),
  ])
);
const ExactConfigDocumentSchema = Schema.Record(Schema.String, ExactConfigValueSchema);

const isExactBigInt = Schema.is(Schema.BigInt);
const isExactNumber = Schema.is(Schema.Number);
const isExactArray = (value: ExactConfigValue | undefined): value is ReadonlyArray<ExactConfigValue> =>
  Array.isArray(value);
const isExactScalar = Schema.is(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.BigInt]));
const isExactObject = (value: ExactConfigValue | undefined): value is Readonly<Record<string, ExactConfigValue>> =>
  value !== undefined && value !== null && !Array.isArray(value) && !isExactScalar(value);

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const normalizeYamlExact = (value: ExactConfigValue): ExactConfigValue => {
  if (isExactBigInt(value)) {
    return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value;
  }
  if (isExactArray(value)) return value.map(normalizeYamlExact);
  if (isExactObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalizeYamlExact(entry)]));
  }
  return value;
};

/**
 * Convert an owned JSON value to the exact value YAML produces when emitted
 * and re-parsed with `intAsBigInt: true`. Unsafe integral numbers whose JS
 * decimal text has no exponent (such as `1000000000000000100`) emit as those
 * decimal digits and re-parse as `BigInt(String(value))`.
 */
const yamlOwnedExactValue = (value: ConfigJson): ExactConfigValue => {
  if (isExactNumber(value) && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    const decimal = String(value);
    if (/^-?\d+$/u.test(decimal)) return BigInt(decimal);
  }
  if (Array.isArray(value)) return value.map(yamlOwnedExactValue);
  if (isConfigObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, yamlOwnedExactValue(entry)]));
  }
  return value;
};

const exactToConfigJson = (value: ExactConfigValue): ConfigJson => {
  if (isExactBigInt(value)) return Number(value);
  if (isExactArray(value)) return value.map(exactToConfigJson);
  if (isExactObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, exactToConfigJson(entry)]));
  }
  return value;
};

const exactValuesEqual = (left: ExactConfigValue | undefined, right: ExactConfigValue | undefined): boolean => {
  if (Object.is(left, right)) return true;
  if (left !== undefined && right !== undefined) {
    if (isExactBigInt(left) && isExactNumber(right)) return Number.isInteger(right) && left === BigInt(right);
    if (isExactNumber(left) && isExactBigInt(right)) return Number.isInteger(left) && BigInt(left) === right;
  }
  if (Array.isArray(left)) {
    return Array.isArray(right)
      && left.length === right.length
      && left.every((entry, index) => exactValuesEqual(entry, right[index]));
  }
  if (isExactObject(left) && isExactObject(right)) {
    const leftKeys = Object.keys(left);
    return leftKeys.length === Object.keys(right).length
      && leftKeys.every((key) => Object.hasOwn(right, key) && exactValuesEqual(left[key], right[key]));
  }
  return false;
};

const exactValueAt = (
  document: ExactConfigValue | undefined,
  segments: ReadonlyArray<string>,
): ExactConfigValue | undefined => {
  let value = document;
  for (const segment of segments) {
    if (!isExactObject(value) || !Object.hasOwn(value, segment)) return undefined;
    value = value[segment];
  }
  return value;
};

const cloneExactObject = (value: Readonly<Record<string, ExactConfigValue>>): MutableExactDocument =>
  Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneExactValue(entry)]));

const cloneExactValue = (value: ExactConfigValue): ExactConfigValue =>
  Array.isArray(value) ? value.map(cloneExactValue) : isExactObject(value) ? cloneExactObject(value) : value;

const setExactPath = (document: MutableExactDocument, path: string, value: ConfigJson): void => {
  const segments = configPathSegments(path);
  const parsedValue = yamlOwnedExactValue(Schema.decodeUnknownSync(Schema.MutableJson)(value));
  let parent = document;
  for (const segment of segments.slice(0, -1)) {
    const child = parent[segment];
    if (child === undefined || child === null) {
      const created: MutableExactDocument = {};
      parent[segment] = created;
      parent = created;
      continue;
    }
    if (!isExactObject(child)) {
      throw new TypeError(`config key path crosses a non-object value: ${path}`);
    }
    const mutableNested = cloneExactObject(child);
    parent[segment] = mutableNested;
    parent = mutableNested;
  }
  parent[segments.at(-1)!] = parsedValue;
};

const removeExactPath = (document: MutableExactDocument, path: string): void => {
  const segments = configPathSegments(path);
  const parents: Array<{ readonly document: MutableExactDocument; readonly segment: string }> = [];
  let current = document;
  for (const segment of segments.slice(0, -1)) {
    const nested = current[segment];
    if (!isExactObject(nested)) return;
    parents.push({ document: current, segment });
    const mutableNested = cloneExactObject(nested);
    current[segment] = mutableNested;
    current = mutableNested;
  }
  delete current[segments.at(-1)!];
  for (const parent of parents.reverse()) {
    const child = parent.document[parent.segment];
    if (isExactObject(child) && Object.keys(child).length === 0) {
      delete parent.document[parent.segment];
    }
  }
};

// Parse integers as BigInt so 64-bit unowned scalars keep their exact digits on re-serialization.
const parseYaml = (text: string): Document.Parsed => {
  const document = parseDocument(text, { intAsBigInt: true });
  const error = document.errors[0];
  if (error !== undefined) throw new SyntaxError(error.message);
  return document;
};

/**
 * The document's root mapping with out-of-range 64-bit integers preserved as
 * BigInt; an empty document is an empty mapping. A root that is not an object
 * is a SyntaxError, checked before its values are decoded.
 */
const yamlExactMapping = (document: Document): MutableExactDocument => {
  if (document.contents === null) return {};
  const value: unknown = document.toJS();
  if (!(value instanceof Object) || Array.isArray(value)) {
    throw new SyntaxError(`the ${formatName.yaml} document root is not a mapping`);
  }
  const decoded = Schema.decodeUnknownSync(ExactConfigDocumentSchema)(value);
  return Object.fromEntries(Object.entries(decoded).map(([key, entry]) => [key, normalizeYamlExact(entry)]));
};

const yamlMapping = (document: Document): ConfigDocument => {
  const exact = yamlExactMapping(document);
  return Schema.decodeUnknownSync(ConfigDocumentSchema)(
    Object.fromEntries(Object.entries(exact).map(([key, entry]) => [key, exactToConfigJson(entry)])),
  );
};

const eolOf = (text: string): string => text.includes("\r\n") ? "\r\n" : "\n";

/** Parse config text. JSON files are read as JSONC; whitespace-only text is an empty document. */
export const parseConfigDocument = (
  format: ConfigFormat,
  text: string,
): ConfigDocument => {
  if (text.trim().length === 0) return {};
  const value = format === "json"
    ? parseJsoncObject(text)
    : format === "toml"
    ? readTomlDocument(text)
    : yamlMapping(parseYaml(text));
  return { ...Schema.decodeUnknownSync(ConfigDocumentSchema)(value) };
};

/** Serialize a document from scratch, for a new file or a digest of owned values. */
export const serializeConfigDocument = (
  format: ConfigFormat,
  document: ConfigDocument,
): string => {
  switch (format) {
    case "json":
      return `${JSON.stringify(document, undefined, 2)}\n`;
    case "toml":
      rejectNull(document, []);
      return stringifyToml(document);
    case "yaml": {
      const yaml = new Document(document);
      quoteCreatedYamlStrings(yaml);
      return yaml.toString({ lineWidth: 0 });
    }
  }
};

const sortedKeys = (value: ConfigJson): ConfigJson =>
  Array.isArray(value)
    ? value.map(sortedKeys)
    : isConfigObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys(value[key]!)]))
    : value;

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
}): Uint8Array => {
  const document: ConfigDocument = {};
  for (const entry of [...spec.keys].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)) {
    setConfigPath(document, entry.path, sortedKeys(Schema.decodeUnknownSync(Schema.MutableJson)(entry.value)));
  }
  return new TextEncoder().encode(serializeConfigDocument(spec.format, document));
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
): string | undefined => {
  const present = keys.flatMap((key) => {
    const value = getConfigPath(document, key);
    return value === undefined ? [] : [{ path: key, value }];
  });
  return present.length === 0 ? undefined : sha256BytesHex(renderConfigDocument({ format, keys: present }));
};

export const setConfigPath = (
  document: ConfigDocument,
  path: string,
  value: ConfigJson,
): void => {
  const segments = configPathSegments(path);
  const parsedValue = Schema.decodeUnknownSync(Schema.MutableJson)(value);
  let parent = document;
  for (const segment of segments.slice(0, -1)) {
    const child = parent[segment];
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
  const parents: Array<{
    readonly document: ConfigDocument;
    readonly segment: string;
  }> = [];
  let current = document;
  for (const segment of segments.slice(0, -1)) {
    const nested = current[segment];
    if (!isConfigObject(nested)) return;
    parents.push({ document: current, segment });
    const mutableNested = { ...nested };
    current[segment] = mutableNested;
    current = mutableNested;
  }
  delete current[segments.at(-1)!];
  for (const parent of parents.reverse()) {
    const child = parent.document[parent.segment];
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

// Keep the table as one ownership and snapshot key. Codex can change its app
// server independently unless the applied profile explicitly managed it.
export interface ConfigOwnership {
  readonly resource: string;
  readonly applied?: AppliedResourceRecord | undefined;
}

const keepsNativeServer = (resource: string | undefined, applied?: AppliedResourceRecord) =>
  resource === "harness:codex:config" && !(applied?.ownership === "ConfigKeys" && applied.mcpNames?.includes("node_repl"));

export const managedConfig = (resource: string | undefined, document: ConfigObject, applied?: AppliedResourceRecord): ConfigObject => {
  if (!keepsNativeServer(resource, applied) || !isConfigObject(document.mcp_servers)
    || !Object.hasOwn(document.mcp_servers, "node_repl")) return document;
  const { node_repl: _native, ...servers } = document.mcp_servers;
  const managed = { ...document };
  if (Object.keys(servers).length) managed.mcp_servers = servers;
  else delete managed.mcp_servers;
  return managed;
};

const keepNativeServer = (native: ConfigJson, edit: ConfigTextEdit): ConfigTextEdit => {
  const key = "mcp_servers";
  const sets = edit.sets.map(entry => entry.path === key && isConfigObject(entry.value)
    ? { path: key, value: { node_repl: native, ...entry.value } } : entry);
  if (!edit.removes?.includes(key)) return { ...edit, sets };
  return { removes: edit.removes.filter(path => path !== key), sets: [...sets, { path: key, value: { node_repl: native } }] };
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

const setYaml = (document: Document, requested: ReadonlyArray<string>, desired: ConfigJson): void => {
  const { path, parents, existing } = yamlPath(document, requested);
  const depth = parents.length;
  // Write the mapping where the null lived so the parent node's comment and
  // anchor can be preserved by the same replacement code as any other edit.
  const nullParent = depth < requested.length && isScalar(existing) && existing.value === null;
  const segments = nullParent ? requested.slice(0, depth) : requested;
  const value = nullParent ? nestConfigValue(requested.slice(depth), desired) : desired;
  const current = exactValueAt(yamlExactMapping(document), segments);
  const exactDesired = yamlOwnedExactValue(value);
  if (current !== undefined && exactValuesEqual(current, exactDesired)) return;
  if (isMap(existing) && isConfigObject(value) && isExactObject(current)) {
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
  sets: ReadonlyArray<{ readonly segments: ReadonlyArray<string>; readonly value: ConfigJson }>,
): string => {
  const document: Document = parseYaml(text);
  if (document.contents === null) document.contents = document.createNode({});
  for (const segments of removes) removeYaml(document, segments);
  for (const { segments, value } of sets) setYaml(document, segments, value);
  quoteCreatedYamlStrings(document);
  const output = document.toString(yamlOutputOptions(text));
  return eolOf(text) === "\n" ? output : output.replaceAll("\n", "\r\n");
};

/**
 * Apply owned-key edits to existing config text in place. Comments, anchors,
 * layout and the literal spelling of every value outside the owned keys are
 * kept. The result is parsed again and must equal the parsed original with
 * exactly these edits applied; otherwise this throws a
 * ConfigRepresentationError rather than write a file that means something else.
 * `undefined` or whitespace-only text is written as a fresh document.
 */
export const editConfigText = (
  format: ConfigFormat,
  text: string | undefined,
  edit: ConfigTextEdit,
  ownership?: ConfigOwnership,
): string => {
  const current = text === undefined ? {} : parseConfigDocument(format, text);
  if (ownership && keepsNativeServer(ownership.resource, ownership.applied)) {
    const native = getConfigPath(current, "mcp_servers.node_repl");
    if (native !== undefined) edit = keepNativeServer(native, edit);
  }
  const expected: ConfigDocument = structuredClone(current);
  const removes = edit.removes ?? [];
  for (const path of removes) removeConfigPath(expected, path);
  for (const entry of edit.sets) setConfigPath(expected, entry.path, entry.value);
  const currentYamlExact = format === "yaml" && text !== undefined && text.trim().length > 0
    ? yamlExactMapping(parseYaml(text))
    : undefined;
  let expectedYamlExact: MutableExactDocument | undefined;
  if (currentYamlExact !== undefined) {
    expectedYamlExact = cloneExactObject(currentYamlExact);
    for (const path of removes) removeExactPath(expectedYamlExact, path);
    for (const entry of edit.sets) setExactPath(expectedYamlExact, entry.path, entry.value);
  }
  const unchanged = currentYamlExact !== undefined && expectedYamlExact !== undefined
    ? exactValuesEqual(currentYamlExact, expectedYamlExact)
    : configValuesEqual(current, expected);
  if (text !== undefined && unchanged) return text;
  if (text === undefined || text.trim().length === 0) return serializeConfigDocument(format, expected);
  const removeSegments = removes.map(configPathSegments);
  const sets = edit.sets.map((entry) => ({
    segments: configPathSegments(entry.path),
    value: Schema.decodeUnknownSync(Schema.MutableJson)(entry.value),
  }));
  let output = text;
  try {
    switch (format) {
      case "json":
        for (const segments of removeSegments) output = removeJsoncValue(output, segments);
        for (const { segments, value } of sets) {
          const present = configValueAt(parseJsoncObject(output), segments);
          if (present === undefined || !configValuesEqual(present, value)) output = setJsoncValue(output, segments, value);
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
  let written: ConfigDocument;
  try {
    written = parseConfigDocument(format, output);
  } catch (error) {
    throw new ConfigRepresentationError(
      `editing the ${formatName[format]} file in place produced invalid ${formatName[format]} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (
    !configValuesEqual(written, expected)
    || (expectedYamlExact !== undefined && !exactValuesEqual(yamlExactMapping(parseYaml(output)), expectedYamlExact))
  ) {
    throw new ConfigOwnershipError(format, [...removes, ...edit.sets.map(({ path }) => path)]);
  }
  return output;
};
