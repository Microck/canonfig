import { nativeManifestPath } from "../../projection/native-plugin.ts";
import { BUILTIN_ADAPTERS } from "../../projection/adapters/index.ts";
import { Effect, Schema } from "effect";
import { CliCommandFailure } from "../../cli/source-commands.ts";
import { asJson } from "../../profile/profile-codec.ts";
import { MachineState } from "../../machine/machine-state.service.ts";
import { reviewCodexDuplicates } from "../../projection/codex-duplicates.ts";
import { StateRepository } from "../../state/state-repository.service.ts";
import { loadCanonicalFolder } from "../../projection/folder.ts";
import { listLocalChanges } from "../../projection/local-change-actions.ts";
import { readShieldLog } from "../../projection/shield-log.ts";
import { GuiHeldItem, GuiShieldRequest, GuiShieldStatus, type GuiShield } from "../contract/shield.ts";
import { commandFailure, mutationRoute, queryRoute, type GuiRoute, type GuiRouteDependencies } from "../routing.ts";

const invalid = (message: string) => new CliCommandFailure({ category: "usage-or-configuration", message });

/** Shield is per machine, so both roles read and change their own policy, log and plugin reviews. */
export const shieldRoutes = ({ follower: commands, queries }: GuiRouteDependencies) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const repository = yield* StateRepository;
  const configured = queries.session().pipe(Effect.flatMap((session) => session.role === "unconfigured"
    ? Effect.fail(invalid("Shield needs a Source or Follower machine."))
    : Effect.succeed(session)));
  return [
    queryRoute("/api/shield", () => Effect.gen(function*() {
      const session = yield* configured;
      // Status, log and folder are independent reads, so they run together.
      const [status, { held }, [log, loaded]] = yield* Effect.all([
        commands.shield({ action: "status" }).pipe(
          Effect.flatMap((payload) => Schema.decodeUnknownEffect(GuiShieldStatus)(payload)),
          Effect.mapError((error) => error instanceof CliCommandFailure ? error : invalid(`Shield status was not readable: ${error.message}`)),
        ),
        commands.shield({ action: "held" }).pipe(
          Effect.flatMap((payload) => Schema.decodeUnknownEffect(Schema.Struct({ held: Schema.Array(GuiHeldItem) }))(payload)),
          Effect.mapError((error) => error instanceof CliCommandFailure ? error : invalid(`Held items were not readable: ${error.message}`)),
        ),
        Effect.tryPromise({
          try: () => Promise.all([readShieldLog(session.folderPath), loadCanonicalFolder(session.folderPath)]),
          catch: (cause) => invalid(String(cause)),
        }),
      ], { concurrency: "unbounded" });
      const [changes, duplicates] = yield* Effect.all([
        Effect.tryPromise({ try: () => listLocalChanges(session.folderPath, loaded), catch: cause => invalid(String(cause)) }),
        reviewCodexDuplicates(session.folderPath, loaded).pipe(
          Effect.provideService(MachineState, machine),
          Effect.provideService(StateRepository, repository),
          Effect.mapError(commandFailure),
        ),
      ], { concurrency: "unbounded" });
      const shield: GuiShield = {
        status, log, changes, held, duplicates,
        hookHarnesses: BUILTIN_ADAPTERS.filter(({ descriptor }) => descriptor.capabilities.hooks !== "unsupported").map(({ descriptor }) => descriptor.id),
        // The folder loader already drops plugins this machine excluded; their ids stay in status.excludedPlugins.
        plugins: loaded.model.plugins.map((plugin) => ({
          id: plugin.id,
          harnesses: [...new Set(plugin.manifest.variants.map((variant) => variant.harness))],
          entries: [...new Set(plugin.manifest.variants.map((variant) => `${variant.directory}/${variant.entry ?? nativeManifestPath(variant.harness)}`))],
          requires: [...new Set(plugin.manifest.variants.flatMap((variant) => variant.requires ?? []))],
          digest: plugin.digest,
          reviewed: plugin.reviewed,
        })),
      };
      return asJson(shield);
    })),
    mutationRoute("POST", "/api/shield", GuiShieldRequest, (input) => configured.pipe(
      // A GUI review is signed with this machine's name: the person at this machine looked at the digest they approve.
      Effect.flatMap((session) => commands.shield(input.action === "review" ? { ...input, reviewer: session.machineName } : input)),
      Effect.map(asJson),
    )),
  ] satisfies ReadonlyArray<GuiRoute>;
});
