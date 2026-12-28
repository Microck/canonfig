import { describeSyncStats, SyncStats } from "../synchronization/sync-progress.ts";
import { shortHistoryId } from "../gui/contract/history.ts";
import { Schema } from "effect";

import { CliExitCode } from "./exit-codes.ts";
import { isList, objectOf, recordsOf, type NextStep, type PayloadRecord } from "./next-steps.ts";
import type { CliPayload } from "./source-commands.ts";

/**
 * Human-mode rendering. `--json` carries the complete, stable record; this
 * output answers "what happened, what is wrong, what next" in a few lines.
 * Known payloads get a purpose-built summary, and every summary also outlines
 * fields it does not recognize, so a field added later is never silently
 * hidden from a person who did not ask for JSON.
 */

const textOf = (value: CliPayload | undefined): string | undefined =>
  Schema.is(Schema.String)(value)
    ? value
    : Schema.is(Schema.Number)(value) || Schema.is(Schema.Boolean)(value)
    ? String(value)
    : undefined;

/** Machine fields that only make sense to a program; `--json` keeps them. */
const machineOnlyKeys: ReadonlyArray<string> = ["canonicalBytes", "encoded", "signature"];

const maximumListItems = 25;
const maximumDepth = 4;
const maximumTextLength = 240;

interface Outline {
  readonly lines: Array<string>;
  elided: boolean;
}

const clip = (text: string, outline: Outline): string => {
  if (text.length <= maximumTextLength) return text;
  outline.elided = true;
  return `${text.slice(0, maximumTextLength)}…`;
};

const scalarText = (value: CliPayload | undefined): string | undefined =>
  value === null ? "none" : textOf(value);

const pushText = (outline: Outline, pad: string, label: string, text: string): void => {
  const [first = "", ...continuation] = text.split("\n");
  outline.lines.push(`${pad}${label}${clip(first, outline)}`);
  for (const line of continuation) outline.lines.push(`${pad}  ${clip(line, outline)}`);
};

const outlineValue = (
  outline: Outline,
  pad: string,
  label: string,
  value: CliPayload | undefined,
  depth: number,
): void => {
  const scalar = scalarText(value);
  if (scalar !== undefined) {
    pushText(outline, pad, label, scalar);
    return;
  }
  if (isList(value)) {
    if (value.length === 0) {
      outline.lines.push(`${pad}${label}none`);
      return;
    }
    const scalars = value.map(scalarText);
    if (scalars.every((entry) => entry !== undefined)) {
      const joined = scalars.join(", ");
      if (joined.length <= 100 && !joined.includes("\n")) {
        outline.lines.push(`${pad}${label}${joined}`);
        return;
      }
    }
    if (label.length > 0) outline.lines.push(`${pad}${label.replace(/: $/u, "")} (${value.length}):`);
    const itemPad = label.length > 0 ? `${pad}  ` : pad;
    if (depth >= maximumDepth) {
      outline.elided = true;
      outline.lines.push(`${itemPad}…`);
      return;
    }
    for (const entry of value.slice(0, maximumListItems)) {
      const start = outline.lines.length;
      outlineValue(outline, `${itemPad}  `, "", entry, depth + 1);
      const first = outline.lines[start];
      if (first !== undefined) outline.lines[start] = `${itemPad}- ${first.slice(itemPad.length + 2)}`;
    }
    if (value.length > maximumListItems) {
      outline.elided = true;
      outline.lines.push(`${itemPad}… and ${value.length - maximumListItems} more`);
    }
    return;
  }
  const object = objectOf(value);
  if (object === undefined) return;
  const entries = Object.entries(object).filter(([key, entry]) =>
    entry !== undefined && !machineOnlyKeys.includes(key)
  );
  if (label.length > 0) outline.lines.push(`${pad}${label.replace(/: $/u, ":")}`);
  if (depth >= maximumDepth) {
    outline.elided = true;
    outline.lines.push(`${pad}  …`);
    return;
  }
  const inner = label.length > 0 ? `${pad}  ` : pad;
  for (const [key, entry] of entries) outlineValue(outline, inner, `${key}: `, entry, depth + 1);
};

const newOutline = (): Outline => ({ lines: [], elided: false });

/** Outline the fields of `value` that a summary did not already present. */
const outlineRest = (
  outline: Outline,
  value: PayloadRecord,
  presented: ReadonlyArray<string>,
  pad = "",
): void => {
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || presented.includes(key) || machineOnlyKeys.includes(key)) continue;
    outlineValue(outline, pad, `${key}: `, entry, 1);
  }
};

const column = (text: string | undefined, width: number): string =>
  (text ?? "").padEnd(width);

// ── doctor ────────────────────────────────────────────────────────────────

