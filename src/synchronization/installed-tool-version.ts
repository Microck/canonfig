import { join } from "node:path";

import { Effect, Option, Schema } from "effect";

import { MachineState } from "../machine/machine-state.service.ts";
import type { MachinePath, ProcessEnvironmentEntry } from "../machine/machine-state.types.ts";
import { resolveInstallerInvocation } from "./tool-installer.ts";

/**
 * Asking an installer what it has installed. Presence of the executable says
 * nothing about the version: a tool installed at 6.0.1 used to satisfy a
 * profile that had since pinned 5.13.2, so the plan was a no-op and the old
 * version stayed. Every query here only reads installer state; none resolves,
 * downloads, or changes a package.
 */
export interface InstalledVersionQuery {
  readonly method: string;
  readonly package: string;
  readonly timeoutMilliseconds: number;
  readonly maximumOutputBytes: number;
}

const decoder = new TextDecoder();

/** PEP 503 name normalization; uv lists normalized distribution names. */
export const pythonPackageName = (name: string): string => name.toLowerCase().replace(/[-_.]+/gu, "-");

/** Whether an installer's reported version is the version a recipe pins. */
export const installedVersionMatches = (method: string, installed: string, pinned: string): boolean =>
  method === "uv" || method === "winget"
    ? installed.toLowerCase() === pinned.toLowerCase()
    : installed === pinned;

/**
 * Order two digit strings without converting them, so a component wider than
 * a safe integer still compares correctly.
 */
const compareDigits = (left: string, right: string): number => {
  const a = left.replace(/^0+(?=\d)/u, "");
  const b = right.replace(/^0+(?=\d)/u, "");
  return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0;
};

const semver = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

/**
 * SemVer 2.0 precedence: numeric core, then a release above any of its
 * pre-releases, then pre-release identifiers left to right (numeric below
 * alphanumeric, a shorter list below a longer one). Build metadata is ignored.
 */
const compareSemver = (left: string, right: string): number | undefined => {
  const a = semver.exec(left);
  const b = semver.exec(right);
  if (a === null || b === null) return undefined;
  for (const index of [1, 2, 3]) {
    const order = compareDigits(a[index]!, b[index]!);
    if (order !== 0) return order;
  }
  if (a[4] === undefined || b[4] === undefined) return (a[4] === undefined ? 1 : 0) - (b[4] === undefined ? 1 : 0);
  const leftIds = a[4].split(".");
  const rightIds = b[4].split(".");
  for (let index = 0; index < Math.min(leftIds.length, rightIds.length); index += 1) {
    const x = leftIds[index]!;
    const y = rightIds[index]!;
    const xNumeric = /^\d+$/u.test(x);
    const yNumeric = /^\d+$/u.test(y);
    const order = xNumeric && yNumeric ? compareDigits(x, y)
      : xNumeric !== yNumeric ? (xNumeric ? -1 : 1)
      : x < y ? -1 : x > y ? 1 : 0;
    if (order !== 0) return order;
  }
  return leftIds.length - rightIds.length;
};

/**
 * Dot-separated numeric versions (e.g. uv, winget, brew). A missing trailing
 * component is zero, so `1.2` equals `1.2.0`.
 */
const compareNumericDotted = (left: string, right: string): number | undefined => {
  const pattern = /^\d+(?:\.\d+)*$/u;
  if (!pattern.test(left) || !pattern.test(right)) return undefined;
  const a = left.split(".");
  const b = right.split(".");
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const order = compareDigits(a[index] ?? "0", b[index] ?? "0");
    if (order !== 0) return order;
  }
  return 0;
};

/**
 * Order an installed version against a recipe's pin: negative when older, zero
 * when equivalent, positive when newer. Returns undefined when a version falls
 * outside the installer's supported version grammar; the planner then treats
 * it as not satisfying the pin and reinstalls.
 */
