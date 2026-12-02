import { FleetPoll, type FleetReport, type MachineHealthReport } from "../domain/fleet-update.ts";
import { defaultMaximumMetadataBytes } from "../domain/transport-limits.ts";
import {
  createHash,
  createPublicKey,
  randomUUID,
  verify,
  X509Certificate,
} from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";

import { Effect, Option, Redacted, Schema } from "effect";
import { resolveSourceEndpoint } from "./tailnet.ts";

import {
  BlobId,
  CertificateFingerprint,
  CredentialReference,
} from "../domain/brand.ts";
import {
  availableBytes,
  diskMarginBytes,
  requireFreeSpace,
} from "../machine/disk-space.ts";
import {
  CredentialStorageError,
  credentialFailureDetail,
  InsufficientDiskError,
  type MachineStateError,
} from "../machine/machine-state.errors.ts";
import { SourceLook } from "../domain/source-look.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { withSqliteWriteLock } from "../state/sqlite-write-lock.ts";
import { blobCacheCheckpoint } from "./blob-cache-checkpoint.ts";
import { BlobTransferProgress } from "./blob-transfer-progress.ts";
import { checkSourceServerIdentity } from "./tls-identity.ts";
import {
  DuplicateFollowerIdentityError,
  EnrollmentFingerprintMismatchError,
  EnrollmentSourceMismatchError,
  EnrollmentTransportError,
  InvitationExpiredError,
  InvitationNotFoundError,
  InvitationReplayError,
  InvalidFollowerCredentialError,
  MalformedEnrollmentRequestError,
  RevokedFollowerCredentialError,
  TransportIntegrityError,
  TransportInterruptedError,
  TransportMalformedResponseError,
  TransportResourceNotFoundError,
  TransportSizeLimitError,
  TransportUnauthorizedError,
  SourceVersionMismatchError,
  type EnrollmentError,
} from "./enrollment.errors.ts";
import {
  AuthenticatedFollowerSchema,
  EnrollFollowerResponseSchema,
  RevisionListSchema,
  RevisionMetadataSchema,
  WireEnrollmentErrorSchema,
  type BlobRetrievalInput,
  type CachedBlob,
  type FetchRevisionInput,
  type FetchedRevision,
  type FollowerTransportInput,
  type FollowerAuthenticationInput,
  type FollowerEnrollment,
  type FollowerEnrollmentInput,
  type EnrollFollowerRequest,
  type RevisionList,
  type RevisionMetadata,
  type RevisionMetadataInput,
} from "./enrollment.types.ts";
import {
  canonicalJson,
  digestOf,
  sha256BytesHex,
  type JsonValue,
} from "../profile/profile-codec.ts";
import { buildIdentity } from "../runtime/build-identity.ts";
import {
  announcedVersion,
  canonfigVersionHeader,
  peerVersionCompatible,
  sourceVersionMismatch,
  versionMismatchMessage,
} from "./version-handshake.ts";

const decode = Schema.decodeUnknownSync;
const maximumResponseBytes = 64 * 1024;

const defaultMaximumBlobBytes = 8 * 1024 * 1024;
const defaultTimeoutMilliseconds = 10_000;

interface PinnedCertificate {
  readonly pem: string;
  readonly fingerprint: typeof CertificateFingerprint.Type;
}

interface JsonResponse {
  readonly status: number;
  readonly body: unknown;
}

interface BinaryResponse {
  readonly status: number;
  readonly body: Buffer;
  readonly contentRange?: string | undefined;
  readonly contentLength?: number | undefined;
  readonly errorBody?: unknown | undefined;
}

/** Validate the endpoint and freeze one resolved address; the lookup shares the caller's timeout. */
const checkedEndpoint = (
  endpoint: string,
  timeoutMilliseconds = defaultTimeoutMilliseconds,
): Effect.Effect<URL, EnrollmentTransportError> =>
  Effect.tryPromise({
    try: () => resolveSourceEndpoint(endpoint, timeoutMilliseconds),
    catch: (cause) => new EnrollmentTransportError({
      operation: "validate source endpoint",
      message: cause instanceof Error ? cause.message : "The Source endpoint could not be resolved.",
    }),
  });

const inspectCertificate = (
  endpoint: URL,
  timeoutMilliseconds = defaultTimeoutMilliseconds,
): Effect.Effect<PinnedCertificate, EnrollmentTransportError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<PinnedCertificate>((resolveCertificate, rejectCertificate) => {
        const socket = tlsConnect({
          host: endpoint.hostname.replaceAll("[", "").replaceAll("]", ""),
          port: Number(endpoint.port || "443"),
          rejectUnauthorized: false,
          minVersion: "TLSv1.2",
        });
        socket.setTimeout(timeoutMilliseconds);
        socket.once("secureConnect", () => {
          const peer = socket.getPeerCertificate();
          if (peer.raw === undefined) {
            socket.destroy();
            rejectCertificate(new Error("source did not provide a certificate"));
            return;
          }
          const raw = peer.raw;
          const fingerprint = decode(CertificateFingerprint)(
            createHash("sha256").update(raw).digest("hex"),
          );
          const pem = new X509Certificate(raw).toString();
          socket.end();
          resolveCertificate({ pem, fingerprint });
        });
        socket.once("timeout", () => {
          socket.destroy(new Error("TLS connection timed out"));
        });
        socket.once("error", rejectCertificate);
      }),
    catch: (cause) => {
      // A refused or reset connection means nothing answered at the endpoint
      // (a stopped Source, or a tunnel that is down), not a certificate
      // problem; say which so the operator looks at the right component.
      const code = cause instanceof Error && "code" in cause ? String(cause.code) : "";
      return new EnrollmentTransportError({
        operation: "inspect source certificate",
        message: code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE"
          ? `nothing answered at the Source endpoint ${endpoint.host} (${code}); start the Source, or run \`canonfig tunnel start\` if it is reached through a managed tunnel`
          : "Canonfig could not read the Source's connection certificate. Check that the Source service and SSH tunnel are running, then try again.",
      });
    },
  });

