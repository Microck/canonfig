import { homedir } from "node:os";
import { join } from "node:path";

import { Layer } from "effect";

import { runtimeMachineLayer } from "../runtime/machine-layer.ts";
import { runtimeStateLayer } from "../runtime/state-layer.ts";

export interface SecretRuntimeLayerOptions {
  readonly statePath?: string | undefined;
}

export const secretRuntimeLayer = (
  options: SecretRuntimeLayerOptions = {},
) => {
  const statePath = options.statePath
    ?? join(homedir(), ".canonfig", "state.sqlite");
  const state = runtimeStateLayer(statePath);
  return Layer.merge(state, runtimeMachineLayer());
};
