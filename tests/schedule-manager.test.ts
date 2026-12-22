import { evaluateCli } from "../src/cli/cli.ts";
import { scheduledDefinitionReadiness } from "../src/runtime/readiness.ts";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { MachineState } from "../src/machine/machine-state.service.ts";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import type { ScheduleDefault } from "../src/domain/profile.ts";
import { macosMachineStateLayer } from "../src/machine/macos.layer.ts";
import type { SchedulerBackend, SchedulerInspection } from "../src/machine/machine-state.types.ts";
import { windowsMachineStateLayer } from "../src/machine/windows.layer.ts";
import { scheduleManagerContract } from "./contract/schedule-manager.contract.ts";
import { ScheduleHumanActionRequiredError } from "../src/schedule/schedule-manager.errors.ts";
import {
  makeScheduleManager,
  validateSchedule,
  type ScheduleManagerService,
} from "../src/schedule/schedule-manager.ts";
import {
  SyncScheduleSchema,
  desiredScheduleInput,
  syncScheduleFromDefault,
} from "../src/schedule/schedule-manager.types.ts";
import {
  daylightSavingGapWarning,
  nextScheduledRun,
  previousScheduledRun,
} from "../src/schedule/schedule-calendar.ts";
import { stableRuntimeExecutable } from "../src/schedule/schedule-command.ts";

const linuxEnvironment = [
  { name: "HOME", value: "/home/follower" },
  { name: "PATH", value: "/usr/bin" },
] as const;

const windowsEnvironment = [
  { name: "USERPROFILE", value: "C:\\Users\\Follower" },
  { name: "APPDATA", value: "C:\\Users\\Follower\\AppData\\Roaming" },
  { name: "LOCALAPPDATA", value: "C:\\Users\\Follower\\AppData\\Local" },
  { name: "SystemRoot", value: "C:\\Windows" },
] as const;

// Install-path contract tests exercise the set-time executable probe, which
// runs `<executable> --version` under the native unit PATH. These fixtures
// are real scripts (with quoting-sensitive spaces in their paths) that exit
// 0 for any arguments; a wrapper needing a newer interpreter than the unit
// PATH provides must fail that probe instead (Microck/canonfig#132).
const linuxFixture = "/tmp/Canonfig Test Tools/canonfig-linux";
const macosFixture = "/tmp/Canonfig Test Tools/canonfig-macos";
beforeAll(async () => {
  await mkdir("/tmp/Canonfig Test Tools", { recursive: true });
  for (const path of [linuxFixture, macosFixture]) {
    await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await chmod(path, 0o755);
  }
});

scheduleManagerContract("Linux", {
  platform: "linux",
  executable: linuxFixture,
  supportsNamedTimezone: true,
  layer: (scheduler: SchedulerBackend) =>
    linuxMachineStateLayer({
      credentialDirectory: "/tmp/credentials",
      environment: linuxEnvironment,
      schedulerBackend: scheduler,
    }),
});

scheduleManagerContract("macOS", {
  platform: "macos",
  executable: macosFixture,
  supportsNamedTimezone: false,
  layer: (scheduler: SchedulerBackend) =>
    macosMachineStateLayer({
      credentialDirectory: "/tmp/credentials",
      environment: linuxEnvironment,
      schedulerBackend: scheduler,
    }),
});

scheduleManagerContract("Windows", {
  platform: "windows",
  executable: "C:\\Program Files\\Canonfig\\canonfig.exe",
  supportsNamedTimezone: false,
  layer: (scheduler: SchedulerBackend) =>
    windowsMachineStateLayer({
      credentialDirectory: "C:\\Users\\Follower\\.canonfig\\credentials",
      environment: windowsEnvironment,
      schedulerBackend: scheduler,
    }),
});

