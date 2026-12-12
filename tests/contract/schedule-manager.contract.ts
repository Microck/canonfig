import { renewWindowsTaskRegistration } from "../../src/machine/windows.layer.ts";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { MachineState } from "../../src/machine/machine-state.service.ts";
import type {
  RenderedSchedulerJob,
  SchedulerBackend,
  SchedulerInspection,
  SchedulerSnapshot,
} from "../../src/machine/machine-state.types.ts";
import {
  InvalidScheduleError,
  ScheduleHumanActionRequiredError,
} from "../../src/schedule/schedule-manager.errors.ts";
import { makeScheduleManager } from "../../src/schedule/schedule-manager.ts";
import type { SyncSchedule } from "../../src/schedule/schedule-manager.types.ts";

export interface ScheduleManagerContractAdapter {
  readonly platform: "linux" | "macos" | "windows";
  readonly executable: string;
  readonly layer: (scheduler: SchedulerBackend) => Layer.Layer<MachineState>;
  readonly supportsNamedTimezone: boolean;
}

class RecordingScheduler implements SchedulerBackend {
  definition: RenderedSchedulerJob | undefined;
  enabled = false;
  active = false;
  overrides: ReadonlyArray<string> = [];
  installs = 0;
  removals = 0;
  timezoneChangedSinceBoot = false;
  native: string | undefined;
  readonly start = () => Effect.void;

  readonly inspect = (
    expected: RenderedSchedulerJob,
  ): Effect.Effect<SchedulerInspection> =>
    Effect.sync(() => ({
      installed: this.definition !== undefined,
      enabled: this.enabled,
      active: this.active,
      overrides: this.overrides,
      timezoneChangedSinceBoot: this.timezoneChangedSinceBoot,
      matches: this.definition?.service === expected.service
        && this.definition.schedule === expected.schedule,
      calendarMatches: this.definition?.schedule === expected.schedule,
    }));

  readonly snapshot = (
    expected: RenderedSchedulerJob,
  ): Effect.Effect<SchedulerSnapshot> =>
    Effect.sync(() => this.definition === undefined
      ? {
        state: "absent" as const,
        platform: expected.platform,
        mechanism: expected.mechanism,
        serviceName: expected.serviceName,
      }
      : {
        state: "present" as const,
        platform: expected.platform,
        mechanism: expected.mechanism,
        serviceName: expected.serviceName,
        enabled: this.enabled,
        servicePresent: true,
        schedulePresent: true,
        service: this.definition.service,
        schedule: this.definition.schedule,
        native: this.native,
      });

  readonly install = (
    definition: RenderedSchedulerJob,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      this.definition = definition;
      this.enabled = true;
      this.active = true;
      this.installs += 1;
    });

  readonly remove = (): Effect.Effect<void> =>
    Effect.sync(() => {
      this.definition = undefined;
      this.enabled = false;
      this.active = false;
      this.removals += 1;
    });

  readonly restore = (
    expected: RenderedSchedulerJob,
    snapshot: SchedulerSnapshot,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      if (snapshot.state === "absent") {
        this.definition = undefined;
        this.enabled = false;
        return;
      }
      this.definition = {
        ...expected,
        service: snapshot.service ?? "",
        schedule: snapshot.schedule ?? "",
      };
      if (snapshot.native !== undefined && expected.platform === "windows") {
        this.native = Buffer.from(renewWindowsTaskRegistration(Buffer.from(snapshot.native, "base64").toString("utf8"), "2026-10-21T00:00:00Z", "c".repeat(32))).toString("base64");
      }
      this.enabled = snapshot.enabled;
      this.active = snapshot.enabled;
    });

  drift(): void {
    if (this.definition === undefined) return;
    this.definition = {
      ...this.definition,
      schedule: `${this.definition.schedule}\n# external drift`,
    };
  }
}

const managerLayer = (
  adapter: ScheduleManagerContractAdapter,
  scheduler: SchedulerBackend,
): Layer.Layer<MachineState> => adapter.layer(scheduler);

const runWith = <Value, Error>(
  layer: Layer.Layer<MachineState>,
  effect: Effect.Effect<Value, Error, MachineState>,
): Promise<Value> => Effect.runPromise(effect.pipe(Effect.provide(layer)));

const statusFor = (
  executable: string,
  schedule?: SyncSchedule,
): Effect.Effect<
  RenderedSchedulerJob,
  unknown,
  MachineState
> =>
  Effect.gen(function*() {
    const manager = yield* makeScheduleManager();
    const status = yield* manager.status({ executable, schedule });
    return status.definition;
  });

