import { APP_VERSION, HARNESS_NAMES, skillManifest, type LocalItem, type KeptSurface, type SkillSource, type UpstreamSkill, type AppendLocalCategory, type FollowerState, type Resource, type Follower, type Revision, type HarnessId, type Harness, type Snapshot } from "./metadata";
import type { MachineHarness } from "./machine-map/harnesses";
export * from "./metadata";

// Demo data. Shapes follow the Canonical Folder (src/projection/folder.ts), the harness
// report and takeover snapshots (src/projection), and the CLI's status, doctor and
// schedule outputs for the simulated GUI.
// Nothing here talks to a real machine.



export const snapshots: Snapshot[] = [
  { id: "2026-09-02T08-14-02-117Z", harnesses: ["codex", "claude-code"], files: 23, first: true },
  { id: "2026-10-11T09-00-41-560Z", harnesses: ["opencode"], files: 7, first: false },
  { id: "2026-10-19T09-00-12-004Z", harnesses: ["copilot-cli"], files: 4, first: false },
  { id: "2026-10-24T09-00-07-918Z", harnesses: ["oh-my-pi"], files: 9, first: false },
];

type HarnessState = Omit<Harness, "id" | "name">;
const notHere: HarnessState = { installed: false, listed: false, excluded: false, root: null, snapshot: null };
const harnessState: Partial<Record<HarnessId, HarnessState>> = {
  codex: { installed: true, listed: true, excluded: false, root: "~/.codex", snapshot: snapshots[0].id },
  "claude-code": { installed: true, listed: true, excluded: false, root: "~/.claude", snapshot: snapshots[0].id },
  opencode: { installed: true, listed: true, excluded: false, root: "~/.config/opencode", snapshot: snapshots[1].id },
  "copilot-cli": { installed: true, listed: true, excluded: false, root: "~/.copilot", snapshot: snapshots[2].id },
  // Restored from its snapshot, which excluded it on this machine.
  "oh-my-pi": { installed: true, listed: true, excluded: true, root: "~/.omp/agent", snapshot: snapshots[3].id },
  // Listed, installed since the last update and not taken over yet: the next update backs up its AGENTS.md and,
  // with instructions in local.appendLocal, keeps that whole file as this machine's text (Sync's review step).
  amp: { installed: true, listed: true, excluded: false, root: null, snapshot: null },
  // Installed, not listed: ignored.
  cursor: { installed: true, listed: false, excluded: false, root: null, snapshot: null },
};

/** Every harness on this demo machine, in TARGET_IDS order. */
export const harnesses: Harness[] = (Object.keys(HARNESS_NAMES) as HarnessId[]).map((id) => ({
  id,
  name: HARNESS_NAMES[id],
  ...(harnessState[id] ?? notHere),
}));

export const machine = {
  hostname: "atlas",
  platform: "linux" as const,
  folder: "~/.canonfig",
  endpoint: "https://127.0.0.1:17342",
  service: "running" as const,
};

export const profile = {
  id: "workstation",
  name: "Workstation",
  groups: [
    { name: "gpu", description: "Machines with a CUDA GPU" },
    { name: "canonfig:secrets", description: "May receive shared secrets" },
  ],
  /** canonfig.jsonc `local.appendLocal`: harness outputs every machine keeps its own content in. */
  appendLocal: ["instructions", "skills"] as AppendLocalCategory[],
};

