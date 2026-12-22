import { Predicate, Schema } from "effect";
import { TomlDate } from "smol-toml";

/** JSON-shaped config values shared by the format codecs and text editors. */
export type ConfigJson = Schema.Json;

export type ConfigObject = { [key: string]: ConfigJson };

/**
 * Config values preserving native format types that JSON cannot represent
 * losslessly: TOML dates/times (`TomlDate`) and out-of-range 64-bit integers
 * (`bigint`).
 */
export type NativeConfigValue =
  | string
  | number
  | boolean
  | null
  | bigint
  | TomlDate
  | ReadonlyArray<NativeConfigValue>
  | NativeConfigObject;

export type NativeConfigObject = { [key: string]: NativeConfigValue };

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** A string, number or boolean config leaf. */
export const isConfigScalar = Schema.is(Schema.Union([Schema.String, Schema.Number, Schema.Boolean]));

export const isNativeBigInt = Schema.is(Schema.BigInt);
export const isNativeNumber = Schema.is(Schema.Number);
export const isNativeScalar = Schema.is(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.BigInt]));
export const isTomlDate = (value: NativeConfigValue | undefined): value is TomlDate => value instanceof TomlDate;
export const isNativeArray = (value: NativeConfigValue | undefined): value is ReadonlyArray<NativeConfigValue> =>
  Array.isArray(value);

const hasPlainObjectPrototype = (value: NativeConfigValue | undefined): boolean => {
  if (!Predicate.isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

export const isConfigObject = (value: ConfigJson | undefined): value is ConfigObject =>
  hasPlainObjectPrototype(value);

export const isNativeObject = (value: NativeConfigValue | undefined): value is NativeConfigObject =>
  hasPlainObjectPrototype(value);

/** Whether converting `value` to JSON would lose native type, non-finite float, or integer precision. */
export const isNativeLossyForJson = (value: NativeConfigValue): boolean => {
  if (value instanceof TomlDate || (isNativeNumber(value) && !Number.isFinite(value))) return true;
  if (isNativeBigInt(value)) return value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT;
  if (Array.isArray(value)) return value.some(isNativeLossyForJson);
  return isNativeObject(value) && Object.values(value).some(isNativeLossyForJson);
};

/** Project a native config value into JSON for callers that only speak `ConfigJson`. */
export const nativeToConfigJson = (value: NativeConfigValue): ConfigJson => {
  if (value instanceof TomlDate) return value.toISOString();
  if (isNativeBigInt(value)) return Number(value);
  if (isNativeNumber(value) && !Number.isFinite(value)) return null;
  if (isNativeArray(value)) return value.map(nativeToConfigJson);
  if (isNativeObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, nativeToConfigJson(entry)]));
  }
  return value;
};

// Treat -0 and +0 as equal (while keeping NaN reflexive) so numeric equivalence
// is transitive across -0, 0, and 0n and round-trips through JSON/TOML/YAML.
const samePrimitive = (
  left: NativeConfigValue | undefined,
  right: NativeConfigValue | undefined,
): boolean => Object.is(left, right) || (left === 0 && right === 0);

/** Structural equality: object key order is irrelevant, array order is not. */
export const configValuesEqual = (left: ConfigJson | undefined, right: ConfigJson | undefined): boolean => {
  if (samePrimitive(left, right)) return true;
  if (Array.isArray(left)) {
    return Array.isArray(right)
      && left.length === right.length
      && left.every((entry, index) => configValuesEqual(entry, right[index]));
  }
  if (isConfigObject(left) && isConfigObject(right)) {
    const leftKeys = Object.keys(left);
    return leftKeys.length === Object.keys(right).length
      && leftKeys.every((key) => Object.hasOwn(right, key) && configValuesEqual(left[key], right[key]));
  }
  return false;
};

/** Exact structural equality across JSON, TOML `TomlDate`, and 64-bit `bigint` values. */
export const nativeValuesEqual = (
  left: NativeConfigValue | undefined,
  right: NativeConfigValue | undefined,
): boolean => {
  if (samePrimitive(left, right)) return true;
  if (left !== undefined && right !== undefined) {
    if (isTomlDate(left) && isTomlDate(right)) {
      return left.isDate() === right.isDate()
        && left.isTime() === right.isTime()
        && left.isDateTime() === right.isDateTime()
        && left.isLocal() === right.isLocal()
        && left.toISOString() === right.toISOString();
    }
    if (isTomlDate(left) || isTomlDate(right)) return false;
    if (isNativeBigInt(left) && isNativeNumber(right)) return Number.isInteger(right) && left === BigInt(right);
    if (isNativeNumber(left) && isNativeBigInt(right)) return Number.isInteger(left) && BigInt(left) === right;
  }
  if (Array.isArray(left)) {
    return Array.isArray(right)
      && left.length === right.length
      && left.every((entry, index) => nativeValuesEqual(entry, right[index]));
  }
  if (isNativeObject(left) && isNativeObject(right)) {
    const leftKeys = Object.keys(left);
    return leftKeys.length === Object.keys(right).length
      && leftKeys.every((key) => Object.hasOwn(right, key) && nativeValuesEqual(left[key], right[key]));
  }
  return false;
};

/** The value at literal key segments, or undefined when a segment is missing or crosses a non-object. */
export const configValueAt = (
  document: ConfigJson | undefined,
  segments: ReadonlyArray<string>,
): ConfigJson | undefined => {
  let value = document;
  for (const segment of segments) {
    if (!isConfigObject(value) || !Object.hasOwn(value, segment)) return undefined;
    value = value[segment];
  }
  return value;
};

/** The native value at literal key segments, or undefined when a segment is missing or crosses a non-object. */
export const nativeValueAt = (
  document: NativeConfigValue | undefined,
  segments: ReadonlyArray<string>,
): NativeConfigValue | undefined => {
  let value = document;
  for (const segment of segments) {
    if (!isNativeObject(value) || !Object.hasOwn(value, segment)) return undefined;
    value = value[segment];
  }
  return value;
};

export const cloneNativeObject = (value: NativeConfigObject): NativeConfigObject =>
  Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneNativeValue(entry)]));

export const cloneNativeValue = (value: NativeConfigValue): NativeConfigValue =>
  Array.isArray(value)
    ? value.map(cloneNativeValue)
    : isNativeObject(value)
    ? cloneNativeObject(value)
    : Object.is(value, -0)
    ? 0
    : value;

export const segmentsStartWith = (
  segments: ReadonlyArray<string>,
  prefix: ReadonlyArray<string>,
): boolean => prefix.length <= segments.length && prefix.every((segment, index) => segments[index] === segment);

export const segmentsEqual = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && segmentsStartWith(left, right);

/** Wraps a value in the objects named by segments: `nest(["a", "b"], 1)` is `{ a: { b: 1 } }`. */
export const nestConfigValue = (segments: ReadonlyArray<string>, value: ConfigJson): ConfigJson =>
  segments.reduceRight<ConfigJson>((inner, segment) => ({ [segment]: inner }), value);

/** Wraps a native value in the objects named by segments. */
export const nestNativeValue = (segments: ReadonlyArray<string>, value: NativeConfigValue): NativeConfigValue =>
  segments.reduceRight<NativeConfigValue>((inner, segment) => ({ [segment]: inner }), value);

/** A config document edit that cannot be written without changing what the file means. */
export class ConfigRepresentationError extends Error {
  override readonly name = "ConfigRepresentationError";
}
