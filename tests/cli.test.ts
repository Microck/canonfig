import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  evaluateCli,
  runCliWithCommands,
  type CliCommandHandlers,
  type CliIo,
} from "../src/cli/cli.ts";
import { issueReportingPath } from "../src/runtime/issue-reporting-preference.ts";
import { programVersion } from "../src/cli/help.ts";
import {
  CliExitCode,
  type CliFailureCategory,
} from "../src/cli/exit-codes.ts";
import type { FollowerCommandsService } from "../src/cli/follower-commands.ts";
import {
  renderCliResult,
} from "../src/cli/render.ts";
import {
  CliCommandFailure,
  type CliPayload,
  type SourceCommandsService,
} from "../src/cli/source-commands.ts";
import type { SetupCommandsService } from "../src/cli/setup-commands.ts";
import { clientReviewSteps, plannedFileChanges } from "../src/synchronization/client-review.ts";
import { PlannedAction } from "../src/domain/synchronization.ts";

interface Invocation {
  readonly route: string;
  readonly input?: CliPayload | undefined;
}

const invitation = Buffer.from(JSON.stringify({
  code: "invitation-code",
  nonce: "invitation-nonce",
  endpoint: "https://127.0.0.1:17342",
  sourceFingerprint: "source-fingerprint",
  tlsFingerprint: "tls-fingerprint",
  groups: ["developers"],
  expiresAt: "2026-08-16T00:00:00.000Z",
})).toString("base64url");

const recordingCommands = (
  invocations: Array<Invocation>,
  failure?: CliFailureCategory,
  synchronize?: FollowerCommandsService["synchronize"],
): CliCommandHandlers => {
  const invoke = (
    route: string,
    input?: CliPayload,
  ): Effect.Effect<CliPayload, CliCommandFailure> => {
    invocations.push(input === undefined ? { route } : { route, input });
    return failure === undefined
      ? Effect.succeed({ route })
      : Effect.fail(new CliCommandFailure({
        category: failure,
        message: `${failure} failure`,
        details: { credential: "must-not-leak" },
      }));
  };
  const source: SourceCommandsService = {
    initialize: () => invoke("source.init"),
    fleetStatus: () => invoke("source.update.status"),
    startFleetUpdate: (input) => invoke("source.update", input),
    stopFleetUpdate: (apply) => invoke("source.update.stop", { apply }),
    scan: (input) => invoke("source.scan", input),
    updateTools: (input) => invoke("tools", input).pipe(Effect.as({ digest: null, applied: input.apply, recipes: [] })),
    importSkill: (file, reviewedDigest) => invoke("source.import-skill", { file, reviewedDigest }),
    preview: () => invoke("source.preview"),
    publish: (input) => invoke("source.publish", input),
    serve: (input) => invoke("source.serve", input),
    installService: (input) => invoke("source.service.install", input),
    serviceStatus: () => invoke("source.service.status"),
    removeService: () => invoke("source.service.remove"),
    invite: (input) => invoke("source.invite", input),
    revoke: (input) => invoke("source.revoke", input),
    listProfiles: () => invoke("profile.list"),
    inspectProfile: (input) => invoke("profile.show", input),
  };
  const follower: FollowerCommandsService = {
    history: (input) => invoke(`history.${input.action}`, input),
    enroll: (input) => invoke("follower.enroll", input),
    unenroll: () => invoke("follower.unenroll"),
    synchronize: synchronize ?? ((input) => invoke("sync", input)),
    restore: (input) => invoke("restore", input),
    backup: (request) => invoke("backup", request),
    exportArchive: (input) => invoke("export", input),
    importArchive: (input) => invoke("import", input),
    harnesses: (input) => invoke("harnesses", input),
    shield: (input) => invoke("shield", input),
    localSkill: (name, output) => invoke(output ? "local.skills.export" : "local.skills.compare", { name, output }),
    localPreservation: (input) => invoke("local.preservation", input),
    status: (input) => invoke("status", input),
    setAgentPolicy: (input) => invoke("agent.policy.set", input),
    getAgentPolicy: () => invoke("agent.policy.get"),
    setAgentHarness: (input) => invoke("agent.harness.set", input),
    getAgentHarness: () => invoke("agent.harness.get"),
    setSchedule: (input) => invoke("schedule.set", input),
    scheduleStatus: () => invoke("schedule.status"),
    runSchedule: (input) => invoke("schedule.run", input),
    removeSchedule: () => invoke("schedule.remove"),
    watch: () => invoke("watch"),
    watchStatus: () => invoke("watch.status"),
    enableWatch: () => invoke("watch.enable"),
    disableWatch: () => invoke("watch.disable"),
    doctor: () => invoke("doctor"),
    configureTunnel: (input) => invoke("tunnel.configure", input),
    tunnelStatus: () => invoke("tunnel.status"),
    removeTunnel: () => invoke("tunnel.remove"),
  };
  const setup: SetupCommandsService = {
    plan: (input) => invoke("setup.plan", input),
    apply: () => invoke("setup.apply"),
    status: () => invoke("setup.status"),
  };
  return { source, follower, setup };
};

const execute = async (
  arguments_: ReadonlyArray<string>,
  failure?: CliFailureCategory,
  synchronize?: FollowerCommandsService["synchronize"],
) => {
  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const exitCodes: Array<number> = [];
  const invocations: Array<Invocation> = [];
  const io: CliIo = {
    writeStdout: (text) => stdout.push(text),
    writeStderr: (text) => stderr.push(text),
    setExitCode: (code) => exitCodes.push(code),
  };
  await Effect.runPromise(
    runCliWithCommands(arguments_, io, recordingCommands(invocations, failure, synchronize)),
  );
  return {
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    exitCode: exitCodes.at(-1),
    invocations,
  };
};

