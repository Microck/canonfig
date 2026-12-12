import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Effect, Schema } from "effect";
import { parse as parseJsonc } from "jsonc-parser";
import { describe, expect, it } from "vitest";

import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { MachineState } from "../src/machine/machine-state.service.ts";
import { applySetup, establishSetupScope, planSetup, probeTools, runSetupPreflight, setupPlanDigest, setupStatus } from "../src/setup/setup.controller.ts";
import { EnrollmentLive } from "../src/enrollment/enrollment.layer.ts";
import { stateRepositoryLayer } from "../src/state/state-repository.layer.ts";
import type { Enrollment } from "../src/enrollment/enrollment.service.ts";
import type { StateRepository } from "../src/state/state-repository.service.ts";
import { executeHarnessImport, planSourceFolder, scaffoldProfile } from "../src/setup/setup.folder.ts";
import {
  maxSetupDiscoveryFileBytes,
  maxSetupPlanBytes,
  SetupItemResult,
  type SetupInventory,
  type SetupImportReview,
  type SetupPlan,
  type SetupPlanItem,
} from "../src/setup/setup.types.ts";
import { adapterFor } from "../src/projection/adapters/index.ts";
import { TARGET_IDS, type TargetId } from "../src/projection/model.ts";

/**
 * Harnesses whose program sits beside the Node running these tests. Detection searches that folder
 * (npm's global bin for the running Node), and the CLI the fixture spawns runs on this Node, so on a
 * machine with npm-installed agent CLIs those harnesses are installed too. On CI the set is empty.
 */
