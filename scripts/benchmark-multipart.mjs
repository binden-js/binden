// Run with node --expose-gc scripts/benchmark-multipart.mjs [options] [dist/index.js ...]
// See packages/multipart/README.md for isolated trials and paired comparisons.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const script = fileURLToPath(import.meta.url);
const current = fileURLToPath(
  new URL("../packages/multipart/dist/index.js", import.meta.url),
);
const cases = [
  "empty",
  "one",
  "ten",
  "unique",
  "thousand",
  "mixed",
  "small",
  "large",
];
const boundary = "----formdata-undici-064882379910";
const type = "multipart/form-data; boundary=" + boundary;
const headers = { "content-type": type };
const log = { trace() {} };
const start =
  "--" + boundary + '\r\nContent-Disposition: form-data; name="item"';
const file = Buffer.from(
  start +
    '; filename="file.bin"\r\nContent-Type: application/octet-stream\r\n\r\n',
);
const end = Buffer.from("\r\n--" + boundary + "--\r\n");
const MiB = 1024 * 1024;
const chunkSize = 64 * 1024;

function randomBytes(size) {
  const data = Buffer.alloc(size);
  let seed = 937;
  for (let i = 0; i < size; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data[i] = seed;
  }
  return data;
}

function fixture(name) {
  const count =
    { empty: 0, one: 1, ten: 10, unique: 10, thousand: 1000, mixed: 2 }[name] ??
    0;
  const size = { mixed: 4096, small: chunkSize, large: 8 * MiB }[name];
  const value = "x".repeat(32);
  const fields = Array.from({ length: count }, (_, i) => [
    name === "unique" ? "key" + i : "item",
    value,
  ]);
  const buffers = fields.map(([key, text]) =>
    Buffer.from(
      start.replace('"item"', '"' + key + '"') + "\r\n\r\n" + text + "\r\n",
    ),
  );
  const bytes = size && randomBytes(size);
  if (bytes) buffers.push(file, bytes, end);
  else buffers.push(end.subarray(2));
  const body = Buffer.concat(buffers);
  const chunks = [];
  for (let i = 0; i < body.length; i += chunkSize)
    chunks.push(body.subarray(i, i + chunkSize));
  return {
    body,
    chunks,
    async validate(form) {
      const entries = [...form];
      if (bytes) {
        const [key, item] = entries.pop();
        assert.equal(key, "item");
        assert.equal(item.name, "file.bin");
        assert.deepEqual(Buffer.from(await item.arrayBuffer()), bytes);
      }
      assert.deepEqual(entries, fields);
    },
  };
}