const summarizeDoctor = (data: PayloadRecord, outline: Outline): boolean => {
  if (data.schema !== "canonfig.doctor/v1" || !isList(data.probes)) return false;
  const probes = recordsOf(data.probes);
  outline.lines.push(`overall: ${textOf(data.status) ?? "unknown"}`);
  for (const probe of probes) {
    const status = textOf(probe.status);
    outline.lines.push(
      `  ${column(status, 8)} ${column(textOf(probe.name), 17)} ${textOf(probe.message) ?? ""}`.trimEnd(),
    );
    if (status !== "pass" && objectOf(probe.details) !== undefined) {
      outlineValue(outline, "           ", "", probe.details, 2);
    }
    outlineRest(outline, probe, ["status", "name", "message", "details"], "           ");
  }
  outlineRest(outline, data, ["schema", "status", "probes", "noInput", "timeoutMilliseconds"]);
  return true;
};

// ── status ────────────────────────────────────────────────────────────────

const lifecycleOrder = ["discovered", "enrolled", "selected", "reachable", "converged"];
const receiptOrder = ["published", "applied", "independentlyVerified", "clientLoaded", "scheduled"];

const summarizeStatusLifecycle = (
  lifecycle: PayloadRecord | undefined,
  roleName: string,
  outline: Outline,
): void => {
  if (lifecycle === undefined) return;
  const enrolled = objectOf(lifecycle.enrolled)?.reached === true;
  if (roleName === "source" && !enrolled) {
    outline.lines.push(
      "follower lifecycle: not applicable on the Source Machine",
      "  (run 'canonfig status --follower <id>' for one follower's enrollment; each follower reports its own convergence)",
    );
    return;
  }
  outline.lines.push("lifecycle:");
  const keys = [
    ...lifecycleOrder.filter((key) => key in lifecycle),
    ...Object.keys(lifecycle).filter((key) => !lifecycleOrder.includes(key)),
  ];
  for (const key of keys) {
    const stage = objectOf(lifecycle[key]);
    if (stage === undefined) continue;
    outline.lines.push(`  [${stage.reached === true ? "x" : " "}] ${column(key, 11)} ${textOf(stage.detail) ?? ""}`.trimEnd());
    outlineRest(outline, stage, ["reached", "detail"], "      ");
  }
};

const summarizeCompletionReceipt = (receipt: PayloadRecord | undefined, outline: Outline): void => {
  if (receipt === undefined) return;
  const revision = textOf(receipt.revision);
  outline.lines.push(`completion receipt${revision === undefined ? "" : ` for ${revision}`}:`);
  for (const key of receiptOrder) {
    const entry = objectOf(receipt[key]);
    if (entry === undefined) continue;
    outline.lines.push(`  ${column(key, 21)} ${column(textOf(entry.status), 13)} ${textOf(entry.detail) ?? ""}`.trimEnd());
    outlineRest(outline, entry, ["status", "detail"], "      ");
  }
  const secondRun = textOf(receipt.secondRunNoOp);
  if (secondRun !== undefined) outline.lines.push(`  second run no-op: ${secondRun}`);
  const build = objectOf(receipt.build);
  if (build !== undefined) {
    outline.lines.push(
      `  build: ${textOf(build.packageVersion) ?? "unknown"} (${textOf(build.identity) ?? "unknown"}, state format ${textOf(build.stateFormat) ?? "unknown"})`,
    );
  }
  outlineRest(
    outline,
    receipt,
    [...receiptOrder, "revision", "secondRunNoOp", "build"],
    "  ",
  );
};

const summarizeStatus = (data: PayloadRecord, outline: Outline): boolean => {
  const role = objectOf(data.machineRole);
  if (role === undefined && objectOf(data.lifecycle) === undefined) return false;
  const roleName = textOf(role?.role) ?? "unknown";
  const follower = objectOf(data.follower);
  if (roleName === "follower") {
    const name = textOf(follower?.name);
    const id = textOf(follower?.id) ?? textOf(role?.follower);
    outline.lines.push(`role: follower${name === undefined ? "" : ` ${name}`}${id === undefined ? "" : ` (${id})`}`);
  } else {
    outline.lines.push(`role: ${roleName}`);
  }
  if (role !== undefined) {
    const sourceFingerprint = textOf(role.sourceFingerprint);
    const tlsFingerprint = textOf(role.tlsFingerprint);
    if (sourceFingerprint !== undefined) outline.lines.push(`source signing fingerprint: ${sourceFingerprint}`);
    if (tlsFingerprint !== undefined) outline.lines.push(`source TLS fingerprint: ${tlsFingerprint}`);
  }
  summarizeStatusLifecycle(objectOf(data.lifecycle), roleName, outline);
  summarizeCompletionReceipt(objectOf(data.completionReceipt), outline);
  const tunnel = objectOf(data.tunnel);
  if (tunnel !== undefined) {
    const detail = textOf(tunnel.detail);
    outline.lines.push(`tunnel: ${textOf(tunnel.mode) ?? "direct"}${detail === undefined ? "" : ` (${detail})`}`);
    outlineRest(outline, tunnel, ["configured", "mode", "detail"], "  ");
  }
  outlineRest(
    outline,
    data,
    ["machineRole", "follower", "lifecycle", "completionReceipt", "tunnel", "sourceIdentity"],
  );
  return true;
};

