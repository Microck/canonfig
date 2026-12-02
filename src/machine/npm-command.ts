import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

/** Only bare names can refer to an npm shim through PATH. */
export const isWindowsNpmCommand = (command: string): boolean =>
  command.length > 0 && !/^\.{1,2}$/u.test(command) && !/[\\/:*?"<>|]/u.test(command) && !/\.(?:bat|cmd|com|exe)$/iu.test(command);

// Match npm's Node cmd-shim prologue as a whole. A batch file can do setup or
// choose a different interpreter before an otherwise identical final line.
const nodeShimPrefix = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" `;

const jsFile = /\.[cm]?js$/iu;
// Forward self-contained runtime flags only. Other Node options can evaluate
// code, preload modules or consume the script path as their own operand.
const safeNodeFlag = /^--(?:enable-source-maps|no-warnings|trace-warnings|preserve-symlinks(?:-main)?|experimental-strip-types|max-old-space-size=\d+)$/u;

function nodeShimArgs(shim: string): string[] | undefined {
  const batch = readFileSync(shim, "utf8").replaceAll("\r\n", "\n").trimEnd();
  if (!batch.startsWith(nodeShimPrefix)) return undefined;
  const call = /^([^"\r\n]*)"%dp0%\\([^"%:\r\n]+)" %\*$/u.exec(batch.slice(nodeShimPrefix.length));
  if (!call) return undefined;
  const flags = call[1]!.trim().split(/\s+/u).filter(Boolean);
  const target = call[2]!;
  if (!flags.every((flag) => safeNodeFlag.test(flag)) || !jsFile.test(target)) return undefined;

  const parts = target.split(/[\\/]/u);
  if (parts.some((part) => part === ".." || part === "")) return undefined;
  const directory = realpathSync(dirname(shim));
  const script = realpathSync(join(directory, ...parts));
  const inside = relative(directory, script);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  return jsFile.test(script) && statSync(script).isFile() ? [...flags, script] : undefined;
}

const nodeShimInvocation = (invocation: Command, size: number, node: string): Command | undefined => {
  // Generated shims are small. Avoid reading an arbitrary batch program into memory.
  if (size > 64 * 1024) return undefined;
  const args = nodeShimArgs(invocation.command);
  return args ? { command: node, args: [...args, ...invocation.args] } : undefined;
};

/** Translate a discovered npm .cmd shim without letting cmd.exe interpret its arguments. */
export function windowsNpmShimCommand(invocation: Command, node = process.execPath): Command | undefined {
  try {
    const stat = statSync(invocation.command);
    return stat.isFile() ? nodeShimInvocation(invocation, stat.size, node) : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve installed npm launchers without passing any arguments through cmd.exe. */
export function windowsNpmCommand(
  invocation: Command, environment: Readonly<Record<string, string | undefined>>, node = process.execPath,
  windows = process.platform === "win32", cwd?: string,
): Command | undefined {
  if (!windows || !isWindowsNpmCommand(invocation.command)) return invocation;
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === "PATH");
  const path = pathKey === undefined ? "" : environment[pathKey] ?? "";
  if (invocation.command.toLowerCase() === "npx") {
    const cli = findNpxCli(node, "win32", path);
    return cli === undefined ? undefined : { command: node, args: [cli, ...invocation.args] };
  }
  for (const entry of path.split(";").filter(Boolean)) {
    const directory = entry.replace(/^"(.*)"$/u, "$1");
    // A harness can start in a different directory from the projection process.
    if (!isAbsolute(directory) && cwd === undefined) return invocation;
    const base = resolve(cwd ?? "", directory, invocation.command);
    try {
      if ([".com", ".exe"].some((ext) => statSync(base + ext, { throwIfNoEntry: false })?.isFile())) return invocation;
      const shim = base + ".cmd";
      const stat = statSync(shim, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      return nodeShimInvocation({ ...invocation, command: shim }, stat.size, node) ?? invocation;
    } catch {
      // An unreadable shim or a missing target cannot be translated.
      return invocation;
    }
  }
  return invocation;
}
