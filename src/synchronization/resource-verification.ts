import { Effect, Schema } from "effect";
import { dirname, isAbsolute, resolve, win32 } from "node:path";

import { CredentialReference } from "../domain/brand.ts";
import {
  McpQualificationReceipt,
  mcpQualificationReady,
  type McpQualificationProbe,
  type McpQualificationStage,
  type McpQualificationStageEvidence,
} from "../domain/mcp-qualification.ts";
import type { VerificationInput } from "../domain/profile.ts";
import { parseTextComposition } from "../domain/text-composition.ts";
import {
  ExecutableNotFoundError,
  type MachineStateError,
} from "../machine/machine-state.errors.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { InstallDestinationHint, MachinePath } from "../machine/machine-state.types.ts";
import { directoryVerificationDigest, sha256Hex } from "../profile/profile-codec.ts";
import { binaryDestination } from "./binary-artifact.ts";
import {
  configFailureDetail,
  getConfigPath,
  parseConfigDocument,
  secretConfigMode,
} from "./config-codec.ts";
import { configValuesEqual } from "./config-value.ts";
import { toolInstallMethods } from "./installer-bindings.ts";
import { selectToolRecipe } from "./resource-plans.ts";
import {
  artifact,
  authoredResourceAnchor,
  decoder,
  inspectTextTarget,
  normalizeRelative,
  targetPath,
  type ResourceExecutionContext,
} from "./resource-rollback.ts";
import {
  InvalidArtifactError,
  InvalidExecutionPlanError,
  type SynchronizationExecutionInputError,
} from "./synchronization.errors.ts";

export interface ResourceVerification {
  readonly passed: boolean;
  readonly method: string;
  readonly observedDigest?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly qualification?: McpQualificationReceipt | undefined;
  /** Why a failed verification failed, when that is more than "it did not pass". */
  readonly reason?: string | undefined;
}

const verifyDigest = (
  target: string,
  desiredDigest: string,
  anchor?: MachinePath,
): Effect.Effect<ResourceVerification, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const path = yield* machine.normalizePath({ path: target });
    const kind = yield* machine.inspectPath(path, anchor).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        /\b(?:ENOENT|ENOTDIR)\b/u.test(error.message) ? Effect.succeed(undefined) : Effect.fail(error)),
    );
    if (kind?.kind !== "regular") {
      return {
        passed: false,
        method: `sha256:non-${kind?.kind ?? "absent"}`,
      };
    }
    const observed = yield* machine.digestFile({ path, anchor });
    return {
      passed: observed.value === desiredDigest,
      method: "sha256",
      observedDigest: observed.value,
    };
  });

