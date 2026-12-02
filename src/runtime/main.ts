#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import { exitForReplacement, managedCommandLease, type ManagedCommandLease } from "./self-update/coordination.ts";

import type * as EffectModule from "effect";

import type { CliIo } from "../cli/cli.ts";
import { CliExitCode } from "../cli/exit-codes.ts";
import { helpOrVersion } from "../cli/help.ts";
import { installCommandLog, observedSignalExitCode } from "../logging/command-log.ts";
import { supportedNodeVersions, nodeRuntimeIsSupported } from "./build-identity.ts";
import {
  isSkillsCommand,
  isReportIssueCommand,
  skillsArguments,
  installerArguments,
  groupHelpRequested,
  noninteractiveArguments,
  secretsArguments,
  isInstallerCommand,
  isSecretsCommand,
} from "./command-routing.ts";
import {
  EnrollmentInputError,
  isPrivateEnrollmentCommand,
  isPublicEnrollmentCommand,
  privateEnrollmentArguments,
  readEnrollmentInput,
} from "./enrollment-input.ts";

/**
 * Until runMain hands SIGINT and SIGTERM to the Effect runtime, a signal exits
 * with its conventional status (130/143); the command log's exit listener
 * records that same status. Without this, a signal that arrived while a command
 * graph was still being imported either killed the process before the command
 * log listened, or was re-raised by the command log's handler with nothing
 * left to catch it: either way the process died by the signal instead of
 * exiting 143. Registered before the command log so its listener runs first.
 */
const exitBeforeRuntime = (signal: NodeJS.Signals): void => {
  process.exit(signal === "SIGINT" ? 130 : 143);
};
process.on("SIGINT", exitBeforeRuntime);
process.on("SIGTERM", exitBeforeRuntime);
if (process.platform === "win32") {
  // NodeRuntime handles SIGINT/SIGTERM only. Forward console events in-process:
  // process.kill would force termination on Windows without running finalizers.
  process.on("SIGBREAK", () => process.emit("SIGINT", "SIGINT"));
  // Windows may still force termination about ten seconds after console close.
  process.on("SIGHUP", () => process.emit("SIGTERM", "SIGTERM"));
}

const originalArguments = process.argv.slice(2);
const { args: arguments_, noInput } = noninteractiveArguments(originalArguments);
const toolCommand = arguments_[0] === "tool";
const toolSeparator = toolCommand ? arguments_.indexOf("--") : -1;
const canonfigArguments = toolSeparator < 0 ? arguments_ : arguments_.slice(0, toolSeparator);
const format = canonfigArguments.includes("--json") ? "json" : "human";
const selfUpdateCommand = arguments_.filter((arg) => arg !== "--json")[0] === "self-update";
const installedRoot = fileURLToPath(new URL("../../", import.meta.url));
let lease: ManagedCommandLease | undefined;
// Supported installed commands hold a lease before loading a command graph,
// even with standalone updates off. Long-lived workers defer fleet activation.
if (!selfUpdateCommand) {
  try {
    lease = managedCommandLease(installedRoot);
    process.once("exit", lease.close);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const {renderCliResult}=await import("../cli/render.ts");
    process.stderr.write(renderCliResult({
      command: "runtime", message, exitCode: CliExitCode.usageOrConfiguration,
    }, format));
    process.exit(2);
  }
}
// Capture only the original non-secret command line, before reading stdin.
installCommandLog(canonfigArguments);

const nodeCliIo: CliIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
  setExitCode: (exitCode) => {
    process.exitCode = exitCode;
  },
};


/**
 * Runs one program under the Effect runtime, which is loaded only here.
 *
 * Every module below Effect is imported dynamically on purpose, not by
 * accident: starting the CLI used to cost about 200 ms before any command
 * ran, most of it compiling Effect and every command graph that this module
 * imported statically. Help and `--version` now load neither, and each
 * command loads only its own graph.
 *
 * NodeRuntime.runMain turns SIGINT and SIGTERM into an interrupt, which the
 * default teardown reports as 130. The command log has already recorded the
 * signal's own status (143 for SIGTERM), so a signalled command exits with it.
 */
