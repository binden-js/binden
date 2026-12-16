import { test } from "node:test";
import assert from "node:assert/strict";
import { median, analyze, compare, regressed } from "../src/statistics.mjs";
import { render } from "../src/report.mjs";
import {
  order,
  microSeries,
  series,
  metrics,
  bounded,
  startChild,
  preflight,
  httpServer,
} from "../src/runner.mjs";
import { scenarios, frameworks, supports } from "../src/scenarios.mjs";
import { once } from "node:events";
import { createServer } from "node:http";

const samples = (rps = 100, cpu = 100) =>
  Array.from({ length: 6 }, () => ({
    before: { rps: 100, cpu: 100 },
    after: { rps, cpu },
  }));
test("medians, thresholds, direction and dispersion", () => {
  assert.equal(median([9, 3, 4, 1]), 3.5);
  assert.throws(() => median([NaN]));
  for (const [value, status] of [
    [80, "Major regression"],
    [90, "Regression"],
    [91, "Stable"],
    [100, "Stable"],
    [109, "Stable"],
    [110, "Improvement"],
    [120, "Major improvement"],
  ]) {
    assert.equal(analyze(samples(value), "http").rate.status, status);
  }
  const noisy = samples(80);
  noisy[0].after.rps = 101;
  assert.equal(analyze(noisy, "http").rate.votes, 5);
  noisy[1].after.rps = 105;
  const { rate, summary } = analyze(noisy, "http");
  assert.equal(rate.status, "Inconclusive");
  assert.equal(summary.after.rps.max, 105);
  assert.equal(analyze(noisy, "http", true).rate.status, "Quick");
  assert.equal(analyze(samples(100, 110), "http").cpu.status, "Regression");
});

test("synthetic slowdown repeats once, warns only after confirmation", async () => {
  const { samples: rounds, result } = await compare(
    async () => samples(75),
    "http",
  );
  assert.equal(rounds.length, 2);
  assert.equal(result.rate.status, "Major regression");
  assert.equal(result.rate.votes, 12);
  const batches = [samples(75), samples()];
  const noisy = await compare(async () => batches.shift(), "http");
  assert.equal(noisy.result.rate.status, "Inconclusive");
  assert.equal(regressed(noisy.result.rate), false);
  assert.equal(
    (await compare(async () => samples(), "http")).samples.length,
    1,
  );
  assert.equal(
    (await compare(async () => samples(75), "http", true)).samples.length,
    1,
  );
  const cpu = await compare(async () => samples(100, 115), "http");
  assert.equal(cpu.samples.length, 2);
  assert.equal(regressed(cpu.result.cpu), true);
});

test("microbenchmark reports carry no HTTP units", async () => {
  const data = await compare(
    async () =>
      Array.from({ length: 6 }, () => ({
        before: { ops: 100, ns: 1e7 },
        after: { ops: 85, ns: 1e9 / 85 },
      })),
    "micro",
  );
  const { warnings, markdown } = render(
    {
      builds: [{ label: "after", sha: "a" }],
      settings: { rounds: 6, load: {} },
    },
    [{ id: "auth", kind: "micro", ...data }],
  );
  assert.match(markdown, /ns\/op/);
  assert.match(warnings[0], /auth ops\/s -15%/);
  assert.doesNotMatch(markdown, /RPS/);
});

test("paired rotation and cleanup on startup or measurement failures", async () => {
  assert.deepEqual(order(["a", "b", "c"], 2), ["c", "a", "b"]);
  const participants = [{ label: "before" }, { label: "after" }];
  const trace = [];
  const open = ({ label }) => ({
    measure: async () => trace.push(label),
    stop: () => trace.push("stop"),
  });
  await series(participants, open, { rounds: 2 });
  assert.deepEqual(trace, [
    "before",
    "after",
    "before",
    "after",
    "after",
    "before",
    "stop",
    "stop",
  ]);
  await assert.rejects(
    series(
      participants,
      (p) => {
        if (p.label === "after") throw new Error("startup");
        return open(p);
      },
      {},
    ),
    /startup/,
  );
  assert.equal(trace.filter((x) => x === "stop").length, 3);
  await assert.rejects(
    series(
      participants,
      (p) => ({
        ...open(p),
        measure() {
          throw new Error("failure");
        },
      }),
      {},
    ),
    /failure/,
  );
  assert.equal(trace.filter((x) => x === "stop").length, 5);
  await assert.rejects(
    bounded(new Promise(() => {}), 20, "server"),
    /timed out/,
  );
  await assert.rejects(startChild("./scenarios.mjs", process.cwd()), /exited/);
});

