import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { createHistogram } from "node:perf_hooks";
import { now, requestTimeout } from "./client.mjs";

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

export function metrics(rows, window, status, before, after) {
  const { start, end } = window;
  const duration = (end - start) / 1000;
  const histogram = createHistogram();
  let bytes = 0,
    sent = 0;
  for (const row of rows) {
    if (
      row.start !== start ||
      row.end !== end ||
      !(row.first >= start && row.first < end && row.first - start <= 100) ||
      !(row.last >= end && row.last <= end + requestTimeout + 100)
    )
      throw new Error("Workers disagree on measurement window");
    if (!(
      row.sent === row.completed &&
      row.completed >= row.latency.count &&
      row.latency.count > 0
    ))
      throw new Error("Incomplete HTTP sample");
    bytes += row.bytes;
    sent += row.sent;
    histogram.add(row.latency);
  }
  const n = histogram.count;
  if (!n || !(duration > 0)) throw new Error("Empty HTTP sample");
  const ms = (p) => histogram.percentile(p) / 1e6;
  return {
    duration,
    n,
    drained: sent - n,
    status,
    errors: 0,
    timeouts: 0,
    mismatches: 0,
    rps: n / duration,
    cpu: (after.user - before.user + after.system - before.system) / sent,
    mib: bytes / duration / 1048576,
    p50: ms(50),
    p90: ms(90),
    p95: ms(95),
    p97_5: ms(97.5),
    p99: ms(99),
    startSkewMs:
      Math.max(...rows.map((r) => r.first)) -
      Math.min(...rows.map((r) => r.first)),
    drainMs: Math.max(0, ...rows.map((r) => r.last - end)),
  };
}

function startWorker(data) {
  const worker = new Worker(new URL("./client.mjs", import.meta.url), {
    workerData: { ...data, bindenLoad: true },
    execArgv: [],
  });
  let stopping = false,
    failed;
  const closed = once(worker, "exit").then(([code]) => {
    if (!stopping || code !== 0) throw new Error("Load worker exited: " + code);
  });
  closed.catch((error) => {
    failed = error;
  });
  async function exchange(message) {
    if (failed) throw failed;
    const controller = new AbortController();
    try {
      const reply = once(worker, "message", { signal: controller.signal });
      if (message) worker.postMessage(message);
      const [value] = await Promise.race([reply, closed]);
      return value;
    } finally {
      controller.abort();
    }
  }
  async function stop() {
    stopping = true;
    try {
      worker.postMessage(null);
      await bounded(closed, 2000, "Load worker shutdown");
    } catch (error) {
      await worker.terminate();
      throw error;
    }
  }
  return { exchange, stop, terminate: () => worker.terminate() };
}

export async function loadClient(
  url,
  scenario,
  reference,
  { connections, workers, pipelining },
  readCPU,
) {
  if (!(
    Number.isSafeInteger(workers) &&
    workers > 0 &&
    Number.isSafeInteger(connections) &&
    connections > 0 &&
    connections % workers === 0 &&
    pipelining === 1
  ))
    throw new Error("Expected equal connection counts and pipelining 1");
  const pool = [];
  const abort = () => Promise.allSettled(pool.map((w) => w.terminate()));
  try {
    for (let i = 0; i < workers; i++)
      pool.push(
        startWorker({
          url,
          scenario,
          reference,
          connections: connections / workers,
        }),
      );
    await bounded(
      Promise.all(pool.map((w) => w.exchange())),
      10000,
      "Worker startup",
    );
  } catch (e) {
    await abort();
    throw e;
  }
  let failed = false;
  return {
    async measure(seconds) {
      try {
        const before = await readCPU();
        const start = now() + 25;
        const window = { start, end: start + seconds * 1000 };
        const rows = await bounded(
          Promise.all(pool.map((w) => w.exchange(window))),
          seconds * 1000 + requestTimeout + 1000,
          "HTTP load",
        );
        return metrics(rows, window, scenario.status, before, await readCPU());
      } catch (e) {
        failed = true;
        await abort();
        throw e;
      }
    },
    async stop() {
      if (!failed) await Promise.all(pool.map((w) => w.stop()));
    },
  };
}
