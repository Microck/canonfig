import { createHash, X509Certificate } from "node:crypto";
import type { OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";

import { Effect, Redacted, Schema } from "effect";

import {
  CertificateFingerprint,
  type CredentialReference,
} from "../domain/brand.ts";
import { limitSourceSocket, resolveSourceEndpoint, sourceTimeoutMessage } from "../enrollment/tailnet.ts";
import { sourceAnswerTimeout } from "../synchronization/follower-sync-config.ts";
import { canonfigVersionHeader } from "../enrollment/version-handshake.ts";
import { checkSourceServerIdentity } from "../enrollment/tls-identity.ts";
import { buildIdentity } from "../runtime/build-identity.ts";
import { credentialFailureDetail } from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  applyTransferredSecrets,
  clearTransferredSecrets,
  requireSecureStorage,
  SECRET_SHARE_GROUP,
  SecretTransferError,
  TransferredSecretsSchema,
  type TransferredSecrets,
} from "./secret-store.ts";

const defaultTimeoutMilliseconds = 10_000;
const maximumResponseBytes = 1024 * 1024;

interface CheckedEndpoint {
  readonly url: URL;
  readonly hostname: string;
}

interface PinnedCertificate {
  readonly pem: string;
  readonly fingerprint: typeof CertificateFingerprint.Type;
}

interface SecretResponse {
  readonly status: number;
  readonly body: Uint8Array;
}

export interface FetchSharedSecretsInput {
  readonly endpoint: string;
  readonly tlsFingerprint: typeof CertificateFingerprint.Type;
  readonly credentialReference: CredentialReference;
  readonly timeoutMilliseconds?: number | undefined;
  /** Bound on waiting for a Source that accepted the connection; defaults to `timeoutMilliseconds`. */
  readonly answerTimeoutMilliseconds?: number | undefined;
}

export type FetchSharedSecretsResult =
  | {
    readonly status: "not-shared";
    readonly secrets: ReadonlyArray<string>;
  }
  | { readonly status: "shared"; readonly payload: TransferredSecrets };

export type SecretSynchronizationResult =
  | { readonly status: "not-enrolled"; readonly secrets: ReadonlyArray<string> }
  | { readonly status: "not-shared"; readonly secrets: ReadonlyArray<string> }
  | { readonly status: "synchronized"; readonly secrets: ReadonlyArray<string> };

const failure = (
  category: SecretTransferError["category"],
  operation: string,
  message: string,
): SecretTransferError => new SecretTransferError({ category, operation, message });

const isTransportCode = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{1,63}$/u)));

const transportFailure = (operation: string, message: string, cause: unknown): SecretTransferError => {
  if (cause instanceof SecretTransferError) return cause;
  // Node error messages may include request or peer data. Keep only the code.
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  return failure("transport", operation, isTransportCode(code)
    ? `${message} (${code})`
    : message);
};

const checkedEndpoint = (
  endpoint: string,
  timeoutMilliseconds: number,
): Effect.Effect<CheckedEndpoint, SecretTransferError> =>
  Effect.tryPromise({
    try: async () => {
      const url = await resolveSourceEndpoint(endpoint, timeoutMilliseconds);
      return { url, hostname: url.hostname.replace(/^\[|\]$/gu, "") };
    },
    catch: (cause) => failure("transport", "validate secret source", cause instanceof Error && cause.message.startsWith("Resolving the Source name timed out")
      ? cause.message : "The secret Source must use pinned loopback or tailnet HTTPS."),
  });

const inspectCertificate = (
  endpoint: CheckedEndpoint,
  timeoutMilliseconds: number,
  answerTimeoutMilliseconds: number,
): Effect.Effect<PinnedCertificate, SecretTransferError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<PinnedCertificate>((resolveCertificate, rejectCertificate) => {
        const socket = tlsConnect({
          host: endpoint.hostname,
          port: Number(endpoint.url.port || "443"),
          rejectUnauthorized: false,
          minVersion: "TLSv1.2",
        });
        limitSourceSocket(socket, timeoutMilliseconds, answerTimeoutMilliseconds);
        socket.once("secureConnect", () => {
          try {
            const peer = socket.getPeerCertificate();
            if (peer.raw === undefined) {
              socket.destroy();
              rejectCertificate(failure("transport", "inspect secret source", "the secret source did not provide a certificate"));
              return;
            }
            const fingerprint = Schema.decodeUnknownSync(CertificateFingerprint)(
              createHash("sha256").update(peer.raw).digest("hex"),
            );
            const pem = new X509Certificate(peer.raw).toString();
            socket.end();
            resolveCertificate({ pem, fingerprint });
          } catch (cause) {
            socket.destroy();
            rejectCertificate(cause);
          }
        });
        socket.once("timeout", () => {
          socket.destroy(failure("transport", "inspect secret source", socket.connecting
            ? "the secret source TLS connection timed out" : sourceTimeoutMessage(answerTimeoutMilliseconds)));
        });
        socket.once("error", rejectCertificate);
      }),
    catch: (cause) =>
      transportFailure(
        "inspect secret source",
        "the secret source certificate could not be inspected",
        cause,
      ),
  });