const compareBrewVersion = (left: string, right: string): number | undefined => {
  const split = /^(\d+(?:\.\d+)*)(?:_(\d+))?$/u;
  const a = split.exec(left);
  const b = split.exec(right);
  if (a === null || b === null) return undefined;
  const base = compareNumericDotted(a[1]!, b[1]!);
  if (base === undefined || base !== 0) return base;
  return compareDigits(a[2] ?? "0", b[2] ?? "0");
};

const isAsciiDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

const isAsciiLetter = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

/**
 * Character order for non-digit runs in deb-version(7) (`verrevcmp`): `~`
 * sorts before end-of-string (and digits), end-of-string sorts before ASCII
 * letters, and punctuation (`.`, `+`, `-`, `:`) sorts after letters.
 */
const debianCharOrder = (code: number | undefined): number => {
  if (code === undefined || isAsciiDigit(code)) return 0;
  if (code === 0x7e) return -1;
  if (isAsciiLetter(code)) return code;
  return code + 256;
};

/**
 * Compare one Debian upstream or revision segment per deb-version(7),
 * alternating lexical non-digit runs with arbitrary-precision numeric runs.
 */
const compareDebianSegment = (left: string, right: string): number => {
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    while (
      (i < left.length && !isAsciiDigit(left.charCodeAt(i)))
      || (j < right.length && !isAsciiDigit(right.charCodeAt(j)))
    ) {
      const a = debianCharOrder(i < left.length ? left.charCodeAt(i) : undefined);
      const b = debianCharOrder(j < right.length ? right.charCodeAt(j) : undefined);
      if (a !== b) return a - b;
      i += 1;
      j += 1;
    }
    const leftStart = i;
    while (i < left.length && isAsciiDigit(left.charCodeAt(i))) i += 1;
    const rightStart = j;
    while (j < right.length && isAsciiDigit(right.charCodeAt(j))) j += 1;
    const order = compareDigits(left.slice(leftStart, i) || "0", right.slice(rightStart, j) || "0");
    if (order !== 0) return order;
  }
  return 0;
};

const parseAptVersion = (
  value: string,
): { readonly epoch: string; readonly upstream: string; readonly revision: string } | undefined => {
  const colon = value.indexOf(":");
  const hasEpoch = colon >= 0;
  const epoch = hasEpoch ? value.slice(0, colon) : "0";
  if (hasEpoch && !/^\d+$/u.test(epoch)) return undefined;
  const rest = hasEpoch ? value.slice(colon + 1) : value;
  const hyphen = rest.lastIndexOf("-");
  const upstream = hyphen >= 0 ? rest.slice(0, hyphen) : rest;
  const revision = hyphen >= 0 ? rest.slice(hyphen + 1) : "";
  if (hyphen >= 0 && !/^[0-9A-Za-z.+~]+$/u.test(revision)) return undefined;
  const upstreamPattern = hasEpoch ? /^\d[0-9A-Za-z.+~:-]*$/u : /^\d[0-9A-Za-z.+~-]*$/u;
  if (!upstreamPattern.test(upstream)) return undefined;
  return { epoch, upstream, revision };
};

/** Debian version precedence (`[epoch:]upstream[-revision]`) per deb-version(7). */
const compareAptVersion = (left: string, right: string): number | undefined => {
  const a = parseAptVersion(left);
  const b = parseAptVersion(right);
  if (a === undefined || b === undefined) return undefined;
  const epoch = compareDigits(a.epoch, b.epoch);
  if (epoch !== 0) return epoch;
  const upstream = compareDebianSegment(a.upstream, b.upstream);
  if (upstream !== 0) return upstream;
  return compareDebianSegment(a.revision, b.revision);
};

export const compareInstalledVersion = (method: string, installed: string, pinned: string): number | undefined => {
  switch (method) {
    case "npm":
    case "pnpm":
    case "bun":
    case "cargo":
      return compareSemver(installed, pinned);
    case "brew":
    case "homebrew":
      return compareBrewVersion(installed, pinned);
    case "apt":
      return compareAptVersion(installed, pinned);
    case "uv":
    case "winget":
      return compareNumericDotted(installed, pinned);
    default:
      return undefined;
  }
};