// ── sync ──────────────────────────────────────────────────────────────────

const actionTarget = (detail: PayloadRecord | undefined): string => {
  if (detail === undefined) return "";
  const target = textOf(detail.target) ?? textOf(detail.toolId) ?? "";
  const keys = isList(detail.keys) ? detail.keys.map(textOf).filter((key) => key !== undefined) : [];
  const removes = isList(detail.removes) ? detail.removes.map(textOf).filter((key) => key !== undefined) : [];
  return [
    target,
    keys.length > 0 ? `keys: ${keys.join(", ")}` : undefined,
    removes.length > 0 ? `removes: ${removes.join(", ")}` : undefined,
  ].filter((part) => part !== undefined && part.length > 0).join("  ");
};

/**
 * Consequences a plan discloses per action: retained keys (CF-22), and for a
 * human-action the blocking reason and what to do, which the resource column
 * alone does not say.
 */
const actionNotices = (detail: PayloadRecord | undefined): ReadonlyArray<string> => {
  if (detail === undefined) return [];
  const retains = isList(detail.retains) ? detail.retains.map(textOf).filter((key) => key !== undefined) : [];
  const notices = Object.entries(detail)
    .filter(([key]) => key.endsWith("Notice"))
    .map(([, value]) => textOf(value))
    .filter((notice) => notice !== undefined);
  const blocking = detail.kind === "human-action"
    ? [textOf(detail.reason), textOf(detail.instructions)].filter((text) => text !== undefined)
    : [];
  return [...(retains.length > 0 ? [`retains: ${retains.join(", ")}`] : []), ...notices, ...blocking];
};

const summarizeSyncHarnesses = (data: PayloadRecord, outline: Outline): void => {
  const harnesses = recordsOf(data.harnesses);
  if (harnesses.length > 0) {
    outline.lines.push("harnesses:");
    for (const harness of harnesses) {
      outline.lines.push(`  ${column(textOf(harness.harness), 14)} ${textOf(harness.root) ?? ""}`.trimEnd());
    }
  }
  if (isList(data.notInstalled) && data.notInstalled.length > 0) {
    outline.lines.push(`not installed (listed, not projected): ${data.notInstalled.map(textOf).join(", ")}`);
  }
  // Every takeover says whether it keeps a backup, so `no backup` is never silent.
  for (const takeover of recordsOf(data.takeovers)) {
    const surfaces = isList(takeover.surfaces) ? takeover.surfaces.map(textOf).join(", ") : "";
    outline.lines.push(`takeover: ${textOf(takeover.harness) ?? ""} (${textOf(takeover.root) ?? ""}): ${surfaces}; ${textOf(takeover.backup) ?? ""}`);
  }
  const snapshot = textOf(data.snapshot);
  if (snapshot !== undefined) outline.lines.push(`takeover snapshot: ${snapshot}`);
};

const summarizeSyncPlan = (plan: PayloadRecord | undefined, outline: Outline): void => {
  if (plan === undefined) return;
  const actions = recordsOf(plan.actions);
  if (actions.length === 0) {
    outline.lines.push("actions: none; the follower already matches this revision");
  } else {
    outline.lines.push(`actions (${actions.length}):`);
    for (const action of actions.slice(0, maximumListItems)) {
      const detail = objectOf(action.detail);
      outline.lines.push(
        `  ${column(textOf(action.kind), 16)} ${column(textOf(action.resource), 24)} ${actionTarget(detail)}`.trimEnd(),
      );
      // An adoption notice ends with the review command, so it is never shortened.
      for (const notice of actionNotices(detail)) {
        if (objectOf(detail?.textTransition)?.kind === "adopt-local") outline.lines.push(`      ${notice}`);
        else pushText(outline, "      ", "", notice);
      }
    }
    if (actions.length > maximumListItems) {
      outline.elided = true;
      outline.lines.push(`  … and ${actions.length - maximumListItems} more`);
    }
  }
  const tasks = plan.agentTasks;
  if (isList(tasks) && tasks.length > 0) outlineValue(outline, "", "agent tasks: ", tasks, 1);
  outlineRest(outline, plan, ["actions", "agentTasks", "digest", "follower", "requiredBlobs", "revision"], "  ");
};