const requestSecrets = (
  endpoint: CheckedEndpoint,
  certificate: PinnedCertificate,
  credential: Redacted.Redacted<string>,
  timeoutMilliseconds: number,
): Effect.Effect<SecretResponse, SecretTransferError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<SecretResponse>((resolveResponse, rejectResponse) => {
        const headers: OutgoingHttpHeaders = {
          accept: "application/json",
          authorization: `Bearer ${Redacted.value(credential)}`,
          [canonfigVersionHeader]: buildIdentity.packageVersion,
        };
        const request = httpsRequest({
          protocol: "https:",
          hostname: endpoint.hostname,
          port: Number(endpoint.url.port || "443"),
          path: "/v1/transport/secrets",
          method: "GET",
          ca: certificate.pem,
          rejectUnauthorized: true,
          checkServerIdentity: checkSourceServerIdentity(certificate.fingerprint),
          minVersion: "TLSv1.2",
          headers,
        }, (response) => {
          const chunks: Array<Buffer> = [];
          let bytes = 0;
          let exceeded = false;
          response.once("error", rejectResponse);
          response.once("aborted", () => {
            rejectResponse(failure("transport", "fetch shared secrets", "the secret response was interrupted"));
          });
          response.on("data", (chunk: Buffer) => {
            if (exceeded) return;
            bytes += chunk.byteLength;
            if (bytes > maximumResponseBytes) {
              exceeded = true;
              request.destroy(failure("transport", "fetch shared secrets", "the secret response exceeds the size limit"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            if (exceeded) return;
            resolveResponse({
              status: response.statusCode ?? 500,
              body: Buffer.concat(chunks),
            });
          });
        });
        request.setTimeout(timeoutMilliseconds, () => {
          request.destroy(failure("transport", "fetch shared secrets", sourceTimeoutMessage(timeoutMilliseconds)));
        });
        request.once("error", rejectResponse);
        request.end();
      }),
    catch: (cause) =>
      transportFailure(
        "fetch shared secrets",
        "the secret source could not be reached",
        cause,
      ),
  });

export const fetchSharedSecrets = (
  input: FetchSharedSecretsInput,
): Effect.Effect<FetchSharedSecretsResult, SecretTransferError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    yield* requireSecureStorage("fetch shared secrets");
    const timeoutMilliseconds = input.timeoutMilliseconds
      ?? defaultTimeoutMilliseconds;
    const endpoint = yield* checkedEndpoint(input.endpoint, timeoutMilliseconds);
    const answerTimeoutMilliseconds = input.answerTimeoutMilliseconds ?? timeoutMilliseconds;
    const certificate = yield* inspectCertificate(endpoint, timeoutMilliseconds, answerTimeoutMilliseconds);
    if (certificate.fingerprint !== input.tlsFingerprint) {
      return yield* failure(
        "transport",
        "verify secret source",
        "the secret source TLS fingerprint does not match the pinned fingerprint",
      );
    }
    // A load failure is local (no session bus, a locked keyring or Keychain),
    // not a Source rejection: report the native cause and next step.
    const credential = yield* machine.loadCredential({
      reference: input.credentialReference,
    }).pipe(
      Effect.mapError((error) =>
        failure(
          "storage",
          "load follower credential",
          `the follower credential could not be loaded from secure credential storage: ${credentialFailureDetail(error)}`,
        )
      ),
    );
    const response = yield* requestSecrets(
      endpoint,
      certificate,
      credential,
      answerTimeoutMilliseconds,
    );
    if (response.status === 404) {
      const secrets = yield* clearTransferredSecrets();
      return { status: "not-shared", secrets };
    }
    if (response.status === 401 || response.status === 403) {
      yield* clearTransferredSecrets();
      return yield* failure(
        "authentication",
        "authenticate secret transfer",
        "the source rejected the follower credential; transferred secrets were cleared",
      );
    }
    if (response.status !== 200) {
      return yield* failure(
        "transport",
        "fetch shared secrets",
        `the source returned HTTP ${response.status}`,
      );
    }
    const payload = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(TransferredSecretsSchema)(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.body)),
        ),
      catch: () =>
        failure(
          "transport",
          "decode shared secrets",
          "the source returned invalid secret data",
        ),
    });
    return { status: "shared", payload };
  });

export const synchronizeSharedSecrets = (
  endpointOverride?: string | undefined,
): Effect.Effect<
  SecretSynchronizationResult,
  SecretTransferError,
  MachineState | StateRepository
> =>
  Effect.gen(function*() {
    const repository = yield* StateRepository;
    const configuration = yield* repository
      .getFollowerSynchronizationConfiguration()
      .pipe(
        Effect.mapError(() =>
          failure(
            "state",
            "load follower configuration",
            "the follower synchronization configuration is unavailable",
          )
        ),
      );
    if (configuration === undefined) {
      return { status: "not-enrolled", secrets: [] };
    }
    if (
      !configuration.follower.groups.some((group) =>
        group === SECRET_SHARE_GROUP
      )
    ) {
      const secrets = yield* clearTransferredSecrets();
      return { status: "not-shared", secrets };
    }
    const fetched = yield* fetchSharedSecrets({
      endpoint: endpointOverride ?? configuration.source.endpoint,
      tlsFingerprint: configuration.source.tlsFingerprint,
      credentialReference: configuration.credentialReference,
      timeoutMilliseconds: configuration.scheduledInvocation.timeoutMilliseconds,
      answerTimeoutMilliseconds: sourceAnswerTimeout(configuration),
    });
    if (fetched.status === "not-shared") return fetched;
    const secrets = yield* applyTransferredSecrets(fetched.payload);
    return { status: "synchronized", secrets };
  });