describe("typed CLI command boundary", () => {
  it("preserves child flags after the Shield separator", () => {
    const argv = ["agent", "--help", "--version", "--json", "--no-input"];
    expect(evaluateCli(["shield", "run", "--", ...argv])).toMatchObject({
      _tag: "Command", format: "human", command: { _tag: "Shield", input: { action: "run", argv } },
    });
  });

  it("names local changes by the item they change", () => {
    expect(evaluateCli(["local", "changes"])).toMatchObject({ command: { _tag: "Shield", input: { action: "changes" } } });
    expect(evaluateCli(["local", "changes", "keep", "skills/review"])).toMatchObject({
      command: { _tag: "Shield", input: { action: "decide-change", decision: "keep", item: "skills/review" } },
    });
    for (const path of ["~/.claude/agents/reviewer.md", "/home/me/.claude/CLAUDE.md", "C:\\Users\\me\\.claude\\CLAUDE.md"]) {
      expect(evaluateCli(["local", "changes", "drop", path])).toMatchObject({ command: { _tag: "Shield", input: { action: "drop-held", path } } });
      expect(evaluateCli(["local", "changes", "keep", path])).not.toMatchObject({ _tag: "Command" });
    }
    for (const item of ["../escape", "skills/a/b", "rules/x"]) {
      expect(evaluateCli(["local", "changes", "drop", item])).not.toMatchObject({ _tag: "Command" });
    }
  });

  it.each([
    [["source", "init"], "source.init"],
    [["source", "scan"], "source.scan"],
    [["source", "scan", "--write"], "source.scan"],
    [["tools", "check"], "tools"],
    [["tools", "update", "--name", "gh", "--apply"], "tools"],
    [["source", "import-skill", "one.json"], "source.import-skill"],
    [["local", "skills", "export", "review", "--output", "one.json"], "local.skills.export"],
    [["local", "skills", "compare", "review"], "local.skills.compare"],
    [["source", "preview"], "source.preview"],
    [["source", "publish", "--reviewer", "operator"], "source.publish"],
    [["source", "serve"], "source.serve"],
    [[
      "source",
      "invite",
      "--endpoint",
      "https://127.0.0.1:17342",
      "--group",
      "developers",
      "--output",
      "/tmp/canonfig-invite",
    ], "source.invite"],
    [["source", "revoke", "follower-one"], "source.revoke"],
    [["follower", "enroll", invitation, "--name", "workstation"], "follower.enroll"],
    [["sync", "--plan"], "sync"],
    [["sync", "--apply"], "sync"],
    [["status", "--follower", "follower-one"], "status"],
    [["doctor"], "doctor"],
    [["profile", "list"], "profile.list"],
    [["profile", "show", "revision-one"], "profile.show"],
    [["agent", "policy"], "agent.policy.get"],
    [["agent", "policy", "agent-propose"], "agent.policy.set"],
    [["agent", "harness"], "agent.harness.get"],
    [[
      "agent",
      "harness",
      "codex",
      "--executable",
      "/opt/codex",
      "--bind-secret",
      "MCP_TOKEN=shared-mcp-token",
      "--allow-path",
      "/tmp/canonfig",
      "--allow-leaf-executable",
      "npm",
      "--allow-origin",
      "https://registry.npmjs.org",
    ], "agent.harness.set"],
    [[
      "tunnel",
      "configure",
      "--invitation",
      "/tmp/canonfig-invite",
      "--ssh-host",
      "source.example",
      "--ssh-user",
      "operator",
      "--ssh-host-key-file",
      "/tmp/source-host-key.pub",
    ], "tunnel.configure"],
    [["tunnel", "status"], "tunnel.status"],
    [["tunnel", "remove"], "tunnel.remove"],
    [["source", "service", "install", "--port", "17400"], "source.service.install"],
    [["source", "service", "status"], "source.service.status"],
    [["source", "service", "remove"], "source.service.remove"],
    [[
      "setup",
      "plan",
      "--role",
      "source",
      "--file",
      "AGENTS.md",
      "--intent",
      "prepare source",
    ], "setup.plan"],
    [["setup", "apply"], "setup.apply"],
    [["setup", "status"], "setup.status"],
    [["schedule", "set", "daily@00:00"], "schedule.set"],
    [["schedule", "set", "weekly:Mon@12:30"], "schedule.set"],
    [["schedule", "set", "--default"], "schedule.set"],
    [["schedule", "status"], "schedule.status"],
    [["schedule", "run"], "schedule.run"],
    [["schedule", "run", "--timeout-ms", "600000"], "schedule.run"],
    [["schedule", "remove"], "schedule.remove"],
    [["watch"], "watch"],
    [["watch", "enable"], "watch.enable"],
    [["watch", "status"], "watch.status"],
    [["watch", "disable"], "watch.disable"],
  ] as const)("routes %j through %s", async (arguments_, expectedRoute) => {
    const result = await execute([...arguments_, "--json"]);
    expect(result.exitCode).toBe(CliExitCode.success);
    expect(result.stderr).toBe("");
    expect(result.invocations).toHaveLength(1);
    expect(result.invocations[0]?.route).toBe(expectedRoute);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: "canonfig.cli/v1",
      status: "success",
      exitCode: 0,
    });
  });

  it("routes setup plan scope through to the service input", async () => {
    const scoped = await execute(["setup", "plan", "--role", "source", "--scope", "cli-only", "--json"]);
    expect(scoped.invocations).toEqual([{
      route: "setup.plan",
      input: { role: "source", scope: "cli-only", files: [], intent: undefined, imports: { kind: "offer" } },
    }]);
    const byDefault = await execute(["setup", "plan", "--role", "follower", "--json"]);
    expect(byDefault.invocations).toEqual([{
      route: "setup.plan",
      input: { role: "follower", scope: "full", files: [], intent: undefined, imports: { kind: "offer" } },
    }]);
  });

  it("routes Source harness selection and import choices to setup plan", async () => {
    const chosen = await execute([
      "setup", "plan", "--role", "source", "--harness", "codex", "--harness", "claude-code",
      "--import", "claude-code", "--import", "codex/mcp/github", "--json",
    ]);
    expect(chosen.invocations[0]?.input).toMatchObject({
      harnesses: ["codex", "claude-code"],
      imports: { kind: "some", requested: ["claude-code", "codex/mcp/github"] },
    });
    const all = await execute(["setup", "plan", "--role", "source", "--import-all", "--json"]);
    expect(all.invocations[0]?.input).toMatchObject({ imports: { kind: "all" } });
    const none = await execute(["setup", "plan", "--role", "source", "--no-import", "--json"]);
    expect(none.invocations[0]?.input).toMatchObject({ imports: { kind: "none" } });
    const both = await execute(["setup", "plan", "--role", "source", "--import-all", "--no-import", "--json"]);
    expect(both.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(both.invocations).toEqual([]);
  });

  it("routes harnesses with an optional include or exclude of a known harness", async () => {
    const listed = await execute(["harnesses", "--json"]);
    expect(listed.invocations).toEqual([{ route: "harnesses", input: {} }]);
    const excluded = await execute(["harnesses", "exclude", "cursor", "--json"]);
    expect(excluded.invocations).toEqual([{ route: "harnesses", input: { change: { action: "exclude", harness: "cursor" } } }]);
    expect(JSON.parse(excluded.stdout).command).toBe("harnesses.exclude");
    const unknown = await execute(["harnesses", "include", "notepad", "--json"]);
    expect(unknown.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(unknown.invocations).toEqual([]);
  });

  it("routes machine-local preservation commands and rejects invalid skill names", async () => {
    for (const args of [["local", "skills", "list"], ["local", "mcp", "status"]]) {
      expect((await execute([...args, "--json"])).invocations).toEqual([{ route: "local.preservation" }]);
    }
    for (const action of ["add", "remove"]) {
      expect((await execute(["local", "skills", action, "deploy", "--json"])).invocations).toEqual([
        { route: "local.preservation", input: { action, skill: "deploy" } },
      ]);
    }
    for (const action of ["preserve", "project"]) {
      expect((await execute(["local", "mcp", action, "--json"])).invocations).toEqual([
        { route: "local.preservation", input: { preserveMcp: action === "preserve" } },
      ]);
    }
    for (const name of ["../deploy", "UPPER", "-deploy", "two words"]) {
      const refused = await execute(["local", "skills", "add", name, "--json"]);
      expect(refused.exitCode).toBe(CliExitCode.usageOrConfiguration);
      expect(refused.invocations).toEqual([]);
    }
  });

  it("decodes symbolic secret bindings into harness configuration", async () => {
    const result = await execute([
      "agent",
      "harness",
      "codex",
      "--executable",
      "/opt/codex",
      "--bind-secret",
      "MCP_TOKEN=shared-mcp-token",
      "--json",
    ]);

    expect(result.exitCode).toBe(CliExitCode.success);
    expect(result.invocations).toEqual([{
      route: "agent.harness.set",
      input: expect.objectContaining({
        secretBindings: [{
          name: "MCP_TOKEN",
          secret: "shared-mcp-token",
        }],
      }),
    }]);
  });

  it("passes a built-in model and a custom harness command line through unchanged", async () => {
    const builtIn = await execute(["agent", "harness", "claude", "--executable", "/opt/claude", "--model", "opus"]);
    expect(builtIn.invocations[0]?.input).toMatchObject({ kind: "claude", model: "opus", arguments: undefined });

    // Flag-shaped values, `--json` included, belong to the custom command, not to Canonfig.
    const custom = await execute([
      "agent", "harness", "custom", "--executable", "/opt/my-agent",
      "--argument", "run", "--argument", "--json", "--argument", "--model=local",
    ]);
    expect(custom.exitCode).toBe(CliExitCode.success);
    expect(custom.invocations[0]?.input).toMatchObject({
      kind: "custom",
      executable: "/opt/my-agent",
      arguments: ["run", "--json", "--model=local"],
      model: undefined,
    });
  });

  it("decodes schedule, identifiers, and enrollment invitation before dispatch", async () => {
    const schedule = await execute([
      "schedule",
      "set",
      "weekly:Fri,Mon,Fri@23:15",
      "--timezone",
      "Europe/Paris",
      "--executable",
      "/opt/canonfig",
    ]);
    expect(schedule.invocations[0]?.input).toEqual({
      schedule: {
        kind: "weekly",
        weekdays: ["Mon", "Fri"],
        localTime: "23:15",
        timezone: "Europe/Paris",
      },
      executable: "/opt/canonfig",
    });

    const enrollment = await execute(["follower", "enroll", invitation, "--name", "laptop"]);
    expect(enrollment.invocations[0]?.input).toMatchObject({
      followerName: "laptop",
      invitation: {
        code: "invitation-code",
        groups: ["developers"],
      },
    });

    const harness = await execute([
      "agent",
      "harness",
      "claude",
      "--executable",
      "/opt/claude",
      "--allow-path",
      "/home/operator",
      "--allow-leaf-executable",
      "npm",
      "--allow-origin",
      "https://registry.npmjs.org",
      "--allow-capability",
      "restart",
      "--maximum-input-bytes",
      "4096",
    ]);
    expect(harness.invocations[0]?.input).toEqual({
      kind: "claude",
      executable: "/opt/claude",
      maximumInputBytes: 4096,
      secretBindings: [],
      allowedPaths: ["/home/operator"],
      allowedExecutables: ["npm"],
      executableAuthorizations: [{ executable: "npm", behavior: "leaf" }],
      allowedOrigins: ["https://registry.npmjs.org"],
      allowedCapabilities: ["restart"],
    });
  });

  it("carries the publish reviewer and the scan write switch, and rejects removed authoring options", async () => {
    const published = await execute(["source", "publish", "--reviewer", "operator"]);
    expect(published.invocations[0]?.input).toEqual({ reviewer: "operator" });
    const scanned = await execute(["source", "scan"]);
    expect(scanned.invocations[0]?.input).toEqual({ write: false });
    const written = await execute(["source", "scan", "--write"]);
    expect(written.invocations[0]?.input).toEqual({ write: true });
    // Publication reads ~/.canonfig/ and nothing else.
    for (const removed of [["--profile-file", "profile.jsonc"], ["--proposal", "proposal.json"], ["--allow-empty"]]) {
      const result = await execute(["source", "publish", ...removed, "--reviewer", "operator"]);
      expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
      expect(result.stderr).toContain(`Unknown option: ${removed[0]}`);
      expect(result.invocations).toEqual([]);
    }
  });

  it("emits a CLI envelope for a usage error when --json is requested", async () => {
    // Every post-parse failure was already an envelope; parse failures printed
    // two human lines whatever the output mode, so a program driving Canonfig
    // with --json got unparseable text for the whole class.
    const result = await execute(["sync", "--plan", "--apply", "--json"]);
    expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      schema: "canonfig.cli/v1",
      command: "usage",
      status: "error",
      exitCode: CliExitCode.usageOrConfiguration,
      category: "usage-or-configuration",
      message: "--plan and --apply are mutually exclusive",
      next: [{ actor: "agent", command: "canonfig --help", why: "Find the right command and options.", mutates: false }],
    });
  });

  it("keeps the help hint out of the envelope but in human output", async () => {
    const human = await execute(["sync", "--plan", "--apply"]);
    expect(human.stderr).toBe(
      "--plan and --apply are mutually exclusive\nRun 'canonfig --help' for usage.\n",
    );
  });

  it("reports a bare option list as a missing command", async () => {
    // `canonfig --json` used to produce the empty message `Unknown argument: `.
    const result = await execute(["--json"]);
    expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(JSON.parse(result.stderr)).toMatchObject({
      command: "usage",
      status: "error",
      message: "Missing command",
    });
  });

  it("blames a stray argument rather than the command that received it", async () => {
    // These reported `Unknown schedule command: status`, naming the action as
    // unknown when the problem was the extra argument.
    for (
      const arguments_ of [
        ["schedule", "status", "extra"],
        ["schedule", "remove", "extra"],
      ]
    ) {
      const result = await execute(arguments_);
      expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
      expect(result.stderr).toContain(
        `canonfig schedule ${arguments_[1]} accepts no arguments`,
      );
      expect(result.stderr).not.toContain("Unknown schedule command");
    }
  });

  it("reports an unknown option as an unknown option", async () => {
    for (
      const arguments_ of [
        ["schedule", "status", "--executable", "/x"],
        ["agent", "policy", "--unknown"],
      ]
    ) {
      const result = await execute(arguments_);
      expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
      expect(result.stderr).toContain("Unknown option:");
    }
  });

  it("routes --replace through to enrollment", async () => {
    const result = await execute(["follower", "enroll", invitation, "--name", "laptop", "--replace", "--json"]);
    expect(result.exitCode).toBe(CliExitCode.success);
    expect(result.invocations[0]?.input).toMatchObject({
      followerName: "laptop",
      replace: true,
    });
  });

  it("defaults --replace to false", async () => {
    const result = await execute(["follower", "enroll", invitation, "--name", "laptop", "--json"]);
    expect(result.invocations[0]?.input).toMatchObject({ replace: false });
  });

  it("rejects --profile at enrollment, since a Source publishes one profile", async () => {
    const result = await execute(["follower", "enroll", invitation, "--name", "laptop", "--profile", "workstation"]);
    expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(result.stderr).toContain("Unknown option: --profile");
    expect(result.invocations).toEqual([]);
  });

  it("requires invitation and SSH options for tunnel configure", async () => {
    const result = await execute(["tunnel", "configure", "--ssh-host", "source.example"]);
    expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(result.invocations).toEqual([]);
    expect(result.stderr).toContain("--invitation");
  });

  it("reports the exit code it set, so source serve can wait only on success", async () => {
    // `source serve` keeps the process alive; main.ts decides that from this
    // result, because runCli turns every failure into an exit code rather than
    // into a failed effect.
    const succeeded = await Effect.runPromise(
      runCliWithCommands(["source", "serve"], {
        writeStdout: () => {},
        writeStderr: () => {},
        setExitCode: () => {},
      }, recordingCommands([])),
    );
    expect(succeeded).toBe(CliExitCode.success);
    const failed = await Effect.runPromise(
      runCliWithCommands(["source", "serve"], {
        writeStdout: () => {},
        writeStderr: () => {},
        setExitCode: () => {},
      }, recordingCommands([], "transport")),
    );
    expect(failed).toBe(CliExitCode.transport);
  });

  it("rejects malformed and ambiguous inputs before selecting a service", async () => {
    for (const arguments_ of [
      ["sync", "--plan", "--apply"],
      ["source", "revoke", "not valid"],
      ["follower", "enroll", "not-base64", "--name", "host"],
      ["schedule", "set", "weekly:Funday@99:00"],
      ["schedule", "set", "--default", "daily@04:00"],
      ["schedule", "set", "--default", "--timezone", "Europe/Paris"],
      ["source", "invite", "--endpoint", "http://example.test"],
      ["agent", "harness", "unsupported", "--executable", "agent"],
      ["agent", "harness", "gemini", "--executable", "gemini"],
      ["agent", "harness", "custom", "--executable", "agent", "--model", "opus"],
      ["agent", "harness", "codex", "--executable", "codex", "--argument", "--yolo"],
      ["agent", "harness", "claude", "--executable", "claude", "--model", "two words"],
      [
        "agent",
        "harness",
        "codex",
        "--executable",
        "codex",
        "--allow-origin",
        "https://example.test/path",
      ],
      ["legacy-source", "init"],
    ]) {
      const result = await execute(arguments_);
      expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
      expect(result.invocations).toEqual([]);
      expect(result.stderr).toContain("Run 'canonfig --help' for usage.");
    }
  });


  it("rejects classifying a nested-command launcher as bounded at parse time", async () => {
    for (const launcher of ["xargs", "find", "awk", "perl", "make", "npx"]) {
      const result = await execute([
        "agent",
        "harness",
        "codex",
        "--executable",
        "/opt/codex",
        "--allow-path",
        "/home/operator",
        "--allow-leaf-executable",
        launcher,
      ]);
      expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
      expect(result.invocations).toEqual([]);
      expect(result.stderr).toContain("nested commands");
    }
  });

  it("rejects the removed script-interpreter authorization option", async () => {
    const result = await execute([
      "agent",
      "harness",
      "codex",
      "--executable",
      "/opt/codex",
      "--allow-path",
      "/home/operator",
      "--allow-leaf-executable",
      "npm",
      "--allow-script-interpreter",
      "/usr/bin/node",
    ]);
    expect(result.exitCode).toBe(CliExitCode.usageOrConfiguration);
    expect(result.invocations).toEqual([]);
    expect(result.stderr).toContain("Unknown option: --allow-script-interpreter");
  });
});

