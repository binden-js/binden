import { deepStrictEqual as equal, ok, rejects } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { ReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { it, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { Binden, type Context } from "binden";
import { request } from "undici";
import { Compression } from "../index.js";

async function serve(t: TestContext, app: Binden) {
  const server = app.createServer().listen(0, "127.0.0.1");
  t.after(() => {
    const closed = server[Symbol.asyncDispose]();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const addr = server.address();
  ok(addr && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}`;
}

for (const [format, decode] of [
  ["gzip", gunzipSync],
  ["br", brotliDecompressSync],
  ["deflate", inflateSync],
] as const) {
  it(`resumes large ${format} writes and completes only after HTTP finish`, async (t) => {
    const chunks = [
      Buffer.alloc(256 * 1024, 65),
      Buffer.alloc(128 * 1024, 66),
      Buffer.from("tail"),
    ];
    const state = Promise.withResolvers<boolean[]>();
    const app = new Binden().use(
      new Compression({ format }),
      async (ct: Context) => {
        await ct.send(Readable.from(chunks));
        state.resolve([
          ct.response.writableEnded,
          ct.response.writableFinished,
        ]);
      },
    );
    const res = await request(await serve(t, app), {
      signal: AbortSignal.timeout(4000),
    });
    equal(res.headers["content-encoding"], format);
    equal(
      decode(Buffer.from(await res.body.arrayBuffer())),
      Buffer.concat(chunks),
    );
    equal(await state.promise, [true, true]);
  });
  for (const source of ["text", "stream"]) {
    it(`leaves completed ${format} ${source} intact on a late exception`, async (t) => {
      const state = Promise.withResolvers<boolean[]>();
      const app = new Binden().use(
        new Compression({ format }),
        async (ct: Context) => {
          if (source === "text") await ct.text("payload");
          else await ct.send(Readable.from(["payload"]));
          state.resolve([
            ct.response.writableEnded,
            ct.response.writableFinished,
          ]);
          throw new Error("after finish");
        },
      );
      const res = await request(await serve(t, app));
      equal(
        decode(Buffer.from(await res.body.arrayBuffer())).toString(),
        "payload",
      );
      equal(await state.promise, [true, true]);
    });
  }
}
for (const mode of ["flushHeaders", "writeHead", "pairs"]) {
  it(`honors negotiation through ${mode}`, async (t) => {
    const app = new Binden().use(new Compression(), (ct: Context) => {
      const res = ct.response;
      res.setHeader("Vary", "Origin");
      if (mode === "flushHeaders") res.flushHeaders();
      else if (mode === "pairs")
        res.writeHead(200, ["Vary", "Cookie", "Content-Length", "7"]);
      else res.writeHead(200, "OK", { Vary: "Cookie", "Content-Length": "7" });
      res.end("payload", "utf8");
      ct.done = true;
    });
    const res = await request(await serve(t, app), {
      headers: { "accept-encoding": "gzip, identity;q=0" },
    });
    equal(
      res.headers.vary,
      (mode === "flushHeaders" ? "Origin" : "Cookie") + ", Accept-Encoding",
    );
    equal(res.headers["content-encoding"], "gzip");
    equal(
      gunzipSync(Buffer.from(await res.body.arrayBuffer())).toString(),
      "payload",
    );
  });
}
for (const [method, status] of [
  ["HEAD", 200],
  ["GET", 204],
  ["GET", 205],
  ["GET", 304],
] as const) {
  it(`skips stream consumption on ${method} ${status}`, async (t) => {
    let reads = 0;
    const source = new Readable({
      read() {
        reads++;
        this.push(null);
      },
    });
    const app = new Binden().use(new Compression(), (ct: Context) =>
      ct.status(status).send(source),
    );
    const res = await request(await serve(t, app), { method });
    equal(res.statusCode, status);
    equal(await res.body.text(), "");
    equal(
      res.headers["content-encoding"],
      method === "HEAD" ? "br" : undefined,
    );
    equal(reads, 0);
    ok(source.destroyed);
  });
}
for (const action of ["write", "end", "encoding", "headers", "reason"]) {
  it(`validates ${action} before committing a compressed response`, async (t) => {
    const app = new Binden().use(new Compression(), (ct: Context) => {
      if (action === "write") ct.response.write(null);
      if (action === "end") ct.response.end(42);
      if (action === "encoding")
        ct.response.end("data", "bad" as BufferEncoding);
      if (action === "reason") ct.response.writeHead(200, "bad\r\n");
      if (action === "headers") ct.response.writeHead(200, ["x-odd"]);
    });
    const res = await request(await serve(t, app));
    equal(res.statusCode, 500);
    equal(res.headers["content-encoding"], undefined);
    equal(await res.body.text(), "");
  });
}

for (const abort of [false, true]) {
  it(
    abort
      ? "rejects sendFile and closes its descriptor after disconnect"
      : "finishes a large compressed file for a slow reader",
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "binden-file-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const path = join(dir, "file");
      const bytes = randomBytes((abort ? 8 : 1) * 1024 * 1024);
      await writeFile(path, bytes);
      const closed = Promise.withResolvers<void>();
      const sent = Promise.withResolvers<void>();
      const app = new Binden().use(
        new Compression({ format: "gzip" }),
        async (ct: Context) => {
          const send = ct.response.send.bind(ct.response);
          ct.response.send = ((data: ReadStream) => {
            data.once("close", () => closed.resolve());
            return send(data);
          }) as typeof ct.response.send;
          const result = ct.sendFile(path);
          result.then(sent.resolve, sent.reject);
          await result;
        },
      );
      const result = abort ? rejects(sent.promise) : sent.promise;
      const res = await request(await serve(t, app), {
        signal: AbortSignal.timeout(5000),
      });
      if (abort) {
        res.body.on("error", () => {});
        res.body.destroy();
      } else {
        const chunks: Buffer[] = [];
        for await (const chunk of res.body) {
          chunks.push(chunk);
          await tick();
        }
        equal(gunzipSync(Buffer.concat(chunks)), bytes);
      }
      await result;
      await closed.promise;
    },
  );
}

it("retains the ordinary error handler for manually marked identity responses", async (t) => {
  const app = new Binden({
    error_handler(ct) {
      ct.response.end("handled");
    },
  });
  app.use(new Compression(), (ct: Context) => {
    ct.response.setHeader("Content-Encoding", "identity");
    ct.response.write("prefix");
    ct.throw(400);
  });
  const res = await request(await serve(t, app));
  equal(await res.body.text(), "prefixhandled");
});

it("streams stacked encodings in reverse registration order", async (t) => {
  const original = randomBytes(256 * 1024);
  const app = new Binden().use(
    new Compression({ format: "gzip" }),
    new Compression({ format: "deflate" }),
    (ct: Context) => ct.send(Readable.from([original, Buffer.from("end")])),
  );
  const res = await request(await serve(t, app));
  equal(res.headers["content-encoding"], ["deflate", "gzip"]);
  equal(
    inflateSync(gunzipSync(Buffer.from(await res.body.arrayBuffer()))),
    Buffer.concat([original, Buffer.from("end")]),
  );
});

it("returns a clean error if the source fails before data", async (t) => {
  const app = new Binden().use(new Compression(), (ct: Context) =>
    ct.send(
      new Readable({
        read() {
          this.destroy(new Error("cannot open"));
        },
      }),
    ),
  );
  const res = await request(await serve(t, app));
  equal(res.statusCode, 500);
  equal(res.headers["content-encoding"], undefined);
  equal(await res.body.text(), "");
});

it("ends an empty readable without allocating an encoder", async (t) => {
  const app = new Binden().use(new Compression(), (ct: Context) =>
    ct.send(Readable.from([])),
  );
  const res = await request(await serve(t, app));
  equal(res.statusCode, 200);
  equal(res.headers["content-encoding"], undefined);
  equal(await res.body.text(), "");
});

it("flushes a direct end even when middleware returns immediately", async (t) => {
  const app = new Binden().use(
    new Compression({ format: "gzip" }),
    (ct: Context) => {
      ct.response.end("direct");
    },
  );
  const res = await request(await serve(t, app));
  equal(
    gunzipSync(Buffer.from(await res.body.arrayBuffer())).toString(),
    "direct",
  );
});

it("rejects an empty readable with prohibited encoding without committing it", async (t) => {
  const app = new Binden().use(new Compression(), (ct: Context) =>
    ct.setHeader("Content-Encoding", "gzip").send(Readable.from([])),
  );
  const res = await request(await serve(t, app), {
    headers: { "accept-encoding": "gzip;q=0" },
  });
  equal(res.statusCode, 406);
  equal(res.headers["content-encoding"], undefined);
  equal(await res.body.text(), "");
});

it("drops a stale coding on an empty response", async (t) => {
  const app = new Binden().use(new Compression(), (ct: Context) =>
    ct.setHeader("Content-Encoding", "gzip").send(),
  );
  const res = await request(await serve(t, app));
  equal(res.statusCode, 200);
  equal(res.headers["content-encoding"], undefined);
  equal(await res.body.text(), "");
});

for (const accept of ["identity", "gzip"]) {
  it(`rejects a source closed before end for ${accept}`, async (t) => {
    const source = new Readable({
      read() {
        this.destroy();
      },
    });
    const failed = Promise.withResolvers<unknown>();
    const app = new Binden().use(new Compression(), async (ct: Context) => {
      try {
        await ct.send(source);
        failed.resolve(null);
      } catch (error) {
        failed.resolve(error);
        throw error;
      }
    });
    const res = await request(await serve(t, app), {
      headers: { "accept-encoding": accept },
      signal: AbortSignal.timeout(2000),
    });
    equal(res.statusCode, 500);
    equal(await res.body.text(), "");
    ok((await failed.promise) instanceof Error);
    ok(source.destroyed);
  });

  it(`releases an open source on disconnect for ${accept}`, async (t) => {
    const source = new PassThrough();
    const closed = once(source, "close");
    const sent = Promise.withResolvers<void>();
    const rejected = rejects(sent.promise);
    const app = new Binden().use(new Compression(), async (ct: Context) => {
      const pending = ct.send(source);
      pending.then(sent.resolve, sent.reject);
      source.write(randomBytes(128 * 1024));
      await pending;
    });
    const res = await request(await serve(t, app), {
      headers: { "accept-encoding": accept },
      signal: AbortSignal.timeout(3000),
    });
    res.body.on("error", () => {}).destroy();
    await rejected;
    await closed;
    ok(source.destroyed);
  });
}

it("releases a source if its coding becomes unacceptable before the first byte", async (t) => {
  const source = new PassThrough();
  const closed = once(source, "close");
  const failed = Promise.withResolvers<unknown>();
  const app = new Binden().use(new Compression(), async (ct: Context) => {
    const pending = ct.send(source);
    ct.setHeader("Content-Encoding", "gzip");
    source.write("first");
    try {
      await pending;
      failed.resolve(null);
    } catch (error) {
      failed.resolve(error);
      throw error;
    }
  });
  const res = await request(await serve(t, app), {
    headers: { "accept-encoding": "gzip;q=0, *" },
    signal: AbortSignal.timeout(2000),
  });
  equal(res.statusCode, 406);
  equal(res.headers["content-encoding"], undefined);
  equal(await res.body.text(), "");
  ok((await failed.promise) instanceof Error);
  await closed;
  ok(source.destroyed);
});

it("refuses a silent source without waiting for readable", async (t) => {
  const source = new PassThrough();
  const closed = once(source, "close");
  t.after(() => {
    source.destroy();
  });
  const app = new Binden().use(new Compression(), (ct: Context) =>
    ct.send(source),
  );
  const res = await request(await serve(t, app), {
    headers: { "accept-encoding": "*;q=0" },
    signal: AbortSignal.timeout(1500),
  });
  equal(res.statusCode, 406);
  equal(await res.body.text(), "");
  await closed;
});

for (const method of ["flushHeaders", "writeHead"]) {
  it(`rejects a pending send on 406 from ${method}`, async (t) => {
    const source = new PassThrough();
    t.after(() => {
      source.destroy();
    });
    const sent = Promise.withResolvers<void>();
    const rejected = rejects(sent.promise, { status: 406 });
    const app = new Binden().use(new Compression(), async (ct: Context) => {
      const pending = ct.send(source);
      pending.then(sent.resolve, sent.reject);
      ct.setHeader("Content-Encoding", "gzip");
      if (method === "flushHeaders") ct.response.flushHeaders();
      else ct.response.writeHead(200);
      await pending;
    });
    const [res] = await Promise.all([
      request(await serve(t, app), {
        headers: { "accept-encoding": "gzip;q=0, *" },
        signal: AbortSignal.timeout(2000),
      }),
      rejected,
    ]);
    equal(res.statusCode, 406);
    equal(await res.body.text(), "");
    ok(source.destroyed);
    equal(source.listenerCount("readable"), 0);
  });
}
