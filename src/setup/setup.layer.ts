import { resolve } from "node:path";
import { Effect, Layer, Schema, Semaphore } from "effect";

import { describeRuntimeError } from "../cli/failure-taxonomy.ts";
import { SetupCommands } from "../cli/setup-commands.ts";
import { CliCommandFailure, type CliPayload } from "../cli/source-commands.ts";
import { Enrollment } from "../enrollment/enrollment.service.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import {
  applySetup,
  planSetup,
  setupPlanPath,
  setupStatus,
  type SetupStatus,
} from "./setup.controller.ts";
import type { SetupError } from "./setup.errors.ts";
import type { SetupPlan } from "./setup.types.ts";

const toPayload = (value: SetupPlan | SetupStatus): CliPayload =>
  Schema.decodeUnknownSync(Schema.MutableJson)(JSON.parse(JSON.stringify(value)));

const setupFailure = (error: SetupError): CliCommandFailure =>
  new CliCommandFailure(describeRuntimeError(error));

/**
 * The setup command graph. Only local machine state, enrollment, and the state
 * database (harness takeovers) take part.
 */
export const setupCommandsLayer = (
  statePath: string,
): Layer.Layer<SetupCommands, never, MachineState | Enrollment | StateRepository> =>
  Layer.effect(
    SetupCommands,
    Effect.gen(function*() {
      const machine = yield* MachineState;
      const enrollment = yield* Enrollment;
      const repository = yield* StateRepository;
      const planPath = resolve(setupPlanPath(statePath));
      const fileLock = yield* Semaphore.make(1);
      const lockedMachine = MachineState.of({
        ...machine,
        readFile: (input) => input.path.absolute === planPath
          ? machine.readFile(input).pipe(fileLock.withPermits(1))
          : machine.readFile(input),
        atomicWrite: (input) => input.path.absolute === planPath
          ? machine.atomicWrite(input).pipe(fileLock.withPermits(1))
          : machine.atomicWrite(input),
      });
      const environment = (name: string) => process.env[name];
      const run = (
        effect: Effect.Effect<SetupPlan, SetupError, MachineState | Enrollment | StateRepository>,
      ): Effect.Effect<CliPayload, CliCommandFailure> =>
        effect.pipe(
          Effect.provideService(MachineState, lockedMachine),
          Effect.provideService(Enrollment, enrollment),
          Effect.provideService(StateRepository, repository),
          Effect.mapBoth({
            onFailure: setupFailure,
            onSuccess: (plan) => toPayload(plan),
          }),
        );
      return SetupCommands.of({
        plan: (input) => run(planSetup({
          roleText: input.role,
          scopeText: input.scope,
          files: input.files,
          intent: input.intent,
          harnesses: input.harnesses,
          imports: input.imports,
          environment,
        }, planPath)),
        apply: (input) => run(applySetup(planPath, environment, input?.planDigest)),
        status: () =>
          setupStatus(planPath).pipe(
            Effect.provideService(MachineState, lockedMachine),
            Effect.mapBoth({ onFailure: setupFailure, onSuccess: (value) => toPayload(value) }),
          ),
      });
    }),
  );
