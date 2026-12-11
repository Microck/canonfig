import { Context, type Effect } from "effect";

import type { CertificateFingerprint } from "../domain/brand.ts";
import type { TunnelError } from "./tunnel.errors.ts";
import type { TunnelConfigureInput, TunnelStatusReport } from "./tunnel.types.ts";

export interface TunnelStateInput {
  readonly stateDirectory: string;
}

export interface TunnelRemoveResult {
  readonly removed: boolean;
}

export interface WithTunnelInput {
  readonly stateDirectory: string;
  readonly sourceEndpoint: string;
  readonly tlsFingerprint?: CertificateFingerprint | undefined;
  readonly sourceFingerprint?: CertificateFingerprint | undefined;
  readonly timeoutMilliseconds?: number | undefined;
}

export class Tunnel extends Context.Service<Tunnel, {
  /**
   * Verify SSH host key, forwarding, and Source identity through a one-shot
   * ephemeral tunnel, tear it down, and save the configuration for on-demand use.
   */
  readonly configureTunnel: (
    input: TunnelConfigureInput,
  ) => Effect.Effect<TunnelStatusReport, TunnelError>;
  /** Read the saved on-demand SSH tunnel configuration without opening SSH. */
  readonly tunnelStatus: (
    input: TunnelStateInput,
  ) => Effect.Effect<TunnelStatusReport, TunnelError>;
  /** Remove the saved on-demand SSH tunnel configuration. */
  readonly removeTunnel: (
    input: TunnelStateInput,
  ) => Effect.Effect<TunnelRemoveResult, TunnelError>;
  /**
   * Run `use` through an ephemeral SSH tunnel when the saved configuration
   * matches `sourceEndpoint`, tearing down the SSH process when `use` finishes
   * or is interrupted. Otherwise invoke `use(sourceEndpoint)` directly.
   */
  readonly withTunnel: <A, E, R>(
    input: WithTunnelInput,
    use: (endpoint: string) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | TunnelError, R>;
}>()("canonfig/enrollment/Tunnel") {}
