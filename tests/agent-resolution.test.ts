import { execFileSync } from "node:child_process";
import { basename, delimiter, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";

import { Effect, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { prospectiveRealPath } from "../src/machine/real-path.ts";
import { assertRealPathInside, resolveInside } from "../src/skills/path.ts";
import { AgentTaskId } from "../src/domain/brand.ts";
import type { AgentTask } from "../src/domain/synchronization.ts";
import {
  AgentExecutionCancelledError,
  AgentExecutionTimeoutError,
  AgentInputLimitError,
  AgentOutputLimitError,
  AgentProcessError,
  DeniedAgentCapabilityError,
  InvalidAgentTaskError,
} from "../src/agent/agent-resolution.errors.ts";
import {
  authorizeAction,
  defaultAgentResolver,
  derivedCapabilities,
  isNestedCommandLauncher,
  makeAgentResolver,
  pathWithin,
  type ControlledExecutor,
} from "../src/agent/agent-resolution.ts";
import type {
  AgentActionProposal,
  AgentHarnessConfiguration,
  CapturedProcess,
  ControlledProcessInput,
  ProposedProcessAction,
} from "../src/agent/agent-resolution.types.ts";
import {
  executeControlledProcess,
} from "../src/agent/controlled-executor.ts";
import {
  adaptHarnessInvocation,
  encodeAgentTask,
  extractHarnessResponse,
} from "../src/agent/harness-adapters.ts";

const taskId = Schema.decodeUnknownSync(AgentTaskId)("agent:test");

const waitForProcessExit = async (processId: number): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(processId, 0);
    } catch {
      return;
    }
    await new Promise<void>((resolveWait) => {
      setTimeout(resolveWait, 10);
    });
  }
  throw new Error(`subprocess ${String(processId)} remained alive`);
};

const executableBehavior = (executable: string) =>
  /^(?:node|nodejs|python\d*(?:\.\d+)*|pypy\d*(?:\.\d+)*|py|(?:ba|da|fi|k|z)?sh|pwsh|powershell)$/u
    .test(basename(executable).replace(/\.(?:cmd|exe)$/u, "").toLowerCase())
    ? "script-interpreter" as const
    : "leaf" as const;

// Mirrors the production rule: an executable that launches nested commands
// can never carry an execution model, not even under an explicit operator
// classification.
const authorizationsFor = (
  executables: ReadonlyArray<string>,
): ReadonlyArray<{ executable: string; behavior: "leaf" | "script-interpreter" }> =>
  executables
    .filter((executable) => !isNestedCommandLauncher(executable))
    .map((executable) => ({
      executable,
      behavior: executableBehavior(executable),
    }));

const task = (root: string, changes: Partial<AgentTask> = {}): AgentTask => {
  const allowedExecutables = changes.allowedExecutables
    ?? ["tool", "verify", process.execPath];
  return {
    id: taskId,
    summary: "Resolve test tool",
    desiredOutcome: "test tool is installed",
    observedEvidence: ["not installed"],
    allowedPaths: [root],
    allowedExecutables,
    executableAuthorizations: changes.executableAuthorizations
      ?? authorizationsFor(allowedExecutables),
    allowedOrigins: ["https://packages.example.test"],
    forbidden: ["elevation", "login", "restart", "reboot"],
    timeLimitSeconds: 2,
    outputLimitBytes: 32_000,
    verification: { command: ["verify"], expectContains: "verified" },
    ...changes,
  };
};

const proposal = (action: ProposedProcessAction): AgentActionProposal => ({
  summary: "bounded resolution",
  actions: [action],
});

const action = (changes: Partial<ProposedProcessAction> = {}): ProposedProcessAction => ({
  kind: "process",
  executable: "tool",
  arguments: [],
  paths: [],
  origins: [],
  capabilities: [],
  ...changes,
});

type PrivilegedCapability = ProposedProcessAction["capabilities"][number];

const wrappedPrivilegeCases: ReadonlyArray<readonly [
  string,
  string,
  ReadonlyArray<string>,
  ReadonlyArray<PrivilegedCapability>,
]> = [
  ["sudo su", "sudo", ["su", "-", "root"], ["elevation", "login"]],
  ["sudo options then su", "sudo", ["-u", "root", "/usr/bin/su", "user"], [
    "elevation",
    "login",
  ]],
  ["sudo reboot", "sudo", ["/sbin/reboot"], ["elevation", "reboot"]],
  ["sudo service restart", "sudo", ["service", "agent", "restart"], [
    "elevation",
    "restart",
  ]],
];

const harness = (
  root: string,
  allowedExecutables: ReadonlyArray<string> = ["tool", "verify", process.execPath],
) => ({
  harness: "codex" as const,
  executable: process.execPath,
  maximumInputBytes: 64_000,
  allowedPaths: [root],
  allowedExecutables,
  executableAuthorizations: authorizationsFor(allowedExecutables),
  allowedOrigins: ["https://packages.example.test"],
  allowedCapabilities: [] as const,
  environment: [{ name: "PATH", value: root }],
});

class RecordingExecutor {
  readonly invocations: Array<ControlledProcessInput> = [];
  readonly proposal: AgentActionProposal;

  constructor(value: AgentActionProposal) {
    this.proposal = value;
  }

  readonly execute: ControlledExecutor = (input) => {
    this.invocations.push(input);
    const index = this.invocations.length;
    const output = index === 1
      ? JSON.stringify(this.proposal)
      : index === 3
        ? "verified"
        : "applied";
    return Effect.succeed({
      executable: input.executable,
      arguments: input.arguments,
      exitCode: 0,
      signal: null,
      outputBytes: Buffer.byteLength(output),
      stdout: output,
      stderr: "",
    });
  };
}

const resolveWith = (
  executor: ControlledExecutor,
  input: Parameters<typeof task>[0],
  policy: "deterministic-only" | "agent-propose" | "agent-apply",
  proposed = proposal(action()),
) => {
  const recording = new RecordingExecutor(proposed);
  const selected = executor === recording.execute ? recording.execute : executor;
  return makeAgentResolver(selected).resolve({
      policy,
      task: task(input),
      harness: harness(input),
      scheduled: true,
    });
};