async function harness(entry, mode) {
  if (mode === "parser") {
    const { MultipartParser } = await import(new URL("./src/parser.js", entry));
    const { resolveLimits } = await import(new URL("./src/limits.js", entry));
    const limits = resolveLimits();
    return {
      run({ chunks }) {
        const parser = new MultipartParser(boundary, limits);
        for (const chunk of chunks) parser.write(chunk);
        return parser.finish();
      },
    };
  }
  const { Multipart } = await import(entry);
  const { Binden, BindenRequest, ContentType } = await import(
    pathToFileURL(createRequire(entry).resolve("binden"))
  );
  const middleware = new Multipart();
  if (mode === "middleware") {
    return {
      async run({ chunks }) {
        const request = Object.assign(
          Readable.from(chunks, { objectMode: false }),
          {
            method: "POST",
            headers,
            content_type: ContentType.fromString(type),
          },
        );
        await middleware.run({ request, log });
        return request.body;
      },
    };
  }

  if (mode === "request" || mode === "cached") {
    // Exercise the actual Content-Type getter without network I/O.
    const socket = new Socket();
    return {
      async run({ chunks }) {
        const request = new BindenRequest(socket);
        request.method = "POST";
        request.headers = headers;
        for (const chunk of chunks) request.push(chunk);
        request.complete = true;
        request.push(null);
        // Model a preceding middleware that already inspected Content-Type.
        if (mode === "cached") void request.content_type;
        await middleware.run({ request, log });
        return request.body;
      },
      close() {
        socket.destroy();
      },
    };
  }

  // One request at a time on one keep-alive socket. Retain the parsed form
  // locally so response serialization is outside the measurement.
  let form;
  const app = new Binden();
  app.use(middleware, (ct) => {
    form = ct.request.body;
    return ct.send();
  });
  const server = app.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const options = {
    host: "127.0.0.1",
    port: server.address().port,
    agent,
    method: "POST",
    headers,
  };
  return {
    async run({ body }) {
      form = undefined;
      const client = request(options);
      const done = once(client, "response");
      client.end(body);
      const [response] = await done;
      response.resume();
      await once(response, "end");
      assert.equal(response.statusCode, 200);
      return form;
    },
    async close() {
      agent.destroy();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
}

export function median(values) {
  const a = [...values].sort((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
}

// Equal-tailed sign interval for the population median. Independent units
// are paired process runs, never the requests or batches inside one run.
export function interval95(values) {
  const a = [...values].sort((x, y) => x - y);
  let probability = 2 ** -a.length;
  let tail = 0;
  let k = 0;
  while (tail + probability <= 0.025 && k < a.length / 2) {
    tail += probability;
    probability *= (a.length - k) / (k + 1);
    k++;
  }
  return k ? [a[k - 1], a[a.length - k]] : null;
}

async function measure(name, mode, run) {
  const input = fixture(name);
  await input.validate(await run(input));
  async function time(n) {
    const begin = performance.now();
    if (mode === "parser") {
      for (let j = 0; j < n; j++) run(input);
    } else {
      for (let j = 0; j < n; j++) await run(input);
    }
    return (performance.now() - begin) / n;
  }
  // Calibrate after JIT warm-up. Freeze the batch before collecting samples.
  let batch = 1;
  const warmup = [];
  for (let i = 0; i < 18; i++) {
    const ms = await time(batch);
    warmup.push(ms);
    batch = Math.min(
      batch * 8,
      Math.max(1, Math.round(15 / median(warmup.slice(-3)))),
    );
  }
  const samplesMs = [];
  for (let i = 0; i < 21; i++) samplesMs.push(await time(batch));
  return {
    name,
    batch,
    medianMs: median(samplesMs),
    p90Ms: [...samplesMs].sort((a, b) => a - b)[18],
    samplesMs,
  };
}

function* upload() {
  yield file;
  for (let n = 0; n < 15 * MiB; n += chunkSize)
    yield Buffer.alloc(chunkSize, 65);
  yield end;
}

// Unlike the timed tests, allocate fresh input as the stream is consumed.
// These are ArrayBuffer deltas at two points in time, not peak process RSS.
async function collect() {
  // ArrayBuffer backing stores can be released on a later event-loop turn.
  await setImmediate();
  global.gc();
  await setImmediate();
  global.gc();
}

async function memory(run) {
  await collect();
  const base = process.memoryUsage().arrayBuffers;
  const result = await run({ chunks: upload() });
  const after = process.memoryUsage().arrayBuffers;
  await collect();
  const retained = process.memoryUsage().arrayBuffers;
  assert.equal(result.get("item").size, 15 * MiB);
  return {
    afterMiB: +((after - base) / MiB).toFixed(1),
    retainedMiB: +((retained - base) / MiB).toFixed(1),
  };
}

async function single(path, mode, scenario) {
  const entry = pathToFileURL(path);
  const { run, close } = await harness(entry, mode);
  const timings = [];
  const memorySamples = [];
  try {
    for (const name of scenario === "all" ? cases : [scenario])
      timings.push(await measure(name, mode, run));
    if (scenario === "all" && mode === "middleware") {
      for (let i = 0; i < 3; i++) memorySamples.push(await memory(run));
    }
    return {
      node: process.version,
      entry: entry.href,
      mode,
      timings,
      memorySamples,
    };
  } finally {
    await close?.();
  }
}

export function compare(pairs) {
  const differences = pairs.map(([a, b]) => b - a);
  const percent = pairs.map(([a, b]) => 100 * (b / a - 1));
  return {
    medianDeltaMs: median(differences),
    delta95Ms: interval95(differences),
    medianPercent: median(percent),
    percent95: interval95(percent),
  };
}

function paired(paths, rounds, mode, scenario) {
  const runs = [];
  for (let i = 0; i < rounds; i++) {
    const offset = Math.floor(i / 2) % paths.length;
    const order = paths.slice(offset).concat(paths.slice(0, offset));
    if (i % 2) order.reverse();
    const results = order.map((path) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ["--expose-gc", script, "--mode", mode, "--case", scenario, path],
          { encoding: "utf8" },
        ),
      ),
    );
    runs.push(results);
  }
  const entries = paths.map((path) => pathToFileURL(path).href);
  const groups = entries.map((entry) =>
    runs.map((round) => round.find((result) => result.entry === entry)),
  );
  const summary = groups.map((group, i) => ({
    entry: entries[i],
    timings: group[0].timings.map(({ name }, j) => {
      const times = group.map((run) => run.timings[j].medianMs);
      const p90 = group.map((run) => run.timings[j].p90Ms);
      const pairs = times.map((ms, k) => [
        ms,
        groups.at(-1)[k].timings[j].medianMs,
      ]);
      return {
        name,
        medianMs: median(times),
        medianP90Ms: median(p90),
        vsLast: i === groups.length - 1 ? undefined : compare(pairs),
      };
    }),
  }));
  return { node: process.version, mode, summary, runs };
}

if (process.argv[1] === script) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: "string", default: "middleware" },
      case: { type: "string", default: "all" },
      rounds: { type: "string", default: "1" },
    },
  });
  const { mode, case: scenario } = values;
  const rounds = Number(values.rounds);
  const paths = positionals.length
    ? positionals.map((path) => resolve(path))
    : [current];
  assert.ok(
    ["middleware", "request", "cached", "parser", "http"].includes(mode),
    "Invalid benchmark mode",
  );
  assert.ok(
    scenario === "all" || cases.includes(scenario),
    "Invalid benchmark case",
  );
  assert.ok(
    Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 1000,
    "Expected 1 to 1000 rounds",
  );
  assert.equal(new Set(paths).size, paths.length, "Expected distinct builds");
  assert.ok(global.gc, "Pass --expose-gc to node");
  const output =
    paths.length === 1 && rounds === 1
      ? await single(paths[0], mode, scenario)
      : paired(paths, rounds, mode, scenario);
  console.log(JSON.stringify(output));
}