describe("schedule normalization", () => {
  it("preserves, deduplicates, and orders every weekly day", () => {
    // The profile's inherited default is now the only place a schedule is
    // authored, so this covers its normalization rather than the deleted
    // schedule resource spec.
    // A profile default is always in the follower's own timezone, because a
    // named one cannot be rendered by launchd or Task Scheduler.
    const authored = {
      type: "weekly",
      days: ["fri", "mon", "fri", "wed"],
      at: "09:15",
      timezone: "local",
    } satisfies ScheduleDefault;

    expect(syncScheduleFromDefault(authored)).toEqual({
      kind: "weekly",
      weekdays: ["Mon", "Wed", "Fri"],
      localTime: "09:15",
    });
  });
});

describe("weekly schedule input", () => {
  it("parses one CLI weekday into the same list shape the scheduler decodes", () => {
    const parsed = evaluateCli(["schedule", "set", "weekly:Mon@12:30"]);
    expect(parsed).toMatchObject({
      _tag: "Command",
      command: { _tag: "ScheduleSet", schedule: { kind: "weekly", weekdays: ["Mon"], localTime: "12:30" } },
    });
    expect(() => Schema.decodeUnknownSync(SyncScheduleSchema)({ kind: "weekly", weekday: "Mon", localTime: "12:30" }))
      .toThrow();
  });

  it("orders and deduplicates weekdays before native rendering", async () => {
    const schedule = { kind: "weekly", weekdays: ["Fri", "Mon", "Fri"], localTime: "12:30" } as const;
    expect(await Effect.runPromise(validateSchedule(schedule))).toEqual({ ...schedule, weekdays: ["Mon", "Fri"] });
  });
});

describe("schedule selection", () => {
  const profileDefault = { type: "daily", at: "04:30", timezone: "local" } satisfies ScheduleDefault;

  it("never installs a profile default without the follower's consent", () => {
    // CF-47: a profile scheduleDefault used to install a timer on the first
    // apply of a follower that never ran `schedule set`.
    expect(desiredScheduleInput(undefined, profileDefault)).toBeUndefined();
    expect(desiredScheduleInput({ kind: "disabled" }, profileDefault)).toBeUndefined();
    expect(desiredScheduleInput({ kind: "inherit" }, profileDefault)).toEqual({
      schedule: { kind: "daily", localTime: "04:30" },
    });
  });
});