export const verifyResource = (
  context: ResourceExecutionContext,
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError | MachineStateError, MachineState> => {
  const desired = context.desired;
  const verification = context.verification;
  if (verification.method === "mcp-qualification") {
    return verifyMcpQualification(context, verification);
  }
  if (verification.method === "command") {
    return verifyCommand(
      context,
      verification.command,
      verification.expectContains,
      verification.proves,
    );
  }
  if (verification.method === "symlink") {
    return verifySymlink(context, verification.target);
  }
  if (verification.method === "executable-present") {
    return verifyExecutable(context, verification.executable);
  }
  if (verification.method === "credential-present") {
    return verifyCredential(context, verification.reference);
  }
  const declaredDigest = verification.digest;
  switch (desired.kind) {
    case "file":
      return Effect.gen(function*() {
        const anchor = yield* authoredResourceAnchor(context.resource.id);
        const digest = yield* (context.resource.policy === "append-local"
          ? verifyAppendLocal(context, declaredDigest)
          : verifyDigest(context.resource.target, declaredDigest, anchor));
        if (!digest.passed) return digest;
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({
          path: context.resource.target,
        });
        const permissions = yield* machine.permissions(path, anchor);
        const kind = yield* machine.inspectPath(path, anchor);
        if (kind.kind !== "regular") {
          return {
            ...digest,
            passed: false,
            method: `${digest.method}+non-${kind.kind}`,
          };
        }
        return {
          ...digest,
          passed: desired.mode === undefined
            ? permissions.executableByOwner === desired.executable
            : permissions.mode === desired.mode,
          method: `${digest.method}+permissions`,
        };
      });
    case "skill":
    case "directory":
      return directoryVerificationDigest(desired.files) === declaredDigest
        ? verifyDirectory(context, [
          ...desired.files,
          ...(desired.directories ?? []).map((directory) => ({
            ...directory,
            digest: sha256Hex("canonfig:directory"),
            objectKind: "directory" as const,
          })),
        ])
        : Effect.succeed({
          passed: false,
          method: "declared-directory-digest",
        });
    case "config":
      return desired.digest === declaredDigest
        ? verifyConfig(context, desired.digest, desired.keys)
        : Effect.succeed({
          passed: false,
          method: "declared-config-digest",
        });
    case "tool":
    case "credential":
      return Effect.fail(new InvalidExecutionPlanError({
        message: `resource ${context.resource.id} has incompatible digest verification`,
      }));
  }
};

const verifyAppendLocal = (context: ResourceExecutionContext, declaredDigest: string) =>
  Effect.gen(function*() {
    const path = yield* targetPath(context.resource.target);
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    yield* inspectTextTarget(path, anchor);
    const machine = yield* MachineState;
    const bytes = yield* machine.readFile({ path, anchor, maximumBytes: context.limits.maximumFileBytes });
    const composition = yield* Effect.try({
      try: () => parseTextComposition(bytes),
      catch: (error) => new InvalidExecutionPlanError({ message: `cannot verify Source text: ${String(error)}` }),
    });
    const observedDigest = composition.kind === "managed" ? sha256Hex(composition.source) : undefined;
    return { passed: observedDigest === declaredDigest, method: "sha256-source", observedDigest };
  });

/** A tool's own install destinations come first for bare verifier names. */
const verifierInstallMethods = (context: ResourceExecutionContext) =>
  context.desired.kind === "tool"
    ? toolInstallMethods(context.desired.recipes)
    : Effect.succeed([]);

/** A selected binary's own name must resolve to the artifact, never a PATH shadow. */
const binaryVerifierPath = (context: ResourceExecutionContext, name: string) => Effect.gen(function*() {
  if (context.desired.kind !== "tool" || name.includes("/") || name.includes("\\")) return undefined;
  const machine = yield* MachineState;
  const platform = (yield* machine.userDirectories()).home.platform;
  const recipe = selectToolRecipe(context.desired, platform);
  if (recipe?.method !== "binary") return undefined;
  const normalizedName = platform === "windows" ? name.toLowerCase().replace(/\.exe$/u, "") : name;
  const packageName = platform === "windows" ? recipe.package.toLowerCase().replace(/\.exe$/u, "") : recipe.package;
  if (normalizedName !== packageName) return undefined;
  return (yield* binaryDestination(recipe).pipe(
    Effect.mapError((error) => new InvalidExecutionPlanError({ message: error.message })),
  )).path;
});

const missingVerifierReason = (error: ExecutableNotFoundError): string =>
  `verification executable ${error.executable} was not found (searched: ${
    error.searched.join(", ") || "no directories"
  })`;

const regularExecutablePath = (executable: MachinePath) => Effect.gen(function*() {
  const machine = yield* MachineState;
  let path = executable;
  for (let depth = 0; depth < 40; depth++) {
    const kind = yield* machine.inspectPath(path);
    if (kind.kind !== "symlink") return kind.kind === "regular" ? path : undefined;
    const target = yield* machine.readSymlink(path);
    path = yield* machine.normalizePath({
      path: path.platform === "windows"
        ? win32.resolve(win32.dirname(path.absolute), target)
        : resolve(dirname(path.absolute), target),
    });
  }
  return undefined;
});


const hasNativeWindowsLaunch = (header: string): boolean => {
  for (const match of header.matchAll(/"%(?:dp0%|~dp0%?)[\\/]?([^"\r\n]+\.exe)"/gi)) {
    if (!/^[\\/]?node\.exe$/i.test(match[1]!)) return true;
  }
  return false;
};

