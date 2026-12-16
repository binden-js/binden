import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import autocannon from "autocannon";

export async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function startChild(entry, root, args = []) {
  const child = fork(new URL(entry, import.meta.url), args, {
    cwd: root,
    execArgv: [],
    env: { ...process.env, BINDEN_LOG_LEVEL: "silent" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(child, "exit");
  closed.catch(() => {});
  const read = async (message) => {
    if (!child.connected) throw new Error("Benchmark process exited");
    const controller = new AbortController();
    const options = { signal: controller.signal };
    try {
      const reply = once(child, "message", options);
      const exit = once(child, "exit", options).then(([code, signal]) => {
        throw new Error("Benchmark process exited: " + (signal ?? code));
      });
      if (message !== undefined) child.send(message);
      const [value] = await bounded(
        Promise.race([reply, exit]),
        10000,
        "Child reply",
      );
      return value;
    } finally {
      controller.abort();
    }
  };
  async function stop() {
    if (child.connected) child.disconnect();
    try {
      await bounded(closed, 1500, "Child shutdown");
    } catch {
      child.kill("SIGKILL");
      await bounded(closed, 1500, "Forced shutdown");
    }
  }
  try {
    return { ready: await read(), read, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function preflight(url, s) {
  // Node fetch forces Connection: close on HEAD, even with an explicit header.
  // Match autocannon's keep-alive request when checking this method.
  if (s.method === "HEAD") {
    const req = request(url, {
      method: s.method,
      headers: s.headers,
      signal: AbortSignal.timeout(5000),
    });
    const response = once(req, "response");
    req.end();
    const [res] = await response;
    let bytes = 0;
    for await (const chunk of res) bytes += chunk.length;
    assert.equal(res.statusCode, s.status, s.id + " status");
    assert.notEqual(res.headers.connection, "close", "Keep-alive required");
    assert.equal(bytes, 0, "HEAD must have no body");
    return;
  }
  const response = await fetch(url, {
    method: s.method,
    headers: s.headers,
    body: s.body,
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  assert.equal(response.status, s.status, s.id + " status");
  assert.notEqual(
    response.headers.get("connection"),
    "close",
    "Keep-alive required",
  );
  if (s.json)
    assert.match(
      response.headers.get("content-type") ?? "",
      /^application\/json\b/i,
    );
  if (s.encoding)
    assert.equal(response.headers.get("content-encoding"), s.encoding);
  assert.ok(
    (await response.text()) === s.expected,
    s.id + " response body differs",
  );
}

export function metrics(result, status, before, after) {
  const {
    duration,
    errors,
    timeouts,
    mismatches,
    statusCodeStats,
    latency,
    requests,
    throughput,
  } = result;
  const n = requests.total;
  if (
    !(duration > 0 && n > 0) ||
    errors ||
    timeouts ||
    mismatches ||
    statusCodeStats[status]?.count !== n ||
    Object.keys(statusCodeStats).length !== 1
  ) {
    throw new Error(
      "Invalid HTTP sample " +
        JSON.stringify({
          duration,
          n,
          status,
          errors,
          timeouts,
          mismatches,
          statusCodeStats,
        }),
    );
  }
  return {
    duration,
    n,
    errors,
    timeouts,
    mismatches,
    status,
    rps: n / duration,
    cpu: (after.user - before.user + after.system - before.system) / n,
    mib: throughput.total / duration / 1048576,
    p50: latency.p50,
    p90: latency.p90,
    p97_5: latency.p97_5,
    p99: latency.p99,
  };
}

export async function httpServer(subject, s) {
  const child = await startChild("./server.mjs", subject.root, [
    subject.name,
    s.id,
  ]);
  const url = "http://127.0.0.1:" + child.ready + s.path;
  try {
    await preflight(url, s);
  } catch (error) {
    await child.stop();
    throw new Error(subject.label + " " + s.id + " preflight failed", {
      cause: error,
    });
  }
  return {
    stop: child.stop,
    async measure(duration, load) {
      const before = await child.read("cpu");
      const run = autocannon({
        ...load,
        url,
        duration,
        timeout: 5,
        method: s.method,
        headers: s.headers ?? {},
        body: s.body,
        ...(s.encoding
          ? {}
          : s.expected === ""
            ? {
                verifyBody: fileURLToPath(
                  new URL("./empty.cjs", import.meta.url),
                ),
              }
            : { expectBody: s.expected }),
      });
      try {
        const result = await bounded(
          run,
          duration * 1000 + 10000,
          "autocannon",
        );
        const sample = metrics(
          result,
          s.status,
          before,
          await child.read("cpu"),
        );
        if (s.encoding) await preflight(url, s);
        return sample;
      } catch (error) {
        run.stop();
        throw new Error(subject.label + " " + s.id + " measurement failed", {
          cause: error,
        });
      }
    },
  };
}

export function order(subjects, round) {
  const at = round % subjects.length;
  return [...subjects.slice(at), ...subjects.slice(0, at)];
}

export async function series(subjects, open, settings) {
  const clients = new Map();
  try {
    for (const subject of subjects)
      clients.set(subject.label, await open(subject));
    for (const client of clients.values())
      await client.measure(settings.warmup, settings.load);
    const samples = [];
    for (let i = 0; i < settings.rounds; i++) {
      const row = {};
      for (const { label } of order(subjects, i)) {
        row[label] = await clients
          .get(label)
          .measure(settings.duration, settings.load);
      }
      samples.push(row);
    }
    return samples;
  } finally {
    await Promise.all([...clients.values()].map((c) => c.stop?.()));
  }
}

// A process-specific JIT decision must not get six votes, or survive a retry.
export async function microSeries(builds, id, settings, open = startChild) {
  const rows = [];
  for (let round = 0; round < settings.rounds; round++) {
    const row = {};
    for (const { root, label } of order(builds, round)) {
      const worker = await open("./micro-worker.mjs", root);
      try {
        await worker.read({ id, ms: settings.warmup });
        row[label] = await worker.read({ id, ms: settings.duration });
      } finally {
        await worker.stop();
      }
    }
    rows.push(row);
  }
  return rows;
}