const requestJson = (
  method: "GET" | "POST",
  endpoint: URL,
  path: string,
  certificate: PinnedCertificate,
  body?: EnrollFollowerRequest | FleetReport | MachineHealthReport | undefined,
  authorization?: Redacted.Redacted<string> | undefined,
  timeoutMilliseconds = defaultTimeoutMilliseconds,
  versionPolicy: "paired" | "fleet" = "paired",
): Effect.Effect<JsonResponse, EnrollmentTransportError | SourceVersionMismatchError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<JsonResponse>((resolveResponse, rejectResponse) => {
        const encoded = body === undefined ? undefined : JSON.stringify(body);
        const headers: OutgoingHttpHeaders = {
          accept: "application/json",
          [canonfigVersionHeader]: buildIdentity.packageVersion,
        };
        if (encoded !== undefined) {
          headers["content-type"] = "application/json";
          headers["content-length"] = Buffer.byteLength(encoded);
        }
        if (authorization !== undefined) {
          headers.authorization = `Bearer ${Redacted.value(authorization)}`;
        }
        const request = httpsRequest({
          protocol: "https:",
          hostname: endpoint.hostname.replaceAll("[", "").replaceAll("]", ""),
          port: endpoint.port,
          path,
          method,
          ca: certificate.pem,
          rejectUnauthorized: true,
          checkServerIdentity: checkSourceServerIdentity(certificate.fingerprint),
          minVersion: "TLSv1.2",
          headers,
        }, (response) => {
          const sourceVersion = announcedVersion(response.headers[canonfigVersionHeader]);
          if (versionPolicy === "paired" && !peerVersionCompatible(sourceVersion)) {
            rejectResponse(sourceVersionMismatch(sourceVersion));
            request.destroy();
            return;
          }
          const chunks: Array<Buffer> = [];
          let bytes = 0;
          response.once("error", (cause) => {
            request.destroy();
            rejectResponse(cause);
          });
          response.once("close", () => {
            if (response.complete) return;
            request.destroy();
            rejectResponse(new Error("source enrollment response was incomplete"));
          });
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes > maximumResponseBytes) {
              request.destroy(new Error("response exceeds the size limit"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            try {
              if (!response.complete) throw new Error("source enrollment response was incomplete");
              resolveResponse({
                status: response.statusCode ?? 500,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              });
            } catch {
              rejectResponse(new Error("source returned malformed JSON"));
            }
          });
        });
        request.setTimeout(timeoutMilliseconds, () => {
          request.destroy(new Error("source request timed out"));
        });
        request.once("error", rejectResponse);
        request.end(encoded);
      }),
    catch: (cause) =>
      cause instanceof SourceVersionMismatchError
        ? cause
        : new EnrollmentTransportError({
          operation: "request source enrollment endpoint",
          message: "This machine could not reach the Source. Check that the Source service and SSH tunnel are running, then try again.",
        }),
  });

/**
 * Rebuild a source-reported enrollment failure from its wire tag and message.
 * The wire envelope carries only `{ error, message }`, so errors with richer
 * fields are reconstructed with safe placeholders that preserve their
 * classification. In particular, a source-side credential-store failure must
 * stay a `CredentialStorageError` (human action, exit 3), not collapse into
 * a generic transport failure (exit 6).
 */
export const reconstructEnrollmentWireError = (
  tag: string,
  message: string,
): EnrollmentError => {
  switch (tag) {
    case "InvitationNotFoundError":
      return new InvitationNotFoundError({ message });
    case "InvitationExpiredError":
      return new InvitationExpiredError({ message });
    case "InvitationReplayError":
      return new InvitationReplayError({ message });
    case "EnrollmentSourceMismatchError":
      return new EnrollmentSourceMismatchError({ message });
    case "EnrollmentFingerprintMismatchError":
      return new EnrollmentFingerprintMismatchError({ message });
    case "MalformedEnrollmentRequestError":
      return new MalformedEnrollmentRequestError({ message });
    case "CredentialStorageError":
      return new CredentialStorageError({
        operation: "store credential",
        reference: "source credential",
        message,
      });
    case "DuplicateFollowerIdentityError":
      return new DuplicateFollowerIdentityError({ message });
    case "InvalidFollowerCredentialError":
      return new InvalidFollowerCredentialError({ message });
    case "RevokedFollowerCredentialError":
      return new RevokedFollowerCredentialError({ message });
    case "TransportResourceNotFoundError":
      return new TransportResourceNotFoundError({ resource: "transport-resource" });
    case "TransportUnauthorizedError":
      return new TransportUnauthorizedError({ resource: "transport-resource" });
    case "TransportSizeLimitError":
      return new TransportSizeLimitError({ artifact: "transport-response", limit: 0 });
    case "TransportIntegrityError":
      return new TransportIntegrityError({ artifact: "source", message });
    default:
      return new EnrollmentTransportError({
        operation: "source enrollment request",
        message: `the source rejected the enrollment request (${tag})`,
      });
  }
};

const wireError = (
  response: JsonResponse,
): Effect.Effect<never, EnrollmentError> =>
  Schema.decodeUnknownEffect(WireEnrollmentErrorSchema)(response.body).pipe(
    Effect.mapError(() =>
      new EnrollmentTransportError({
        operation: "decode enrollment failure",
        message: "the source returned an invalid enrollment failure",
      })
    ),
    Effect.flatMap((error) =>
      Effect.fail(reconstructEnrollmentWireError(error.error, error.message))
    ),
  );

const enrollmentPhaseTimeout = (input: FollowerEnrollmentInput): number =>
  input.timeoutMilliseconds ?? defaultTimeoutMilliseconds;

const abortEnrollmentPhase = (
  signal: AbortSignal | undefined,
): Effect.Effect<never, TransportInterruptedError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<never>((_resolve, reject) => {
        if (signal?.aborted === true) {
          reject(new TransportInterruptedError({ operation: "enroll follower" }));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(new TransportInterruptedError({ operation: "enroll follower" })),
          { once: true },
        );
      }),
    catch: (cause) =>
      cause instanceof TransportInterruptedError
        ? cause
        : new TransportInterruptedError({ operation: "enroll follower" }),
  });

/**
 * Bound one enrollment network phase in time and make it cancellable.
 *
 * A timed-out or cancelled phase fails without storing anything locally, so a
 * retry either resumes the recorded pending enrollment or fails cleanly on
 * the spent single-use invitation instead of leaking a half-written state.
 */
const enrollmentPhase = <A, E>(
  phase: Effect.Effect<A, E>,
  input: FollowerEnrollmentInput,
): Effect.Effect<A, E | EnrollmentTransportError | TransportInterruptedError> => {
  const raced = input.signal === undefined
    ? phase
    : Effect.raceFirst(phase, abortEnrollmentPhase(input.signal));
  return raced.pipe(
    Effect.timeoutOption(enrollmentPhaseTimeout(input)),
    Effect.flatMap((option) =>
      option._tag === "Some"
        ? Effect.succeed(option.value)
        : Effect.fail(new EnrollmentTransportError({
          operation: "enroll follower",
          message: "Joining the Source timed out. Check this machine's enrollment before retrying. If the invitation was used, create a new one on the Source.",
        }))
    ),
  );
};