const resolveWindowsNativeShim = (
  executable: MachinePath,
  script: MachinePath,
  header: string,
  arguments_: ReadonlyArray<string>,
  methods: ReadonlyArray<InstallDestinationHint>,
  node: MachinePath,
  context: ResourceExecutionContext,
) =>
  Effect.gen(function*() {
    // Native cmd-shim output has no interpreter or control flow. Accept the
    // complete file, not a matching line inside arbitrary batch instructions.
    const launch = /^(?:@ECHO off\r?\n)?"%~dp0([^"\r\n]+\.exe)" %\*(?:\r?\n)*$/i.exec(header);
    const segments = launch?.[1]?.split(/[\\/]/);
    const recipes = context.desired.kind === "tool" ? context.desired.recipes : [];
    const ownsPackage = segments !== undefined && recipes.some((recipe) =>
      recipe.platform === "windows"
      && methods.some((hint) => hint.method === recipe.method && hint.installer?.absolute === node.absolute)
      && ["npm", "pnpm"].includes(recipe.method)
      && segments.join("/").startsWith(`node_modules/${recipe.package}/`)
    );
    if (segments === undefined || !ownsPackage || segments.some((segment) =>
      !/^[a-z0-9_@.-]+$/i.test(segment) || segment === "." || segment === ".." || segment.endsWith(".")
    )) {
      return yield* new InvalidExecutionPlanError({
        message: `npm verification shim has no unambiguous package-native launch: ${script.absolute}`,
      });
    }
    const machine = yield* MachineState;
    // Reject PATH shadows while reusing the installer's own destination rules.
    const approved = yield* machine.findExecutable({
      name: win32.basename(executable.absolute),
      installMethods: methods,
      searchPath: [],
    }).pipe(Effect.catchTag("ExecutableNotFoundError", () => Effect.succeed(undefined)));
    if (approved === undefined || approved.path.absolute.toLowerCase() !== script.absolute.toLowerCase()) {
      return yield* new InvalidExecutionPlanError({
        message: `npm verification native shim is outside its approved installation destinations: ${script.absolute}`,
      });
    }
    // Reject links and reparse points at every package-relative component,
    // so a lexically contained entrypoint cannot redirect outside its tree.
    let target = win32.dirname(script.absolute);
    for (const [index, segment] of segments.entries()) {
      target = win32.join(target, segment);
      const path = yield* machine.normalizePath({ path: target });
      const expected = index === segments.length - 1 ? "regular" : "directory";
      if ((yield* machine.inspectPath(path)).kind !== expected) {
        return yield* new InvalidExecutionPlanError({
          message: `npm verification native entrypoint is not a ${expected}: ${target}`,
        });
      }
    }
    return { executable: yield* machine.normalizePath({ path: target }), arguments: arguments_ };
  });

const resolveWindowsNodeShim = (
  script: MachinePath,
  header: string,
  arguments_: ReadonlyArray<string>,
  node: MachinePath,
): Effect.Effect<{ readonly executable: MachinePath; readonly arguments: ReadonlyArray<string> }, InvalidExecutionPlanError> => {
  // Decode only Node launch lines in npm/pnpm-generated shims; never execute
  // their shell text, expand environment expressions or run cmd.exe.
  const launch = /(?:^|[\s&|(])(?:node(?:\.exe)?|"%_prog%"|"%~dp0%?[\\/]node(?:\.exe)?")\s+"%(?:dp0%|~dp0%?)[\\/]([^"\r\n]+)"\s+%\*/gi;
  let entrypoint: string | undefined;
  for (const match of header.matchAll(launch)) {
    if (match[0].includes("%_prog%") && !/SET "_prog=node"/i.test(header)) continue;
    const relativeScript = match[1]!;
    if (relativeScript.includes("%") || win32.isAbsolute(relativeScript)) continue;
    const target = win32.resolve(win32.dirname(script.absolute), relativeScript);
    if (entrypoint !== undefined && entrypoint !== target) {
      return Effect.fail(new InvalidExecutionPlanError({ message: "npm verification shim has conflicting Node entrypoints" }));
    }
    entrypoint = target;
  }
  if (entrypoint === undefined) {
    return Effect.fail(new InvalidExecutionPlanError({
      message: `npm verification shim has no supported direct Node launch: ${script.absolute}`,
    }));
  }
  return Effect.succeed({ executable: node, arguments: [entrypoint, ...arguments_] });
};

