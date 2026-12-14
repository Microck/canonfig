import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Schema } from "effect";
import { programVersion } from "../../src/cli/help.ts";
import { stateFormatVersion } from "../../src/state/state-schema.ts";

const project = resolve(import.meta.dirname, "../..");
const PackResult = Schema.Array(Schema.Struct({ filename: Schema.String }));
const Manifest = Schema.Struct({ version: Schema.String });
export const previous = programVersion;
const parts = previous.split(".");
export const candidate = `${parts[0]}.${parts[1]}.${Number(parts[2]) + 1}`;

/** Stop any children using this installation before calling cleanup. */
export interface GuiUpdateFixture {
  readonly home: string;
  readonly root: string;
  readonly entry: string;
  readonly nodeExecutable: string;
  readonly env: NodeJS.ProcessEnv;
  readonly npmCli: string;
  readonly downloadStarted: Promise<void>;
  readonly allowDownload: () => void;
  readonly registryRequests: () => number;
  readonly version: () => string;
  readonly invoke: (args: string[]) => SpawnSyncReturns<string>;
  readonly cleanup: () => Promise<void>;
}

export async function createGuiUpdateFixture(options: {
  holdDownload?: boolean;
  releases?: readonly string[];
  fixtureRuntime?: boolean;
} = {}): Promise<GuiUpdateFixture> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "canonfig-gui-update-")));
  let registry: Server | undefined;
  const cleanup = async () => {
    if (registry?.listening) {
      const closed = once(registry, "close");
      registry.close();
      registry.closeAllConnections();
      await closed;
    }
    rmSync(home, { recursive: true, force: true });
  };
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".state"),
      XDG_RUNTIME_DIR: join(home, "runtime"),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "runtime", "bus")}`,
      XDG_DATA_HOME: join(home, "credentials"),
      CANONFIG_LOG: "off",
    };
    for (const key of Object.keys(env)) {
      if (/^npm_config_/iu.test(key) || ["NPM_TOKEN", "NODE_AUTH_TOKEN", "NODE_OPTIONS"].includes(key.toUpperCase())) {
        delete env[key];
      }
    }
    mkdirSync(join(home, "runtime"), { mode: 0o700 });
    const officialNpm = process.platform === "win32"
      ? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
      : realpathSync(join(dirname(process.execPath), "npm"));
    const npm = (args: string[], cwd = home) => {
      const result = spawnSync(process.execPath, [
        officialNpm,
        ...args,
        "--userconfig", join(home, "empty-user.npmrc"),
        "--globalconfig", join(home, "empty-global.npmrc"),
        "--cache", join(home, "npm-cache"),
      ], { cwd, env, encoding: "utf8", timeout: 60_000 });
      if (result.status !== 0) {
        throw new Error(`npm ${args[0]} failed: ${result.error?.message ?? ""}\n${result.stdout}${result.stderr}`);
      }
      return result.stdout;
    };
    writeFileSync(join(home, "empty-user.npmrc"), "");
    writeFileSync(join(home, "empty-global.npmrc"), "");
    const manifest = (version: string) => ({
      name: "@microck/canonfig",
      version,
      type: "module",
      bin: { canonfig: "dist/runtime/main.js" },
      dependencies: {},
      files: ["dist"],
    });
    const pack = (directory: string) => {
      const packed = Schema.decodeUnknownSync(PackResult)(JSON.parse(npm([
        "pack", "--ignore-scripts", "--json", "--pack-destination", home,
      ], directory)));
      const filename = packed[0]?.filename;
      if (filename === undefined) throw new Error("npm pack returned no package");
      return join(home, filename);
    };

    const initial = join(home, "initial");
    mkdirSync(initial);
    if (!options.fixtureRuntime) {
      cpSync(join(project, "dist"), join(initial, "dist"), { recursive: true });
    } else {
      mkdirSync(join(initial, "dist", "runtime"), { recursive: true });
      writeFileSync(join(initial, "dist", "runtime", "main.js"), `console.log(${JSON.stringify(previous)});\n`);
    }
    writeFileSync(join(initial, "package.json"), JSON.stringify(manifest(previous)));
    const prefix = join(home, "prefix");
    npm(["install", "--global", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", pack(initial)]);
    const root = join(prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", "@microck", "canonfig");
    symlinkSync(join(project, "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");

    const releases = options.releases ?? [candidate];
    const tarballs = new Map<string, Buffer>();
    const versions = new Map<string, ReturnType<typeof manifest> & { dist?: { tarball: string; integrity: string } }>([
      [previous, manifest(previous)],
    ]);
    for (const version of releases) {
      const release = join(home, `release-${version}`);
      mkdirSync(join(release, "dist", "runtime"), { recursive: true });
      writeFileSync(join(release, "package.json"), JSON.stringify(manifest(version)));
      writeFileSync(
        join(release, "dist", "runtime", "main.js"),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") console.log(${JSON.stringify(version)});
else if (args.join(" ") === "update preflight --json") console.log(JSON.stringify({ status: "success", data: { version: ${JSON.stringify(version)}, stateFormat: ${stateFormatVersion} } }));
else if (args.join(" ") === "update --help") console.log("Local release fixture: update help");
else process.exitCode = 2;
`,
        { mode: 0o755 },
      );
      const tarball = readFileSync(pack(release));
      tarballs.set(`/${version}.tgz`, tarball);
    }
    const downloadStarted = Promise.withResolvers<void>();
    const allowDownload = Promise.withResolvers<void>();
    if (!options.holdDownload) allowDownload.resolve();
    let registryOrigin = "";
    let requests = 0;
    registry = createServer((request, response) => {
      requests += 1;
      const tarball = tarballs.get(request.url ?? "");
      if (tarball) {
        downloadStarted.resolve();
        void allowDownload.promise.then(() => {
          response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": tarball.length });
          response.end(tarball);
        });
        return;
      }
      if (decodeURIComponent(request.url ?? "") !== "/@microck/canonfig") {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({
        name: "@microck/canonfig",
        "dist-tags": { latest: releases.at(-1) ?? previous },
        versions: Object.fromEntries(versions),
      }));
    });
    registry.listen(0, "127.0.0.1");
    await once(registry, "listening");
    const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(registry.address());
    registryOrigin = `http://127.0.0.1:${port}`;
    for (const version of releases) {
      const tarball = tarballs.get(`/${version}.tgz`)!;
      versions.set(version, {
        ...manifest(version),
        dist: {
          tarball: `${registryOrigin}/${version}.tgz`,
          integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
        },
      });
    }

    // Redirect only the updater's fixed registry flags to our disposable local HTTP registry
    // by placing our test npm-cli.js beside a fixture node launcher so auto-discovery finds it.
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true });
    const npmCli = process.platform === "win32"
      ? join(binDir, "node_modules", "npm", "bin", "npm-cli.js")
      : join(home, "npm", "bin", "npm-cli.js");
    mkdirSync(dirname(npmCli), { recursive: true });
    writeFileSync(
      npmCli,
      `const { spawn } = require("node:child_process");
process.umask(0o022);
const args = process.argv.slice(2).map(arg => arg.startsWith("--registry=") ? "--registry=" + ${JSON.stringify(registryOrigin)} : arg.startsWith("--@microck:registry=") ? "--@microck:registry=" + ${JSON.stringify(registryOrigin)} : arg);
const child = spawn(process.execPath, [${JSON.stringify(officialNpm)}, ...args], { stdio: "inherit" });
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
process.on("SIGTERM", () => child.kill("SIGTERM"));
`,
    );
    const nodeExecutable = join(binDir, process.platform === "win32" ? "node.exe" : "node");
    if (process.platform === "win32") {
      try { linkSync(process.execPath, nodeExecutable); }
      catch { copyFileSync(process.execPath, nodeExecutable); }
    } else {
      symlinkSync(process.execPath, nodeExecutable);
      symlinkSync(npmCli, join(binDir, "npm"));
    }
    const entry = join(root, "dist", "runtime", "main.js");
    return {
      home,
      root,
      entry,
      nodeExecutable,
      env,
      npmCli,
      cleanup,
      downloadStarted: downloadStarted.promise,
      allowDownload: allowDownload.resolve,
      registryRequests: () => requests,
      version: () => Schema.decodeUnknownSync(Manifest)(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))).version,
      invoke: (args: string[]) => spawnSync(nodeExecutable, [entry, ...args], { env, encoding: "utf8", timeout: 30_000 }),
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
