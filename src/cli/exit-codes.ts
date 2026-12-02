export const CliExitCode = {
  success: 0,
  internal: 1,
  usageOrConfiguration: 2,
  humanActionRequired: 3,
  conflictOrDrift: 4,
  authenticationOrRevocation: 5,
  transport: 6,
  verificationOrApplyFailure: 7,
} as const;

export type CliExitCode = (typeof CliExitCode)[keyof typeof CliExitCode];

const failureExitCodes = {
  "internal": CliExitCode.internal,
  "usage-or-configuration": CliExitCode.usageOrConfiguration,
  "human-action-required": CliExitCode.humanActionRequired,
  "conflict-or-drift": CliExitCode.conflictOrDrift,
  "authentication-or-revocation": CliExitCode.authenticationOrRevocation,
  "transport": CliExitCode.transport,
  "verification-or-apply-failure": CliExitCode.verificationOrApplyFailure,
} as const;

export type CliFailureCategory = keyof typeof failureExitCodes;
export const cliFailureCategories = Object.keys(failureExitCodes) as ReadonlyArray<CliFailureCategory>;

export const exitCodeForFailure = (category: CliFailureCategory): Exclude<CliExitCode, 0> =>
  failureExitCodes[category];

export const failureCategoryForExitCode = (exitCode: Exclude<CliExitCode, 0>): CliFailureCategory => {
  const category = cliFailureCategories.find((category) => exitCodeForFailure(category) === exitCode);
  if (category === undefined) throw new RangeError(`Unknown CLI exit code: ${exitCode}`);
  return category;
};