const resolvePosixNodeShebang = (
  executable: MachinePath,
  script: MachinePath,
  header: string,
  arguments_: ReadonlyArray<string>,
  node: MachinePath,
): Effect.Effect<{ readonly executable: MachinePath; readonly arguments: ReadonlyArray<string> }, InvalidExecutionPlanError> => {
  const newline = header.indexOf("\n");
  const firstLine = newline < 0 ? header : header.slice(0, newline);
  const shebang = /^#![ \t]*(?:\/usr\/bin\/env[ \t]+(?:-S[ \t]+)?node|\/[^ \t]+\/node)(?:[ \t]+([^\r\n]*))?\r?$/.exec(firstLine);
  if (shebang === null) return Effect.succeed({ executable, arguments: arguments_ });
  const options = shebang[1]?.trim();
  if (options !== undefined && /["'\\]/.test(options)) {
    return Effect.fail(new InvalidExecutionPlanError({ message: "npm verification Node shebang requires a direct verification command" }));
  }
  return Effect.succeed({
    executable: node,
    arguments: [...(options ? options.split(/\s+/) : []), script.absolute, ...arguments_],
  });
};

/** npm scripts use their installer's Node; native npm shims run their package binary directly. */
const toolVerifierInvocation = (
  executable: MachinePath,
  arguments_: ReadonlyArray<string>,
  methods: ReadonlyArray<InstallDestinationHint>,
  context: ResourceExecutionContext,
) => Effect.gen(function*() {
  const node = methods.find((hint) =>
    (hint.method === "npm" || hint.method === "pnpm")
    && hint.installer !== undefined
    && /(?:^|[\\/])node(?:\.exe)?$/i.test(hint.installer.absolute)
  )?.installer;
  if (node === undefined) return { executable, arguments: arguments_ };
  const windowsShim = executable.platform === "windows" && /\.(?:cmd|bat)$/i.test(executable.absolute);
  if (executable.platform === "windows" && !windowsShim) return { executable, arguments: arguments_ };
  const machine = yield* MachineState;
  const script = yield* regularExecutablePath(executable);
  if (script === undefined) {
    return yield* new InvalidExecutionPlanError({
      message: `npm verification executable is not a regular file: ${executable.absolute}`,
    });
  }
  const header = decoder.decode(yield* machine.readFile(windowsShim
    ? { path: script, maximumBytes: 4096 }
    : { path: script, maximumBytes: Number.MAX_SAFE_INTEGER, prefixBytes: 4096 }));
  if (windowsShim) {
    return hasNativeWindowsLaunch(header)
      ? yield* resolveWindowsNativeShim(executable, script, header, arguments_, methods, node, context)
      : yield* resolveWindowsNodeShim(script, header, arguments_, node);
  }
  return yield* resolvePosixNodeShebang(executable, script, header, arguments_, node);
});

const verifyCommand = (
  context: ResourceExecutionContext,
  command: ReadonlyArray<string>,
  expectContains?: string,
  proves?: "client-load",
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const [name, ...arguments_] = command;
    if (name === undefined) {
      return yield* new InvalidExecutionPlanError({
        message: `resource ${context.resource.id} has an empty verification command`,
      });
    }
    const machine = yield* MachineState;
    const method = `${proves === "client-load" ? "client-load" : "command"}:${name}`;
    const bareName = !isAbsolute(name) && !win32.isAbsolute(name)
      && !name.includes("/") && !name.includes("\\");
    const binaryPath = yield* binaryVerifierPath(context, name);
    if (binaryPath !== undefined) {
      const presence = yield* verifyExecutable(context, binaryPath.absolute);
      if (!presence.passed) return { passed: false, method, reason: `Verification executable is missing or not executable: ${binaryPath.absolute}` };
    }
    const installMethods = binaryPath === undefined && bareName ? yield* verifierInstallMethods(context) : [];
    const executable = binaryPath !== undefined ? binaryPath : isAbsolute(name) || win32.isAbsolute(name)
      ? yield* machine.normalizePath({ path: name })
      : yield* machine.findExecutable({
        name,
        installMethods,
        includeSavedPath: true,
      }).pipe(
        Effect.map((found) => found.path),
        Effect.catchTag("ExecutableNotFoundError", (error) => Effect.succeed(error)),
      );
    if (executable instanceof ExecutableNotFoundError) {
      return { passed: false, method, reason: missingVerifierReason(executable) };
    }
    const invocation = bareName
      ? yield* toolVerifierInvocation(executable, arguments_, installMethods, context)
      : { executable, arguments: arguments_ };
    const result = yield* machine.runProcess({
      ...invocation,
      timeoutMilliseconds: context.limits.processTimeoutMilliseconds,
      maximumOutputBytes: context.limits.maximumProcessOutputBytes,
    });
    const output = `${decoder.decode(result.standardOutput)}${decoder.decode(result.standardError)}`;
    return {
      passed: result.exitCode === 0
        && (expectContains === undefined || output.includes(expectContains)),
      method,
      exitCode: result.exitCode ?? undefined,
    };
  });