describe("schedule calendar semantics", () => {
  const now = Date.parse("2026-09-01T12:00:00Z");

  it("names the days a local time does not exist and what systemd does then", () => {
    // CF-52: nonexistent spring-forward times were skipped without warning.
    const warning = daylightSavingGapWarning(
      { kind: "daily", localTime: "00:00", timezone: "America/Santiago" },
      "linux",
      now,
    );
    expect(warning).toContain("2026-09-06");
    expect(warning).toContain("systemd skips the run");
    expect(daylightSavingGapWarning(
      { kind: "daily", localTime: "02:30", timezone: "Europe/Berlin" },
      "linux",
      now,
    )).toContain("2027-03-28");
    // Only selected weekdays count: 2027-03-28 is a Sunday.
    expect(daylightSavingGapWarning(
      { kind: "weekly", weekdays: ["Mon"], localTime: "02:30", timezone: "Europe/Berlin" },
      "linux",
      now,
    )).toBeUndefined();
  });

  it("computes the next run in the schedule's zone without a same-day catch-up", () => {
    // CF-50: a time already passed today runs next tomorrow.
    expect(nextScheduledRun({ kind: "daily", localTime: "11:30", timezone: "UTC" }, now))
      .toBe("2026-09-02T11:30:00.000Z");
    expect(nextScheduledRun({ kind: "daily", localTime: "01:30", timezone: "America/New_York" }, now))
      .toBe("2026-09-02T05:30:00.000Z");
  });

  it.each([
    ["Europe/Berlin", "02:30", "2026-10-24T12:00:00Z", "2026-10-25T00:30:00.000Z"],
    ["Australia/Lord_Howe", "01:45", "2027-04-03T00:00:00Z", "2027-04-03T14:45:00.000Z"],
    ["America/New_York", "01:30", "2026-10-31T12:00:00Z", "2026-11-01T05:30:00.000Z"],
  ])("selects the first repeated wall-clock occurrence in %s", (timezone, localTime, before, first) => {
    const schedule = { kind: "daily" as const, localTime, timezone };
    expect(nextScheduledRun(schedule, Date.parse(before!))).toBe(first);
    expect(previousScheduledRun(schedule, Date.parse(first!))).toBe(first);
    expect(previousScheduledRun(schedule, Date.parse(first!) + 15 * 60_000)).toBe(first);
  });

  it("does not schedule the second occurrence after the first has elapsed", () => {
    const schedule = { kind: "daily" as const, localTime: "02:30", timezone: "Europe/Berlin" };
    expect(nextScheduledRun(schedule, Date.parse("2026-10-25T00:45:00Z")))
      .toBe("2026-10-26T01:30:00.000Z");
    expect(nextScheduledRun({ ...schedule, kind: "weekly", weekdays: ["Sun"] }, Date.parse("2026-10-25T00:45:00Z")))
      .toBe("2026-11-01T01:30:00.000Z");
    expect(nextScheduledRun(schedule, Date.parse("2027-03-27T12:00:00Z")))
      .toBe("2027-03-29T00:30:00.000Z");
  });

  it("skips a missing weekly start in both directions across spring forward", () => {
    const schedule = { kind: "weekly", weekdays: ["Sun"], localTime: "02:00", timezone: "America/New_York" } as const;
    expect(nextScheduledRun(schedule, Date.parse("2026-03-01T12:00Z"))).toBe("2026-03-15T06:00:00.000Z");
    expect(previousScheduledRun(schedule, Date.parse("2026-03-15T05:00Z"))).toBe("2026-03-01T07:00:00.000Z");
  });

  it("finds the most recent start already due, across weekly gaps", () => {
    expect(previousScheduledRun({ kind: "daily", localTime: "11:30", timezone: "UTC" }, now))
      .toBe("2026-09-01T11:30:00.000Z");
    expect(previousScheduledRun({ kind: "daily", localTime: "12:30", timezone: "UTC" }, now))
      .toBe("2026-08-31T12:30:00.000Z");
    // 2026-09-01 is a Tuesday; the previous Friday is 2026-08-28.
    expect(previousScheduledRun(
      { kind: "weekly", weekdays: ["Fri"], localTime: "09:00", timezone: "UTC" },
      now,
    )).toBe("2026-08-28T09:00:00.000Z");
  });
});