/** `uv tool list`: one `<name> v<version>` line per tool, then its entrypoints. */
export const parseUvToolList = (output: string, packageName: string): string | undefined => {
  const wanted = pythonPackageName(packageName);
  for (const line of output.split(/\r?\n/u)) {
    const match = /^(\S+) v(\S+)/u.exec(line);
    if (match !== null && pythonPackageName(match[1]!) === wanted) return match[2];
  }
  return undefined;
};

const NodeGlobalRoot = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ version: Schema.optional(Schema.String) }))),
});
const NodeGlobalList = Schema.fromJsonString(Schema.Union([NodeGlobalRoot, Schema.Array(NodeGlobalRoot)]));

/** `npm ls --global --json` (an object) or `pnpm ls --global --json` (an array of them). */
export const parseNodeGlobalList = (output: string, packageName: string): string | undefined => {
  const parsed = Schema.decodeUnknownOption(NodeGlobalList)(output);
  if (Option.isNone(parsed)) return undefined;
  const root = Array.isArray(parsed.value) ? parsed.value[0] : parsed.value;
  const dependencies = root?.dependencies;
  if (dependencies === undefined || !Object.hasOwn(dependencies, packageName)) return undefined;
  const version = dependencies[packageName]?.version;
  return version === undefined || version.length === 0 ? undefined : version;
};

/** `bun pm ls --global`: a tree of `<name>@<version>` lines. */
export const parseBunGlobalList = (output: string, packageName: string): string | undefined => {
  for (const line of output.split(/\r?\n/u)) {
    const entry = line.trim().split(/\s+/u).at(-1) ?? "";
    const separator = entry.lastIndexOf("@");
    if (separator > 0 && entry.slice(0, separator) === packageName) {
      return entry.slice(separator + 1) || undefined;
    }
  }
  return undefined;
};

const CargoInstalls = Schema.fromJsonString(Schema.Struct({
  installs: Schema.Record(Schema.String, Schema.Unknown),
}));

/** Cargo's install metadata: `installs` keys are `<name> <version> (<source>)`. */
export const parseCargoInstalls = (text: string, packageName: string): string | undefined => {
  const parsed = Schema.decodeUnknownOption(CargoInstalls)(text);
  if (Option.isNone(parsed)) return undefined;
  for (const key of Object.keys(parsed.value.installs)) {
    const [name, version] = key.split(" ");
    if (name === packageName && version !== undefined && version.length > 0) return version;
  }
  return undefined;
};

const validWingetVersion = (value: string | undefined): string | undefined =>
  value !== undefined && /^[0-9A-Za-z][0-9A-Za-z.+_~-]*$/u.test(value) && value !== "Unknown"
    ? value
    : undefined;

/** Terminal cell width for a single Unicode code point (wide CJK/fullwidth = 2, combining = 0, else 1). */
const codePointDisplayWidth = (codePoint: number): number => {
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0x1ab0 && codePoint <= 0x1aff)
    || (codePoint >= 0x1dc0 && codePoint <= 0x1dff)
    || (codePoint >= 0x20d0 && codePoint <= 0x20ff)
    || (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  ) return 0;
  if (
    codePoint >= 0x1100 && (
      codePoint <= 0x115f
      || codePoint === 0x2329 || codePoint === 0x232a
      || (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f)
      || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
      || (codePoint >= 0xf900 && codePoint <= 0xfaff)
      || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
      || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
      || (codePoint >= 0xff00 && codePoint <= 0xff60)
      || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
      || (codePoint >= 0x1f300 && codePoint <= 0x1f64f)
      || (codePoint >= 0x1f900 && codePoint <= 0x1f9ff)
      || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    )
  ) return 2;
  return 1;
};