const runMain = async (
  program: (effect: typeof EffectModule) => EffectModule.Effect.Effect<unknown, unknown>,
  command: string,
): Promise<void> => {
  const [effect, NodeRuntime] = await Promise.all([
    import("effect"),
    // Imported under canonfig's own npm alias: an in-place upgrade over an
    // older tree kept stale top-level Effect packages that resolved a
    // different `effect`, and a fresh install name is the one npm always
    // re-places.
    import("@canonfig/effect-platform-node-shared/NodeRuntime"),
  ]);
  const teardown: EffectModule.Runtime.Teardown = (exit, onExit) =>
    effect.Runtime.defaultTeardown(exit, (code) => onExit(observedSignalExitCode() ?? code));
  // Keep startup handlers until every asynchronous import has completed.
  const [{ runtimeFailureResult }, { renderCliResult }] = await Promise.all([
    import("./failure-output.ts"),
    import("../cli/render.ts"),
  ]);
  process.removeListener("SIGINT", exitBeforeRuntime);
  process.removeListener("SIGTERM", exitBeforeRuntime);
  NodeRuntime.runMain(program(effect).pipe(effect.Effect.catchCause((cause) => {
    if (effect.Cause.hasInterruptsOnly(cause)) return effect.Effect.failCause(cause);
    const result = runtimeFailureResult(cause, command, process.env.CANONFIG_DEBUG === "1");
    return effect.Effect.sync(() => {
      nodeCliIo.writeStderr(renderCliResult(result, format));
      nodeCliIo.setExitCode(result.exitCode);
    });
  })), { teardown });
};

const writeUsageFailure = async (message: string): Promise<void> => {
  const { renderUsageFailure } = await import("../cli/render.ts");
  nodeCliIo.writeStderr(renderUsageFailure(message, format));
  nodeCliIo.setExitCode(CliExitCode.usageOrConfiguration);
};

// Help and --version are answered here, before any command graph loads. The
// groups with their own dispatchers answer their own help, and a positional
// invitation is refused below even when --help accompanies it.
const explicitHelp = groupHelpRequested(canonfigArguments);
const globalVersion = !explicitHelp && (canonfigArguments.includes("--version") || canonfigArguments.includes("-V"));
const separateDispatcher = selfUpdateCommand || isSecretsCommand(arguments_)
  || isInstallerCommand(arguments_) || isSkillsCommand(arguments_);
const early = isPublicEnrollmentCommand(arguments_) || (separateDispatcher && !globalVersion && !(explicitHelp && format === "json"))
  ? undefined
  : helpOrVersion(canonfigArguments);