export const enrollFollower = (
  input: FollowerEnrollmentInput,
): Effect.Effect<FollowerEnrollment, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    // Check that this machine can keep a credential before the invitation is
    // spent. Storing it afterwards meant an unavailable credential store burned
    // a single-use invitation and the operator had to ask for another one.
    const capability = yield* machine.credentialCapability().pipe(
      Effect.mapError(() =>
        new CredentialStorageError({
          operation: "store",
          reference: "follower credential",
          message: "this machine's credential storage could not be inspected",
        })
      ),
    );
    if (capability.kind === "unavailable") {
      return yield* new CredentialStorageError({
        operation: "store",
        reference: "follower credential",
        message: `secure follower credential storage is unavailable. ${capability.recovery}`,
      });
    }
    // MagicDNS lookup is network work too, so it shares the phase deadline and cancellation.
    const endpoint = yield* enrollmentPhase(checkedEndpoint(input.invitation.endpoint, enrollmentPhaseTimeout(input)), input);
    const certificate = yield* enrollmentPhase(
      inspectCertificate(endpoint, enrollmentPhaseTimeout(input)),
      input,
    );
    if (certificate.fingerprint !== input.invitation.tlsFingerprint) {
      return yield* new EnrollmentFingerprintMismatchError({
        message: "The Source's certificate fingerprint does not match this invitation. Stop and verify the Source through a trusted connection, then request a new invitation. Do not bypass this check.",
      });
    }
    const response = yield* enrollmentPhase(requestJson(
      "POST",
      endpoint,
      "/v1/enrollment",
      certificate,
      {
        code: input.invitation.code,
        nonce: input.invitation.nonce,
        sourceFingerprint: input.invitation.sourceFingerprint,
        tlsFingerprint: input.invitation.tlsFingerprint,
        followerName: input.followerName,
      },
      undefined,
      enrollmentPhaseTimeout(input),
    ), input);
    if (response.status !== 201) return yield* wireError(response);
    const enrolled = yield* Schema.decodeUnknownEffect(EnrollFollowerResponseSchema)(
      response.body,
    ).pipe(
      Effect.mapError(() =>
        new EnrollmentTransportError({
          operation: "decode enrollment response",
          message: "the source returned an invalid enrollment response",
        })
      ),
    );
    if (enrolled.source.publicKeyFingerprint !== input.invitation.sourceFingerprint) {
      return yield* new EnrollmentSourceMismatchError({
        message: "The Source identity returned while joining does not match this invitation. Stop and verify the intended Source through a trusted connection, then request a new invitation.",
      });
    }
    if (enrolled.tlsFingerprint !== input.invitation.tlsFingerprint) {
      return yield* new EnrollmentFingerprintMismatchError({
        message: "The connection certificate returned while joining does not match this invitation. Stop and verify the Source through a trusted connection, then request a new invitation.",
      });
    }
    // A fresh item per enrollment: rotating or replacing an identity must not
    // overwrite the credential that still authenticates until the new one is
    // finalized. The caller retires the previous item afterwards.
    const credentialReference = yield* machine.storeCredential({
      name: `canonfig-follower-${enrolled.follower.id}-${enrolled.source.publicKeyFingerprint}-${randomUUID()}`,
      value: Redacted.make(enrolled.credential),
      beforeStore: input.beforeStoreCredential,
    }).pipe(
      Effect.mapError((error) =>
        new CredentialStorageError({
          operation: "store",
          reference: "follower credential",
          message: `the follower credential could not be stored in this machine's credential store: ${credentialFailureDetail(error)}`,
        })
      ),
    );
    const credential = Redacted.make(enrolled.credential);
    if (input.finalize !== false) {
      const finalized = yield* enrollmentPhase(requestJson(
        "POST",
        endpoint,
        "/v1/enrollment/finalize",
        certificate,
        undefined,
        credential,
        enrollmentPhaseTimeout(input),
      ), input);
      if (finalized.status !== 200) return yield* wireError(finalized);
    }
    return {
      follower: enrolled.follower,
      credentialReference,
      source: enrolled.source,
      tlsFingerprint: enrolled.tlsFingerprint,
      authorizedProfiles: enrolled.authorizedProfiles,
    };
  });

/**
 * Reading the enrolled credential happens on this machine before any Source
 * request, so its failure is a local credential-store problem (locked
 * keyring or Keychain, missing session bus) and keeps the native recovery
 * text. It must never read as a Source-side authentication or revocation.
 */
const followerCredentialReadFailure = (error: MachineStateError): CredentialStorageError =>
  new CredentialStorageError({
    operation: "load",
    reference: "follower credential",
    message: `the follower credential could not be read from this machine's credential store: ${credentialFailureDetail(error)}`,
  });

const mutateEnrollment = (
  input: {
    readonly endpoint: string;
    readonly tlsFingerprint: typeof CertificateFingerprint.Type;
    readonly credentialReference: typeof CredentialReference.Type;
    readonly path:
      | "/v1/enrollment/cancel"
      | "/v1/enrollment/finalize"
      | "/v1/enrollment/revoke";
  },
): Effect.Effect<void, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const endpoint = yield* checkedEndpoint(input.endpoint);
    const certificate = yield* inspectCertificate(endpoint);
    if (certificate.fingerprint !== input.tlsFingerprint) {
      return yield* new EnrollmentFingerprintMismatchError({
        message: "the source TLS fingerprint does not match the pinned fingerprint",
      });
    }
    const credential = yield* machine.loadCredential({
      reference: input.credentialReference,
    }).pipe(
      Effect.mapError(followerCredentialReadFailure),
    );
    const response = yield* requestJson(
      "POST",
      endpoint,
      input.path,
      certificate,
      undefined,
      credential,
    );
    if (response.status !== 200) return yield* wireError(response);
  });

export const cancelFollowerEnrollment = (
  input: {
    readonly endpoint: string;
    readonly tlsFingerprint: typeof CertificateFingerprint.Type;
    readonly credentialReference: typeof CredentialReference.Type;
  },
): Effect.Effect<void, EnrollmentError, MachineState> =>
  mutateEnrollment({ ...input, path: "/v1/enrollment/cancel" });

export const finalizeFollowerEnrollment = (
  input: {
    readonly endpoint: string;
    readonly tlsFingerprint: typeof CertificateFingerprint.Type;
    readonly credentialReference: typeof CredentialReference.Type;
  },
): Effect.Effect<void, EnrollmentError, MachineState> =>
  mutateEnrollment({ ...input, path: "/v1/enrollment/finalize" });

export const revokeFollowerEnrollment = (
  input: {
    readonly endpoint: string;
    readonly tlsFingerprint: typeof CertificateFingerprint.Type;
    readonly credentialReference: typeof CredentialReference.Type;
  },
): Effect.Effect<void, EnrollmentError, MachineState> =>
  mutateEnrollment({ ...input, path: "/v1/enrollment/revoke" });

