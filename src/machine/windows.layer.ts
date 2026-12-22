import { installedWindowsCommand } from "./installed-scheduler-command.ts";
import { registeredSchedulerIdentity } from "./scheduler-identity.ts";
import { createHash, randomBytes } from "node:crypto";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rmdir,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { win32 } from "node:path";

import { Effect, Layer } from "effect";

import {
  ExecutableNotFoundError,
  HumanActionRequiredError,
  InvalidMachinePathError,
  InvalidSchedulerJobError,
  MachineFilesystemError,
  UnconfirmedPublicationError,
  type MachineStateError,
} from "./machine-state.errors.ts";
import { MachineState } from "./machine-state.service.ts";
import { createPrivateCredentialStore } from "./credential-store.ts";
import { writeFileContent } from "./file-content.ts";
import { linuxMachineStateLayer } from "./linux.layer.ts";
import { installDestinationDirectories } from "./install-destinations.ts";
import { sameIdentity } from "./regular-file.ts";
import { windowsPowerShellExecutable } from "./system-executable.ts";

export { windowsPowerShellExecutable };
import {
  removeTemporaryEntriesAt,
  temporaryEntryName,
} from "./temporary-entries.ts";
import type {
  FilePermissions,
  FilePermissionPolicy,
  FileIdentity,
  FileContent,
  MachinePath,
  NormalizePathInput,
  PathLengthLimit,
  ProcessEnvironmentEntry,
  ProcessResult,
  RenderedSchedulerJob,
  RemoveEmptyDirectoryInput,
  RemoveTemporaryEntriesInput,
  SchedulerBackend,
  SchedulerCalendar,
  SchedulerInspection,
  SchedulerJob,
  SchedulerSnapshot,
  SafeRootMutationInput,
} from "./machine-state.types.ts";

export interface WindowsMachineStateOptions {
  /** Override the outside-folder private credentials directory (defaults to %LOCALAPPDATA%\canonfig\credentials). */
  readonly credentialDirectory?: string | undefined;
  /** Test seam: when false, reports private credential storage unavailable. */
  readonly credentialAvailable?: boolean | undefined;
  readonly environment?: ReadonlyArray<ProcessEnvironmentEntry> | undefined;
  readonly schedulerBackend?: SchedulerBackend | undefined;
  readonly schedulerTimeoutMilliseconds?: number | undefined;
  /**
   * Reads the saved Machine and User PATH. Defaults to asking Windows; tests
   * supply it so they never read or change the real registry.
   */
  readonly readPersistedPath?: (() => Effect.Effect<string>) | undefined;
}

class MissingPermissionIntent extends Error {}



/** A single-quoted PowerShell string: only `'` needs escaping, by doubling. */
const powershellLiteral = (value: string): string =>
  `'${value.replaceAll("'", "''")}'`;

const environmentEntries = (): ReadonlyArray<ProcessEnvironmentEntry> =>
  Object.entries(process.env).flatMap(([name, value]) =>
    value === undefined ? [] : [{ name, value }]
  );

const environmentValue = (
  environment: ReadonlyArray<ProcessEnvironmentEntry>,
  name: string,
): string | undefined =>
  environment.find((entry) => entry.name.toUpperCase() === name.toUpperCase())?.value;

export const windowsAccountPrincipal = (
  environment: ReadonlyArray<ProcessEnvironmentEntry>,
  home: string,
): string => {
  const userName = environmentValue(environment, "USERNAME")
    ?? process.env.USERNAME
    ?? win32.basename(home);
  const domain = environmentValue(environment, "USERDNSDOMAIN") === undefined
    ? environmentValue(environment, "COMPUTERNAME")
    : environmentValue(environment, "USERDOMAIN");
  return domain === undefined ? userName : `${domain}\\${userName}`;
};

const errorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause
    ? String(cause.code)
    : undefined;

export const windowsFileSystemKey = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem";

export const windowsPathLimitFromRegistry = (output: string | undefined): PathLengthLimit =>
  output !== undefined
    && /^\s*LongPathsEnabled\s+REG_DWORD\s+0x0*[1-9a-f][0-9a-f]*\s*$/imu.test(output)
    ? { maximum: 32_767, longPathsEnabled: true }
    : { maximum: 260, longPathsEnabled: false };

export const windowsSymlinkPrerequisite =
  "Windows refused to create a symbolic link (EPERM). Creating symbolic links requires Developer Mode "
  + "(Settings > System > For developers) or the SeCreateSymbolicLinkPrivilege user right "
  + "(\"Create symbolic links\"); enable one for this account, sign in again, then retry";

const withSymlinkPrerequisite = (error: MachineStateError): MachineStateError =>
  error._tag === "MachineFilesystemError" && /\bEPERM\b.*\bsymlink\b/u.test(error.message)
    ? new MachineFilesystemError({
      operation: error.operation,
      path: error.path,
      message: `${error.message}. ${windowsSymlinkPrerequisite}`,
    })
    : error;

const removeWindowsManagedLeaf = async (path: string): Promise<void> => {
  try {
    const metadata = await lstat(path);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
      await rmdir(path);
    } else {
      await unlink(path);
    }
  } catch (cause) {
    if (errorCode(cause) !== "ENOENT") throw cause;
  }
};

const prepareWindowsManagedLeafKind = async (
  path: string,
  kind: "directory" | "non-directory",
): Promise<void> => {
  try {
    const metadata = await lstat(path);
    const directory = metadata.isDirectory() && !metadata.isSymbolicLink();
    if (kind === "directory" ? !directory : directory) {
      await removeWindowsManagedLeaf(path);
    }
  } catch (cause) {
    if (errorCode(cause) !== "ENOENT") throw cause;
  }
};

const windowsPath = (absolute: string): MachinePath => ({
  platform: "windows",
  absolute: win32.normalize(absolute),
});

const linuxPath = (path: MachinePath): MachinePath => ({
  platform: "linux",
  absolute: path.absolute,
});

const requireWindowsPath = (
  path: MachinePath,
): Effect.Effect<MachinePath, InvalidMachinePathError> =>
  path.platform === "windows"
      && win32.isAbsolute(path.absolute)
      && !path.absolute.includes("\0")
    ? Effect.succeed(linuxPath(path))
    : Effect.fail(new InvalidMachinePathError({
      path: path.absolute,
      message: path.platform === "windows"
        ? "a normalized absolute Windows path without NUL bytes is required"
        : `expected a Windows path, received ${path.platform}`,
    }));

export const windowsPrivateAclArguments = (
  path: string,
  user: string,
  directory: boolean,
): ReadonlyArray<string> => [
  path,
  "/inheritance:r",
  "/grant:r",
  `${user}:${directory ? "(OI)(CI)" : ""}(F)`,
  "/remove:g",
  "*S-1-1-0",
  "*S-1-5-11",
  "*S-1-5-32-545",
];

const normalizedPath = (
  input: NormalizePathInput,
  home: string,
): Effect.Effect<MachinePath, InvalidMachinePathError> => {
  if (input.path.length === 0 || input.path.includes("\0")) {
    return Effect.fail(new InvalidMachinePathError({
      path: input.path,
      message: "path must not be empty or contain NUL bytes",
    }));
  }
  if (input.base !== undefined && input.base.platform !== "windows") {
    return Effect.fail(new InvalidMachinePathError({
      path: input.path,
      message: `relative Windows paths cannot use a ${input.base.platform} base`,
    }));
  }
  const expanded = input.path === "~"
    ? home
    : /^~[\\/]/u.test(input.path)
    ? win32.join(home, input.path.slice(2))
    : input.path;
  return Effect.succeed(
    windowsPath(win32.resolve(input.base?.absolute ?? process.cwd(), expanded)),
  );
};