const summarizeSyncFollowUps = (data: PayloadRecord, outline: Outline): void => {
  const adoptionReviews = recordsOf(data.adoptionReviews);
  if (adoptionReviews.length > 0) {
    outline.lines.push("private adoption reviews (may contain secrets; inspect locally, never share or upload):");
    for (const review of adoptionReviews) {
      outline.lines.push(`  ${textOf(review.resource) ?? ""}: ${textOf(review.path) ?? ""}`);
    }
    outline.lines.push("  Open each JSON file locally. Delete its adoption-review directory when finished.");
  }
  // Unshortened: a warning ends with the exact command that resolves it.
  const warnings = isList(data.warnings) ? data.warnings.map(textOf).filter((warning) => warning !== undefined) : [];
  if (warnings.length > 0) {
    outline.lines.push("warnings:");
    for (const warning of warnings) {
      const [first = "", ...rest] = warning.split("\n");
      outline.lines.push(`  - ${first}`, ...rest.map((line) => `    ${line}`));
    }
  }
  const clientSteps = recordsOf(data.clientSteps);
  if (clientSteps.length > 0) {
    outline.lines.push("still to do in each client (Canonfig cannot check this; clientLoaded stays not-verified):");
    for (const step of clientSteps) {
      outline.lines.push(`  - ${textOf(step.client) ?? "client"} ${textOf(step.target) ?? ""}: ${textOf(step.step) ?? ""}`);
    }
  }
};

const summarizeSync = (data: PayloadRecord, outline: Outline): boolean => {
  if (!("mode" in data) && !("plan" in data) && !("outcome" in data)) return false;
  const revision = textOf(data.revision);
  if (revision !== undefined) outline.lines.push(`revision: ${revision}`);
  const downloaded = textOf(data.downloadedBlobs);
  const reused = textOf(data.reusedBlobs);
  if (downloaded !== undefined || reused !== undefined) {
    outline.lines.push(`content: ${downloaded ?? "0"} blob(s) downloaded, ${reused ?? "0"} reused`);
  }
  const origin = objectOf(data.origin);
  if (origin !== undefined) {
    outline.lines.push(`folder: ${textOf(origin.folder) ?? ""} (digest ${textOf(origin.digest) ?? ""})`);
  }
  if (Schema.is(SyncStats)(data.syncStats)) outline.lines.push(describeSyncStats(data.syncStats));
  summarizeSyncHarnesses(data, outline);
  summarizeSyncPlan(objectOf(data.plan), outline);
  const outcome = objectOf(data.outcome);
  if (outcome !== undefined) {
    const reason = textOf(outcome.reason);
    outline.lines.push(`outcome: ${textOf(outcome.outcome) ?? "unknown"}${reason === undefined ? "" : ` — ${reason}`}`);
    const run = textOf(outcome.run);
    if (run !== undefined) outline.lines.push(`run: ${run}`);
    outlineRest(outline, outcome, ["outcome", "reason", "run"], "  ");
  }
  summarizeHistoryCapture(data, outline);
  const resolutions = data.agentResolutions;
  if (isList(resolutions) && resolutions.length > 0) {
    outlineValue(outline, "", "agent resolutions: ", resolutions, 1);
  }
  outlineRest(
    outline,
    data,
    ["mode", "noBackup", "revision", "history", "syncStats", "downloadedBlobs", "reusedBlobs", "plan", "outcome", "agentResolutions", "warnings", "clientSteps", "adoptionReviews", "origin", "harnesses", "notInstalled", "takeovers", "snapshot"],
  );
  summarizeSyncFollowUps(data, outline);
  return true;
};

// ── source publication and profiles ──────────────────────────────────────

const summarizeHistoryCapture = (data: PayloadRecord, outline: Outline): void => {
  const history = objectOf(data.history);
  if (history === undefined) return;
  if (Schema.is(Schema.String)(history.error)) {
    outline.lines.push(`history: ${history.error}`);
    return;
  }
  const committed = Schema.is(Schema.String)(history.commit) ? `committed ${history.commit}` : "";
  const push = objectOf(history.push);
  const suffix = push?.status === "pushed" ? `pushed to ${textOf(push.remote)}`
    : push?.status === "not-pushed" ? `not pushed (${textOf(push.reason)}); will retry on next ${"profileId" in data ? "publish" : "apply"}` : "";
  const status = [committed, suffix].filter(Boolean).join(", ");
  if (status !== "") outline.lines.push(`history: ${status}`);
};

