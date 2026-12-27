import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { CliCommandFailure } from "../../cli/source-commands.ts";
import { ProfileRevisionId } from "../../domain/brand.ts";
import type { ProfileRevision } from "../../domain/profile.ts";
import { StateRepository } from "../../state/state-repository.service.ts";
import { MachineState } from "../../machine/machine-state.service.ts";
import { asJson } from "../../profile/profile-codec.ts";
import { previewPublication, revisionChanges } from "../../profile/publication.ts";
import { InvalidPublicationResourcesError } from "../../profile/profile-catalog.errors.ts";
import { importSkill, localSkill } from "../../projection/skill-transfer.ts";
import { decodeFolderConfig } from "../../projection/folder.ts";
import { readAuthoringItems, writeAuthoringItems, editAuthoringConfig, type AuthoringChange } from "../../projection/authoring.ts";
import { emptyModel } from "../../projection/detect.ts";
import { rootContext } from "../../projection/plan.ts";
import { projectionProfileMetadata } from "../../projection/layout-metadata.ts";
import { describeSkillFailure } from "../../skills/errors.ts";
import { listSkills, trackSkill, checkSkills, updateSkills, skillUpdateOperations } from "../../skills/manager.ts";
import { GuiSkillImportRequest, GuiSkillTransferRequest, GuiProfileConfigWrite, GuiProfileValidationRequest, GuiProfileWrite, GuiPublicationRequest, GuiRevisionSelection, GuiScanAcceptance, GuiSkillSelection, GuiSkillTrack, GuiSkillUpdate, profileEndpoints } from "../contract/profile.ts";
import { EmptyBody, commandFailure, maximumAuthoringBodyBytes, mutationRoute, queryRoute, type GuiRoute, type GuiRouteDependencies } from "../routing.ts";

const changesFrom = (changes: typeof GuiProfileWrite.Type.changes): AuthoringChange[] => changes.map((change) => ({ ...change, files: change.files.map((file) => ({ path: file.path, executable: file.executable, content: Buffer.from(file.base64, "base64") })) }));

