import { useCallback, useEffect, useRef } from "react";
import { Schema } from "effect";
import { GuiOperationTicket } from "../../../../src/gui/contract/operations";
import { GuiUpdateCheck, GuiUpdateProgress, GuiUpdateStatus } from "../../../../src/gui/contract/administration";
import { GuiRequestError, type WorkspaceBackend } from "../../gui-client";
import { TransitionError, useStateMachine } from "../../lib/state-machine";

type Status = typeof GuiUpdateStatus.Type;
type Check = typeof GuiUpdateCheck.Type;
type Progress = typeof GuiUpdateProgress.Type;
export interface InstalledUpdate { version: string; detail: string }
export type UpdateLifecycle =
  | { kind: "unloaded" }
  | { kind: "loading"; status: Status | null }
  | { kind: "ready"; status: Status; checked: Check | null }
  | { kind: "changing"; status: Status; action: "check" | "apply" }
  | { kind: "applying"; status: Status; ticket: string; progress: Progress | null }
  | { kind: "observation-lost"; status: Status; ticket: string; lastProgress: Progress | null; error: GuiRequestError }
  | { kind: "failed"; status: Status | null; error: GuiRequestError }
  | { kind: "installed"; status: Status; checked: Check };
export type UpdateEvent =
  | { kind: "load" }
  | { kind: "status"; status: Status }
  | { kind: "start"; action: "check" | "apply" }
  | { kind: "ticket"; ticket: string }
  | { kind: "progress"; progress: Progress }
  | { kind: "checked"; checked: Check }
  | { kind: "resume" }
  | { kind: "failed"; error: GuiRequestError; terminal?: boolean };

export function transitionUpdate(state: UpdateLifecycle, event: UpdateEvent): UpdateLifecycle {
  const status = "status" in state ? state.status : null;
  switch (event.kind) {
    case "load":
      if (["unloaded", "ready", "failed"].includes(state.kind)) return { kind: "loading", status };
      break;
    case "status":
      if (state.kind === "loading") return { kind: "ready", status: event.status, checked: null };
      break;
    case "start":
      if (status && (state.kind === "ready" || state.kind === "failed")) {
        if (!status.supported) break;
        return { kind: "changing", status, action: event.action };
      }
      break;
    case "ticket":
      if (state.kind === "changing" && state.action === "apply") {
        return { kind: "applying", status: state.status, ticket: event.ticket, progress: null };
      }
      break;
    case "progress":
      if (state.kind === "applying") return { ...state, progress: event.progress };
      break;
    case "checked":
      if ((state.kind === "changing" && state.action === "check") || state.kind === "applying") {
        return event.checked.status === "updated"
          ? { kind: "installed", status: state.status, checked: event.checked }
          : { kind: "ready", status: state.status, checked: event.checked };
      }
      break;
    case "resume":
      if (state.kind === "observation-lost") {
        return { kind: "applying", status: state.status, ticket: state.ticket, progress: state.lastProgress };
      }
      break;
    case "failed":
      if (state.kind === "applying" && !event.terminal) {
        return { kind: "observation-lost", status: state.status, ticket: state.ticket, lastProgress: state.progress, error: event.error };
      }
      if (["loading", "changing", "applying"].includes(state.kind)) {
        return { kind: "failed", status, error: event.error };
      }
      break;
  }
  throw new TransitionError("Update", state.kind, event.kind);
}

const requestError = (cause: unknown) =>
  cause instanceof GuiRequestError
    ? cause
    : new GuiRequestError({ category: "internal", exitCode: 1, message: cause instanceof Error ? cause.message : "The update request failed." });

export function useLiveUpdate(
  backend: WorkspaceBackend,
  enabled: boolean,
  onInstalled: (result: InstalledUpdate) => void,
) {
  const flow = useStateMachine<UpdateLifecycle, UpdateEvent>({ kind: "unloaded" }, transitionUpdate);
  const sendFlow = flow.send;
  const controller = useRef<AbortController | null>(null);
  const loaded = useRef(false);
  const run = useCallback(async (action: (signal: AbortSignal) => Promise<void>) => {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    try {
      await action(request.signal);
    } catch (cause) {
      if (!request.signal.aborted) sendFlow({ kind: "failed", error: requestError(cause) });
    } finally {
      if (controller.current === request) controller.current = null;
    }
  }, [sendFlow]);
  const reload = useCallback(() => {
    loaded.current = true;
    sendFlow({ kind: "load" });
    void run(async (signal) => {
      sendFlow({ kind: "status", status: await backend.request("/api/update", GuiUpdateStatus, signal) });
    });
  }, [backend, run, sendFlow]);
  useEffect(() => {
    if (enabled && !loaded.current) reload();
  }, [enabled, reload]);
  useEffect(() => () => {
    controller.current?.abort();
    controller.current = null;
  }, []);
  const observe = async (ticket: string, signal: AbortSignal) => {
    for (;;) {
      const operation = await backend.operation(ticket, signal);
      if (operation.journal !== null) {
        const progress = Schema.decodeUnknownOption(GuiUpdateProgress)(operation.journal);
        if (progress._tag === "Some") sendFlow({ kind: "progress", progress: progress.value });
      }
      if (operation.state === "failed") {
        sendFlow({
          kind: "failed",
          terminal: true,
          error: new GuiRequestError(operation.failure ?? { category: "internal", exitCode: 1, message: "The update failed without a diagnostic." }),
        });
        return;
      }
      if (operation.state === "succeeded") {
        const checked = Schema.decodeUnknownSync(GuiUpdateCheck)(operation.result);
        sendFlow({ kind: "checked", checked });
        if (checked.status === "updated") onInstalled({ version: checked.candidate, detail: checked.detail });
        return;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
      signal.throwIfAborted();
    }
  };
  const change = (action: "check" | "apply") => {
    sendFlow({ kind: "start", action });
    void run(async (signal) => {
      const path = `/api/update/${action}`;
      if (action === "apply") {
        const ticket = await backend.request(path, GuiOperationTicket, signal, { method: "POST", body: {} });
        sendFlow({ kind: "ticket", ticket: ticket.id });
        await observe(ticket.id, signal);
      } else {
        sendFlow({ kind: "checked", checked: await backend.request(path, GuiUpdateCheck, signal, { method: "POST", body: {} }) });
      }
    });
  };
  const state = flow.state;
  return {
    lifecycle: state,
    data: "status" in state ? state.status : null,
    checked: "checked" in state ? state.checked : null,
    loading: state.kind === "loading" || (enabled && state.kind === "unloaded"),
    busy: ["loading", "changing", "applying"].includes(state.kind),
    error: "error" in state ? state.error : null,
    checking: state.kind === "changing" && state.action === "check",
    progress: state.kind === "applying" ? state.progress : null,
    reload,
    check: () => change("check"),
    apply: () => change("apply"),
    resume: () => {
      const next = sendFlow({ kind: "resume" });
      if (next.kind === "applying") void run((signal) => observe(next.ticket, signal));
    },
  };
}
