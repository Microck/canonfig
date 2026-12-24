import { sha256Hex } from "../profile/profile-codec.ts";
import { adapterFor } from "./adapters/index.ts";
import type { RootContext } from "./harness.ts";
import type { CanonicalModel } from "./model.ts";
import { shieldLogSegments } from "./shield-log.types.ts";

export const shieldHookId = "canonfig-shield";

/** Only configuration surfaces and skill readers, never whole homes or credentials. */
export const shieldPaths = (model: CanonicalModel, context: RootContext) => {
  const paths = model.harnesses.flatMap((harness) => {
    const layout = adapterFor(harness).layout(context, model);
    return [
      ...layout.surfaces.flatMap((surface) => [surface.target, ...(surface.kind === "config" ? surface.alternatives ?? [] : [])]),
      ...layout.skillSources.map((source) => source.path),
      context.join(layout.root, ".canonfig-plugins"),
      ...(["claude-code", "codex"].includes(harness) ? [context.join(layout.root, "plugins", "cache")] : []),
      ...layout.surfaces.filter((surface) => surface.id === "plugin" || surface.id === "extension").map((surface) => context.join(surface.target, "..")),
      ...(harness === "qwen" ? [context.join(layout.root, "extensions")] : []),
    ];
  });
  return [...new Set([...paths, context.join(context.home, ".agents", "skills")])];
};

/**
 * The skill folders a machine keeps with `excludeSkills`, in every skill directory Shield guards. Canonfig never
 * writes, checks or deletes them, so agents may edit them in place; only their own folders are exempt.
 */
export const shieldExemptPaths = async (model: CanonicalModel, context: RootContext, keptSkills: ReadonlyArray<string>) => {
  if (!keptSkills.length) return [];
  const skillDirectories = new Set([
    ...model.harnesses.flatMap((harness) => adapterFor(harness).layout(context, model).skillSources.map((source) => source.path)),
    context.join(context.home, ".agents", "skills"),
  ]);
  const { discoverKeptSkillPaths } = await import("./import.ts");
  const existing = await discoverKeptSkillPaths(context, model.folder, model.harnesses, keptSkills);
  for (const directory of skillDirectories) {
    for (const name of keptSkills) existing.add(context.join(directory, name));
  }
  return [...existing];
};

