import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Schema } from "effect";
import { expect } from "vitest";

import type { ConfigValue } from "../../src/domain/resource.ts";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import type { TargetId } from "../../src/projection/model.ts";

const project = resolve(import.meta.dirname, "../..");
// Cross-platform acceptance already built the exact CLI in the packed E2E step.
// Developers and the regular source suite can still run without building first.
const cliEntry = process.env.CANONFIG_ACCEPTANCE_PREBUILT_LOCAL_MODES === "1"
  ? ["dist/runtime/main.js"]
  : ["--import", "tsx", "src/runtime/main.ts"];
if (cliEntry.length === 1 && !existsSync(join(project, "dist/runtime/main.js"))) {
  throw new Error("Local-modes acceptance requires the prebuilt CLI from the packed E2E step");
}
interface CliResult {
  readonly status: number | null;
  readonly output: string;
  readonly data: Readonly<Record<string, ConfigValue>>;
}

interface Machine {
  readonly home: string;
  readonly folder: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly run: (arguments_: ReadonlyArray<string>, input?: string) => CliResult;
}

/** Each test file owns and cleans up only its own machines and Source processes. */
export const makeLocalModesFixture = () => {
  const roots: Array<string> = [];
  const servers: Array<ChildProcess> = [];

  const cleanup = async () => {
    for (const server of servers.splice(0)) {
      if (server.exitCode === null && server.signalCode === null) {
        const closed = once(server, "close");
        server.kill("SIGKILL");
        await closed;
      }
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const read = (path: string) => readFileSync(path, "utf8");
  const jsonc = (path: string) => JSON.parse(read(path).replace(/^\/\/.*$/gmu, ""));

  /** One machine with its own HOME and a PATH holding only `harnesses`' fake executables. */
  const machine = (name: string, harnesses: ReadonlyArray<TargetId> = []): Machine => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), `canonfig-local-modes-${name}-`)));
    roots.push(root);
    const home = join(root, "home");
    const bin = join(root, "bin");
    mkdirSync(home, { recursive: true });
    for (const harness of harnesses) {
      const executable = adapterFor(harness).descriptor.executables[0]!;
      const path = join(bin, process.platform === "win32" ? `${executable}.exe` : executable);
      write(path, "");
      chmodSync(path, 0o755);
    }
    mkdirSync(bin, { recursive: true });
    const environment: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      PATH: bin,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      CANONFIG_LOG: "off",
      NODE_NO_WARNINGS: "1",
    };
    const run = (arguments_: ReadonlyArray<string>, input?: string): CliResult => {
      const result = spawnSync(process.execPath, [...cliEntry, ...arguments_, "--json"], {
        cwd: project,
        env: environment,
        encoding: "utf8",
        input,
        // A full follower apply under tsx can exceed a minute on hosted Windows
        // runners; past the budget spawnSync kills it and reports status null.
        timeout: 180_000,
      });
      const text = result.stdout.trim().length > 0 ? result.stdout : result.stderr;
      let data: CliResult["data"] = {};
      try {
        const envelope = JSON.parse(text);
        data = envelope.data ?? envelope;
      } catch {
        // The assertion on `status` reports the output.
      }
      // Name a kill or spawn failure (e.g. ETIMEDOUT), so a null status explains itself.
      const failure = result.error === undefined ? "" : `\n${result.error.message}`;
      return { status: result.status, output: `${result.stdout}${result.stderr}${failure}`, data };
    };
    return { home, folder: join(home, ".canonfig"), environment, run };
  };

  const succeed = (result: CliResult, label: string): CliResult => {
    expect(result.status, `${label}: ${result.output}`).toBe(0);
    return result;
  };

  const unusedPort = (): Promise<number> =>
    new Promise((resolvePort, rejectPort) => {
      const server = createServer();
      server.once("error", rejectPort);
      server.listen(0, "127.0.0.1", () => {
        const decoded = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(server.address());
        const port = decoded._tag === "Some" ? decoded.value.port : 0;
        server.close(() => resolvePort(port));
      });
    });

  /** `canonfig source serve` in the background; resolves with its endpoint once it listens. */
  const serve = async (source: Machine): Promise<string> => {
    const port = await unusedPort();
    const child = spawn(process.execPath, [
      ...cliEntry, "source", "serve", "--host", "127.0.0.1", "--port", `${port}`, "--json",
    ], { cwd: project, env: source.environment, stdio: ["ignore", "pipe", "pipe"] });
    servers.push(child);
    return new Promise((resolveEndpoint, rejectEndpoint) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => rejectEndpoint(new Error(`source serve did not start: ${stderr}`)), 60_000);
      child.stdout!.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const newline = stdout.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(timer);
        resolveEndpoint(JSON.parse(stdout.slice(0, newline)).data.endpoint);
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
    });
  };

  const publish = (source: Machine) => succeed(source.run(["source", "publish", "--reviewer", "reviewer@example.test"]), "publish");

  /** A Source whose folder is `config` plus the files `files` names, published and served. */
  const startSource = async (config: Readonly<Record<string, ConfigValue>>, files: Readonly<Record<string, string>>) => {
    const source = machine("source");
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, profile: { id: "team", name: "Team" }, ...config }, undefined, 2));
    for (const [path, content] of Object.entries(files)) write(join(source.folder, path), content);
    succeed(source.run(["source", "init"]), "source init");
    publish(source);
    return { source, endpoint: await serve(source) };
  };

  const enroll = (source: Machine, endpoint: string, follower: Machine, name: string) => {
    const output = join(source.home, `${name}.invite`);
    succeed(source.run(["source", "invite", "--endpoint", endpoint, "--output", output]), "invite");
    const envelope = read(output);
    rmSync(output);
    succeed(follower.run(["follower", "enroll", "--stdin", "--name", name], envelope), `enroll ${name}`);
  };

  const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`;

  const watch = (follower: Machine) => {
    const child = spawn(process.execPath, [...cliEntry, "watch", "--json"], { env: follower.environment });
    servers.push(child);
    return child;
  };
  return { watch, cleanup, enroll, jsonc, machine, publish, read, roots, skill, startSource, succeed, write };
};
