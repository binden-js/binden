# binden [![CI Status](https://github.com/binden-js/binden/actions/workflows/ci.yml/badge.svg)](https://github.com/binden-js/binden/actions/workflows/ci.yml) [![Coverage Status](https://coveralls.io/repos/github/binden-js/binden/badge.svg?branch=main)](https://coveralls.io/github/binden-js/binden?branch=main) [![code style: prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg)](https://github.com/prettier/prettier) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](https://github.com/binden-js/binden/blob/main/CODE_OF_CONDUCT.md) [![semantic-release](https://img.shields.io/badge/semantic--release-conventional--commits-e10079.svg?logo=semantic-release)](https://github.com/semantic-release/semantic-release) [![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow.svg)](https://conventionalcommits.org)

A simple HTTP server framework and its official packages. All packages live in this repository as
[npm workspaces](https://docs.npmjs.com/cli/using-npm/workspaces) and are released together with
the same version.

| Package                                       | Description                             | License |
| --------------------------------------------- | --------------------------------------- | ------- |
| [`binden`](packages/binden)                   | A simple HTTP server framework          | MIT     |
| [`@binden/logger`](packages/logger)           | A simple logger (based on `pino`)       | MIT     |
| [`@binden/body`](packages/body)               | Body parser middleware                  | MIT     |
| [`@binden/compression`](packages/compression) | Compression middleware                  | MIT     |
| [`@binden/multipart`](packages/multipart)     | `multipart/form-data` parser middleware | MIT     |

## Documentation

- [API documentation](https://binden-js.github.io/binden/) of every package, and the README of
  each package (linked above) for its usage;
- [Migrating to binden 4](MIGRATION-4.md): from `binden` 2 and the earlier releases of the
  `@binden/*` packages;
- [Running binden in production](PRODUCTION.md): timeouts, graceful shutdown, reverse proxies,
  limits, logging, static files, compression, server-sent events and security headers;
- [Contributing](CONTRIBUTING.md), and [reporting a vulnerability](SECURITY.md).

## Development

The repository requires Node.js `>=24.14.1` and npm `>=11.11.0` (its own `engines`). The published
packages require only Node.js `>=24.14.1`: they declare no npm version, and any npm that supports
that Node.js installs them.

```bash
npm install               # installs all workspaces and builds them (`prepare`)
npm run build             # type checks and compiles every workspace (including tests)
npm test                  # node:test (via tsx) in every workspace
npm run coverage          # tests with c8 coverage (coverage/lcov.info)
npm run eslint            # type-aware ESLint for the whole repository
npm run test:tooling      # the tests of the release scripts and the tooling (scripts/*.test.mjs)
npm run docs:build        # TypeDoc for all packages (docs/)
npm run pack:check        # the files that every package publishes (scripts/pack-files.json)
npm run consumer:check    # the packed packages and the README examples in a fresh project
npm run release:rehearsal # the next version, its release notes and its archives, without releasing
npm run ci:all            # everything CI runs
```

Commands for a single package: `npm test -w packages/binden`.

`npm run pack:check` and `npm run consumer:check` pack the workspaces of the working tree. CI checks
the archives of the release rehearsal instead (in the `package` job: from the commit, with the next
version and its `gitHead`), the very archives that the release job publishes, without packing them
again:

```bash
npm run release:rehearsal -- <dir>                 # keeps the archives and their manifest in <dir>
node scripts/pack-check.mjs --tarballs <dir>
node scripts/consumer-check.mjs --tarballs <dir>
```

`npm run consumer:check` runs a consumer of the packed packages against a real server, but only
type checks the TypeScript examples of the READMEs: the placeholders that they use (`app`,
`context`, …) are declared, and their behaviour is not tested.

Packages consume each other through the compiled `dist/` (`@binden/body`, `@binden/compression` and
`@binden/multipart` import `binden`, which imports `@binden/logger`): run `npm run build` after
changing a package that others depend on.

## Dependencies

Dependencies are kept at their latest versions, except:

- **TypeScript 7.** The repository is built with TypeScript 6: typescript-eslint and TypeDoc support
  TypeScript up to 6.0 and need the JavaScript API of the compiler, which the native TypeScript 7
  does not provide yet. The packages work with TypeScript 7: `npm run consumer:check` type checks
  the packed packages and the README examples with it too.
- **`@types/node` 26.** The type definitions follow the oldest supported Node.js (24), so that an API
  added later cannot be used by accident (the tests run on Node.js 24 and 26).
- **`conventional-changelog-conventionalcommits` 10.** semantic-release 25 generates the release
  notes with `conventional-changelog-writer` 8, and the version 10 of the preset requires the
  version 9 of the writer (the release fails).

Dependabot does not propose these versions (TypeScript 7 and later, `@types/node` 25 and later, and
the preset 10 and later: see `ignore` in [`.github/dependabot.yml`](.github/dependabot.yml)).

### Audit

`npm run audit:report` writes the runtime and full npm audit reports for manual review. CI
attaches both reports and summarizes the counts. A registry, execution or malformed-report
failure fails the audit job. Advisory counts leave its result unchanged. Registry signatures
and provenance are checked separately with `npm audit signatures`.

Use the report for the current lockfile to assess each advisory's reachability in production or
in the development and release toolchain. Review dependency changes separately.

The 2026-12-09 report lists zero runtime advisories and 41 development or release findings
(36 moderate, 4 high and 1 critical). The critical `cross-spawn` finding and the high findings in
`brace-expansion`, `npm`, `tar` and `undici` are review items for the release toolchain. The
publishing job runs the npm bundled with its pinned Node image and accepts archives only from
the package job of the same workflow run.

## Known issues

- **`@types/node` 26 requires `skipLibCheck`.** The supported TypeScript setups are `@types/node`
  24, type checked strictly, and `@types/node` 26 with `skipLibCheck: true`. With `@types/node` 26
  and `skipLibCheck: false`, TypeScript reports
  `Namespace "worker_threads" has no exported member "TransferListItem"` in the types of
  [`thread-stream`](https://github.com/pinojs/thread-stream), which `pino` (used by
  `@binden/logger`) depends on, until `thread-stream` is updated
  ([pinojs/thread-stream#228](https://github.com/pinojs/thread-stream/issues/228)).
  `npm run consumer:check` type checks the packed packages in both setups.
- **Node.js sends the head of a queued response before its early hints.** For a pipelined request
  whose response waits behind the previous one, Node.js 24 and 26 put the head of the response
  before an informational response (`writeEarlyHints()`, …) when the first chunk of its body is a
  `Buffer`, or a string in an encoding other than exactly `utf8` or `latin1` (e.g. `utf-8`, `hex`
  or `base64`), so that the client reads the `103` as the body (not reported upstream yet). binden
  works around it by committing the head with an empty `latin1` write before that chunk, which it
  then writes as it is (see the [README of binden](packages/binden/README.md)); a server that
  writes such responses without binden is affected.

## Releases

The CI workflow runs on pushes and pull requests. Publishing requires a manual run of **CI**
from the corresponding protected branch and approval in the `release` environment.

| Branch | Dispatch channel | Version      | npm dist-tag |
| ------ | ---------------- | ------------ | ------------ |
| `next` | `next`           | `X.Y.Z-rc.N` | `next`       |
| `main` | `latest`         | `X.Y.Z`      | `latest`     |

The `package` job uses the locked semantic-release toolchain to calculate the version and notes
from Conventional Commits. On Node.js 24.16.0 and npm 11.13.0 it packs all five workspaces,
verifies their contents and installs the archives as a consumer. It uploads the original
archives, their integrity manifest and the release plan. It has read-only permissions.

The `release` job downloads the artifact by ID from the same run, checks both metadata digests
and verifies the commit, version and channel. Semantic-release verifies the plan before it
creates the Git tag. The release job publishes the verified archives in dependency order with
npm trusted publishing and provenance. It creates a GitHub Release with generated notes. Stable
and RC jobs share one publishing concurrency group. Tags and GitHub Releases record the published
version, and the workspace versions in the repository stay at `0.0.0-development`.

Run a rehearsal locally with `npm run release:rehearsal`. To calculate an RC and keep the
artifacts, pass an empty target directory and `next`. A rehearsal uses a temporary Git mirror.

### Recovering a release

If a release fails, open **the original run** and select **Re-run failed jobs**. The original
package artifact is retained for 30 days. If its tag already exists, the release job checks
that it points to the original commit. It skips a published package only when its npm
`gitHead`, archive integrity and dist-tag agree with the plan. The job checks all packages
before publishing any missing ones. An older stable version cannot move `latest` backwards.
The original notes are used if the GitHub Release still needs to be created.

Keep the original run and artifact until all five packages, their tags and the GitHub Release
are verified. If the artifact expires, stop and reconcile the registry and GitHub state before
starting another release. A fresh dispatch calculates a new plan.

The `CHANGELOG.md` files inside `packages/*` describe the history before the packages were
merged into this repository. GitHub Release notes record subsequent releases.

### Repository settings

- Add the manual workflow to the default branch and protect both `main` and `next`.
  Require independent review and the `lint`, `package`, `audit`, Node 24.14.1/24/26,
  Windows, macOS, dependency review and CodeQL checks. Prevent force pushes and branch deletion.
- Limit the `release` environment to the two branches, require an independent reviewer,
  prevent self-review and disable administrator bypass.
- Configure npm trusted publishing for `binden`, `@binden/logger`, `@binden/body`,
  `@binden/compression` and `@binden/multipart` using `binden-js/binden`, `ci.yml`,
  environment `release` and the npm publish action.
- Disable the release workflows in `binden-js/logger`, `binden-js/body`,
  `binden-js/compression` and `binden-js/multipart`. Revoke their old publishing credentials.
- Confirm private vulnerability reporting, secret scanning and push protection.
- Before the first stable release, publish and exercise an RC through the `next` channel.
  Verify the five package versions, provenance and dist-tags. Leave at least seven days for
  the pilot and fix any blocker regressions before dispatching `latest`.