export const scheduleManagerContract = (
  name: string,
  adapter: ScheduleManagerContractAdapter,
): void => {
  describe(`${name} ScheduleManager contract`, () => {
    it("refuses a custom executable that fails under the native unit PATH", async () => {
      // Microck/canonfig#132: an npm wrapper that works interactively can
      // crash under the unit PATH (systemd: PATH=/usr/bin:/bin). The probe
      // runs `<executable> --version` there; /bin/false deterministically
      // exits 1, so install must refuse before writing any unit. Windows
      // is skipped: the probe is posix-only by design (absolute PE launch
      // performs no PATH interpreter lookup).
      if (adapter.platform === "windows") return;
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const error = await runWith(layer, Effect.gen(function*() {
        const manager = yield* makeScheduleManager();
        return yield* Effect.flip(manager.install({ executable: "/bin/false" }));
      }));

      expect(error).toBeInstanceOf(ScheduleHumanActionRequiredError);
      expect(scheduler.installs).toBe(0);
    });

    it("preserves named timezone intent or returns Human Action Required", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const schedule: SyncSchedule = {
        kind: "daily",
        localTime: "01:30",
        timezone: "America/New_York",
      };
      if (adapter.supportsNamedTimezone) {
        const definition = await runWith(layer, statusFor(adapter.executable, schedule));
        expect(definition.schedule).toContain("America/New_York");
      } else {
        const error = await runWith(
          layer,
          Effect.gen(function*() {
            const manager = yield* makeScheduleManager();
            return yield* Effect.flip(manager.status({
              executable: adapter.executable,
              schedule,
            }));
          }),
        );
        expect(error).toBeInstanceOf(ScheduleHumanActionRequiredError);
      }

      const custom = {
        kind: "custom",
        expression: "*-*-* 02:15:00",
        timezone: "Europe/Paris",
      } as const;
      if (adapter.supportsNamedTimezone) {
        const definition = await runWith(layer, statusFor(adapter.executable, custom));
        expect(definition.schedule).toContain("Europe/Paris");
      } else {
        const error = await runWith(
          layer,
          Effect.gen(function*() {
            const manager = yield* makeScheduleManager();
            return yield* Effect.flip(manager.status({
              executable: adapter.executable,
              schedule: custom,
            }));
          }),
        );
        expect(error).toBeInstanceOf(ScheduleHumanActionRequiredError);
      }
    });

    it.skipIf(adapter.platform !== "macos")("refuses to promise a macOS fire after a live timezone change until reboot", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = {
        executable: adapter.executable,
        schedule: { kind: "daily", localTime: "06:05" } as const,
      };
      await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.install(input)));
      scheduler.timezoneChangedSinceBoot = true;

      const status = await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.status(input)));
      expect(status.state).toBe("timezone-changed");
      expect(status.nextRun).toBeUndefined();
      expect(status.detail).toContain("Reboot the Mac");
      const error = await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) =>
        Effect.flip(manager.install(input))
      ));
      expect(error).toBeInstanceOf(ScheduleHumanActionRequiredError);
      expect(scheduler.installs).toBe(1);

      scheduler.timezoneChangedSinceBoot = false;
      expect((await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.status(input))))
        .state).toBe("current");
    });

    it("uses the exact noninteractive sync argv with native quoting", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const definition = await runWith(layer, statusFor(adapter.executable));
      const rendered = `${definition.service}\n${definition.schedule}`;

      expect(rendered).toContain("sync");
      expect(rendered).toContain("--apply");
      expect(rendered).toContain("--no-input");
      expect(rendered).toContain("--scheduled");
      expect(rendered).not.toContain("canonfig sync --apply --no-input");
      if (adapter.platform === "linux") {
        expect(definition.service).toContain(
          `"${adapter.executable}" "sync" "--apply" "--no-input" "--scheduled"`,
        );
      } else if (adapter.platform === "macos") {
        expect(definition.service).toContain(
          "<string>sync</string><string>--apply</string><string>--no-input</string><string>--scheduled</string>",
        );
      } else {
        // wscript runs the launcher script, which runs node.exe hidden with the same argv.
        expect(definition.service).toContain(String.raw`-Execute '%SystemRoot%\System32\wscript.exe' -Argument '//B //Nologo //E:jscript `);
        expect(definition.service).toContain(" sync --apply --no-input --scheduled'");
      }
    });

    it("pins a minimal environment with no shell in the native job", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const definition = await runWith(layer, statusFor(adapter.executable));
      const rendered = `${definition.service}\n${definition.schedule}`;
      expect(rendered).not.toContain("sh -c");
      expect(rendered).not.toContain("cmd /c");
      expect(rendered).not.toContain("bash -c");
      if (adapter.platform === "linux") {
        expect(definition.service).toContain('Environment="PATH=');
      } else if (adapter.platform === "macos") {
        expect(definition.service).toContain("<key>EnvironmentVariables</key>");
        expect(definition.service).toContain("<key>PATH</key>");
      }
    });

    it("renders executable metacharacters as data instead of shell syntax", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const executable = adapter.platform === "windows"
        ? "C:\\Program Files\\canonfig'; Remove-Item C:\\; '.exe"
        : adapter.platform === "macos"
        ? "/Applications/canonfig<&\"';touch"
        : "/opt/canonfig\";touch /tmp/not-created;#";
      const definition = await runWith(layer, statusFor(executable));

      if (adapter.platform === "linux") {
        expect(definition.service).toContain(
          "ExecStart=\"/opt/canonfig\\\";touch /tmp/not-created;#\"",
        );
      } else if (adapter.platform === "macos") {
        expect(definition.service).toContain(
          "<string>/Applications/canonfig&lt;&amp;&quot;&apos;;touch</string>",
        );
      } else {
        // The executable follows the launcher: one PowerShell literal (quotes
        // doubled) holding one CRT-quoted word.
        expect(definition.service).toContain(
          ".js \"C:\\Program Files\\canonfig''; Remove-Item C:\\; ''.exe\" sync",
        );
      }
    });

    it("installs idempotently, detects drift, updates, reports status, and removes", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = { executable: adapter.executable } as const;

      const first = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.install(input);
        }),
      );
      const second = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.install(input);
        }),
      );
      expect(first.change).toBe("installed");
      expect(second.change).toBe("unchanged");
      expect(scheduler.installs).toBe(1);

      scheduler.drift();
      const drifted = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.inspect(input);
        }),
      );
      expect(drifted.state).toBe("drifted");

      const updated = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.update(input);
        }),
      );
      expect(updated.change).toBe("updated");
      expect(updated.status.state).toBe("current");
      expect(scheduler.installs).toBe(2);

      scheduler.enabled = false;
      const disabled = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.status(input);
        }),
      );
      expect(disabled.state).toBe("disabled");

      const removed = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.remove(input);
        }),
      );
      const removedAgain = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.remove(input);
        }),
      );
      expect(removed.change).toBe("removed");
      expect(removedAgain.change).toBe("unchanged");
      expect(scheduler.removals).toBe(1);
    });

    it("captures and restores present and absent native state exactly", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = {
        executable: adapter.executable,
        schedule: { kind: "daily", localTime: "01:15" } as const,
      };
      const prior = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          yield* manager.install(input);
          return yield* manager.snapshot(input);
        }),
      );
      expect(prior.state).toBe("present");

      await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          yield* manager.update({
            ...input,
            schedule: { kind: "daily", localTime: "02:30" },
          });
          yield* manager.restore(input, prior);
        }),
      );
      const restored = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* manager.snapshot(input);
        }),
      );
      expect(restored).toEqual(prior);

      const absent = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          yield* manager.remove(input);
          return yield* manager.snapshot(input);
        }),
      );
      expect(absent.state).toBe("absent");
      await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          yield* manager.restore(input, absent);
        }),
      );
      await expect(
        runWith(
          layer,
          Effect.gen(function*() {
            const manager = yield* makeScheduleManager();
            return yield* manager.snapshot(input);
          }),
        ),
      ).resolves.toEqual(absent);
    });

    it.skipIf(adapter.platform !== "windows")("restores Windows settings while renewing native registration identity", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = { executable: adapter.executable, schedule: { kind: "daily", localTime: "01:15" } as const };
      scheduler.native = Buffer.from('<Task><RegistrationInfo><Date>2026-09-01T00:00:00Z</Date><Description>keep</Description></RegistrationInfo><Actions><Exec><Command>keep.exe</Command></Exec></Actions></Task>').toString("base64");
      await runWith(layer, Effect.gen(function*() {
        const manager = yield* makeScheduleManager();
        yield* manager.install(input);
        const prior = yield* manager.snapshot(input);
        yield* manager.restore(input, prior);
        const restored = yield* manager.snapshot(input);
        expect(prior.state).toBe("present");
        expect(restored.state).toBe("present");
        if (prior.state === "present" && restored.state === "present") {
          expect(restored.native).not.toBe(prior.native);
          expect(Buffer.from(restored.native!, "base64").toString("utf8")).toContain("keep.exe");
        }
      }));
    });

    it.each([
      { supplied: ["Mon"], canonical: ["Mon"] },
      { supplied: ["Fri", "Mon", "Fri"], canonical: ["Mon", "Fri"] },
    ] as const)("round-trips weekly schedule $supplied", async ({ supplied, canonical }) => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const schedule = { kind: "weekly", weekdays: supplied, localTime: "01:15" } as const;
      await runWith(layer, Effect.gen(function*() {
        const manager = yield* makeScheduleManager();
        const input = { executable: adapter.executable, schedule };
        const installed = yield* manager.install(input);
        const saved = yield* manager.snapshot(input);
        const status = yield* manager.status({ ...input, schedule: { ...schedule, weekdays: canonical } });
        expect(installed.status.schedule).toEqual({ ...schedule, weekdays: canonical });
        expect(saved).toMatchObject({ state: "present", schedule: status.definition.schedule });
        expect(status.state).toBe("current");
      }));
    });

    it("rejects malformed times and timezone names", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const invalidTime = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* Effect.flip(manager.status({
            executable: adapter.executable,
            schedule: { kind: "daily", localTime: "24:00" },
          }));
        }),
      );
      const invalidTimezone = await runWith(
        layer,
        Effect.gen(function*() {
          const manager = yield* makeScheduleManager();
          return yield* Effect.flip(manager.status({
            executable: adapter.executable,
            schedule: {
              kind: "daily",
              localTime: "00:00",
              timezone: "local-ish",
            },
          }));
        }),
      );

      expect(invalidTime).toBeInstanceOf(InvalidScheduleError);
      expect(invalidTimezone).toBeInstanceOf(InvalidScheduleError);
      expect(scheduler.installs).toBe(0);
    });

    it("reports a stopped job inactive and restarts it only on an explicit set", async () => {
      // CF-44: a timer stopped outside Canonfig used to read `current`, and
      // `schedule set` with the same calendar answered `unchanged`.
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = { executable: adapter.executable } as const;
      await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.install(input)));
      scheduler.active = false;

      const stopped = await runWith(
        layer,
        Effect.flatMap(makeScheduleManager(), (manager) => manager.status(input)),
      );
      expect(stopped.state).toBe("inactive");
      expect(stopped.detail).toContain("automation disabled outside Canonfig");

      const set = await runWith(
        layer,
        Effect.flatMap(makeScheduleManager(), (manager) => manager.install(input)),
      );
      expect(set.change).toBe("updated");
      expect(set.status.state).toBe("current");
      expect(scheduler.active).toBe(true);
    });

    it("never recreates or re-enables a job removed, disabled, or stopped outside Canonfig", async () => {
      // CF-46: the post-apply reconciler used to undo these silently.
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = { executable: adapter.executable } as const;
      const reconcile = () =>
        runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.reconcile(input)));
      await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.install(input)));

      scheduler.active = false;
      expect(await reconcile()).toMatchObject({ action: "left-as-is", status: { state: "inactive" } });
      scheduler.active = true;
      scheduler.enabled = false;
      expect(await reconcile()).toMatchObject({ action: "left-as-is", status: { state: "disabled" } });
      scheduler.definition = undefined;
      expect(await reconcile()).toMatchObject({
        action: "left-as-is",
        status: { state: "not-installed" },
      });
      expect(scheduler.installs).toBe(1);
      expect(scheduler.enabled).toBe(false);
    });

    it("re-renders an armed job whose binding drifted", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = { executable: adapter.executable } as const;
      await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.install(input)));
      scheduler.definition = { ...scheduler.definition!, service: `${scheduler.definition!.service}#old` };

      const drifted = await runWith(
        layer,
        Effect.flatMap(makeScheduleManager(), (manager) => manager.status(input)),
      );
      expect(drifted).toMatchObject({ state: "drifted", drift: "binding" });
      const reconciled = await runWith(
        layer,
        Effect.flatMap(makeScheduleManager(), (manager) => manager.reconcile(input)),
      );
      expect(reconciled).toMatchObject({ action: "updated", status: { state: "current" } });
      expect(scheduler.installs).toBe(2);
    });

    it("refuses to claim an install that a native override would defeat", async () => {
      const scheduler = new RecordingScheduler();
      const layer = managerLayer(adapter, scheduler);
      const input = { executable: adapter.executable } as const;
      await runWith(layer, Effect.flatMap(makeScheduleManager(), (manager) => manager.install(input)));
      scheduler.overrides = ["/home/follower/.config/systemd/user/canonfig-sync.timer.d/override.conf"];

      const status = await runWith(
        layer,
        Effect.flatMap(makeScheduleManager(), (manager) => manager.status(input)),
      );
      expect(status.state).toBe("overridden");
      expect(status.detail).toContain("override.conf");
      const error = await runWith(
        layer,
        Effect.flatMap(makeScheduleManager(), (manager) => Effect.flip(manager.install(input))),
      );
      expect(error).toBeInstanceOf(ScheduleHumanActionRequiredError);
    });
  });
};
