import { Data, type Effect } from "effect";

import type { FleetStart } from "../domain/fleet-update.ts";
import type { ToolUpdateInput, ToolUpdateReport } from "../domain/recipe-versions.ts";
import type {
  FollowerId,
  GroupName,
  ProfileRevisionId,
} from "../domain/brand.ts";
import type { CliFailureCategory } from "./exit-codes.ts";

export type CliPayload =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<CliPayload>
  | { readonly [key: string]: CliPayload | undefined };

export class CliCommandFailure extends Data.TaggedError(
  "CliCommandFailure",
)<{
  readonly category: CliFailureCategory;
  readonly code?: string | undefined;
  readonly message: string;
  readonly details?: CliPayload | undefined;
  readonly deferredFleetCheck?: string | undefined;
}> {}

export interface SourceScanInput {
  /** Insert the reviewed `tools` entries into `canonfig.jsonc`. */
  readonly write: boolean;
  /** Bind a browser acceptance to the result and configuration it reviewed. */
  readonly reviewDigest?: string | undefined;
}

export interface SourcePublishInput {
  readonly reviewer: string;
  /** The compiled content digest the reviewer approved; see PublishFolderInput. */
  readonly reviewedDigest?: string | undefined;
}

export interface SourceServeInput {
  readonly hostname: "127.0.0.1" | "::1" | "tailnet";
  readonly port: number;
}

export interface SourceInviteInput {
  readonly endpoint: string;
  readonly expiresInMilliseconds: number;
  readonly groups: ReadonlyArray<GroupName>;
  readonly outputPath: string;
  readonly timeoutMilliseconds: number;
}

export interface SourceCommandsService {
  readonly initialize: () => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly fleetStatus: () => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly startFleetUpdate: (input: FleetStart) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly stopFleetUpdate: (apply: boolean) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly scan: (
    input: SourceScanInput,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
  /** Compare tool pins with their registries and, with `apply`, raise them. Unanswered registries are in the report. */
  readonly updateTools: (input: ToolUpdateInput) => Effect.Effect<ToolUpdateReport, CliCommandFailure>;
  readonly importSkill: (file: string, reviewedDigest?: string) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly preview: () => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly publish: (
    input: SourcePublishInput,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly serve: (
    input: SourceServeInput,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
  /** Supervised Source: install `source serve` as a native user service. */
  readonly installService: (
    input: SourceServeInput,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly serviceStatus: () => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly removeService: () => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly invite: (
    input: SourceInviteInput,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly revoke: (
    follower: FollowerId,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly listProfiles: () => Effect.Effect<CliPayload, CliCommandFailure>;
  readonly inspectProfile: (
    revision: ProfileRevisionId,
  ) => Effect.Effect<CliPayload, CliCommandFailure>;
}

