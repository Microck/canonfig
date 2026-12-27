import { Predicate } from "effect";

import type { CliIo } from "../../cli/cli.ts";
import { toCliPayload } from "../../cli/command-output.ts";
import { renderCliResult } from "../../cli/render.ts";
import { updateActions } from "../command-routing.ts";
import { buildIdentity } from "../build-identity.ts";
import { update, updateStatus, type UpdateResult, type UpdateStatus } from "./core.ts";

export const updateHelp = `Usage: canonfig update <status|check|apply|preflight> [options]

status: print installed version, update eligibility, and any interrupted update.
check: query the official npm registry for the newest stable release in this major.
apply [--apply]: preview or install that release (staging, verifying, and keeping a backup).
preflight: report this executable's exact version and supported state format.

Only a user-private global npm prefix under your home is supported.
Source and Followers pair on the same major.minor; use \`canonfig source update --apply\`
on a Source Machine to roll out its release to enrolled Followers.
--json emits structured results. Installing requires --apply.
`;

export function parseUpdateArguments(args: readonly string[]) {
  const tokens = args.filter((arg) => arg !== "--json" && arg !== "--no-input");
  if (tokens.length === 0 || tokens.includes("--help") || tokens.includes("-h") || tokens[0] === "help") {
    return { help: true, command: "help", apply: false };
  }
  const command = tokens[0]!;
  if (!updateActions.includes(command)) {
    throw new Error(`Unknown update command: ${command}`);
  }
  let apply = false;
  const seen = new Set<string>();
  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (seen.has(arg)) throw new Error(`Repeated option: ${arg}`);
    seen.add(arg);
    if (arg === "--apply") apply = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (apply && command !== "apply") {
    throw new Error("Read-only update command does not accept --apply");
  }
  return { help: false, command, apply };
}

export async function runUpdateCli(
  args: readonly string[],
  root: string,
  io: CliIo,
  signal?: AbortSignal,
): Promise<void> {
  const json = args.includes("--json");
  let commandName = "update";
  let parsing = true;
  const output = (
    data: string | UpdateResult | UpdateStatus | { readonly version: string; readonly stateFormat: number },
  ) =>
    io.writeStdout(
      json
        ? renderCliResult(
          {
            command: commandName,
            message: Predicate.isString(data) ? data : "Update result",
            data: Predicate.isString(data) ? undefined : toCliPayload(data),
            exitCode: 0,
          },
          "json",
        )
        : `${Predicate.isString(data) ? data : JSON.stringify(data, null, 2)}\n`,
    );

  try {
    const { help, command, apply } = parseUpdateArguments(args);
    commandName = `update.${help ? "help" : command}`;
    parsing = false;
    if (help) {
      output(updateHelp);
      return;
    }
    if (command === "preflight") {
      const { stateFormatVersion } = await import("../../state/state-schema.ts");
      output({ version: buildIdentity.packageVersion, stateFormat: stateFormatVersion });
      return;
    }
    if (command === "status") {
      output(updateStatus(root, buildIdentity.packageVersion));
      return;
    }
    const result = await update(root, command === "apply" && apply, "manual", { signal });
    output(result);
  } catch (error) {
    if (signal?.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    const exitCode = parsing ? 2 : 3;
    io.writeStderr(renderCliResult({ command: commandName, message, exitCode }, json ? "json" : "human"));
    io.setExitCode(exitCode);
  }
}