export const authenticateFollower = (
  input: FollowerAuthenticationInput,
): Effect.Effect<typeof AuthenticatedFollowerSchema.Type, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const endpoint = yield* checkedEndpoint(input.endpoint);
    const certificate = yield* inspectCertificate(endpoint);
    if (certificate.fingerprint !== input.tlsFingerprint) {
      return yield* new EnrollmentFingerprintMismatchError({
        message: "the source TLS fingerprint does not match the pinned fingerprint",
      });
    }
    const credential = yield* machine.loadCredential({
      reference: input.credentialReference,
    }).pipe(
      Effect.mapError(followerCredentialReadFailure),
    );
    const response = yield* requestJson(
      "GET",
      endpoint,
      "/v1/enrollment/authenticate",
      certificate,
      undefined,
      credential,
    );
    if (response.status !== 200) return yield* wireError(response);
    return yield* Schema.decodeUnknownEffect(AuthenticatedFollowerSchema)(response.body).pipe(
      Effect.mapError(() =>
        new EnrollmentTransportError({
          operation: "decode authentication response",
          message: "the source returned an invalid authentication response",
        })
      ),
    );
  });

const SourceLookResponse = Schema.Struct({ look: Schema.NullOr(SourceLook) });

/**
 * How the Source's card is customized, read with this Follower's credential.
 * undefined when the Source saved none, or predates `/v1/source/look` (404).
 */
export const fetchSourceLook = (
  input: FollowerAuthenticationInput,
): Effect.Effect<SourceLook | undefined, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const endpoint = yield* checkedEndpoint(input.endpoint);
    const certificate = yield* inspectCertificate(endpoint);
    if (certificate.fingerprint !== input.tlsFingerprint) {
      return yield* new EnrollmentFingerprintMismatchError({
        message: "the source TLS fingerprint does not match the pinned fingerprint",
      });
    }
    const credential = yield* machine.loadCredential({ reference: input.credentialReference }).pipe(
      Effect.mapError(followerCredentialReadFailure),
    );
    const response = yield* requestJson("GET", endpoint, "/v1/source/look", certificate, undefined, credential);
    if (response.status === 404) return undefined;
    if (response.status !== 200) return yield* wireError(response);
    const decoded = yield* Schema.decodeUnknownEffect(SourceLookResponse)(response.body).pipe(
      Effect.mapError(() =>
        new EnrollmentTransportError({
          operation: "decode source look",
          message: "the source returned an invalid look",
        })
      ),
    );
    return decoded.look ?? undefined;
  });

const SourceDescriptorSchema = Schema.Struct({
  source: Schema.Struct({
    publicKeyFingerprint: CertificateFingerprint,
  }),
  tlsFingerprint: CertificateFingerprint,
});

export interface SourceDescriptorProbeInput {
  readonly endpoint: string;
  readonly tlsFingerprint: typeof CertificateFingerprint.Type;
  readonly timeoutMilliseconds?: number | undefined;
}

export interface SourceDescriptorProbe {
  readonly observedTlsFingerprint: typeof CertificateFingerprint.Type;
  readonly tlsMatch: boolean;
  readonly sourceFingerprint: string | undefined;
  /** The release the Source announced; undefined when it predates the handshake. */
  readonly sourceVersion: string | undefined;
}

/**
 * Describe the source behind an endpoint without authenticating.
 *
 * A pin mismatch is reported rather than thrown so callers can tell tunnel
 * tampering apart from an unreachable endpoint.
 */
export const probeSourceDescriptor = (
  input: SourceDescriptorProbeInput,
): Effect.Effect<SourceDescriptorProbe, EnrollmentTransportError> => {
  const timeout = input.timeoutMilliseconds ?? defaultTimeoutMilliseconds;
  return checkedEndpoint(input.endpoint, timeout).pipe(Effect.flatMap((endpoint) => Effect.tryPromise({
    try: () =>
      new Promise<SourceDescriptorProbe>((resolveProbe, rejectProbe) => {
        const host = endpoint.hostname.replaceAll("[", "").replaceAll("]", "");
        const port = Number(endpoint.port || "443");
        let secured = false;
        const socket = tlsConnect({
          host,
          port,
          rejectUnauthorized: false,
          minVersion: "TLSv1.2",
        });
        socket.setTimeout(timeout);
        socket.once("secureConnect", () => {
          secured = true;
          const peer = socket.getPeerCertificate();
          if (peer.raw === undefined) {
            socket.destroy();
            rejectProbe(new Error("source did not provide a certificate"));
            return;
          }
          const raw = peer.raw;
          const observed = createHash("sha256").update(raw).digest("hex");
          const pem = new X509Certificate(raw).toString();
          socket.end();
          if (observed !== input.tlsFingerprint) {
            resolveProbe({
              observedTlsFingerprint: decode(CertificateFingerprint)(observed),
              tlsMatch: false,
              sourceFingerprint: undefined,
              sourceVersion: undefined,
            });
            return;
          }
          const request = httpsRequest({
            protocol: "https:",
            hostname: host,
            port: endpoint.port,
            path: "/v1/enrollment/source",
            method: "GET",
            ca: pem,
            rejectUnauthorized: true,
            checkServerIdentity: checkSourceServerIdentity(input.tlsFingerprint),
            minVersion: "TLSv1.2",
            headers: {
              accept: "application/json",
              [canonfigVersionHeader]: buildIdentity.packageVersion,
            },
          }, (response) => {
            const chunks: Array<Buffer> = [];
            let bytes = 0;
            response.on("data", (chunk: Buffer) => {
              bytes += chunk.byteLength;
              if (bytes > maximumResponseBytes) {
                request.destroy(new Error("descriptor exceeds the size limit"));
                return;
              }
              chunks.push(chunk);
            });
            response.once("aborted", () => {
              rejectProbe(new Error("source descriptor response was aborted"));
            });
            response.once("error", rejectProbe);
            response.once("close", () => {
              if (!response.complete) {
                rejectProbe(new Error("source descriptor response closed before EOF"));
              }
            });
            response.on("end", () => {
              try {
                if (response.statusCode !== 200) throw new Error("descriptor request failed");
                const descriptor = decode(SourceDescriptorSchema)(
                  JSON.parse(Buffer.concat(chunks).toString("utf8")),
                );
                resolveProbe({
                  observedTlsFingerprint: decode(CertificateFingerprint)(observed),
                  tlsMatch: true,
                  sourceFingerprint: descriptor.source.publicKeyFingerprint,
                  sourceVersion: announcedVersion(response.headers[canonfigVersionHeader]),
                });
              } catch {
                rejectProbe(new Error("source descriptor is malformed"));
              }
            });
          });
          request.setTimeout(timeout, () => {
            request.destroy(new Error("descriptor request timed out"));
          });
          request.once("error", rejectProbe);
          request.end();
        });
        socket.once("timeout", () => {
          socket.destroy(new Error("TLS connection timed out"));
        });
        socket.once("error", rejectProbe);
        socket.once("close", () => {
          if (!secured) rejectProbe(new Error("TLS connection closed before readiness"));
        });
      }),
    catch: () =>
      new EnrollmentTransportError({
        operation: "probe source descriptor",
        message: "the source descriptor could not be probed",
      }),
  })));
};