const summarizeHistory = (data: PayloadRecord, outline: Outline): boolean => {
  if (Schema.is(Schema.Boolean)(data.enabled)) {
    const backlog = textOf(data.backlog);
    const status = data.enabled ? "enabled" : "disabled";
    outline.lines.push(backlog === undefined ? `history: ${status}`
      : `history: ${status}, ${textOf(data.remote) ?? "local only"}, backlog ${backlog}`);
    if (Schema.is(Schema.String)(data.lastPushError)) outline.lines.push(`last push: ${data.lastPushError}`);
    for (const entry of recordsOf(data.entries)) {
      outline.lines.push(`${shortHistoryId(textOf(entry.id) ?? "")}  ${textOf(entry.subject)}  ${textOf(entry.date)}  ${textOf(entry.author)}  ${entry.pushed === true ? "pushed" : "local"}`);
    }
    for (const warning of isList(data.warnings) ? data.warnings : []) outline.lines.push(`warning: ${textOf(warning)}`);
    return true;
  }
  if (Schema.is(Schema.String)(data.patch) && isList(data.names)) {
    outline.lines.push(...data.names.map(name => textOf(name) ?? ""), data.patch.trimEnd());
    return true;
  }
  if (objectOf(data.outcome) !== undefined) {
    const { backup, ...projected } = data;
    if (backup !== undefined) outline.lines.push(`Takeover Snapshot: ${textOf(backup)}`);
    const revision = objectOf(data.revision);
    if (revision !== undefined) return summarizeRevision(revision, outline);
    return summarizeSync(projected, outline);
  }
  return false;
};

const summarizeRevision = (data: PayloadRecord, outline: Outline): boolean => {
  if (!("profileId" in data) || !("sequence" in data) || !isList(data.resources)) return false;
  outline.lines.push(
    `profile: ${textOf(data.profileId) ?? "unknown"}, sequence ${textOf(data.sequence) ?? "?"}`,
    `revision: ${textOf(data.id) ?? "unknown"}`,
  );
  summarizeHistoryCapture(data, outline);
  const publishedAt = textOf(data.publishedAt);
  if (publishedAt !== undefined) outline.lines.push(`published at: ${publishedAt}`);
  const resources = recordsOf(data.resources);
  outline.lines.push(`resources (${resources.length}):`);
  for (const resource of resources.slice(0, maximumListItems)) {
    const target = textOf(resource.target);
    outline.lines.push(
      `  ${column(textOf(resource.kind), 10)} ${column(textOf(resource.id), 28)}${target === undefined ? "" : ` → ${target}`}`.trimEnd(),
    );
  }
  if (resources.length > maximumListItems) {
    outline.elided = true;
    outline.lines.push(`  … and ${resources.length - maximumListItems} more`);
  }
  const groups = data.groups;
  if (isList(groups) && groups.length > 0) outlineValue(outline, "", "groups: ", groups, 1);
  outlineRest(
    outline,
    data,
    ["profileId", "sequence", "id", "digest", "publishedAt", "resources", "groups", "history"],
  );
  return true;
};

const summarizeDigests = (data: PayloadRecord, outline: Outline): boolean => {
  if (!isList(data.resources)) return false;
  const resources = recordsOf(data.resources);
  outline.lines.push(`profile: ${textOf(data.profile) ?? "unknown"}`);
  outline.lines.push(`content digests (${resources.length}):`);
  let mismatches = 0;
  for (const resource of resources) {
    const declared = textOf(resource.declaredDigest);
    const verdict = resource.matches === false ? "  MISMATCH" : resource.matches === true ? "  matches" : "";
    if (resource.matches === false) mismatches += 1;
    outline.lines.push(
      `  ${column(textOf(resource.kind), 10)} ${column(textOf(resource.id), 28)} ${textOf(resource.digest) ?? ""}${verdict}`.trimEnd(),
    );
    if (resource.matches === false && declared !== undefined) outline.lines.push(`             declared ${declared}`);
    outlineRest(outline, resource, ["id", "kind", "verify", "digest", "declaredDigest", "matches"], "             ");
  }
  outlineRest(outline, data, ["profile", "resources"]);
  if (mismatches > 0) {
    outline.lines.push(
      "",
      `${mismatches} declared digest(s) differ: set verify.digest to the computed value, or omit it and publish computes it.`,
    );
  }
  return true;
};

const summarizeProfileList = (data: PayloadRecord, outline: Outline): boolean => {
  if (!isList(data.revisions)) return false;
  const revisions = recordsOf(data.revisions);
  if (revisions.length === 0) outline.lines.push("revisions: none published");
  else {
    outline.lines.push(`revisions (${revisions.length}):`);
    for (const revision of revisions) {
      outline.lines.push(
        `  ${column(textOf(revision.profileId), 16)} #${column(textOf(revision.sequence), 4)} ${column(textOf(revision.publishedAt), 25)} ${textOf(revision.id) ?? ""}`.trimEnd(),
      );
    }
  }
  outlineRest(outline, data, ["revisions"]);
  return true;
};

