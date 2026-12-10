# Binden workspaces

This repository builds and releases five packages together with one version.

| Package               | Workspace                                    | License       |
| --------------------- | -------------------------------------------- | ------------- |
| `binden`              | [packages/binden](packages/binden)           | MIT           |
| `@binden/logger`      | [packages/logger](packages/logger)           | MIT           |
| `@binden/body`        | [packages/body](packages/body)               | AGPL-3.0-only |
| `@binden/compression` | [packages/compression](packages/compression) | AGPL-3.0-only |
| `@binden/multipart`   | [packages/multipart](packages/multipart)     | AGPL-3.0-only |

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
Use `--upstream` to verify the migration snapshot. The test files and
package source in the migration are those of the original
repositories. The imported BodyParser suite needs the npm Undici dispatcher
installed in its test process on modern Node to compare SocketError classes.

## Releases

Review the read-only package job before dispatching CI from protected `main`.
Publishing requires the `release` GitHub environment and npm Trusted
Publishing for all five packages. Disable the publication jobs and remove
the old npm publishing credentials of the four former repositories before
approving the first dispatch. Set `BINDEN_RELEASE_READY=true` in the
`release` environment after this cutover. Existing tags and package versions
are retained.

The package job calculates one version, builds all five tarballs, checks
their contents and consumer installs, and records checksums. Published
versions and the shared changelog live in the release artifacts and GitHub
Release. The checkout is not rewritten by a publisher.

npm updates `latest` as each archive is accepted. If the release stops
partway through, re-run the failed **release** job from the original
workflow run so it uses the same artifact. A tag, archive integrity or
`latest` conflict stops recovery for operator review. An expired or missing
artifact requires recovering that exact artifact before publishing further.
Audit reports are informational and reviewed manually.
