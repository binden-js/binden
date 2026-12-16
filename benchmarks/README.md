# Binden benchmarks

This private package has its own lockfile and sits outside the five release workspaces.
Run these commands from the repository root with Node.js 24.24.0 and npm 11.21.3.

```sh
npm ci --strict-peer-deps
npm run benchmark:install
npm run benchmark:test
npm run benchmark
npm run benchmark -- --base origin/next
npm run benchmark -- --base v4.0.0-rc.2
npm run benchmark -- --scenario routes-last
npm run benchmark -- --quick
npm run benchmark -- --full
npm run benchmark:micro
npm run benchmark:frameworks
npm run benchmark:frameworks -- --only binden,fastify,express
```

## Reproduce a comparison

```sh
npm run benchmark -- --base v4.0.0-rc.2 --head v4.0.0-rc.3 --scenario plaintext,json-1k,routes-last
npm run benchmark -- --base HEAD --head HEAD --scenario plaintext
npm run benchmark:micro -- --base origin/next --scenario auth-bearer,router-lookup
```

With no revision arguments the runner builds the working tree and reports absolute
measurements. `--base` adds a comparison and `--head` replaces the working tree
with a revision. Fetch the refs locally first. Each named revision is extracted
with `git archive` into its own directory under `benchmarks/.runs`, installed
from its root lockfile, built and removed after use. Run only trusted revisions
locally as their installation and build scripts execute. Both sides use the same
benchmark code. A baseline from before the workspace migration is reported as
unavailable. For an A/A noise check use the same SHA twice.

`--quick` uses one second of warmup and two one-second samples per HTTP server.
It skips classification and retries. `--scenario` selects comma-separated IDs
including individual extended scenarios. Run one comparison at a time per checkout.
The last successful run writes the following files under `benchmarks/results/`.

| File               | Contents                                                             |
| ------------------ | -------------------------------------------------------------------- |
| `report.md`        | Human-readable tables and spread                                     |
| `results.json`     | Medians, min, max, median absolute deviation (MAD), votes and deltas |
| `samples.json`     | Every measured round grouped by scenario and repeat                  |
| `environment.json` | Revisions, host, tool versions and settings                          |

## Coverage

The default HTTP suite and the PR workflow measure these [scenarios](src/scenarios.mjs).

| ID                            | Operation                                                |
| ----------------------------- | -------------------------------------------------------- |
| `plaintext`, `json`           | GET a short string or a JSON object                      |
| `routes-first`, `routes-last` | GET the first or last of 500 static routes               |
| `regexp`                      | Match a numeric path with a regular expression           |
| `middleware`                  | Run ten middleware functions and return the count        |
| `json-1k`, `json-64k`         | Parse and reserialize a POST body of exactly 1 or 64 KiB |
| `not-found`                   | GET a missing route with an empty 404 response           |
| `global-middleware`           | GET with global BodyParser and Multipart installed       |
| `headers`                     | Read Authorization, a cookie and a query parameter       |

`--full` also measures 1, 10, 100 and 1,000 routes, chains of 1, 5 and 50 middleware
functions, 1 MiB JSON, HEAD, 405, Buffer, Readable, a local file, URL-encoded form
data, multipart, gzip, Brotli, request IDs and disabled versus in-memory logging.
Use an implementation with the current logger API for the logging scenarios.

The PR workflow, `--full` and `benchmark:micro` include [microbenchmarks](src/micro.mjs)
for header parsing, request creation and access, Context and Router. A first read
includes request creation. Cached reads reuse one request. Each microbenchmark sample, including
every retry, starts in a fresh process to avoid counting one V8 optimization
decision as six independent observations. Startup is outside the timed loop.
Each process warms up for 80 ms and measures 120 ms with `node:perf_hooks`
(20/30 ms in quick mode). The inner loop checks every result in batches of 256.
Interpret ops/s and ns/op as diagnostics for the measured code path.

## Manual framework comparison

The optional development dependencies supply Fastify, Express, Koa with
`@koa/router` and `@koa/bodyparser`, Hono with `@hono/node-server`, and hapi.
Use `--only binden,node,fastify,express,koa,hono,hapi` to choose participants.
The shared cases use the same request bytes, paths, expected response bodies
and load. Each framework uses its own routing and JSON handling. The bare
`node:http` control skips route tables and middleware. Framework-specific cases
are omitted. Participants rotate between rounds. Check the
[adapters](src/frameworks.mjs) and dependency versions before interpreting a gap.
Defaults for headers, serialization and dispatch vary between implementations.

## PR method and interpretation

The [workflow](../.github/workflows/benchmark.yml) compares the PR base SHA with
GitHub's prospective merge on one runner. It verifies both parents, uses read-only
repository permissions and cancels obsolete runs. It installs only autocannon
and its dependencies in this package. The Actions summary and the 30-day
`benchmark-results` artifact contain the comparison. Confirmed regressions
produce warning annotations only. No PR comment or release gate is created.

- Servers run in separate processes on loopback. The client uses 32 keep-alive
  connections, pipelining 1 and two autocannon workers. Each server warms up
  for two seconds per series, then receives six three-second samples in
  alternating A/B and B/A order. Only one server receives load at a time.
- Preflight checks response status, keep-alive, payload and relevant headers.
  The load generator checks status and expected response bytes during the run.
  Compressed responses use decoded checks before and after load. Mismatches,
  timeouts, unexpected statuses, empty samples and process failures invalidate
  the run and surface as tooling errors.
- RPS uses completed requests divided by measured duration. CPU is server
  process user plus system time per completed request in microseconds. It
  includes background work during the sample. Latency values are medians of
  sample p50, p90, p97.5 and p99 in ms. Throughput is received MiB/s.
- Delta is `100 × (after median / before median − 1)`. At least five of six
  pairs must agree on direction for a change outside the stable band.
  Otherwise the result is **Inconclusive**.

| RPS delta                 | Classification       |
| ------------------------- | -------------------- |
| ≥ +20%                    | 🚀 Major improvement |
| +10% to below +20%        | 🟢 Improvement       |
| Above −10% and below +10% | ⚪ Stable            |
| Above −20% through −10%   | 🟠 Regression        |
| ≤ −20%                    | 🔴 Major regression  |

CPU uses the opposite direction. Microbenchmarks use a 15% threshold and the
same 20% major threshold. A regression triggers one additional complete series.
Only regressions confirmed independently in both series and in their combined
samples produce warnings. A disagreement gives **Inconclusive**.

Shared runner load, JIT, garbage collection and load-generator saturation can
mask differences. Review spread and CPU alongside RPS, then reproduce suspicious
changes on an idle machine. These are local HTTP workloads with no database,
network transit or TLS.