export const profileRoutes = ({ source, queries, operations }: GuiRouteDependencies) => Effect.gen(function*() {
  const machine = yield* MachineState;
  const repository = yield* StateRepository;
  const target = Effect.gen(function*() {
    const session = yield* queries.session();
    if (session.role !== "source") return yield* Effect.fail(new CliCommandFailure({ category: "usage-or-configuration", message: "Profile authoring requires a Source Machine. A follower's Canonical Folder is its Source's mirror." }));
    return { folder: session.folderPath, statePath: join(session.folderPath, "state.sqlite"), scope: "canonical" as const };
  });
  const snapshot = Effect.fn("GuiProfile.snapshot")(function*() {
    const location = yield* target;
    const items = yield* readAuthoringItems(location).pipe(Effect.provideService(MachineState, machine), Effect.mapError(commandFailure));
    const configItem = items.find((item) => item.path === "canonfig.jsonc");
    const config = yield* Effect.try({ try: () => configItem?.files[0] === undefined ? {} : decodeFolderConfig("canonfig.jsonc", new TextDecoder("utf-8", { fatal: true }).decode(configItem.files[0].content)), catch: (error) => new CliCommandFailure({ category: "usage-or-configuration", message: String(error) }) });
    const context = yield* rootContext((name) => process.env[name]).pipe(Effect.provideService(MachineState, machine), Effect.mapError(commandFailure));
    const model = emptyModel(location.folder);
    const { supportedSurfaces, reservedPaths, caseSensitive } = projectionProfileMetadata(context, model);
    return asJson({ config, supportedSurfaces, reservedPaths, caseSensitive, items: items.map((item) => ({ path: item.path, digest: item.digest, files: item.files.map((file) => ({ path: file.path, base64: Buffer.from(file.content).toString("base64"), executable: file.executable })) })) });
  });
  const skillCall = <A>(run: (location: { root: string; config: string }) => Promise<A>) => target.pipe(
    Effect.flatMap((location) => Effect.tryPromise({
      try: () => run({ root: location.folder, config: "skills-sources.json" }),
      catch: (error) => new CliCommandFailure(describeSkillFailure(error)),
    })),
    Effect.map(asJson),
  );
  const skillOperation = <A>(run: (location: { root: string; config: string }) => Promise<A>) => target.pipe(
    // Git and filesystem promises have no cancellation contract. Keep the server
    // scope and command lease until they settle, including during shutdown.
    Effect.andThen(operations.start(skillCall(run).pipe(Effect.uninterruptible), () => Effect.succeed(null))),
  );
  const revisionHistory = Effect.gen(function*() {
    const stored = yield* repository.listRevisions().pipe(Effect.mapError(commandFailure));
    const previous = new Map<string, ProfileRevision>();
    return yield* Effect.forEach([...stored].sort((a, b) => a.profileId.localeCompare(b.profileId) || a.sequence - b.sequence), (revision) => Effect.gen(function*() {
      const before = previous.get(revision.profileId);
      previous.set(revision.profileId, revision);
      const approval = yield* repository.loadRevisionApproval(revision.id).pipe(Effect.mapError(commandFailure));
      return {
        id: revision.id, profileId: revision.profileId, sequence: revision.sequence, digest: revision.digest, publishedAt: revision.publishedAt,
        approval: approval ?? null,
        resourceChanges: revisionChanges(before, revision),
      };
    }));
  }).pipe(Effect.map((revisions) => ({ revisions })));
  const routes: GuiRoute[] = [
    queryRoute(profileEndpoints.items, snapshot),
    mutationRoute("POST", profileEndpoints.localSkill, GuiSkillTransferRequest, ({ name, exporting }) => Effect.gen(function*() {
      const session = yield* queries.session();
      if (session.role === "unconfigured") return yield* Effect.fail(new CliCommandFailure({ category: "usage-or-configuration", message: "Configure this machine first." }));
      return yield* localSkill(join(session.folderPath, "state.sqlite"), name, exporting).pipe(
        Effect.provideService(MachineState, machine), Effect.provideService(StateRepository, repository),
        Effect.mapError(commandFailure), Effect.map(asJson),
      );
    })),
    mutationRoute("POST", profileEndpoints.importSkill, GuiSkillImportRequest, ({ transfer, reviewedDigest }) => target.pipe(
      Effect.flatMap(({ statePath }) => importSkill(statePath, transfer, reviewedDigest).pipe(
        Effect.provideService(MachineState, machine), Effect.provideService(StateRepository, repository),
        Effect.mapError(commandFailure), Effect.map(asJson),
      )),
    ), 200, { maximumBodyBytes: maximumAuthoringBodyBytes }),
    mutationRoute("PUT", profileEndpoints.items, GuiProfileWrite, (input) => target.pipe(Effect.flatMap((location) => writeAuthoringItems(location, changesFrom(input.changes)).pipe(Effect.provideService(MachineState, machine), Effect.mapError(commandFailure))), Effect.as({ saved: true })), 200, { maximumBodyBytes: maximumAuthoringBodyBytes }),
    mutationRoute("PUT", profileEndpoints.config, GuiProfileConfigWrite, (input) => target.pipe(Effect.flatMap((location) => editAuthoringConfig(location, input.expectedDigest, input.edits.map((edit) => ({ path: edit.path, value: edit.value })), changesFrom(input.changes)).pipe(Effect.provideService(MachineState, machine), Effect.mapError(commandFailure))), Effect.as({ saved: true })), 200, { maximumBodyBytes: maximumAuthoringBodyBytes }),
    // Applying reviewed pins goes through the config route with this report's digest.
    mutationRoute("POST", profileEndpoints.toolUpdates, EmptyBody, () => target.pipe(Effect.andThen(source.updateTools({ names: [], apply: false })), Effect.map(asJson))),
    mutationRoute("POST", profileEndpoints.scan, EmptyBody, () => target.pipe(Effect.andThen(source.scan({ write: false })), Effect.map(asJson))),
    mutationRoute("POST", profileEndpoints.acceptScan, GuiScanAcceptance, (input) => target.pipe(Effect.andThen(source.scan({ write: true, reviewDigest: input.reviewDigest })), Effect.map(asJson))),
    // Validation compiles the folder exactly as publication does. Any refusal
    // is a finding; a valid folder returns the digest a publication must name.
    mutationRoute("POST", profileEndpoints.validate, GuiProfileValidationRequest, ({ items }) => target.pipe(
      Effect.flatMap((location) => Effect.gen(function*() {
        const observed = yield* readAuthoringItems(location).pipe(
          Effect.provideService(MachineState, machine),
          Effect.mapError(commandFailure),
        );
        if (!isDeepStrictEqual(items, observed.map(({ path, digest }) => ({ path, digest })))) {
          return yield* Effect.fail(new CliCommandFailure({ category: "conflict-or-drift", message: "The Canonical Folder changed. Review the refreshed Profile items and validate again." }));
        }
        const files = new Map(observed.flatMap((item) => item.files.map((file) => [file.path, file] as const)));
        const { profile, reviewDigest, changes } = yield* previewPublication(location.folder, repository, files);
        return { valid: true, errors: [], reviewDigest, changes, profile: asJson(profile) };
      })),
      Effect.catch((error) => error instanceof CliCommandFailure
        ? Effect.fail(error)
        : Effect.succeed({
          valid: false,
          errors: error instanceof InvalidPublicationResourcesError ? error.errors.map((finding) => JSON.stringify(finding)) : [commandFailure(error).message],
          reviewDigest: null,
          profile: null,
        })),
      Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(new CliCommandFailure({
        category: "transport", message: "Folder validation timed out. Retry once the files are available.",
      })) }),
    ), 200, { maximumBodyBytes: maximumAuthoringBodyBytes }),
    mutationRoute("POST", profileEndpoints.publications, GuiPublicationRequest, (input) => Effect.gen(function*() {
      yield* target;
      // There is no in-progress publication journal. After commit, read this ticket's exact persisted revision.
      let revisionId: typeof ProfileRevisionId.Type | undefined;
      const publish = source.publish({ reviewer: input.reviewer, reviewedDigest: input.reviewDigest }).pipe(
        Effect.map(asJson),
        Effect.flatMap((revision) => Schema.decodeUnknownEffect(Schema.StructWithRest(Schema.Struct({ id: ProfileRevisionId }), [Schema.Record(Schema.String, Schema.Json)]))(revision).pipe(
          Effect.mapError((error) => new CliCommandFailure({ category: "internal", message: error.message })),
          Effect.flatMap((published) => {
            revisionId = published.id;
            return repository.loadRevisionApproval(published.id).pipe(
              Effect.mapError(commandFailure),
              Effect.map((approval) => asJson({ ...published, retainedReviewer: approval && approval.reviewer !== input.reviewer ? approval.reviewer : null })),
            );
          }),
        )),
      );
      return yield* operations.start(publish, () => revisionId === undefined ? Effect.succeed(null) : source.inspectProfile(revisionId).pipe(Effect.map(asJson)));
    }), 202),
    queryRoute(profileEndpoints.revisions, () => target.pipe(Effect.andThen(revisionHistory), Effect.map(asJson))),
    mutationRoute("POST", profileEndpoints.revision, GuiRevisionSelection, (input) => target.pipe(
      Effect.andThen(Schema.decodeUnknownEffect(ProfileRevisionId)(input.revision).pipe(Effect.mapError((error) => new CliCommandFailure({ category: "usage-or-configuration", message: error.message })))),
      Effect.flatMap((id) => Effect.gen(function*() {
        const revision = yield* repository.findRevision(id).pipe(Effect.mapError(commandFailure));
        if (revision === undefined) return null;
        const approval = yield* repository.loadRevisionApproval(id).pipe(Effect.mapError(commandFailure));
        return asJson({ ...revision, approval: approval ?? null });
      })),
    )),
    queryRoute(profileEndpoints.skills, () => skillCall(listSkills)),
    mutationRoute("POST", profileEndpoints.track, GuiSkillTrack, (input) => skillOperation((location) => trackSkill(location, { ...input, path: `skills/${input.name}` })), 202),
    mutationRoute("POST", profileEndpoints.check, GuiSkillSelection, (input) => skillOperation((location) => checkSkills(location, input.names)), 202),
    mutationRoute("POST", profileEndpoints.update, GuiSkillUpdate, (input) => skillOperation((location) => updateSkills(location, input.expected.map(({ name }) => name), skillUpdateOperations, undefined, input.expected)), 202),
  ];
  return routes;
});