export interface FollowerLifecycleInput extends FollowerTransportInput {
  readonly profile: string;
  readonly appliedRevisions: ReadonlyArray<string>;
}

export interface FollowerLifecycleState {
  readonly reached: boolean;
  readonly detail: string;
}

export interface FollowerLifecycleReport {
  readonly discovered: FollowerLifecycleState;
  readonly selected: FollowerLifecycleState;
  readonly reachable: FollowerLifecycleState;
  readonly enrolled: FollowerLifecycleState;
  readonly converged: FollowerLifecycleState & { readonly revision?: string };
}
const appliesPublishedRevision = (applied: string, published: string): boolean =>
  applied === published || applied.startsWith(`${published}:view:`);


/**
 * Report follower lifecycle as five separate states.
 *
 * Each state is probed independently so a follower can be selected but
 * unreachable, or enrolled but not converged, without collapsing the
 * distinction the way a single status word would.
 */
export const queryFollowerLifecycle = (
  input: FollowerLifecycleInput,
): Effect.Effect<FollowerLifecycleReport, never, MachineState> =>
  Effect.gen(function*() {
    const discovered: FollowerLifecycleState = {
      reached: true,
      detail: `source endpoint ${input.endpoint} is configured`,
    };
    const selected: FollowerLifecycleState = {
      reached: true,
      detail: `following profile ${input.profile}`,
    };
    const probe = yield* probeSourceDescriptor({
      endpoint: input.endpoint,
      tlsFingerprint: input.tlsFingerprint,
      timeoutMilliseconds: input.timeoutMilliseconds,
    }).pipe(
      Effect.match({ onFailure: () => undefined, onSuccess: (result) => result }),
    );
    const reachable: FollowerLifecycleState =
      probe !== undefined
        && probe.tlsMatch
        && probe.sourceFingerprint === input.sourceFingerprint
        && peerVersionCompatible(probe.sourceVersion)
        ? {
          reached: true,
          detail: "the source is reachable with pinned TLS and signing identities",
        }
        : {
          reached: false,
          detail: probe === undefined
            ? "the source is unreachable"
            : !probe.tlsMatch
            ? "the source TLS identity does not match the pinned fingerprint"
            : probe.sourceFingerprint !== input.sourceFingerprint
            ? "the source signing identity does not match the pinned fingerprint"
            : versionMismatchMessage(probe.sourceVersion, buildIdentity.packageVersion),
        };
    const authenticated = reachable.reached
      ? yield* authenticateFollower(input).pipe(
        Effect.match({ onFailure: () => undefined, onSuccess: (result) => result }),
      )
      : undefined;
    const enrolled: FollowerLifecycleState = authenticated === undefined
      ? {
        reached: false,
        detail: reachable.reached
          ? "the follower credential is invalid, revoked, or unavailable"
          : "enrollment could not be checked while the source is unreachable",
      }
      : {
        reached: true,
        detail: `enrolled as ${authenticated.follower.name} (${authenticated.follower.id})`,
      };
    const revisions = authenticated === undefined
      ? undefined
      : yield* listRevisions(input).pipe(
        Effect.match({ onFailure: () => undefined, onSuccess: (result) => result }),
      );
    const latest = revisions?.revisions
      .filter((revision) => revision.profileId === input.profile)
      .sort((left, right) => right.sequence - left.sequence)[0];
    const converged: FollowerLifecycleReport["converged"] = latest === undefined
      ? {
        reached: false,
        detail: revisions === undefined
          ? "convergence could not be checked"
          : `profile ${input.profile} has no authorized revision`,
      }
      : input.appliedRevisions.some((applied) => appliesPublishedRevision(applied, latest.id))
      ? { reached: true, detail: `applied revision ${latest.id}`, revision: latest.id }
      : {
        reached: false,
        revision: latest.id,
        detail: input.appliedRevisions.length === 0
          ? `revision ${latest.id} has never been applied`
          : `revision ${latest.id} is not applied`,
      };
    return { discovered, selected, reachable, enrolled, converged };
  });

const asJson = <Value>(value: Value): JsonValue =>
  decode(Schema.MutableJson)(JSON.parse(JSON.stringify(value)));

const transportRequest = (
  endpoint: URL,
  path: string,
  certificate: PinnedCertificate,
  credential: Redacted.Redacted<string>,
  maximumBytes: number,
  timeoutMilliseconds: number,
  signal: AbortSignal | undefined,
  range?: { readonly start: number; readonly end: number } | undefined,
): Effect.Effect<BinaryResponse, EnrollmentError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<BinaryResponse>((resolveResponse, rejectResponse) => {
        let settled = false;
        const resolveOnce = (response: BinaryResponse): void => {
          if (settled) return;
          settled = true;
          resolveResponse(response);
        };
        const rejectOnce = (cause: Error): void => {
          if (settled) return;
          settled = true;
          rejectResponse(cause);
        };
        if (signal?.aborted === true) {
          rejectOnce(new TransportInterruptedError({
            operation: "request source transport endpoint",
          }));
          return;
        }
        const headers: OutgoingHttpHeaders = {
          authorization: `Bearer ${Redacted.value(credential)}`,
          accept: "application/json, application/octet-stream",
          [canonfigVersionHeader]: buildIdentity.packageVersion,
        };
        if (range !== undefined) headers.range = `bytes=${range.start}-${range.end}`;
        const request = httpsRequest({
          protocol: "https:",
          hostname: endpoint.hostname.replaceAll("[", "").replaceAll("]", ""),
          port: endpoint.port,
          path,
          method: "GET",
          ca: certificate.pem,
          rejectUnauthorized: true,
          checkServerIdentity: checkSourceServerIdentity(certificate.fingerprint),
          minVersion: "TLSv1.2",
          headers,
        }, (response) => {
          const sourceVersion = announcedVersion(response.headers[canonfigVersionHeader]);
          if (!peerVersionCompatible(sourceVersion)) {
            rejectOnce(sourceVersionMismatch(sourceVersion));
            request.destroy();
            return;
          }
          const chunks: Array<Buffer> = [];
          let bytes = 0;
          const incomplete = (): void => {
            rejectOnce(new TransportInterruptedError({
              operation: "receive source transport response",
            }));
            request.destroy();
          };
          response.once("error", incomplete);
          response.once("close", () => {
            if (!response.complete) incomplete();
          });
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes > maximumBytes) {
              rejectOnce(new TransportSizeLimitError({
                artifact: path,
                limit: maximumBytes,
              }));
              response.destroy();
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            if (!response.complete) {
              incomplete();
              return;
            }
            const body = Buffer.concat(chunks);
            if ((response.statusCode ?? 500) >= 400) {
              try {
                resolveOnce({
                  status: response.statusCode ?? 500,
                  body,
                  contentRange: response.headers["content-range"],
                  contentLength: Number(response.headers["content-length"]),
                  errorBody: JSON.parse(body.toString("utf8")),
                });
              } catch {
                rejectOnce(new TransportMalformedResponseError({
                  operation: "decode transport failure",
                  message: "the source returned an invalid failure",
                }));
              }
              return;
            }
            resolveOnce({
              status: response.statusCode ?? 500,
              body,
              contentRange: response.headers["content-range"],
              contentLength: Number(response.headers["content-length"]),
            });
          });
        });
        const abort = (): void => {
          request.destroy(new TransportInterruptedError({
            operation: "request source transport endpoint",
          }));
        };
        signal?.addEventListener("abort", abort, { once: true });
        request.setTimeout(timeoutMilliseconds, () => {
          request.destroy(new TransportInterruptedError({
            operation: "request source transport endpoint",
          }));
        });
        request.once("error", rejectOnce);
        request.once("close", () => signal?.removeEventListener("abort", abort));
        request.end();
      }),
    catch: (cause) => {
      if (
        cause instanceof TransportInterruptedError
        || cause instanceof TransportMalformedResponseError
        || cause instanceof TransportSizeLimitError
        || cause instanceof SourceVersionMismatchError
      ) return cause;
      return new EnrollmentTransportError({
        operation: "request source transport endpoint",
        message: "the source transport endpoint could not be reached",
      });
    },
  });