const qualificationProbe = (
  context: ResourceExecutionContext,
  stage: McpQualificationStage,
  probe: McpQualificationProbe,
): Effect.Effect<McpQualificationStageEvidence, never, MachineState> =>
  verifyCommand(context, probe.command, probe.expectContains).pipe(
    Effect.match({
      onFailure: () => ({
        stage,
        status: "failed" as const,
        method: `command:${probe.command[0] ?? "missing"}`,
        operation: probe.operation,
      }),
      onSuccess: (result) => ({
        stage,
        status: result.passed ? "passed" as const : "failed" as const,
        method: result.method,
        operation: probe.operation,
        exitCode: result.exitCode,
      }),
    }),
  );

const verifyMcpQualification = (
  context: ResourceExecutionContext,
  qualification: Extract<VerificationInput, { readonly method: "mcp-qualification" }>,
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError, MachineState> =>
  Effect.gen(function*() {
    if (context.desired.kind !== "tool") {
      return yield* new InvalidExecutionPlanError({
        message: `MCP qualification targets non-tool resource ${context.resource.id}`,
      });
    }
    const detail = context.action.detail;
    const recipe = detail.kind === "install-tool" || detail.kind === "no-op"
      ? detail.provenance
      : undefined;
    if (recipe === undefined) {
      return yield* new InvalidExecutionPlanError({
        message: `MCP qualification for ${context.resource.id} has no pinned recipe provenance`,
      });
    }

    const exclusion = qualification.exclusion;
    const excludedStages = exclusion === undefined
      ? undefined
      : ([
        "installed",
        "launches",
        "protocol-compatible",
        "authenticated",
        "functional",
        "client-loaded",
        "canonfig-managed",
      ] as const).map((stage) => ({
        stage,
        status: "excluded" as const,
        method: "profile-exclusion",
        operation: exclusion.reason,
      }));
    let stages: ReadonlyArray<McpQualificationStageEvidence>;
    if (excludedStages !== undefined) {
      stages = excludedStages;
    } else {
      const installedResult = yield* verifyExecutable(context, recipe.entrypoint);
      const installed: McpQualificationStageEvidence = {
        stage: "installed",
        status: installedResult.passed ? "passed" : "failed",
        method: installedResult.method,
        operation: "inspect exact qualified entrypoint",
      };
      const launches = yield* qualificationProbe(context, "launches", qualification.launches);
      const protocol = yield* qualificationProbe(
        context,
        "protocol-compatible",
        qualification.protocolCompatible,
      );
      const prerequisiteByStage = new Map(
        (qualification.prerequisites ?? []).map((value) => [value.stage, value]),
      );
      const optionalStage = (
        stage: "authenticated" | "functional" | "client-loaded",
        probe: McpQualificationProbe | undefined,
      ) => {
        if (probe !== undefined) return qualificationProbe(context, stage, probe);
        const prerequisite = prerequisiteByStage.get(stage);
        const status = prerequisite?.disposition === "excluded"
          ? "excluded" as const
          : stage === "authenticated" && prerequisite === undefined
          ? "not-required" as const
          : "unresolved" as const;
        return Effect.succeed({
          stage,
          status,
          method: prerequisite === undefined ? "not-declared" : `local-${prerequisite.kind}`,
          operation: prerequisite?.instructions ?? `${stage} verification is not required`,
        });
      };
      const authenticated = yield* optionalStage("authenticated", qualification.authenticated);
      const functional = yield* optionalStage("functional", qualification.functional);
      const clientLoaded = yield* optionalStage("client-loaded", qualification.clientLoaded);
      stages = [
        installed,
        launches,
        protocol,
        authenticated,
        functional,
        clientLoaded,
        {
          stage: "canonfig-managed",
          status: "passed",
          method: "recipe-fingerprint",
          operation: recipe.fingerprint,
        },
      ];
    }
    const prerequisites = (qualification.prerequisites ?? []).map((prerequisite) => {
      const stage = stages.find((candidate) => candidate.stage === prerequisite.stage);
      return {
        kind: prerequisite.kind,
        stage: prerequisite.stage,
        status: prerequisite.disposition === "excluded"
          ? "excluded" as const
          : stage?.status === "passed"
          ? "satisfied" as const
          : "unresolved" as const,
        instructions: prerequisite.instructions,
      };
    });
    const receipt = McpQualificationReceipt.make({
      schema: "canonfig.mcp-qualification/v1",
      resource: context.resource.id,
      target: qualification.target,
      recipe,
      stages,
      prerequisites,
      ready: mcpQualificationReady(stages),
      recordedAt: new Date().toISOString(),
    });
    return {
      passed: stages.every((stage) => stage.status !== "failed"),
      method: `mcp-qualification:${qualification.target}`,
      qualification: receipt,
    };
  });

const verifyExecutable = (
  context: ResourceExecutionContext,
  executable: string,
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const method = `executable:${executable}`;
    const binaryPath = yield* binaryVerifierPath(context, executable);
    if (binaryPath !== undefined) return yield* verifyExecutable(context, binaryPath.absolute);
    // An explicit path must resolve to the executable at that exact location.
    // npm's POSIX global bin entries are symlinks to scripts in its package
    // tree; inspectPath and permissions intentionally use lstat, so resolve
    // only this verification path before checking the final file's mode.
    if (executable.includes("/") || executable.includes("\\")) {
      return yield* Effect.gen(function*() {
        const path = yield* regularExecutablePath(
          yield* machine.normalizePath({ path: executable }),
        );
        if (path === undefined) return { passed: false, method };
        if (path.platform === "windows") return { passed: true, method };
        const permissions = yield* machine.permissions(path);
        return { passed: (permissions.mode & 0o111) !== 0, method };
      }).pipe(Effect.catch(() => Effect.succeed({ passed: false, method })));
    }
    return yield* machine.findExecutable({
      name: executable,
      installMethods: yield* verifierInstallMethods(context),
      includeSavedPath: true,
    }).pipe(
      Effect.as<ResourceVerification>({ passed: true, method }),
      Effect.catch((error) =>
        Effect.succeed({
          passed: false,
          method,
          reason: error instanceof ExecutableNotFoundError ? missingVerifierReason(error) : undefined,
        })
      ),
    );
  });

