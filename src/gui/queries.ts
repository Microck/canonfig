import { hostname } from "node:os";
import { Effect } from "effect";

import { describeRuntimeError } from "../cli/failure-taxonomy.ts";
import { programVersion } from "../cli/help.ts";
import { CliCommandFailure } from "../cli/source-commands.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import type { GuiSession } from "./contract.ts";

export interface GuiQueriesService {
  readonly session: () => Effect.Effect<GuiSession, CliCommandFailure>;
}

/** Session metadata is local. Opening the GUI must not probe the followed Source twice. */
export const makeGuiQueries = (
  folderPath: string,
): Effect.Effect<GuiQueriesService, never, StateRepository> =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    return {
      session: Effect.fn("Gui.session")(function*() {
        const [source, follower] = yield* Effect.all([
          repository.getEnrollmentSource(),
          repository.getFollowerSynchronizationConfiguration(),
        ]).pipe(Effect.mapError((error) => {
          return new CliCommandFailure(describeRuntimeError(error));
        }));
        return {
          role: follower !== undefined ? "follower" : source !== undefined ? "source" : "unconfigured",
          machineName: hostname(),
          version: programVersion,
          folderPath,
        };
      }),
    };
  });