/** Generated, dependency-free guard. Shell inspection is advisory, not a shell parser or sandbox. */
const guardSource = (paths: ReadonlyArray<string>, exempt: ReadonlyArray<string>, instructionPaths: ReadonlyArray<string>, home: string, destination: string, logFile: string) => `
import fs from "node:fs";
import path from "node:path";
const protectedPaths = ${JSON.stringify(paths)};
const exemptPaths = ${JSON.stringify(exempt)};
const instructionPaths = ${JSON.stringify(instructionPaths)};
const home = ${JSON.stringify(home)};
const destination = ${JSON.stringify(destination)};
const logFile = ${JSON.stringify(logFile)};
// The log is history for the Shield page (see shield-log.ts). It holds the refused path or installer phrase, never
// content or arguments. A failed append must not stop the command, so its error is dropped.
const record = (entry) => {
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 }); fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\\n", { mode: 0o600 }); } catch {}
};
// Shield's own failure never stops a command. An error message can quote the command, so only its code is kept.
let harness;
process.on("uncaughtException", (error) => {
  record({ kind: "failed", harness, reason: typeof error?.code === "string" ? error.code : error?.name ?? "Error" });
  process.exit(0);
});
const input = JSON.parse(fs.readFileSync(0, "utf8"));
harness = input.target;
const raw = input.raw ?? {};
const tool = input.toolName;
let args = input.toolInput;
const textInput = typeof args === "string" ? args : "";
if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { command: args }; } }
let cwd = args?.cwd ?? args?.workdir ?? args?.working_directory ?? args?.Cwd ?? raw.cwd ?? input.cwd;
const expand = (value) => value.replace(/^~(?=[/\\\\]|$)/, home).replace(/\\$\\{?HOME\\}?|%USERPROFILE%/g, home);
const separatorPattern = process.platform === "win32" ? /[\\\\/]+/ : /\\/+/;
const splitParts = (value) => {
  const parsed = path.parse(value);
  const root = parsed.root;
  const segments = value.slice(root.length).split(separatorPattern).filter((segment) => segment && segment !== ".");
  return { root, segments };
};
const isAbsoluteRoot = (root) => root.length > 0 && (process.platform !== "win32" || !/^[A-Za-z]:$/.test(root));
const effectiveRoot = (root, anchor) => process.platform === "win32" && (root === "\\\\" || root === "/") ? path.parse(path.resolve(anchor)).root : path.resolve(root);
const physical = (value, base = cwd) => {
  const expanded = expand(value);
  const target = splitParts(expanded);
  let current;
  const pending = [];
  if (isAbsoluteRoot(target.root)) {
    current = effectiveRoot(target.root, base);
    for (let index = target.segments.length - 1; index >= 0; index--) pending.push(target.segments[index]);
  } else {
    const anchor = splitParts(target.root.length > 0 ? path.resolve(target.root) : expand(base));
    if (isAbsoluteRoot(anchor.root)) {
      current = effectiveRoot(anchor.root, process.cwd());
      const combined = [...anchor.segments, ...target.segments];
      for (let index = combined.length - 1; index >= 0; index--) pending.push(combined[index]);
    } else {
      const currentWorking = splitParts(process.cwd());
      current = effectiveRoot(currentWorking.root, process.cwd());
      const combined = [...currentWorking.segments, ...anchor.segments, ...target.segments];
      for (let index = combined.length - 1; index >= 0; index--) pending.push(combined[index]);
    }
  }
  const tail = [];
  let symlinks = 0;
  while (pending.length > 0) {
    const segment = pending.pop();
    if (segment === "..") {
      if (tail.length > 0) tail.pop();
      else current = path.dirname(current);
      continue;
    }
    if (tail.length > 0) { tail.push(segment); continue; }
    const next = path.join(current, segment);
    let status;
    try { status = fs.lstatSync(next); }
    catch (error) {
      // Inline scripts reach this check as arguments. Text too long to be a file name names no protected path.
      if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) { tail.push(segment); continue; }
      throw error;
    }
    if (status.isSymbolicLink()) {
      symlinks += 1;
      if (symlinks > 40) {
        const loop = new Error("Too many levels of symbolic links");
        loop.code = "ELOOP";
        throw loop;
      }
      const link = splitParts(fs.readlinkSync(next));
      if (isAbsoluteRoot(link.root)) {
        current = effectiveRoot(link.root, current);
        tail.length = 0;
      }
      for (let index = link.segments.length - 1; index >= 0; index--) pending.push(link.segments[index]);
      continue;
    }
    current = next;
  }
  let real = current;
  try { real = fs.realpathSync(current); }
  catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
  return tail.length > 0 ? path.join(real, ...tail) : real;
};
const within = (value, root) => { if (process.platform !== "linux") { value = value.toLowerCase(); root = root.toLowerCase(); } return value === root || value.startsWith(root + path.sep); };
let blockedRelative = "";
let blockedPath = "";
let blockedInstaller = "";
const match = (value, ancestors = false, base = cwd) => {
  const absolute = path.resolve(base, expand(value));
  const actual = physical(value, base);
  const absoluteExempt = exemptPaths.some((root) => within(absolute, root));
  const actualExempt = exemptPaths.some((root) => within(actual, physical(root)));
  const actualProtected = actualExempt ? undefined : protectedPaths.find((root) => within(actual, physical(root)) || (ancestors && within(physical(root), actual)));
  const absoluteProtected = absoluteExempt ? undefined : protectedPaths.find((root) => within(absolute, root) || (ancestors && within(root, absolute)));
  const root = actualProtected ?? absoluteProtected;
  if (root) {
    blockedRelative = actualProtected ? path.relative(physical(root), actual) : path.relative(root, absolute);
    blockedPath = absolute;
  }
  return root;
};
const writeTool = /(write|edit|patch|create|delete|move|replace)/i.test(tool);
const shellTool = /(bash|shell|terminal|execute|exec|command)/i.test(tool);
let blocked;
if (writeTool) {
  const visit = (value, key = "") => {
    if (typeof value === "string" && /^(file_?path|path|target_?file|target|destination|old_path|new_path)$/i.test(key)) blocked ??= match(value, /delete|move/i.test(tool));
    else if (value && typeof value === "object") for (const [name, child] of Object.entries(value)) visit(child, name);
  };
  visit(args);
  // Codex sends patch text in command; OMP uses hashline headers in input.
  const patch = args?.patch ?? args?.input ?? args?.command ?? textInput;
  for (const entry of String(patch).matchAll(/^\\*\\*\\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) blocked ??= match(entry[1]);
  for (const entry of String(patch).matchAll(/^\\[([^\\n]+)#[a-fA-F0-9]{4}\\]$/gm)) blocked ??= match(entry[1]);
  for (const entry of String(patch).matchAll(/^MV (?:"([^"]+)"|(.+))$/gm)) blocked ??= match(entry[1] ?? entry[2]);
}
if (shellTool) {
  const scripts = [{ command: expand(String(args?.command ?? args?.CommandLine ?? args?.cmd ?? raw.command ?? "")), directory: cwd }];
  for (const { command, directory } of scripts) {
    cwd = directory;
    // Canonfig's installer and sync commands are the explicit write boundary.
    const canonfig = /^\\s*canonfig\\s+(?:shield\\s+(?:install|ingest|review|add-plugin)|sync\\s+--apply)(?:\\s|$)/.test(command) && !/[;|&\\n<>\`]|\\$\\(/.test(command);
    if (canonfig) continue;
    // Paths alone are not writes: agents must still be able to read projected instructions.
    const unquote = word => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single);
    // Find the executable behind assignments and common wrappers before classifying its arguments.
    const executable = (words) => {
      let i = 0;
      while (i < words.length) {
        if (/^(?:if|then|elif|else|while|until|do|!|\\{)$/.test(words[i]) || /^[A-Za-z_]\\w*=/.test(words[i])) { i++; continue; }
        const name = path.basename(words[i++]);
        if (!["env", "sudo", "command", "exec", "nohup"].includes(name)) return { name, args: words.slice(i) };
        while (words[i]?.startsWith("-")) {
          const option = words[i++];
          if (option === "--") break;
          if (name === "env" && ["-u", "--unset", "-C", "--chdir"].includes(option)
            || name === "sudo" && /^(?:-[ughpCDrtT]|--(?:user|group|host|prompt|close-from|chdir|role|type|command-timeout))$/.test(option)
            || name === "exec" && option === "-a") i++;
        }
      }
      return { name: "", args: [] };
    };
    // Keep quotes until operators have been classified. A redirect belongs to the directory
    // of its command, before any subsequent cd or return from a subshell.
    const tokens = command.match(/(?:"[^"]*"|'[^']*'|[^\\s"';|&()<>]+)+|>>?|&&|\\|\\||[;|&()\\n]/g) ?? [];
    const commands = [];
    const parents = [], branches = [];
    // Keep each directory paired with its own variable bindings. Subshells share
    // the initial state, but assignments only affect the branch that executes them.
    let states = new Set([{ directory, bindings: new Map() }]), skippedSuccess = [], skippedFailure = [];
    let words = [], compound = false;
    const operand = (word, bindings) => word.replace(/^(of=)?\\$(?:\\{(\\w+)\\}|(\\w+))/, (ref, prefix, braced, plain) => {
      const value = bindings.get(braced ?? plain);
      return value === undefined ? ref : (prefix ?? "") + value;
    });
    // Paths through a script can converge. Count distinct values, regardless of assignment order.
    const distinctStates = candidates => {
      if (candidates.size < 2) return candidates;
      const unique = new Map();
      for (const state of candidates) {
        const keys = [...state.bindings.keys()].sort();
        unique.set(JSON.stringify([state.directory, keys.map(key => [key, state.bindings.get(key)])]), state);
      }
      return new Set(unique.values());
    };
    for (let i = 0; i <= tokens.length; i++) {
      const token = tokens[i];
      // Keep the states from each arm of an if, including the path where no arm runs.
      if (!words.length) {
        if (token === "if") branches.push({ entry: states, exits: new Set(), otherwise: false });
        const branch = branches.at(-1);
        if (branch && token === "then") branch.entry = states;
        if (branch && (token === "else" || token === "elif")) {
          for (const state of states) branch.exits.add(state);
          states = branch.entry;
          branch.otherwise = token === "else";
        }
        if (branch && token === "fi") {
          branches.pop();
          states = new Set([...states, ...branch.exits, ...(branch.otherwise ? [] : branch.entry)]);
          compound = true;
          continue;
        }
      }
      if (token === ">" || token === ">>") {
        if (tokens[i + 1] && tokens[i + 1] !== "&") {
          const target = unquote(tokens[i + 1]);
          for (const state of states) blocked ??= match(operand(target, state.bindings), false, state.directory);
        }
        i++;
        continue;
      }
      if (token && !/^[;|&()\\n]/.test(token)) {
        words.push(unquote(token));
        continue;
      }
      // A completed subshell also has an exit status, even with no words after the closing parenthesis.
      if (words.length || compound) {
        const success = new Set(skippedSuccess), failure = new Set(skippedFailure);
        for (const state of states) {
          const { name, args } = executable(words.map(word => operand(word, state.bindings)));
          let next = state;
          if (!name && words.length) {
            const bindings = new Map(state.bindings);
            for (const word of words) {
              const assignment = word.match(/^([A-Za-z_]\\w*)=(.*)$/);
              if (assignment) bindings.set(assignment[1], expand(operand(assignment[2], bindings)));
            }
            next = { ...state, bindings };
          } else if (name === "cd") {
            const target = expand(args.find(arg => !arg.startsWith("-")) ?? home);
            const logical = path.resolve(state.directory, target);
            const phys = physical(target, state.directory);
            const physicalOnly = args.some(arg => /^-[^-]*P/.test(arg));
            next = { ...state, directory: phys };
            if (!physicalOnly && logical !== phys) success.add({ ...state, directory: logical });
          } else if (name) {
            commands.push({ name, args, directory: state.directory });
          }
          success.add(next);
          failure.add(name === "cd" ? state : next);
        }
        compound = false;
        states = distinctStates(token === "&&" ? success : token === "||" ? failure : new Set([...success, ...failure]));
        skippedSuccess = token === "||" ? success : [];
        skippedFailure = token === "&&" ? failure : [];
        // Too many branches to follow. What was read so far is still checked; the rest runs unchecked.
        if (states.size > 64) break;
        words = [];
      }
      if (token === "(") {
        parents.push({ states, skippedSuccess, skippedFailure });
        skippedSuccess = skippedFailure = [];
      }
      if (token === ")" && parents.length) {
        ({ states, skippedSuccess, skippedFailure } = parents.pop());
        compound = true;
      }
    }
    const mutates = (name, args) =>
      /^(?:mkdir|touch|rm|install|tee|ln|chmod|chown|truncate|Set-Content|Add-Content|Remove-Item|New-Item)$/i.test(name)
      || (name === "sed" && args.some(arg => arg.startsWith("-i") || /^--in-place(?:=|$)/.test(arg)))
      || (/^(?:node|python[0-9.]*|perl|ruby)$/i.test(name) && args.some(arg => /^-[ec]/.test(arg)))
      || /^(?:writeFile|write_text|write_bytes|appendFile)$/.test(name);
    const checkTransfer = (name, words) => {
      const operands = [];
      const moving = name === "mv";
      let directory, literal = false, exact = false, recursive = moving;
      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (literal || !word.startsWith("-") || word === "-") operands.push(word);
        else if (word === "--") literal = true;
        else if (word === "--target-directory") directory = words[++i];
        else if (word.startsWith("--target-directory=")) directory = word.slice(19);
        else if (word === "--recursive" || word === "--archive") recursive = true;
        else if (word === "--no-target-directory") exact = true;
        else if (word === "--suffix") i++;
        else if (!word.startsWith("--")) {
          // A short option that takes a value consumes the rest of its group or the next word.
          for (let j = 1; j < word.length; j++) {
            if ("rRa".includes(word[j])) recursive = true;
            if (word[j] === "T") exact = true;
            if (word[j] === "t" || word[j] === "S") {
              const value = word.slice(j + 1) || words[++i];
              if (word[j] === "t") directory = value;
              break;
            }
          }
        }
      }
      const destination = directory ?? operands.pop();
      if (!destination) return;
      // A move removes each source tree. An existing destination directory only receives its named children.
      const resolvedDestination = physical(destination);
      const intoDirectory = !exact && (directory || fs.statSync(resolvedDestination, { throwIfNoEntry: false })?.isDirectory());
      if (!intoDirectory) blocked ??= match(destination, recursive);
      for (const source of operands) {
        if (moving) blocked ??= match(source, true);
        if (intoDirectory) blocked ??= match(path.join(resolvedDestination, path.basename(source)), recursive);
      }
    };
    for (const { name, args, directory } of commands) {
      cwd = directory;
      const commandName = name.toLowerCase();
      if (commandName === "cp" || commandName === "mv") checkTransfer(commandName, args);
      else if (commandName === "dd") {
        for (const arg of args) if (arg.startsWith("of=")) blocked ??= match(arg.slice(3));
      } else if (mutates(name, args)) {
        const destructive = /^(?:rm|Remove-Item)$/i.test(name);
        for (const token of args) {
          if (!token || (token.startsWith("-") && !token.includes("="))) continue;
          blocked ??= match(token.replace(/^(?:--?)?[A-Za-z_][A-Za-z0-9_-]*=/, ""), destructive);
        }
      }
      const program = name.replace(/\\.(cmd|exe)$/i, "");
      // Only a shell's command argument is executable text. Leave ordinary quoted examples alone.
      if (/^(?:sh|bash|dash|zsh|ksh)$/.test(program)) {
        for (const [index, option] of args.entries()) {
          if (!option.startsWith("-") || option === "--") break;
          if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(option)) {
            if (args[index + 1]) scripts.push({ command: args[index + 1], directory });
            break;
          }
        }
        continue;
      }
      const argv = program === "npx" || program === "bunx" ? args.filter(arg => arg !== "--yes" && arg !== "-y") : [program, ...args];
      const phrase = argv.slice(0, 4).join(" ");
      const installer = phrase.match(/^(?:skills(?:@[a-zA-Z0-9.^~+-]+)? (?:add|install)|(?:claude|codex|gemini|qwen) (?:mcp add|plugins? (?:install|add|marketplace add)|extensions (?:install|link)))(?: |$)/);
      if (installer) {
        blocked ??= "installer";
        blockedInstaller ||= installer[0].trim().replace(/^skills@\\S+ /, "skills ");
      }
    }
  }
}
if (blocked) {
  const entry = { kind: "blocked", harness };
  if (blockedPath) entry.path = within(blockedPath, home) ? "~" + blockedPath.slice(home.length) : blockedPath;
  else if (blockedInstaller) entry.installer = blockedInstaller;
  record(entry);
  const category = protectedPaths.includes(blocked) && /[/\\\\]skills$/.test(blocked) ? "skills/" + blockedRelative : "";
  const reason = instructionPaths.includes(blocked)
    ? "Canonfig Shield blocked an edit to global instructions. Edit " + path.join(destination, "AGENTS.md") + " instead. Run canonfig sync --apply afterward. Never publish automatically."
    : "Canonfig Shield blocked a harness installation. Write authored content to " + path.join(destination, category) + "; for installers run canonfig shield install -- <original command>. Run canonfig sync --apply afterward. Native plugins need canonfig shield review before activation. Never publish automatically.";
  console.log(JSON.stringify({ decision: "deny", reason }));
  process.exit(2);
}
`;