export const resources: Resource[] = [
  {
    id: "instructions",
    category: "instructions",
    path: "AGENTS.md",
    groups: [],
    summary: "38 lines",
    detail: { Body: "# Working agreements\n\n- Run the tests before you say a change works.\n- Keep diffs small and explain why, not what." },
  },
  {
    id: "rules/typescript",
    category: "rules",
    path: "rules/typescript.md",
    groups: [],
    summary: "*.ts and *.tsx files",
    change: "modified",
    detail: {
      Description: "TypeScript conventions",
      Paths: "**/*.ts, **/*.tsx",
      Activation: "path",
      Body: "Prefer type inference for locals. Never use any; use unknown and narrow it.",
    },
  },
  {
    id: "skills/code-review",
    category: "skills",
    path: "skills/code-review/",
    groups: [],
    summary: "3 files",
    detail: {
      Description: "Review a diff for correctness, tests and clarity.",
      Files: "SKILL.md, references/checklist.md, references/tone.md",
      Body: "Read the diff twice. Check each changed function against references/checklist.md.",
    },
  },
  {
    id: "skills/release-notes",
    category: "skills",
    path: "skills/release-notes/",
    groups: [],
    summary: "2 files",
    detail: {
      Description: "Draft release notes from merged pull requests.",
      Files: "SKILL.md, templates/notes.md",
      Body: "Group changes by area. Lead with what users notice. Skip chores and dependency bumps.",
    },
  },
  {
    id: "skills/debugging",
    category: "skills",
    path: "skills/debugging/",
    groups: [],
    summary: "SKILL.md",
    detail: {
      Description: "Find the root cause of a failing test or crash.",
      Body: "Reproduce the failure first. Change one thing at a time and write down what each run shows.",
    },
  },
  {
    id: "agents/researcher",
    category: "agents",
    path: "agents/researcher.md",
    groups: [],
    summary: "read-only",
    detail: { Description: "Finds sources and summarizes them with links.", Model: "", Tools: "read, search, web", Writable: "false", Body: "Cite every claim. Prefer primary sources." },
  },
  {
    id: "commands/ship",
    category: "commands",
    path: "commands/ship.md",
    groups: [],
    summary: "/ship [branch]",
    change: "added",
    detail: { Description: "Run the checks, then open a pull request.", "Argument hint": "[branch]", Body: "Run the test suite and the linter. If both pass, open a pull request for $ARGUMENTS." },
  },
  {
    id: "mcp/context7",
    category: "mcp",
    path: "canonfig.jsonc mcp.context7",
    groups: [],
    summary: "stdio, npx",
    detail: { Transport: "stdio", Command: "npx", Args: "-y @upstash/context7-mcp@2.1.0" },
  },
  {
    id: "mcp/docs",
    category: "mcp",
    path: "canonfig.jsonc mcp.docs",
    groups: [],
    summary: "streamable-http",
    detail: { Transport: "streamable-http", URL: "https://docs.example.com/mcp" },
  },
  {
    id: "hooks/format",
    category: "hooks",
    path: "canonfig.jsonc hooks",
    groups: [],
    summary: "after_tool, hooks/format.sh",
    detail: { Event: "after_tool", Run: "hooks/format.sh", Capabilities: "write", "On failure": "warn" },
  },
  {
    id: "settings/codex",
    category: "settings",
    path: "canonfig.jsonc settings.codex",
    groups: [],
    summary: "2 keys",
    detail: {},
    keys: { model_reasoning_effort: '"high"', sandbox_mode: '"workspace-write"' },
  },
  {
    id: "settings/claude-code",
    category: "settings",
    path: "canonfig.jsonc settings.claude-code",
    groups: [],
    summary: "2 keys",
    change: "added",
    detail: {},
    keys: { "env.DISABLE_TELEMETRY": '"1"', includeCoAuthoredBy: "false" },
  },
  {
    id: "tools/gh",
    category: "tools",
    path: "canonfig.jsonc tools.gh",
    groups: [],
    summary: "brew, apt or winget",
    detail: { Executable: "gh", macOS: "brew install gh", Linux: "apt install gh", Windows: "winget install GitHub.cli", Login: "gh auth login" },
  },
  {
    id: "tools/biome",
    category: "tools",
    path: "canonfig.jsonc tools.biome",
    groups: [],
    summary: "npm, pinned",
    detail: { Executable: "biome", "verify.expectContains": "2.2.0", macOS: "npm install -g @biomejs/biome@2.2.0", Linux: "npm install -g @biomejs/biome@2.2.0", Windows: "npm install -g @biomejs/biome@2.2.0" },
  },
  {
    id: "tools/typescript",
    category: "tools",
    path: "canonfig.jsonc tools.typescript",
    groups: [],
    summary: "npm, exact version",
    detail: { Executable: "tsc", macOS: "npm install -g typescript@5.9.3", Linux: "npm install -g typescript@5.9.3", Windows: "npm install -g typescript@5.9.3" },
  },
  {
    id: "tools/cuda-toolkit",
    category: "tools",
    path: "canonfig.jsonc tools.cuda-toolkit",
    groups: ["gpu"],
    summary: "gpu group only",
    detail: { Executable: "nvcc", Linux: "apt install nvidia-cuda-toolkit" },
  },
  {
    id: "credentials/github-token",
    category: "credentials",
    path: "canonfig.jsonc credentials.github-token",
    groups: ["canonfig:secrets"],
    summary: "local reference",
    detail: { Reference: "github-token" },
  },
  {
    id: "resources/gitconfig",
    category: "resources",
    path: "canonfig.jsonc resources.gitconfig",
    groups: [],
    summary: "~/.gitconfig, replace",
    detail: { Type: "file", Target: "~/.gitconfig", Source: "files/gitconfig", Policy: "replace" },
  },
  {
    id: "resources/ruff",
    category: "resources",
    path: "canonfig.jsonc resources.ruff",
    groups: [],
    summary: "~/.config/ruff/ruff.toml, merges 2 keys",
    change: "added",
    detail: { Type: "config", Target: "~/.config/ruff/ruff.toml", Format: "toml" },
    keys: { "line-length": "100", "lint.select": '["E", "F", "I"]' },
  },
];

