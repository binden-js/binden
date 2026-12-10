// The client runs in this process, separately from the server whose CPU is measured.
import { Agent, request } from "node:http";
import { cpus, release } from "node:os";
import { execFileSync, fork } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { requests } from "./scenarios.mjs";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string", default: join(import.meta.dirname, "..") },
    duration: { type: "string", default: "5" },
    warmup: { type: "string", default: "2" },
    connections: { type: "string", default: "32" },
    pairs: { type: "string", default: "5" },
    rate: { type: "string" },
    scenario: { type: "string", multiple: true },
    output: { type: "string" },
  },
});
const duration = Number(values.duration);
const warmup = Number(values.warmup);
const connections = Number(values.connections);
const pairs = Number(values.pairs);
const rate = Number(values.rate ?? 0);
if (
  !Number.isFinite(duration) ||
  duration <= 0 ||
  !Number.isFinite(warmup) ||
  warmup < 0 ||
  !Number.isSafeInteger(connections) ||
  connections < 1 ||
  !Number.isSafeInteger(pairs) ||
  pairs < 1 ||
  !Number.isSafeInteger(rate) ||
  rate < 0
) {
  throw new RangeError(
    "Invalid benchmark duration, warmup, connections, pairs or rate",
  );
}

function checkout(path, label) {
  const root = resolve(path);
  return {
    label,
    root,
    sha: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    legacy: !existsSync(join(root, "packages/binden/package.json")),
  };
}

const builds = [checkout(values.candidate, "candidate")];
if (values.baseline) {
  builds.unshift(checkout(values.baseline, "baseline"));
}
const wanted =
  values.scenario ??
  (values.baseline
    ? ["hello", "body", "first", "last", "last-encoded"]
    : ["hello-route", "json", "params", "body-route", "compression"]);
const selects = (name, scenario) =>
  scenario.name === name ||
  scenario.name === `${name}-use` ||
  scenario.name === `${name}-route`;
if (
  wanted.some((name) => !requests.some((scenario) => selects(name, scenario)))
) {
  throw new TypeError("Unknown scenario");
}
const scenarios = requests.filter(
  (scenario) =>
    wanted.some((name) => selects(name, scenario)) &&
    !builds.some(
      (build) =>
        build.legacy && (scenario.monorepo || scenario.strategy === "route"),
    ),
);
if (scenarios.length === 0) {
  throw new Error("The selected scenarios require two monorepo builds");
}

function send(agent, port, { method = "GET", path, headers, body }, onSent) {
  return new Promise((resolveStatus) => {
    const req = request(
      { agent, port, host: "127.0.0.1", method, path, headers },
      (res) => {
        res.on("error", () => resolveStatus("error"));
        res.on("aborted", () => resolveStatus("error"));
        res.on("end", () => resolveStatus(res.statusCode));
        res.resume();
      },
    );
    req.on("error", () => resolveStatus("error"));
    if (onSent) {
      req.once("finish", onSent);
    }
    req.setTimeout(5000, () => {
      resolveStatus("timeout");
      req.destroy();
    });
    req.end(body);
  });
}

function quantile(samples, fraction) {
  return samples[Math.ceil(samples.length * fraction) - 1] ?? 0;
}

async function load(agent, port, scenario, seconds) {
  const latencies = [];
  const scheduling = [];
  let errors = 0;
  let timeouts = 0;
  let late = 0;
  const start = performance.now();
  const deadline = start + seconds * 1000;
  const sample = async (planned) => {
    const started = performance.now();
    const onSent =
      planned === null
        ? null
        : () => {
            const jitter = Math.max(0, performance.now() - planned);
            scheduling.push(jitter);
            late += Number(jitter > 5);
          };
    const status = await send(agent, port, scenario, onSent);
    latencies.push(performance.now() - (planned ?? started));
    timeouts += Number(status === "timeout");
    errors += Number(status !== 200 && status !== "timeout");
  };
  if (rate === 0) {
    const connection = async () => {
      while (performance.now() < deadline) {
        await sample(null);
      }
    };
    await Promise.all(Array.from({ length: connections }, connection));
  } else {
    const pending = new Set();
    for (let index = 0; index < rate * seconds; index += 1) {
      const planned = start + (index * 1000) / rate;
      const remaining = planned - performance.now();
      if (remaining > 0) {
        await delay(remaining);
      }
      if (pending.size >= connections) {
        await Promise.race(pending);
      }
      const next = sample(planned).finally(() => pending.delete(next));
      pending.add(next);
    }
    await Promise.all(pending);
  }
  const elapsed = (performance.now() - start) / 1000;
  latencies.sort((a, b) => a - b);
  scheduling.sort((a, b) => a - b);
  return {
    completed: latencies.length,
    rps: latencies.length / elapsed,
    p50_ms: quantile(latencies, 0.5),
    p99_ms: quantile(latencies, 0.99),
    scheduling_p99_ms: quantile(scheduling, 0.99),
    scheduling_max_ms: scheduling.at(-1) ?? 0,
    late,
    errors,
    timeouts,
  };
}

