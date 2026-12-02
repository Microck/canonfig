import { join } from "node:path";

import { Effect } from "effect";

import { MachineState } from "../machine/machine-state.service.ts";
import { windowsNpmShimCommand } from "../machine/npm-command.ts";
import { readFolderConfig } from "../projection/folder.ts";
import { toolInstallMethods } from "../synchronization/installer-bindings.ts";
import { launchInteractiveProcess, LAUNCH_EXIT, ProcessLaunchError, resolveLaunchFields, runPreparedLaunch, withProcessEnvironment } from "./interactive-process.ts";
import { runtimeMachineLayer } from "./layers.ts";

export const prepareToolRun = (id: string, args: ReadonlyArray<string>, environment: NodeJS.ProcessEnv = process.env) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const directories = yield* machine.userDirectories().pipe(Effect.mapError(() =>
      new ProcessLaunchError("Home directory is unavailable. Check this session's home directory.", LAUNCH_EXIT.configuration)));
    const folder = join(directories.home.absolute, ".canonfig");
    const config = yield* Effect.tryPromise({
      try: () => readFolderConfig(folder),
      catch: () => new ProcessLaunchError("Cannot load ~/.canonfig/canonfig.jsonc. Check the folder with canonfig sync.", LAUNCH_EXIT.configuration),
    });
    const tool = config?.tools && Object.hasOwn(config.tools, id) ? config.tools[id] : undefined;
    if (tool === undefined) return yield* Effect.fail(new ProcessLaunchError(
      `Unknown tool ${id}. Check the tools declared in ~/.canonfig/canonfig.jsonc.`, LAUNCH_EXIT.configuration,
    ));
    if (tool.env === undefined) return yield* Effect.fail(new ProcessLaunchError(
      `Tool ${id} has no env bindings. Run its executable directly or declare tools.${id}.env.`, LAUNCH_EXIT.configuration,
    ));
    const notFound = () => new ProcessLaunchError(`Cannot find the executable for tool ${id}. Install the declared tool or check PATH.`, LAUNCH_EXIT.launch);
    const executable = tool.executable.includes("/") || tool.executable.includes("\\")
      ? yield* machine.normalizePath({ path: tool.executable }).pipe(Effect.mapError(notFound))
      : (yield* Effect.flatMap(toolInstallMethods(tool.recipes), (installMethods) =>
        machine.findExecutable({ name: tool.executable, installMethods })).pipe(Effect.mapError(notFound))).path;
    // Finish lookup before loading any secrets, so an env binding cannot change
    // which executable receives them.
    const windows = executable.platform === "windows";
    const command = { command: executable.absolute, args };
    const invocation = windows && /\.cmd$/iu.test(command.command)
      ? windowsNpmShimCommand(command) ?? command
      : command;
    const fields = yield* resolveLaunchFields(tool.env, environment, "run the tool again");
    return { ...invocation, env: withProcessEnvironment(environment, fields, windows ? "win32" : process.platform) };
  });

export const runToolCli = async (args: ReadonlyArray<string>, releaseCommandLease?: () => void): Promise<number> => {
  const [action, id, separator, ...forwarded] = args;
  if (action !== "run" || id === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(id)
    || (separator !== undefined && separator !== "--")) {
    process.stderr.write("Usage: canonfig tool run <id> [-- <args...>]\n");
    return LAUNCH_EXIT.configuration;
  }
  return runPreparedLaunch(
    () => prepareToolRun(id, forwarded).pipe(Effect.provide(runtimeMachineLayer())),
    (invocation) => launchInteractiveProcess(invocation, {
      platform: process.platform,
      onSpawn: releaseCommandLease,
      failure: (reason) => new ProcessLaunchError(reason === "batch"
        ? "Cannot launch this Windows batch file without a shell. Declare the native executable instead."
        : "Tool could not start. Check the declared executable and working directory.", LAUNCH_EXIT.launch),
    }),
    "Tool launcher failed. Check the applied folder and credential store.",
  );
};