const validateSingleLine = (
  value: string,
  field: string,
): Effect.Effect<string, InvalidSchedulerJobError> =>
  value.trim().length > 0 && !/[\n\r\0]/u.test(value)
    ? Effect.succeed(value)
    : Effect.fail(new InvalidSchedulerJobError({
      field,
      message: `${field} must be non-empty, single-line, and contain no NUL bytes`,
    }));

// Native permission snapshots and restores share one PowerShell worker per
// layer. The first request also starts it and the first restore can compile
// its helper with csc.exe. This bound catches a hung worker rather than
// tracking normal startup time: antimalware and guest I/O contention can make
// even a plain ACL read exceed 10 seconds. Scheduler PowerShell scripts use
// the same 60-second bound.
const weekdayXmlNames = {
  Sun: "Sunday",
  Mon: "Monday",
  Tue: "Tuesday",
  Wed: "Wednesday",
  Thu: "Thursday",
  Fri: "Friday",
  Sat: "Saturday",
} as const;

export const windowsWeekdaysMatch = (
  schedule: string,
  weekdays: ReadonlyArray<keyof typeof weekdayXmlNames>,
): boolean => {
  const observed = [...schedule.matchAll(
    /<(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)(?:\s[^>]*)?\s*\/?>/gu,
  )].map((match) => match[1]!);
  const desired = weekdays.map((weekday) => weekdayXmlNames[weekday]);
  return observed.length === desired.length
    && new Set(observed).size === observed.length
    && desired.every((weekday) => observed.includes(weekday));
};

const windowsCommandLineArgument = (value: string): string => {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value;
  let output = "\"";
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === "\"") {
      output += "\\".repeat(backslashes * 2 + 1) + "\"";
      backslashes = 0;
      continue;
    }
    output += "\\".repeat(backslashes) + character;
    backslashes = 0;
  }
  return output + "\\".repeat(backslashes * 2) + "\"";
};

const taskCalendar = (
  calendar: SchedulerCalendar,
): Effect.Effect<string, InvalidSchedulerJobError> => {
  if (calendar.kind === "systemd-on-calendar") {
    return Effect.fail(new InvalidSchedulerJobError({
      field: "calendar.kind",
      message: "systemd calendar expressions are not supported by Task Scheduler",
    }));
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(calendar.localTime)) {
    return Effect.fail(new InvalidSchedulerJobError({
      field: "calendar.localTime",
      message: "local time must use 24-hour HH:mm format",
    }));
  }
  return Effect.succeed(calendar.kind === "daily"
    ? `New-ScheduledTaskTrigger -Daily -At ${powershellLiteral(calendar.localTime)}`
    : `New-ScheduledTaskTrigger -Weekly -DaysOfWeek ${calendar.weekdays.join(",")} `
      + `-At ${powershellLiteral(calendar.localTime)}`);
};

// Task Scheduler defaults to BelowNormal. That can starve PowerShell startup
// before the credential script runs; use the same Normal class as foreground sync.
const windowsTaskPriority = 4;

/**
 * Runs the scheduled sync without a console window and exits with its exit
 * code. The task runs in the user's session (credential access needs the
 * interactive logon), where node.exe, a console program, would get a visible
 * console for the whole run, renamed by every cmd child such as `npm ls`.
 * wscript.exe has no console; Run(line, 0, true) starts the command hidden and
 * returns its exit code, which conhost --headless would replace with 0. The
 * quoting is windowsCommandLineArgument's, in JScript (ES3).
 */
export const windowsScheduleLauncher = [
  "// Canonfig scheduled sync launcher: runs its arguments with no window and exits with their code.",
  "function repeat(text, count) { var out = \"\"; while (count-- > 0) out += text; return out; }",
  "function quote(value) {",
  "  if (value.length > 0 && !/[\\s\"]/.test(value)) return value;",
  "  var out = \"\\\"\", slashes = 0;",
  "  for (var i = 0; i < value.length; i++) {",
  "    var c = value.charAt(i);",
  "    if (c === \"\\\\\") { slashes++; continue; }",
  "    out += c === \"\\\"\" ? repeat(\"\\\\\", slashes * 2 + 1) + c : repeat(\"\\\\\", slashes) + c;",
  "    slashes = 0;",
  "  }",
  "  return out + repeat(\"\\\\\", slashes * 2) + \"\\\"\";",
  "}",
  "var words = [];",
  "for (var i = 0; i < WScript.Arguments.length; i++) words.push(quote(WScript.Arguments(i)));",
  "WScript.Quit(new ActiveXObject(\"WScript.Shell\").Run(words.join(\" \"), 0, true));",
  "",
].join("\r\n");

/** Task Scheduler expands %SystemRoot%; the task XML keeps it literally. */
const windowsScriptHost = String.raw`%SystemRoot%\System32\wscript.exe`;

export const windowsLauncherPath = (localAppData: string): string => win32.join(
  localAppData,
  "canonfig",
  "native",
  `CanonfigScheduleLaunch-${createHash("sha256").update(windowsScheduleLauncher).digest("hex").slice(0, 16)}.js`,
);

export const windowsBackgroundAction = (launcher: string, executable: string, args: readonly string[]) => ({
  executable: windowsScriptHost,
  arguments: `//B //Nologo //E:jscript ${[launcher, executable, ...args].map(windowsCommandLineArgument).join(" ")}`,
});

const renderTaskSchedulerJob = (
  job: SchedulerJob,
  launcher: string,
): Effect.Effect<RenderedSchedulerJob, MachineStateError> =>
  Effect.gen(function*() {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(job.name)) {
      return yield* new InvalidSchedulerJobError({
        field: "name",
        message: "job name must be a portable Task Scheduler name",
      });
    }
    const description = yield* validateSingleLine(job.description, "description");
    const executable = yield* requireWindowsPath(job.executable);
    const arguments_ = yield* Effect.forEach(
      job.arguments,
      (argument, index) => validateSingleLine(argument, `arguments[${index}]`),
    );
    const trigger = yield* taskCalendar(job.calendar);
    const action = windowsBackgroundAction(launcher, executable.absolute, arguments_);
    const taskName = `Canonfig\\${job.name}`;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({
        executable: executable.absolute,
        arguments: arguments_,
        trigger,
      }))
      .digest("hex");
    const ownedDescription = `${description} [canonfig:${fingerprint}]`;
    return {
      platform: "windows",
      mechanism: "task-scheduler",
      serviceName: taskName,
      service: [
        `$Action = New-ScheduledTaskAction -Execute ${powershellLiteral(action.executable)} `
          + `-Argument ${powershellLiteral(action.arguments)}`,
        `$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive`,
        `$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)`,
        `$Settings.Priority = ${windowsTaskPriority}`,
      ].join("\r\n"),
      schedule: [
        `$Trigger = ${trigger}`,
        `Register-ScheduledTask -TaskName ${powershellLiteral(taskName)} `
          + `-Description ${powershellLiteral(ownedDescription)} -Action $Action `
          + "-Trigger $Trigger -Principal $Principal -Settings $Settings",
      ].join("\r\n"),
    };
  });

interface WindowsTaskDefinition {
  readonly taskName: string;
  readonly description: string;
  readonly executable: string;
  readonly arguments: string;
  readonly localTime: string;
  readonly weekdays?: ReadonlyArray<keyof typeof weekdayXmlNames> | undefined;
}

const decodePowerShellLiteral = (value: string): string =>
  value.replaceAll("''", "'");

