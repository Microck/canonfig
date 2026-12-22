import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { Schema } from "effect";

import { CertificateFingerprint } from "../domain/brand.ts";

export const TunnelLoopbackHost = Schema.Literals(["127.0.0.1", "::1"]);
export type TunnelLoopbackHost = typeof TunnelLoopbackHost.Type;

const sshHostPattern = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/u;
const sshUserPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/u;
const sshKeyPattern =
  /^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?:\s.*)?$/u;

/**
 * Approved SSH tunnel parameters opened on demand for Source-bound operations
 * (sync, enroll, status, doctor, secrets, unenroll) and torn down as soon as
 * the operation finishes.
 */
const tunnelConfigurationFields = {
  sshHost: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(255),
    Schema.makeFilter((host) =>
      sshHostPattern.test(host) || isIP(host) === 6
        ? undefined
        : "expected an SSH hostname, IPv4 address or unbracketed IPv6 address"
    ),
  ),
  sshPort: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65_535),
  ),
  sshUser: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
    Schema.isPattern(sshUserPattern),
  ),
  /** The pinned SSH host public key: `<type> <base64>` with an optional comment. */
  sshHostKey: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8_192),
    Schema.isPattern(sshKeyPattern),
  ),
  remoteHost: TunnelLoopbackHost,
  remotePort: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65_535),
  ),
  /** The Source Machine TLS certificate fingerprint pinned through the tunnel. */
  tlsFingerprint: CertificateFingerprint,
  /** The Source Machine signing identity pinned independently from TLS. */
  sourceFingerprint: CertificateFingerprint,
  sshExecutable: Schema.optional(Schema.NonEmptyString),
  sshArguments: Schema.optional(Schema.Array(Schema.String)),
  timeoutMilliseconds: Schema.optional(Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1_000),
    Schema.isLessThanOrEqualTo(300_000),
  )),
};

export const TunnelConfigurationSchema = Schema.Struct(tunnelConfigurationFields);
export type TunnelConfiguration = typeof TunnelConfigurationSchema.Type;

export const TunnelConfigureInputSchema = Schema.Struct({
  ...tunnelConfigurationFields,
  /** Directory holding the saved tunnel configuration (`tunnel.json`). */
  stateDirectory: Schema.NonEmptyString,
});
export type TunnelConfigureInput = typeof TunnelConfigureInputSchema.Type;

/** Persisted on-demand tunnel configuration. No process PID or daemon state is kept. */
export const TunnelRecordSchema = Schema.Struct({
  version: Schema.Literal(3),
  config: TunnelConfigurationSchema,
});
export type TunnelRecord = typeof TunnelRecordSchema.Type;

export interface TunnelIdentityEvidence {
  /** OpenSSH-style `SHA256:` fingerprint of the pinned SSH host key. */
  readonly sshHostKeyFingerprint: string;
  readonly tlsPinnedFingerprint: string;
  readonly tlsObservedFingerprint?: string | undefined;
  readonly tlsMatch?: boolean | undefined;
  readonly sourcePinnedFingerprint: string;
  readonly sourceObservedFingerprint?: string | undefined;
  readonly sourceMatch?: boolean | undefined;
}

export interface TunnelStatusReport {
  readonly configured: boolean;
  readonly mode: "on-demand" | "direct";
  readonly endpoint?: string | undefined;
  readonly sshHost?: string | undefined;
  readonly sshPort?: number | undefined;
  readonly sshUser?: string | undefined;
  readonly identity: TunnelIdentityEvidence | undefined;
  readonly detail: string;
}

/** OpenSSH-style fingerprint for a pinned `type base64` host key. */
export const sshHostKeyFingerprint = (hostKey: string): string => {
  const match = sshKeyPattern.exec(hostKey.trim());
  if (match?.[2] === undefined) throw new Error("invalid SSH host key");
  const fingerprint = createHash("sha256")
    .update(Buffer.from(match[2], "base64"))
    .digest("base64")
    .replaceAll("=", "");
  return `SHA256:${fingerprint}`;
};

export const sshHostKeyType = (hostKey: string): string => {
  const match = sshKeyPattern.exec(hostKey.trim());
  if (match?.[1] === undefined) throw new Error("invalid SSH host key");
  return match[1];
};

export const remoteSourceEndpoint = (
  host: TunnelLoopbackHost,
  port: number,
): string => `https://${host === "::1" ? "[::1]" : host}:${port}`;

/**
 * Whether a saved SSH tunnel configuration carries traffic for `sourceEndpoint`
 * (and, when supplied, matches the expected Source TLS / signing pins).
 */
export const tunnelMatchesEndpoint = (
  config: TunnelConfiguration,
  sourceEndpoint: string | undefined,
  tlsFingerprint?: string | undefined,
  sourceFingerprint?: string | undefined,
): boolean => {
  if (sourceEndpoint === undefined) return false;
  if (tlsFingerprint !== undefined && config.tlsFingerprint !== tlsFingerprint) return false;
  if (sourceFingerprint !== undefined && config.sourceFingerprint !== sourceFingerprint) return false;
  try {
    const url = new URL(sourceEndpoint);
    if (
      url.protocol !== "https:"
      || url.username
      || url.password
      || url.pathname !== "/"
      || url.search
      || url.hash
    ) {
      return false;
    }
    const rawHost = url.hostname.replace(/^\[|\]$/gu, "");
    const host = rawHost.toLowerCase() === "localhost" ? "127.0.0.1" : rawHost;
    const port = Number(url.port || "443");
    return host === config.remoteHost && port === config.remotePort;
  } catch {
    return false;
  }
};
