import { fork } from "node:child_process";
import { once } from "node:events";
import { preflight } from "./client.mjs";
import { bounded, loadClient } from "./load.mjs";
export { preflight, bounded };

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
    const premature =
      !child.connected || child.exitCode !== null || child.signalCode !== null;
    if (child.connected) child.disconnect();
    let exit;
    try {
      exit = await bounded(closed, 1500, "Child shutdown");
    } catch (e) {
      child.kill("SIGKILL");
      await bounded(closed, 1500, "Forced shutdown");
      throw e;
    }
    const [code, signal] = exit;
    if (premature || code !== 0 || signal)
      throw new Error("Benchmark process exited: " + (signal ?? code));
  }
  try {
    return { ready: await read(), read, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}

export async function httpServer(subject, s) {
  if (
    subject.name === "binden" &&
    s.expected &&
    !s.json &&
    !["file", "readable"].includes(s.id)
  )
    s = { ...s, contentType: "text/plain" };
  const child = await startChild("./server.mjs", subject.root, [
    subject.name,
    s.id,
  ]);
  const url = "http://127.0.0.1:" + child.ready + s.path;
  let reference;
  const loads = new Map();
  try {
    reference = await preflight(url, s);
  } catch (error) {
    await child.stop();
    throw new Error(subject.label + " " + s.id + " preflight failed", {
      cause: error,
    });
  }
  return {
    async stop() {
      try {
        await Promise.all([...loads.values()].map((l) => l.stop()));
      } finally {
        await child.stop();
      }
    },
    async profile(settings) {
      await this.measure(settings.warmup, settings.load);
      await child.read("start-sampling");
      const { n, drained } = await this.measure(
        settings.duration,
        settings.load,
      );
      const { bytes, sites } = await child.read("stop-sampling");
      return {
        requests: n + drained,
        bytes,
        bytesPerRequest: bytes / (n + drained),
        sites,
      };
    },
    async measure(duration, settings) {
      if (!loads.has(settings.workers))
        loads.set(
          settings.workers,
          await loadClient(url, s, reference, settings, () =>
            child.read("cpu"),
          ),
        );
      return loads.get(settings.workers).measure(duration);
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

// Keep the server and the total number of connections fixed. Change only the
// number of load workers. Run a fresh server for every confirmation series.
export async function controlSeries(build, scenario, settings) {
  const server = await httpServer(build, scenario);
  try {
    return await series(
      [
        { label: "before", workers: 2 },
        { label: "after", workers: 4 },
      ],
      ({ workers }) => ({
        measure: (duration, load) =>
          server.measure(duration, { ...load, workers }),
      }),
      { ...settings, rounds: 6, duration: 3 },
    );
  } finally {
    await server.stop();
  }
}