const summarizeScan = (data: PayloadRecord, outline: Outline): boolean => {
  if (!isList(data.scannedPaths) || !isList(data.tools)) return false;
  outline.lines.push(
    `scanned ${data.scannedPaths.length} file(s) in ~/.canonfig/ for tool evidence`,
    "(scan discovers tools only; --write adds accepted ones to canonfig.jsonc)",
  );
  const tools = recordsOf(data.tools);
  if (tools.length === 0) outline.lines.push("tools: none found");
  else {
    outline.lines.push(`tools (${tools.length}):`);
    for (const tool of tools) {
      const recipes = recordsOf(tool.recipes).map((recipe) => {
        const version = textOf(recipe.version);
        return `${textOf(recipe.method) ?? "?"} ${textOf(recipe.package) ?? "?"}${version === undefined ? "" : `@${version}`}`;
      });
      outline.lines.push(
        `  ${column(textOf(tool.reviewStatus), 13)} ${column(textOf(tool.id), 24)} ${recipes.length === 0 ? "no deterministic recipe" : recipes.join(", ")}`.trimEnd(),
      );
    }
  }
  const skills = data.skills;
  if (isList(skills) && skills.length > 0) outlineValue(outline, "", "skills: ", skills, 1);
  const tasks = recordsOf(data.agentTasks);
  if (tasks.length > 0) {
    outline.lines.push(`needs review (${tasks.length}):`);
    for (const task of tasks) {
      outline.lines.push(`  ${textOf(task.id) ?? "task"}: ${textOf(task.desiredOutcome) ?? ""}`.trimEnd());
    }
    outline.lines.push(
      "  Evidence that needs review is never written. Add the tool (with a recipe) to",
      "  the tools section of ~/.canonfig/canonfig.jsonc yourself once you have reviewed it.",
    );
  }
  outlineRest(outline, data, ["scannedPaths", "tools", "skills", "agentTasks", "evidence", "resources"]);
  return true;
};

const summarizeTools = (data: PayloadRecord, outline: Outline): boolean => {
  if (!isList(data.recipes)) return false;
  const recipes = recordsOf(data.recipes);
  const applied = data.applied === true;
  const labels = new Map([["outdated", applied ? "updated" : "outdated"], ["held", "held"], ["manual", "by hand"], ["unanswered", "unknown"]]);
  // A tool usually pins the same version on several platforms, and one reason
  // covers many tools, so rows that differ only in platform or tool are joined.
  const rows = new Map<string, Array<string>>();
  const byHand = new Map<string, Array<string>>();
  const add = (groups: Map<string, Array<string>>, key: string, value: string) => groups.set(key, [...groups.get(key) ?? [], value]);
  for (const recipe of recipes) {
    const status = textOf(recipe.status) ?? "";
    if (status === "current") continue;
    const tool = textOf(recipe.tool) ?? "";
    const latest = textOf(recipe.latest);
    const detail = textOf(recipe.detail);
    if (status === "manual" && latest === undefined) {
      add(byHand, detail ?? "", tool);
      continue;
    }
    const notes = [recipe.breaking === true ? "may break things" : undefined, detail, textOf(recipe.verificationWarning)].filter((note) => note !== undefined).join("; ");
    add(
      rows,
      `  ${column(labels.get(status), 9)} ${column(tool, 24)} ${textOf(recipe.pinned) ?? "no version"}`
        + `${latest === undefined ? "" : ` -> ${latest}`}${notes === "" ? "" : ` (${notes})`}  ${textOf(recipe.method) ?? ""}: `,
      textOf(recipe.platform) ?? "",
    );
  }
  for (const [row, platforms] of rows) outline.lines.push(`${row}${platforms.join(", ")}`);
  if (byHand.size > 0) outline.lines.push("check by hand:");
  for (const [reason, tools] of byHand) outline.lines.push(`  ${reason}`, `    ${[...new Set(tools)].join(", ")}`);
  const count = (status: string) => recipes.filter((recipe) => recipe.status === status).length;
  outline.lines.push(`${count("current")} of ${recipes.length} recipes ${applied ? "were already" : "are"} up to date`);
  if (applied) outline.lines.push("canonfig.jsonc changed on this machine only; publish a revision to send it to Followers");
  else if (count("outdated") > 0) outline.lines.push("nothing was changed; tools update --apply raises the outdated pins (repeat any --name you used)");
  outlineRest(outline, data, ["recipes", "applied", "digest"]);
  return true;
};

// ── setup ─────────────────────────────────────────────────────────────────

const summarizeSetupItems = (
  items: ReadonlyArray<PayloadRecord>,
  itemRecords: ReadonlyArray<PayloadRecord>,
  outline: Outline,
): void => {
  const records = new Map(itemRecords.map((record) => [textOf(record.id), record]));
  const statuses = new Map([...records].map(([id, record]) => [id, textOf(record.status)]));
  outline.lines.push(`items (${items.length}):`);
  for (const item of items) {
    const id = textOf(item.id);
    const status = textOf(item.status) ?? statuses.get(id) ?? "pending";
    outline.lines.push(
      `  ${column(status, 10)} ${id ?? "item"}${item.optional === true ? " (optional)" : ""}`,
    );
    const record = records.get(id);
    const evidence = textOf(item.evidence) ?? (textOf(record?.status) === status ? textOf(record?.evidence) : undefined);
    if ((status === "failed" || status === "skipped") && evidence !== undefined) {
      outline.lines.push(`    ${clip(evidence.replace(/\s+/gu, " ").trim(), outline)}`);
    }
  }
};