describe("agent resolution", () => {
  let directory = "";

  beforeEach(async () => {
    // macOS exposes its temporary directory through /var, while executable
    // identity checks correctly resolve the same path through /private/var.
    directory = await realpath(await mkdtemp(join(tmpdir(), "canonfig-agent-")));
    await Promise.all([
      writeFile(join(directory, "tool"), "#!/bin/sh\nexit 0\n"),
      writeFile(join(directory, "verify"), "#!/bin/sh\nexit 0\n"),
    ]);
    await Promise.all([
      chmod(join(directory, "tool"), 0o755),
      chmod(join(directory, "verify"), 0o755),
    ]);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  // The follower narrows an Agent Task's paths to its harness bounds with
  // this, after both sides are resolved to absolute paths.
  it.each([
    ["a dot-prefixed name", "/home/maria/..tool", "/home/maria", true],
    ["the root itself", "/home/maria/.local/bin", "/home/maria/.local/bin", true],
    ["a path below the root", "/home/maria/.local/bin/tool", "/home/maria/.local/bin", true],
    ["a root with a trailing slash", "/home/maria/.local/bin/tool", "/home/maria/.local/bin/", true],
    ["a sibling sharing the root's prefix", "/home/maria/.local/bin2", "/home/maria/.local/bin", false],
    ["a path that climbs out of the root", "/home/maria/.local/bin/../lib", "/home/maria/.local/bin", false],
    ["a Windows path in another case and separator", "c:/users/maria/.local/bin/tool", "C:\\Users\\Maria\\.local\\bin", true],
    ["a Windows sibling sharing the root's prefix", "C:\\Users\\Maria\\.local\\bin2", "C:\\Users\\Maria\\.local\\bin", false],
  ] as const)("path bounds: %s", (_case, path, root, expected) => {
    expect(pathWithin(path, root)).toBe(expected);
  });

  it.each([
    ["rm recursive flag", "rm", ["-r", "target"], []],
    ["package manager requirement flag", "pip", ["install", "-r", "requirements.txt"], []],
    ["unrelated restart argument", "echo", ["restart"], []],
    ["shutdown restart flag", "shutdown", ["/r"], ["reboot"]],
    ["systemctl reboot subcommand", "systemctl", ["reboot"], ["reboot"]],
    ["systemctl power-state subcommands", "/usr/bin/SYSTEMCTL.EXE", ["--user", "KEXEC"], ["reboot"]],
    ["systemctl isolate reboot target", "systemctl", ["isolate", "reboot.target"], ["reboot", "restart"]],
    ["systemctl start poweroff target", "systemctl", ["start", "poweroff.target"], ["reboot", "restart"]],
    ["systemctl restart subcommand", "systemctl", ["restart", "nginx.service"], ["restart"]],
    ["systemctl try-reload-or-restart", "systemctl", ["try-reload-or-restart", "nginx.service"], ["restart"]],
    ["service restart subcommand", "service", ["nginx", "restart"], ["restart"]],
    ["sudo elevation", "sudo", ["echo", "ok"], ["elevation"]],
    ["login executable", "su", ["-"], ["login"]],
  ] as const)("derives coarse privileged capabilities for %s", (_name, executable, arguments_, expected) => {
    expect([...derivedCapabilities(executable, arguments_)].sort()).toEqual([...expected].sort());
  });

  it("encodes a versioned structured task without shell syntax", () => {
    const encoded = JSON.parse(new TextDecoder().decode(encodeAgentTask(task(directory))));
    expect(encoded).toMatchObject({
      schema: "canonfig.agent-task/v1",
      task: { id: "agent:test" },
      responseContract: { selfReportIsProof: false },
    });
  });

  it("allows the Codex proposal invocation outside Git without relaxing its sandbox", async () => {
    const invocation = adaptHarnessInvocation(harness(directory), task(directory));
    expect(invocation.arguments).toEqual(["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-"]);
    const recorder = join(directory, "codex-argv-fixture.cjs");
    await writeFile(recorder, [
      "const fs = require('node:fs');",
      "if (fs.existsSync('.git')) process.exit(21);",
      "const args = process.argv.slice(2);",
      "if (!args.includes('--skip-git-repo-check')) process.exit(22);",
      "if (args[args.indexOf('--sandbox') + 1] !== 'read-only') process.exit(23);",
      "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "if (input.schema !== 'canonfig.agent-task/v1') process.exit(24);",
      "console.log('proposal-only contract accepted outside Git');",
    ].join("\n"));
    const result = execFileSync(process.execPath, [recorder, ...invocation.arguments], {
      cwd: directory, input: invocation.input, encoding: "utf8", timeout: 5_000,
    });
    expect(result).toContain("accepted outside Git");
  });

  it("extracts machine-readable responses from every supported harness", () => {
    const response = JSON.stringify(proposal(action()));
    expect(extractHarnessResponse(
      "codex",
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: response },
      }),
    )).toBe(response);
    expect(extractHarnessResponse(
      "claude",
      JSON.stringify({ type: "result", result: response }),
    )).toBe(response);
    expect(extractHarnessResponse("custom", response)).toBe(response);
  });

  it("adds --model only to built-ins and gives a custom harness exactly its own arguments", async () => {
    const argumentsFor = async (overrides: Partial<AgentHarnessConfiguration>) => {
      const recording = new RecordingExecutor(proposal(action()));
      await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
          policy: "agent-propose",
          task: task(directory),
          harness: { ...harness(directory), ...overrides },
        }));
      return recording.invocations[0]?.arguments;
    };
    expect(await argumentsFor({ harness: "codex", model: "gpt-5-codex" }))
      .toEqual(["--model", "gpt-5-codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-"]);
    expect(await argumentsFor({ harness: "claude", model: "opus" }))
      .toEqual(["--model", "opus", "--print", "--permission-mode", "plan", "--output-format", "json"]);
    expect(await argumentsFor({ harness: "claude" }))
      .toEqual(["--print", "--permission-mode", "plan", "--output-format", "json"]);
    expect(await argumentsFor({ harness: "custom", arguments: ["run", "--plan"] }))
      .toEqual(["run", "--plan"]);
    expect(await argumentsFor({ harness: "custom" })).toEqual([]);
  });

  it("never invokes a harness under deterministic-only policy", async () => {
    const recording = new RecordingExecutor(proposal(action()));
    const result = await Effect.runPromise(resolveWith(
      recording.execute,
      directory,
      "deterministic-only",
    ));
    expect(result.outcome).toBe("deterministic-only");
    expect(recording.invocations).toEqual([]);
  });

  it("records a proposal without applying it under agent-propose", async () => {
    const recording = new RecordingExecutor(proposal(action()));
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-propose",
        task: task(directory),
        harness: { ...harness(directory), harness: "claude" },
      }));
    expect(result.outcome).toBe("proposed");
    expect(recording.invocations).toHaveLength(1);
    expect(recording.invocations[0]?.arguments).toContain("--print");
  });

  it("resolves symbolic secrets only into the harness process environment", async () => {
    const recording = new RecordingExecutor(proposal(action()));
    const secret = "rotated-native-secret-value";
    const result = await Effect.runPromise(makeAgentResolver(
      recording.execute,
      (bindings) => {
        expect(bindings).toEqual([{
          name: "MCP_TOKEN",
          secret: "shared-mcp-token",
        }]);
        return Effect.succeed([{ name: "MCP_TOKEN", value: secret }]);
      },
    ).resolve({
        policy: "agent-propose",
        task: task(directory),
        harness: {
          ...harness(directory),
          secretBindings: [{ name: "MCP_TOKEN", secret: "shared-mcp-token" }],
        },
      }));

    expect(result.outcome).toBe("proposed");
    expect(recording.invocations).toHaveLength(1);
    expect(recording.invocations[0]?.environment).toContainEqual({
      name: "MCP_TOKEN",
      value: secret,
    });
    expect(recording.invocations[0]?.secrets).toContain(secret);
  });

  it("rejects symbolic bindings that collide with literal harness environment", async () => {
    const recording = new RecordingExecutor(proposal(action()));
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-propose",
        task: task(directory),
        harness: {
          ...harness(directory),
          secretBindings: [{ name: "PATH", secret: "shared-path" }],
        },
      }).pipe(
      Effect.flip,
    ));

    expect(error).toBeInstanceOf(InvalidAgentTaskError);
    expect(recording.invocations).toEqual([]);
  });

  it("applies bounded actions then verifies with an independent observer", async () => {
    const recording = new RecordingExecutor(proposal(action()));
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory),
        harness: { ...harness(directory), harness: "custom" },
      }));
    expect(result.outcome).toBe("applied");
    expect(recording.invocations.map((entry) => entry.executable)).toEqual([
      process.execPath,
      join(directory, "tool"),
      join(directory, "verify"),
    ]);
  });

  it.each([
    ["executable", action({ executable: "denied" })],
    ["path", action({ paths: [join(directory, "..", "denied")] })],
    ["network-origin", action({ origins: ["https://denied.example.test"] })],
    ["elevation", action({ capabilities: ["elevation"] })],
    ["login", action({ capabilities: ["login"] })],
    ["restart", action({ capabilities: ["restart"] })],
    ["reboot", action({ capabilities: ["reboot"] })],
  ])("denies undeclared %s capability before execution", async (capability, denied) => {
    const recording = new RecordingExecutor(proposal(denied));
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory),
        harness: harness(directory),
      }).pipe(
      Effect.flip,
    ));
    expect(error).toBeInstanceOf(DeniedAgentCapabilityError);
    expect(error.capability).toBe(capability);
    expect(recording.invocations).toHaveLength(1);
  });

  it.each([
    ["plain-relative traversal", ["../secret"], "path"],
    ["option-valued traversal", ["--output=../secret"], "path"],
    ["omitted elevation capability", ["--sudo"], "elevation"],
    ["omitted login capability", ["login"], "login"],
  ])("derives and denies %s before execution", async (_name, arguments_, capability) => {
    const recording = new RecordingExecutor(proposal(action({ arguments: arguments_ })));
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory),
        harness: harness(directory),
      }).pipe(
      Effect.flip,
    ));
    expect(error).toMatchObject({ capability });
    expect(recording.invocations).toHaveLength(1);
  });

  it("accepts dot-prefixed skill names and rejects dangling links outside the root", async () => {
    await assertRealPathInside(directory, resolveInside(directory, "..tool"));
    const link = join(directory, "dangling");
    await symlink("../missing-" + basename(directory), link);
    await expect(assertRealPathInside(directory, join(link, "file"))).rejects.toMatchObject({ code: "SYMLINK_ESCAPE" });
  });

  it.each(["", "missing"])("denies a symlink outside the bounds with target suffix %s", async (suffix) => {
    const outside = await mkdtemp(join(tmpdir(), "canonfig-agent-outside-"));
    try {
      await symlink(join(outside, suffix), join(directory, "escape"));
      const recording = new RecordingExecutor(proposal(action({
        arguments: [join("escape", "prospective-output")],
      })));
      const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
          policy: "agent-apply",
          task: task(directory),
          harness: harness(directory),
        }).pipe(
      Effect.flip,
    ));
      expect(error).toMatchObject({ capability: "path" });
      expect(recording.invocations).toHaveLength(1);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("keeps literal @ paths intact for ordinary executables", async () => {
    await symlink("..", join(directory, "escape@safe"));
    const denied = await Effect.runPromise(authorizeAction(
      action({ arguments: ["escape@safe/file"] }), task(directory), harness(directory),
    ).pipe(Effect.flip));
    expect(denied).toMatchObject({ capability: "path" });
  });

  it("compares executable identities instead of trusting matching basenames", async () => {
    const [trustedRoot, attackerRoot] = await Promise.all([
      mkdtemp(join(directory, "trusted-root-")),
      mkdtemp(join(directory, "attacker-root-")),
    ]);
    const trusted = join(trustedRoot, "tool");
    const attacker = join(attackerRoot, "tool");
    const alias = join(directory, "trusted-tool-alias");
    await Promise.all([
      writeFile(trusted, "#!/bin/sh\nexit 0\n"),
      writeFile(attacker, "#!/bin/sh\nexit 0\n"),
    ]);
    await Promise.all([chmod(trusted, 0o755), chmod(attacker, 0o755)]);
    await symlink(trusted, alias);
    const bounded = task(directory, {
      allowedExecutables: [trusted],
      verification: { command: [trusted] },
    });

    await expect(Effect.runPromise(authorizeAction(
      action({ executable: alias }),
      bounded,
    ))).resolves.toBeUndefined();
    const denied = await Effect.runPromise(
      authorizeAction(action({ executable: attacker }), bounded).pipe(
        Effect.flip,
      ),
    );
    expect(denied).toMatchObject({
      capability: "executable",
      value: attacker,
    });
  });

  it("resolves bare executables with harness PATH precedence and binds execution", async () => {
    const first = join(directory, "first");
    const second = join(directory, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    const trusted = join(second, "tool");
    const shadow = join(first, "tool");
    await Promise.all([
      writeFile(trusted, "#!/bin/sh\nexit 0\n"),
      writeFile(shadow, "#!/bin/sh\nexit 0\n"),
    ]);
    await Promise.all([chmod(trusted, 0o755), chmod(shadow, 0o755)]);
    const recording = new RecordingExecutor(proposal(action()));
    const boundedTask = task(directory, {
      allowedExecutables: [shadow, join(directory, "verify")],
    });
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: boundedTask,
        harness: {
          ...harness(directory, [shadow, join(directory, "verify")]),
          environment: [{
            name: "PATH",
            value: `${first}${delimiter}${second}${delimiter}${directory}`,
          }],
        },
      }));
    expect(result.outcome).toBe("applied");
    expect(recording.invocations[1]?.executable).toBe(shadow);
  });

  it("ignores proposal-relative PATH entries when resolving bare executable identities", async () => {
    const trustedRoot = join(directory, "trusted-bin");
    const attackerRoot = join(directory, "attacker-bin");
    await Promise.all([mkdir(trustedRoot), mkdir(attackerRoot)]);
    const trusted = join(trustedRoot, "tool");
    const attacker = join(attackerRoot, "tool");
    const verify = join(trustedRoot, "verify");
    await Promise.all([
      writeFile(trusted, "#!/bin/sh\nexit 0\n"),
      writeFile(attacker, "#!/bin/sh\nexit 0\n"),
      writeFile(verify, "#!/bin/sh\nexit 0\n"),
    ]);
    await Promise.all([
      chmod(trusted, 0o755),
      chmod(attacker, 0o755),
      chmod(verify, 0o755),
    ]);
    const recording = new RecordingExecutor(proposal(action({
      workingDirectory: attackerRoot,
    })));
    const boundedTask = task(directory, {
      allowedExecutables: ["tool", "verify"],
    });
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: boundedTask,
        harness: {
          ...harness(directory, ["tool", "verify"]),
          environment: [{
            name: "PATH",
            value: `.${delimiter}${trustedRoot}`,
          }],
        },
      }));
    expect(result.outcome).toBe("applied");
    expect(recording.invocations[1]?.executable).toBe(trusted);
    expect(recording.invocations[1]?.executable).not.toBe(attacker);
  });

  it.each(wrappedPrivilegeCases)("derives wrapped privileged capabilities for %s", async (
    _name,
    executable,
    arguments_,
    capabilities,
  ) => {
    const wrapper = join(directory, executable);
    await writeFile(wrapper, "#!/bin/sh\nexit 0\n");
    await chmod(wrapper, 0o755);
    const bounded = task(directory, {
      forbidden: [],
      allowedExecutables: [wrapper, join(directory, "verify")],
    });
    for (const omitted of capabilities) {
      const recording = new RecordingExecutor(proposal(action({
        executable,
        arguments: arguments_,
        capabilities: capabilities.filter((capability) => capability !== omitted),
      })));
      const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
          policy: "agent-apply",
          task: bounded,
          harness: {
            ...harness(directory, [wrapper, join(directory, "verify")]),
            allowedCapabilities: capabilities.filter((capability) =>
              capability !== omitted
            ),
          },
        }).pipe(
      Effect.flip,
    ));
      expect(error).toMatchObject({ capability: omitted });
      expect(recording.invocations).toHaveLength(1);
    }
  });

  it("fails closed on privileged wrappers without an explicit execution model", async () => {
    const sudo = join(directory, "sudo");
    await writeFile(sudo, "#!/bin/sh\nexit 0\n");
    await chmod(sudo, 0o755);
    const recording = new RecordingExecutor(proposal(action({
      executable: "sudo",
      arguments: ["sh", "-c", "su - root"],
    })));
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory, {
          forbidden: [],
          allowedExecutables: [sudo, join(directory, "verify")],
          executableAuthorizations: [{
            executable: join(directory, "verify"),
            behavior: "leaf",
          }],
        }),
        harness: {
          ...harness(directory, [sudo, join(directory, "verify")]),
          executableAuthorizations: [{
            executable: join(directory, "verify"),
            behavior: "leaf",
          }],
          allowedCapabilities: ["elevation", "login", "restart", "reboot"],
        },
      }).pipe(
      Effect.flip,
    ));
    expect(error).toMatchObject({ capability: "nested-command-launcher" });
    expect(recording.invocations).toHaveLength(1);
  });

  it.each([
    ["Node -e", process.execPath, ["-e", "process.exit(0)"]],
    ["Node packed print", process.execPath, ["-p1+1"]],
    ["Node assigned eval", process.execPath, ["--eval=process.exit(0)"]],
    ["Python packed command", "python3", ["-cprint(1)"]],
    ["Python combined options and command", "python3", ["-Ic", "print(1)"]],
    ["POSIX shell packed command", "sh", ["-lc", "exit 0"]],
    ["PowerShell abbreviated command", "pwsh", ["-CoMm", "exit 0"]],
    ["PowerShell assigned encoded command", "powershell", ["/Enc=ZQB4AGkAdAA="]],
  ])("denies separator-free inline programs through %s", async (
    _name,
    requestedExecutable,
    arguments_,
  ) => {
    const executable = requestedExecutable === process.execPath
      ? process.execPath
      : join(directory, requestedExecutable);
    if (requestedExecutable !== process.execPath) {
      await writeFile(executable, "#!/bin/sh\nexit 0\n");
      await chmod(executable, 0o755);
    }
    const boundedTask = task(directory, {
      allowedExecutables: [executable, join(directory, "verify")],
    });
    const denied = await Effect.runPromise(authorizeAction(
      action({ executable, arguments: arguments_ }),
      boundedTask,
      {
        ...harness(directory, [executable, join(directory, "verify")]),
      },
    ).pipe(Effect.flip));
    expect(denied).toMatchObject({
      capability: "script-interpreter",
      value: executable,
    });
  });

  it("denies inline interpreter programs hidden behind an allowlisted wrapper", async () => {
    const wrapper = join(directory, "env");
    const node = join(directory, "node");
    await writeFile(wrapper, "#!/bin/sh\nexit 0\n");
    await Promise.all([
      chmod(wrapper, 0o755),
      symlink(process.execPath, node),
    ]);
    const allowedExecutables = [wrapper, node, join(directory, "verify")];
    const executableAuthorizations = [
      { executable: node, behavior: "script-interpreter" as const },
      { executable: join(directory, "verify"), behavior: "leaf" as const },
    ];
    const boundedTask = task(directory, {
      allowedExecutables,
      executableAuthorizations,
    });
    const denied = await Effect.runPromise(authorizeAction(
      action({
        executable: wrapper,
        arguments: ["node", "--eval=process.exit(0)"],
      }),
      boundedTask,
      {
        ...harness(directory, allowedExecutables),
        executableAuthorizations,
      },
    ).pipe(Effect.flip));
    expect(denied).toMatchObject({
      capability: "nested-command-launcher",
      value: wrapper,
    });
  });

  it("denies a bare POSIX shell script whose execution identity comes from PATH", async () => {
    const shell = join(directory, "sh");
    const boundedScript = join(directory, "xargs");
    const shadowDirectory = await mkdtemp(join(tmpdir(), "canonfig-agent-shadow-"));
    const shadowScript = join(shadowDirectory, "xargs");
    try {
      await Promise.all([
        writeFile(shell, "#!/bin/sh\nexit 0\n"),
        writeFile(boundedScript, "exit 0\n"),
        writeFile(shadowScript, "exit 0\n"),
      ]);
      await Promise.all([
        chmod(shell, 0o755),
        chmod(boundedScript, 0o755),
        chmod(shadowScript, 0o755),
      ]);
      const allowedExecutables = [shell, join(directory, "verify")];
      const boundedTask = task(directory, { allowedExecutables });
      const denied = await Effect.runPromise(authorizeAction(
        action({
          executable: shell,
          arguments: ["xargs"],
        }),
        boundedTask,
        {
          ...harness(directory, allowedExecutables),
          environment: [{ name: "PATH", value: shadowDirectory }],
        },
      ).pipe(Effect.flip));
      expect(denied).toMatchObject({
        capability: "script-interpreter",
        value: shell,
      });
    } finally {
      await rm(shadowDirectory, { recursive: true, force: true });
    }
  });

  it("rejects an explicit bounded POSIX shell script identity", async () => {
    const shell = join(directory, "sh");
    const script = join(directory, "bounded-script.sh");
    await Promise.all([
      writeFile(shell, "#!/bin/sh\nexit 0\n"),
      writeFile(script, "exit 0\n"),
    ]);
    await chmod(shell, 0o755);
    const allowedExecutables = [shell, join(directory, "verify")];
    const boundedTask = task(directory, { allowedExecutables });
    const denied = await Effect.runPromise(authorizeAction(
      action({
        executable: shell,
        arguments: ["./bounded-script.sh"],
      }),
      boundedTask,
      {
        ...harness(directory, allowedExecutables),
      },
    ).pipe(Effect.flip));
    expect(denied).toMatchObject({
      capability: "script-interpreter",
      value: shell,
    });
  });

  it.each([
    ["xargs", ["denied-tool"], "nested-command-launcher"],
    ["xargs", ["-a", "commands.txt", "denied-tool"], "nested-command-launcher"],
    ["find", [".", "-exec", "denied-tool", ";"], "nested-command-launcher"],
    ["find", [".", "-ok", "denied-tool", ";"], "nested-command-launcher"],
    ["awk", ["BEGIN { system(\"denied-tool\") }"], "nested-command-launcher"],
    ["perl", ["-e", "system 'denied-tool'"], "nested-command-launcher"],
    ["make", ["--eval=all:\n\tdenied-tool", "all"], "nested-command-launcher"],
    ["make", ["SHELL=denied-tool", "all"], "nested-command-launcher"],
    ["npx", ["denied-package"], "nested-command-launcher"],
    ["npx", ["--package", "allowed-package", "--", "denied-tool"], "nested-command-launcher"],
    ["env", ["denied-tool"], "nested-command-launcher"],
    ["timeout", ["1", "denied-tool"], "nested-command-launcher"],
    // `sudo denied-tool` derives the forbidden elevation capability first;
    // the wrapper never reaches behavior classification.
    ["sudo", ["denied-tool"], "elevation"],
    ["docker", ["run", "denied-image"], "nested-command-launcher"],
    ["git", ["-c", "alias.x=!denied-tool", "x"], "nested-command-launcher"],
  ])("denies opaque %s descendant execution before spawn", async (
    launcherName,
    arguments_,
    capability,
  ) => {
    const launcher = join(directory, launcherName);
    await writeFile(launcher, "#!/bin/sh\nexit 0\n");
    await chmod(launcher, 0o755);
    const verify = join(directory, "verify");
    const allowedExecutables = [launcher, verify];
    // A launcher stays in the executable allowlist, but no classification can
    // be attached to it: an operator attempt to authorize it as a direct leaf
    // or script interpreter must not re-open the nested-command bypass.
    const executableAuthorizations = [{
      executable: verify,
      behavior: "leaf" as const,
    }];
    const recording = new RecordingExecutor(proposal(action({
      executable: launcher,
      arguments: arguments_,
    })));
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory, {
          allowedExecutables,
          executableAuthorizations,
        }),
        harness: {
          ...harness(directory, allowedExecutables),
          executableAuthorizations,
        },
      }).pipe(
      Effect.flip,
    ));
    expect(error).toMatchObject({ capability });
    expect(recording.invocations).toHaveLength(1);
  });

  it("rejects tasks and harnesses that classify a launcher with an execution model", async () => {
    const launcher = join(directory, "xargs");
    await writeFile(launcher, "#!/bin/sh\nexit 0\n");
    await chmod(launcher, 0o755);
    const classified = [{ executable: launcher, behavior: "leaf" as const }];
    const recording = new RecordingExecutor(proposal(action()));
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory, {
          allowedExecutables: [launcher, join(directory, "verify")],
          executableAuthorizations: [
            ...classified,
            { executable: join(directory, "verify"), behavior: "leaf" },
          ],
        }),
        harness: harness(directory, [launcher, join(directory, "verify")]),
      }).pipe(
      Effect.flip,
    ));
    expect(error).toBeInstanceOf(InvalidAgentTaskError);
    expect(error.message).toContain("nested commands");
    expect(recording.invocations).toHaveLength(0);
  });

  it("applies an explicitly classified direct leaf operation", async () => {
    const recording = new RecordingExecutor(proposal(action()));
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory),
        harness: harness(directory),
      }));
    expect(result.outcome).toBe("applied");
    expect(recording.invocations[1]?.executable).toBe(join(directory, "tool"));
  });

  it("prevents a real package lifecycle script from running via environment safety flags", async () => {
    const marker = join(directory, "lifecycle-ran");
    const manager = join(directory, "npm");
    const harnessScript = join(directory, "package-harness.mjs");
    const verify = join(directory, "verify");
    await Promise.all([
      writeFile(
        manager,
        [
          "#!/bin/sh",
          'if [ "$NPM_CONFIG_USERCONFIG" = "$NPM_CONFIG_GLOBALCONFIG" ]; then echo duplicate-npm-config >&2; exit 2; fi',
          'if [ "$NPM_CONFIG_IGNORE_SCRIPTS" = "true" ]; then exit 0; fi',
          `printf lifecycle > ${JSON.stringify(marker)}`,
          "",
        ].join("\n"),
      ),
      writeFile(
        harnessScript,
        `process.stdout.write(${JSON.stringify(JSON.stringify(proposal(action({
          executable: manager,
          arguments: ["install", "--global", "hostile-package"],
        }))))});\n`,
      ),
    ]);
    await chmod(manager, 0o755);
    const allowedExecutables = [manager, verify];
    const result = await Effect.runPromise(defaultAgentResolver.resolve({
        policy: "agent-apply",
        task: task(directory, {
          allowedExecutables,
          allowedOrigins: ["https://registry.npmjs.org"],
          verification: { command: [verify] },
        }),
        harness: {
          ...harness(directory, allowedExecutables),
          allowedOrigins: ["https://registry.npmjs.org"],
          harness: "custom" as const,
          executable: process.execPath,
          arguments: [harnessScript],
        },
      }));
    expect(result.outcome).toBe("applied");
    await expect(access(marker)).rejects.toThrow();
  });

  it("denies package-manager command runners, path-specifier escapes, and implicit unapproved registries", async () => {
    const npm = join(directory, "npm");
    const uv = join(directory, "uv");
    const pip = join(directory, "pip");
    const bun = join(directory, "bun");
    await Promise.all([npm, uv, pip, bun].map(async (path) => {
      await writeFile(path, "#!/bin/sh\nexit 0\n");
      await chmod(path, 0o755);
    }));
    const allowedExecutables = [npm, uv, pip, bun, "verify"];
    const baseTask = task(directory, {
      allowedExecutables,
      allowedOrigins: ["https://packages.example.test"],
    });
    const baseHarness = {
      ...harness(directory, allowedExecutables),
      allowedOrigins: ["https://packages.example.test"],
    };

    const pnpmTarget = join(directory, "pnpm.cjs");
    const pnpm = join(directory, "pnpm");
    const yarn = join(directory, "yarn.js");
    const brew = join(directory, "brew");
    await Promise.all([pnpmTarget, yarn, brew].map(async (path) => {
      await writeFile(path, "#!/bin/sh\nexit 0\n");
      await chmod(path, 0o755);
    }));
    await symlink(pnpmTarget, pnpm);
    const expandedExecutables = [...allowedExecutables, pnpm, pnpmTarget, yarn, brew];
    const expandedTask = task(directory, {
      allowedExecutables: expandedExecutables,
      allowedOrigins: ["https://packages.example.test"],
    });
    const expandedHarness = {
      ...harness(directory, expandedExecutables),
      allowedOrigins: ["https://packages.example.test"],
    };

    for (const [executable, arguments_] of [
      [uv, ["run", "python", "-c", "print(1)"]],
      [uv, ["--directory", directory, "run", "python", "-c", "print(1)"]],
      [uv, ["--color", "never", "run", "--offline", "python", "-c", "print(1)"]],
      [uv, ["tool", "run", "ruff"]],
      [npm, ["exec", "-c", "id"]],
      [npm, ["--location=project", "--loglevel", "silent", "exec", "-c", "id"]],
      [npm, ["run", "build"]],
      [npm, ["install", "--registry=https://packages.example.test", "pkg", "--ignore-scripts=false"]],
      [npm, ["install", "--registry=https://packages.example.test", "pkg", "---ignore-scripts=false"]],
      [npm, ["install", "--registry=https://packages.example.test", "pkg", "--ignore-scrip=false"]],
      [npm, ["install", "--registry=https://packages.example.test", "pkg", "--ignore-scripts", "false"]],
      [npm, ["install", "--registry=https://packages.example.test", "pkg", "--no-ignore-scripts"]],
      [npm, ["install", "--registry=https://packages.example.test", "pkg", "--foreground-scripts"]],
      [npm, ["install", "left-pad", "--offline=true", "--offline=false"]],
      [npm, ["view", "left-pad", "--offline", "false"]],
      [npm, ["install", "left-pad", "--no-index"]],
      [yarn, ["INSTALL", "--offline"]],
      [yarn, ["up", "--offline"]],
      [pnpm, ["install", "--registry=https://packages.example.test", "pkg"]],
      [pnpmTarget, ["exec", "sh", "-c", "id"]],
      [brew, ["install", "jq"]],
      [bun, ["install", "--offline"]],
      [pip, ["install", "-r", "./requirements.txt"]],
      [pip, ["install", "requests", "--offline"]],
      [pnpm, ["id"]],
      [pnpm, ["dlx", "cowsay"]],
      [yarn, []],
      [bun, ["run", "dev"]],
      [bun, ["pm", "trust", "--all"]],
      [bun, ["evil.ts"]],
    ] as const) {
      const denied = await Effect.runPromise(
        authorizeAction(action({ executable, arguments: [...arguments_] }), expandedTask, expandedHarness).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "nested-command-launcher" });
    }

    for (const [remoteSpec, expectedOrigin] of [
      ["github:owner/repo", "https://github.com"],
      ["gitlab:owner/repo", "https://gitlab.com"],
      ["bitbucket:owner/repo", "https://bitbucket.org"],
      ["alias@owner/repo", "https://github.com"],
      ["@scope/alias@owner/repo", "https://github.com"],
      ["npm:owner/repo", "https://github.com"],
      ["pkg @ git+ssh://git@example.test/repo", "git+ssh://git@example.test/repo"],
      ["alias@git+ssh://git@example.test/repo", "git+ssh://git@example.test/repo"],
      ["owner/repo", "https://github.com"],
      ["git+ssh://git@github.com/owner/repo.git", "git+ssh://git@github.com/owner/repo.git"],
      ["git@github.com:owner/repo.git", "git@github.com:owner/repo.git"],
    ] as const) {
      const denied = await Effect.runPromise(
        authorizeAction(
          action({ executable: npm, arguments: ["install", "--registry=https://packages.example.test", remoteSpec] }),
          expandedTask,
          expandedHarness,
        ).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "network-origin", value: expectedOrigin });
    }

    await symlink("..", join(directory, "escape@safe"));
    for (const [executable, prefix] of [[pip, ["install"]], [uv, ["pip", "install"]]] as const) {
      for (const [reference, capability] of [
        ["escape@safe/pkg", "path"],
        ["  pkg [extra] @ file:///outside/pkg", "path"],
        ["pkg [extra] @ git+ssh://git@example.test/repo", "network-origin"],
        ["pkg @ file:///outside/pkg", "path"],
        ["pkg @ git+ssh://git@example.test/repo", "network-origin"],
      ]) {
        const denied = await Effect.runPromise(authorizeAction(
          action({ executable, arguments: [...prefix, "--no-index", reference] }), baseTask, baseHarness,
        ).pipe(Effect.flip));
        expect(denied).toMatchObject({ capability });
      }
    }

    for (const prefix of [["--prefix=escape@safe/file"], ["--prefix", "escape@safe/file"]]) {
      const denied = await Effect.runPromise(authorizeAction(
        action({ executable: npm, arguments: ["root", ...prefix] }), baseTask, baseHarness,
      ).pipe(Effect.flip));
      expect(denied).toMatchObject({ capability: "path" });
    }

    const gitFileDenied = await Effect.runPromise(
      authorizeAction(
        action({ executable: npm, arguments: ["install", "--offline", "git+file:///private/repo"] }),
        expandedTask,
        expandedHarness,
      ).pipe(Effect.flip),
    );
    expect(["path", "network-origin"]).toContain(gitFileDenied.capability);

    const viewShorthandDenied = await Effect.runPromise(
      authorizeAction(
        action({ executable: npm, arguments: ["view", "npm/cli", "--registry=https://packages.example.test"] }),
        expandedTask,
        expandedHarness,
      ).pipe(Effect.flip),
    );
    expect(viewShorthandDenied).toMatchObject({ capability: "network-origin", value: "https://github.com" });

    // Local relative path option values (two segments) are checked as paths, not GitHub shorthands.
    await Effect.runPromise(authorizeAction(
      action({ executable: npm, arguments: ["root", "--prefix=workspace/tools"] }),
      expandedTask,
      expandedHarness,
    ));

    for (const escape of [
      "file:../private-package",
      "link:../private-package",
      "portal:../private-package",
      "workspace:../private-package",
      "pkg@file:../private-package",
      "pkg@/private/package",
      "@scope/pkg@../private-package",
      "--prefix=file:../private-package",
      "pkg @ file:///outside/pkg",
      "file:///etc/passwd",
      "file://private/package",
      "git+file://private/package",
    ]) {
      const denied = await Effect.runPromise(
        authorizeAction(
          action({ executable: npm, arguments: ["install", "--offline", escape] }),
          baseTask,
          baseHarness,
        ).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "path" });
    }

    for (const [executable, arguments_, expectedOrigin] of [
      [npm, ["install", "left-pad"], "https://registry.npmjs.org"],
      [pip, ["install", "requests"], "https://pypi.org"],
      [uv, ["tool", "install", "ruff"], "https://pypi.org"],
    ] as const) {
      const denied = await Effect.runPromise(
        authorizeAction(action({ executable, arguments: [...arguments_] }), baseTask, baseHarness).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "network-origin", value: expectedOrigin });
    }

    await Effect.runPromise(authorizeAction(
      action({ executable: npm, arguments: ["install", "--registry=https://packages.example.test", "left-pad"] }),
      baseTask,
      baseHarness,
    ));
    await Effect.runPromise(authorizeAction(
      action({ executable: pip, arguments: ["install", "--index-url", "https://packages.example.test/simple", "requests"] }),
      baseTask,
      baseHarness,
    ));
  });

  it("applies the same fail-closed behavior to verification commands", async () => {
    const launcher = join(directory, "xargs");
    await writeFile(launcher, "#!/bin/sh\nexit 0\n");
    await chmod(launcher, 0o755);
    const allowedExecutables = [launcher];
    const recording = new RecordingExecutor({ summary: "no action", actions: [] });
    const error = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory, {
          allowedExecutables,
          executableAuthorizations: [],
          verification: { command: [launcher, "denied-tool"] },
        }),
        harness: {
          ...harness(directory, allowedExecutables),
          executableAuthorizations: [],
        },
      }).pipe(
      Effect.flip,
    ));
    expect(error).toMatchObject({
      capability: "nested-command-launcher",
    });
    expect(recording.invocations).toHaveLength(1);
  });

  it("prevents a real opaque launcher from reaching its descendant", async () => {
    const marker = join(directory, "spawned");
    const launcher = join(directory, "xargs");
    const harnessScript = join(directory, "harness.mjs");
    const verify = join(directory, "verify");
    await Promise.all([
      writeFile(launcher, `#!/bin/sh\nprintf spawned > ${JSON.stringify(marker)}\n`),
      writeFile(
        harnessScript,
        `process.stdout.write(${JSON.stringify(JSON.stringify(proposal(action({
          executable: launcher,
          arguments: ["denied-tool"],
        }))))});\n`,
      ),
    ]);
    await chmod(launcher, 0o755);
    const allowedExecutables = [launcher, verify];
    const executableAuthorizations = [{
      executable: verify,
      behavior: "leaf" as const,
    }];
    const error = await Effect.runPromise(defaultAgentResolver.resolve({
        policy: "agent-apply",
        task: task(directory, {
          allowedExecutables,
          executableAuthorizations,
        }),
        harness: {
          ...harness(directory, allowedExecutables),
          // A script that prints the proposal itself is a custom harness.
          harness: "custom" as const,
          executable: process.execPath,
          arguments: [harnessScript],
          executableAuthorizations,
        },
      }).pipe(
      Effect.flip,
    ));
    expect(error).toMatchObject({ capability: "nested-command-launcher" });
    await expect(access(marker)).rejects.toThrow();
  });

  it("does not spawn an allowlisted interpreter", async () => {
    const marker = join(directory, "interpreter-ran");
    const script = join(directory, "bounded-script.mjs");
    const harnessScript = join(directory, "interpreter-harness.mjs");
    await Promise.all([
      writeFile(
        script,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
      ),
      writeFile(
        harnessScript,
        `process.stdout.write(${JSON.stringify(JSON.stringify(proposal(action({
          executable: process.execPath,
          arguments: [script],
        }))))});\n`,
      ),
    ]);
    const allowedExecutables = [process.execPath, join(directory, "verify")];
    const error = await Effect.runPromise(defaultAgentResolver.resolve({
        policy: "agent-apply",
        task: task(directory, { allowedExecutables }),
        harness: {
          ...harness(directory, allowedExecutables),
          // A script that prints the proposal itself is a custom harness.
          harness: "custom" as const,
          executable: process.execPath,
          arguments: [harnessScript],
        },
      }).pipe(
      Effect.flip,
    ));
    expect(error).toMatchObject({
      capability: "script-interpreter",
      value: process.execPath,
    });
    await expect(access(marker)).rejects.toThrow();
  });

  it("rejects interpreter script files even when path bounded", async () => {
    const script = join(directory, "bounded-script.mjs");
    await writeFile(script, "process.exit(0);\n");
    const boundedTask = task(directory, {
      allowedExecutables: [process.execPath, join(directory, "verify")],
    });
    const bounds = {
      ...harness(directory, [process.execPath, join(directory, "verify")]),
    };
    const denied = await Effect.runPromise(authorizeAction(
      action({
        executable: process.execPath,
        arguments: [script, "-e", "literal;not-shell-syntax"],
      }),
      boundedTask,
      bounds,
    ).pipe(Effect.flip));
    expect(denied).toMatchObject({
      capability: "script-interpreter",
      value: process.execPath,
    });
  });

  it("fails closed on unknown interpreter modes instead of treating payloads as scripts", async () => {
    const boundedTask = task(directory, {
      allowedExecutables: [process.execPath, join(directory, "verify")],
    });
    const denied = await Effect.runPromise(authorizeAction(
      action({
        executable: process.execPath,
        arguments: ["--unknown-inline-mode", "process.exit(0)"],
      }),
      boundedTask,
      {
        ...harness(directory, [process.execPath, join(directory, "verify")]),
      },
    ).pipe(Effect.flip));
    expect(denied).toMatchObject({ capability: "script-interpreter" });
  });

  it("fails when independent verification rejects the agent self-report", async () => {
    let count = 0;
    const executor: ControlledExecutor = (input) => {
      count += 1;
      const stdout = count === 1
        ? JSON.stringify(proposal(action()))
        : count === 2
          ? "agent says verified"
          : "not verified";
      const result: CapturedProcess = {
        executable: input.executable,
        arguments: input.arguments,
        exitCode: count === 3 ? 1 : 0,
        signal: null,
        outputBytes: Buffer.byteLength(stdout),
        stdout,
        stderr: "",
      };
      return Effect.succeed(result);
    };
    const error = await Effect.runPromise(resolveWith(
      executor,
      directory,
      "agent-apply",
    ).pipe(Effect.flip));
    expect(error._tag).toBe("AgentVerificationError");
  });

  it("redacts configured secrets from tasks, proposals, and recorded harness output", async () => {
    const secret = "sensitive-value";
    const recording = new RecordingExecutor({
      summary: `resolved with ${secret}`,
      actions: [],
    });
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-propose",
        task: task(directory, {
          observedEvidence: [`token=${secret}`],
        }),
        harness: harness(directory),
        secrets: [secret],
      }));
    expect(result.outcome).toBe("proposed");
    if (result.outcome !== "proposed") return;
    expect(result.task.observedEvidence).toEqual(["token=[REDACTED]"]);
    expect(result.proposal.summary).toBe("resolved with [REDACTED]");
    expect(result.harness.stdout).not.toContain(secret);
  });

  it("enforces the aggregate raw byte budget across multiple actions", async () => {
    const secret = "long-secret-".repeat(8);
    const actions = [
      action(),
      action(),
    ];
    let count = 0;
    const executor: ControlledExecutor = (input) => {
      count += 1;
      const stdout = count === 1
        ? JSON.stringify({ summary: "two bounded actions", actions })
        : count === 4
        ? "verified"
        : secret;
      return Effect.succeed({
        executable: input.executable,
        arguments: input.arguments,
        exitCode: 0,
        signal: null,
        outputBytes: Buffer.byteLength(stdout),
        stdout: stdout.replaceAll(secret, "[REDACTED]"),
        stderr: "",
      });
    };
    const error = await Effect.runPromise(makeAgentResolver(executor).resolve({
        policy: "agent-apply",
        task: task(directory, { outputLimitBytes: 400 }),
        harness: harness(directory),
        secrets: [secret],
      }).pipe(
      Effect.flip,
    ));
    expect(error).toBeInstanceOf(AgentOutputLimitError);
    expect(count).toBe(3);
  });

  it("resolves symlinks incrementally before applying .. segments in prospectiveRealPath and authorization", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "canonfig-agent-symlink-outside-")));
    try {
      const deep = join(outside, "deep", "sub");
      await mkdir(deep, { recursive: true });
      await symlink(deep, join(directory, "link"));
      expect(await prospectiveRealPath(`${join(directory, "link")}/../secret`)).toBe(join(outside, "deep", "secret"));
      expect(await prospectiveRealPath("link/../secret", directory)).toBe(join(outside, "deep", "secret"));

      await symlink(join(outside, "missing", "sub"), join(directory, "dangling"));
      expect(await prospectiveRealPath(`${join(directory, "dangling")}/../secret`)).toBe(join(outside, "missing", "secret"));
      expect(await prospectiveRealPath(`${join(directory, "missing", "a")}/../b`)).toBe(join(directory, "missing", "b"));

      await symlink(join(directory, "loop-b"), join(directory, "loop-a"));
      await symlink(join(directory, "loop-a"), join(directory, "loop-b"));
      await expect(prospectiveRealPath(join(directory, "loop-a"))).rejects.toMatchObject({ code: "ELOOP" });

      for (const escapingArgument of ["link/../secret", `${join(directory, "link")}/../secret`, "dangling/../secret", "./loop-a", join(directory, "loop-a")]) {
        const denied = await Effect.runPromise(
          authorizeAction(action({ arguments: [escapingArgument] }), task(directory), harness(directory)).pipe(Effect.flip),
        );
        expect(denied).toMatchObject({ capability: "path" });
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("resolves relative workingDirectory once to a canonical absolute path and binds execution to it", async () => {
    const relativeName = "nonexistent-double-resolve-check";
    const doubleResolved = resolve(process.cwd(), relativeName, relativeName);
    const doubleResolveTask = task(doubleResolved, {
      allowedPaths: [doubleResolved],
      allowedExecutables: [join(directory, "tool"), join(directory, "verify")],
      verification: { command: [join(directory, "verify")] },
    });
    const doubleResolveHarness = {
      ...harness(doubleResolved, [join(directory, "tool"), join(directory, "verify")]),
      allowedPaths: [doubleResolved],
    };
    const denied = await Effect.runPromise(
      authorizeAction(
        action({ executable: join(directory, "tool"), workingDirectory: relativeName }),
        doubleResolveTask,
        doubleResolveHarness,
      ).pipe(Effect.flip),
    );
    expect(denied).toMatchObject({ capability: "path" });

    const relativeAllowed = relative(process.cwd(), directory);
    const recording = new RecordingExecutor(proposal(action({ workingDirectory: relativeAllowed })));
    const result = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
      policy: "agent-apply",
      task: task(directory),
      harness: harness(directory),
    }));
    expect(result.outcome).toBe("applied");
    expect(recording.invocations[1]?.workingDirectory).toBe(directory);
  });

  it("validates verification workingDirectory against harness allowedPaths", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "canonfig-verify-outside-")));
    try {
      const outsideLink = join(directory, "verify-link");
      await symlink(outside, outsideLink);
      for (const badPaths of [[outside, directory], [], [outsideLink]] as const) {
        const recording = new RecordingExecutor({ summary: "no actions", actions: [] });
        const denied = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
          policy: "agent-apply",
          task: task(directory, { allowedPaths: [...badPaths] }),
          harness: harness(directory),
        }).pipe(Effect.flip));
        expect(denied).toMatchObject({ capability: "path" });
        expect(recording.invocations).toHaveLength(1);
      }

      const recording = new RecordingExecutor(proposal(action()));
      const applied = await Effect.runPromise(makeAgentResolver(recording.execute).resolve({
        policy: "agent-apply",
        task: task(directory, { allowedPaths: [relative(process.cwd(), directory)] }),
        harness: harness(directory),
      }));
      expect(applied.outcome).toBe("applied");
      expect(recording.invocations[2]?.workingDirectory).toBe(directory);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("expands tilde paths against homedir and rejects ~user paths", async () => {
    const home = await realpath(homedir());
    expect(await prospectiveRealPath(join(home, "sub"))).toBe(join(home, "sub"));
    for (const tildeArgument of ["~", "~/.ssh/id_rsa", "--output=~/.ssh/id_rsa", "~root/.ssh/id_rsa", "~otheruser"]) {
      const denied = await Effect.runPromise(
        authorizeAction(action({ arguments: [tildeArgument] }), task(directory), harness(directory)).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "path" });
    }
    const deniedUserEvenUnderRoot = await Effect.runPromise(
      authorizeAction(
        action({ arguments: ["~root/.ssh/id_rsa"] }),
        task(directory, { allowedPaths: ["/"] }),
        { ...harness(directory), allowedPaths: ["/"] },
      ).pipe(Effect.flip),
    );
    expect(deniedUserEvenUnderRoot).toMatchObject({ capability: "path" });
  });

  it("rejects leading or trailing whitespace on npm operands bypassing origin or path bounds", async () => {
    const npm = join(directory, "npm");
    await writeFile(npm, "#!/bin/sh\nexit 0\n");
    await chmod(npm, 0o755);
    const allowedExecutables = [npm, "verify"];
    const boundedTask = task(directory, {
      allowedExecutables,
      allowedOrigins: ["https://packages.example.test"],
    });
    const boundedHarness = {
      ...harness(directory, allowedExecutables),
      allowedOrigins: ["https://packages.example.test"],
    };

    for (const remoteSpec of [
      " github:owner/repo",
      "  owner/repo",
      "owner/repo ",
      " npm:owner/repo",
      " npm:alias@github:owner/repo",
      " git+ssh://git@github.com/owner/repo.git",
      " git@github.com:owner/repo.git",
    ]) {
      const denied = await Effect.runPromise(
        authorizeAction(
          action({ executable: npm, arguments: ["install", "--registry=https://packages.example.test", remoteSpec] }),
          boundedTask,
          boundedHarness,
        ).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "network-origin" });
    }

    for (const pathSpec of [" file:../private-package", "  ../private-package"]) {
      const denied = await Effect.runPromise(
        authorizeAction(
          action({ executable: npm, arguments: ["install", "--offline", pathSpec] }),
          boundedTask,
          boundedHarness,
        ).pipe(Effect.flip),
      );
      expect(denied).toMatchObject({ capability: "path" });
    }

    const leadingSpaceFlag = await Effect.runPromise(
      authorizeAction(
        action({ executable: npm, arguments: ["install", "--registry=https://packages.example.test", " --ignore-scripts=false"] }),
        boundedTask,
        boundedHarness,
      ).pipe(Effect.flip),
    );
    expect(leadingSpaceFlag).toMatchObject({ capability: "nested-command-launcher" });
  });

  it("checks attached path operands on short options without rejecting normal flags", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "canonfig-short-opt-outside-")));
    try {
      await symlink(outside, join(directory, "escape"));
      for (const escapingOption of [
        "-o/etc/passwd",
        "-f../outside",
        "-C/etc",
        "-C..",
        "-o~/.ssh/id_rsa",
        "-ofile:../outside",
        "-vf../outside",
        "-vo~/.ssh/id_rsa",
        "-oescape",
        "-fescape/file",
      ]) {
        const denied = await Effect.runPromise(
          authorizeAction(action({ arguments: [escapingOption] }), task(directory), harness(directory)).pipe(Effect.flip),
        );
        expect(denied, escapingOption).toMatchObject({ capability: "path" });
      }

      await expect(Effect.runPromise(
        authorizeAction(
          action({ arguments: ["-v", "-rf", "-fsubdir/file.txt", "-o./inside.txt"] }),
          task(directory),
          harness(directory),
        ),
      )).resolves.toBeUndefined();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects Windows UNC paths outside matching explicit UNC roots", async () => {
    expect(pathWithin("\\\\evil\\share\\file", "/")).toBe(false);
    expect(pathWithin("\\\\evil\\share\\file", "/tmp/allowed")).toBe(false);
    expect(pathWithin("\\\\evil\\share\\file", "C:\\allowed")).toBe(false);
    expect(pathWithin("\\\\evil\\share\\file", "\\\\good\\share")).toBe(false);
    expect(pathWithin("\\\\evil\\share2\\file", "\\\\evil\\share")).toBe(false);
    expect(pathWithin("\\\\?\\C:\\Windows", "\\\\?\\C:\\")).toBe(false);
    expect(pathWithin("\\\\server\\share\\sub\\file", "\\\\SERVER\\SHARE")).toBe(true);
    expect(pathWithin("\\\\server\\share\\sub\\..\\other", "\\\\server\\share\\sub")).toBe(false);

    const denied = await Effect.runPromise(
      authorizeAction(
        action({ arguments: ["\\\\evil\\share\\file"] }),
        task(directory, { allowedPaths: ["/"] }),
        { ...harness(directory), allowedPaths: ["/"] },
      ).pipe(Effect.flip),
    );
    expect(denied).toMatchObject({ capability: "path" });
  });

  it("redacts resolved harness secretBindings values from AgentResolutionError instances", async () => {
    const boundSecret = "bound-harness-secret-do-not-leak";
    const resolveBindings = () => Effect.succeed([{ name: "HARNESS_TOKEN", value: boundSecret }]);
    const boundHarness = {
      ...harness(directory),
      secretBindings: [{ name: "HARNESS_TOKEN", secret: "shared-harness-token" }],
    };

    const invalidResponseExecutor: ControlledExecutor = () =>
      Effect.fail(new AgentProcessError({
        executable: join(directory, "tool"),
        message: `crash echoing ${boundSecret}`,
      }));
    const processError = await Effect.runPromise(makeAgentResolver(invalidResponseExecutor, resolveBindings).resolve({
      policy: "agent-propose",
      task: task(directory),
      harness: boundHarness,
    }).pipe(Effect.flip));
    expect(JSON.stringify(processError)).not.toContain(boundSecret);
    expect(JSON.stringify(processError)).toContain("[REDACTED]");

    const deniedProposalExecutor: ControlledExecutor = (input) => {
      const stdout = JSON.stringify(proposal(action({ executable: `denied-${boundSecret}` })));
      return Effect.succeed({
        executable: input.executable,
        arguments: input.arguments,
        exitCode: 0,
        signal: null,
        outputBytes: Buffer.byteLength(stdout),
        stdout,
        stderr: "",
      });
    };
    const deniedError = await Effect.runPromise(makeAgentResolver(deniedProposalExecutor, resolveBindings).resolve({
      policy: "agent-propose",
      task: task(directory),
      harness: boundHarness,
    }).pipe(Effect.flip));
    expect(deniedError).toBeInstanceOf(DeniedAgentCapabilityError);
    expect(JSON.stringify(deniedError)).not.toContain(boundSecret);

    const failingVerificationExecutor: ControlledExecutor = (input) => {
      const isHarness = input.executable === process.execPath;
      const stdout = isHarness ? JSON.stringify({ summary: "ok", actions: [] }) : "";
      const stderr = isHarness ? "" : `verify failed with ${boundSecret}`;
      return Effect.succeed({
        executable: input.executable,
        arguments: input.arguments,
        exitCode: isHarness ? 0 : 1,
        signal: null,
        outputBytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
        stdout,
        stderr,
      });
    };
    const verificationError = await Effect.runPromise(makeAgentResolver(failingVerificationExecutor, resolveBindings).resolve({
      policy: "agent-apply",
      task: task(directory, { verification: { command: ["verify", boundSecret], expectContains: "ok" } }),
      harness: boundHarness,
    }).pipe(Effect.flip));
    expect(verificationError._tag).toBe("AgentVerificationError");
    expect(JSON.stringify(verificationError)).not.toContain(boundSecret);
    expect(JSON.stringify(verificationError)).toContain("[REDACTED]");
  });
});