const transportContext = (
  input: FollowerTransportInput,
): Effect.Effect<{
  readonly endpoint: URL;
  readonly certificate: PinnedCertificate;
  readonly credential: Redacted.Redacted<string>;
}, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const endpoint = yield* checkedEndpoint(input.endpoint, input.timeoutMilliseconds);
    const certificate = yield* inspectCertificate(endpoint, input.timeoutMilliseconds);
    if (certificate.fingerprint !== input.tlsFingerprint) {
      return yield* new EnrollmentFingerprintMismatchError({
        message: "the source TLS fingerprint does not match the pinned fingerprint",
      });
    }
    const credential = yield* machine.loadCredential({
      reference: input.credentialReference,
    }).pipe(
      Effect.mapError(followerCredentialReadFailure),
    );
    return { endpoint, certificate, credential };
  });

/** Fleet control has its own signed protocol, independent of profile release skew. */
export const requestFleetUpdate = (input: FollowerTransportInput, report?: FleetReport) => Effect.gen(function*() {
  const context = yield* transportContext(input);
  const response = yield* requestJson(report === undefined ? "GET" : "POST", context.endpoint,
    report === undefined ? "/v1/fleet-update" : "/v1/fleet-update/report", context.certificate,
    report, context.credential, input.timeoutMilliseconds, "fleet");
  if (response.status !== 200) return yield* wireError(response);
  if (report !== undefined) return { directive: null };
  return yield* Schema.decodeUnknownEffect(FleetPoll, { onExcessProperty: "error" })(response.body).pipe(
    Effect.mapError(() => new TransportMalformedResponseError({ operation: "read Fleet Update", message: "The Source returned an invalid Fleet Update response" })));
});

/** Sends this follower's latest doctor report to the Source. */
export const reportMachineHealth = (input: FollowerTransportInput, report: MachineHealthReport) => Effect.gen(function*() {
  const context = yield* transportContext(input);
  const response = yield* requestJson("POST", context.endpoint, "/v1/machine-health/report", context.certificate,
    report, context.credential, input.timeoutMilliseconds, "fleet");
  if (response.status !== 200) return yield* wireError(response);
});

const transportFailure = (
  response: BinaryResponse,
): Effect.Effect<never, EnrollmentError> =>
  wireError({ status: response.status, body: response.errorBody });

const decodeJsonBody = <
  SchemaValue extends Schema.ConstraintDecoder<unknown, never>,
>(
  schema: SchemaValue,
  response: BinaryResponse,
  operation: string,
): Effect.Effect<SchemaValue["Type"], TransportMalformedResponseError> =>
  Effect.try({
    try: () => decode(schema)(JSON.parse(Buffer.from(response.body).toString("utf8"))),
    catch: () =>
      new TransportMalformedResponseError({
        operation,
        message: "the source returned malformed transport metadata",
      }),
  });

const verifyMetadata = (
  metadata: RevisionMetadata,
  sourceFingerprint: string,
): Effect.Effect<RevisionMetadata, TransportIntegrityError> =>
  Effect.try({
    try: () => {
      const publicKey = createPublicKey(metadata.signingPublicKey);
      const fingerprint = createHash("sha256").update(publicKey.export({
        type: "spki",
        format: "der",
      })).digest("hex");
      if (
        fingerprint !== sourceFingerprint
        || metadata.signingKeyId !== `ed25519:${sourceFingerprint}`
      ) {
        throw new Error("source signing identity mismatch");
      }
      const unsigned = {
        id: metadata.id,
        profileId: metadata.profileId,
        sequence: metadata.sequence,
        digest: metadata.digest,
        publishedAt: metadata.publishedAt,
        resources: metadata.resources,
        scheduleDefault: metadata.scheduleDefault,
        signingKeyId: metadata.signingKeyId,
        signingPublicKey: metadata.signingPublicKey,
        sourceSignature: metadata.sourceSignature,
      };
      if (digestOf(asJson(unsigned)) !== metadata.metadataDigest) {
        throw new Error("revision metadata digest mismatch");
      }
      const payload = canonicalJson(asJson({
        ...unsigned,
        metadataDigest: metadata.metadataDigest,
      }));
      if (
        !metadata.signature.startsWith("ed25519:")
        || !verify(
          null,
          Buffer.from(payload),
          publicKey,
          Buffer.from(metadata.signature.slice("ed25519:".length), "base64url"),
        )
      ) {
        throw new Error("revision metadata signature mismatch");
      }
      return metadata;
    },
    catch: (cause) =>
      new TransportIntegrityError({
        artifact: "revision-metadata",
        message: cause instanceof Error
          ? cause.message
          : "revision metadata verification failed",
      }),
  });

export const listRevisions = (
  input: FollowerTransportInput,
): Effect.Effect<RevisionList, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const context = yield* transportContext(input);
    const response = yield* transportRequest(
      context.endpoint,
      "/v1/transport/revisions",
      context.certificate,
      context.credential,
      defaultMaximumMetadataBytes,
      input.timeoutMilliseconds ?? defaultTimeoutMilliseconds,
      input.signal,
    );
    if (response.status !== 200) return yield* transportFailure(response);
    return yield* decodeJsonBody(
      RevisionListSchema,
      response,
      "decode revision list",
    );
  });