/** Find the UTF-16 string offset in `line` at display column `targetColumn`, requiring a preceding whitespace boundary. */
const utf16OffsetAtDisplayColumn = (line: string, targetColumn: number): number | undefined => {
  let column = 0;
  let index = 0;
  while (index < line.length && column < targetColumn) {
    const codePoint = line.codePointAt(index)!;
    column += codePointDisplayWidth(codePoint);
    index += codePoint > 0xffff ? 2 : 1;
  }
  if (index <= 0 || index >= line.length || !/\s/u.test(line[index - 1]!)) return undefined;
  return index;
};

const wingetRowVersion = (
  line: string,
  wanted: string,
  options: {
    readonly allowCompactRow: boolean;
    readonly idColumnStart?: number | undefined;
    readonly headerColumnCount?: number | undefined;
  },
): string | undefined => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  const columns = trimmed.split(/\s{2,}/u);
  if (columns.length >= 2) {
    const idParts = columns[1]!.split(/\s+/u);
    if (idParts[0]!.toLowerCase() === wanted) {
      return validWingetVersion(idParts.length >= 2 ? idParts[1] : columns[2]);
    }
    if (options.idColumnStart !== undefined && options.idColumnStart > 0) {
      const displayOffset = utf16OffsetAtDisplayColumn(line, options.idColumnStart);
      if (displayOffset !== undefined) {
        const fromId = line.slice(displayOffset).trim().split(/\s+/u);
        if (fromId[0]?.toLowerCase() === wanted) return validWingetVersion(fromId[1]);
      }
    }
    if (options.allowCompactRow) {
      const firstTokens = columns[0]!.split(/\s+/u);
      if (firstTokens.length >= 2 && firstTokens.at(-1)!.toLowerCase() === wanted) {
        return validWingetVersion(columns[1]);
      }
      if (
        firstTokens.length >= 3
        && (options.headerColumnCount === undefined || columns.length < options.headerColumnCount)
        && firstTokens.at(-2)!.toLowerCase() === wanted
      ) {
        return validWingetVersion(firstTokens.at(-1));
      }
    }
    return undefined;
  }
  if (!options.allowCompactRow) return undefined;
  const tokens = trimmed.split(/\s+/u);
  // Name occupies column 0, so match Id only at token index >= 1 (rightmost first
  // so rows where Name === Id match the Id column instead of Name).
  for (let index = tokens.length - 2; index >= 1; index -= 1) {
    if (tokens[index]!.toLowerCase() === wanted) return validWingetVersion(tokens[index + 1]);
  }
  return undefined;
};

/**
 * `winget list --id <id> --exact`: a table whose row holds the package ID
 * followed by its installed version. A version winget cannot determine is
 * shown as `Unknown` or with a `<`/`>` prefix and is not reported.
 */
export const parseWingetList = (output: string, packageId: string): string | undefined => {
  const wanted = packageId.toLowerCase();
  const lines = output
    .split(/\r?\n/u)
    // Progress spinners are overwritten in place with carriage returns.
    .map((rawLine) => rawLine.replace(/\r+$/u, "").split("\r").at(-1) ?? "");
  const separatorIndex = lines.findIndex((line) => /^-{3,}(?:\s+-{3,})*$/u.test(line.trim()));
  const headerLine = separatorIndex > 0 ? lines[separatorIndex - 1] : undefined;
  const headerStarts = headerLine === undefined ? [] : [...headerLine.matchAll(/\S+/gu)].map((match) => match.index);
  const idColumnStart = headerStarts.length >= 3 ? headerStarts[1] : undefined;
  const headerColumnCount = headerStarts.length >= 3 ? headerStarts.length : undefined;
  const rows = separatorIndex >= 0 ? lines.slice(separatorIndex + 1) : lines;
  for (const line of rows) {
    const version = wingetRowVersion(line, wanted, {
      allowCompactRow: separatorIndex >= 0,
      idColumnStart,
      headerColumnCount,
    });
    if (version !== undefined) return version;
  }
  return undefined;
};

