# Binden workspaces

This repository builds and releases five packages together with one version.

| Package               | Workspace                                    |
| --------------------- | -------------------------------------------- |
| `binden`              | [packages/binden](packages/binden)           |
| `@binden/logger`      | [packages/logger](packages/logger)           |
| `@binden/body`        | [packages/body](packages/body)               |
| `@binden/compression` | [packages/compression](packages/compression) |
| `@binden/multipart`   | [packages/multipart](packages/multipart)     |

`4.0.0-rc.2` was the first release with the [MIT license](LICENSE)
across all five packages. For an earlier version, see the `LICENSE` file
in its npm archive.

## Install a release candidate

```sh
npm install binden@next @binden/body@next
```

Install `binden` and any middleware at the same RC version. The `next` tag
points to the most recent candidate for each package. The `latest` tag
continues to point to its stable release.

## Development

Use Node 24.24.0 and npm 11.21.3 to match the release environment.

```sh
npm ci --strict-peer-deps
npm run build
npm test
npm run test:tooling
npm run coverage
npm run test:examples
```

All five workspaces share the root TypeScript compiler and
[`tsconfig.base.json`](./tsconfig.base.json). Each workspace sets its own
output directory to `dist`. The root build type-checks source files and tests
in dependency order. Run it before testing so middleware can import the
local build of `binden`.

`npm test` runs each workspace in turn. Node's built-in test runner uses
`tsx` to load TypeScript tests from `test/`, including nested directories.
HTTP tests use ports assigned by the operating system. To run a single
suite, use `npm test -w binden` or another workspace name.

Coverage includes the TypeScript sources of each workspace. It requires 95%
line and statement coverage, 90% branch coverage and 98% function coverage
in each package. Add `check` after the language in a `ts` or `typescript` code
fence to compile a standalone README example. The check compiles each block
as a separate module. It installs Pino and Winston from the dedicated lockfile
in `scripts/examples` using `npm ci --ignore-scripts` in a temporary directory.

Include the root workspace when installing a single package so npm also
installs TypeScript and `tsx`. These commands build and test just the logger.

```sh
npm ci -w @binden/logger --include-workspace-root
npm run build -w @binden/logger
npm test -w @binden/logger
```

Run `npm run audit:report` for the runtime and full dependency reports.
See the [manual review](AUDIT-DISPOSITION.md) for the current lockfile.

On the migration snapshot, `npm run release:check -- --upstream` compares
imported source, tests, and fixtures with their original Git blobs.

## Logging migration (unreleased)

On this branch, pass your logger to `new Binden({ logger })` to enable logging.
The deep import `binden/dist/src/logger.js` drops its default logger and
`serializers` exports. See the [adapter migration guide](packages/logger/README.md#migrating-from-the-pino-based-facade).

## Release candidates

Merging into protected `next` starts an RC build. After checks pass on the
merge commit, the release job publishes five verified archives under the npm
`next` tag in dependency order. It waits up to five minutes for npm to
confirm the versions, tags, and integrity before creating the GitHub
prerelease and uploading its changelog.

If publication stops partway through, re-run the failed **release** job from
the original workflow run so it can reuse the exact archives. Resolve Git tag,
archive integrity, or npm tag conflicts before retrying. If the artifact expired, recover the exact archives first.
Complete publication for the current tip of `next` before merging another PR.
The required `package` check enforces this sequence.

<details>
<summary>One-time setup for maintainers</summary>

Set the repository variable `BINDEN_NEXT_BASE` to the commit from which the
`next` branch was created. Configure npm Trusted Publishing for all five
packages with repository `binden-js/binden`, workflow `ci.yml`, and
environment `release-next`. Restrict the environment to the `next` branch,
then set its `BINDEN_RELEASE_READY` variable to `true`.

</details>
