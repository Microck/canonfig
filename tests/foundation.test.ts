import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { evaluateCli } from "../src/cli/cli.ts";
import {
  programDisplayName,
  programName,
  programVersion,
} from "../src/cli/help.ts";

const projectRoot = resolve(import.meta.dirname, "..");
const runtimeEntrypoint = resolve(projectRoot, "src/runtime/main.ts");

const executeCli = (arguments_: ReadonlyArray<string>) =>
  spawnSync(process.execPath, ["--import", "tsx", runtimeEntrypoint, ...arguments_], {
    cwd: projectRoot,
    encoding: "utf8",
  });

describe("Canonfig foundation CLI", () => {
  it("renders Canonfig help with a successful outcome", () => {
    const outcome = evaluateCli(["--help"]);
    expect(outcome._tag).toBe("Help");
    if (outcome._tag === "Help") {
      expect(outcome.text).toContain(`${programDisplayName} ${programVersion}`);
      expect(outcome.text).toContain(`Usage: ${programName}`);
      expect(outcome.exitCode).toBe(0);
    }
  });

  // CF-61: every command group is discoverable from global help, and each
  // group answers its own --help instead of repeating the global listing.
  const commandAreas = [
    "source", "follower", "sync", "status",
    "doctor", "tunnel", "profile", "agent", "setup", "schedule",
    "secrets",
  ] as const;

  it.each(commandAreas)("lists the %s command group in global help", (area) => {
    const outcome = evaluateCli(["--help"]);
    expect(outcome._tag === "Help" ? outcome.text : "").toMatch(
      new RegExp(`^  ${programName} ${area}( |$)`, "mu"),
    );
  });

  it.each(commandAreas.filter((area) => area !== "secrets"))(
    "renders group help for %s --help",
    (area) => {
      const global = evaluateCli(["--help"]);
      const outcome = evaluateCli([area, "--help"]);
      expect(outcome).toMatchObject({ _tag: "Help", exitCode: 0 });
      if (outcome._tag !== "Help" || global._tag !== "Help") return;
      expect(outcome.text).not.toBe(global.text);
      expect(outcome.text).toMatch(new RegExp(`^  ${programName} ${area}( |$)`, "mu"));
      expect(outcome.text).toContain(`Run '${programName} --help' for every command group.`);

      const structured = evaluateCli(["--json", area, "-h"]);
      expect(structured).toMatchObject({ _tag: "Help", exitCode: 0 });
      if (structured._tag !== "Help") return;
      expect(JSON.parse(structured.text)).toMatchObject({
        schema: "canonfig.cli/v1", command: "help", exitCode: 0,
        data: { helpGroups: [{ areas: expect.arrayContaining([area]) }] },
      });
    },
  );

  it("keeps an unknown area on the global listing", () => {
    const outcome = evaluateCli(["no-such-group", "--help"]);
    const global = evaluateCli(["--help"]);
    expect(outcome).toEqual(global);
  });

  // Repository harness projects were removed; only `agent harness` remains.
  it("has no harness command group", () => {
    const global = evaluateCli(["--help"]);
    expect(global._tag === "Help" ? global.text : "").not.toMatch(
      new RegExp(`^  ${programName} harness( |$)`, "mu"),
    );
    expect(evaluateCli(["harness", "--help"])).toEqual(global);
  });

  const denyImports = (...modules: ReadonlyArray<string>) => "data:text/javascript,"
    + "import{registerHooks}from'node:module';"
    + "registerHooks({resolve(specifier,context,next){"
    + `if(${JSON.stringify(modules)}.includes(specifier))throw new Error('command loaded '+specifier);`
    + "return next(specifier,context)}})";

  it.each(["mcp", "tool"])("resolves %s launch configuration without loading SQLite", (command) => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-launch-home-"));
    try {
      const folder = join(home, ".canonfig");
      mkdirSync(folder);
      writeFileSync(join(folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: [] }));
      const child = spawnSync(process.execPath, [
        "--import", denyImports("node:sqlite"), "--import", "tsx", runtimeEntrypoint, command, "run", "missing",
      ], {
        cwd: projectRoot,
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, CANONFIG_LOG: "off" },
      });
      expect(child.status, child.stderr).toBe(2);
      expect(child.stderr).toContain(command === "mcp" ? "Unknown or disabled MCP server missing" : "Unknown tool missing");
      expect(readdirSync(folder)).toEqual(["canonfig.jsonc"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // Help reads no state. `installer --help` used to build the machine layer
  // first, which loads the state module and reads state.sqlite for the
  // enrolled credential policy. Refuse both SQLite and the command runtime.
  it("answers every group's --help without loading or creating state", async () => {
    const invocations = [
      ...commandAreas.map((area) => [area, "--help"]),
      ["secrets"],
      ["secrets", "set", "--help"],
      ["skills", "--help"],
      ["update", "--help"],
      ["--json", "installer", "-h"],
      ["installer", "set", "npm", "--help"],
      ["follower", "enroll", "--stdin", "--help"],
      ["--help"],
      ["--version"],
    ];
    const home = mkdtempSync(join(tmpdir(), "canonfig-help-home-"));
    try {
      const results = await Promise.all(invocations.map((arguments_) =>
        promisify(execFile)(
          process.execPath,
          ["--import", denyImports("node:sqlite", "effect"), "--import", "tsx", runtimeEntrypoint, ...arguments_],
          {
            cwd: projectRoot,
            encoding: "utf8",
            env: { ...process.env, HOME: home, USERPROFILE: home, CANONFIG_LOG: "off" },
          },
        ).then(
          ({ stdout }) => ({ arguments_, exitCode: 0, stdout, stderr: "" }),
          (error: { code?: number; stdout?: string; stderr?: string }) =>
            ({ arguments_, exitCode: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
        )
      ));
      for (const result of results) {
        expect(result, result.arguments_.join(" ")).toMatchObject({ exitCode: 0, stderr: "" });
        expect(result.stdout.trim().length, result.arguments_.join(" ")).toBeGreaterThan(0);
      }
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(["20.20.2", "22.15.0"])(
    "refuses Node %s before opening state or reading enrollment input",
    (version) => {
      const prerequisiteOnly = "data:text/javascript,"
        + encodeURIComponent(
          `Object.defineProperty(process.versions,"node",{value:${JSON.stringify(version)}});`
          + "import{registerHooks}from'node:module';"
          + "registerHooks({resolve(specifier,context,next){"
          + "if(specifier==='node:sqlite')throw new Error('unsupported runtime loaded state');"
          + "return next(specifier,context)}});",
        );
      const home = mkdtempSync(join(tmpdir(), "canonfig-unsupported-runtime-"));
      try {
        for (const arguments_ of [
          ["setup", "preflight"],
          ["source", "init"],
          ["secrets", "list"],
          ["installer", "list"],
          ["follower", "enroll", "--stdin", "--name", "test"],
        ]) {
          const result = spawnSync(process.execPath, [
            "--import", prerequisiteOnly, "--import", "tsx",
            runtimeEntrypoint, ...arguments_, "--json",
          ], {
            cwd: projectRoot,
            encoding: "utf8",
            timeout: 15_000,
            env: { ...process.env, HOME: home, USERPROFILE: home, CANONFIG_LOG: "off" },
          });
          expect(result.status, arguments_.join(" ")).toBe(3);
          expect(result.stdout).toBe("");
          expect(JSON.parse(result.stderr)).toMatchObject({
            schema: "canonfig.cli/v1",
            command: "runtime",
            status: "error",
            exitCode: 3,
          });
          expect(readdirSync(home)).toEqual([]);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("renders the package version with a successful outcome", () => {
    expect(evaluateCli(["--version"])).toEqual({
      _tag: "Version",
      text: "9.5.1",
      exitCode: 0,
    });
  });

  it("uses Canonfig naming at the CLI and package boundaries", () => {
    const packageManifest = readFileSync(resolve(projectRoot, "package.json"), "utf8");
    expect(programName).toBe("canonfig");
    expect(programDisplayName).toBe("Canonfig");
    expect(packageManifest).toContain('"name": "@microck/canonfig"');
    expect(packageManifest).toContain('"canonfig": "dist/runtime/main.js"');
  });

  it("maps invalid input to exit code 2 and stderr", () => {
    const result = executeCli(["unsupported"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown argument: unsupported");
    expect(result.stderr).toContain("canonfig --help");
  });

  it("runs help and version through the Effect runtime entrypoint", () => {
    const help = executeCli(["--help"]);
    const version = executeCli(["--version"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: canonfig");
    expect(help.stderr).toBe("");
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe("9.5.1");
    expect(version.stderr).toBe("");
  }, 60_000);

  it("does not depend on the legacy src/index.ts entrypoint", () => {
    const cliSource = readFileSync(resolve(projectRoot, "src/cli/cli.ts"), "utf8");
    const runtimeSource = readFileSync(runtimeEntrypoint, "utf8");
    const compilerConfig = readFileSync(resolve(projectRoot, "tsconfig.json"), "utf8");
    expect(`${cliSource}\n${runtimeSource}`).not.toContain("index.ts");
    expect(compilerConfig).toContain('"exclude": ["src/index.ts"]');
  });
});
