import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer as createPortListener } from "node:net";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { createGuiUpdateFixture, previous, type GuiUpdateFixture } from "../gui/update-fixture.ts";
import { GuiOperation, GuiOperationTicket } from "../../src/gui/contract/operations.ts";
import { GuiUpdateCheck, GuiUpdateProgress, GuiUpdateStatus } from "../../src/gui/contract/administration.ts";
import { parseVersion } from "../../src/runtime/update/core.ts";

const machines: GuiUpdateFixture[] = [];
const children = new Set<ChildProcess>();

interface GuiServer {
  readonly child: ChildProcess;
  readonly origin: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly api: (path: string, body?: Schema.Json) => Promise<{ status: number; body: unknown }>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function fixture(releases?: readonly string[]) {
  const machine = await createGuiUpdateFixture({ holdDownload: true, releases });
  machines.push(machine);
  return machine;
}

async function stop(child: ChildProcess, signal: "SIGINT" | "SIGTERM" | "SIGKILL" = "SIGTERM") {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill(signal);
    const [code, receivedSignal] = await exited;
    if (process.platform === "win32" || signal === "SIGKILL") {
      expect(receivedSignal).toBe(signal);
      expect(code).toBeNull();
    } else {
      expect(receivedSignal).toBeNull();
      expect(code).toBe(signal === "SIGINT" ? 130 : 143);
    }
  }
  children.delete(child);
}

afterEach(async () => {
  for (const machine of machines) machine.allowDownload();
  for (const child of children) await stop(child);
  for (const machine of machines.splice(0)) await machine.cleanup();
});

async function start(machine: GuiUpdateFixture): Promise<GuiServer> {
  const child = spawn(machine.nodeExecutable, [machine.entry, "ui", "--no-open"], {
    env: machine.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  const ready = Promise.withResolvers<string>();
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    const launch = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+/u);
    if (launch) ready.resolve(launch[0]);
  });
  child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
  child.once("error", ready.reject);
  child.once("exit", (code, signal) => {
    exited.resolve({ code, signal });
    ready.reject(new Error(`GUI exited ${code}: ${errors}`));
  });
  const deadline = setTimeout(() => ready.reject(new Error(`GUI did not start: ${errors}`)), 30_000);
  try {
    const launch = await ready.promise;
    const origin = new URL(launch).origin;
    const exchange = await fetch(launch, { redirect: "manual" });
    expect(exchange.status).toBe(303);
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Missing GUI session cookie");
    const headers = {
      Cookie: cookie,
      Origin: origin,
      "Content-Type": "application/json",
      "x-canonfig-request": "browser",
    };
    const api = async (path: string, body?: Schema.Json) => {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const responseBody: unknown = await response.json();
      return { status: response.status, body: responseBody };
    };
    return { child, origin, headers, api, exited: exited.promise };
  } finally {
    clearTimeout(deadline);
  }
}

async function operation(server: GuiServer, id: string) {
  let completed: GuiOperation | undefined;
  await expect.poll(async () => {
    const response = await server.api(`/api/operations/${id}`);
    expect(response.status).toBe(200);
    completed = Schema.decodeUnknownSync(GuiOperation)(response.body);
    return completed.state;
  }, { timeout: 60_000, interval: 25 }).not.toBe("running");
  if (completed === undefined) throw new Error("Missing completed operation");
  return completed;
}

async function apply(server: GuiServer) {
  const response = await server.api("/api/update/apply", {});
  expect(response.status).toBe(202);
  return Schema.decodeUnknownSync(GuiOperationTicket)(response.body).id;
}

describe("GUI update with a disposable npm installation", () => {
  it("checks and activates a same-major minor without selecting the reported major before cleanly exiting and freeing its port", async () => {
    const [major, minor] = parseVersion(previous);
    const nextMinor = `${major}.${minor + 1}.2`;
    const newMajor = `${major + 1}.0.0`;
    const machine = await fixture([nextMinor, newMajor]);
    const server = await start(machine);

    const status = await server.api("/api/update");
    expect(status.status).toBe(200);
    expect(Schema.decodeUnknownSync(GuiUpdateStatus)(status.body)).toMatchObject({
      supported: true,
      pending: false,
      version: previous,
    });

    const checked = await server.api("/api/update/check", {});
    expect(checked.status).toBe(200);
    expect(Schema.decodeUnknownSync(GuiUpdateCheck)(checked.body)).toMatchObject({
      current: previous,
      candidate: nextMinor,
      status: "available",
      detail: expect.stringContaining(newMajor),
    });

    const ticket = await apply(server);
    await machine.downloadStarted;
    const running = await server.api(`/api/operations/${ticket}`);
    expect(running.status).toBe(200);
    const runningOperation = Schema.decodeUnknownSync(GuiOperation)(running.body);
    expect(runningOperation.state).toBe("running");
    expect(Schema.decodeUnknownSync(GuiUpdateProgress)(runningOperation.journal)).toMatchObject({
      phase: "staging",
      candidate: nextMinor,
    });
    expect((await server.api("/api/update/apply", {})).status).toBe(409);

    machine.allowDownload();
    await expect.poll(() => machine.version(), { timeout: 60_000, interval: 25 }).toBe(nextMinor);
    // Once activation commits, non-poll endpoints stay locked down even before the client polls the terminal result.
    const blockedAfterCommit = await server.api("/api/update");
    expect(blockedAfterCommit.status).toBe(409);
    const completed = await operation(server, ticket);
    expect(completed).toMatchObject({
      state: "succeeded",
      result: {
        current: previous,
        candidate: nextMinor,
        status: "updated",
        detail: expect.stringContaining(newMajor),
      },
    });
    expect(machine.version()).toBe(nextMinor);

    const { code, signal } = await server.exited;
    expect(signal).toBeNull();
    expect(code).toBe(0);
    children.delete(server.child);

    // Port must be freed after graceful exit.
    const port = Number(new URL(server.origin).port);
    const probe = createPortListener();
    probe.listen(port, "127.0.0.1");
    await once(probe, "listening");
    probe.close();
    await once(probe, "close");
  }, 120_000);
});