const verifyCredential = (
  context: ResourceExecutionContext,
  referenceValue: string,
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const reference = yield* Schema.decodeUnknownEffect(CredentialReference)(
      referenceValue,
    ).pipe(
      Effect.mapError((error) =>
        new InvalidExecutionPlanError({ message: String(error) })
      ),
    );
    const machine = yield* MachineState;
    return yield* machine.loadCredential({ reference }).pipe(
      Effect.as({ passed: true, method: `credential:${referenceValue}` }),
      Effect.catch(() =>
        Effect.succeed({ passed: false, method: `credential:${referenceValue}` })
      ),
    );
  });

const verifySymlink = (
  context: ResourceExecutionContext,
  target: string,
): Effect.Effect<ResourceVerification, MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const machine = yield* MachineState;
    const path = yield* machine.normalizePath({ path: context.resource.target });
    return yield* machine.readSymlink(path, anchor).pipe(
      Effect.map((observed) => ({
        passed: observed === target,
        method: "symlink-target",
      })),
      Effect.catch(() =>
        Effect.succeed({ passed: false, method: "symlink-target" })
      ),
    );
  });

const verifyDirectory = (
  context: ResourceExecutionContext,
  files: ReadonlyArray<{
    readonly path: string;
    readonly digest: string;
    readonly mode: number;
    readonly objectKind?: "directory" | undefined;
    readonly symlinkTo?: string | undefined;
  }>,
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const root = yield* targetPath(context.resource.target);
    const machine = yield* MachineState;
    const rootKind = yield* machine.inspectPath(root, anchor).pipe(
      Effect.catchTag("MachineFilesystemError", (error) =>
        error.message.includes("ENOENT")
          ? Effect.succeed(undefined)
          : Effect.fail(error)
      ),
    );
    if (rootKind === undefined) {
      return { passed: false, method: "directory-root-missing" };
    }
    if (rootKind.kind !== "directory") {
      return {
        passed: false,
        method: `directory-root-non-${rootKind.kind}`,
      };
    }
    if (context.desired.kind === "directory" || context.desired.kind === "skill") {
      const rootPermissions = yield* machine.permissions(root, anchor);
      if (rootPermissions.mode !== (context.desired.mode ?? 0o700)) {
        return { passed: false, method: "directory-root-permissions" };
      }
    }
    const observations = yield* Effect.forEach(files, (file) =>
      Effect.gen(function*() {
      const path = yield* normalizeRelative(root, file.path);
      const kind = yield* machine.inspectPath(path, anchor);
      if (file.objectKind === "directory") {
        if (kind.kind !== "directory") {
          return { expected: file.digest, observed: undefined, mode: -1, expectedMode: file.mode };
        }
        const permissions = yield* machine.permissions(path, anchor);
        return { expected: file.digest, observed: file.digest, mode: permissions.mode, expectedMode: file.mode };
      }
      if (file.symlinkTo !== undefined) {
        const target = kind.kind === "symlink"
          ? yield* machine.readSymlink(path, anchor)
          : undefined;
        return {
          expected: file.digest,
          observed: target === file.symlinkTo ? file.digest : undefined,
          mode: file.mode,
          expectedMode: file.mode,
        };
      }
      if (kind.kind !== "regular") {
        return {
          expected: file.digest,
          observed: undefined,
          mode: -1,
          expectedMode: file.mode,
        };
      }
      const observed = yield* machine.digestFile({ path, anchor });
      const permissions = yield* machine.permissions(path, anchor);
      const finalKind = yield* machine.inspectPath(path, anchor);
        return {
          expected: file.digest,
          observed: finalKind.kind === "regular" ? observed.value : undefined,
          mode: permissions.mode,
          expectedMode: file.mode,
        };
      }), {
      concurrency: context.limits.verificationConcurrency,
    });
    const mismatch = observations.find((observation) =>
      observation.observed !== observation.expected
      || observation.mode !== observation.expectedMode
    );
    if (mismatch !== undefined) {
      return {
        passed: false,
        method: "directory-sha256",
        observedDigest: mismatch.observed,
      };
    }
    return { passed: true, method: "directory-sha256" };
  });