test("allow expected 404 only, reject failed or empty samples", () => {
  const row = {
    duration: 2,
    requests: { total: 10 },
    latency: {},
    throughput: { total: 42 },
    statusCodeStats: { 404: { count: 10 } },
  };
  const cpu = { user: 0, system: 0 };
  const parse = (changes = {}, code = 404) =>
    metrics({ ...row, ...changes }, code, cpu, { user: 80, system: 20 });
  assert.equal(parse().rps, 5);
  assert.equal(parse().cpu, 10);
  assert.throws(() => parse({}, 200));
  for (const invalid of [
    { errors: 1 },
    { timeouts: 1 },
    { mismatches: 1 },
    { requests: { total: 0 } },
    { duration: 0 },
    { statusCodeStats: { 404: { count: 9 }, 200: { count: 1 } } },
  ])
    assert.throws(() => parse(invalid));
});

test("preflight validates shape and body before accepting load", async (t) => {
  const server = createServer((req, res) => res.end("wrong"));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await assert.rejects(
    preflight("http://127.0.0.1:" + server.address().port, scenarios[0]),
    /body differs/,
  );
});

test("scenario IDs, sizes, and reference coverage", () => {
  assert.equal(new Set(scenarios.map((s) => s.id)).size, scenarios.length);
  assert.equal(scenarios.filter((s) => !s.extended).length, 11);
  for (const [name, size] of [
    ["json-1k", 1024],
    ["json-64k", 65536],
    ["json-1m", 1048576],
  ])
    assert.equal(
      Buffer.byteLength(scenarios.find((s) => s.id === name).body),
      size,
    );
  assert.equal(frameworks.length, 7);
  assert.ok(frameworks.every((name) => supports(name, scenarios[0])));
  assert.ok(
    !supports(
      "node",
      scenarios.find((s) => s.id === "routes-last"),
    ),
  );
});

test("node control serves expected empty 404s through both workers", async (t) => {
  const client = await httpServer(
    { name: "node", label: "node", root: process.cwd() },
    scenarios.find((s) => s.id === "not-found"),
  );
  t.after(() => client.stop());
  const row = await client.measure(1, {
    connections: 4,
    pipelining: 1,
    workers: 2,
  });
  assert.ok(row.n > 0 && row.cpu > 0 && row.rps > 0);
  assert.equal(row.status, 404);
  for (const key of ["p50", "p90", "p97_5", "p99", "mib"])
    assert.ok(Number.isFinite(row[key]), key);
});

test("HEAD preflight sends a keep-alive request and rejects a closing server", async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    received.push([req.method, req.headers.connection]);
    if (received.length > 1) res.setHeader("Connection", "close");
    res.end();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const head = scenarios.find((s) => s.id === "head");
  await preflight(url, head);
  assert.deepEqual(received, [["HEAD", "keep-alive"]]);
  await assert.rejects(preflight(url, head), /Keep-alive/);
});

test("micro samples warm up independently and dispose even on failure", async () => {
  const builds = ["before", "after"].map((label) => ({ label, root: label }));
  const settings = { rounds: 2, warmup: 80, duration: 120 };
  const trace = [];
  const open = (entry, root) => {
    const sample = [root];
    trace.push(sample);
    return {
      read({ id, ms }) {
        sample.push(ms);
        if (id === "broken") throw new Error("failed warmup");
        return ms;
      },
      stop() {
        sample.push("closed");
      },
    };
  };
  const rows = await microSeries(builds, "auth", settings, open);
  assert.deepEqual(rows, [
    { before: 120, after: 120 },
    { after: 120, before: 120 },
  ]);
  assert.deepEqual(
    trace,
    ["before", "after", "after", "before"].map((root) => [
      root,
      80,
      120,
      "closed",
    ]),
  );
  await assert.rejects(
    microSeries(builds, "broken", settings, open),
    /failed warmup/,
  );
  assert.deepEqual(trace.at(-1), ["before", 80, "closed"]);
});