describe("CLI rendering and exit semantics", () => {
  it.each(["setup.apply", "setup.status"])("shows redacted failure evidence in %s", (command) => {
    const item = { id: "tool-verify:pnpm", status: "failed", evidence: "pnpm failed: token=fixture-secret; configure the installer binding" };
    const data = command === "setup.apply" ? { items: [{ id: item.id, optional: true }], records: [item] }
      : { items: [item] };
    const result = { command, message: "setup completed", exitCode: CliExitCode.success, data };
    for (const format of ["human", "json"] as const) {
      const rendered = renderCliResult(result, format, ["fixture-secret"]);
      expect(rendered).toContain("pnpm failed");
      expect(rendered).toContain("configure the installer binding");
      expect(rendered).not.toContain("fixture-secret");
      expect(rendered).toContain("[REDACTED]");
    }
  });

  it("renders human summaries and stable JSON envelopes", async () => {
    const human = await execute(["profile", "list"]);
    expect(human.stdout).toBe("profile.list completed\nroute: profile.list\n");
    const machine = await execute(["profile", "list", "--json"]);
    expect(machine.stdout).toBe(
      "{\"schema\":\"canonfig.cli/v1\",\"command\":\"profile.list\",\"status\":\"success\",\"exitCode\":0,\"message\":\"profile.list completed\",\"data\":{\"route\":\"profile.list\"}}\n",
    );
  });

  it("ends a human failure with its exit code and category, without raw JSON", async () => {
    const result = await execute(["doctor"], "transport");
    expect(result.stderr).toBe(
      "transport failure\ncredential: [REDACTED]\n\nNext steps:\n  canonfig status (See the last sync. The probes in this result name what failed.)\nexit 6: transport\n",
    );
  });

  it("formats structured import review as CLI guidance without changing the wire data", () => {
    const data = {
      role: "source", items: [{ id: "canonfig-folder", kind: "folder-scaffold", detail: { folder: "~/.canonfig" } }],
      exclusions: [], decisions: ["harness import offered: 2 item(s), none chosen"],
      imports: {
        request: "offer",
        skipped: [{ source: "codex", path: "~/.agents/skills/unfinished", reason: "has no SKILL.md" }],
        collisions: [{ kind: "candidates", target: "AGENTS.md", candidates: [
          { id: "claude-code/instructions/AGENTS.md" }, { id: "codex/instructions/AGENTS.md" },
        ] }, { kind: "folder", target: "skills/held", candidates: [{ id: "codex/skills/held" }] }],
      },
    };
    const result = { command: "setup.plan", message: "setup.plan completed", exitCode: CliExitCode.success, data };
    const human = renderCliResult(result, "human");
    expect(human).toContain("import skipped: ~/.agents/skills/unfinished: has no SKILL.md");
    expect(human).toContain("import collision: AGENTS.md differs between claude-code/instructions/AGENTS.md, codex/instructions/AGENTS.md; choose one with --import <id>");
    expect(human).toContain("import collision: skills/held already exists in ~/.canonfig with different content (codex/skills/held); edit or remove it there to import");
    expect(human).toContain("choose with --import <harness|id> or --import-all");
    expect(renderCliResult(result, "json")).not.toContain("import collision:");
  });

  it("summarizes a sync plan as actions and the next command", () => {
    const rendered = renderCliResult({
      command: "sync.plan",
      message: "sync.plan completed",
      exitCode: CliExitCode.success,
      data: {
        mode: "plan",
        planDigest: "a".repeat(64),
        revision: "workstation:abc",
        downloadedBlobs: 1,
        reusedBlobs: 0,
        agentResolutions: [],
        plan: {
          encoded: "{\"actions\":[]}",
          agentTasks: [],
          actions: [{
            id: "action:codex:0:write-config",
            kind: "write-config",
            resource: "codex",
            before: [],
            detail: {
              kind: "write-config",
              target: "~/.codex/config.toml",
              keys: ["model"],
              retains: ["mcp_servers.old"],
              retentionNotice: "mcp_servers.old stays because ownership narrowed",
            },
          }],
        },
      },
    }, "human");
    expect(rendered).toContain("write-config");
    expect(rendered).toContain("~/.codex/config.toml  keys: model");
    expect(rendered).toMatch(/\n {6}retains: mcp_servers\.old\n {6}mcp_servers\.old stays because ownership narrowed\n/u);
    expect(rendered).toContain(`canonfig sync --apply --expect-plan ${"a".repeat(64)}`);
    expect(rendered).not.toContain("encoded");
    expect(rendered).not.toContain("{");
  });

  it("emits the recorded human instruction instead of recommending a blocked apply", () => {
    const rendered = renderCliResult({
      command: "sync.plan", message: "Synchronization plan", exitCode: CliExitCode.success,
      data: { planDigest: "a".repeat(64), plan: { actions: [
        { kind: "human-action", detail: { kind: "human-action", instructions: "Sign in to GitHub.", reason: "The tool is signed out." } },
      ] } },
    }, "json");
    expect(JSON.parse(rendered).next).toMatchInlineSnapshot(`
      [
        {
          "actor": "human",
          "instructions": "Sign in to GitHub.",
          "why": "The tool is signed out.",
        },
      ]
    `);
  });

  it("shows which newer tool version an at-least pin keeps", () => {
    const notice = 'Keeps @openai/codex 0.172.0, which is newer than the pinned 0.167.1 (versionPolicy "at-least"). Set versionPolicy to "exact" to install 0.167.1 instead.';
    const rendered = renderCliResult({
      command: "sync.plan",
      message: "sync.plan completed",
      exitCode: CliExitCode.success,
      data: {
        mode: "plan",
        revision: "workstation:abc",
        agentResolutions: [],
        plan: {
          encoded: "{\"actions\":[]}",
          agentTasks: [],
          actions: [{
            id: "action:tools:codex:0:no-op",
            kind: "no-op",
            resource: "tools:codex",
            before: [],
            detail: { kind: "no-op", versionNotice: notice },
          }],
        },
      },
    }, "human");
    expect(rendered).toMatch(/\n {2}no-op +tools:codex\n/u);
    expect(rendered).toContain("Keeps @openai/codex 0.172.0, which is newer than the pinned 0.167.1");
  });

  it("says why a planned human-action blocks its resource and what to do", () => {
    const rendered = renderCliResult({
      command: "sync.plan",
      message: "sync.plan completed",
      exitCode: CliExitCode.success,
      data: {
        mode: "plan",
        revision: "workstation:abc",
        plan: {
          agentTasks: [],
          actions: [{
            id: "action:antigravity:0:human-action",
            kind: "human-action",
            resource: "antigravity",
            before: [],
            detail: {
              kind: "human-action",
              reason: "~/.agents/mcp_config.json is not valid JSON: expected a property name at line 2 column 10",
              instructions: "Fix ~/.agents/mcp_config.json, then run synchronization again.",
            },
          }],
        },
      },
    }, "human");
    expect(rendered).toMatch(
      /human-action +antigravity\n {6}~\/\.agents\/mcp_config\.json is not valid JSON: expected a property name at line 2 column 10\n {6}Fix ~\/\.agents\/mcp_config\.json, then run synchronization again\.\n/u,
    );
  });

  it("shows a plan's installer warning in full, command included", () => {
    const command = `canonfig installer set npm --executable "C:\\Program Files\\nodejs\\node.exe" --arg "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js"`;
    const warning = `installer npm: No installer binding is set for npm, and PATH resolves it to the Windows command shim C:\\Program Files\\nodejs\\npm.cmd, which cannot run without a shell. Bind npm to Node and its own entrypoint instead, then retry:\n${command}`;
    const rendered = renderCliResult({
      command: "sync.plan",
      message: "sync.plan completed",
      exitCode: CliExitCode.success,
      data: {
        mode: "plan",
        plan: { actions: [{ kind: "install-tool", resource: "cli", detail: { kind: "install-tool", toolId: "cli", method: "npm" } }] },
        warnings: [warning],
      },
    }, "human");
    expect(rendered).toContain(`warnings:\n  - ${warning.split("\n")[0]}\n    ${command}\n`);
    expect(rendered).not.toContain("details shortened");
  });

  // Converged means client files were written, not loaded by Codex or Antigravity.
  // Canonfig trusts the hooks.json it projects itself, so only config.toml hooks need review.
  it("names client checks only for changed hooks and MCP servers", () => {
    const actions = Schema.decodeUnknownSync(Schema.Array(PlannedAction))([
      { kind: "write-file", target: "/home/u/.codex/hooks.json", digest: "d".repeat(64), textTransition: { kind: "whole-file" } },
      { kind: "write-config", target: "/home/u/.codex/config.toml", keys: ["hooks.Stop"] },
      { kind: "write-config", target: "/home/u/.agents/mcp_config.json", keys: ["mcpServers.docs"] },
      { kind: "write-config", target: "/home/u/.agents/mcp_config.json", keys: ["mcpServers.more"] },
      { kind: "write-config", target: "/home/u/.agents/mcp_config.json", keys: ["theme"] },
      { kind: "write-config", target: "/home/u/.codex/config.toml", keys: ["model"] },
    ].map((detail, index) => ({
      id: `action-${String(index)}`, resource: "client", kind: detail.kind, detail, before: [],
    })));
    const steps = clientReviewSteps(plannedFileChanges(actions));
    expect(steps.map((step) => [step.client, step.target])).toEqual([
      ["codex", "/home/u/.codex/config.toml"],
      ["antigravity", "/home/u/.agents/mcp_config.json"],
    ]);
    const rendered = renderCliResult({
      command: "sync.apply",
      message: "sync.apply completed",
      exitCode: CliExitCode.success,
      data: { mode: "apply", outcome: { outcome: "Converged" }, clientSteps: steps.map((step) => ({ ...step })) },
    }, "human");
    expect(rendered).toContain("still to do in each client (Canonfig cannot check this; clientLoaded stays not-verified):");
    expect(rendered).toContain("codex /home/u/.codex/config.toml");
    expect(rendered).toContain("antigravity /home/u/.agents/mcp_config.json");
    expect(steps[1]?.step).toMatch(/invoke a managed MCP tool/u);
  });

  it("keeps fields a summary does not recognize visible in human output", () => {
    const rendered = renderCliResult({
      command: "status",
      message: "status completed",
      exitCode: CliExitCode.success,
      data: {
        machineRole: { role: "follower", follower: "follower-1" },
        lifecycle: { converged: { reached: false, detail: "an interrupted run is open" } },
        lastUnattendedRun: { outcome: "failed", reason: "login Keychain is locked" },
      },
    }, "human");
    expect(rendered).toContain("[ ] converged   an interrupted run is open");
    expect(rendered).toContain("reason: login Keychain is locked");
  });

  it("does not show follower lifecycle rows on an unenrolled Source", () => {
    const rendered = renderCliResult({
      command: "status",
      message: "status completed",
      exitCode: CliExitCode.success,
      data: {
        machineRole: { role: "source", sourceFingerprint: "aa", tlsFingerprint: "bb" },
        lifecycle: { enrolled: { reached: false, detail: "this machine is not enrolled" } },
      },
    }, "human");
    expect(rendered).toContain("follower lifecycle: not applicable on the Source Machine");
    expect(rendered).not.toContain("this machine is not enrolled");
  });

  it("shows a non-passing doctor probe's recovery under the probe", () => {
    const rendered = renderCliResult({
      command: "doctor",
      message: "doctor completed",
      exitCode: CliExitCode.success,
      data: {
        schema: "canonfig.doctor/v1",
        status: "degraded",
        probes: [
          { name: "runtime", status: "pass", message: "runtime is supported", details: { platform: "linux" } },
          { name: "credentials", status: "warning", message: "bus unavailable", details: { recovery: "run the bootstrap" } },
        ],
      },
    }, "human");
    expect(rendered).toMatch(/warning +credentials +bus unavailable\n +recovery: run the bootstrap/u);
    expect(rendered).not.toContain("platform: linux");
  });

  it.each([
    ["usage-or-configuration", 2],
    ["human-action-required", 3],
    ["conflict-or-drift", 4],
    ["authentication-or-revocation", 5],
    ["transport", 6],
    ["verification-or-apply-failure", 7],
    ["internal", 1],
  ] as const)("maps %s failures to exit code %i", async (category, exitCode) => {
    const result = await execute(["doctor", "--json"], category);
    expect(result.exitCode).toBe(exitCode);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`"exitCode":${exitCode}`);
    expect(result.stderr).not.toContain("must-not-leak");
    expect(result.stderr).toContain("[REDACTED]");
  });

  it("recursively redacts secret values while preserving references", () => {
    const rendered = renderCliResult({
      command: "status",
      message: "status completed",
      exitCode: CliExitCode.success,
      data: {
        credential: "raw",
        nested: { password: "raw", credentialReference: "keychain:item" },
      },
    }, "json");
    expect(rendered).not.toContain('"raw"');
    expect(rendered).toContain("keychain:item");
  });

  it("preserves help and version without constructing command layers", () => {
    expect(evaluateCli(["--help"])._tag).toBe("Help");
    expect(evaluateCli(["--version"])).toEqual({
      _tag: "Version",
      text: "9.5.1",
      exitCode: 0,
    });
  });
});

