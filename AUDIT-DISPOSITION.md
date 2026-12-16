# Development dependency review

Reviewed on 2026-12-16 with Node 24.24.0 and npm 11.21.3. The SHA-256
of the root lockfile is `27b536849cf374aa05444855800247c649ef688b3fe9cd33409384a4b576e279`.

Run `npm run audit:report` to refresh `coverage/npm-audit/runtime.json`
and `full.json`. CI uploads both as the `npm-audit` artifact. Counts are
for manual review. A network failure or an invalid report fails the job.

The production tree had zero findings. The full report listed 29 affected
packages (2 high, 25 moderate, 2 low). Five packages carry advisories
directly. The other 24 entries inherit findings through dependency chains.
The README check installs the optional adapters from a separate lockfile
in a temporary directory. Running `npm audit --workspaces=false` in
`scripts/examples` reported zero findings for the example tree.

## Decisions

- **npm and tar (high).** The release toolchain includes npm 11.21.3 with
  tar 7.5.22. The 23 tar entries concern archive parsing, resource exhaustion
  and extraction, including [link handling](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4)
  and [failed extraction](https://github.com/advisories/GHSA-25mm-r35j-6hgm).
  Installer exposure matters even when a package is development-only. Use
  the locked dependencies and the checked artifacts from the same build.
  Integrity checks detect substitution but cannot guarantee safe contents.
  The suggested semantic-release 21.1.2 downgrade would change the release
  toolchain. Track a patched npm bundle and retest pack parity, installation and recovery
  before changing the pinned toolchain. Review the residual risk before stable release.
- **glob and minimatch (moderate).** The affected paths run through npm,
  test-exclude and TypeDoc. The [pattern expansion](https://github.com/advisories/GHSA-g3hv-75wg-m249)
  and [ignore pattern](https://github.com/advisories/GHSA-qxr8-q827-836c)
  findings apply to tooling that processes paths and patterns. Keep project
  patterns under review and update these tools together with coverage and
  docs checks. Do not downgrade c8 or TypeDoc based on the audit suggestion.
- **semver (moderate).** The [range parser](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
  is present in 7.8.5. Our publish scripts call valid, prerelease and gt on
  individual versions. Other tooling also shares this dependency. Test a
  targeted 7.8.6 update separately with the release fixtures.
- **diff and Sinon (low).** Tests depend on Sinon, which pulls in diff 7.
  Project tests do not process user-supplied patches with the affected
  [patch APIs](https://github.com/advisories/GHSA-73rr-hh4g-fpgx).
  Recheck the dependency on the next Sinon update.

No automated dependency fixes were applied. Refresh this review after
lockfile changes and before a stable release.