const all = (state: FollowerState, except: Record<string, FollowerState | "excluded"> = {}) =>
  Object.fromEntries(resources.map((r) => [r.id, except[r.id] ?? (r.groups.includes("gpu") ? "excluded" : state)]));

export const followers: Follower[] = [
  {
    id: "f_8c21",
    name: "laptop",
    platform: "macos",
    groups: ["canonfig:secrets"],
    revision: 7,
    state: "converged",
    lastRun: "12 min ago",
    schedule: "Daily 09:00",
    resources: all("converged"),
  },
  {
    id: "f_3b90",
    name: "studio",
    platform: "macos",
    groups: [],
    revision: 7,
    state: "drift",
    lastRun: "2 h ago",
    schedule: "Daily 09:00",
    note: "Local edit to skills/code-review",
    resources: all("converged", { "skills/code-review": "drift", "credentials/github-token": "excluded" }),
  },
  {
    id: "f_d417",
    name: "gaming-pc",
    platform: "windows",
    groups: ["gpu"],
    revision: 7,
    state: "human-action",
    lastRun: "Yesterday",
    schedule: "Weekly Mon 08:00",
    note: "Run `gh auth login` on this machine",
    resources: { ...all("converged", { "tools/gh": "human-action", "credentials/github-token": "excluded" }), "tools/cuda-toolkit": "converged" },
  },
  {
    id: "f_71ea",
    name: "build-box",
    platform: "linux",
    groups: ["gpu", "canonfig:secrets"],
    revision: 6,
    state: "offline",
    lastRun: "3 days ago",
    schedule: "Daily 03:00",
    note: "Tunnel down since Sat",
    behind: "On revision 6 of 7: it can't reach the Source (tunnel down since Sat).",
    resources: { ...all("converged", { "agents/researcher": "never-synced" }), "tools/cuda-toolkit": "converged" },
  },
];