describe("schedule run command", () => {
  it("uses the bounded default and passes an explicit timeout in the stable envelope", async () => {
    for (const [args, timeoutMilliseconds] of [
      [[], 7200000],
      [["--timeout-ms", "600000"], 600000],
    ] as const) {
      const result = await execute(["schedule", "run", ...args, "--json"]);
      expect(result.invocations).toEqual([{ route: "schedule.run", input: { timeoutMilliseconds } }]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        schema: "canonfig.cli/v1", command: "schedule.run", exitCode: 0,
      });
    }
  });

  it.each(["0", "-1", "1.5", "NaN", "9007199254740992"])("refuses invalid timeout %s", (timeout) => {
    expect(evaluateCli(["schedule", "run", "--timeout-ms", timeout])).toMatchObject({
      _tag: "InvalidInput", exitCode: 2,
    });
  });

  it("rejects positional arguments and documents the remote-shell command", () => {
    expect(evaluateCli(["schedule", "run", "extra"])).toMatchObject({ _tag: "InvalidInput" });
    expect(evaluateCli(["schedule", "--help"])).toMatchObject({
      _tag: "Help", text: expect.stringContaining("schedule run [--timeout-ms <ms>]"),
    });
  });
});


describe("automatic secret synchronization result", () => {
  it.each(["json", "human"])("renders only the final apply failure in %s", async (format) => {
    const result = await execute(["sync", "--apply", ...(format === "json" ? ["--json"] : [])], undefined,
      () => Effect.fail(new CliCommandFailure({ category: "human-action-required", message: "File synchronization completed, but shared-secret storage is unavailable" })));
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(3);
    if (format === "json") {
      const envelope = JSON.parse(result.stderr);
      expect(envelope).toMatchObject({ schema: "canonfig.cli/v1", command: "sync.apply", exitCode: 3 });
      expect(envelope.status).not.toBe("success");
    } else expect(result.stderr).toContain("exit 3:");
  });
});


