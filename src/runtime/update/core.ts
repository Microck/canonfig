import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Predicate, Schema } from "effect";

import { TaggedError } from "../../domain/tagged-error.ts";

type StableVersion = readonly [number, number, number];

export const parseVersion = (value: string): StableVersion => {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value)) {
    throw new Error(`Unsupported stable version: ${value}`);
  }
  const parts = value.split(".").map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n))) {
    throw new Error("Version component exceeds safe range");
  }
  return [parts[0]!, parts[1]!, parts[2]!];
};

const newer = (a: StableVersion, b: StableVersion): boolean =>
  a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));

/** Manual checks offer same-major releases and report a newer major without installing it. */
export function selectManualRelease(current: string, versions: readonly string[]) {
  const installed = parseVersion(current);
  let best = installed;
  let latestMajor = installed;
  let candidate = current;
  let newMajor: string | null = null;
  for (const version of versions) {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version)) continue;
    let release: StableVersion;
    try {
      release = parseVersion(version);
    } catch {
      continue;
    }
    if (release[0] === installed[0] && newer(release, best)) {
      best = release;
      candidate = version;
    } else if (release[0] > installed[0] && newer(release, latestMajor)) {
      latestMajor = release;
      newMajor = version;
    }
  }
  return { candidate, newMajor };
}

export const updateDirectory = (root: string): string => join(dirname(root), ".canonfig-update");

export function regular(path: string): void {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Expected a regular file: ${path}`);
  }
}

export function assertPrivateDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Invalid update directory");
  }
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0)) {
    throw new Error("Update directory must be user-owned and not writable by other users");
  }
}

export function syncDirectory(path: string): void {
  if (process.platform !== "win32") {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

function syncFile(path: string): void {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface Invocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeout?: number;
}

export type Runner = (invocation: Invocation, signal?: AbortSignal) => Promise<string>;

export const run: Runner = (input, signal) =>
  new Promise((resolveResult, reject) => {
    if (signal?.aborted) {
      reject(new Error("Update cancelled"));
      return;
    }
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (
        /^npm_config_/iu.test(key)
        || ["NPM_TOKEN", "NODE_AUTH_TOKEN", "NODE_OPTIONS"].includes(key.toUpperCase())
      ) {
        delete env[key];
      }
    }
    const child = spawn(input.executable, [...input.args], {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: string) => {
      failure ??= new Error(reason);
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 5_000);
    };
    const timer = setTimeout(() => stop("Update subprocess timed out"), input.timeout ?? 120_000);
    const onAbort = () => stop("Update cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > 2 * 1024 * 1024) {
        stop("Update subprocess stdout exceeded 2 MiB");
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length + chunk.length > 2 * 1024 * 1024) {
        stop("Update subprocess stderr exceeded 2 MiB");
        return;
      }
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      if (failure !== undefined) {
        reject(failure);
        return;
      }
      if (code !== 0) {
        reject(new Error(`Update subprocess exited with code ${code ?? "unknown"}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      resolveResult(stdout);
    });
  });

const within = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

export interface Installation {
  readonly root: string;
  readonly prefix: string;
  readonly version: string;
}

export function installation(root: string, home = homedir()): Installation {
  root = realpathSync(root);
  home = realpathSync(home);
  const manifest = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        name: Schema.Literal("@microck/canonfig"),
        version: Schema.String,
        bin: Schema.Struct({ canonfig: Schema.Literal("dist/runtime/main.js") }),
      }),
    ),
  )(readFileSync(join(root, "package.json"), "utf8"));
  parseVersion(manifest.version);
  let prefix = dirname(dirname(dirname(root)));
  if (process.platform !== "win32") {
    if (!prefix.endsWith(`${sep}lib`)) {
      throw new Error("Canonfig update requires a user-local global npm installation");
    }
    prefix = dirname(prefix);
  }
  if (
    existsSync(join(prefix, "package.json"))
    || existsSync(join(root, "src"))
    || existsSync(join(root, ".git"))
  ) {
    throw new Error("Project or git checkouts are not supported update targets");
  }
  const expected = join(
    prefix,
    ...(process.platform === "win32" ? [] : ["lib"]),
    "node_modules",
    "@microck",
    "canonfig",
  );
  if (root !== expected || !within(prefix, home)) {
    throw new Error(
      "Canonfig update only supports a user-private global npm prefix under your home; system, project and linked installs require manual updates",
    );
  }
  for (let parent = root; ; parent = dirname(parent)) {
    assertPrivateDirectory(parent);
    if (parent === home) break;
  }
  return { root, prefix, version: manifest.version };
}