const parseWindowsTaskDefinition = (
  definition: RenderedSchedulerJob,
): WindowsTaskDefinition | undefined => {
  const action = /-Execute '((?:''|[^'])*)' -Argument '((?:''|[^'])*)'/u
    .exec(definition.service);
  const description = /-Description '((?:''|[^'])*)'/u.exec(definition.schedule);
  const daily = /-Daily -At '([0-2]\d:[0-5]\d)'/u.exec(definition.schedule);
  const weekly = /-Weekly -DaysOfWeek ((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:,(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun))*) -At '([0-2]\d:[0-5]\d)'/u
    .exec(definition.schedule);
  if (action === null || description === null || (daily === null && weekly === null)) {
    return undefined;
  }
  const weekdays = weekly?.[1]?.split(",");
  if (
    weekdays !== undefined
    && !weekdays.every((weekday): weekday is keyof typeof weekdayXmlNames =>
      Object.hasOwn(weekdayXmlNames, weekday)
    )
  ) return undefined;
  return {
    taskName: definition.serviceName,
    description: decodePowerShellLiteral(description[1]!),
    executable: decodePowerShellLiteral(action[1]!),
    arguments: decodePowerShellLiteral(action[2]!),
    localTime: daily?.[1] ?? weekly![2]!,
    weekdays,
  };
};

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const decodeXml = (value: string): string =>
  value
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");

const xmlElement = (xml: string, name: string): string | undefined => {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "u")
    .exec(xml);
  return match === null ? undefined : decodeXml(match[1]!.trim());
};

/** Every registration, including snapshot restore, gets a fresh public identity. */
export const renewWindowsTaskRegistration = (xml: string, at: string, nonce: string): string => {
  const registration = /<RegistrationInfo(?:\s[^>]*)?>([\s\S]*?)<\/RegistrationInfo>/u.exec(xml);
  const current = registration?.[1] ?? "";
  const source = (xmlElement(current, "Source") ?? "Canonfig")
    .replace(/\s*\[canonfig-generation:[a-f0-9]+\]/gu, "").trim();
  const metadata = current.replace(/<(?:Date|Source)(?:\s[^>]*)?>[\s\S]*?<\/(?:Date|Source)>/gu, "")
    .replace(/<(?:Date|Source)\s*\/>/gu, "")
    + `<Date>${escapeXml(at)}</Date><Source>${escapeXml(`${source} [canonfig-generation:${nonce}]`)}</Source>`;
  const replacement = `<RegistrationInfo>${metadata}</RegistrationInfo>`;
  return registration === null ? xml.replace(/<Task\b[^>]*>/u, (root) => `${root}${replacement}`)
    : xml.replace(registration[0], () => replacement);
};

export const windowsRecurrenceIntervalMatches = (
  schedule: string,
  recurrence: "daily" | "weekly",
): boolean => xmlElement(schedule, recurrence === "daily" ? "DaysInterval" : "WeeksInterval") === "1";

/** Missing settings use Task Scheduler's battery-restrictive defaults. */
export const windowsTaskBatteryPolicyMatches = (settings: string): boolean =>
  xmlElement(settings, "DisallowStartIfOnBatteries") === "false"
  && xmlElement(settings, "StopIfGoingOnBatteries") === "false";

export const windowsTaskTriggerEnabled = (trigger: string): boolean =>
  xmlElement(trigger, "Enabled") !== "false";

/** Task Scheduler's runtime answer: `State|LastTaskResult|LastRunTime|NextRunTime`. */
export const parseWindowsTaskRuntime = (output: string) => {
  const fields = /^(-?\d+)\|(-?\d+)\|([^|]*)\|([^|]*)$/u.exec(output.trim());
  if (fields === null) return undefined;
  const lastTaskResult = Number(fields[2]);
  const lastStartedAt = fields[3] === "" || Number.isNaN(Date.parse(fields[3]!)) ? undefined : fields[3];
  // 0x41303: the task has not run yet; 0x41301: it is running now.
  const ran = lastTaskResult !== 0x41303 && lastTaskResult !== 0x41301 && lastStartedAt !== undefined;
  return {
    state: Number(fields[1]),
    nextRun: fields[4] === "" || Number.isNaN(Date.parse(fields[4]!)) ? undefined : fields[4],
    lastStartedAt: lastTaskResult === 0x41303 ? undefined : lastStartedAt,
    lastResult: ran
      ? {
        succeeded: lastTaskResult === 0,
        detail: `Task Scheduler last result 0x${(lastTaskResult >>> 0).toString(16)}`,
        at: lastStartedAt,
      }
      : undefined,
  };
};

/**
 * What the exported task XML says about when the task was registered and
 * whether its principal can run without a logged-on user. Tasks registered by
 * earlier releases carry no registration date.
 */
export const windowsTaskRegistration = (xml: string) => {
  const date = xmlElement(xmlElement(xml, "RegistrationInfo") ?? "", "Date");
  const logonType = xmlElement(xmlElement(xml, "Principal") ?? "", "LogonType");
  return {
    registeredAt: date === undefined || Number.isNaN(Date.parse(date)) ? undefined : date,
    runsOnlyWhileLoggedOn: logonType === undefined ? undefined : logonType === "InteractiveToken",
  };
};

const windowsTaskXml = (
  definition: WindowsTaskDefinition,
  principal: string,
  registeredAt: string,
): string => {
  const schedule = definition.weekdays === undefined
    ? "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>"
    : `<ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek>${
      definition.weekdays.map((weekday) => `<${weekdayXmlNames[weekday]} />`).join("")
    }</DaysOfWeek></ScheduleByWeek>`;
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `<RegistrationInfo><Date>${registeredAt}</Date><Description>${escapeXml(definition.description)}</Description></RegistrationInfo>`,
    `<Triggers><CalendarTrigger><StartBoundary>2000-01-01T${definition.localTime}:00</StartBoundary>`,
    `<Enabled>true</Enabled>${schedule}</CalendarTrigger></Triggers>`,
    `<Principals><Principal id="Author"><UserId>${escapeXml(principal)}</UserId>`,
    "<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>",
    "<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate>",
    `<Enabled>true</Enabled><ExecutionTimeLimit>PT1H</ExecutionTimeLimit><Priority>${windowsTaskPriority}</Priority></Settings>`,
    `<Actions Context="Author"><Exec><Command>${escapeXml(definition.executable)}</Command>`,
    `<Arguments>${escapeXml(definition.arguments)}</Arguments></Exec></Actions></Task>`,
  ].join("");
};

/** Decode Task Scheduler XML without treating UTF-16LE bytes as UTF-8 text. */
export const decodeWindowsTaskXml = (bytes: Uint8Array): string => {
  const buffer = Buffer.from(bytes);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  return buffer.toString("utf8").replace(/^\ufeff/u, "");
};

/** Distinguish a missing task from scheduler access and service failures. */
export const windowsTaskQueryReportsAbsence = (
  result: Pick<ProcessResult, "exitCode" | "standardOutput" | "standardError">,
): boolean => {
  if (result.exitCode === 0) return false;
  const output = `${Buffer.from(result.standardOutput).toString("utf8")}\n${
    Buffer.from(result.standardError).toString("utf8")
  }`;
  return /0x80070002/iu.test(output);
};

/** Probe a Task Scheduler task without depending on localized schtasks output. */
export const windowsTaskProbeScript = (taskName: string): string => [
  "$ErrorActionPreference='Stop'",
  `$TaskPath=${powershellLiteral(taskName)}`,
  "$Separator=$TaskPath.LastIndexOf('\\')",
  "$FolderPath=if($Separator -lt 0){'\\'}else{'\\'+$TaskPath.Substring(0,$Separator)}",
  "$TaskName=if($Separator -lt 0){$TaskPath}else{$TaskPath.Substring($Separator+1)}",
  "try{$Service=New-Object -ComObject 'Schedule.Service';$Service.Connect();$null=$Service.GetFolder($FolderPath).GetTask($TaskName);exit 0}catch{if($_.Exception.HResult -eq -2147024894){exit 3};exit 2}",
].join(";");