it("routes an explicit plan digest and the global noninteractive flag", () => {
  const digest = "f".repeat(64);
  expect(evaluateCli(["--no-input", "sync", "--apply", "--expect-plan", digest]))
    .toMatchObject({ command: { mode: "apply", expectedPlanDigest: digest, noInput: true } });
  expect(evaluateCli(["sync", "--plan", "--expect-plan", digest])).toMatchObject({ _tag: "InvalidInput" });
  expect(evaluateCli(["setup", "apply", "--expect-plan", digest, "--no-input"]))
    .toMatchObject({ command: { _tag: "SetupApply", planDigest: digest } });
  expect(evaluateCli(["agent", "harness", "custom", "--executable", "/opt/agent", "--argument", "--", "--no-input"]))
    .toMatchObject({ command: { configuration: { arguments: ["--"] } } });
});

it("parses tool names once and applies only with --apply", () => {
  expect(evaluateCli(["tools", "check", "--name", "gh", "--name", "gh"])).toMatchObject({ command: { _tag: "ToolsCheck", names: ["gh"] } });
  expect(evaluateCli(["tools", "update"])).toMatchObject({ command: { _tag: "ToolsUpdate", names: [], apply: false } });
  expect(evaluateCli(["tools", "update", "--name", "gh", "--apply"])).toMatchObject({ command: { _tag: "ToolsUpdate", names: ["gh"], apply: true } });
});