const besideNode = TARGET_IDS.filter((id) => {
  const { executables, genericExecutables = [] } = adapterFor(id).descriptor;
  return executables.some((name) => {
    if (genericExecutables.includes(name)) return false;
    try {
      const candidate = join(dirname(process.execPath), name);
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
});
const withNodeHarnesses = (ids: ReadonlyArray<TargetId>) => TARGET_IDS.filter((id) => ids.includes(id) || besideNode.includes(id));

const inventory: SetupInventory = {
  schema: "canonfig.setup-inventory/v1",
  platform: "linux",
  home: "/home/operator",
  account: "operator",
  osRelease: "Linux 6.8 arm64",
  nodeRuntime: "v24.0.0 (/usr/bin/node)",
  credentialStorage: {
    kind: "local-file",
    verification: "test fixture",
  },
  transport: {
    policy: "loopback",
    initialized: false,
  },
  tools: [],
  discoveryFiles: 0,
  discoveryEvidence: 0,
  discoveryDigest: "discovery-digest",
};

const items: ReadonlyArray<SetupPlanItem> = [
  {
    id: "optional-installer",
    kind: "recipe-install",
    scope: "optional-tool",
    optional: true,
    dependsOn: [],
    detail: {},
  },
  {
    id: "required-directory",
    kind: "ensure-directory",
    scope: "machine",
    optional: false,
    dependsOn: [],
    detail: { path: "/home/operator/.canonfig" },
  },
];

const digest = setupPlanDigest({
  role: "follower",
  scope: "full",
  intent: "prepare follower",
  exclusions: [],
  inventory,
  discoveryInputs: [],
  items,
});

const savedPlan = (overrides: Partial<SetupPlan> = {}): SetupPlan => {
  const currentItems = overrides.items ?? items;
  const planDigest = setupPlanDigest({
    role: "follower", scope: "full", intent: "prepare follower", exclusions: [],
    inventory, discoveryInputs: [], items: currentItems, imports: overrides.imports,
  });
  const timestamp = "2026-08-17T00:00:00.000Z";
  return {
    schema: "canonfig.setup/v4",
    phase: "planned",
    role: "follower",
    scope: "full",
    planDigest,
    intent: "prepare follower",
    inventory,
    items: [...currentItems],
    decisions: [],
    exclusions: [],
    evidence: [],
    discoveryPaths: [],
    discoveryInputs: [],
    results: currentItems.map((item) => ({ id: item.id, status: "pending" as const })),
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
};

describe("setup controller decisions", () => {
  it("validates SetupItemResult evidence boundaries", () => {
    const decode = Schema.decodeUnknownSync(SetupItemResult, { onExcessProperty: "error" });
    expect(decode({ id: "item", status: "pending" })).toEqual({ id: "item", status: "pending" });
    expect(decode({ id: "item", status: "skipped" })).toEqual({ id: "item", status: "skipped" });
    expect(decode({ id: "item", status: "completed", evidence: "observed" })).toEqual({ id: "item", status: "completed", evidence: "observed" });
    expect(decode({ id: "item", status: "failed", evidence: "missing tool" })).toEqual({ id: "item", status: "failed", evidence: "missing tool" });
    expect(() => decode({ id: "item", status: "pending", evidence: "unexpected" })).toThrow();
    expect(() => decode({ id: "item", status: "completed" })).toThrow();
    expect(() => decode({ id: "item", status: "failed" })).toThrow();
  });

  it("refuses a corrupted or earlier-schema setup plan without writing", async () => {
    const valid = savedPlan();
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-invalid-"));
    const path = join(home, "setup.json");
    const original = JSON.stringify({ ...valid, planDigest: "tampered" });
    writeFileSync(path, original);
    try {
      const failure = await Effect.runPromise(setupStatus(path).pipe(
        Effect.flip,
        Effect.provide(linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }] })),
      ));
      expect(failure).toMatchObject({ _tag: "SetupError", category: "prerequisite" });
      expect(failure.recovery).toContain("Do not remove state.sqlite");
      expect(readFileSync(path, "utf8")).toBe(original);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses apply when --expect-plan does not match the saved plan digest without writing", async () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-digest-"));
    const path = join(home, "setup.json");
    const original = JSON.stringify(savedPlan());
    writeFileSync(path, original);
    try {
      const failure = await Effect.runPromise(applySetup(path, () => undefined, "stale").pipe(
        Effect.flip,
        Effect.provide(EnrollmentLive),
        Effect.provide(stateRepositoryLayer(join(home, "state.sqlite"))),
        Effect.provide(linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }] })),
      ));
      expect(failure).toMatchObject({ _tag: "SetupError", category: "conflict" });
      expect(readFileSync(path, "utf8")).toBe(original);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux")(
    "reports Source key-storage prerequisites before initialization",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "canonfig-setup-preflight-"));
      const home = join(root, "home");
      mkdirSync(home);
      try {
        const error = await Effect.runPromise(Effect.flip(
          runSetupPreflight("source").pipe(
            Effect.provide(linuxMachineStateLayer({
              environment: [
                { name: "HOME", value: home },
                { name: "PATH", value: "" },
              ],
              credentialAvailable: false,
            })),
          ),
        ));
        expect(error).toMatchObject({
          _tag: "SetupError",
          category: "prerequisite",
        });
        expect(error.message).toContain("keys that identify the Source");
        expect(error.message).toContain("protect its connections");
        expect(error.message).toContain("before setup can continue");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "skips the Source key-storage gate for narrow scopes",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "canonfig-setup-narrow-"));
      const home = join(root, "home");
      mkdirSync(home);
      try {
        const layer = linuxMachineStateLayer({
          environment: [
            { name: "HOME", value: home },
            { name: "PATH", value: "" },
          ],
          credentialAvailable: false,
        });
        const preflight = await Effect.runPromise(
          runSetupPreflight("source", "cli-only").pipe(Effect.provide(layer)),
        );
        expect(preflight.credentialStorage.kind).toBe("unavailable");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "reports private local-file credential storage ready for Source preflight",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "canonfig-setup-private-creds-"));
      const home = join(root, "home");
      const store = join(root, "credentials");
      mkdirSync(home);
      const layer = linuxMachineStateLayer({
        environment: [
          { name: "HOME", value: home },
          { name: "PATH", value: dirname(process.execPath) },
        ],
        credentialDirectory: store,
      });
      try {
        const preflight = await Effect.runPromise(runSetupPreflight("source").pipe(Effect.provide(layer)));
        expect(preflight.credentialStorage).toEqual({
          kind: "local-file",
          verification: "session-probe",
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "probes installers without letting corepack or rustup shims download state",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "canonfig-setup-probe-"));
      const home = join(root, "home");
      const bin = join(home, "bin");
      mkdirSync(home);
      mkdirSync(bin, { recursive: true });
      try {
        writeFileSync(join(bin, "cargo"), [
          "#!/bin/sh",
          '[ "$RUSTUP_AUTO_INSTALL" = 0 ] || mkdir -p "$HOME/.rustup"',
          "exit 1",
          "",
        ].join("\n"));
        chmodSync(join(bin, "cargo"), 0o755);
        writeFileSync(join(bin, "pnpm"), [
          "#!/bin/sh",
          '[ "$COREPACK_ENABLE_NETWORK" = 0 ] || mkdir -p "$HOME/.cache/node/corepack"',
          "exit 1",
          "",
        ].join("\n"));
        chmodSync(join(bin, "pnpm"), 0o755);
        const probe = Effect.gen(function*() {
          return yield* probeTools(yield* MachineState, "linux");
        }).pipe(Effect.provide(linuxMachineStateLayer({
          environment: [
            { name: "HOME", value: home },
            { name: "PATH", value: bin },
          ],
        })));

        const fresh = await Effect.runPromise(probe);
        expect(fresh.find((tool) => tool.method === "cargo")).toMatchObject({ verified: false });
        expect(fresh.find((tool) => tool.method === "pnpm")).toMatchObject({ verified: false });
        expect(existsSync(join(home, ".rustup"))).toBe(false);
        expect(existsSync(join(home, ".cache"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects unknown request scopes with the supported list", async () => {
    const error = await Effect.runPromise(Effect.flip(establishSetupScope("minimal")));
    expect(error).toMatchObject({ _tag: "SetupError", category: "usage" });
    expect(error.recovery).toContain("--scope full");
  });

  it("binds the plan digest to declared intent, exclusions, inventory, and exact items", () => {
    expect(setupPlanDigest({
      role: "follower",
      scope: "full",
      intent: "prepare follower",
      exclusions: [],
      inventory,
      discoveryInputs: [],
      items,
    })).toBe(digest);
    expect(setupPlanDigest({
      role: "follower",
      scope: "cli-only",
      intent: "prepare follower",
      exclusions: [],
      inventory,
      discoveryInputs: [],
      items,
    })).not.toBe(digest);
    expect(setupPlanDigest({
      role: "follower",
      scope: "full",
      intent: "prepare source instead",
      exclusions: [],
      inventory,
      discoveryInputs: [],
      items,
    })).not.toBe(digest);
    expect(setupPlanDigest({
      role: "follower",
      scope: "full",
      intent: "prepare follower",
      exclusions: ["skip unavailable integration"],
      inventory,
      discoveryInputs: [],
      items,
    })).not.toBe(digest);
  });

  it("changes the plan digest when only the structured import review changes", () => {
    const imports: SetupImportReview = { request: "offer", offered: [], present: [], skipped: [], collisions: [] };
    const initial = savedPlan({ imports });
    const changed: SetupImportReview = { ...imports, skipped: [{ source: "codex", path: "~/.agents/skills/unfinished", reason: "has no SKILL.md" }] };
    expect(setupPlanDigest({ ...initial, imports: changed })).not.toBe(initial.planDigest);
  });
});

describe("setup diagnostic evidence", () => {
  it("reports failed and skipped results in setup status", async () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-evidence-"));
    const path = join(home, "setup.json");
    try {
      const fixtureItems = [items[0]!, { ...items[1]!, dependsOn: [items[0]!.id] }];
      writeFileSync(path, JSON.stringify(savedPlan({
        phase: "failed",
        items: fixtureItems,
        results: [
          { id: items[0]!.id, status: "failed", evidence: "pnpm executable is unavailable; configure an installer binding" },
          { id: items[1]!.id, status: "skipped" },
        ],
      })));
      const status = await Effect.runPromise(setupStatus(path).pipe(Effect.provide(linuxMachineStateLayer())));
      expect(status.phase).toBe("failed");
      expect(status.items[0]).toMatchObject({ status: "failed", evidence: "pnpm executable is unavailable; configure an installer binding" });
      expect(status.items[1]).toEqual({ id: items[1]!.id, status: "skipped" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("classifies a directory discovery input as operator usage, not an internal defect", () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-directory-"));
    try {
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/runtime/main.ts", "setup", "plan", "--role", "follower", "--scope", "cli-only", "--file", home, "--json"], {
        cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 60_000,
        env: { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: join(home, "credentials"), CANONFIG_LOG: "off" },
      });
      expect(result.status, result.stderr || result.stdout).toBe(2);
      expect(result.stdout + result.stderr).toContain("discovery file");
      expect(result.stdout + result.stderr).not.toContain("internal-defect");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("classifies an unreadable discovery file as operator usage, not an internal defect", () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-unreadable-"));
    const input = join(home, "unreadable.json");
    writeFileSync(input, "{}");
    chmodSync(input, 0);
    try {
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/runtime/main.ts", "setup", "plan", "--role", "follower", "--scope", "cli-only", "--file", input, "--json"], {
        cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 60_000,
        env: { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: join(home, "credentials"), CANONFIG_LOG: "off" },
      });
      expect(result.status, result.stderr || result.stdout).toBe(2);
      expect(result.stdout + result.stderr).toContain("discovery file");
      expect(result.stdout + result.stderr).not.toContain("internal-defect");
    } finally {
      chmodSync(input, 0o600);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("setup decision record", () => {
  const projectRoot = resolve(import.meta.dirname, "..");
  const runtimeEntrypoint = resolve(projectRoot, "src/runtime/main.ts");

  it("records discovery paths and applies a cli-only plan directly in two phases", () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-record-"));
    const discoveryFile = join(home, "package.json");
    writeFileSync(discoveryFile, '{"name":"record"}\n');
    const setup = (arguments_: ReadonlyArray<string>) => {
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", runtimeEntrypoint, "setup", ...arguments_, "--json"],
        {
          cwd: projectRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            XDG_DATA_HOME: join(home, ".canonfig-credentials"),
            CANONFIG_LOG: "off",
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout).data;
    };
    try {
      const planned = setup([
        "plan", "--role", "follower", "--scope", "cli-only",
        "--file", discoveryFile, "--file", join(home, "missing.md"),
      ]);
      expect(planned.phase).toBe("planned");
      expect(planned.discoveryPaths).toHaveLength(1);
      expect(planned.discoveryPaths[0]).toMatch(/package\.json$/u);

      const status = setup(["status"]);
      expect(status).toMatchObject({
        phase: "planned",
        role: "follower",
        scope: "cli-only",
        discoveryPaths: planned.discoveryPaths,
        planDigest: planned.planDigest,
      });

      const applied = setup(["apply", "--expect-plan", planned.planDigest]);
      expect(applied.phase).toBe("applied");
      expect(setup(["status"]).phase).toBe("applied");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.runIf(process.platform === "linux" && existsSync(join(dirname(process.execPath), "npm")))(
  "setup recipe execution boundaries",
  () => {
    const projectRoot = resolve(import.meta.dirname, "..");
    const runtimeEntrypoint = resolve(projectRoot, "src/runtime/main.ts");
    const fixture = () => {
      const home = mkdtempSync(join(tmpdir(), "canonfig-setup-recipe-"));
      const bin = join(home, "bin");
      mkdirSync(bin);
      symlinkSync(process.execPath, join(bin, "node"));
      symlinkSync(join(dirname(process.execPath), "npm"), join(bin, "npm"));
      const file = join(home, "package.json");
      const writeRecipe = (version = "1.6.0", disabled = false) => writeFileSync(file, JSON.stringify({
        canonfig: {
          tools: [
            { ecosystem: "npm", name: "cowsay", executable: "cowsay", version, disabled },
            { ecosystem: "npm", name: "disabled-tool", version: "1.0.0", disabled: true },
          ],
        },
      }));
      writeRecipe();
      const invoke = (arguments_: ReadonlyArray<string>) => spawnSync(
        process.execPath,
        ["--import", "tsx", runtimeEntrypoint, "setup", ...arguments_, "--json"],
        {
          cwd: projectRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            PATH: bin,
            NPM_CONFIG_PREFIX: join(home, "packages"),
            XDG_DATA_HOME: join(home, ".canonfig-credentials"),
            CANONFIG_LOG: "off",
          },
        },
      );
      const setup = (arguments_: ReadonlyArray<string>) => {
        const result = invoke(arguments_);
        expect(result.status, result.stderr || result.stdout).toBe(0);
        return JSON.parse(result.stdout).data;
      };
      const plan = (scope = "full") => setup([
        "plan", "--role", "follower", "--scope", scope, "--file", file,
      ]);
      return { home, bin, file, writeRecipe, invoke, setup, plan };
    };

    it("plans installation and its verifier for an accepted missing recipe, but not disabled or CLI-only tools", () => {
      const test = fixture();
      try {
        const planned = test.plan();
        const installation = planned.items.find((item: SetupPlanItem) => item.kind === "recipe-install");
        expect(installation).toMatchObject({
          id: "recipe-install:cowsay",
          scope: "resource:tool:cowsay",
          dependsOn: ["tool-verify:npm"],
          detail: {
            arguments: ["install", "--global", "cowsay@1.6.0", "--ignore-scripts"],
            verifyExecutable: "cowsay",
            verifyArguments: ["--version"],
          },
        });
        expect(planned.items.find((item: SetupPlanItem) => item.id === "toolchain-verify").dependsOn)
          .toContain(installation.id);
        expect(planned.items.some((item: SetupPlanItem) => item.kind === "source-init")).toBe(false);
        expect(planned.items.some((item: SetupPlanItem) => item.id.includes("disabled-tool"))).toBe(false);
        expect(planned.exclusions).toEqual([]);

        rmSync(join(test.home, ".canonfig", "setup.json"));
        const cliOnly = test.plan("cli-only");
        expect(cliOnly.items.some((item: SetupPlanItem) =>
          item.kind === "recipe-install" || item.kind === "source-init")).toBe(false);
      } finally {
        rmSync(test.home, { recursive: true, force: true });
      }
    }, 60_000);

    it("preserves an executable already present instead of scheduling a reinstall", () => {
      const test = fixture();
      try {
        symlinkSync(process.execPath, join(test.bin, "cowsay"));
        const planned = test.plan();
        expect(planned.items.some((item: SetupPlanItem) => item.kind === "recipe-install")).toBe(false);
        expect(planned.evidence.some((entry: string) => entry.includes("installed and verified cowsay")))
          .toBe(false);
      } finally {
        rmSync(test.home, { recursive: true, force: true });
      }
    }, 60_000);

    it.each(["changed", "missing", "oversized"] as const)(
      "rejects %s authoring inputs before executing a planned recipe",
      (change) => {
        const test = fixture();
        try {
          const planned = test.plan();
          const before = test.setup(["status"]);
          if (change === "changed") test.writeRecipe("1.5.0");
          else if (change === "missing") rmSync(test.file);
          else if (change === "oversized") writeFileSync(test.file, " ".repeat(maxSetupDiscoveryFileBytes + 1));
          const rejected = test.invoke(["apply"]);
          expect(rejected.status, rejected.stderr || rejected.stdout).toBe(3);
          const status = test.setup(["status"]);
          expect(status.items).toEqual(before.items);
          expect(existsSync(join(test.home, "packages"))).toBe(false);

          test.writeRecipe("1.5.0");
          const replanned = test.plan();
          expect(replanned.planDigest).not.toBe(planned.planDigest);
        } finally {
          rmSync(test.home, { recursive: true, force: true });
        }
      },
      60_000,
    );
  },
);

describe.runIf(process.platform === "linux")("Source harness selection and import", () => {
  const projectRoot = resolve(import.meta.dirname, "..");
  const runtimeEntrypoint = resolve(projectRoot, "src/runtime/main.ts");
  const token = ["gh", "p_", "Zq7x".repeat(9)].join("");
  const write = (path: string, content: string, mode?: number) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    if (mode !== undefined) chmodSync(path, mode);
  };
  const fixture = () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-setup-harnesses-"));
    const bin = join(home, "bin");
    for (const name of ["claude", "codex", "agent"]) write(join(bin, name), "#!/bin/sh\nexit 0\n", 0o755);
    write(join(home, ".claude", "CLAUDE.md"), "Prefer small diffs.\n");
    write(join(home, ".claude", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy the service\n---\nRun the deploy script.\n");
    write(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "operator@example.invalid" },
      mcpServers: { github: { type: "stdio", command: "npx", args: ["-y", "server-github"], env: { GITHUB_TOKEN: token } } },
    }));
    write(join(home, ".claude", ".credentials.json"), JSON.stringify({ accessToken: token }), 0o000);
    write(join(home, ".codex", "auth.json"), JSON.stringify({ token }), 0o000);
    write(join(home, ".codex", "config.toml"), '[mcp_servers.docs]\nurl = "https://example.invalid/mcp"\n');
    const invoke = (arguments_: ReadonlyArray<string>) => spawnSync(
      process.execPath,
      ["--import", "tsx", runtimeEntrypoint, "setup", ...arguments_, "--json"],
      {
        cwd: projectRoot,
        encoding: "utf8",
        timeout: 120_000,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PATH: bin,
          XDG_CONFIG_HOME: join(home, ".config"),
          CODEX_HOME: "",
          CLAUDE_CONFIG_DIR: "",
          XDG_DATA_HOME: join(home, ".canonfig-credentials"),
          CANONFIG_LOG: "off",
        },
      },
    );
    const setup = (arguments_: ReadonlyArray<string>) => {
      const result = invoke(arguments_);
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(result.stdout).not.toContain(token);
      return JSON.parse(result.stdout).data;
    };
    const item = (plan: { readonly items: ReadonlyArray<SetupPlanItem> }, id: string) =>
      plan.items.find((entry) => entry.id === id);
    const imported = (plan: { readonly items: ReadonlyArray<SetupPlanItem> }) =>
      Schema.decodeUnknownSync(Schema.Struct({
        items: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
      }))(item(plan, "harness-import")?.detail).items;
    const cleanup = () => {
      chmodSync(join(home, ".claude", ".credentials.json"), 0o600);
      chmodSync(join(home, ".codex", "auth.json"), 0o600);
      rmSync(home, { recursive: true, force: true });
    };
    return { home, invoke, setup, item, imported, cleanup };
  };
  const filesBelow = (root: string): ReadonlyArray<string> =>
    readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? filesBelow(join(root, entry.name)) : [join(root, entry.name)]);

  it("plans and reloads more than 2,000 import offers and selected candidates", async () => {
    const test = fixture();
    const planPath = join(test.home, ".canonfig", "setup.json");
    const environment = (name: string) => name === "HOME" ? test.home : name === "PATH" ? join(test.home, "bin") : undefined;
    const run = <A, E>(effect: Effect.Effect<A, E, MachineState | Enrollment | StateRepository>) =>
      Effect.runPromise(effect.pipe(
        Effect.provide(EnrollmentLive),
        Effect.provide(stateRepositoryLayer(join(test.home, ".canonfig", "state.sqlite"))),
        Effect.provide(linuxMachineStateLayer({
          environment: [{ name: "HOME", value: test.home }, { name: "PATH", value: join(test.home, "bin") }],
          credentialDirectory: join(test.home, "credentials"),
        })),
      ));
    try {
      mkdirSync(dirname(planPath));
      for (let index = 0; index < 2_000; index++) {
        const name = `many-skill-${index}`;
        write(join(test.home, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${index}\n---\nUse ${name}.\n`);
      }
      const offered = await run(planSetup({
        roleText: "source", files: [], harnesses: ["claude-code"], imports: { kind: "offer" }, environment,
      }, planPath));
      expect(offered.imports?.offered).toHaveLength(2_003);
      expect(statSync(planPath).size).toBeGreaterThan(256 * 1024);
      expect((await run(setupStatus(planPath))).planDigest).toBe(offered.planDigest);

      const selected = await run(planSetup({
        roleText: "source", files: [], harnesses: ["claude-code"], imports: { kind: "all" }, environment,
      }, planPath));
      expect(test.imported(selected)).toHaveLength(2_003);
      expect(statSync(planPath).size).toBeLessThan(maxSetupPlanBytes);
      expect((await run(setupStatus(planPath))).planDigest).toBe(selected.planDigest);
    } finally {
      test.cleanup();
    }
  }, 60_000);

  it.each([
    { scenario: "within", filesPerSkill: 2, bytesPerFile: 16 },
    { scenario: "above", filesPerSkill: 32, bytesPerFile: 1024 * 1024 },
  ] as const)("validates two individually valid skills $scenario the batch content limit before writing", async ({ scenario, filesPerSkill, bytesPerFile }) => {
    const test = fixture();
    const folder = join(test.home, ".canonfig");
    const names = ["batch-a", "batch-b"];
    const payload = Buffer.alloc(bytesPerFile, 0xa5);
    const manifest = (name: string) => `---\nname: ${name}\ndescription: Batch import ${name}\n---\nUse ${name}.\n`;
    const environment = (name: string) => name === "HOME" ? test.home : undefined;
    const run = <A, E>(effect: Effect.Effect<A, E, MachineState | StateRepository>) =>
      Effect.runPromise(effect.pipe(
        Effect.provide(stateRepositoryLayer(join(test.home, "state.sqlite"))),
        Effect.provide(linuxMachineStateLayer({ environment: [{ name: "HOME", value: test.home }] })),
      ));
    try {
      for (const name of names) {
        const skill = join(test.home, ".claude", "skills", name);
        write(join(skill, "SKILL.md"), manifest(name));
        for (let index = 0; index < filesPerSkill; index++) {
          writeFileSync(join(skill, `resource-${index}.bin`), payload);
        }
      }
      const planned = await run(planSourceFolder({
        folder, environment, harnesses: ["claude-code"],
        imports: { kind: "some", requested: names.map((name) => `claude-code/skills/${name}`) },
      }));
      expect(test.imported(planned).map((entry) => entry.target)).toEqual(names.map((name) => `skills/${name}`));
      const item = test.item(planned, "harness-import");
      if (item === undefined) throw new Error("expected the planned harness import");
      if (scenario === "above") {
        const failure = await run(executeHarnessImport(item, environment).pipe(Effect.flip));
        expect(failure).toMatchObject({ _tag: "SetupError", category: "prerequisite" });
        expect(existsSync(folder)).toBe(false);
      } else {
        await run(executeHarnessImport(item, environment));
        for (const name of names) {
          const destination = join(folder, "skills", name);
          expect(readFileSync(join(destination, "SKILL.md"), "utf8")).toBe(manifest(name));
          for (let index = 0; index < filesPerSkill; index++) {
            expect(readFileSync(join(destination, `resource-${index}.bin`))).toEqual(payload);
          }
        }
      }
    } finally {
      test.cleanup();
    }
  }, 60_000);

  it("replanning a changed import review produces a new plan digest without changing executable items", () => {
    const test = fixture();
    try {
      const planned = test.setup(["plan", "--role", "source", "--harness", "claude-code"]);
      mkdirSync(join(test.home, ".claude", "skills", "unfinished"));
      const replanned = test.setup(["plan", "--role", "source", "--harness", "claude-code"]);
      expect(replanned).toMatchObject({
        role: planned.role, scope: planned.scope, intent: planned.intent,
        inventory: planned.inventory, items: planned.items,
        exclusions: planned.exclusions, discoveryInputs: planned.discoveryInputs,
      });
      expect(replanned.imports.skipped).toContainEqual({
        source: "claude-code", path: "~/.claude/skills/unfinished", reason: "Missing SKILL.md. Add a SKILL.md file with a name and description to import this skill.",
      });
      expect(replanned.planDigest).not.toBe(planned.planDigest);
      expect(test.setup(["status"]).planDigest).toBe(replanned.planDigest);
    } finally {
      test.cleanup();
    }
  }, 180_000);

  it("preselects installed harnesses, ignores a generic agent without ~/.cursor, and updates the plan digest when narrowed", () => {
    const test = fixture();
    try {
      const planned = test.setup(["plan", "--role", "source"]);
      expect(test.item(planned, "canonfig-folder")?.detail).toMatchObject({
        harnesses: withNodeHarnesses(["codex", "claude-code"]),
        detected: withNodeHarnesses(["codex", "claude-code"]),
      });
      expect(test.item(planned, "harness-import")).toBeUndefined();
      expect(planned.imports.request).toBe("offer");
      expect(planned.imports.offered).toContainEqual(expect.objectContaining({
        id: "claude-code/mcp/github",
        target: "canonfig.jsonc#mcp.github",
        secrets: ["env.GITHUB_TOKEN -> fromEnv GITHUB_TOKEN"],
      }));

      const narrowed = test.setup(["plan", "--role", "source", "--harness", "codex"]);
      expect(narrowed.planDigest).not.toBe(planned.planDigest);
      expect(test.item(narrowed, "canonfig-folder")?.detail).toMatchObject({ harnesses: ["codex"] });
      expect(test.setup(["status"])).toMatchObject({ phase: "planned", planDigest: narrowed.planDigest });

      mkdirSync(join(test.home, ".cursor"));
      const withCursor = test.setup(["plan", "--role", "source"]);
      expect(test.item(withCursor, "canonfig-folder")?.detail).toMatchObject({
        harnesses: withNodeHarnesses(["codex", "claude-code", "cursor"]),
      });
    } finally {
      test.cleanup();
    }
  }, 180_000);

  it("imports the chosen items with literal tokens as fromEnv references and never reads auth files", () => {
    const test = fixture();
    try {
      const planned = test.setup(["plan", "--role", "source", "--import", "claude-code"]);
      expect(test.imported(planned).map((entry) => entry.target).sort())
        .toEqual(["AGENTS.md", "canonfig.jsonc#mcp.github", "skills/deploy"]);
      const applied = test.setup(["apply"]);
      expect(applied.phase).toBe("applied");
      expect(applied.results.every((result: { readonly status: string }) => result.status === "completed")).toBe(true);

      const folder = join(test.home, ".canonfig");
      const config = parseJsonc(readFileSync(join(folder, "canonfig.jsonc"), "utf8"));
      expect(config.harnesses).toEqual(withNodeHarnesses(["codex", "claude-code"]));
      expect(config.profile).toEqual(scaffoldProfile(hostname()));
      expect(test.item(planned, "canonfig-folder")?.detail).toMatchObject({ profile: scaffoldProfile(hostname()) });
      expect(config.mcp.github).toEqual({
        transport: "stdio",
        command: "npx",
        args: ["-y", "server-github"],
        env: { GITHUB_TOKEN: { fromEnv: "GITHUB_TOKEN" } },
      });
      expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe("Prefer small diffs.\n");
      expect(readFileSync(join(folder, "skills", "deploy", "SKILL.md"), "utf8")).toContain("name: deploy");
      for (const file of filesBelow(folder)) expect(readFileSync(file, "latin1"), file).not.toContain(token);
      expect(statSync(join(test.home, ".codex", "auth.json")).mode & 0o777).toBe(0);
      expect(statSync(join(test.home, ".claude", ".credentials.json")).mode & 0o777).toBe(0);
      expect(JSON.parse(readFileSync(join(test.home, ".claude.json"), "utf8")).mcpServers.github.env.GITHUB_TOKEN).toBe(token);
    } finally {
      test.cleanup();
    }
  }, 180_000);

  it("lists name collisions until one item is named, and reads nothing under --no-import", () => {
    const test = fixture();
    try {
      write(join(test.home, ".agents", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Another deploy\n---\nDifferent.\n");
      const all = test.setup(["plan", "--role", "source", "--import-all"]);
      expect(all.imports.collisions).toContainEqual(expect.objectContaining({ kind: "candidates", target: "skills/deploy" }));
      const allTargets = test.imported(all).map((entry) => entry.target);
      expect(allTargets).not.toContain("skills/deploy");

      const named = test.setup(["plan", "--role", "source", "--import", "claude-code/skills/deploy"]);
      expect(test.imported(named).map((entry) => entry.id)).toEqual(["claude-code/skills/deploy"]);

      const declined = test.setup(["plan", "--role", "source", "--no-import"]);
      expect(declined.imports).toEqual({ request: "none", offered: [], present: [], skipped: [], collisions: [] });
      expect(test.item(declined, "harness-import")).toBeUndefined();

      rmSync(join(test.home, ".canonfig", "setup.json"));
      const follower = test.invoke(["plan", "--role", "follower", "--harness", "codex"]);
      expect(follower.status, follower.stderr || follower.stdout).toBe(2);
      expect(follower.stderr).toContain("apply only to a full Source setup");
    } finally {
      test.cleanup();
    }
  }, 180_000);
});

describe("scaffoldProfile", () => {
  it("slugs the hostname into a ProfileId and falls back to workstation", () => {
    expect(scaffoldProfile("Mac-Book Pro.local")).toEqual({ id: "mac-book-pro.local", name: "Mac-Book Pro.local" });
    expect(scaffoldProfile("--box_1--")).toEqual({ id: "box_1", name: "--box_1--" });
    expect(scaffoldProfile("")).toEqual({ id: "workstation", name: "workstation" });
    expect(scaffoldProfile("üï")).toEqual({ id: "workstation", name: "workstation" });
  });
});
