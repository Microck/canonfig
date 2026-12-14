# Canonfig updates

`canonfig update` updates a user-owned global npm installation of `@microck/canonfig`
directly from the official npm registry. Checks and applies, including the browser
Version page, offer the newest stable release in the installed major version.
Prereleases are never eligible.

Source Machines and Follower Machines only pair on the same `major.minor`, so update
every machine after a minor or major change. A new major may refuse older state.
Follow its startup refusal's recovery instructions before replacing an older build.
Updates are independent of skill and configuration sync.

This build uses state format 10 and does not convert earlier Canonfig databases.
If startup says the state came from an earlier version, move
`~/.canonfig/state.sqlite` aside and set the machine up again.

Source-driven Follower Updates let a Source roll out its own exact stable release to
all active enrolled followers. See [Roll out the Source's release](#roll-out-the-sources-release).

## Supported installations

Use a user-owned global npm prefix under your own home, with Node.js 24.15+ or 26+
and the official npm CLI installed. System-wide/admin prefixes, project installs,
checkouts, Homebrew-managed packages, and other package managers are unsupported.
The updater never elevates permissions. It automatically discovers the official npm
CLI beside the running Node executable or on `PATH`, queries only the official npm
registry, ignores project/user/global npmrc configuration, and verifies the package's
SHA-512 integrity before swapping the installed package.

## Check and apply

```sh
canonfig update status
canonfig update check
canonfig update apply
canonfig update apply --apply
```

`check` and `apply` without `--apply` preview the newest stable release in the
installed major. A newer major is reported, not selected; install a newer major
explicitly with `npm install --global @microck/canonfig@<version>`.

`apply --apply` acquires an exclusive updater lock, refuses while an incomplete sync
run exists, stages and verifies the candidate release, and atomically swaps the
package directory while keeping a backup of the previous installation for recovery.
After successful activation, restart any running `canonfig ui`, `canonfig watch`, or
Source service to run the newly installed build.

## Update from the browser

Open the Version page in Settings in `canonfig ui`. The same installation checks,
same-major selection, and recovery rules apply as in the terminal.

1. Check for an eligible stable release in the same major, then apply it. The page
   reports checking, staging, verifying, activating, and complete phases, with the
   selected version once known. Newer majors are reported but never selected here.
2. After a successful update, run `canonfig ui` again in your terminal and open
   its new launch URL. The old server delivers the result before it exits and
   frees its port. It does not restart itself or other services.

Failed operations preserve the CLI's exact message and Human Action Required exit
code 3.

## Roll out the Source's release

Both machines need a user-owned global npm installation. Every active enrolled
follower accepts updates from its Source automatically, with no local opt-in step.

Update the Source with `canonfig update apply --apply` and restart its service, then
start a rollout on the Source:

```sh
canonfig source update
canonfig source update --apply
canonfig source update status --json
canonfig source update stop --apply
```

Without `--apply`, start and stop only preview their result. The Source's Version
page exposes the same start, stop, and per-follower status controls.

Only the Source's exact stable release is eligible. Each follower independently
verifies the Source signature on the directive, fetches the release from the official
npm registry, checks its SHA-512 integrity, stages and swaps the package, restarts
under the newly installed binary, and performs the requested `canonfig sync --apply`.
Plan-only syncs and browser syncs do not install packages.

If the Source cannot answer the fleet check, the sync reports that the check was
deferred and continues with configuration synchronization. Active or incomplete
synchronization runs defer activation. A failed health check halts the rollout;
rollback is manual. Stop prevents further followers from receiving directives while
leaving installed releases and applied configuration in place.