/** Demo harness inventories per follower, including studio's skills/code-review drift diff and gaming-pc's sign-in prompt. */
export const demoFollowerHarnesses: Record<string, MachineHarness[]> = {
  f_8c21: [
    { id: "codex", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.codex", snapshot: snapshots[0].id, state: "converged" },
    { id: "claude-code", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.claude", snapshot: snapshots[0].id, state: "converged" },
    { id: "opencode", installed: true, listed: true, excluded: false, preserveMcp: true, root: "~/.config/opencode", snapshot: snapshots[1].id, state: "converged" },
    { id: "copilot-cli", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.copilot", snapshot: snapshots[2].id, state: "converged" },
    { id: "cursor", installed: true, listed: false, excluded: false, preserveMcp: false, root: null, snapshot: null },
  ],
  f_3b90: [
    { id: "codex", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.codex", snapshot: snapshots[0].id, state: "converged" },
    {
      id: "claude-code",
      installed: true,
      listed: true,
      excluded: false,
      preserveMcp: false,
      root: "~/.claude",
      snapshot: snapshots[0].id,
      state: "drift",
      issueNote: "Local edit to skills/code-review/SKILL.md is held on studio.",
      issue: {
        category: "skills",
        title: "Local edit held on studio",
        fileLabel: "skills/code-review/SKILL.md",
        fullPath: "~/.claude/skills/code-review/SKILL.md",
        summary: "Someone edited this skill directly on studio. Canonfig kept the local edit and held this file at revision 7 while other surfaces continued syncing.",
        editedAgo: "2 h ago",
        diff: [
          { kind: "ctx", oldLine: 1, newLine: 1, text: "---" },
          { kind: "ctx", oldLine: 2, newLine: 2, text: "name: code-review" },
          { kind: "ctx", oldLine: 3, newLine: 3, text: "description: Review a diff for correctness, tests and clarity." },
          { kind: "ctx", oldLine: 4, newLine: 4, text: "---" },
          {
            kind: "hunk",
            text: "@@ -8,6 +8,8 @@ ## Review checklist",
            hiddenLines: [
              { kind: "ctx", oldLine: 5, newLine: 5, text: "" },
              { kind: "ctx", oldLine: 6, newLine: 6, text: "# Code review" },
              { kind: "ctx", oldLine: 7, newLine: 7, text: "Read the diff twice before commenting." },
            ],
          },
          { kind: "ctx", oldLine: 8, newLine: 8, text: "## Review checklist" },
          { kind: "del", oldLine: 9, text: "- Check TypeScript strictness and test coverage." },
          { kind: "add", newLine: 9, text: "- Check TypeScript strictness, design tokens, and contrast." },
          { kind: "add", newLine: 10, text: "- Flag raw hex colors or spacing outside the 4px scale." },
          { kind: "ctx", oldLine: 10, newLine: 11, text: "- Look for risky input handling with references/security.md." },
        ],
      },
    },
    { id: "opencode", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.config/opencode", snapshot: snapshots[1].id, state: "converged" },
    { id: "oh-my-pi", installed: true, listed: true, excluded: true, preserveMcp: false, root: "~/.omp/agent", snapshot: snapshots[3].id },
  ],
  f_d417: [
    { id: "codex", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.codex", snapshot: snapshots[0].id, state: "converged" },
    { id: "claude-code", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.claude", snapshot: snapshots[0].id, state: "converged" },
    {
      id: "copilot-cli",
      installed: true,
      listed: true,
      excluded: false,
      preserveMcp: false,
      root: "~/.copilot",
      snapshot: snapshots[2].id,
      state: "human-action",
      issueNote: "GitHub sign-in expired on gaming-pc.",
      issue: {
        category: "mcp",
        title: "Sign-in required",
        fileLabel: "GitHub Copilot CLI account",
        fullPath: "~/.copilot/hosts.json",
        summary: "Authentication expired on gaming-pc before MCP verification could finish. Other synced surfaces remain up to date.",
        editedAgo: "Yesterday",
        facts: [
          { label: "Account", value: "GitHub CLI (gh)" },
          { label: "Machine", value: "gaming-pc" },
          { label: "Other surfaces", value: "Up to date on revision 7" },
        ],
      },
    },
    { id: "amp", installed: false, listed: true, excluded: false, preserveMcp: false, root: null, snapshot: null },
  ],
  f_71ea: [
    { id: "codex", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.codex", snapshot: snapshots[0].id, state: "offline" },
    { id: "claude-code", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.claude", snapshot: snapshots[0].id, state: "offline" },
    { id: "opencode", installed: true, listed: true, excluded: false, preserveMcp: false, root: "~/.config/opencode", snapshot: snapshots[1].id, state: "offline" },
  ],
};

export const revisions: Revision[] = [
  { id: "demo-revision-7", sequence: 7, digest: "sha256:4f1c…a09e", publishedAt: "Today 08:41", reviewer: "maria", changes: "+agents/researcher, ~instructions" },
  { id: "demo-revision-6", sequence: 6, digest: "sha256:91de…77b2", publishedAt: "Oct 24", reviewer: "maria", changes: "~skills/code-review" },
  { id: "demo-revision-5", sequence: 5, digest: "sha256:0b3a…c4d1", publishedAt: "Oct 19", reviewer: "maria", changes: "+gpu group, +tools/cuda-toolkit" },
  { id: "demo-revision-4", sequence: 4, digest: "sha256:e27f…1180", publishedAt: "Oct 11", reviewer: "maria", changes: "~settings/codex" },
];

export const secrets = [
  { name: "github-token", updated: "Oct 20", sharedWith: 2 },
  { name: "openai-api-key", updated: "Sep 30", sharedWith: 2 },
];

/** One row per `canonfig doctor` probe (src/runtime/doctor.ts), plus Linger, which the Service page tracks. */
export const doctor = [
  { check: "Node.js runtime", result: "ok", detail: "v24.11.0" },
  { check: "State database", result: "ok", detail: "~/.canonfig/state.sqlite healthy" },
  { check: "Credential storage", result: "ok", detail: "Private credential files ready" },
  { check: "Native scheduler", result: "ok", detail: "systemd user manager" },
  { check: "Source service", result: "ok", detail: "Listening on 127.0.0.1:17342" },
  { check: "Linger", result: "warn", detail: "Off: service stops when you log out" },
  { check: "Package managers", result: "ok", detail: "npm, uv and apt found" },
  { check: "Configuration Agent", result: "ok", detail: "codex 0.62 found" },
  { check: "Harnesses", result: "ok", detail: "Every listed harness is installed" },
  { check: "MCP servers", result: "ok", detail: "12 MCP servers started and listed their tools" },
  { check: "MCP configuration", result: "ok", detail: "No MCP overlay, preservation, or command issues found" },
] as const;

export const agentPolicy = {
  mode: "agent-propose" as "deterministic-only" | "agent-propose" | "agent-apply",
  harness: "codex",
  writablePaths: ["~/.codex", "~/.claude"],
  origins: ["https://registry.npmjs.org"],
  maxInputKb: 64,
};



/** The only Git repository the demo can fetch from. It's made up, like everything in the demo. */
export const DEMO_SKILLS_REPO = "https://github.com/example/agent-skills.git";


const CODE_REVIEW_V1 = skillManifest("Review a diff for correctness, tests and clarity.", "Read the diff twice. Check each changed function against references/checklist.md.");
const RELEASE_NOTES_V12 = skillManifest("Draft release notes from merged pull requests.", "Group changes by area. Lead with what users notice.");

/**
 * What DEMO_SKILLS_REPO holds. code-review's `main` moved past the commit atlas has, so a check finds an update;
 * release-notes is pinned to tag v1.2.0, and atlas's copy was edited since; debugging matches `main` but isn't
 * tracked yet.
 */
export const upstreamSkills: UpstreamSkill[] = [
  {
    source: DEMO_SKILLS_REPO,
    subdir: "skills/code-review",
    refs: [],
    commit: "3c9e1f4a7b2d8e05c6a9f1b3d7e2c4a8f0b6d913",
    files: { "SKILL.md": CODE_REVIEW_V1, "references/checklist.md": "checklist 1", "references/tone.md": "tone 1" },
  },
  {
    source: DEMO_SKILLS_REPO,
    subdir: "skills/code-review",
    refs: ["main"],
    commit: "8f41d2c09a7e3b61f5d4c2a8e9b07f3d1c6a5e42",
    files: {
      "SKILL.md": skillManifest(
        "Review a diff for correctness, tests and clarity.",
        "Read the diff twice. Check each changed function against references/checklist.md, then look for risky input handling with references/security.md.",
      ),
      "references/checklist.md": "checklist 2",
      "references/security.md": "security 1",
    },
  },
  {
    source: DEMO_SKILLS_REPO,
    subdir: "skills/release-notes",
    refs: ["v1.2.0"],
    commit: "b7a3e9d1f04c2685e3a1d9c7f6b2e08a4d5c3f19",
    files: { "SKILL.md": RELEASE_NOTES_V12, "templates/notes.md": "template 1" },
  },
  {
    source: DEMO_SKILLS_REPO,
    subdir: "skills/debugging",
    refs: ["main"],
    commit: "e2d6b4f81a9c3075d2e8f1b6a4c9d03e7f5b2a68",
    files: { "SKILL.md": skillManifest("Find the root cause of a failing test or crash.", "Reproduce the failure first. Change one thing at a time and write down what each run shows.") },
  },
];

/** atlas's skills-sources.json. */
export const skillSources: SkillSource[] = [
  { id: "skills/code-review", source: DEMO_SKILLS_REPO, ref: "main", subdir: "skills/code-review", commit: upstreamSkills[0].commit, baseline: upstreamSkills[0].files },
  { id: "skills/release-notes", source: DEMO_SKILLS_REPO, ref: "v1.2.0", subdir: "skills/release-notes", commit: upstreamSkills[2].commit, baseline: upstreamSkills[2].files },
];

/** The demo registry offers one newer stable patch, eligible for manual updates. */
export const LATEST_PATCH = APP_VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));

export const followerSelf = {
  name: "laptop",
  /** Its home folder, which rule links in instructions files name (rules are linked by absolute path). */
  home: "/Users/maria",
  source: "atlas (via SSH tunnel)",
  revision: 7,
  state: "converged" as FollowerState,
  /**
   * Its ~/.canonfig/local/. Local items always apply; mcp/docs shares a published server's name,
   * so it automatically overrides the published server on this machine with a shadowing notice.
   */
  local: [
    { id: "instructions", category: "instructions", path: "AGENTS.md", summary: "3 lines", detail: { Body: "## On this laptop\n\nRepositories live in ~/src." } },
    { id: "skills/pdf-tools", category: "skills", path: "skills/pdf-tools/", summary: "2 files", detail: { Description: "Fill and split PDF forms.", Body: "Use the scripts in this folder." } },
    { id: "mcp/notes", category: "mcp", path: "local.jsonc mcp.notes", summary: "stdio, uvx", detail: { Transport: "stdio", Command: "uvx mcp-notes" } },
    { id: "mcp/docs", category: "mcp", path: "local.jsonc mcp.docs", summary: "streamable-http", detail: { Transport: "streamable-http", URL: "http://127.0.0.1:8411/mcp" } },
    { id: "settings/codex", category: "settings", path: "local.jsonc settings.codex", summary: "1 key", keys: { model: '"gpt-5.5"' } },
    { id: "commands/standup", category: "commands", path: "commands/standup.md", summary: "/standup", detail: { Description: "Summarize yesterday's commits." } },
  ] as LocalItem[],
  /** What appendLocal keeps of this machine's own, as of the revision it applied. */
  kept: [
    { category: "instructions", target: "~/.codex/AGENTS.md", text: "# Laptop notes\n\nUse fish, not bash.\n" },
    { category: "skills", target: "~/.agents/skills/", entries: ["homebrew-audit", "keynote-export"] },
  ] as KeptSurface[],
};
