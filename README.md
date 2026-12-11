# Binden workspaces

This repository builds and releases five packages together with one version.

| Package               | Workspace                                    | License |
| --------------------- | -------------------------------------------- | ------- |
| `binden`              | [packages/binden](packages/binden)           | MIT     |
| `@binden/logger`      | [packages/logger](packages/logger)           | MIT     |
| `@binden/body`        | [packages/body](packages/body)               | MIT     |
| `@binden/compression` | [packages/compression](packages/compression) | MIT     |
| `@binden/multipart`   | [packages/multipart](packages/multipart)     | MIT     |

All five packages use the [MIT license](LICENSE) starting with
`4.0.0-rc.2`. Earlier releases retain the license included in their archives.
See each workspace for its API, Node engine, and original changelog. The first
planned common release is 4.0.0. Update installed middleware and `binden`
together because the middleware packages peer-depend on the common major.

## Development

Use Node 24.24.0 and its npm 11.21.3 for release artifacts. Build in workspace
order so TypeScript can resolve the declarations of the dependencies. Run
the legacy suites sequentially because some use fixed local ports.

```sh
npm ci --strict-peer-deps
npm run build
npm test
npm run release:check -- --upstream
```

The fixture in `scripts/upstream.json` records the imported Git blobs.
Use `--upstream` to verify the imported source, tests, and fixtures. The
check also verifies the current MIT license in each workspace. The imported
BodyParser suite needs the npm Undici dispatcher installed in its test process
on modern Node to compare SocketError classes.

## Release candidates

Merge into protected `next` to start a release candidate. Checks run on the
merged commit before the publisher can upload anything. All five packages
share the same version, starting with `4.0.0-rc.0`. npm installs candidates
through `binden@next` and `@binden/<package>@next` after the first successful
publication. Each RC archive pins its internal dependencies to the same RC
version. The `latest` dist-tag continues to point to the existing stable
release of each package.

Set the repository variable `BINDEN_NEXT_BASE` to the commit from which the
`next` branch was created. Configure npm Trusted Publishing for all five
packages with repository `binden-js/binden`, workflow `ci.yml` and environment
`release-next`. Restrict the environment to branch `next`, then set its
`BINDEN_RELEASE_READY` variable to `true`.

The package job builds and checks all five tarballs with one version and
records their checksums. npm updates the `next` dist-tag for each package as
its tarball is accepted, in dependency order. The GitHub prerelease and
shared changelog are completed after npm confirms all five archives.

If publication stops partway through, re-run the failed **release** job
from the original workflow run to reuse its exact artifact. Conflicts in
the Git tag, archive integrity or `next` dist-tag stop recovery before any
new upload. An expired or missing artifact requires recovering the exact
artifact. Finish publication for the current tip of `next` before merging
another PR. The required package check enforces this sequence.

Audit reports are informational and reviewed manually.