async function measure(build, scenario) {
  const server = fork(
    new URL("server.mjs", import.meta.url),
    [build.root, scenario.name],
    {
      stdio: "inherit",
      execArgv: [],
    },
  );
  const exited = Promise.withResolvers();
  server.once("exit", (code) => exited.resolve({ code }));
  server.once("error", (error) => exited.resolve({ error }));
  const agent = new Agent({ keepAlive: true, maxSockets: connections });
  try {
    const message = () =>
      Promise.race([
        once(server, "message").then(([value]) => value),
        exited.promise.then(({ code, error }) => {
          throw error ?? new Error(`Server exited with ${code}`);
        }),
      ]);
    const { port } = await message();
    for (const check of [scenario, ...(scenario.preflight ?? [])]) {
      const response = await fetch(`http://127.0.0.1:${port}${check.path}`, {
        method: check.method,
        headers: check.headers,
        body: check.body,
        signal: AbortSignal.timeout(5000),
      });
      const label = `${build.label} ${scenario.name} ${check.method ?? "GET"} ${check.path}`;
      if (
        response.status !== 200 ||
        (await response.text()) !== check.expected
      ) {
        throw new Error(
          `Unexpected response: ${label} (HTTP ${response.status})`,
        );
      }
      for (const [name, expected] of Object.entries(
        check.expectedHeaders ?? {},
      )) {
        const actual = response.headers.get(name);
        if (actual !== expected) {
          throw new Error(
            `Unexpected response: ${label} (expected ${name}: ${expected}, got ${actual ?? "(absent)"})`,
          );
        }
      }
    }
    if (warmup > 0) {
      const warm = await load(agent, port, scenario, warmup);
      if (warm.errors || warm.timeouts) {
        throw new Error(`Warmup failed: ${build.label} ${scenario.name}`);
      }
    }
    async function cpu() {
      const usage = message();
      server.send("cpu");
      const { user, system } = await usage;
      return user + system;
    }
    const before = await cpu();
    const result = await load(agent, port, scenario, duration);
    const consumed = (await cpu()) - before;
    return {
      ...result,
      cpu_us_per_request:
        result.completed > 0 ? consumed / result.completed : null,
      valid_latency:
        rate > 0 &&
        result.errors === 0 &&
        result.timeouts === 0 &&
        result.scheduling_max_ms <= 20 &&
        result.scheduling_p99_ms <= 2 &&
        result.p99_ms > 0,
    };
  } finally {
    agent.destroy();
    if (server.connected) {
      server.disconnect();
    }
    const timer = setTimeout(() => server.kill(), 1000);
    try {
      await exited.promise;
    } finally {
      clearTimeout(timer);
    }
  }
}

const report = {
  node: process.version,
  platform: process.platform,
  os_release: release(),
  arch: process.arch,
  cpu: cpus()[0]?.model ?? null,
  duration,
  warmup,
  connections,
  rate,
  pairs: values.baseline ? pairs : 1,
  builds,
  runs: [],
};
for (const scenario of scenarios) {
  for (let pair = 1; pair <= report.pairs; pair += 1) {
    const order = pair % 2 === 1 ? builds : builds.toReversed();
    for (const build of order) {
      const row = {
        scenario: scenario.name,
        pair,
        build: build.label,
        sha: build.sha,
        ...(await measure(build, scenario)),
      };
      report.runs.push(row);
      process.stdout.write(`${JSON.stringify(row)}\n`);
      if (values.output) {
        writeFileSync(values.output, `${JSON.stringify(report, null, 2)}\n`);
      }
      if (row.errors || row.timeouts || row.completed === 0) {
        throw new Error(
          `Load did not finish cleanly: ${build.label} ${scenario.name}`,
        );
      }
    }
  }
}