export interface ShieldGuard { readonly digest: string; readonly path: string; readonly source: string }

export const shieldModel = async (model: CanonicalModel, context: RootContext, scope: "canonical" | "local", keptSkills: ReadonlyArray<string>): Promise<CanonicalModel & { readonly guard: ShieldGuard }> => {
  if (model.hooks.some((hook) => hook.id === shieldHookId) || model.skills.some((skill) => skill.name === shieldHookId)) {
    throw new Error(`${shieldHookId} is reserved while Shield is enabled`);
  }
  const destination = scope === "local" ? context.join(model.folder, "local") : model.folder;
  const instructionPaths = model.harnesses.flatMap((harness) => adapterFor(harness).layout(context, model).surfaces
    .filter((surface) => surface.id === "instructions").map((surface) => surface.target));
  const instructions = `## Canonfig Shield\n\nInstall skills, MCP servers and native plugins through \`canonfig shield install -- <original command>\`. Never install into harness configuration folders or ~/.agents. Edit global instructions in ${context.join(destination, "AGENTS.md")}. Author skills under ${destination}/skills/, documents in the matching category, and MCP entries in ${destination}/${scope === "local" ? "local.jsonc" : "canonfig.jsonc"}. Run \`canonfig sync --apply\` after changes. Review native plugin bytes with \`canonfig shield review <id> --digest <sha256> --reviewer <name>\` before activation. Redirected changes are not permission to publish.\n`;
  const source = guardSource(
    shieldPaths(model, context), await shieldExemptPaths(model, context, keptSkills),
    instructionPaths, context.home, destination, context.join(model.folder, ...shieldLogSegments),
  );
  const digest = sha256Hex(source);
  const guard = { source, digest, path: context.join(model.folder, ".runtime", `shield.${digest}.mjs`) };
  return {
    ...model,
    guard,
    instructions: `${model.instructions === undefined ? "" : model.instructions + "\n"}${instructions}`,
    skills: [...model.skills, { name: shieldHookId, description: "Install agent configuration through Canonfig without contaminating harness folders.",
      files: [{ path: "SKILL.md", executable: false, content: new TextEncoder().encode(`---\nname: ${shieldHookId}\ndescription: Install skills, MCP servers and native plugins through Canonfig.\n---\n\n${instructions}`) }] }],
    hooks: [{ id: shieldHookId, event: "before_tool", matcher: { capabilities: [], tools: [] },
      // A slow or broken check must not hold up or stop the agent: sync imports whatever it misses.
      run: ["node", guard.path], timeoutMs: 2000, onFailure: "ignore" }, ...model.hooks],
  };
};
