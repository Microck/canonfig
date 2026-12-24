import { Schema } from "effect";

import type { CliIo } from "./cli.ts";
import { CliExitCode, type CliExitCode as CliExitCodeValue } from "./exit-codes.ts";
import { nextStepLines } from "./human-summary.ts";
import { nextSteps } from "./next-steps.ts";
import { renderCliResult } from "./render.ts";
import { redactText } from "./redaction.ts";
import type { CliPayload } from "./source-commands.ts";

// Output helpers for commands that run outside the Effect CLI tree
// (`skills`, `update`) but still emit the
// shared `canonfig.cli/v1` envelope.

export const toCliPayload = <Value>(value: Value): CliPayload =>
  Schema.decodeUnknownSync(Schema.MutableJson)(
    JSON.parse(JSON.stringify(value)),
  );

/** Render one result to stdout on success or stderr otherwise, then set the exit code. */
export const renderCommandResult = (
  io: CliIo,
  input: {
    readonly command: string;
    readonly message: string;
    readonly data?: CliPayload | undefined;
    readonly exitCode: CliExitCodeValue;
    readonly code?: string | undefined;
    readonly json: boolean;
    readonly human?: string | undefined;
  },
): void => {
  const { json, human, ...result } = input;
  const rendered = json || human === undefined
    ? renderCliResult(result, json ? "json" : "human")
    // A command's own failure text still ends with what to do next.
    : redactText([
      human.trimEnd(),
      ...(input.exitCode === CliExitCode.success ? [] : nextStepLines(nextSteps(input.command, input.data, input.exitCode, input.code, input.message))),
    ].join("\n") + "\n");
  if (input.exitCode === CliExitCode.success) io.writeStdout(rendered);
  else io.writeStderr(rendered);
  io.setExitCode(input.exitCode);
};
