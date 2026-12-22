import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { Effect, Schema } from "effect";

import { CertificateFingerprint, GroupName, InvitationCode, Timestamp } from "../domain/brand.ts";
import {
  EnrollmentConfigurationError,
  type EnrollmentError,
} from "./enrollment.errors.ts";
import type { EnrollmentInvitationGrant } from "./enrollment.types.ts";
import { invitationEnvelopeEof, maximumEnvelopeBytes } from "./invitation-envelope-format.ts";

const InvitationEnvelopeSchema = Schema.Struct({
  code: InvitationCode,
  nonce: Schema.NonEmptyString,
  endpoint: Schema.NonEmptyString,
  sourceFingerprint: CertificateFingerprint,
  tlsFingerprint: CertificateFingerprint,
  groups: Schema.Array(GroupName),
  expiresAt: Timestamp,
});

/** Secret-safe text form: one base64url line plus an explicit EOF marker. */
export const encodeInvitationEnvelope = (grant: EnrollmentInvitationGrant): string =>
  `${Buffer.from(JSON.stringify(grant), "utf8").toString("base64url")}\n${invitationEnvelopeEof}\n`;

const deliveryFailure = (
  operation: string,
  message: string,
): EnrollmentConfigurationError =>
  new EnrollmentConfigurationError({ operation, message });

export interface DeliverInvitationInput {
  readonly grant: EnrollmentInvitationGrant;
  readonly path: string;
  readonly timeoutMilliseconds?: number | undefined;
}

/**
 * Deliver an invitation envelope to a file without leaking its material.
 *
 * The write is atomic (temporary file plus rename), mode 0600, bounded in
 * size and time, and removes its temporary file when it fails or is
 * interrupted. Error messages never include invitation material.
 */
export const deliverInvitationEnvelope = (
  input: DeliverInvitationInput,
): Effect.Effect<string, EnrollmentError> => {
  const encoded = encodeInvitationEnvelope(input.grant);
  if (Buffer.byteLength(encoded, "utf8") > maximumEnvelopeBytes) {
    return Effect.fail(deliveryFailure(
      "deliver invitation",
      "the invitation envelope exceeds the delivery size limit",
    ));
  }
  const write = Effect.tryPromise({
    try: async (signal) => {
      const temporary = join(dirname(input.path), `.invite-${randomUUID()}.part`);
      try {
        await mkdir(dirname(input.path), { recursive: true });
        await writeFile(temporary, encoded, { mode: 0o600, signal });
        if (signal.aborted) throw new Error("invitation delivery interrupted");
        await rename(temporary, input.path);
      } catch {
        await unlink(temporary).catch(() => undefined);
        throw new Error("invitation delivery failed");
      }
      return input.path;
    },
    catch: () => deliveryFailure("deliver invitation", "the invitation could not be delivered"),
  });
  return input.timeoutMilliseconds === undefined
    ? write
    : write.pipe(
      Effect.timeoutOption(input.timeoutMilliseconds),
      Effect.flatMap((option) =>
        option._tag === "Some"
          ? Effect.succeed(option.value)
          : Effect.fail(deliveryFailure(
            "deliver invitation",
            "invitation delivery timed out",
          ))
      ),
    );
};

export interface ReadInvitationInput {
  readonly path: string;
}

/**
 * Read an invitation envelope, requiring the explicit EOF marker.
 *
 * A truncated delivery (missing EOF, oversized, or malformed) fails without
 * changing enrollment state. Use `consumeInvitationEnvelope` to also remove
 * the file after a successful read so the material does not linger.
 */
export const readInvitationEnvelope = (
  input: ReadInvitationInput,
): Effect.Effect<EnrollmentInvitationGrant, EnrollmentError> =>
  Effect.tryPromise({
    try: async () => {
      const size = await stat(input.path).then(
        (entry) => entry.size,
        () => {
          throw new Error("invitation envelope is missing");
        },
      );
      if (size > maximumEnvelopeBytes) throw new Error("invitation envelope is too large");
      const text = (await readFile(input.path, "utf8")).replace(/\r\n/gu, "\n");
      const lines = text.split("\n");
      if (
        lines.length !== 3
        || lines[2] !== ""
        || lines[1] !== invitationEnvelopeEof
      ) {
        throw new Error("invitation envelope is incomplete");
      }
      const encoded = lines[0] ?? "";
      if (!/^[A-Za-z0-9_-]+$/u.test(encoded) || encoded.length % 4 === 1) {
        throw new Error("invitation envelope payload is malformed");
      }
      const decoded = Buffer.from(encoded, "base64url");
      if (decoded.toString("base64url") !== encoded) {
        throw new Error("invitation envelope payload is malformed");
      }
      const payload = decoded.toString("utf8");
      return Schema.decodeUnknownSync(InvitationEnvelopeSchema)(JSON.parse(payload));
    },
    catch: (cause) =>
      deliveryFailure(
        "read invitation",
        cause instanceof Error && cause.message === "invitation envelope is incomplete"
          ? "The invitation is missing its final EOF line. Copy the entire invitation file from the Source again."
          : "Canonfig could not read the invitation. Choose an unmodified invitation file from the Source, or copy its entire contents including the final EOF line.",
      ),
  });

/** Read an invitation envelope and remove the file in one step. */
export const consumeInvitationEnvelope = (
  input: ReadInvitationInput,
): Effect.Effect<EnrollmentInvitationGrant, EnrollmentError> =>
  readInvitationEnvelope(input).pipe(
    Effect.tap(() =>
      Effect.tryPromise({
        try: () => unlink(input.path),
        catch: () =>
          deliveryFailure(
            "consume invitation",
            "the invitation was read but its envelope could not be removed",
          ),
      }).pipe(Effect.uninterruptible)
    ),
  );
