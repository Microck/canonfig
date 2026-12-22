import { Effect, Redacted } from "effect";

import { credentialFailureDetail, type MachineStateError } from "../machine/machine-state.errors.ts";
import type { ProcessEnvironmentEntry } from "../machine/machine-state.types.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import {
  findSecretReference,
  SecretTransferError,
} from "./secret-store.ts";

const maximumRotationRetries = 3;

const loadSecretWithRotationRetry = (
  name: string,
  unreadable: (error: MachineStateError) => SecretTransferError,
): Effect.Effect<Redacted.Redacted<string> | undefined, SecretTransferError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const reference = yield* findSecretReference(name);
    if (reference === undefined) return undefined;
    const loadReference = (
      currentReference: typeof reference,
      retriesRemaining: number,
    ): Effect.Effect<Redacted.Redacted<string> | undefined, SecretTransferError, MachineState> =>
      machine.loadCredential({ reference: currentReference }).pipe(
        Effect.catch((error) => {
          if (retriesRemaining <= 0) return Effect.fail(unreadable(error));
          return findSecretReference(name).pipe(
            Effect.flatMap((latest) =>
              latest === undefined
                ? Effect.succeed(undefined)
                : latest === currentReference
                ? Effect.fail(unreadable(error))
                : loadReference(latest, retriesRemaining - 1)
            ),
          );
        }),
      );
    return yield* loadReference(reference, maximumRotationRetries);
  });

/**
 * Load one shared secret by name, or undefined when this machine has no
 * secret of that name. Any read failure is a `storage` error that names the
 * secret, never its value.
 *
 * Rotation publishes the new native reference before removing the old one,
 * so a failed read resolves the name again and retries with a changed
 * reference. A locked or unchanged credential gets only one native read.
 */
export const loadNamedSecret = (
  name: string,
): Effect.Effect<Redacted.Redacted<string> | undefined, SecretTransferError, MachineState> =>
  loadSecretWithRotationRetry(name, (error) =>
    new SecretTransferError({
      category: "storage",
      operation: "load shared secret",
      message: `shared secret ${name} could not be read from secure credential storage: ${credentialFailureDetail(error)}`,
    }));

/** Bind one process environment or header name to a shared secret by name. */
export interface SecretProcessBinding {
  readonly name: string;
  readonly secret: string;
}

const bindingError = (message: string): SecretTransferError =>
  new SecretTransferError({
    category: "usage",
    operation: "resolve secret bindings",
    message,
  });

/**
 * Resolve symbolic secret bindings to process environment entries.
 *
 * Names resolve through the shared-secret manifest at launch time, so rotating
 * a native reference behind a name does not break the launcher: the next
 * resolution picks up the new reference, and an in-flight read retries when
 * rotation swaps the reference beneath it. Only the requested names load;
 * there is no wildcard, so unrelated names stay inaccessible.
 *
 * Values travel in memory to the spawning process only. Errors name the
 * binding, never the value, so failures stay safe for profiles and logs.
 */
export const resolveSecretBindings = (
  bindings: ReadonlyArray<SecretProcessBinding>,
): Effect.Effect<
  ReadonlyArray<ProcessEnvironmentEntry>,
  SecretTransferError,
  MachineState
> =>
  Effect.gen(function*() {
    const names = new Set<string>();
    for (const binding of bindings) {
      if (binding.name.trim().length === 0 || binding.secret.trim().length === 0) {
        return yield* bindingError("secret bindings must name a process variable and a secret");
      }
      if (names.has(binding.name)) {
        return yield* bindingError(`secret bindings list ${binding.name} more than once`);
      }
      names.add(binding.name);
    }
    return yield* Effect.forEach(bindings, (binding) =>
      Effect.gen(function*() {
        const value = yield* loadSecretWithRotationRetry(binding.secret, (error) =>
          new SecretTransferError({
            category: "storage",
            operation: "resolve secret bindings",
            message: `the shared credential for binding ${binding.name} could not be loaded from secure credential storage: ${credentialFailureDetail(error)}`,
          }));
        if (value === undefined) {
          return yield* bindingError(`unknown secret for binding ${binding.name}: ${binding.secret}`);
        }
        return { name: binding.name, value: Redacted.value(value) };
      }));
  });
