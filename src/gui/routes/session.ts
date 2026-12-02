import { Effect, Schema } from "effect";
import { FollowerCommands } from "../../cli/follower-commands.ts";
import { nextSteps, objectOf } from "../../cli/next-steps.ts";
import { sanitizeCliData } from "../../cli/render.ts";
import { CliCommandFailure } from "../../cli/source-commands.ts";
import {
  issueReportingPreferenceBusy, issueReportingPreferenceError, readIssueReportingPreference, writeIssueReportingPreference,
} from "../../runtime/issue-reporting-preference.ts";
import { RunLockHeldError } from "../../synchronization/synchronization.errors.ts";
import { GuiStatus, guiEndpoints } from "../contract/session.ts";
import { GuiQueries } from "../queries.ts";
import { EmptyBody, mutationRoute, queryRoute } from "../routing.ts";

const preferenceFailure = () => new CliCommandFailure({
  category: "usage-or-configuration", message: issueReportingPreferenceError,
});

export const sessionRoutes = Effect.gen(function*() {
  const commands = yield* FollowerCommands;
  const queries = yield* GuiQueries;
  return [
    queryRoute(guiEndpoints.session, queries.session),
    queryRoute(guiEndpoints.issueReporting, () => Effect.tryPromise({
      try: readIssueReportingPreference, catch: preferenceFailure,
    })),
    mutationRoute("DELETE", guiEndpoints.issueReporting, EmptyBody, () => Effect.tryPromise({
      try: async () => {
        await writeIssueReportingPreference({ preference: { status: "disabled" } });
        return { status: "disabled" } as const;
      },
      catch: (cause) => cause instanceof RunLockHeldError ? new CliCommandFailure({
        category: "conflict-or-drift", message: issueReportingPreferenceBusy,
      }) : preferenceFailure(),
    })),
    queryRoute(guiEndpoints.status, () => commands.status(undefined, { includeWatch: false }).pipe(
      Effect.map((status) => {
        const data = sanitizeCliData(status);
        return { ...objectOf(data), next: nextSteps("status", data) };
      }),
      Effect.flatMap(Schema.decodeUnknownEffect(GuiStatus)),
      Effect.mapError((error) => error instanceof CliCommandFailure ? error : new CliCommandFailure({
        category: "internal", message: "The status service returned an invalid browser response.",
      })),
    )),
  ];
});