export const getRevisionMetadata = (
  input: RevisionMetadataInput,
): Effect.Effect<RevisionMetadata, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const context = yield* transportContext(input);
    const response = yield* transportRequest(
      context.endpoint,
      `/v1/transport/revisions/${encodeURIComponent(input.revisionId)}`,
      context.certificate,
      context.credential,
      input.maximumMetadataBytes ?? defaultMaximumMetadataBytes,
      input.timeoutMilliseconds ?? defaultTimeoutMilliseconds,
      input.signal,
    );
    if (response.status !== 200) return yield* transportFailure(response);
    const metadata = yield* decodeJsonBody(
      RevisionMetadataSchema,
      response,
      "decode revision metadata",
    );
    return yield* verifyMetadata(metadata, input.sourceFingerprint);
  });

/** Only hand a range to the caller after its authenticated response matches the signed blob length. */
const retrieveBlobRanges = <E>(
  input: BlobRetrievalInput,
  start: number,
  accept: (offset: number, bytes: Buffer) => Effect.Effect<void, E>,
): Effect.Effect<void, EnrollmentError | E, MachineState> =>
  Effect.gen(function*() {
    const context = yield* transportContext(input);
    const maximumRangeBytes = input.maximumBlobBytes ?? defaultMaximumBlobBytes;
    if (!Number.isSafeInteger(maximumRangeBytes) || maximumRangeBytes <= 0) {
      return yield* new TransportSizeLimitError({
        artifact: input.blobId,
        limit: maximumRangeBytes,
      });
    }
    if (input.revisionId === undefined || input.blobBytes === undefined) {
      return yield* new TransportMalformedResponseError({
        operation: "retrieve blob",
        message: "selected revision and signed blob length are required",
      });
    }
    let offset = start;
    if (offset > 0 && offset === input.blobBytes) return;
    do {
      const end: number = input.blobBytes === 0
        ? 0
        : Math.min(input.blobBytes - 1, offset + maximumRangeBytes - 1);
      const response: BinaryResponse = yield* transportRequest(
        context.endpoint,
        `/v1/transport/revisions/${encodeURIComponent(input.revisionId)}/blobs/${input.blobId}`,
        context.certificate,
        context.credential,
        maximumRangeBytes,
        input.timeoutMilliseconds ?? defaultTimeoutMilliseconds,
        input.signal,
        { start: offset, end },
      );
      if (input.blobBytes === 0) {
        if (
          response.status !== 200
          || response.body.byteLength !== 0
          || response.contentLength !== 0
        ) {
          return yield* new TransportMalformedResponseError({
            operation: "retrieve empty blob",
            message: "the source returned invalid empty blob metadata",
          });
        }
        break;
      }
      if (response.status !== 206) return yield* transportFailure(response);
      const range: RegExpExecArray | null = response.contentRange === undefined
        ? null
        : /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.contentRange);
      const observedStart = Number(range?.[1]);
      const observedEnd = Number(range?.[2]);
      const observedTotal: number = Number(range?.[3]);
      if (
        range === null
        || observedStart !== offset
        || observedEnd !== end
        || observedTotal !== input.blobBytes
        || response.body.byteLength !== end - offset + 1
        || response.contentLength !== response.body.byteLength
      ) {
        return yield* new TransportMalformedResponseError({
          operation: "retrieve blob range",
          message: "the source returned inconsistent byte range metadata",
        });
      }
      yield* accept(offset, response.body);
      offset = end + 1;
      input.onProgress?.(offset);
    } while (offset < input.blobBytes);
  });

export const retrieveBlob = (
  input: BlobRetrievalInput,
): Effect.Effect<Uint8Array, EnrollmentError, MachineState> =>
  Effect.gen(function*() {
    const chunks: Array<Buffer> = [];
    yield* retrieveBlobRanges(input, 0, (_offset, bytes) => Effect.sync(() => { chunks.push(bytes); }));
    const bytes = Buffer.concat(chunks, input.blobBytes);
    if (sha256BytesHex(bytes) !== input.blobId) {
      return yield* new TransportIntegrityError({
        artifact: input.blobId,
        message: "blob digest mismatch",
      });
    }
    return bytes;
  });

const atomicWrite = (
  path: string,
  bytes: Uint8Array,
): Promise<void> => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  return writeFile(temporary, bytes, { flag: "wx", mode: 0o600 })
    .then(async () => {
      const file = await open(temporary, "r");
      try {
        await file.sync().catch((cause: NodeJS.ErrnoException) => {
          if (
            process.platform !== "win32"
            || (cause.code !== "EPERM" && cause.code !== "EINVAL")
          ) {
            throw cause;
          }
        });
      } finally {
        await file.close();
      }
      await rename(temporary, path);
    })
    .catch(async (cause) => {
      await unlink(temporary).catch(() => undefined);
      throw cause;
    });
};

const filesystemCause = (cause: unknown): string => {
  if (!(cause instanceof Error)) return "unknown filesystem failure";
  const decodedCode = Schema.decodeUnknownOption(
    Schema.Struct({ code: Schema.String }),
  )(cause);
  const code = Option.isSome(decodedCode) ? decodedCode.value.code : cause.name;
  const message = cause.message
    .replace(/(https?:\/\/)[^@\s/]+@/giu, "$1[REDACTED]@")
    .replace(/(token|password|credential)=([^&\s]+)/giu, "$1=[REDACTED]")
    .replace(/\s+/gu, " ")
    .slice(0, 1024);
  return `${code}: ${message}`;
};

const cacheFailure = (
  operation: string,
  cause: unknown,
): EnrollmentTransportError =>
  new EnrollmentTransportError({
    operation,
    message: `the follower transport cache is unavailable (${filesystemCause(cause)})`,
  });

const ensureCacheDirectory = async (path: string): Promise<void> => {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(path, 0o700);
};

export const atomicCacheWrite = atomicWrite;

const cachedBlob = async (
  directory: string,
  id: string,
  expectedBytes: number,
): Promise<CachedBlob | undefined> => {
  const path = join(directory, id);
  try {
    const bytes = await readFile(path);
    if (
      bytes.byteLength === expectedBytes
      && sha256BytesHex(bytes) === id
    ) return { id: decode(BlobId)(id), path };
    await unlink(path);
    return undefined;
  } catch {
    return undefined;
  }
};

const NoSpaceError = Schema.Struct({ code: Schema.Literal("ENOSPC") });

const cacheWrite = <A>(directory: string, bytes: number, operation: string, use: () => Promise<A>) =>
  Effect.tryPromise({ try: use, catch: (cause) => cause }).pipe(
    Effect.uninterruptible,
    Effect.catch((cause): Effect.Effect<never, InsufficientDiskError | EnrollmentTransportError> =>
      Schema.is(NoSpaceError)(cause)
        ? Effect.flatMap(availableBytes(directory), (available) =>
          Effect.fail(new InsufficientDiskError({
            path: directory,
            requiredBytes: BigInt(bytes) + diskMarginBytes,
            availableBytes: available,
          })))
        : Effect.fail(cacheFailure(operation, cause))),
  );