const formatSetupImportExclusions = (
  review: PayloadRecord | undefined,
  folder: string | undefined,
): ReadonlyArray<string> => [
  ...recordsOf(review?.skipped).map((skip) => `import skipped: ${textOf(skip.path)}: ${textOf(skip.reason)}`),
  ...recordsOf(review?.collisions).map((collision) => {
    const ids = recordsOf(collision.candidates).map((candidate) => textOf(candidate.id)).join(", ");
    if (collision.kind === "projected-skill") {
      const folderItems = isList(collision.folderItems) ? collision.folderItems.map(textOf) : [];
      if (folderItems.length > 0) {
        return `import collision: ${ids} and ${folderItems.join(", ")} project to ${textOf(collision.target)}; rename the Canonical Folder item or skip this import`;
      }
      return `import collision: ${ids} project to ${textOf(collision.target)}; choose one with --import <id>`;
    }
    return collision.kind === "folder"
      ? `import collision: ${textOf(collision.target)} already exists in ${folder} with different content (${ids}); edit or remove it there to import`
      : `import collision: ${textOf(collision.target)} differs between ${ids}; choose one with --import <id>`;
  }),
];

const summarizeSetup = (data: PayloadRecord, outline: Outline): boolean => {
  if (!isList(data.items) || !("role" in data || "phase" in data)) return false;
  const role = textOf(data.role);
  const scope = textOf(data.scope);
  outline.lines.push(
    `setup: ${role ?? "not planned"}${scope === undefined ? "" : `, scope ${scope}`}`,
  );
  const intent = textOf(data.intent);
  if (intent !== undefined) outline.lines.push(`intent: ${intent}`);
  const discoveryPaths = isList(data.discoveryPaths)
    ? data.discoveryPaths.map(textOf).filter((path) => path !== undefined)
    : [];
  if (discoveryPaths.length > 0) {
    outline.lines.push("discovery paths:", ...discoveryPaths.map((path) => `  ${path}`));
  }
  const planDigest = textOf(data.planDigest);
  if (planDigest !== undefined) outline.lines.push(`plan digest: ${planDigest}`);
  const items = recordsOf(data.items);
  summarizeSetupItems(items, recordsOf(data.results), outline);
  const review = objectOf(data.imports);
  const folder = textOf(objectOf(items.find((item) => item.kind === "folder-scaffold")?.detail)?.folder);
  const importExclusions = formatSetupImportExclusions(review, folder);
  const exclusions = [...(isList(data.exclusions) ? data.exclusions : []), ...importExclusions];
  outlineValue(outline, "", "exclusions: ", exclusions, 1);
  const decisions = isList(data.decisions) ? data.decisions.map((decision) =>
    decision === "harness import declined; harness files were not read"
      ? "harness import declined (--no-import); harness files were not read"
      : review?.request === "offer" && textOf(decision)?.startsWith("harness import offered:")
      ? `${textOf(decision)}; choose with --import <harness|id> or --import-all`
      : decision) : [];
  if (decisions.length > 0) outlineValue(outline, "", "decisions: ", decisions, 1);
  outlineRest(
    outline,
    data,
    [
      "schema", "phase", "role", "scope", "intent", "discoveryPaths", "discoveryInputs", "planDigest",
      "results", "items", "exclusions", "decisions", "inventory", "evidence",
      "createdAt", "updatedAt",
    ],
  );
  const phase = textOf(data.phase);
  if (phase !== undefined) outline.lines.push(`phase: ${phase}`);
  return true;
};

// ── harnesses ─────────────────────────────────────────────────────────────

const summarizeHarnesses = (data: PayloadRecord, outline: Outline): boolean => {
  const rows = recordsOf(data.harnesses);
  if (rows.length === 0) return false;
  const listOf = (value: CliPayload | undefined) => isList(value) ? value.map(textOf).join(", ") || "none" : "none";
  outline.lines.push(
    `folder: ${textOf(data.folder) ?? ""}${data.configured === false ? " (no canonfig.jsonc yet)" : ""}`,
    `listed: ${listOf(data.listed)}`,
    `excluded on this machine: ${listOf(data.excluded)}`,
    `snapshots: ${textOf(data.snapshots) ?? "0"}${textOf(data.latestSnapshot) === undefined ? "" : ` (latest ${textOf(data.latestSnapshot) ?? ""})`}`,
  );
  for (const row of rows) {
    const pinned = textOf(row.pinnedRoot);
    const snapshot = textOf(row.snapshot);
    outline.lines.push(
      `  ${column(textOf(row.harness), 14)} ${column(textOf(row.status), 14)} ${pinned === undefined ? textOf(row.root) ?? "" : `pinned ${pinned}`}`
        + `${snapshot === undefined ? "" : ` (snapshot ${snapshot})`}`,
    );
  }
  for (const warning of isList(data.warnings) ? data.warnings : []) outline.lines.push(`warning: ${textOf(warning) ?? ""}`);
  return true;
};