export function assertNoUnfinishedRun(state: string): void {
  if (!existsSync(state)) return;
  regular(state);
  const db = new DatabaseSync(state, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'incomplete_runs'")
      .get();
    if (table !== undefined) {
      const pending = db.prepare("SELECT 1 FROM incomplete_runs LIMIT 1").get();
      if (pending !== undefined) {
        throw new Error(
          "An unfinished sync is recorded in state.sqlite; finish or resolve it with `canonfig sync --apply` before updating.",
        );
      }
    }
  } finally {
    db.close();
  }
}

function candidateNpmPaths(): readonly string[] {
  const candidates: Array<string> = [];
  const execDirs = new Set<string>();
  if (isAbsolute(process.argv0)) {
    execDirs.add(dirname(process.argv0));
  }
  execDirs.add(dirname(process.execPath));
  try { execDirs.add(dirname(realpathSync(process.execPath))); } catch { /* ignore */ }
  for (const nodeBin of execDirs) {
    if (process.platform === "win32") {
      candidates.push(join(nodeBin, "node_modules", "npm", "bin", "npm-cli.js"));
    } else {
      candidates.push(join(nodeBin, "npm"));
      candidates.push(join(dirname(nodeBin), "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    }
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    if (process.platform === "win32") {
      candidates.push(join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
    } else {
      candidates.push(join(dir, "npm"));
    }
  }
  return candidates;
}

async function discoverNpmCli(
  location: Installation,
  runner: Runner,
  signal?: AbortSignal,
  explicitNpmCli?: string,
): Promise<string> {
  const candidates = explicitNpmCli !== undefined ? [explicitNpmCli] : candidateNpmPaths();
  let lastError: string | undefined;
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (!isAbsolute(resolved) || !lstatSync(resolved).isFile() || !resolved.endsWith(`${sep}npm-cli.js`)) {
        continue;
      }
      const found = (
        await runner(
          { executable: process.execPath, args: [resolved, "root", "--global", "--prefix", location.prefix] },
          signal,
        )
      ).trim();
      if (signal?.aborted) throw new Error("Update cancelled");
      if (realpathSync(found) === dirname(dirname(location.root))) {
        return resolved;
      }
      lastError = "npm global root does not match this installation";
    } catch (error) {
      if (signal?.aborted) throw new Error("Update cancelled");
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(
    `Could not locate the installed npm CLI for this Node runtime${lastError ? `: ${lastError}` : ""}`,
  );
}

function acquireUpdaterLock(directory: string): () => void {
  assertPrivateDirectory(directory);
  const lock = join(directory, "updater.lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    const held = error instanceof Error && "code" in error && error.code === "EEXIST";
    throw new Error(
      held
        ? `Another Canonfig update is already running (lock ${lock}). Wait for it to finish before retrying.`
        : `Could not acquire update lock at ${lock}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return () => rmSync(lock, { recursive: true, force: true });
}

export type UpdateProgress =
  | { readonly phase: "checking"; readonly candidate: null }
  | { readonly phase: "staging" | "verifying" | "activating" | "complete"; readonly candidate: string };

const transactionFields = {
  version: Schema.Literal(2),
  operationId: Schema.String,
  root: Schema.String,
  backup: Schema.String,
  staged: Schema.String,
  previous: Schema.String,
  candidate: Schema.String,
};

const UpdateTransaction = Schema.Union([
  Schema.TaggedStruct("Staging", transactionFields),
  Schema.TaggedStruct("Verified", transactionFields),
  Schema.TaggedStruct("Prepared", transactionFields),
  Schema.TaggedStruct("OldMoved", transactionFields),
  Schema.TaggedStruct("Installed", transactionFields),
  Schema.TaggedStruct("Committed", transactionFields),
]);
type UpdateTransaction = typeof UpdateTransaction.Type;

export class UpdateTransitionError extends TaggedError<UpdateTransitionError>()(
  "UpdateTransitionError",
  { from: Schema.String, to: Schema.String },
) {}

const updateTransitions = {
  Staging: "Verified",
  Verified: "Prepared",
  Prepared: "OldMoved",
  OldMoved: "Installed",
  Installed: "Committed",
  Committed: undefined,
} satisfies Record<UpdateTransaction["_tag"], UpdateTransaction["_tag"] | undefined>;

const advanceUpdate = (state: UpdateTransaction, to: UpdateTransaction["_tag"]): UpdateTransaction => {
  if (updateTransitions[state._tag] !== to) {
    throw new UpdateTransitionError({ from: state._tag, to });
  }
  return { ...state, _tag: to };
};

const writeTransaction = (path: string, state: UpdateTransaction): void => {
  const temporary = `${path}.${state.operationId}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  syncFile(temporary);
  renameSync(temporary, path);
  syncDirectory(dirname(path));
};

export interface UpdateResult {
  readonly current: string;
  readonly candidate: string;
  readonly status: "current" | "available" | "updated";
  detail: string;
}

export interface UpdateStatus {
  readonly supported: boolean;
  readonly pending: boolean;
  readonly version: string;
  readonly detail: string;
}

export function updateStatus(root: string, currentVersion: string, home = homedir()): UpdateStatus {
  try {
    const location = installation(root, home);
    const directory = updateDirectory(location.root);
    const pending = existsSync(join(directory, "pending.json"));
    return {
      supported: true,
      pending,
      version: location.version,
      detail: pending
        ? `An interrupted update is recorded in ${join(directory, "pending.json")}. Inspect it and retained backups before updating again.`
        : "User-owned global npm installation is ready for updates.",
    };
  } catch (error) {
    return {
      supported: false,
      pending: false,
      version: currentVersion,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface FleetInstallTarget {
  readonly version: string;
  readonly stateFormat: number;
  readonly prepare: (directory: string, signal?: AbortSignal) => Promise<string>;
}

export interface UpdateOptions {
  readonly runner?: Runner | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly home?: string | undefined;
  readonly npmCli?: string | undefined;
  readonly onProgress?: ((progress: UpdateProgress) => void) | undefined;
}

export async function update(
  root: string,
  apply: boolean,
  mode: "manual" | FleetInstallTarget,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const runner = options.runner ?? run;
  const signal = options.signal;
  const home = options.home ?? homedir();
  const onProgress = options.onProgress;
  if (signal?.aborted) throw new Error("Update cancelled");

  const location = installation(root, home);
  const directory = updateDirectory(location.root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(directory);

  const fleet = Predicate.isString(mode) ? undefined : mode;
  const [major, minor] = parseVersion(location.version);
  const statePath = join(home, ".canonfig", "state.sqlite");
  if (existsSync(join(directory, "pending.json"))) {
    throw new Error(
      "Interrupted update: preserve and inspect the pending journal and retained backup before updating again.",
    );
  }

  const npmCli = await discoverNpmCli(location, runner, signal, options.npmCli);
  const operationId = randomUUID();
  const progress = (value: UpdateProgress) => {
    if (!apply) return;
    const path = join(directory, "progress.json");
    regular(path);
    const temporary = `${path}.${operationId}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 2, operationId, ...value }) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    syncFile(temporary);
    renameSync(temporary, path);
    syncDirectory(directory);
    onProgress?.(value);
  };

  const releaseLock = apply ? acquireUpdaterLock(directory) : () => {};
  let committed: UpdateResult | undefined;
  try {
    progress({ phase: "checking", candidate: null });
    const isolated = ["empty-user.npmrc", "empty-global.npmrc"].map((name) => {
      const path = join(directory, name);
      if (!existsSync(path)) writeFileSync(path, "", { flag: "wx", mode: 0o600 });
      regular(path);
      if (readFileSync(path, "utf8") !== "") {
        throw new Error("Isolated npm configuration was modified");
      }
      return path;
    });
    const common = [
      "--global",
      "--registry=https://registry.npmjs.org/",
      "--@microck:registry=https://registry.npmjs.org/",
      "--userconfig",
      isolated[0]!,
      "--globalconfig",
      isolated[1]!,
      "--cache",
      join(directory, "cache"),
    ];

    const selection = fleet === undefined
      ? await (async () => {
        const raw = await runner(
          { executable: process.execPath, args: [npmCli, "view", "@microck/canonfig", "versions", "--json", ...common] },
          signal,
        );
        const decoded = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
        )(raw);
        const versions = Predicate.isString(decoded) ? [decoded] : decoded;
        return selectManualRelease(location.version, versions);
      })()
      : { candidate: fleet.version, newMajor: null };

    const { candidate, newMajor } = selection;
    if (
      fleet !== undefined
      && candidate !== location.version
      && !newer(parseVersion(candidate), parseVersion(location.version))
    ) {
      throw new Error("Follower updates cannot downgrade this installation");
    }
    const [candidateMajor, candidateMinor] = parseVersion(candidate);
    let detail = fleet !== undefined
      ? "Source-directed exact release; activation requires a fresh Converged sync."
      : "Installs the newest stable release in the current major, never a newer major.";
    if (newMajor !== null) {
      detail += ` ${newMajor}: a new major is available; install it with npm install --global @microck/canonfig@${newMajor}.`;
    }
    if (candidateMajor !== major || candidateMinor !== minor) {
      detail += " Source and Followers only pair on the same major.minor, so update every machine.";
    }
    if (candidateMajor !== major) {
      detail += " The new major may require a fresh state format; finish any unfinished work before updating.";
    }

    const result: UpdateResult = {
      current: location.version,
      candidate,
      status: candidate === location.version ? "current" : "available",
      detail,
    };
    if (!apply || candidate === location.version) {
      progress({ phase: "complete", candidate });
      return result;
    }

    if (existsSync(join(directory, "pending.json"))) {
      throw new Error(
        "Interrupted update: preserve and inspect the pending journal and retained backup before updating again.",
      );
    }
    assertNoUnfinishedRun(statePath);
    if (installation(root, home).version !== location.version) {
      throw new Error("Installation changed during update check");
    }

    const stage = join(directory, `stage-${operationId}`);
    const backup = join(directory, `backup-${location.version}-${operationId}`);
    mkdirSync(stage, { mode: 0o700 });
    const staged = join(
      stage,
      ...(process.platform === "win32" ? [] : ["lib"]),
      "node_modules",
      "@microck",
      "canonfig",
    );
    let transaction: UpdateTransaction = {
      _tag: "Staging",
      version: 2,
      operationId,
      root: location.root,
      backup,
      staged,
      previous: location.version,
      candidate,
    };

    try {
      progress({ phase: "staging", candidate });
      const artifact = fleet === undefined
        ? `@microck/canonfig@${candidate}`
        : await fleet.prepare(stage, signal);
      await runner(
        {
          executable: process.execPath,
          args: [
            npmCli,
            "install",
            "--global",
            "--prefix",
            stage,
            "--install-strategy=nested",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            artifact,
            ...common,
          ],
          timeout: 900_000,
        },
        signal,
      );

      progress({ phase: "verifying", candidate });
      const metadata = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            name: Schema.Literal("@microck/canonfig"),
            version: Schema.String,
            dependencies: Schema.Record(Schema.String, Schema.String),
          }),
        ),
      )(readFileSync(join(staged, "package.json"), "utf8"));
      if (metadata.version !== candidate || lstatSync(staged).isSymbolicLink()) {
        throw new Error("Staged package identity mismatch");
      }
      if (process.platform !== "win32") {
        chmodSync(staged, lstatSync(staged).mode & 0o7755);
      }
      const entry = join(staged, "dist", "runtime", "main.js");
      const require = createRequire(entry);
      for (const dependency of Object.keys(metadata.dependencies)) {
        const resolved = realpathSync(require.resolve(dependency));
        if (!within(resolved, staged)) {
          throw new Error(`Staged dependency is not self-contained: ${dependency}`);
        }
      }
      const printed = (await runner({ executable: process.execPath, args: [entry, "--version"] }, signal)).trim();
      if (printed !== candidate) {
        throw new Error("Staged CLI version verification failed");
      }
      const preflightRaw = await runner(
        { executable: process.execPath, args: [entry, "update", "preflight", "--json"] },
        signal,
      );
      const preflight = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            data: Schema.Struct({ version: Schema.String, stateFormat: Schema.Int }),
          }),
        ),
      )(preflightRaw);
      if (preflight.data.version !== candidate) {
        throw new Error("Staged CLI preflight version mismatch");
      }
      if (fleet !== undefined && preflight.data.stateFormat !== fleet.stateFormat) {
        throw new Error("Target release cannot read this state format; no package was activated");
      }
      if (signal?.aborted) throw new Error("Update cancelled before activation");

      assertNoUnfinishedRun(statePath);
      if (installation(root, home).version !== location.version) {
        throw new Error("Installation changed before activation");
      }

      transaction = advanceUpdate(transaction, "Verified");
      const journal = join(directory, "pending.json");
      transaction = advanceUpdate(transaction, "Prepared");
      writeTransaction(journal, transaction);

      progress({ phase: "activating", candidate });
      renameSync(location.root, backup);
      transaction = advanceUpdate(transaction, "OldMoved");
      writeTransaction(journal, transaction);
      syncDirectory(dirname(location.root));
      syncDirectory(directory);

      renameSync(staged, location.root);
      transaction = advanceUpdate(transaction, "Installed");
      writeTransaction(journal, transaction);
      syncDirectory(dirname(location.root));

      transaction = advanceUpdate(transaction, "Committed");
      writeTransaction(journal, transaction);
      renameSync(journal, join(directory, "last-transaction.json"));
      syncDirectory(directory);
      rmSync(stage, { recursive: true, force: true });

      committed = {
        ...result,
        status: "updated",
        detail: `Retained previous package at ${backup}. Restart long-running Canonfig processes under the new build. ${result.detail}`,
      };
      progress({ phase: "complete", candidate });
      return committed;
    } catch (error) {
      if (transaction._tag === "Installed" || transaction._tag === "Committed") {
        committed = {
          ...result,
          status: "updated",
          detail: `The candidate is installed, but update bookkeeping failed: ${error instanceof Error ? error.message : String(error)}. Restart under the new build and inspect ${directory}. Retained previous package at ${backup}. ${result.detail}`,
        };
        return committed;
      }
      if (transaction._tag === "Staging" || transaction._tag === "Verified") {
        rmSync(stage, { recursive: true, force: true });
      }
      throw error;
    }
  } finally {
    let lockError: unknown;
    try {
      releaseLock();
    } catch (error) {
      lockError = error;
    }
    if (lockError !== undefined && committed !== undefined) {
      committed.detail += ` Lock cleanup failed: ${lockError instanceof Error ? lockError.message : String(lockError)}.`;
    }
  }
}