if (early !== undefined) {
  // Help lists every command group, including the private enrollment pipe and
  // installer bindings, so nothing is appended here.
  nodeCliIo.writeStdout(`${early.text}\n`);
  nodeCliIo.setExitCode(early.exitCode);
} else if (
  !nodeRuntimeIsSupported(process.versions.node)
  && !canonfigArguments.includes("--help")
  && !canonfigArguments.includes("-h")
  && !(isSecretsCommand(arguments_) && arguments_.length === 1)
  && !isPublicEnrollmentCommand(arguments_)
) {
  // A layer import can require node:sqlite before setup's preflight runs.
  // Reject the runtime before any command graph or credential input loads.
  const { renderCliResult } = await import("../cli/render.ts");
  nodeCliIo.writeStderr(renderCliResult({
    command: "runtime",
    message: `Node.js ${process.versions.node} is unsupported; Canonfig requires Node.js ${supportedNodeVersions}. Install a supported Node.js runtime, then retry.`,
    exitCode: CliExitCode.humanActionRequired,
  }, format));
  nodeCliIo.setExitCode(CliExitCode.humanActionRequired);
} else if (isReportIssueCommand(arguments_)) {
  const [{ runReportIssueCli }, { runCancellablePromise }] = await Promise.all([
    import("../cli/report-issue.ts"), import("./cancellable-promise.ts"),
  ]);
  await runMain(() => runCancellablePromise((signal) =>
    runReportIssueCli(arguments_, nodeCliIo, process.stdin, format, signal)
  ), "report-issue");
} else if (selfUpdateCommand) {
  const [{ runSelfUpdateCli }, { runCancellablePromise }] = await Promise.all([
    import("./self-update/cli.ts"), import("./cancellable-promise.ts"),
  ]);
  const index = arguments_.indexOf("self-update");
  await runMain(() => runCancellablePromise((signal) => runSelfUpdateCli(arguments_.filter((_, i) => i !== index), installedRoot, nodeCliIo, signal)), "self-update");
} else if (isSecretsCommand(arguments_)) {
  const secretsArgv = secretsArguments(arguments_);
  const secrets = await import("../secrets/cli.ts");
  if (secrets.secretsHelpRequested(secretsArgv)) {
    // Help reads no state: answer it without opening state.sqlite.
    secrets.writeSecretsHelp(secretsArgv, nodeCliIo);
  } else {
    // The secret runtime layer is loaded late to keep sqlite out of the
    // static graph.
    const { secretRuntimeLayer } = await import("../secrets/runtime-layer.ts");
    await runMain((effect) =>
      secrets.runSecretsCli(secretsArgv, nodeCliIo, process.stdin, noInput).pipe(
        effect.Effect.provide(secretRuntimeLayer()),
      ),
      `secrets.${secretsArgv.filter((value) => value !== "--json")[0] ?? "help"}`,
    );
  }
} else if (isSkillsCommand(arguments_)) {
  const argv = skillsArguments(arguments_);
  const { runSkillsCli } = await import("../skills/cli.ts");
  await runMain((effect) => effect.Effect.promise((signal) => runSkillsCli(argv, nodeCliIo, signal, lease)), `skills.${argv.filter((value) => value !== "--json")[0] ?? "help"}`);
} else if (arguments_[0] === "mcp" && arguments_[1] === "proxy") {
  const [{ runMcpProxy }, { runtimeMachineLayer }] = await Promise.all([
    import("./mcp-proxy.ts"), import("./layers.ts"),
  ]);
  await runMain(({ Effect }) => runMcpProxy(arguments_.slice(1), (message) => {
    lease?.becomeResident(exitForReplacement(nodeCliIo.writeStderr));
    nodeCliIo.writeStdout(message);
  }, lease?.hold).pipe(
    Effect.provide(runtimeMachineLayer()),
    Effect.catch((error) => Effect.sync(() => {
      nodeCliIo.writeStderr(`${error.message}\n`);
      nodeCliIo.setExitCode(error.exitCode);
    })),
  ), "mcp.proxy");
} else if (arguments_[0] === "mcp") {
  // This protocol worker owns signal forwarding, not the Effect CLI runtime.
  const { runMcpCli } = await import("./mcp-run.ts");
  process.removeListener("SIGINT", exitBeforeRuntime);
  process.removeListener("SIGTERM", exitBeforeRuntime);
  nodeCliIo.setExitCode(await runMcpCli(arguments_.slice(1), lease?.close));
} else if (toolCommand) {
  const { runToolCli } = await import("./tool-run.ts");
  process.removeListener("SIGINT", exitBeforeRuntime);
  process.removeListener("SIGTERM", exitBeforeRuntime);
  nodeCliIo.setExitCode(await runToolCli(arguments_.slice(1), lease?.close));
} else if (isInstallerCommand(arguments_)) {
  const installer = await import("./installer-cli.ts");
  const installerArgv = installerArguments(arguments_);
  if (installer.installerHelpRequested(installerArgv)) {
    // Building the machine layer reads the enrolled credential policy from
    // state.sqlite, and help needs neither.
    installer.writeInstallerHelp(nodeCliIo);
  } else {
    const { runtimeMachineLayer } = await import("./layers.ts");
    await runMain((effect) =>
      installer.runInstallerCli(installerArgv, nodeCliIo).pipe(
        effect.Effect.provide(runtimeMachineLayer()),
      ),
      `installer.${installerArgv.filter((value) => value !== "--json")[0] ?? "help"}`,
    );
  }
// Exposure refusal precedes private dispatch: a positional token is already
// exposed through argv even when `--stdin` or `--help` accompany it.
} else if (isPublicEnrollmentCommand(arguments_)) {
  // The invitation is a single-use secret: refuse it as an argument, where
  // the process listing and shell history would expose it to other local
  // users. The exposed envelope must not be reused over the pipe either: a
  // local observer may have copied it and could win the single-use race.
  await writeUsageFailure(
    "follower enroll no longer accepts the invitation as an argument; treat this envelope as exposed, discard it, issue a fresh invitation, and enroll over the pipe: cat ./canonfig-invite | canonfig follower enroll --stdin --name <name>",
  );
} else if (isPrivateEnrollmentCommand(arguments_)) {
  const [{ evaluateCli, runCli }, { renderUsageFailure }] = await Promise.all([
    import("../cli/cli.ts"),
    import("../cli/render.ts"),
  ]);
  await runMain(({ Effect }) =>
    Effect.tryPromise({
      try: async (signal) => {
        const nonSecretArguments = privateEnrollmentArguments(arguments_);
        const invitation = await readEnrollmentInput(process.stdin, { signal });
        // This in-memory argv goes through the existing invitation validation,
        // TLS pinning, enrollment, and recovery contract. process.argv is never
        // modified and no child process receives the invitation in its argv.
        return [...nonSecretArguments, invitation];
      },
      catch: (cause) => cause instanceof EnrollmentInputError
        ? cause
        : new EnrollmentInputError("Private enrollment input could not be read"),
    }).pipe(
      Effect.catch((error) => Effect.sync(() => {
        nodeCliIo.writeStderr(renderUsageFailure(error.message, format));
        nodeCliIo.setExitCode(CliExitCode.usageOrConfiguration);
        return undefined;
      })),
      Effect.flatMap((invocation) => {
        if (invocation === undefined) return Effect.void;
        const checked = evaluateCli(invocation);
        if (checked._tag !== "Command") {
          return Effect.sync(() => {
            nodeCliIo.writeStderr(renderUsageFailure(
              checked._tag === "InvalidInput" ? checked.message : "Invalid private enrollment command",
              format,
            ));
            nodeCliIo.setExitCode(CliExitCode.usageOrConfiguration);
          });
        }
        return Effect.promise(() => import("./layers.ts")).pipe(
          Effect.flatMap(({ runtimeLayer }) =>
            runCli(invocation, nodeCliIo).pipe(Effect.provide(runtimeLayer()))
          ),
          Effect.asVoid,
        );
      }),
    ),
    "follower.enroll",
  );
} else {
  const { evaluateCli, runCli, commandName } = await import("../cli/cli.ts");
  const outcome = evaluateCli(originalArguments);

  if (outcome._tag === "Command") {
    await runMain((effect) =>
      effect.Effect.promise(() => import("./layers.ts")).pipe(
        effect.Effect.flatMap(({ runtimeLayer }) =>
          runCli(originalArguments, nodeCliIo, lease).pipe(
            // `source serve` is the one command that outlives its own effect:
            // it returns once the loopback server is listening and the process
            // must then stay up to serve. Waiting on the exit code rather than
            // on the command name keeps a failed serve from blocking forever on
            // a server that never came up.
            effect.Effect.flatMap((exitCode) =>
              outcome.command._tag === "SourceServe"
                  && exitCode === CliExitCode.success
                ? effect.Effect.never
                : effect.Effect.void
            ),
            effect.Effect.provide(runtimeLayer()),
          )
        ),
      ),
      commandName(outcome.command),
    );
  } else if (outcome._tag === "InvalidInput") {
    // The same renderer as the in-layer path, so a usage failure caught
    // before the runtime layer is built still honors --json.
    await writeUsageFailure(outcome.message);
  } else {
    // `early` already answered help and --version for these arguments.
    nodeCliIo.writeStdout(`${outcome.text}\n`);
    nodeCliIo.setExitCode(outcome.exitCode);
  }
}