describe("Windows logged-on-only task status", () => {
  // H4: a run skipped while nobody was logged on left `schedule status`
  // reporting current, "installed and armed", with no warning.
  const hour = 60 * 60 * 1000;
  const twoHoursAgo = new Date(Date.now() - 2 * hour);
  const pad = (value: number) => String(value).padStart(2, "0");
  // Windows reads the calendar in the machine's own zone.
  const input = {
    executable: "C:\\Program Files\\Canonfig\\canonfig.exe",
    schedule: {
      kind: "daily",
      localTime: `${pad(twoHoursAgo.getHours())}:${pad(twoHoursAgo.getMinutes())}`,
    },
  } as const;
  const statusWith = (runtime: Partial<SchedulerInspection>) => {
    const scheduler: SchedulerBackend = {
      inspect: () => Effect.succeed({
        installed: true,
        enabled: true,
        active: true,
        matches: true,
        calendarMatches: true,
        ...runtime,
      }),
      snapshot: () => Effect.die("unused"),
      install: () => Effect.void,
      start: () => Effect.void,
      remove: () => Effect.void,
      restore: () => Effect.void,
    };
    const machine = windowsMachineStateLayer({
      credentialDirectory: "C:\\Users\\Follower\\.canonfig\\credentials",
      environment: windowsEnvironment,
      schedulerBackend: scheduler,
    });
    return Effect.runPromise(Effect.flatMap(makeScheduleManager(), (manager) => manager.status(input)).pipe(
      Effect.provide(machine),
    ));
  };

  it("warns about a run skipped while logged off and names the missed time", async () => {
    const lastStart = new Date(Date.now() - 26 * hour).toISOString();
    const status = await statusWith({
      runsOnlyWhileLoggedOn: true,
      registeredAt: new Date(Date.now() - 30 * hour).toISOString(),
      lastStartedAt: lastStart,
      lastResult: { succeeded: true, detail: "Task Scheduler last result 0x0", at: lastStart },
      nextElapse: new Date(Date.now() + 22 * hour).toISOString(),
    });
    const due = previousScheduledRun(input.schedule)!;
    expect(status.state).toBe("current");
    expect(status.runsOnlyWhileLoggedOn).toBe(true);
    expect(status.missedRun).toBe(due);
    expect(status.warnings).toHaveLength(2);
    expect(status.warnings[0]).toContain("only runs while you are logged on");
    expect(status.warnings[1]).toContain(`the scheduled run at ${due} did not start`);
    expect(status.warnings[1]).toContain("no user was logged on");
    expect(status.warnings[1]).toContain("cause is not established");
  });

  it("only states the logged-on limitation when the last due run started", async () => {
    const status = await statusWith({
      runsOnlyWhileLoggedOn: true,
      registeredAt: new Date(Date.now() - 30 * hour).toISOString(),
      lastStartedAt: new Date(twoHoursAgo.getTime() + 60_000).toISOString(),
    });
    expect(status.missedRun).toBeUndefined();
    expect(status.warnings).toEqual([expect.stringContaining("only runs while you are logged on")]);
  });

  it("does not count a time that passed before the task was registered", async () => {
    // `schedule set` never starts a run for a time already passed today.
    const status = await statusWith({
      runsOnlyWhileLoggedOn: true,
      registeredAt: new Date(Date.now() - hour).toISOString(),
    });
    expect(status.missedRun).toBeUndefined();
    expect(status.warnings).toHaveLength(1);
  });

  it("reports a never-started task as missed once a due time passes after registration", async () => {
    // LastTaskResult 0x41303 (has not run) yields no last start.
    const status = await statusWith({
      runsOnlyWhileLoggedOn: true,
      registeredAt: new Date(Date.now() - 30 * hour).toISOString(),
    });
    expect(status.missedRun).toBe(previousScheduledRun(input.schedule));
    expect(status.warnings[1]).toContain("(last start never)");
  });

  it("adds no logged-on warning for a task that can run while logged off", async () => {
    const status = await statusWith({
      runsOnlyWhileLoggedOn: false,
      lastStartedAt: new Date(Date.now() - 26 * hour).toISOString(),
    });
    expect(status.missedRun).toBeUndefined();
    expect(status.warnings).toEqual([]);
  });
});

