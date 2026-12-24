import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, Layer } from "effect";

import type { RuntimeCliCommands } from "../cli/cli.ts";
import { makeGuiQueries } from "../gui/queries.ts";
import { linuxMachineStateLayer } from "../machine/linux.layer.ts";
import { macosMachineStateLayer } from "../machine/macos.layer.ts";
import type { MachineState } from "../machine/machine-state.service.ts";
import { windowsMachineStateLayer } from "../machine/windows.layer.ts";
import { makeSetupCommands } from "../setup/setup.commands.ts";
import type { StateRepository } from "../state/state-repository.service.ts";
import {
  doctorAgentFromEnvironment,
  doctorSourceFromEnvironment,
  type RuntimeLayerOptions,
} from "./command-helpers.ts";
import { makeFollowerCommands } from "./follower-commands.ts";
import { makeSourceCommands } from "./source-commands.ts";
import { runtimeStateLayer } from "./state-layer.ts";

export type { RuntimeLayerOptions } from "./command-helpers.ts";

const defaultStatePath = (options: RuntimeLayerOptions = {}): string =>
  options.statePath ?? join(homedir(), ".canonfig", "state.sqlite");

const machineLayer = (): Layer.Layer<MachineState> => {
  switch (process.platform) {
    case "darwin":
      return macosMachineStateLayer();
    case "win32":
      return windowsMachineStateLayer();
    default:
      return linuxMachineStateLayer();
  }
};

/**
 * The machine alone, for commands that only touch this machine's filesystem and
 * bounded processes. Building the full runtime layer would open the state
 * database for no reason.
 */
export const runtimeMachineLayer = (
  _options: RuntimeLayerOptions = {},
): Layer.Layer<MachineState> => machineLayer();

/**
 * The two runtime boundaries: host OS operations (MachineState) and SQLite
 * persistence (StateRepository). All other components construct directly from
 * them via createRuntimeCommands.
 */
export const runtimeLayer = (
  options: RuntimeLayerOptions = {},
  machine: Layer.Layer<MachineState> = runtimeMachineLayer(options),
) => Layer.merge(machine, runtimeStateLayer(defaultStatePath(options)));

export const createRuntimeCommands = (
  options: RuntimeLayerOptions = {},
): Effect.Effect<RuntimeCliCommands, never, MachineState | StateRepository> =>
  Effect.gen(function*() {
    const statePath = defaultStatePath(options);
    const folder = dirname(statePath);
    const [source, follower, setup, queries] = yield* Effect.all([
      makeSourceCommands(statePath),
      makeFollowerCommands(
        statePath,
        options.doctorSource ?? doctorSourceFromEnvironment(),
        options.doctorAgent ?? doctorAgentFromEnvironment(),
      ),
      makeSetupCommands(statePath),
      makeGuiQueries(folder),
    ]);
    return { source, follower, setup, queries };
  });
