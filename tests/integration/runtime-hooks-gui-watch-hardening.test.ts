import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { connect, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Deferred, Effect, Fiber, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { evaluateCli } from "../../src/cli/cli.ts";
import { helpOrVersion } from "../../src/cli/help.ts";
import { GuiOperation } from "../../src/gui/contract.ts";
import type { WatchPass } from "../../src/gui/contract/synchronization.ts";
import { makeGuiOperations } from "../../src/gui/operations.ts";
import { hookRegistryJson, hookRunnerSource, openCodePluginSource, piPluginSource } from "../../src/projection/templates/runtime.ts";
import { parseReportIssueArguments } from "../../src/runtime/command-routing.ts";
import { watchFolder } from "../../src/runtime/watch.ts";

const entry = resolve(import.meta.dirname, "../../src/runtime/main.ts");

const rawHttpExchange = (port: number, payload: string): Promise<string> =>
  new Promise((accept, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { response += chunk; });
    socket.on("end", () => accept(response));
    socket.on("error", reject);
    socket.on("connect", () => { socket.write(payload); });
  });

describe("runtime hooks, GUI, watch loop, and CLI hardening", () => {
  it("reports non-empty denial, timeout, and spawn failure reasons in hookRunnerSource when stderr is empty", () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-hook-runner-"));
    try {
      const registryPath = join(root, "hooks.json");
      const runnerPath = join(root, "runner.mjs");
      const slowScript = join(root, "slow.mjs");
      const denyScript = join(root, "deny.mjs");
      writeFileSync(slowScript, "setTimeout(() => {}, 5000);\n");
      writeFileSync(denyScript, "process.exit(2);\n");

      const registry = hookRegistryJson([
        { id: "missing-bin", event: "before_tool", run: [join(root, "no-such-binary")], onFailure: "block", timeoutMs: 2000 },
        { id: "timeout-bin", event: "before_tool", run: [process.execPath, slowScript], onFailure: "block", timeoutMs: 100 },
        { id: "silent-deny", event: "before_tool", run: [process.execPath, denyScript], onFailure: "block", timeoutMs: 2000 },
      ]);
      writeFileSync(registryPath, registry);
      writeFileSync(runnerPath, hookRunnerSource("hooks.json"));
      chmodSync(runnerPath, 0o700);

      const missing = spawnSync(process.execPath, [runnerPath, "--target", "claude-code", "--event", "before_tool", "--hook", "missing-bin"], {
        input: "{}",
        encoding: "utf8",
      });
      expect(missing.status).toBe(2);
      expect(missing.stderr.trim().length).toBeGreaterThan(0);

      const timedOut = spawnSync(process.execPath, [runnerPath, "--target", "claude-code", "--event", "before_tool", "--hook", "timeout-bin"], {
        input: "{}",
        encoding: "utf8",
      });
      expect(timedOut.status).toBe(2);
      expect(timedOut.stderr.trim().length).toBeGreaterThan(0);

      const silentDeny = spawnSync(process.execPath, [runnerPath, "--target", "claude-code", "--event", "before_tool", "--hook", "silent-deny"], {
        input: "{}",
        encoding: "utf8",
      });
      expect(silentDeny.status).toBe(2);
      expect(silentDeny.stderr.trim()).toBe("Canonfig hook silent-deny failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves queued pendingAdvice in generated Pi plugin across custom before_agent_start events", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-pi-plugin-"));
    try {
      const registryPath = join(root, "hooks.json");
      const runnerPath = join(root, "runner.mjs");
      const adviceScript = join(root, "advice.mjs");
      const pluginPath = join(root, "pi-plugin.mjs");
      writeFileSync(adviceScript, 'console.log(JSON.stringify({ additionalContext: "remember-this" }));\n');

      const hook = {
        id: "prompt-advice",
        event: "prompt_submit" as const,
        run: [process.execPath, adviceScript],
        onFailure: "warn" as const,
        timeoutMs: 2000,
      };
      writeFileSync(registryPath, hookRegistryJson([hook]));
      writeFileSync(runnerPath, hookRunnerSource("hooks.json"));
      chmodSync(runnerPath, 0o700);

      const source = piPluginSource("pi", runnerPath, [{ native: "before_agent_start", hook }])
        .replace(/^import type .*\n/mu, "")
        .replace("canonfig(pi: ExtensionAPI)", "canonfig(pi)");
      writeFileSync(pluginPath, source);

      type PiHandler = (event: Record<string, string>, ctx?: { isIdle: () => boolean; ui: { notify: () => void } }) => Promise<object | undefined>;
      const mod = await import(pathToFileURL(pluginPath).href);
      const handlers = new Map<string, PiHandler>();
      mod.default({
        on: (name: string, fn: PiHandler) => {
          handlers.set(name, fn);
        },
      });

      const onInput = handlers.get("input")!;
      const onBeforeAgentStart = handlers.get("before_agent_start")!;
      await onInput({ text: "hello", source: "user" }, { isIdle: () => true, ui: { notify: () => undefined } });

      const customResult = await onBeforeAgentStart({ messageType: "custom" });
      expect(customResult).toBeUndefined();

      const realResult = await onBeforeAgentStart({ messageType: "user" });
      expect(realResult).toEqual({
        message: { customType: "canonfig", content: "remember-this", display: false },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("omits literal undefined prefix in generated OpenCode v1 / Kilo tool.execute.after plugin", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-opencode-plugin-"));
    try {
      const registryPath = join(root, "hooks.json");
      const runnerPath = join(root, "runner.mjs");
      const adviceScript = join(root, "advice.mjs");
      const pluginPath = join(root, "opencode-plugin.mjs");
      writeFileSync(adviceScript, 'console.log(JSON.stringify({ additionalContext: "tool-note" }));\n');

      const hook = {
        id: "after-tool-advice",
        event: "after_tool" as const,
        run: [process.execPath, adviceScript],
        onFailure: "warn" as const,
        timeoutMs: 2000,
      };
      writeFileSync(registryPath, hookRegistryJson([hook]));
      writeFileSync(runnerPath, hookRunnerSource("hooks.json"));
      chmodSync(runnerPath, 0o700);

      writeFileSync(pluginPath, openCodePluginSource("opencode", runnerPath, [{ native: "tool.execute.after", hook }]));
      const mod = await import(pathToFileURL(pluginPath).href);
      const plugin = await mod.CanonfigPlugin();
      const handler = plugin["tool.execute.after"];

      interface ToolOutput { output?: string | undefined }
      const undefinedOut: ToolOutput = { output: undefined };
      await handler({ tool: "bash" }, undefinedOut);
      expect(undefinedOut.output).toBe("tool-note");

      const emptyOut: ToolOutput = { output: "" };
      await handler({ tool: "bash" }, emptyOut);
      expect(emptyOut.output).toBe("tool-note");

      const existingOut: ToolOutput = { output: "result-line" };
      await handler({ tool: "bash" }, existingOut);
      expect(existingOut.output).toBe("result-line\n\ntool-note");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never pairs terminal operation status with a stale journal on concurrent poll/finish", async () => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const manager = yield* makeGuiOperations();
        const releaseFinish = yield* Deferred.make<void>();
        const firstJournalStarted = yield* Deferred.make<void>();
        const releaseFirstJournal = yield* Deferred.make<void>();
        let journalStep = "running";
        let journalCalls = 0;
        let delivered = false;

        const ticket = yield* manager.start(
          Deferred.await(releaseFinish).pipe(
            Effect.andThen(Effect.sync(() => {
              journalStep = "finished";
              return { ok: true };
            })),
          ),
          () => Effect.gen(function*() {
            const call = ++journalCalls;
            const observed = journalStep;
            if (call === 1) {
              yield* Deferred.succeed(firstJournalStarted, undefined);
              yield* Deferred.await(releaseFirstJournal);
            }
            return { step: observed };
          }),
          () => { delivered = true; },
        );

        const incoming = new IncomingMessage(new Socket());
        const url = new URL(`http://127.0.0.1/api/operations/${ticket.id}`);
        const pollFiber = yield* manager.route.handle(incoming, url).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(GuiOperation)),
          Effect.forkChild,
        );

        // Wait until the poll is suspended inside the first (pre-completion) journal read.
        yield* Deferred.await(firstJournalStarted);
        // Complete the operation while the poll is mid-await so snapshot becomes succeeded.
        yield* Deferred.succeed(releaseFinish, undefined);
        // Yield once so the background operation fiber finishes and updates entry.snapshot.
        while (manager.running()) {
          yield* Effect.yieldNow;
        }
        // Now release the stale first journal read.
        yield* Deferred.succeed(releaseFirstJournal, undefined);

        const polled = yield* Fiber.join(pollFiber);
        expect(polled.state).toBe("succeeded");
        expect(polled.journal).toEqual({ step: "finished" });
        expect(journalCalls).toBe(2);
        expect(delivered).toBe(false);
        manager.route.afterResponse?.(polled);
        expect(delivered).toBe(true);
      }).pipe(Effect.scoped),
    );
  });

  it("keeps the 500ms quiet timer intact when a fresh edit arrives during a conflict-or-drift watch pass", async () => {
    const folder = mkdtempSync(join(tmpdir(), "canonfig-watch-conflict-"));
    const abort = new AbortController();
    try {
      const pass1Started = Promise.withResolvers<void>();
      const releasePass1 = Promise.withResolvers<void>();
      const pass2Started = Promise.withResolvers<number>();
      let count = 0;
      const startedAt: Array<number> = [];

      const running = watchFolder(
        folder,
        async (): Promise<WatchPass> => {
          count += 1;
          startedAt.push(Date.now());
          if (count === 1) {
            pass1Started.resolve();
            await releasePass1.promise;
            return { at: new Date().toISOString(), outcome: "failed", category: "conflict-or-drift", message: "locked" };
          }
          if (count === 2) {
            pass2Started.resolve(Date.now());
          }
          return { at: new Date().toISOString(), outcome: "applied", message: "ok" };
        },
        () => undefined,
        abort.signal,
        150,
      );

      try {
        await pass1Started.promise;
        // Write a real edit into the watched folder while pass 1 is in flight.
        writeFileSync(join(folder, "AGENTS.md"), "# fresh edit\n");
        const finishedAt = Date.now();
        // Let pass 1 finish with conflict-or-drift BEFORE the 150ms quiet timer fires.
        releasePass1.resolve();
        const pass2At = await pass2Started.promise;
        // Must run promptly on the ~150ms quiet timer, nowhere near the 10,000ms conflictRetry timer.
        expect(pass2At - finishedAt).toBeLessThan(3_000);
      } finally {
        abort.abort();
        await running;
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("returns HTTP 400/404 instead of 500 on malformed request URLs, NUL paths, and ENOTDIR static assets in GUI server", async () => {
    const home = mkdtempSync(join(tmpdir(), "canonfig-gui-http-"));
    const child = spawn(process.execPath, ["--import", "tsx", entry, "ui", "--no-open"], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".state"),
        XDG_DATA_HOME: join(home, "credentials"),
        CANONFIG_LOG: "off",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const ready = Promise.withResolvers<string>();
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+/u);
        if (match) ready.resolve(match[0]);
      });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once("exit", (code) => ready.reject(new Error(`GUI exited ${code}: ${stderr}`)));

      const signInUrl = new URL(await ready.promise);
      const port = Number(signInUrl.port);
      const host = signInUrl.host;

      const signIn = await fetch(signInUrl, { redirect: "manual" });
      expect(signIn.status).toBe(303);
      const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(cookie).toContain("canonfig_session_");

      // 1. Malformed URL (invalid IPv6 bracket in request-target) -> 400 (never 500)
      const badUrl = await rawHttpExchange(
        port,
        `GET http://[::1 HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
      );
      expect(badUrl.split("\r\n")[0]).toMatch(/^HTTP\/1\.1 400 /u);

      // 2. NUL byte in decoded pathname -> 400 (never 500)
      const nulResp = await fetch(`http://${host}/foo%00.js`, { headers: { Cookie: cookie } });
      expect(nulResp.status).toBe(400);

      // 3. ENOTDIR static asset lookup -> 404 (never 500)
      const enotdirResp = await fetch(`http://${host}/index.html/sub.js`, { headers: { Cookie: cookie } });
      expect(enotdirResp.status).toBe(404);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) resolveExit();
        else child.once("exit", () => resolveExit());
      });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not let global CLI flags hijack literal operands of --argument or --ssh-argument", () => {
    const customArgs = [
      "agent", "harness", "custom",
      "--executable", "/usr/bin/env",
      "--argument", "--help",
      "--argument", "-V",
      "--argument", "--json",
      "--argument", "--",
      "--argument", "--no-input",
      "--argument", "--argument",
      "--json",
    ];
    expect(helpOrVersion(customArgs)).toBeUndefined();
    const customOutcome = evaluateCli(customArgs);
    expect(customOutcome._tag).toBe("Command");
    if (customOutcome._tag === "Command") {
      expect(customOutcome.format).toBe("json");
      expect(customOutcome.command._tag).toBe("AgentHarnessSet");
      if (customOutcome.command._tag === "AgentHarnessSet") {
        expect(customOutcome.command.configuration.arguments).toEqual([
          "--help", "-V", "--json", "--", "--no-input", "--argument",
        ]);
      }
    }

    const sshArgs = [
      "tunnel", "configure",
      "--invitation", "/tmp/inv.json",
      "--ssh-host", "example.com",
      "--ssh-user", "alice",
      "--ssh-host-key-file", "/tmp/key.pub",
      "--ssh-argument", "-V",
      "--ssh-argument", "--help",
      "--ssh-argument", "--json",
      "--ssh-argument", "--",
      "--ssh-argument", "--no-input",
    ];
    expect(helpOrVersion(sshArgs)).toBeUndefined();
    const sshOutcome = evaluateCli(sshArgs);
    expect(sshOutcome._tag).toBe("Command");
    if (sshOutcome._tag === "Command") {
      expect(sshOutcome.format).toBe("human");
      expect(sshOutcome.command._tag).toBe("TunnelConfigure");
      if (sshOutcome.command._tag === "TunnelConfigure") {
        expect(sshOutcome.command.sshArguments).toEqual([
          "-V", "--help", "--json", "--", "--no-input",
        ]);
      }
    }
  });

  it("accepts --revision before --account in parseReportIssueArguments and rejects duplicates", () => {
    const rev = "12345678-1234-1234-1234-1234567890ab";
    expect(parseReportIssueArguments([
      "report-issue", "automatic", "enable", "--revision", rev, "--account", "42",
    ])).toEqual({ kind: "enable", accountId: "42", revision: rev });
    expect(parseReportIssueArguments([
      "report-issue", "automatic", "enable", "--account", "42", "--revision", "absent",
    ])).toEqual({ kind: "enable", accountId: "42", revision: "absent" });
    expect(parseReportIssueArguments([
      "report-issue", "automatic", "enable", "--account", "42", "--account", "99",
    ])).toBeUndefined();
    expect(parseReportIssueArguments([
      "report-issue", "automatic", "enable", "--revision", "absent", "--revision", "absent",
    ])).toBeUndefined();
  });
});
