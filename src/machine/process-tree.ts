import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

/** Stops a child and its descendants: its process group on POSIX, `taskkill /T` on Windows. */
export const terminateProcessTree = (child: ChildProcess): void => {
  if (child.pid === undefined) {
    child.kill("SIGKILL");
    return;
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }

  const taskkill = spawn(
    join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
    ["/PID", String(child.pid), "/T", "/F"],
    { shell: false, stdio: "ignore", windowsHide: true },
  );
  const fallback = setTimeout(() => child.kill("SIGKILL"), 5_000);
  taskkill.once("error", () => {
    clearTimeout(fallback);
    child.kill("SIGKILL");
  });
  taskkill.once("close", () => {
    clearTimeout(fallback);
    child.kill("SIGKILL");
  });
};
