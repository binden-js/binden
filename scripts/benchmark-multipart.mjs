// Run with node --expose-gc scripts/benchmark-multipart.mjs [path/to/dist/index.js]
// Each invocation measures one build, including its own version of binden.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

if (!global.gc) throw new Error("Pass --expose-gc to node");
const entry = process.argv[2]
  ? pathToFileURL(process.argv[2])
  : new URL("../packages/multipart/dist/index.js", import.meta.url);
const { Multipart } = await import(entry);
const { ContentType } = await import(
  pathToFileURL(createRequire(entry).resolve("binden"))
);
const parser = new Multipart();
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

async function parse(chunks) {
  const request = Object.assign(Readable.from(chunks, { objectMode: false }), {
    method: "POST",
    headers,
    content_type: ContentType.fromString(type),
  });
  await parser.run({ request, log });
  return request.body;
}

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

async function measure(label, body, batch, validate) {
  const chunks = [];
  for (let i = 0; i < body.length; i += chunkSize)
    chunks.push(body.subarray(i, i + chunkSize));
  await validate(await parse(chunks));
  const samples = [];
  for (let i = 0; i < 28; i++) {
    const t = performance.now();
    for (let j = 0; j < batch; j++) await parse(chunks);
    if (i >= 7) samples.push((performance.now() - t) / batch);
  }
  samples.sort((a, b) => a - b);
  return {
    label,
    medianMs: +samples[10].toFixed(4),
    p90Ms: +samples[18].toFixed(4),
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

async function memory() {
  await collect();
  const base = process.memoryUsage().arrayBuffers;
  const result = await parse(upload());
  const after = process.memoryUsage().arrayBuffers;
  await collect();
  const retained = process.memoryUsage().arrayBuffers;
  assert.equal(result.get("item").size, 15 * MiB);
  return {
    afterMiB: +((after - base) / MiB).toFixed(1),
    retainedMiB: +((retained - base) / MiB).toFixed(1),
  };
}

const timings = [];
for (const [label, size, batch] of [
  ["64 KiB file", chunkSize, 32],
  ["8 MiB file", 8 * MiB, 3],
]) {
  const data = randomBytes(size);
  timings.push(
    await measure(
      label,
      Buffer.concat([file, data, end]),
      batch,
      async (fd) => {
        const item = fd.get("item");
        assert.equal(item.name, "file.bin");
        assert.deepEqual(Buffer.from(await item.arrayBuffer()), data);
      },
    ),
  );
}
for (const [count, batch] of [
  [10, 100],
  [1000, 4],
]) {
  const field = start + "\r\n\r\n" + "x".repeat(32) + "\r\n";
  const body = Buffer.concat([
    Buffer.from(field.repeat(count)),
    end.subarray(2),
  ]);
  timings.push(
    await measure(count + " fields", body, batch, (fd) => {
      assert.deepEqual(fd.getAll("item"), Array(count).fill("x".repeat(32)));
    }),
  );
}
const memorySamples = [];
for (let i = 0; i < 3; i++) memorySamples.push(await memory());
console.log(
  JSON.stringify({
    node: process.version,
    entry: entry.href,
    timings,
    memorySamples,
  }),
);
