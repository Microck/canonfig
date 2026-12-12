import { accessSync, constants as filesystemConstants, statSync } from "node:fs";
import { posix } from "node:path";
import { release } from "node:os";
import { win32 } from "node:path";

// Checked before PATH so a user's PATH cannot shadow a system tool. NixOS has
// no /usr/bin/systemctl; its system profile is /run/current-system/sw/bin.
const systemDirectories = ["/usr/bin", "/bin", "/run/current-system/sw/bin"];

const isExecutable = (candidate: string): boolean => {
  try {
    accessSync(candidate, filesystemConstants.X_OK);
    // A searchable directory also passes X_OK.
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

/**
 * Absolute path of a Linux system tool such as `systemctl`. Falls back to
 * `/usr/bin/<name>` when it is nowhere, so the spawn error names the tool.
 */
export const linuxSystemExecutable = (
  name: string,
  searchPath = "",
  executable: (candidate: string) => boolean = isExecutable,
): string =>
  [...new Set(
    [...systemDirectories, ...searchPath.split(":").filter(posix.isAbsolute)]
      .map((directory) => posix.join(directory, name)),
  )].find(executable) ?? posix.join("/usr/bin", name);


const windowsBuild = Number(release().split(".")[2]);
const windows10Arm64 = process.platform === "win32" && process.arch === "arm64"
  && windowsBuild >= 19000 && windowsBuild < 22000;

export const windowsPowerShellExecutable = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string => {
  if (environment.CANONFIG_POWERSHELL !== undefined) return environment.CANONFIG_POWERSHELL;
  if (windows10Arm64) {
    return win32.join(environment.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  }
  return win32.join(
    environment.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
};
