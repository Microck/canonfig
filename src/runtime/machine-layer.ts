import { linuxMachineStateLayer } from "../machine/linux.layer.ts";
import { macosMachineStateLayer } from "../machine/macos.layer.ts";
import { windowsMachineStateLayer } from "../machine/windows.layer.ts";

// Select the factory without loading the CLI command graph or capturing the
// caller's environment before it constructs the layer.
export const runtimeMachineLayer = process.platform === "darwin" ? macosMachineStateLayer
  : process.platform === "win32" ? windowsMachineStateLayer
  : linuxMachineStateLayer;