const summarizePreview = (data: PayloadRecord, outline: Outline): boolean => {
  outline.lines.push(`Base revision: ${textOf(data.previousRevision) ?? "none (first publication)"}`);
  const changes = ["added", "changed", "removed"].flatMap((kind) => {
    const ids = data[kind];
    return isList(ids) ? ids.map((id) => `${kind}: ${textOf(id)}`) : [];
  });
  outline.lines.push(...(changes.length ? changes : ["No unpublished changes."]));
  outline.lines.push(`Review digest: ${textOf(data.reviewDigest)}`);
  return true;
};

/** A review must show the exact set, including entries past the usual list limit. */
const summarizeDuplicates = (data: PayloadRecord, outline: Outline): boolean => {
  const copies = recordsOf(data.duplicates);
  if (!copies.length) outline.lines.push("No conflicting private Codex skills.");
  for (const copy of copies) {
    const comparison = copy.differs === null ? "cannot compare" : copy.differs ? "different" : "identical";
    outline.lines.push(`${textOf(copy.privatePath)} → ${textOf(copy.sharedPath)} (${textOf(copy.replacement)}, ${comparison})`);
    if (copy.digest) outline.lines.push(`  ${textOf(copy.name)}=${textOf(copy.digest)}`);
  }
  if (copies.some(copy => copy.digest)) outline.lines.push("Move selected private copies with canonfig shield archive <name>=<digest> ...");
  return true;
};

const summaries: ReadonlyArray<readonly [(command: string) => boolean, (data: PayloadRecord, outline: Outline) => boolean]> = [
  [(command) => command.startsWith("history."), summarizeHistory],
  [(command) => command === "doctor", summarizeDoctor],
  [(command) => command === "shield.duplicates", summarizeDuplicates],
  [(command) => command === "status", summarizeStatus],
  [(command) => command.startsWith("sync.") || command === "restore" || command.startsWith("import"), summarizeSync],
  [(command) => command === "harnesses" || command.startsWith("harnesses."), summarizeHarnesses],
  [(command) => command === "source.preview", summarizePreview],
  [(command) => command === "source.publish" || command === "profile.show", summarizeRevision],
  [(command) => command === "profile.list", summarizeProfileList],
  [(command) => command === "source.digest", summarizeDigests],
  [(command) => command === "source.scan", summarizeScan],
  [(command) => command.startsWith("tools."), summarizeTools],
  [(command) => command.startsWith("setup."), summarizeSetup],
];

const failureLabels = {
  [CliExitCode.internal]: "internal defect",
  [CliExitCode.usageOrConfiguration]: "usage or configuration",
  [CliExitCode.humanActionRequired]: "Human Action Required",
  [CliExitCode.conflictOrDrift]: "conflict or Follower Drift",
  [CliExitCode.authenticationOrRevocation]: "authentication or revocation",
  [CliExitCode.transport]: "transport",
  [CliExitCode.verificationOrApplyFailure]: "verification or apply failure",
} satisfies Record<Exclude<CliExitCode, typeof CliExitCode.success>, string>;

/** The "Next steps" block, for output that is not a summary too. */
export const nextStepLines = (next: ReadonlyArray<NextStep> | undefined): ReadonlyArray<string> =>
  next === undefined || next.length === 0 ? []
    : ["", "Next steps:", ...next.map((step) => `  ${step.actor === "agent" ? step.command : step.instructions} (${step.why})`)];

/**
 * Renders an already redacted result for a person. The message always leads,
 * a failure always ends with its exit code and category, and elided detail
 * points at `--json` rather than disappearing silently.
 */
export const renderHumanSummary = (
  command: string,
  message: string,
  exitCode: CliExitCode,
  data: CliPayload | undefined,
  next?: ReadonlyArray<NextStep>,
): string => {
  const outline = newOutline();
  if (data !== undefined) {
    const summarize = summaries.find(([matches]) => matches(command))?.[1];
    const object = objectOf(data);
    const summarized = object !== undefined && summarize !== undefined && summarize(object, outline);
    if (!summarized) outlineValue(outline, "", "", data, 0);
  }
  const lines = [message, ...outline.lines];
  lines.push(...nextStepLines(next));
  if (exitCode !== CliExitCode.success) {
    lines.push(`exit ${exitCode}: ${failureLabels[exitCode] ?? "failure"}`);
  }
  if (outline.elided) lines.push("(details shortened; add --json for the complete record)");
  return `${lines.join("\n")}\n`;
};
