import { Agent, request } from "node:http";
import { createHistogram } from "node:perf_hooks";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";

// hrtime has the same origin in all workers. A run admits requests up to
// the common deadline, then validates the tail without counting it as RPS.
export const now = () => Number(process.hrtime.bigint()) / 1e6;
export const requestTimeout = 1000;

function client(url, s, reference, connections) {
  const agent = new Agent({
    keepAlive: true,
    maxSockets: connections,
    maxFreeSockets: connections,
  });
  const target = new URL(url);
  const body = s.body == null ? undefined : Buffer.from(s.body);
  const options = {
    agent,
    method: s.method,
    headers: { ...s.headers, ...(body && { "content-length": body.length }) },
  };
  const expected = Buffer.from(s.expected);
  const compressed = reference && Buffer.from(reference);
  const decode = s.encoding === "gzip" ? gunzipSync : brotliDecompressSync;

  function validate(res, bytes) {
    const h = res.headers;
    if (res.statusCode !== s.status)
      throw new Error(s.id + " unexpected status " + res.statusCode);
    if (!res.complete) throw new Error(s.id + " incomplete response");
    if (res.httpVersion !== "1.1" || h.connection?.toLowerCase() === "close")
      throw new Error("Keep-alive required");
    if (
      s.contentType &&
      h["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== s.contentType
    )
      throw new Error(s.id + " wrong Content-Type");
    if (h["content-encoding"] !== s.encoding)
      throw new Error(s.id + " wrong Content-Encoding");
    if (s.method === "HEAD" && (bytes.length || h["content-length"] !== "0"))
      throw new Error("Unexpected HEAD response");
    if (s.status === 405 && !h.allow?.split(/, */).includes("GET"))
      throw new Error(s.id + " missing GET in Allow");
    if (compressed && bytes.equals(compressed)) return;
    const data = s.encoding
      ? decode(bytes, { maxOutputLength: expected.length + 1 })
      : bytes;
    if (!data.equals(expected))
      throw new Error(s.id + " response body differs");
  }

  function send() {
    return new Promise((resolve, reject) => {
      const started = now();
      const req = request(target, options, (res) => {
        const chunks = [];
        let length = 0;
        res.on("data", (chunk) => {
          length += chunk.length;
          if (length > expected.length + 65536)
            res.destroy(new Error(s.id + " oversized body"));
          else chunks.push(chunk);
        });
        res.once("error", fail);
        res.once("end", () => {
          clearTimeout(timer);
          try {
            const ended = now();
            if (ended - started >= requestTimeout) throw timeout();
            const bytes =
              chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
            validate(res, bytes);
            resolve({ bytes, ended, started });
          } catch (e) {
            reject(e);
          }
        });
      });
      function fail(e) {
        clearTimeout(timer);
        reject(e);
      }
      function timeout() {
        return new Error(s.id + " request timed out");
      }
      const timer = setTimeout(() => req.destroy(timeout()), requestTimeout);
      req.once("error", fail);
      req.end(body);
    });
  }
  return { send, close: () => agent.destroy() };
}

export async function preflight(url, s) {
  const c = client(url, s, null, 1);
  try {
    const { bytes } = await c.send();
    return s.encoding ? bytes : undefined;
  } finally {
    c.close();
  }
}

async function measure(c, connections, { start, end }) {
  const latency = createHistogram();
  let bytes = 0,
    sent = 0,
    completed = 0;
  while (now() < start) await sleep(Math.max(1, start - now()));
  const first = now();
  async function lane() {
    while (now() < end) {
      sent++;
      const r = await c.send();
      completed++;
      if (r.ended <= end) {
        bytes += r.bytes.length;
        latency.record(Math.max(1, Math.round((r.ended - r.started) * 1e6)));
      }
    }
  }
  await Promise.all(Array.from({ length: connections }, lane));
  return { start, end, first, last: now(), bytes, sent, completed, latency };
}

if (parentPort && workerData?.bindenLoad) {
  const { url, scenario, reference, connections } = workerData;
  const c = client(url, scenario, reference, connections);
  parentPort.on("message", async (window) => {
    if (window === null) {
      c.close();
      parentPort.close();
      return;
    }
    try {
      parentPort.postMessage(await measure(c, connections, window));
    } catch (error) {
      c.close();
      throw error;
    }
  });
  parentPort.postMessage("ready");
}