describe("stable scheduled runtime", () => {
  it("names Homebrew's opt symlink instead of the versioned Cellar binary", async () => {
    // CF-53: `brew upgrade` deletes the Cellar version the job pinned.
    const root = await mkdtemp(join(tmpdir(), "canonfig-brew-"));
    try {
      const cellar = join(root, "Cellar", "node@24", "24.16.0", "bin");
      await mkdir(cellar, { recursive: true });
      await writeFile(join(cellar, "node"), "");
      await mkdir(join(root, "opt"), { recursive: true });
      await symlink(join(root, "Cellar", "node@24", "24.16.0"), join(root, "opt", "node@24"));
      expect(stableRuntimeExecutable(join(cellar, "node"))).toBe(join(root, "opt", "node@24", "bin", "node"));
      // A stale opt link (pointing elsewhere) is never trusted.
      await unlink(join(root, "opt", "node@24"));
      expect(stableRuntimeExecutable(join(cellar, "node"))).toBe(join(cellar, "node"));
      expect(stableRuntimeExecutable("/usr/bin/node")).toBe("/usr/bin/node");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("systemd user timer effective state", () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /**
   * A user manager simulated by marker files: `systemctl show` reports what a
   * real manager would after `stop`, `enable`, and drop-in changes.
   */
  const simulatedHost = async (linger: "yes" | "no" = "yes") => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-systemd-"));
    roots.push(root);
    const home = join(root, "home");
    const state = join(root, "manager");
    await mkdir(state, { recursive: true });
    const systemctl = join(root, "systemctl");
    await writeFile(systemctl, `#!/bin/sh
state='${state}'
echo "$*" >> "$state/calls"
case "$2" in
  show)
    active=inactive; test -f "$state/active" && active=active
    unit=disabled; test -f "$state/enabled" && unit=enabled
    printf 'Id=canonfig-sync.timer\\nLoadState=loaded\\nActiveState=%s\\nUnitFileState=%s\\nDropInPaths=%s\\nTimersCalendar={ OnCalendar=%s ; next_elapse=n/a }\\n\\nId=canonfig-sync.service\\nLoadState=loaded\\nActiveState=inactive\\nResult=success\\nExecMainStatus=0\\nExecMainExitTimestamp=\\n' \\
      "$active" "$unit" "$(cat "$state/dropins" 2>/dev/null)" "$(cat "$state/calendar" 2>/dev/null || echo '*-*-* 04:00:00')"
    ;;
  enable) touch "$state/enabled"; test "$3" = "--now" && touch "$state/active" ;;
  start) touch "$state/active" ;;
  stop) rm -f "$state/active" ;;
  disable) rm -f "$state/enabled" "$state/active" ;;
esac
exit 0
`);
    const loginctl = join(root, "loginctl");
    await writeFile(loginctl, `#!/bin/sh\nprintf 'Linger=${linger}\\n'\n`);
    await chmod(systemctl, 0o755);
    await chmod(loginctl, 0o755);
    const machine = linuxMachineStateLayer({
      credentialDirectory: join(root, "credentials"),
      environment: [
        { name: "HOME", value: home },
        { name: "PATH", value: "/usr/bin:/bin" },
        { name: "CANONFIG_SYSTEMCTL", value: systemctl },
        { name: "CANONFIG_LOGINCTL", value: loginctl },
      ],
    });
    const run = <Value, Error>(
      effect: (manager: ScheduleManagerService) => Effect.Effect<Value, Error>,
    ) => Effect.runPromise(Effect.flatMap(makeScheduleManager(), effect).pipe(Effect.provide(machine)));
    return { home, state, run, machine };
  };
  const input = { executable: linuxFixture, schedule: { kind: "daily", localTime: "04:00" } } as const;

  it("starts only the installed service without enabling or restarting its timer", async () => {
    const host = await simulatedHost();
    const installed = await host.run((manager) => manager.install(input));
    await writeFile(join(host.state, "calls"), "");
    await Effect.runPromise(Effect.flatMap(MachineState, (machine) =>
      machine.startSchedulerJob(installed.status.definition)
    ).pipe(Effect.provide(host.machine)));
    expect(await readFile(join(host.state, "calls"), "utf8")).toBe("--user start --no-block canonfig-sync.service\n");
  });

  it("keeps a matching complex wrapper installed but unverified", async () => {
    const host = await simulatedHost();
    const executable = join(host.state, "complex-wrapper");
    await writeFile(executable, `#!/usr/bin/env -S '${process.execPath}'\n`, { mode: 0o755 });
    await chmod(executable, 0o755);
    const selected = { ...input, executable };
    const installed = await host.run((manager) => manager.install(selected));
    expect(installed.status.state).toBe("current");
    expect(installed.status.bindingUsable).toBeUndefined();
    const status = await host.run((manager) => manager.status(selected));
    expect(status.state).toBe("current");
    expect(status.bindingUsable).toBeUndefined();
    expect(scheduledDefinitionReadiness(status).status).toBe("warning");
    await unlink(executable);
    expect(await host.run((manager) => manager.status(selected))).toMatchObject({ state: "drifted", bindingUsable: false });
  });

  it.each(["runtime", "entrypoint"])("fails a deleted installed %s without waiting for scheduled self-repair", async (missing) => {
    const host = await simulatedHost();
    await host.run((manager) => manager.install(input));
    const runtime = join(host.state, "old node");
    const entrypoint = join(host.state, "old main.js");
    await writeFile(runtime, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await chmod(runtime, 0o755);
    await writeFile(entrypoint, "export {};\n");
    const path = join(host.home, ".config", "systemd", "user", "canonfig-sync.service");
    const stored = (await readFile(path, "utf8")).replace(/^ExecStart=.*$/mu,
      `ExecStart=${JSON.stringify(runtime)} ${JSON.stringify(entrypoint)} "sync" "--apply" "--scheduled"`);
    await writeFile(path, stored);
    const available = await host.run((manager) => manager.status(input));
    expect(available).toMatchObject({ state: "drifted", drift: "binding", bindingUsable: true });
    expect(scheduledDefinitionReadiness(available).status).toBe("warning");
    await unlink(missing === "runtime" ? runtime : entrypoint);
    const broken = await host.run((manager) => manager.status(input));
    expect(broken).toMatchObject({ state: "drifted", drift: "binding", bindingUsable: false });
    expect(broken.detail).toContain(missing === "runtime" ? "runtime is missing" : "entrypoint is missing");
    expect(broken.detail).toContain("Manually run");
    // The desired custom executable is still valid. Repair the installed job,
    // not the user's selection, even though the installed runtime is missing.
    expect(broken.detail).toContain("`canonfig sync --apply`");
    expect(broken.detail).not.toContain("clears the stale custom executable");
    expect(broken.detail).not.toContain("keeps its calendar");
    expect(scheduledDefinitionReadiness(broken).status).toBe("fail");
    expect(await readFile(path, "utf8")).toBe(stored);
    expect((await host.run((manager) => manager.install(input))).status).toMatchObject({ state: "current", bindingUsable: true });
  });

  it.each([
    { kind: "daily", localTime: "04:00" },
    { kind: "weekly", weekdays: ["Mon", "Fri"], localTime: "03:00", timezone: "UTC" },
  ] as const)("provides a valid $kind repair when the selected executable is deleted", async (schedule) => {
    const host = await simulatedHost();
    const runtime = join(host.state, "custom-canonfig");
    await writeFile(runtime, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await chmod(runtime, 0o755);
    const selected = { executable: runtime, schedule };
    expect((await host.run((manager) => manager.install(selected))).status.state).toBe("current");
    await unlink(runtime);
    const broken = await host.run((manager) => manager.status(selected));
    expect(broken).toMatchObject({ state: "drifted", drift: "binding", bindingUsable: false });
    expect(scheduledDefinitionReadiness(broken).status).toBe("fail");
    expect(broken.detail).toContain("clears the stale custom executable");
    const suggested = /`canonfig ([^`]+)`/u.exec(broken.detail)?.[1];
    const parsed = evaluateCli(suggested!.split(" "));
    expect(parsed).toMatchObject({ _tag: "Command", command: { _tag: "ScheduleSet", schedule: selected.schedule } });
    if (parsed._tag === "Command" && parsed.command._tag === "ScheduleSet") expect(parsed.command.executable).toBeUndefined();
  });

  it("reports a timer stopped outside Canonfig as inactive and restarts it on set", async () => {
    // CF-44: inspection queried only `is-enabled`, so a stopped timer that
    // never fires read `current`, and `schedule set` changed nothing.
    const host = await simulatedHost();
    expect((await host.run((manager) => manager.install(input))).status.state).toBe("current");
    await unlink(join(host.state, "active"));

    const stopped = await host.run((manager) => manager.status(input));
    expect(stopped.state).toBe("inactive");
    expect(stopped.detail).toContain("canonfig schedule set");
    // The post-apply reconciler leaves it stopped.
    expect((await host.run((manager) => manager.reconcile(input))).action).toBe("left-as-is");
    expect((await host.run((manager) => manager.status(input))).state).toBe("inactive");

    const set = await host.run((manager) => manager.install(input));
    expect(set).toMatchObject({ change: "updated", status: { state: "current" } });
  });

  it("reports a drop-in that overrides the calendar", async () => {
    // CF-45: drift detection compared unit file text only.
    const host = await simulatedHost();
    await host.run((manager) => manager.install(input));
    const dropIn = join(host.home, ".config/systemd/user/canonfig-sync.timer.d/override.conf");
    await writeFile(join(host.state, "dropins"), dropIn);
    await writeFile(join(host.state, "calendar"), "*-*-* 03:33:00");

    const status = await host.run((manager) => manager.status(input));
    expect(status).toMatchObject({ state: "overridden", effectiveCalendar: "*-*-* 03:33:00" });
    expect(status.detail).toContain(dropIn);
    const error = await host.run((manager) => Effect.flip(manager.install(input)));
    expect(error).toBeInstanceOf(ScheduleHumanActionRequiredError);
  });

  it("restarts the timer with a fresh stamp so a passed time does not catch up at once", async () => {
    // CF-50: Persistent=true ran a time already passed today right after set.
    const host = await simulatedHost();
    const before = Date.now();
    await host.run((manager) => manager.install(input));
    const stamp = await stat(join(host.home, ".local/share/systemd/timers/stamp-canonfig-sync.timer"));
    expect(stamp.mtimeMs).toBeGreaterThanOrEqual(before - 2_000);
    const calls = (await readFile(join(host.state, "calls"), "utf8")).split("\n");
    expect(calls.indexOf("--user stop canonfig-sync.timer"))
      .toBeLessThan(calls.indexOf("--user enable --now canonfig-sync.timer"));
  });

  it("warns that the job only runs while logged in when linger is off", async () => {
    // CF-49: logged-out mode was undiagnosed.
    const host = await simulatedHost("no");
    const status = (await host.run((manager) => manager.install(input))).status;
    expect(status.lingering).toBe(false);
    expect(status.warnings.join("\n")).toContain("loginctl enable-linger");
  });
});


describe("canonical named scheduler timezones", () => {
  it.each(["europe/berlin", "EUROPE/BERLIN", "Europe/Berlin"])("canonicalizes %s before persistence and rendering", async (timezone) => {
    for (const schedule of [
      { kind: "daily" as const, localTime: "02:30", timezone },
      { kind: "weekly" as const, weekdays: ["Mon" as const], localTime: "02:30", timezone },
      { kind: "custom" as const, expression: "*-*-* 02:30:00", timezone },
    ]) {
      expect(await Effect.runPromise(validateSchedule(schedule))).toMatchObject({ timezone: "Europe/Berlin" });
    }
  });
  it.each(["+05:30", "-08:00", "+0530", "Europe/Berlin\n", "no-such-zone"])("rejects unsupported zone %s", async (timezone) => {
    await expect(Effect.runPromise(validateSchedule({ kind: "daily", localTime: "02:30", timezone }))).rejects.toThrow();
  });
  it.each(["Etc/GMT+5", "US/Pacific", "Europe/Kyiv", "UTC"])("retains supported named-zone semantics for %s", async (timezone) => {
    const normalized = await Effect.runPromise(validateSchedule({ kind: "daily", localTime: "02:30", timezone }));
    expect(normalized.timezone).toBe(new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone);
  });
});

describe("ScheduleManager.reconcile TOCTOU protection", () => {
  it("never resurrects a job removed or disabled between reconcile inspect and install", async () => {
    for (const transition of ["removed", "disabled", "inactive", "overridden", "current"] as const) {
      let state: "drifted" | "removed" | "disabled" | "inactive" | "overridden" | "current" = "drifted";
      let inspections = 0;
      let installs = 0;
      const backend: SchedulerBackend = {
        inspect: () =>
          Effect.sync(() => {
            inspections += 1;
            const current = inspections === 1 ? "drifted" : state;
            if (inspections === 1) state = transition;
            return {
              installed: current !== "removed",
              enabled: current !== "removed" && current !== "disabled",
              active: current !== "removed" && current !== "disabled" && current !== "inactive",
              overrides: current === "overridden" ? ["override.conf"] : [],
              matches: current === "current",
              calendarMatches: current === "current",
            };
          }),
        snapshot: (expected) =>
          Effect.succeed({
            state: "absent" as const,
            platform: expected.platform,
            mechanism: expected.mechanism,
            serviceName: expected.serviceName,
          }),
        install: () =>
          Effect.sync(() => {
            installs += 1;
            state = "current";
          }),
        remove: () =>
          Effect.sync(() => {
            state = "removed";
          }),
        restore: () => Effect.void,
        start: () => Effect.void,
      };
      const layer = linuxMachineStateLayer({
        credentialDirectory: "/tmp/credentials",
        environment: linuxEnvironment,
        schedulerBackend: backend,
      });
      const result = await Effect.runPromise(
        Effect.flatMap(makeScheduleManager(), (manager) =>
          manager.reconcile({
            schedule: { kind: "daily", localTime: "09:00" },
            executable: linuxFixture,
          }),
        ).pipe(Effect.provide(layer)),
      );
      expect(installs).toBe(0);
      expect(result.action).toBe(transition === "current" ? "unchanged" : "left-as-is");
      expect(result.status.state).toBe(transition === "removed" ? "not-installed" : transition);
    }
  });

  it("serializes concurrent reconcile and remove so a removed job stays removed", async () => {
    let installed = true;
    let matches = false;
    let installs = 0;
    const backend: SchedulerBackend = {
      inspect: () =>
        Effect.promise(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            installed,
            enabled: installed,
            active: installed,
            overrides: [],
            matches,
            calendarMatches: matches,
          };
        }),
      snapshot: (expected) =>
        Effect.succeed({
          state: "absent" as const,
          platform: expected.platform,
          mechanism: expected.mechanism,
          serviceName: expected.serviceName,
        }),
      install: () =>
        Effect.promise(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          installed = true;
          matches = true;
          installs += 1;
        }),
      remove: () =>
        Effect.promise(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          installed = false;
          matches = false;
        }),
      restore: () => Effect.void,
      start: () => Effect.void,
    };
    const layer = linuxMachineStateLayer({
      credentialDirectory: "/tmp/credentials",
      environment: linuxEnvironment,
      schedulerBackend: backend,
    });
    const outcome = await Effect.runPromise(
      Effect.flatMap(makeScheduleManager(), (manager) =>
        Effect.gen(function*() {
          const input = { schedule: { kind: "daily" as const, localTime: "09:00" } };
          const [removed, reconciled] = yield* Effect.all(
            [manager.remove(input), manager.reconcile(input)],
            { concurrency: 2 },
          );
          const finalStatus = yield* manager.status(input);
          return { removed, reconciled, finalStatus };
        }),
      ).pipe(Effect.provide(layer)),
    );
    expect(outcome.removed.change).toBe("removed");
    expect(outcome.finalStatus.state).toBe("not-installed");
    expect(installs).toBe(0);
    expect(outcome.reconciled.action).toBe("left-as-is");
  });
});