it("reports the answered tools but exits 6 when a registry did not answer", async () => {
  const recipe = { index: 0, platform: "linux", method: "npm", pinned: "1.0.0", breaking: false, detail: null };
  const handlers = recordingCommands([]);
  const stderr: Array<string> = [];
  const exitCode = await Effect.runPromise(runCliWithCommands(["tools", "update", "--apply"], {
    writeStdout: () => {}, writeStderr: (text) => stderr.push(text), setExitCode: () => {},
  }, { ...handlers, source: { ...handlers.source, updateTools: () => Effect.succeed({ digest: "digest", applied: true, recipes: [
    { ...recipe, tool: "gh", package: "gh", latest: "2.0.0", status: "outdated", breaking: true },
    { ...recipe, tool: "gh", package: "gh", platform: "macos", latest: "2.0.0", status: "outdated", breaking: true },
    { ...recipe, tool: "svgo", package: "svgo", latest: null, status: "unanswered", detail: "registry.npmjs.org could not be reached." },
    { ...recipe, tool: "jj", package: "jj", method: "binary", latest: null, status: "manual", detail: "A new version needs a reviewed download address and checksum." },
  ] }) } }));
  expect(exitCode).toBe(CliExitCode.transport);
  expect(`\n${stderr.join("")}`).toMatchInlineSnapshot(`
    "
    1 tool recipe could not be checked
      updated   gh                       1.0.0 -> 2.0.0 (may break things)  npm: linux, macos
      unknown   svgo                     1.0.0 (registry.npmjs.org could not be reached.)  npm: linux
    check by hand:
      A new version needs a reviewed download address and checksum.
        jj
    0 of 4 recipes were already up to date
    canonfig.jsonc changed on this machine only; publish a revision to send it to Followers

    Next steps:
      canonfig tools check (A package registry did not answer. Wait a few minutes, then check again.)
    exit 6: transport
    "
  `);
});