const fetchIntoCache = (
  input: FetchRevisionInput,
  metadata: RevisionMetadata,
  blobDirectory: string,
  revisionDirectory: string,
): Effect.Effect<FetchedRevision, EnrollmentError | InsufficientDiskError, MachineState> =>
  Effect.gen(function*() {
    const blobBytes = new Map<typeof BlobId.Type, number>();
    for (const resource of metadata.resources) {
      const files = resource.spec.kind === "file"
        ? [resource.spec]
        : resource.spec.kind === "skill"
        ? resource.spec.files
        : [];
      const references = files.map((file) => ({ id: file.blob, bytes: file.bytes }));
      if (
        [...new Set(references.map((reference) => reference.id))].sort().join("\0")
          !== [...resource.blobs].sort().join("\0")
      ) {
        return yield* new TransportIntegrityError({
          artifact: resource.id,
          message: "resource blob index does not match signed file metadata",
        });
      }
      for (const reference of references) {
        const existingBytes = blobBytes.get(reference.id);
        if (existingBytes !== undefined && existingBytes !== reference.bytes) {
          return yield* new TransportIntegrityError({
            artifact: reference.id,
            message: "blob has conflicting signed lengths",
          });
        }
        blobBytes.set(reference.id, reference.bytes);
      }
    }
    const ids = [...blobBytes.keys()];
    const cached = new Map<typeof BlobId.Type, CachedBlob>();
    let missingBytes = 0n;
    for (const id of ids) {
      const existing = yield* Effect.promise(() =>
        cachedBlob(blobDirectory, id, blobBytes.get(id)!)
      ).pipe(Effect.uninterruptible);
      if (existing === undefined) {
        missingBytes += BigInt(blobBytes.get(id)!);
      } else {
        cached.set(id, existing);
      }
    }
    // Smallest first preserves every verified small blob when a larger
    // transfer is interrupted. Only the first missing blob can have a prefix.
    const missing = ids
      .filter((id) => !cached.has(id))
      .sort((left, right) => blobBytes.get(left)! - blobBytes.get(right)!);
    const progress = yield* BlobTransferProgress;
    const checkpoint = blobCacheCheckpoint(input.cacheDirectory);
    const transferId = (id: typeof BlobId.Type) => digestOf([
      input.sourceFingerprint, metadata.id, id, blobBytes.get(id)!,
    ]);
    const first = missing[0];
    const firstTransfer = first === undefined ? undefined : {
      id: transferId(first),
      length: blobBytes.get(first)!,
    };
    const prefix = firstTransfer === undefined
      ? yield* cacheWrite(blobDirectory, 0, "clear blob checkpoint", checkpoint.clear)
      : yield* cacheWrite(blobDirectory, 0, "read blob checkpoint", () =>
        checkpoint.resume(firstTransfer.id, firstTransfer.length));
    yield* requireFreeSpace([{ path: blobDirectory, bytes: missingBytes - BigInt(prefix?.bytes ?? 0) }]);
    const total = Number(missingBytes);
    let received = 0;
    for (const [index, id] of missing.entries()) {
      const bytesOfBlob = blobBytes.get(id)!;
      const saved = index === 0 ? prefix : undefined;
      const hash = saved?.hash ?? createHash("sha256");
      const transfer = index === 0 && firstTransfer !== undefined ? firstTransfer.id : transferId(id);
      yield* retrieveBlobRanges({
        endpoint: input.endpoint,
        tlsFingerprint: input.tlsFingerprint,
        credentialReference: input.credentialReference,
        sourceFingerprint: input.sourceFingerprint,
        revisionId: metadata.id,
        blobId: id,
        blobBytes: bytesOfBlob,
        timeoutMilliseconds: input.timeoutMilliseconds,
        maximumBlobBytes: input.maximumBlobBytes,
        signal: input.signal,
        onProgress: (blobReceived) => progress({
          blob: id,
          blobIndex: index + 1,
          blobCount: missing.length,
          blobReceived,
          blobBytes: bytesOfBlob,
          received: received + blobReceived,
          total,
        }),
      }, saved?.bytes ?? 0, (offset, range) =>
        cacheWrite(blobDirectory, range.byteLength, "checkpoint blob range", () =>
          checkpoint.append(transfer, offset, range, hash)));
      const path = join(blobDirectory, id);
      const verified = yield* cacheWrite(blobDirectory, 0, "cache verified blob", () =>
        checkpoint.publish(path, id, bytesOfBlob));
      if (!verified) {
        yield* cacheWrite(blobDirectory, 0, "clear invalid blob checkpoint", checkpoint.clear);
        return yield* new TransportIntegrityError({ artifact: id, message: "blob length or digest mismatch" });
      }
      received += bytesOfBlob;
      // An empty blob has no range, so it reports once it is cached.
      if (bytesOfBlob === 0) {
        progress({
          blob: id, blobIndex: index + 1, blobCount: missing.length,
          blobReceived: 0, blobBytes: 0, received, total,
        });
      }
      cached.set(id, { id, path });
    }
    const blobs = ids.map((id) => cached.get(id)!);
    const downloadedBlobs = missing.length;
    const reusedBlobs = ids.length - missing.length;
    const metadataPath = join(
      revisionDirectory,
      `${createHash("sha256").update(metadata.id).digest("hex")}.json`,
    );
    yield* cacheWrite(blobDirectory, 0, "cache verified revision metadata", () =>
      atomicWrite(metadataPath, Buffer.from(JSON.stringify(metadata))));
    return { metadata, blobs, downloadedBlobs, reusedBlobs };
  });


export const fetchRevision = (
  input: FetchRevisionInput,
): Effect.Effect<FetchedRevision, EnrollmentError | InsufficientDiskError, MachineState> =>
  Effect.gen(function*() {
    const metadata = yield* getRevisionMetadata(input);
    const blobDirectory = join(input.cacheDirectory, "blobs");
    const revisionDirectory = join(input.cacheDirectory, "revisions");
    yield* Effect.tryPromise({
      try: () => Promise.all([
        ensureCacheDirectory(blobDirectory),
        ensureCacheDirectory(revisionDirectory),
      ]),
      catch: (cause) => cacheFailure("create follower transport cache", cause),
    });
    return yield* withSqliteWriteLock(
      join(input.cacheDirectory, "transfer-lock.sqlite"),
      fetchIntoCache(input, metadata, blobDirectory, revisionDirectory),
      (cause) => cacheFailure("lock follower transport cache", cause),
    );
  });
