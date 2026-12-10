# Benchmarks

The load generator and the server run in separate processes. The harness checks
the response before sending load and reports the server's user and system CPU
time per completed request, throughput, latency and errors. The 500 static
routes each return a distinct response. `last-encoded-route` resolves the encoded
request through `route()`. `last-encoded-use` registers the encoded path verbatim
because `use()` compares exact paths.

To build and measure the current checkout:

```bash
npm run bench
npm run bench -- --scenario hello-use --scenario first-route --scenario last-route
```

Compare parser placement with `hello-global-parser` (BodyParser),
`hello-global-parsers` (BodyParser and Multipart), and
`hello-scoped-parsers` (the two parsers registered on POST routes).
Each measures the same GET as `hello-use` and checks the relevant JSON or
multipart POST before starting load. These scenarios require monorepo builds.
Use `hello-nested-access` and `stream` as controls for response lifecycle changes.

To compare two previously built checkouts using the same Node executable:

```bash
node bench/index.mjs --baseline /tmp/binden-before --candidate /tmp/binden-after \
  --pairs 5 --warmup 2 --duration 5 --connections 32 --output /tmp/binden-ab.json
```

With two checkouts, the default scenarios cover GET, JSON echo, and the first,
last and encoded last route, each through `use()` and `route()`. Selector aliases
such as `--scenario body` select both registration methods. Standalone runs also
offer `json`, `params` and `compression`. For the legacy v2 checkout, install its
dependencies and `@binden/body@2.0.1` locally, then build it. The common comparison
uses `use()`, since v2 has no `route()` API.

The build processes are outside the measurement. Report the SHA and Node version,
and build from clean source for each variant. Keep the machine and workload fixed
and alternate the order of each pair. Compare the median per-pair CPU change and
check throughput in the other scenarios. Performance measurements run on demand.

To measure latency under fixed offered load, run the separate generator with
`--rate 2000 --scenario hello-use --scenario body-use`. This mode includes
scheduling delay in the response latency and reports the delay separately.
Interpret p99 only for runs with `valid_latency: true`. This flag requires
scheduler p99 at most 2 ms and maximum delay at most 20 ms.
