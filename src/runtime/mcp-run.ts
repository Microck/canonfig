import { delimiter, dirname, join } from "node:path";

import { Effect } from "effect";

import { findNpxCli, windowsNpmCommand, missingNpxMessage } from "../machine/npm-command.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { loadMcpServer } from "../projection/folder.ts";
import type { McpServer } from "../projection/model.ts";
import { runtimeMachineLayer } from "./layers.ts";
import {
  launchInteractiveProcess,
  type InteractiveInvocation,
  LAUNCH_EXIT,
  ProcessLaunchError,
  resolveLaunchFields,
  runPreparedLaunch,
  withProcessEnvironment,
} from "./interactive-process.ts";
import { validMcpRunArguments } from "./command-routing.ts";

export const MCP_REMOTE_VERSION = "0.16.6";
const missingNpxError = () => new ProcessLaunchError(missingNpxMessage, LAUNCH_EXIT.launch);

export const npxCliPath = (
  node: string, platform = process.platform, searchPath = process.env.PATH ?? "",
): string => {
  const cli = findNpxCli(node, platform, searchPath);
  if (!cli) throw missingNpxError();
  return cli;
};

/** The returned invocation is private process input, never a plan or log payload. */
export const resolveMcpInvocation = (
  server: McpServer,
  environment: NodeJS.ProcessEnv = process.env,
  node: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
) => Effect.gen(function*() {
  if (server.transport === "stdio") {
    const env = withProcessEnvironment(environment, yield* resolveLaunchFields(server.env, environment, "restart this MCP server"), platform);
    const command = windowsNpmCommand(server, env, node, platform === "win32", server.cwd ?? process.cwd());
    if (!command) return yield* Effect.fail(missingNpxError());
    return { command: command.command, args: command.args, cwd: server.cwd, env } satisfies InteractiveInvocation;
  }
  const env = { ...environment };
  // npm invokes package bins through their shebang. Pin that lookup to the
  // same Node even when a GUI-launched harness has no interactive shell PATH.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${dirname(node)}${delimiter}${env[pathKey] ?? ""}`;
  const npx = yield* Effect.try({
    try: () => npxCliPath(node, platform, env[pathKey]),
    catch: missingNpxError,
  });
  const args = [npx, "-y", "--silent", `mcp-remote@${MCP_REMOTE_VERSION}`, server.url,
    "--silent", "--transport", server.transport === "sse" ? "sse-only" : "http-only"];
  let index = 0;
  for (const [name, value] of yield* resolveLaunchFields(server.headers, environment, "restart this MCP server")) {
    const variable = `CANONFIG_MCP_HEADER_${index++}`;
    env[variable] = value;
    args.push("--header", `${name}:\${${variable}}`);
  }
  return { command: node, args, env } satisfies InteractiveInvocation;
});

/** Read only the MCP configuration, including allowed local overlays. */
export const prepareMcpRun = (name: string, environment: NodeJS.ProcessEnv = process.env) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories().pipe(Effect.mapError(() =>
      new ProcessLaunchError("Home directory is unavailable. Check this session's home directory.", LAUNCH_EXIT.configuration)));
    const folder = join(directories.home.absolute, ".canonfig");
    const server = yield* Effect.tryPromise({
      try: () => loadMcpServer(folder, name),
      // Schema failures can include authored literals. Do not print their payload.
      catch: () => new ProcessLaunchError(`Cannot load ${folder}. Check canonfig.jsonc and local/local.jsonc with canonfig sync before retrying.`, LAUNCH_EXIT.configuration),
    });
    if (server === undefined) return yield* Effect.fail(new ProcessLaunchError(
      `Unknown or disabled MCP server ${name}. Check the applied ~/.canonfig/canonfig.jsonc and allowed local overlays.`,
      LAUNCH_EXIT.configuration,
    ));
    if (server.transport !== "stdio" && server.proxy) return yield* Effect.fail(new ProcessLaunchError(
      `MCP server ${name} uses the shared HTTP proxy. Start canonfig mcp proxy and sync this machine's harnesses.`,
      LAUNCH_EXIT.configuration,
    ));
    return yield* resolveMcpInvocation(server, environment);
  });

export const launchMcp = (
  invocation: InteractiveInvocation, platform: NodeJS.Platform = process.platform, onSpawn?: () => void,
): Promise<number> => launchInteractiveProcess(invocation, {
  platform,
  onSpawn,
  failure: (reason) => new ProcessLaunchError(reason === "batch"
    ? "Windows MCP batch commands (.cmd/.bat) are not supported without a shell. Configure the native executable instead; for JavaScript servers, use node.exe with the server's JavaScript entrypoint as the first argument."
    : "MCP child could not start. Check the server command and working directory.", LAUNCH_EXIT.launch),
});

export const runMcpCli = async (args: ReadonlyArray<string>, releaseCommandLease?: () => void): Promise<number> => {
  if (!validMcpRunArguments(args)) {
    process.stderr.write("Usage: canonfig mcp run <name>\n");
    return LAUNCH_EXIT.configuration;
  }
  return runPreparedLaunch(
    () => prepareMcpRun(args[1]!).pipe(Effect.provide(runtimeMachineLayer())),
    (invocation) => launchMcp(invocation, process.platform, releaseCommandLease),
    "MCP launcher failed. Check the applied folder and credential-store availability in this session.",
  );
};