it.each(["skills", "secrets", "update", "report-issue"])("answers %s JSON help in the entrypoint", (area) => {
  const home = mkdtempSync(join(tmpdir(), "canonfig-help-"));
  try {
    const check = spawnSync(process.execPath, ["--import", "tsx", "src/runtime/main.ts", "--no-input", area, "--help", "--json"], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, CANONFIG_LOG: "off" },
    });
    expect(check.status).toBe(0);
    expect(JSON.parse(check.stdout)).toMatchObject({
      command: area === "secrets" ? "secrets.help" : "help", data: {
        helpGroups: [{ areas: [area] }],
        exitCodes: expect.arrayContaining([{ exitCode: 4, category: "conflict-or-drift" }]),
        globalOptions: expect.arrayContaining([expect.objectContaining({ flags: ["--no-input"] })]),
      },
    });
    expect(readdirSync(home)).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  [["source", "init", "extra"], "canonfig source init accepts no arguments"],
  [["profile", "list", "extra"], "canonfig profile list accepts no arguments"],
  [["profile", "show"], "Usage: canonfig profile show <revision-id>"],
  [["profile", "select", "workstation"], "Unknown profile command: select"],
  [["source", "digest"], "Unknown source command: digest"],
  [["tunnel", "status", "extra"], "canonfig tunnel status accepts no arguments"],
  [["tools", "check", "--apply"], "Unknown option: --apply"],
  [["tools", "update", "gh"], "tools update takes tool names only through --name"],
  [["tools", "update", "--apply", "--dry-run"], "tools update accepts --apply or --dry-run, not both"],
  [["source", "revoke", "--foo"], "Unknown option: --foo"],
  [["agent", "bogus"], "Unknown agent command: bogus"],
  [["follower", "bogus"], "Unknown follower command: bogus"],
] as const)("identifies the actual usage mistake in %j", (args, message) => {
  for (const flags of [[], ["--json"]]) {
    expect(evaluateCli([...args, ...flags])).toMatchObject({ _tag: "InvalidInput", message });
  }
});

it.each(["source", "schedule", "setup", "tunnel", "profile", "agent", "follower"])("names the missing action for %s", (group) => {
  expect(evaluateCli([group])).toMatchObject({ _tag: "InvalidInput", message: `Missing ${group} command` });
});