// Scheduler Stop alone ends wscript but leaves its child running. Only target
// the engine of this exact task, never every Node process in the session.
export const windowsServiceStopScript = (taskName: string): string => [
  "$ErrorActionPreference='Stop'",
  `$Path=${powershellLiteral("\\" + taskName)}`,
  "$Service=New-Object -ComObject 'Schedule.Service'",
  "$Service.Connect()",
  "foreach($Task in $Service.GetRunningTasks(1)){",
  "  if($Task.Path -ne $Path){continue}",
  "  $Engine=Get-Process -Id $Task.EnginePID",
  "  if($Engine.ProcessName -eq 'wscript'){",
  "    $Children=@(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$Engine.Id) | ForEach-Object {Get-Process -Id $_.ProcessId})",
  "    & $env:SystemRoot\\System32\\taskkill.exe /PID $Engine.Id /T /F",
  "    if($LASTEXITCODE -ne 0){throw 'Could not stop the service process tree'}",
  "    foreach($Process in @($Engine)+$Children){if(!$Process.WaitForExit(5000)){throw 'Service process still running'}}",
  "  }else{$Task.Stop()}",
  "}",
].join("\n");

/** The native probe maps Task Scheduler's stable missing-object HRESULT to exit code 3. */
export const windowsTaskProbeReportsAbsence = (
  result: Pick<ProcessResult, "exitCode">,
): boolean => result.exitCode === 3;

