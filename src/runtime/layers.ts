import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, Layer } from "effect";

import type { RuntimeCliCommands } from "../cli/cli.ts";
import { makeGuiQueries } from "../gui/queries.ts";
import type { MachineState } from "../machine/machine-state.service.ts";
import { makeSetupCommands } from "../setup/setup.commands.ts";
import type { StateRepository } from "../state/state-repository.service.ts";
import {
  doctorAgentFromEnvironment,
  doctorSourceFromEnvironment,
  type RuntimeLayerOptions,
} from "./command-helpers.ts";
import { makeFollowerCommands } from "./follower-commands.ts";
import { runtimeMachineLayer } from "./machine-layer.ts";
import { makeSourceCommands } from "./source-commands.ts";
import { runtimeStateLayer } from "./state-layer.ts";

export type { RuntimeLayerOptions } from "./command-helpers.ts";

const defaultStatePath = (options: RuntimeLayerOptions = {}): string =>
  options.statePath ?? join(homedir(), ".canonfig", "state.sqlite");

/**
 * The two runtime boundaries: host OS operations (MachineState) and SQLite
 * persistence (StateRepository). All other components construct directly from
 * them via createRuntimeCommands.
 */
export const runtimeLayer = (
  options: RuntimeLayerOptions = {},
  machine: Layer.Layer<MachineState> = runtimeMachineLayer(),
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