describe("report-issue command", () => {
  const standaloneToken = "ghp_" + "aB1".repeat(12);
  const input = JSON.stringify({
    title: "Local settings exposes discard-this for 𠮷",
    body: `## Steps to reproduce\nOpen Local settings.\n\nAPI_KEY=discard-this\n\n\`\`\`\n${standaloneToken}\n\`\`\``,
  });

  const isolatedHome = <A>(run: (home: string) => A): A => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-report-"));
    try { return run(home); }
    finally { rmSync(home, { recursive: true, force: true }); }
  };
  const invoke = (home: string, args: string[], stdin = input, fixtureAccount?: string, revoke = false, nodeDebug?: string) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/runtime/main.ts", ...args], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        GH_CONFIG_DIR: home,
        GH_TOKEN: "canonfig-test-invalid-token",
        CANONFIG_LOG: "off",
        PATH: home,
        FIXTURE_ACCOUNT: fixtureAccount,
        FIXTURE_NODE: process.execPath,
        FIXTURE_REVOKE: revoke ? "1" : undefined,
        NODE_DEBUG: nodeDebug,
      },
      input: stdin,
      timeout: 10000,
    });
  const runReport = (args: string[], stdin = input) => isolatedHome((home) => invoke(home, args, stdin));

  it("requires machine-local consent for automatic submission and remembers opting out", () => isolatedHome((home) => {
    const initial = invoke(home, ["report-issue", "automatic", "status", "--json"]);
    expect(initial.status).toBe(0);
    expect(JSON.parse(initial.stdout).data).toEqual({ status: "ask" });

    const blocked = invoke(home, ["report-issue", "--stdin", "--automatic", "--json"]);
    expect(blocked.status).toBe(CliExitCode.humanActionRequired);
    expect(blocked.stderr).toContain("requires consent");

    expect(invoke(home, ["report-issue", "automatic", "disable"]).status).toBe(0);
    const later = invoke(home, ["report-issue", "automatic", "status", "--json"]);
    expect(later.status).toBe(0);
    expect(JSON.parse(later.stdout).data).toEqual({ status: "disabled" });

    const refused = invoke(home, ["report-issue", "--stdin", "--automatic", "--json"]);
    expect(refused.status).toBe(CliExitCode.humanActionRequired);
    expect(refused.stderr).toContain("requires consent");
  }));

  // Windows execFile requires a native executable. The default-off and
  // opt-out tests exercise the normal CLI on all supported platforms.
  it.skipIf(process.platform === "win32")("files automatically only with the account that opted in", () => isolatedHome((home) => {
    writeFileSync(join(home, "gh"), '#!/bin/sh\nexec "$FIXTURE_NODE" "$0.cjs" "$@"\n', { mode: 0o700 });
    writeFileSync(join(home, "gh.cjs"), `
      const fs = require("node:fs");
      const [command] = process.argv.slice(2);
      const login = process.env.FIXTURE_ACCOUNT;
      const token = "fixture-" + login;
      if (command === "auth") console.log(token);
      else if (command === "api" && process.env.GH_TOKEN === token) {
        if (process.env.FIXTURE_REVOKE === "1") {
          const { spawnSync } = require("node:child_process");
          const disable = spawnSync(process.execPath, ["--import", "tsx", "src/runtime/main.ts", "report-issue", "automatic", "disable"]);
          if (disable.status !== 0) process.exit(99);
        }
        console.log(JSON.stringify({ id: login === "alicia" ? 42 : 43, login }));
      } else if (command === "issue" && login === "alicia" && process.env.GH_TOKEN === token) {
        const body = fs.readFileSync(0, "utf8");
        if (!body.includes("API_KEY=[REDACTED]") || body.includes("discard-this") || body.includes("ghp_")) process.exit(99);
        fs.writeFileSync(process.env.HOME + "/created", "");
        console.log("https://github.com/Microck/canonfig/issues/999999");
      } else process.exit(99);
    `);

    const account = invoke(home, ["report-issue", "automatic", "account", "--json"], input, "alicia");
    expect(JSON.parse(account.stdout).data).toMatchObject({ status: "ask", account: { id: 42, login: "alicia" } });
    const enable = (revision: string) => ["report-issue", "automatic", "enable", "--account", "42", "--revision", revision, "--json"];
    const currentRevision = () => JSON.parse(invoke(home, ["report-issue", "automatic", "account", "--json"], input, "alicia").stdout).data.revision;
    const offeredRevision = JSON.parse(account.stdout).data.revision;
    expect(invoke(home, enable(offeredRevision), input, "brenda").status).toBe(CliExitCode.humanActionRequired);

    const afterDisable = invoke(home, ["report-issue", "automatic", "account", "--json"], input, "alicia", true);
    expect(afterDisable.status).toBe(0);
    expect(JSON.parse(afterDisable.stdout).data.status).toBe("disabled");
    expect(invoke(home, enable(offeredRevision), input, "alicia").status).toBe(CliExitCode.conflictOrDrift);
    expect(invoke(home, enable(currentRevision()), input, "alicia", true).status).toBe(CliExitCode.conflictOrDrift);
    expect(JSON.parse(invoke(home, ["report-issue", "automatic", "status", "--json"]).stdout).data).toEqual({ status: "disabled" });

    const optedIn = invoke(home, enable(currentRevision()), input, "alicia");
    expect(optedIn.status).toBe(0);
    expect(JSON.parse(optedIn.stdout).data).toEqual({ status: "enabled", account: { id: 42, login: "alicia" } });

    const submit = ["report-issue", "--stdin", "--automatic", "--json"];
    expect(invoke(home, submit, input, "brenda").status).toBe(CliExitCode.humanActionRequired);
    expect(existsSync(join(home, "created"))).toBe(false);

    const debug = invoke(home, submit, input, "alicia", false, "child_process");
    expect(debug.status).toBe(CliExitCode.usageOrConfiguration);
    expect(debug.stderr).toContain("Turn off NODE_DEBUG=child_process");
    expect(debug.stderr).not.toContain("canonfig-test-invalid-token");
    expect(debug.stderr).not.toContain("fixture-alicia");
    expect(existsSync(join(home, "created"))).toBe(false);

    const state = join(home, ".canonfig-issue-reporting");
    const lease = join(state, `${readdirSync(state).find((name) => name.endsWith(".json"))}.run-lock`);
    writeFileSync(lease, JSON.stringify({ pid: process.pid, operation: "fixture", since: new Date().toISOString(), token: "fixture" }));
    const busy = invoke(home, ["report-issue", "automatic", "disable"]);
    expect(busy.status).toBe(CliExitCode.conflictOrDrift);
    expect(busy.stderr).toContain("another operation in progress");
    expect(invoke(home, submit, input, "alicia").status).toBe(CliExitCode.conflictOrDrift);
    expect(existsSync(join(home, "created"))).toBe(false);
    rmSync(lease);

    const created = invoke(home, submit, input, "alicia");
    expect(created.status).toBe(0);
    expect(JSON.parse(created.stdout).data).toEqual({ url: "https://github.com/Microck/canonfig/issues/999999" });

    const directory = join(home, ".canonfig-issue-reporting");
    const moved = join(home, "moved-consent");
    renameSync(directory, moved);
    symlinkSync(moved, directory, "dir");
    expect(invoke(home, submit, input, "alicia").status).toBe(CliExitCode.usageOrConfiguration);
    expect(invoke(home, ["report-issue", "automatic", "disable"]).status).toBe(CliExitCode.usageOrConfiguration);
  }));

  it("uses different consent files for different machines with the same home", () => isolatedHome((home) => {
    const first = issueReportingPath(home, "linux", "0123456789abcdef0123456789abcdef");
    const second = issueReportingPath(home, "linux", "123456789abcdef0123456789abcdef0");
    expect(first).not.toBe(second);
    expect(first).not.toContain("0123456789abcdef0123456789abcdef");
  }));

  it("preserves one-time preview after opting out of automatic reporting", () => isolatedHome((home) => {
    expect(invoke(home, ["report-issue", "automatic", "disable"]).status).toBe(0);
    const preview = invoke(home, ["report-issue", "--stdin", "--json"]);
    expect(preview.status).toBe(0);
    expect(JSON.parse(preview.stdout).data.repository).toBe("Microck/canonfig");
  }));

  it("previews a public report without GitHub CLI or enrollment", () => {
    const preview = runReport(["--json", "report-issue", "--stdin"]);

    expect(preview.status).toBe(0);
    expect(preview.stdout).not.toContain(standaloneToken);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      schema: "canonfig.cli/v1",
      command: "report-issue",
      data: {
        repository: "Microck/canonfig",
        title: "Local settings exposes [REDACTED] for 𠮷",
        body: expect.stringContaining("API_KEY=[REDACTED]\n\n```\n[REDACTED]\n```\n\n---\nCanonfig " + programVersion),
      },
    });
  });

  it.each([
    { title: "x ".repeat(30).trim(), body: "API_KEY=x", field: "title" },
    { title: "Unexpected output", body: `API_KEY=x\n${"x ".repeat(7000)}`, field: "body" },
  ])("rejects a $field that exceeds the limit after redaction", ({ title, body, field }) => {
    const preview = runReport(["report-issue", "--stdin", "--json"], JSON.stringify({ title, body }));

    expect(preview.status).toBe(CliExitCode.usageOrConfiguration);
    expect(preview.stdout).toBe("");
    expect(preview.stderr).toContain(`Shorten the report ${field}`);
  });

  it.each([
    { title: "Invalid \ud800", body: "Report text" },
    { title: "Unexpected output", body: "Invalid \udc00" },
    { title: "Output for 𠮷", body: String.raw`Log fragment: {"API_KEY":"\ud842"}` },
  ])("rejects malformed Unicode before preview", (draft) => {
    const preview = runReport(["report-issue", "--stdin", "--json"], JSON.stringify(draft));

    expect(preview.status).toBe(CliExitCode.usageOrConfiguration);
    expect(preview.stdout).toBe("");
  });

  it("rejects a pipe left open without echoing its contents", async () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-report-"));
    const child = spawn(process.execPath, ["--import", "tsx", "src/runtime/main.ts", "report-issue", "--stdin", "--json"], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, HOME: home, USERPROFILE: home, GH_CONFIG_DIR: home, CANONFIG_LOG: "off" },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const close = once(child, "close");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 16_000);
    try {
      child.stdin.write(input);
      const [code] = await close;
      expect(code).toBe(CliExitCode.usageOrConfiguration);
      expect(JSON.parse(stderr)).toMatchObject({
        category: "usage-or-configuration",
        message: "Standard input did not close within 10 seconds. Pipe a complete JSON report into --stdin.",
      });
      expect(stderr).not.toContain("discard-this");
    } finally {
      clearTimeout(deadline);
      rmSync(home, { recursive: true, force: true });
    }
  }, 18_000);

  it("requires GitHub CLI for explicit submission", () => {
    const submission = runReport(["report-issue", "--stdin", "--submit", "--json"]);

    expect(submission.status).toBe(CliExitCode.humanActionRequired);
    expect(submission.stdout).toBe("");
    expect(submission.stderr).toContain("gh auth login --hostname github.com");
  });

  it("rejects invalid input before submission", () => {
    const invalid = runReport(["report-issue", "--stdin", "--submit"], '{"body":"private fixture"}');

    expect(invalid.status).toBe(CliExitCode.usageOrConfiguration);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).not.toContain("private fixture");
  });
});

it.each([
  [["history"], { action: "list" }],
  [["history", "enable"], { action: "enable" }],
  [["history", "enable", "--remote", ""], { action: "enable", remote: null }],
  [["history", "enable", "--remote", "git@example.org:me/config.git", "--branch", "work"], { action: "enable", remote: "git@example.org:me/config.git", branch: "work" }],
  [["history", "diff", "3", "abcdef1"], { action: "diff", from: "3", to: "abcdef1" }],
  [["history", "restore", "3", "--reviewer", "Maria"], { action: "restore", revision: "3", reviewer: "Maria" }],
  [["history", "push"], { action: "push" }],
] as const)("parses %j", (argv, request) => {
  expect(evaluateCli([...argv, "--json"])).toMatchObject({ _tag: "Command", format: "json", command: { _tag: "History", request } });
});

it.each([["diff", "0"], ["diff", "abcdef"], ["diff", "2", "HEAD"], ["restore", "2", "3"], ["push", "extra"]])(
  "rejects malformed history arguments %s %s", (...args) => {
    expect(evaluateCli(["history", ...args])).toMatchObject({ _tag: "InvalidInput" });
  },
);

it("shows history help", () => {
  expect(evaluateCli(["history", "--help"])).toMatchObject({ _tag: "Help" });
});