export const windowsMachineStateLayer = (
  options: WindowsMachineStateOptions = {},
): Layer.Layer<MachineState> => {
  const environment = options.environment ?? environmentEntries();
  const home = environmentValue(environment, "USERPROFILE")
    ?? environmentValue(environment, "HOME")
    ?? homedir();
  const powershell = windowsPowerShellExecutable({
    CANONFIG_POWERSHELL: environmentValue(environment, "CANONFIG_POWERSHELL"),
    ProgramFiles: environmentValue(environment, "ProgramFiles"),
    SystemRoot: environmentValue(environment, "SystemRoot"),
  });
  const icacls = environmentValue(environment, "CANONFIG_ICACLS")
    ?? win32.join(
      environmentValue(environment, "SystemRoot") ?? "C:\\Windows",
      "System32",
      "icacls.exe",
    );
  const schtasks = environmentValue(environment, "CANONFIG_SCHTASKS")
    ?? win32.join(
      environmentValue(environment, "SystemRoot") ?? "C:\\Windows",
      "System32",
      "schtasks.exe",
    );
  const reg = environmentValue(environment, "CANONFIG_REG")
    ?? win32.join(
      environmentValue(environment, "SystemRoot") ?? "C:\\Windows",
      "System32",
      "reg.exe",
    );
  const localAppData = environmentValue(environment, "LOCALAPPDATA")
    ?? win32.join(home, "AppData", "Local");
  const credentialDirectory = options.credentialDirectory
    ?? win32.join(localAppData, "canonfig", "credentials");
  const currentUser = windowsAccountPrincipal(environment, home);
  const schedulerTimeoutMilliseconds = options.schedulerTimeoutMilliseconds ?? 60_000;
  const base = linuxMachineStateLayer({
    credentialDirectory,
    credentialAvailable: options.credentialAvailable,
    environment,
  });

  return Layer.effect(
    MachineState,
    Effect.gen(function*() {
      const machine = yield* MachineState;
      const semanticModes = new Map<string, number>();
      const filesystemFailure = (
        operation: string,
        path: string,
        cause: unknown,
      ) => new MachineFilesystemError({
        operation,
        path,
        message: cause instanceof Error ? cause.message : String(cause),
      });
      const setPrivateAcl = (
        path: string,
        directory: boolean,
      ): Effect.Effect<void, MachineStateError> =>
        machine.runProcess({
          executable: { platform: "linux", absolute: icacls },
          arguments: windowsPrivateAclArguments(path, currentUser, directory),
          timeoutMilliseconds: 10_000,
          maximumOutputBytes: 1024 * 1024,
        }).pipe(
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.void
              : Effect.fail(new MachineFilesystemError({
                operation: "restrict Windows ACL",
                path,
                message: `icacls did not apply the requested current-user ACL (exit ${result.exitCode}): ${
                  new TextDecoder().decode(result.standardError).trim()
                  || new TextDecoder().decode(result.standardOutput).trim()
                }`,
              }))
          ),
        );
      const usePrivateAcl = process.platform === "win32"
        || environmentValue(environment, "CANONFIG_ICACLS") !== undefined;
      const credentials = createPrivateCredentialStore({
        platform: "windows",
        directory: credentialDirectory,
        restrictDirectory: usePrivateAcl
          ? (directory) => setPrivateAcl(directory, true)
          : undefined,
        restrictFile: usePrivateAcl
          ? (file) => setPrivateAcl(file, false)
          : undefined,
        available: options.credentialAvailable,
        unavailableRecovery: `Ensure ${credentialDirectory} is writable by this account, then retry.`,
      });
      const pathLengthLimit = yield* Effect.cached(
        machine.runProcess({
          executable: { platform: "linux", absolute: reg },
          arguments: ["query", windowsFileSystemKey, "/v", "LongPathsEnabled"],
          timeoutMilliseconds: 10_000,
          maximumOutputBytes: 64 * 1024,
        }).pipe(
          Effect.map((result) =>
            windowsPathLimitFromRegistry(
              result.exitCode === 0 ? Buffer.from(result.standardOutput).toString("utf8") : undefined,
            )
          ),
          Effect.catch(() => Effect.succeed(windowsPathLimitFromRegistry(undefined))),
        ),
      );
      const writeSemanticMode = (
        path: string,
        mode: number,
      ): Effect.Effect<void, MachineStateError> =>
        Effect.tryPromise({
          try: () => writeFile(`${path}:canonfig.mode`, mode.toString(8), "utf8"),
          catch: (cause) =>
            filesystemFailure("record Windows permission intent", path, cause),
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => semanticModes.set(win32.normalize(path), mode))
          ),
        );
      const readSemanticMode = (
        path: string,
        fallback: number,
      ): Effect.Effect<number, MachineStateError> => {
        const remembered = semanticModes.get(win32.normalize(path));
        if (remembered !== undefined) return Effect.succeed(remembered);
        return Effect.tryPromise({
          try: () => readFile(`${path}:canonfig.mode`, "utf8"),
          catch: (cause) => {
            const code = cause instanceof Error && "code" in cause
              ? String(cause.code)
              : "";
            return code === "ENOENT"
              ? new MissingPermissionIntent()
              : filesystemFailure("read Windows permission intent", path, cause);
          },
        }).pipe(
          Effect.catchIf(
            (cause): cause is MissingPermissionIntent =>
              cause instanceof MissingPermissionIntent,
            () => Effect.succeed(undefined),
          ),
          Effect.flatMap((encoded) => {
            if (encoded === undefined) return Effect.succeed(fallback);
            const mode = Number.parseInt(encoded, 8);
            return Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o7777
              ? Effect.succeed(mode)
              : Effect.fail(new MachineFilesystemError({
                operation: "read Windows permission intent",
                path,
                message: "stored permission intent is invalid",
              }));
          }),
        );
      };
      const confirmWindowsEntry = (path: string, expected: FileIdentity) =>
        Effect.tryPromise({
          try: async () => {
            const visible = await lstat(path, { bigint: true });
            if (visible.isSymbolicLink() || !sameIdentity(visible, expected)) {
              throw new Error("the path no longer names the expected filesystem entry");
            }
          },
          catch: (cause) => filesystemFailure("confirm Windows entry identity", path, cause),
        });
      const secureDirectory = (
        path: string,
        permissionPolicy: FilePermissionPolicy,
      ): Effect.Effect<FileIdentity, MachineStateError> =>
        Effect.gen(function*() {
          yield* Effect.tryPromise({
            try: () => mkdir(path, { recursive: true }).then(() => undefined),
            catch: (cause) => filesystemFailure("ensure Windows directory", path, cause),
          });
          yield* setPrivateAcl(path, true);
          yield* writeSemanticMode(path, permissionPolicy.permissions?.mode ?? permissionPolicy.mode ?? 0o700);
          return yield* Effect.tryPromise({
            try: async () => {
              const info = await lstat(path, { bigint: true });
              return { dev: info.dev, ino: info.ino };
            },
            catch: (cause) => filesystemFailure("inspect Windows directory", path, cause),
          });
        });
      const ensureFileParent = (
        parent: string,
      ): Effect.Effect<void, MachineStateError> =>
        Effect.gen(function*() {
          const exists = yield* Effect.tryPromise({
            try: async () => {
              try {
                await stat(parent);
                return true;
              } catch (cause) {
                if (errorCode(cause) === "ENOENT" && win32.dirname(parent) !== parent) return false;
                throw cause;
              }
            },
            catch: (cause) => filesystemFailure("inspect Windows file parent", parent, cause),
          });
          if (exists) return;
          const ancestor = win32.dirname(parent);
          yield* ensureFileParent(ancestor);
          const staging = yield* Effect.tryPromise({
            try: async () => {
              const candidate = win32.join(ancestor, temporaryEntryName());
              await mkdir(candidate);
              return candidate;
            },
            catch: (cause) => filesystemFailure("stage Windows directory", parent, cause),
          });
          yield* setPrivateAcl(staging, true).pipe(
            Effect.andThen(Effect.tryPromise({
              try: () => rename(staging, parent),
              catch: (cause) => filesystemFailure("publish Windows directory", parent, cause),
            })),
            Effect.ensuring(Effect.promise(() => rmdir(staging).catch(() => undefined))),
          );
        });
      const secureAtomicWrite = (
        path: string,
        content: FileContent,
        permissionPolicy: FilePermissionPolicy,
        noReplace?: boolean | undefined,
      ): Effect.Effect<FileIdentity, MachineStateError> => {
        const parent = win32.dirname(path);
        return Effect.gen(function*() {
          yield* ensureFileParent(parent);
          const staging = yield* Effect.tryPromise({
            try: async () => {
              const directory = win32.join(parent, temporaryEntryName());
              await mkdir(directory);
              return directory;
            },
            catch: (cause) => filesystemFailure("stage Windows file", path, cause),
          });
          const temporary = win32.join(staging, "content");
          return yield* Effect.gen(function*() {
            yield* setPrivateAcl(staging, true);
            const written = yield* Effect.tryPromise({
              try: async () => {
                let handle: Awaited<ReturnType<typeof open>> | undefined;
                try {
                  handle = await open(temporary, "wx");
                  await writeFileContent(handle, content);
                  await handle.sync().catch((cause: NodeJS.ErrnoException) => {
                    if (cause.code === "EPERM" || cause.code === "EINVAL") return;
                    throw cause;
                  });
                  const { dev, ino } = await handle.stat({ bigint: true });
                  await handle.close();
                  handle = undefined;
                  return { dev, ino };
                } finally {
                  if (handle !== undefined) await handle.close().catch(() => undefined);
                }
              },
              catch: (cause) => filesystemFailure("atomically write Windows file", path, cause),
            });
            yield* setPrivateAcl(temporary, false);
            if (noReplace !== true) {
              yield* Effect.tryPromise({
                try: () => prepareWindowsManagedLeafKind(path, "non-directory"),
                catch: (cause) => filesystemFailure("prepare Windows file replacement", path, cause),
              });
            }
            const published: FileIdentity = { dev: written.dev, ino: written.ino };
            yield* Effect.tryPromise({
              try: async () => {
                if (noReplace === true) await link(temporary, path);
                else await rename(temporary, path);
              },
              catch: (cause) => filesystemFailure("replace Windows file", path, cause),
            });
            yield* writeSemanticMode(path, permissionPolicy.permissions?.mode ?? permissionPolicy.mode ?? 0o600).pipe(
              Effect.andThen(setPrivateAcl(path, false)),
              Effect.mapError((error) =>
                new UnconfirmedPublicationError({
                  path,
                  state: "in-place",
                  published,
                  message: `its permissions could not be finalized: ${error.message}`,
                })
              ),
            );
            return published;
          }).pipe(
            Effect.ensuring(Effect.promise(() =>
              rm(temporary, { force: true }).catch(() => undefined).then(() =>
                rmdir(staging).catch(() => undefined)
              )
            )),
          );
        }).pipe(Effect.uninterruptible);
      };
      const isWithinRoot = (root: string, candidate: string): boolean => {
        const remainder = win32.relative(root.toLowerCase(), candidate.toLowerCase());
        return remainder === ""
          || (!remainder.startsWith(`..${win32.sep}`)
            && remainder !== ".."
            && !win32.isAbsolute(remainder));
      };
      const validatePathWithinRoot = (
        root: string,
        path: string,
      ): Effect.Effect<void, MachineStateError> => {
        if (!isWithinRoot(root, path) || path.toLowerCase() === root.toLowerCase()) {
          return Effect.fail(new MachineFilesystemError({
            operation: "validate managed path containment",
            path,
            message: `path is not a descendant of managed root ${root}`,
          }));
        }
        return Effect.tryPromise({
          try: async () => {
            const actualRoot = await realpath(root);
            const ancestors: Array<string> = [];
            for (let ancestor = win32.dirname(path);; ancestor = win32.dirname(ancestor)) {
              ancestors.push(ancestor);
              if (ancestor.toLowerCase() === root.toLowerCase()) break;
              if (ancestor === win32.dirname(ancestor)) {
                throw new Error(`managed path ancestry did not reach root ${root}`);
              }
            }
            ancestors.reverse();
            for (const ancestor of ancestors) {
              let before: Awaited<ReturnType<typeof lstat>>;
              try {
                before = await lstat(ancestor);
              } catch (cause) {
                if (errorCode(cause) === "ENOENT") break;
                throw cause;
              }
              const actualAncestor = await realpath(ancestor);
              const after = await lstat(ancestor);
              if (before.dev !== after.dev || before.ino !== after.ino) {
                throw new Error(`ancestor identity changed during validation: ${ancestor}`);
              }
              if (!isWithinRoot(actualRoot, actualAncestor)) {
                throw new Error(
                  `ancestor resolves outside managed root ${root}: ${ancestor}`,
                );
              }
            }
          },
          catch: (cause) =>
            filesystemFailure("validate managed path containment", path, cause),
        });
      };
      const mutationStep = <A>(
        path: string,
        run: () => Promise<A>,
      ): Effect.Effect<A, MachineFilesystemError> =>
        Effect.tryPromise({
          try: run,
          catch: (cause) => filesystemFailure("mutate managed path", path, cause),
        });
      const mutateWithinRoot = (
        input: SafeRootMutationInput,
      ): Effect.Effect<FileIdentity | void, MachineStateError> =>
        Effect.gen(function*() {
          const rootPath = yield* requireWindowsPath(input.root);
          const targetPath = yield* requireWindowsPath(input.path);
          const linkTarget = input.mutation.kind === "symlink"
            ? input.mutation.target
            : undefined;
          if (linkTarget !== undefined && (linkTarget.length === 0 || linkTarget.includes("\0"))) {
            return yield* new InvalidMachinePathError({
              path: linkTarget,
              message: "symlink target must not be empty or contain NUL bytes",
            });
          }
          const root = rootPath.absolute;
          const path = targetPath.absolute;
          if (!isWithinRoot(root, path) || path.toLowerCase() === root.toLowerCase()) {
            return yield* new MachineFilesystemError({
              operation: "mutate managed path",
              path,
              message: `path is not a descendant of managed root ${root}`,
            });
          }
          yield* validatePathWithinRoot(root, path).pipe(
            Effect.mapError((error) =>
              error._tag === "MachineFilesystemError"
                ? new MachineFilesystemError({
                  operation: "mutate managed path",
                  path: error.path,
                  message: error.message,
                })
                : error
            ),
          );
          const rootStats = yield* mutationStep(path, () => lstat(root));
          if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
            return yield* filesystemFailure("mutate managed path", path, "managed root must be a real directory");
          }
          if (input.mutation.kind === "remove") {
            yield* mutationStep(path, () => removeWindowsManagedLeaf(path));
            return;
          }
          if (input.mutation.kind === "directory") {
            yield* mutationStep(path, () => prepareWindowsManagedLeafKind(path, "directory"));
            return yield* secureDirectory(path, input.mutation);
          }
          if (input.mutation.kind === "write") {
            return yield* secureAtomicWrite(path, input.mutation.content, input.mutation);
          }
          yield* mutationStep(path, async () => {
            await prepareWindowsManagedLeafKind(path, "non-directory");
            await mkdir(win32.dirname(path), { recursive: true });
            const temporary = win32.join(win32.dirname(path), temporaryEntryName());
            try {
              await symlink(linkTarget!, temporary);
              await rename(temporary, path);
            } finally {
              await unlink(temporary).catch(() => undefined);
            }
          });
        }).pipe(Effect.uninterruptible, Effect.mapError(withSymlinkPrerequisite));
      const runPowerShell = (
        script: string,
        timeoutMilliseconds: number,
        additions?: ReadonlyArray<ProcessEnvironmentEntry> | undefined,
        standardInput?: Uint8Array | undefined,
      ) =>
        machine.runProcess({
          executable: { platform: "linux", absolute: powershell },
          arguments: [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
          ],
          environment: additions,
          standardInput,
          timeoutMilliseconds,
          maximumOutputBytes: 1024 * 1024,
        });
      const readPersistedPath = options.readPersistedPath ?? (() =>
        runPowerShell(
          "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')))",
          10_000,
        ).pipe(
          Effect.map((result) =>
            result.exitCode === 0
              ? Buffer.from(new TextDecoder().decode(result.standardOutput).trim(), "base64").toString("utf8")
              : ""
          ),
          Effect.catch(() => Effect.succeed("")),
        ));
      const scheduleLauncher = windowsLauncherPath(localAppData);
      const writeScheduleLauncher = Effect.tryPromise({
        try: async () => {
          await mkdir(win32.dirname(scheduleLauncher), { recursive: true });
          const staging = `${scheduleLauncher}.${randomBytes(6).toString("hex")}.tmp`;
          await writeFile(staging, windowsScheduleLauncher);
          try {
            await rename(staging, scheduleLauncher);
          } catch (error) {
            await rm(staging, { force: true });
            throw error;
          }
        },
        catch: (cause) => filesystemFailure("write the scheduled sync launcher", scheduleLauncher, cause),
      });
      const runSchedulerCommand = (arguments_: ReadonlyArray<string>) =>
        machine.runProcess({
          executable: { platform: "linux", absolute: schtasks },
          arguments: arguments_,
          timeoutMilliseconds: schedulerTimeoutMilliseconds,
          maximumOutputBytes: 1024 * 1024,
        });
      const queryScheduledTask = (taskName: string) =>
        runSchedulerCommand(["/Query", "/TN", taskName, "/XML"]);
      const schedulerAccessError = (action: string) =>
        new HumanActionRequiredError({
          action,
          recovery:
            "Sign in interactively and ensure the Task Scheduler service and per-user access are available, then retry.",
        });
      const scheduledTaskIsAbsent = (
        taskName: string,
        query: ProcessResult,
        action: string,
      ): Effect.Effect<boolean, MachineStateError> => {
        if (windowsTaskQueryReportsAbsence(query)) return Effect.succeed(true);
        return runPowerShell(windowsTaskProbeScript(taskName), schedulerTimeoutMilliseconds).pipe(
          Effect.flatMap((probe) =>
            windowsTaskProbeReportsAbsence(probe)
              ? Effect.succeed(true)
              : probe.exitCode === 0
              ? Effect.succeed(false)
              : Effect.fail(schedulerAccessError(action))
          ),
          Effect.catch(() => Effect.fail(schedulerAccessError(action))),
        );
      };
      const taskXmlPath = () =>
        win32.join(
          environmentValue(environment, "TEMP") ?? win32.join(home, "AppData", "Local", "Temp"),
          `.canonfig-task-${randomBytes(12).toString("hex")}.xml`,
        );
      const createScheduledTask = (
        taskName: string,
        xml: string,
      ): Effect.Effect<void, MachineStateError> => {
        const path = taskXmlPath();
        return Effect.tryPromise({
          try: () => writeFile(path, Buffer.from(`\ufeff${renewWindowsTaskRegistration(xml, new Date().toISOString(), randomBytes(16).toString("hex"))}`, "utf16le")),
          catch: (cause) => filesystemFailure("write Task Scheduler XML", path, cause),
        }).pipe(
          Effect.andThen(runSchedulerCommand([
            "/Create",
            "/TN",
            taskName,
            "/XML",
            path,
            "/F",
          ])),
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.void
              : Effect.fail(new HumanActionRequiredError({
                action: "register the Canonfig scheduled task",
                recovery:
                  "Sign in interactively and ensure per-user Task Scheduler access is available, then retry.",
              }))
          ),
          Effect.ensuring(Effect.promise(() => rm(path, { force: true }).catch(() => undefined))),
        );
      };
      const removeScheduledTask = (taskName: string) =>
        runSchedulerCommand(["/Delete", "/TN", taskName, "/F"]);
      const removeScheduledTaskIfPresent = (
        taskName: string,
        action: string,
      ): Effect.Effect<void, MachineStateError> =>
        removeScheduledTask(taskName).pipe(
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.void
              : queryScheduledTask(taskName).pipe(
                Effect.flatMap((query) =>
                  scheduledTaskIsAbsent(taskName, query, action).pipe(
                    Effect.flatMap((absent) =>
                      absent
                        ? Effect.void
                        : Effect.fail(schedulerAccessError(action))
                    ),
                  )
                ),
              )
          ),
        );
      /**
       * The task's runtime state from the Task Scheduler COM API: `State`,
       * `LastTaskResult`, and the run times. The exported XML only carries the
       * definition. Undefined when the API cannot answer: the XML already
       * decided presence and enablement, so this only adds detail.
       */
      const taskRuntimeState = (taskName: string) =>
        runPowerShell([
          "$ErrorActionPreference='Stop'",
          `$TaskPath=${powershellLiteral(taskName)}`,
          "$Separator=$TaskPath.LastIndexOf('\\')",
          "$FolderPath=if($Separator -lt 0){'\\'}else{'\\'+$TaskPath.Substring(0,$Separator)}",
          "$TaskName=if($Separator -lt 0){$TaskPath}else{$TaskPath.Substring($Separator+1)}",
          "$Service=New-Object -ComObject 'Schedule.Service';$Service.Connect()",
          "$Task=$Service.GetFolder($FolderPath).GetTask($TaskName)",
          "$Last=if($Task.LastRunTime.Year -lt 2000){''}else{$Task.LastRunTime.ToUniversalTime().ToString('o')}",
          "$Next=if($Task.NextRunTime.Year -lt 2000){''}else{$Task.NextRunTime.ToUniversalTime().ToString('o')}",
          "[Console]::Out.Write(('{0}|{1}|{2}|{3}' -f [int]$Task.State,[int]$Task.LastTaskResult,$Last,$Next))",
        ].join(";"), schedulerTimeoutMilliseconds).pipe(
          Effect.map((probe) =>
            probe.exitCode === 0
              ? parseWindowsTaskRuntime(Buffer.from(probe.standardOutput).toString("utf8"))
              : undefined
          ),
          Effect.catch(() => Effect.succeed(undefined)),
        );
      const nativeScheduler: SchedulerBackend = {
        inspect: (expected) => {
          const desired = parseWindowsTaskDefinition(expected);
          if (desired === undefined) {
            return Effect.fail(new InvalidSchedulerJobError({
              field: "definition",
              message: "rendered Task Scheduler definition is invalid",
            }));
          }
          return queryScheduledTask(expected.serviceName).pipe(
            Effect.flatMap((result): Effect.Effect<SchedulerInspection, MachineStateError> => {
              if (result.exitCode !== 0) {
                return scheduledTaskIsAbsent(
                  expected.serviceName,
                  result,
                  "query the Canonfig scheduled task",
                ).pipe(
                  Effect.flatMap((absent) =>
                    absent
                      ? Effect.succeed({ installed: false, enabled: false, matches: false })
                      : Effect.fail(schedulerAccessError("query the Canonfig scheduled task"))
                  ),
                );
              }
              const xml = decodeWindowsTaskXml(result.standardOutput);
              const settings = xmlElement(xml, "Settings") ?? "";
              const trigger = xmlElement(xml, "CalendarTrigger") ?? "";
              const command = xmlElement(xml, "Command")?.replace(/^"(.*)"$/u, "$1");
              const schedule = desired.weekdays === undefined
                ? xmlElement(trigger, "ScheduleByDay")
                : xmlElement(trigger, "ScheduleByWeek");
              const weekdaysMatch = desired.weekdays === undefined
                || windowsWeekdaysMatch(schedule ?? "", desired.weekdays);
              const intervalMatches = schedule !== undefined
                && windowsRecurrenceIntervalMatches(
                  schedule,
                  desired.weekdays === undefined ? "daily" : "weekly",
                );
              const calendarMatches = xmlElement(xml, "StartBoundary")?.includes(
                `T${desired.localTime}:00`,
              ) === true
                && schedule !== undefined
                && intervalMatches
                && weekdaysMatch;
              const registration = windowsTaskRegistration(xml);
              const identity = registeredSchedulerIdentity(xml, registration.registeredAt);
              // A deleted launcher makes the task fail at every run: drift, so
              // the reconciler writes it again.
              const launcherPresent = Effect.promise(() => access(scheduleLauncher).then(() => true, () => false));
              return Effect.all([taskRuntimeState(expected.serviceName), launcherPresent]).pipe(
                Effect.map(([runtime, launcherExists]): SchedulerInspection => ({
                  installed: true,
                  generation: identity?.generation,
                  installedAt: identity?.installedAt,
                  enabled: xmlElement(settings, "Enabled") !== "false",
                  matches: xmlElement(xml, "Description") === desired.description
                    && command === desired.executable
                    && xmlElement(xml, "Arguments") === desired.arguments
                    && xmlElement(settings, "Priority") === String(windowsTaskPriority)
                    && windowsTaskBatteryPolicyMatches(settings)
                    && calendarMatches
                    && launcherExists,
                  calendarMatches,
                  bindingInspected: true,
                  installedCommand: installedWindowsCommand(command, xmlElement(xml, "Arguments")),
                  // A disabled trigger or task never fires even when its
                  // definition matches; Task Scheduler state 1 is Disabled.
                  active: windowsTaskTriggerEnabled(trigger) && runtime?.state !== 1,
                  nextElapse: runtime?.nextRun,
                  lastResult: runtime?.lastResult,
                  lastStartedAt: runtime?.lastStartedAt,
                  registeredAt: registration.registeredAt,
                  runsOnlyWhileLoggedOn: registration.runsOnlyWhileLoggedOn,
                })),
              );
            }),
          );
        },
        snapshot: (expected) =>
          queryScheduledTask(expected.serviceName).pipe(
            Effect.flatMap((result): Effect.Effect<SchedulerSnapshot, MachineStateError> => {
              if (result.exitCode !== 0) {
                return scheduledTaskIsAbsent(
                  expected.serviceName,
                  result,
                  "query the Canonfig scheduled task",
                ).pipe(
                  Effect.flatMap((absent) =>
                    absent
                      ? Effect.succeed({
                        state: "absent",
                        platform: expected.platform,
                        mechanism: expected.mechanism,
                        serviceName: expected.serviceName,
                      } satisfies SchedulerSnapshot)
                      : Effect.fail(schedulerAccessError("query the Canonfig scheduled task"))
                  ),
                );
              }
              const xml = decodeWindowsTaskXml(result.standardOutput);
              const settings = xmlElement(xml, "Settings") ?? "";
              const enabled = xmlElement(settings, "Enabled") !== "false";
              return Effect.succeed({
                state: "present",
                platform: expected.platform,
                mechanism: expected.mechanism,
                serviceName: expected.serviceName,
                enabled,
                active: enabled,
                servicePresent: false,
                schedulePresent: false,
                native: Buffer.from(xml, "utf8").toString("base64"),
              } satisfies SchedulerSnapshot);
            }),
          ),
        install: (definition) => {
          const desired = parseWindowsTaskDefinition(definition);
          return desired === undefined
            ? Effect.fail(new InvalidSchedulerJobError({
              field: "definition",
              message: "rendered Task Scheduler definition is invalid",
            }))
            : writeScheduleLauncher.pipe(Effect.andThen(createScheduledTask(
              definition.serviceName,
              // The registration time lets `schedule status` tell a run
              // skipped while logged off from one before the task existed.
              windowsTaskXml(desired, currentUser, new Date().toISOString().replace(/\.\d{3}Z$/u, "Z")),
            )));
        },
        start: (definition) => Effect.gen(function*() {
          const query = yield* queryScheduledTask(definition.serviceName);
          if (query.exitCode !== 0) {
            return yield* schedulerAccessError("start the Canonfig scheduled task");
          }
          const settings = xmlElement(decodeWindowsTaskXml(query.standardOutput), "Settings") ?? "";
          if (xmlElement(settings, "Enabled") === "false") {
            return yield* new HumanActionRequiredError({
              action: "start the Canonfig scheduled task",
              recovery: "The task is disabled. Run `canonfig schedule set` to restore it before retrying.",
            });
          }
          const result = yield* runSchedulerCommand(["/Run", "/TN", definition.serviceName]);
          if (result.exitCode !== 0) {
            return yield* schedulerAccessError("start the Canonfig scheduled task");
          }
        }),
        remove: (definition) =>
          removeScheduledTaskIfPresent(
            definition.serviceName,
            "remove the Canonfig scheduled task",
          ),
        restore: (expected, snapshot) => {
          return Effect.gen(function*() {
            yield* removeScheduledTaskIfPresent(
              expected.serviceName,
              "restore the Canonfig scheduled task",
            );
            if (snapshot.state === "absent") return;
            if (snapshot.native === undefined) {
              return yield* new HumanActionRequiredError({
                action: "restore the Canonfig scheduled task",
                recovery: "The captured Task Scheduler export was incomplete; inspect the task manually.",
              });
            }
            yield* createScheduledTask(
              expected.serviceName,
              Buffer.from(snapshot.native, "base64").toString("utf8"),
            );
          });
        },
      };
      const scheduler = options.schedulerBackend ?? nativeScheduler;

      return MachineState.of({
        normalizePath: (input) => normalizedPath(input, home),
        userDirectories: () => Effect.succeed({
          home: windowsPath(home),
          config: windowsPath(
            environmentValue(environment, "APPDATA")
              ?? win32.join(home, "AppData", "Roaming"),
          ),
          data: windowsPath(localAppData),
          cache: windowsPath(localAppData),
        }),
        pathLengthLimit: () => pathLengthLimit,
        ensureDirectory: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => secureDirectory(path.absolute, input).pipe(Effect.asVoid)),
          ),
        atomicWrite: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => secureAtomicWrite(path.absolute, input.content, input, input.noReplace)),
          ),
        readFile: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => machine.readFile({ ...input, path })),
          ),
        removeFile: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => machine.removeFile({ ...input, path })),
          ),
        removeEmptyDirectory: (input: RemoveEmptyDirectoryInput) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => machine.removeEmptyDirectory({ ...input, path })),
          ),
        removeTemporaryEntries: (input: RemoveTemporaryEntriesInput) =>
          requireWindowsPath(input.directory).pipe(
            Effect.flatMap((path) =>
              Effect.tryPromise({
                try: () => removeTemporaryEntriesAt(path.absolute, input.recursive, win32),
                catch: (cause) => filesystemFailure("remove temporary entries", path.absolute, cause),
              }).pipe(Effect.uninterruptible)
            ),
          ),
        validatePathWithinRoot: (input) =>
          Effect.all({
            root: requireWindowsPath(input.root),
            path: requireWindowsPath(input.path),
          }).pipe(
            Effect.flatMap(({ root, path }) => validatePathWithinRoot(root.absolute, path.absolute)),
          ),
        mutateWithinRoot,
        replaceSymlink: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => machine.replaceSymlink({ ...input, path })),
            Effect.mapError(withSymlinkPrerequisite),
          ),
        readSymlink: (path) =>
          requireWindowsPath(path).pipe(Effect.flatMap(machine.readSymlink)),
        inspectPath: (path) =>
          requireWindowsPath(path).pipe(Effect.flatMap(machine.inspectPath)),
        listDirectory: (path) =>
          requireWindowsPath(path).pipe(Effect.flatMap(machine.listDirectory)),
        setPermissions: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => {
              const expected = input.identity === undefined ? Effect.void : confirmWindowsEntry(path.absolute, input.identity);
              return expected.pipe(
                Effect.andThen(Effect.tryPromise({
                  try: () => stat(path.absolute),
                  catch: (cause) => filesystemFailure("inspect Windows file type", path.absolute, cause),
                })),
                Effect.flatMap((metadata) =>
                  setPrivateAcl(path.absolute, metadata.isDirectory()).pipe(
                    Effect.andThen(writeSemanticMode(
                      path.absolute,
                      input.permissions === undefined ? input.mode : input.permissions.mode,
                    )),
                  )
                ),
              );
            }),
          ),
        permissions: (path) =>
          requireWindowsPath(path).pipe(
            Effect.flatMap((nativePath) =>
              Effect.tryPromise({
                try: () => lstat(nativePath.absolute),
                catch: (cause) => filesystemFailure("inspect Windows permissions", nativePath.absolute, cause),
              }).pipe(
                Effect.flatMap((metadata) =>
                  readSemanticMode(nativePath.absolute, metadata.isDirectory() ? 0o700 : 0o600)
                ),
                Effect.map((mode): FilePermissions => ({
                  mode,
                  executableByOwner: (mode & 0o100) !== 0,
                })),
              )
            ),
          ),
        snapshotPermissions: (path) =>
          requireWindowsPath(path).pipe(
            Effect.flatMap((nativePath) =>
              Effect.tryPromise({
                try: () => lstat(nativePath.absolute),
                catch: (cause) => filesystemFailure("inspect Windows permissions", nativePath.absolute, cause),
              }).pipe(
                Effect.flatMap((metadata) =>
                  readSemanticMode(nativePath.absolute, metadata.isDirectory() ? 0o700 : 0o600)
                ),
                Effect.map((mode) => ({ platform: "windows" as const, mode })),
              )
            ),
          ),
        findExecutable: (query) => {
          if (
            query.name.length === 0
            || /[\\/\0]/u.test(query.name)
          ) {
            return Effect.fail(new ExecutableNotFoundError({ executable: query.name, searched: [] }));
          }
          const names = win32.extname(query.name).length > 0
            ? [query.name]
            : (environmentValue(environment, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
              .split(";")
              .map((extension) => `${query.name}${extension.toLowerCase()}`);
          const directories = [
            ...installDestinationDirectories({
              platform: "windows",
              home,
              environment: (name) => environmentValue(environment, name),
              methods: query.installMethods ?? [],
              runtimeExecutable: process.execPath,
            }).map(windowsPath),
            ...(query.searchPath
              ?? (environmentValue(environment, "PATH") ?? "")
                .split(";")
                .filter((entry) => entry.length > 0)
                .map(windowsPath)),
          ];
          const search = (candidates: ReadonlyArray<MachinePath>) => Effect.gen(function*() {
            for (const directory of candidates) {
              yield* requireWindowsPath(directory);
              for (const name of names) {
                const candidate = win32.join(directory.absolute, name);
                const available = yield* Effect.promise(() =>
                  access(candidate).then(() => true).catch(() => false)
                );
                if (available) {
                  return { name: query.name, path: windowsPath(candidate) };
                }
              }
            }
            return undefined;
          });
          return Effect.gen(function*() {
            const found = yield* search(directories);
            if (found !== undefined) return found;
            const searched = new Set(directories.map((directory) => directory.absolute.toLowerCase()));
            const consultSaved = query.searchPath === undefined && query.includeSavedPath === true;
            const persisted = !consultSaved ? [] : (yield* readPersistedPath())
              .split(";")
              .filter((entry) => entry.length > 0 && win32.isAbsolute(entry) && !searched.has(entry.toLowerCase()))
              .map(windowsPath);
            const late = yield* search(persisted);
            if (late !== undefined) return late;
            return yield* new ExecutableNotFoundError({
              executable: query.name,
              searched: [...new Set([...directories, ...persisted].map((directory) => directory.absolute))],
            });
          });
        },
        runProcess: (invocation) =>
          Effect.all({
            executable: requireWindowsPath(invocation.executable),
            workingDirectory: invocation.workingDirectory === undefined
              ? Effect.succeed(undefined)
              : requireWindowsPath(invocation.workingDirectory),
          }).pipe(
            Effect.flatMap(({ executable, workingDirectory }) =>
              machine.runProcess({ ...invocation, executable, workingDirectory })
            ),
          ),
        digestFile: (input) =>
          requireWindowsPath(input.path).pipe(
            Effect.flatMap((path) => machine.digestFile({ ...input, path })),
          ),
        credentialCapability: credentials.capability,
        storeCredential: credentials.store,
        loadCredential: credentials.load,
        removeCredential: credentials.remove,
        renderSchedulerJob: (job) => renderTaskSchedulerJob(job, scheduleLauncher),
        inspectSchedulerJob: scheduler.inspect,
        snapshotSchedulerJob: scheduler.snapshot,
        installSchedulerJob: scheduler.install,
        startSchedulerJob: scheduler.start,
        removeSchedulerJob: scheduler.remove,
        restoreSchedulerJob: scheduler.restore,
      });
    }).pipe(Effect.provide(base)),
  );
};
