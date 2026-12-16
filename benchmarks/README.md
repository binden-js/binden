# Binden benchmarks

This private package has its own lockfile and sits outside the five release workspaces.
Run these commands from the repository root with Node.js 24.24.0 and npm 11.21.3.

```sh
npm ci --strict-peer-deps
npm run benchmark:test
npm run benchmark
npm run benchmark -- --base origin/next
npm run benchmark -- --scenario routes-last
npm run benchmark -- --quick
npm run benchmark -- --full
npm run benchmark:micro
npm run benchmark:install  # Only for manual framework comparisons
npm run benchmark:frameworks
npm run benchmark:frameworks -- --only binden,fastify,express
```

## Reproduce a comparison

```sh
npm run benchmark -- --base v4.0.0-rc.7 --head HEAD --scenario plaintext,json-1k,routes-last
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
Each run replaces the previous report in `benchmarks/results/` before building
and saves progress after each scenario. Check the state in `environment.json`.
An incomplete or failed run retains the last stage and all finished scenarios.
For an unavailable baseline the report records both requested revisions and
the reason for skipping. Rebuild Markdown from the raw pairs and environment
with `node benchmarks/src/cli.mjs --replay benchmarks/results`.

| File               | Contents                                                                  |
| ------------------ | ------------------------------------------------------------------------- |
| `report.md`        | Human-readable tables and spread                                          |
| `results.json`     | Medians, min, max, median absolute deviation (MAD), votes and deltas      |
| `samples.json`     | Paired samples, repeats, saturation checks and stable allocation profiles |
| `environment.json` | Revisions, host, tool versions and settings                               |

## Coverage

The default HTTP suite and CI measure these 17 [scenarios](src/scenarios.mjs).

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
| `buffer`, `readable`, `file`  | Send a Buffer, a Readable or a local file                |
| `multipart`                   | Parse a multipart form field                             |
| `gzip`, `br`                  | Compress a 16 KiB string with gzip or Brotli             |

`--full` also measures 1, 10, 100 and 1,000 routes, chains of 1, 5 and 50 middleware
functions, 1 MiB JSON, HEAD, 405, URL-encoded form data, request IDs and disabled
versus in-memory logging. The full suite has 31 HTTP scenarios.
Use an implementation with the current logger API for the logging scenarios.

The PR workflow, `--full` and `benchmark:micro` include 27 [microbenchmarks](src/micro.mjs)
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

## HTTP measurements

The current method is `node:http/v2`. Older autocannon reports are historical.
The two clients use different timing and response validation rules. Keep the
series separate.

- Each server runs in a separate process on loopback. Two Node.js workers
  each use 16 HTTP/1.1 keep-alive connections with one request in flight per
  connection. Only one server receives load at a time.
- Each server warms up for two seconds. CI runs six alternating A/B and B/A
  pairs with three seconds per sample. Workers share monotonic start and end
  times. Requests still in flight at the end must finish within their original
  one-second deadline. They are checked and recorded as drained requests.
- Preflight and every response under load must match the status, expected
  headers and body. For gzip and Brotli, the client decodes a reference from
  each server, compares compressed bytes directly and decodes differing
  representations to verify the original payload. An invalid response, timeout,
  incomplete sample or process failure invalidates the run.
- RPS, received MiB/s and latency use completions inside the shared window.
  Both workers' histograms are combined before reading p50, p90, p95, p97.5
  and p99. The table shows the median of each percentile across rounds in ms.
  CPU is server user plus system time in microseconds per completed request,
  including the drained tail and background work.
- The delta is the median of `100 × (after / before − 1)` across pairs.
  The tables also report absolute medians, minimum, maximum and MAD.
  Outside the stable band at least five of six pairs must agree on direction.
  Otherwise the result is **Inconclusive**.

| RPS delta                | Classification       |
| ------------------------ | -------------------- |
| ≥ +20%                   | 🚀 Major improvement |
| +10% to below +20%       | 🟢 Improvement       |
| Above −5% and below +10% | ⚪ Stable            |
| Above −10% through −5%   | 🟡 Watch             |
| Above −20% through −10%  | 🟠 Regression        |
| ≤ −20%                   | 🔴 Major regression  |

CPU uses the opposite direction. Microbenchmarks use a 15% threshold with
the same 20% major threshold. A regression triggers a second independent
series. A regression warning requires confirmation in both series and in the
combined samples. Disagreement gives **Inconclusive**.

On each build the runner checks for client saturation on `plaintext`,
`json-64k` and `gzip`. It compares two and four workers with 32 connections
in six alternating pairs. A gain above 5% with five votes triggers a fresh
series. Confirmation in both series and in the pooled pairs marks the result
**Client limited**. Exclude it from server performance conclusions. Shared
runner load, JIT and garbage collection can also affect these loopback tests.
Repeat questionable results on an idle host.

## Stable release check

Run `npm run benchmark -- --stable --head HEAD` on an idle host with the
`v4.0.0-rc.7` tag available locally. This compares its build to the specified
commit using ten alternating pairs, two seconds of warmup and five seconds
per sample. The maximum median RPS losses are 3% for `plaintext`, `json`,
`json-1k`, `json-64k` and `buffer`, and 5% for `readable`, `file`,
`multipart`, `gzip` and `br`.

Each case includes the worker control on both builds. A budget overrun or
inconclusive performance result triggers an independent repeat. Confirmed
losses above budget, ambiguous results, client saturation and missing baselines
give a nonzero exit code. Resolve uncertainty by rerunning the comparison.
Separate processes sample V8 heap allocations with a 32 KiB sampling interval,
including collected objects. Review estimated bytes per request and the top
sites in `samples.json` alongside CPU and spread. Profiling runs are excluded
from performance samples.

## GitHub Actions

The read-only [workflow](../.github/workflows/benchmark.yml) compares the base
of PRs targeting `main`, `next` and `codex/**` with GitHub's prospective merge
after checking both parents. On pushes to `main` and `next` it compares the
event's before and after SHAs. New PR revisions cancel obsolete comparisons.
Push runs are independent.

The summary and 90-day `benchmark-results` artifact include diagnostics and
the artifact also contains a separate npm audit of the private lockfile.
Watch results, confirmed regressions and client limits produce warnings.
Incorrect responses and tooling failures fail the benchmark job. The release
workflow runs independently.