/**
 * `dpkg-query -W -f='${db:Status-Abbrev}|${Version}'`: any cleanly installed
 * package (`<desired>i ` with no `R` reinst-required flag, including held `hi `).
 */
export const parseDpkgQuery = (output: string): string | undefined => {
  const [status, version, extra] = output.trim().split("|");
  return extra === undefined
    && status !== undefined
    && /^[uihrp]i ?$/u.test(status)
    && version !== undefined
    && version.length > 0
    && !/\s/u.test(version)
    ? version
    : undefined;
};

const BrewInstalledInfo = Schema.fromJsonString(Schema.Struct({
  formulae: Schema.Array(Schema.Struct({
    installed: Schema.Array(Schema.Struct({ version: Schema.NonEmptyString })),
    linked_keg: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  })),
}));

/** A linked Homebrew keg wins over older installed kegs; ambiguous unlinked versions stay unknown. */
export const parseBrewInstalledInfo = (output: string): string | undefined => {
  const decoded = Schema.decodeUnknownOption(BrewInstalledInfo)(output);
  if (Option.isNone(decoded) || decoded.value.formulae.length !== 1) return undefined;
  const formula = decoded.value.formulae[0];
  if (formula === undefined) return undefined;
  if (formula.linked_keg) {
    return formula.installed.find((keg) => keg.version === formula.linked_keg)?.version;
  }
  return formula.installed.length === 1 ? formula.installed[0]?.version : undefined;
};

const corepackEnvironment: ReadonlyArray<ProcessEnvironmentEntry> = [
  { name: "COREPACK_ENABLE_NETWORK", value: "0" },
  { name: "COREPACK_ENABLE_AUTO_PIN", value: "0" },
  { name: "COREPACK_ENABLE_DOWNLOAD_PROMPT", value: "0" },
];

const run = (
  query: InstalledVersionQuery,
  executable: MachinePath,
  arguments_: ReadonlyArray<string>,
  options: {
    readonly environment?: ReadonlyArray<ProcessEnvironmentEntry>;
    readonly environmentUnsetPrefixes?: ReadonlyArray<string>;
    readonly acceptExitCodes?: ReadonlyArray<number>;
  } = {},
) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const result = yield* machine.runProcess({
    executable,
    arguments: arguments_,
    environment: options.environment,
    environmentUnsetPrefixes: options.environmentUnsetPrefixes,
    timeoutMilliseconds: query.timeoutMilliseconds,
    maximumOutputBytes: query.maximumOutputBytes,
  });
  return result.exitCode === 0 || (options.acceptExitCodes ?? []).includes(result.exitCode ?? -1)
    ? decoder.decode(result.standardOutput)
    : undefined;
});

/**
 * The version of `package` that the recipe's installer reports as installed,
 * or undefined when it does not list the package or cannot say. Undefined is
 * not evidence of absence: the executable may come from somewhere else, and
 * `ensure` leaves such an installation alone.
 * Homebrew reports installed keg versions separately from its available
 * formula version. Never use the latter as evidence of installation.
 */