const verifyConfig = (
  context: ResourceExecutionContext,
  digest: string,
  keys: ReadonlyArray<string>,
): Effect.Effect<ResourceVerification, SynchronizationExecutionInputError | MachineStateError, MachineState> =>
  Effect.gen(function*() {
    const anchor = yield* authoredResourceAnchor(context.resource.id);
    const desiredBytes = yield* artifact(context.artifacts, digest);
    if (context.desired.kind !== "config") {
      return yield* new InvalidExecutionPlanError({
        message: `config verification targets non-config ${context.resource.id}`,
      });
    }
    const desired = yield* Effect.try({
      try: () =>
        parseConfigDocument(
          context.desired.kind === "config" ? context.desired.format : "json",
          decoder.decode(desiredBytes),
        ),
      catch: (error) =>
        new InvalidArtifactError({ digest, message: String(error) }),
    });
    const holdsSecrets = context.desired.holdsSecrets === true;
    const machine = yield* MachineState;
    const path = yield* machine.normalizePath({ path: context.resource.target });
    const observedBytes = yield* machine.readFile({
      path,
      anchor,
      maximumBytes: context.limits.maximumFileBytes,
    });
    const observed = yield* Effect.try({
      try: () =>
        parseConfigDocument(
          context.desired.kind === "config" ? context.desired.format : "json",
          decoder.decode(observedBytes),
        ),
      catch: (error) =>
        new InvalidExecutionPlanError({
          message: `cannot verify non-object config ${context.resource.target}: ${
            configFailureDetail(holdsSecrets || context.previouslyHeldSecrets === true, String(error))
          }`,
        }),
    });
    // Key order is not compared: digests use a canonical sorted form and the
    // follower file keeps the order its author wrote.
    const passed = keys.every((key) =>
      configValuesEqual(getConfigPath(observed, key), getConfigPath(desired, key))
    );
    if (!holdsSecrets) return { passed, method: "config-keys" };
    const permissions = yield* machine.permissions(path, anchor);
    return { passed: passed && permissions.mode === secretConfigMode, method: "config-keys+permissions" };
  });

