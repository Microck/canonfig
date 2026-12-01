import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const missingNpxMessage =
  "Cannot find npm's npx-cli.js. Install npm for the running Node executable or put the installed npx on PATH, then restart this MCP server.";

/** Resolve npm's JS entrypoint, including symlinked Unix installations. */
export function findNpxCli(
  node: string = process.execPath, platform: NodeJS.Platform = process.platform, searchPath: string = process.env.PATH ?? "",
): string | undefined {
  const bin = dirname(node);
  const npmEntry = ["node_modules", "npm", "bin", "npx-cli.js"];
  const windows = platform === "win32";
  const candidates = [
    windows ? join(bin, ...npmEntry) : join(bin, "..", "lib", ...npmEntry),
    join(bin, "npx"),
    join(bin, "..", "libexec", "lib", ...npmEntry),
    ...searchPath.split(windows ? ";" : ":").filter(Boolean).map((directory) =>
      windows ? join(directory, ...npmEntry) : join(directory, "npx")),
  ];
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (basename(resolved) === "npx-cli.js" && statSync(resolved).isFile()) return resolved;
    } catch {
      // Try the next installation location when this one is absent or unreadable.
    }
  }
  return undefined;
}

interface Command {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** Windows ships npx.cmd. Launch its JavaScript entrypoint without cmd.exe reparsing arguments. */
export function windowsNpxCommand(
  invocation: Command, environment: Readonly<Record<string, string | undefined>>, node = process.execPath, windows = process.platform === "win32",
): Command | undefined {
  if (!windows || invocation.command.toLowerCase() !== "npx") return invocation;
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === "PATH");
  const cli = findNpxCli(node, "win32", pathKey === undefined ? "" : environment[pathKey] ?? "");
  return cli === undefined ? undefined : { command: node, args: [cli, ...invocation.args] };
}