export const installedToolVersion = (
  query: InstalledVersionQuery,
): Effect.Effect<string | undefined, never, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    switch (query.method) {
      case "brew":
      case "homebrew": {
        const installer = yield* resolveInstallerInvocation(query.method);
        const output = yield* run(query, installer.executable, [
          ...installer.arguments, "info", "--json=v2", "--formula", "--", query.package,
        ], {
          environment: [{ name: "HOMEBREW_NO_AUTO_UPDATE", value: "1" }],
        });
        return output === undefined ? undefined : parseBrewInstalledInfo(output);
      }
      case "uv": {
        const installer = yield* resolveInstallerInvocation("uv");
        // The same UV_/PIP_-free environment the install uses, so uv reads
        // the same tool directory it installs into.
        const output = yield* run(query, installer.executable, [
          ...installer.arguments,
          "tool", "list", "--no-config", "--offline", "--no-cache", "--no-python-downloads", "--color", "never",
        ], {
          environment: [{ name: "UV_PYTHON_DOWNLOADS", value: "never" }],
          environmentUnsetPrefixes: ["UV_", "PIP_"],
        });
        return output === undefined ? undefined : parseUvToolList(output, query.package);
      }
      case "npm": {
        const installer = yield* resolveInstallerInvocation("npm");
        const directories = yield* machine.userDirectories();
        const configDirectory = join(directories.cache.absolute, "canonfig", "npm-config");
        // npm exits 1 when the named package is not installed globally.
        const output = yield* run(query, installer.executable, [
          ...installer.arguments, "ls", "--global", "--depth=0", "--json", query.package,
        ], {
          environment: [
            // The install's own config paths; a missing file reads as empty.
            { name: "NPM_CONFIG_USERCONFIG", value: join(configDirectory, "user.npmrc") },
            { name: "NPM_CONFIG_GLOBALCONFIG", value: join(configDirectory, "global.npmrc") },
            { name: "NPM_CONFIG_LOCATION", value: "global" },
            { name: "NPM_CONFIG_OFFLINE", value: "true" },
            { name: "NPM_CONFIG_UPDATE_NOTIFIER", value: "false" },
            { name: "NPM_CONFIG_LOGS_MAX", value: "0" },
          ],
          environmentUnsetPrefixes: ["NPM_CONFIG_", "PNPM_CONFIG_", "BUN_CONFIG_"],
          acceptExitCodes: [1],
        });
        return output === undefined ? undefined : parseNodeGlobalList(output, query.package);
      }
      case "pnpm": {
        const installer = yield* resolveInstallerInvocation("pnpm");
        const output = yield* run(query, installer.executable, [
          ...installer.arguments, "ls", "--global", "--depth=0", "--json",
        ], {
          environment: [...corepackEnvironment, { name: "PNPM_CONFIG_OFFLINE", value: "true" }],
          environmentUnsetPrefixes: ["NPM_CONFIG_", "PNPM_CONFIG_", "BUN_CONFIG_"],
        });
        return output === undefined ? undefined : parseNodeGlobalList(output, query.package);
      }
      case "bun": {
        const installer = yield* resolveInstallerInvocation("bun");
        const output = yield* run(query, installer.executable, [
          ...installer.arguments, "pm", "ls", "--global",
        ], {
          environment: [{ name: "BUN_CONFIG_FILE", value: process.platform === "win32" ? "NUL" : "/dev/null" }],
          environmentUnsetPrefixes: ["NPM_CONFIG_", "PNPM_CONFIG_", "BUN_CONFIG_"],
        });
        return output === undefined ? undefined : parseBunGlobalList(output, query.package);
      }
      case "cargo": {
        // Read Cargo's metadata file rather than run `cargo`, which may be a
        // rustup proxy that writes rustup settings on first use.
        const home = (yield* machine.userDirectories()).home.absolute;
        const root = process.env["CARGO_INSTALL_ROOT"] || process.env["CARGO_HOME"] || join(home, ".cargo");
        const path = yield* machine.normalizePath({ path: join(root, ".crates2.json") });
        const bytes = yield* machine.readFile({ path, maximumBytes: 8 * 1024 * 1024 });
        return parseCargoInstalls(decoder.decode(bytes), query.package);
      }
      case "winget": {
        const installer = yield* resolveInstallerInvocation("winget");
        const output = yield* run(query, installer.executable, [
          ...installer.arguments, "list", "--id", query.package, "--exact", "--disable-interactivity",
        ]);
        return output === undefined ? undefined : parseWingetList(output, query.package);
      }
      case "apt": {
        const dpkgQuery = yield* machine.findExecutable({ name: "dpkg-query" });
        const output = yield* run(query, dpkgQuery.path, [
          "-W", "-f=${db:Status-Abbrev}|${Version}", query.package,
        ]);
        return output === undefined ? undefined : parseDpkgQuery(output);
      }
      default:
        return undefined;
    }
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