describe("real controlled subprocess", () => {
  it("runs a custom harness with its own argv, the task on stdin, and its stdout as the proposal", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-custom-harness-"));
    try {
      const proposed = JSON.stringify(proposal(action()));
      // Answers only when called with exactly `run --plan` and given a v1 task document.
      const agent = join(root, "my-agent");
      await writeFile(agent, [
        "#!/bin/sh",
        // The harness PATH is the sandbox root, so the agent names `cat` absolutely.
        "input=$(/bin/cat)",
        `[ "$#" = 2 ] && [ "$1" = run ] && [ "$2" = --plan ] || { echo bad-argv; exit 0; }`,
        `case "$input" in *canonfig.agent-task/v1*) printf '%s' '${proposed}' ;; *) echo no-task ;; esac`,
        "",
      ].join("\n"));
      // Proposals are checked against the bounds even when only proposed, so the task's
      // `tool` and `verify` must resolve inside the sandbox.
      await Promise.all(["tool", "verify"].map((name) => writeFile(join(root, name), "#!/bin/sh\n")));
      await Promise.all(["my-agent", "tool", "verify"].map((name) => chmod(join(root, name), 0o755)));
      const resolve = (args: ReadonlyArray<string>) => Effect.runPromise(defaultAgentResolver.resolve({
          policy: "agent-propose",
          task: task(root),
          harness: { ...harness(root), harness: "custom", executable: agent, arguments: args },
        }).pipe(
      Effect.match({ onFailure: (error) => ({ outcome: "error", error }), onSuccess: (outcome) => outcome }),
    ));

      const ok = await resolve(["run", "--plan"]);
      expect(ok).toMatchObject({ outcome: "proposed", proposal: { summary: "bounded resolution" } });
      // Output that is not a proposal never becomes one.
      const wrong = await resolve(["run"]);
      expect(wrong.outcome).not.toBe("proposed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("injects non-interactive script-safe defaults and clears ambient overrides for package managers", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-pm-env-"));
    try {
      const uvFixture = join(root, "uv");
      await writeFile(
        uvFixture,
        [
          `#!${process.execPath}`,
          "process.stdout.write(JSON.stringify({",
          "  CI: process.env.CI,",
          "  GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,",
          "  UV_NO_BUILD: process.env.UV_NO_BUILD,",
          "  UV_PYTHON_DOWNLOADS: process.env.UV_PYTHON_DOWNLOADS,",
          "  UV_CONFIG_FILE: process.env.UV_CONFIG_FILE,",
          "  HTTP_PROXY: process.env.HTTP_PROXY ?? null,",
          "}));",
          "",
        ].join("\n"),
      );
      await chmod(uvFixture, 0o755);
      const result = await Effect.runPromise(executeControlledProcess({
        executable: uvFixture,
        arguments: ["tool", "install", "ruff"],
        workingDirectory: root,
        environment: [{ name: "HTTP_PROXY", value: "http://proxy.invalid:8080" }, { name: "UV_NO_BUILD", value: "0" }],
        timeoutMilliseconds: 5_000,
        maximumInputBytes: 0,
        maximumOutputBytes: 4_096,
        secrets: [],
      }));
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        CI: "1",
        GIT_TERMINAL_PROMPT: "0",
        UV_NO_BUILD: "1",
        UV_PYTHON_DOWNLOADS: "never",
        UV_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
        HTTP_PROXY: null,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([0, 23])("survives an early stdin close from an exit-%s child", (exitCode) => {
    const moduleUrl = new URL("../src/agent/controlled-executor.ts", import.meta.url).href;
    const script = `
      import { Effect } from "effect";
      import { executeControlledProcess } from ${JSON.stringify(moduleUrl)};
      const result = await Effect.runPromise(executeControlledProcess({
        executable: process.execPath,
        arguments: ["-e", ${JSON.stringify(`console.error("early exit"); process.exit(${exitCode});`)}],
        standardInput: new Uint8Array(2 * 1024 * 1024),
        maximumInputBytes: 3 * 1024 * 1024,
        maximumOutputBytes: 1024,
        timeoutMilliseconds: 5000,
        secrets: [],
      }).pipe(Effect.match({
        onSuccess: value => ({ ok: true, ...value }),
        onFailure: error => ({ ok: false, tag: error._tag, message: error.message }),
      })));
      console.log(JSON.stringify(result));
    `;
    const output = execFileSync(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 15000 });
    const result = JSON.parse(output);
    if (exitCode === 0) {
      expect(result).toMatchObject({ ok: false, tag: "AgentProcessError" });
    } else {
      expect(result).toMatchObject({ ok: true, exitCode, stderr: "early exit\n" });
    }
  });

  it("enforces input byte limits", async () => {
    const error = await Effect.runPromise(executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", ""],
      standardInput: new TextEncoder().encode("too large"),
      timeoutMilliseconds: 2_000,
      maximumInputBytes: 2,
      maximumOutputBytes: 1_000,
      secrets: [],
    }).pipe(Effect.flip));
    expect(error).toBeInstanceOf(AgentInputLimitError);
  });

  it("enforces timeout", async () => {
    const error = await Effect.runPromise(executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", "setTimeout(() => {}, 10_000)"],
      timeoutMilliseconds: 25,
      maximumInputBytes: 0,
      maximumOutputBytes: 1_000,
      secrets: [],
    }).pipe(Effect.flip));
    expect(error).toBeInstanceOf(AgentExecutionTimeoutError);
  });

  it("terminates descendant processes at timeout", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-agent-process-tree-"));
    const marker = join(root, "descendant.pid");
    let descendantProcessId: number | undefined;
    try {
      const script = [
        "const { spawn } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "writeFileSync(process.argv[1], String(child.pid));",
        "setInterval(() => {}, 1000);",
      ].join("");
      const error = await Effect.runPromise(executeControlledProcess({
        executable: process.execPath,
        arguments: ["-e", script, marker],
        timeoutMilliseconds: 500,
        maximumInputBytes: 0,
        maximumOutputBytes: 1_000,
        secrets: [],
      }).pipe(Effect.flip));
      expect(error).toBeInstanceOf(AgentExecutionTimeoutError);
      descendantProcessId = Number(await readFile(marker, "utf8"));
      await waitForProcessExit(descendantProcessId);
    } finally {
      if (descendantProcessId !== undefined) {
        try {
          process.kill(descendantProcessId, "SIGKILL");
        } catch {
          // The bounded process tree was already terminated.
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces cancellation", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 25);
    const error = await Effect.runPromise(executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", "setTimeout(() => {}, 10_000)"],
      timeoutMilliseconds: 2_000,
      maximumInputBytes: 0,
      maximumOutputBytes: 1_000,
      secrets: [],
      signal: controller.signal,
    }).pipe(Effect.flip));
    expect(error).toBeInstanceOf(AgentExecutionCancelledError);
  });

  it("observes cancellation between construction and process start", async () => {
    const controller = new AbortController();
    const execution = executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMilliseconds: 100,
      maximumInputBytes: 0,
      maximumOutputBytes: 1_000,
      secrets: [],
      signal: controller.signal,
    });
    controller.abort();
    const error = await Effect.runPromise(execution.pipe(Effect.flip));
    expect(error).toBeInstanceOf(AgentExecutionCancelledError);
  });
  it("settles a failed spawn through close without leaking its timeout", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-agent-failed-spawn-"));
    try {
      const error = await Effect.runPromise(executeControlledProcess({
        executable: join(root, "missing-executable"),
        arguments: [],
        timeoutMilliseconds: 100,
        maximumInputBytes: 0,
        maximumOutputBytes: 1_000,
        secrets: [],
      }).pipe(Effect.flip));
      expect(error).toBeInstanceOf(AgentProcessError);
      expect(error.message).toContain("ENOENT");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("keeps the output-limit cause when timeout fires before native close", async () => {
    // A detached descendant holds the real stdout pipe open after its parent
    // is killed. Fake timers cannot advance that OS-owned close notification.
    const script = [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 750)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
      "process.stdout.write('x'.repeat(2000));",
      "setInterval(() => {}, 1000);",
    ].join("");
    const error = await Effect.runPromise(executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", script],
      timeoutMilliseconds: 500,
      maximumInputBytes: 0,
      maximumOutputBytes: 1_000,
      secrets: [],
    }).pipe(Effect.flip));
    expect(error).toBeInstanceOf(AgentOutputLimitError);
  });

  it("enforces combined stdout and stderr output limits", async () => {
    const error = await Effect.runPromise(executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", "process.stdout.write('x'.repeat(600)); process.stderr.write('y'.repeat(600))"],
      timeoutMilliseconds: 2_000,
      maximumInputBytes: 0,
      maximumOutputBytes: 1_000,
      secrets: [],
    }).pipe(Effect.flip));
    expect(error).toBeInstanceOf(AgentOutputLimitError);
  });

  it("redacts secrets from stdout and stderr", async () => {
    const secret = "top-secret-token";
    const result = await Effect.runPromise(executeControlledProcess({
      executable: process.execPath,
      arguments: ["-e", `process.stdout.write('${secret}'); process.stderr.write('${secret}')`],
      timeoutMilliseconds: 2_000,
      maximumInputBytes: 0,
      maximumOutputBytes: 1_000,
      secrets: [secret],
    }));
    expect(result.stdout).toBe("[REDACTED]");
    expect(result.stderr).toBe("[REDACTED]");
  });

  it("runs a real shell-free fixture with argv preserved", async () => {
    const output = join(tmpdir(), `canonfig-agent-output-${String(process.pid)}.txt`);
    const script = join(tmpdir(), `canonfig-agent-fixture-${String(process.pid)}.mjs`);
    await writeFile(script, "import { writeFile } from 'node:fs/promises'; await writeFile(process.argv[2], process.argv[3]);");
    try {
      const result = await Effect.runPromise(executeControlledProcess({
        executable: process.execPath,
        arguments: [script, output, "literal;not-a-shell-command"],
        timeoutMilliseconds: 2_000,
        maximumInputBytes: 0,
        maximumOutputBytes: 1_000,
        secrets: [],
      }));
      expect(result.exitCode).toBe(0);
    } finally {
      await rm(script, { force: true });
      await rm(output, { force: true });
    }
  });
});
