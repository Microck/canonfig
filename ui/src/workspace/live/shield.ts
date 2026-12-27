import { useState } from "react";
import { Schema } from "effect";
import { GuiShield } from "../../../../src/gui/contract/shield";
import type { GuiSession, WorkspaceBackend } from "../../gui-client";
import type { ShieldSlice } from "../workspace-types";
import { resourceState, useLiveActions, useLiveResource } from "./resource";

/** /api/shield for the page; every change is one POST, after which, done or refused, the session reloads the page's reads. */
export function useLiveShield(backend: WorkspaceBackend, session: GuiSession, reload: () => void): ShieldSlice {
  const shield = useLiveResource(backend, "/api/shield", GuiShield, session.role !== "unconfigured");
  const [archiveDirectory, setArchiveDirectory] = useState<string | null>(null);
  const actions = useLiveActions(backend, reload);
  return {
    archiveDirectory, data: shield.data, state: resourceState([shield]), action: actions.state,
    run: async (request) => {
      const done = await actions.run(async (signal) => {
        const response = await backend.request("/api/shield", Schema.Json, signal, { method: "POST", body: request });
        if (request.action === "archive") setArchiveDirectory(Schema.decodeUnknownSync(Schema.Struct({ directory: Schema.String }))(response).directory);
      });
      // A refusal often means this page is out of date, such as a change a sync has updated since. Read it again.
      if (!done) reload();
      return done;
    },
  };
}
