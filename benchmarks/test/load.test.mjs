import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHistogram } from "node:perf_hooks";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { loadClient, metrics } from "../src/load.mjs";
import { preflight, startChild } from "../src/runner.mjs";

const payload = "a".repeat(4096);
const opts = { connections: 8, workers: 2, pipelining: 1 };
async function fixture(t, encoding, handler, options = opts) {
  const scenario = {
    id: "fixture",
    method: "GET",
    status: 200,
    expected: payload,
    encoding,
  };
  const good =
    encoding === "br"
      ? brotliCompressSync(payload)
      : encoding === "gzip"
        ? gzipSync(payload)
        : Buffer.from(payload);
  let requests = 0;
  const server = createServer((req, res) => {
    if (encoding) res.setHeader("Content-Encoding", encoding);
    if (requests++ === 0) res.end(good);
    else handler(res, requests - 1, good);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const ref = await preflight(url, scenario);
  const client = await loadClient(url, scenario, ref, options, () =>
    process.cpuUsage(),
  );
  t.after(() => client.stop());
  return client;
}

test("reject a wrong gzip payload every fourth response under load", async (t) => {
  const bad = gzipSync("wrong");
  const c = await fixture(t, "gzip", (res, n, good) =>
    res.end(n % 4 === 0 ? bad : good),
  );
  await assert.rejects(c.measure(0.3), /body differs/);
});

test("accept different wire bytes only when they decode to the same payload", async (t) => {
  const alternate = gzipSync(payload, { level: 0 });
  assert.notDeepEqual(alternate, gzipSync(payload));
  const c = await fixture(t, "gzip", (res) => res.end(alternate));
  assert.ok((await c.measure(0.2)).n > 0);
});

test("reject corrupted Brotli", async (t) => {
  const c = await fixture(t, "br", (res) => res.end(Buffer.from([255, 255])));
  await assert.rejects(
    c.measure(0.2),
    /decompress|Brotli|unexpected end|ERR_|body differs/i,
  );
});

for (const [reason, change, pattern] of [
  [
    "encoding",
    (res) => res.setHeader("Content-Encoding", "br"),
    /Content-Encoding/,
  ],
  [
    "status",
    (res) => {
      res.statusCode = 404;
    },
    /status 404/,
  ],
  ["close", (res) => res.destroy(), /hang up|reset|closed/i],
]) {
  test("reject wrong " + reason + " after a correct preflight", async (t) => {
    const c = await fixture(t, "gzip", (res, n, good) => {
      change(res);
      res.end(good);
    });
    await assert.rejects(c.measure(0.2), pattern);
  });
}

test("two hung requests invalidate an otherwise productive sample", async (t) => {
  let completed = 0;
  const c = await fixture(t, undefined, (res, n, good) => {
    if (n > 2) {
      res.end(good);
      completed++;
    }
  });
  await assert.rejects(c.measure(1.3), /request timed out/);
  assert.ok(completed > 10);
});

test("drain and validate even the last requests when the window closes", async (t) => {
  let first;
  let held = 0;
  const c = await fixture(t, undefined, (res, n, good) => {
    first ??= performance.now();
    if (performance.now() - first >= 180) held++;
    else res.end(good);
  });
  await assert.rejects(c.measure(0.25), /request timed out/);
  assert.ok(held > 0);
});

test("combine individual latencies before p95 and use one time window", () => {
  const window = { start: 100, end: 3100 };
  function row(a, b) {
    const latency = createHistogram();
    for (let i = a; i <= b; i++) latency.record(i * 1000);
    return {
      ...window,
      first: 102,
      last: 3101,
      latency,
      bytes: 100,
      sent: latency.count + 1,
      completed: latency.count + 1,
    };
  }
  const left = row(1, 180),
    right = row(181, 200);
  const parse = (r) =>
    metrics(
      [left, r],
      window,
      404,
      { user: 0, system: 0 },
      { user: 200, system: 200 },
    );
  const result = parse(right);
  assert.equal(result.n, 200);
  assert.equal(result.rps, 200 / 3);
  assert.equal(result.cpu, 400 / 202);
  assert.equal(result.drained, 2);
  assert.ok(Math.abs(result.p95 - 0.19) < 0.001);
  for (const changes of [
    { end: 4100 },
    { start: 101 },
    { first: 400 },
    { last: 3000 },
    { completed: 5 },
  ]) {
    assert.throws(() => parse({ ...right, ...changes }), /window|Incomplete/);
  }
});

test("reject child failure after last reply", async () => {
  const child = await startChild("../test/failing-child.mjs", process.cwd());
  assert.equal(child.ready, "ready");
  assert.equal(await child.read("last"), "valid");
  await assert.rejects(child.stop(), /exited: 1/);
});
