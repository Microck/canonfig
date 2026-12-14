import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const repo = process.env.GITHUB_REPOSITORY!;
const api = (path: string, body: string, token = process.env.GH_TOKEN) => execFileSync("gh",
  ["api", "repos/" + repo + path, "--input", "-"],
  { encoding: "utf8", input: body, env: { ...process.env, GH_TOKEN: token } });

export function repairRequest(id: string, previous: string, latest: string) {
  if (!["codex", "claude-code"].includes(id) || ![previous, latest].every(v => /^\d+\.\d+\.\d+$/.test(v))) {
    throw new Error("Invalid regression evidence");
  }
  return {
    title: `[compatibility] ${id} rejected projected MCP configuration in ${latest}`,
    body: [
      `The native MCP check passed on ${previous}. It failed twice on ${latest}, which could read its own configuration.`,
      `[Check report](https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID})`,
      `Reproduce with node --import tsx tools/compatibility/probe.ts ${id} ${previous} ${latest}.`,
      "Identify the upstream change. Add a failing test, fix only this adapter and add an Unreleased changelog entry. Verify both versions, preservation of local settings and a second sync. Leave ownership, authentication, workflows and release files alone. If this requires a migration or a broader change, explain why and stop.",
    ].join("\n\n"),
  };
}

if (import.meta.main) {
  for (const { id, previous, latest } of JSON.parse(readFileSync("regressions.json", "utf8"))) {
    const request = repairRequest(id, previous, latest);
    const existing = execFileSync("gh", ["api", "--paginate", `repos/${repo}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100`,
      "--jq", ` .[] | select(.title == "${request.title}") | [.number, .state, (.assignees | length)] | @tsv`], { encoding: "utf8" });
    const [number, state, count] = existing.trim().split("\t");
    if (number && (state === "closed" || count !== "0")) continue;
    const issue = number ? { number } : JSON.parse(api("/issues", JSON.stringify(request)));
    if (!process.env.REPAIR_TOKEN) throw new Error("Issue opened. Configure CANONFIG_REPAIR_TOKEN for Copilot.");
    const assigned = JSON.parse(api(`/issues/${issue.number}/assignees`, JSON.stringify({
      assignees: ["copilot-swe-agent[bot]"],
      agent_assignment: { target_repo: repo, base_branch: "main", model: "" },
    }), process.env.REPAIR_TOKEN));
    if (!assigned.assignees.some(({ login }: { login: string }) => login === "copilot-swe-agent[bot]")) {
      throw new Error("GitHub did not assign Copilot to issue " + issue.number);
    }
  }
}
