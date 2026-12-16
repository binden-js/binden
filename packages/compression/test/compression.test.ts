/* eslint-disable init-declarations, @typescript-eslint/no-floating-promises, sort-imports */
import { deepStrictEqual, ok, rejects } from "node:assert";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import * as zlib from "node:zlib";

import { Binden, Context, Middleware } from "binden";
import { request } from "undici";

import {
  Compression,
  DefaultCompression,
  type IComressFormats,
} from "../index.js";

const brotliDecompress = promisify(zlib.brotliDecompress);
const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);

class TestMiddleware extends Middleware {
  readonly #data: Buffer | string | undefined;
  public constructor(data?: Buffer | string) {
    super();
    this.#data = data;
  }
  public run(ct: unknown): Promise<void> {
    ok(ct instanceof Context);
    return ct.send(this.#data);
  }
}

describe("Compression", () => {
  let app: Binden;
  let server: Server;
  let url: URL;

  beforeEach(async () => {
    app = new Binden();
    server = app.createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    ok(address && typeof address !== "string");
    url = new URL(`http://127.0.0.1:${address.port}`);
  });

  afterEach(async () => {
    const closed = server[Symbol.asyncDispose]();
    server.closeAllConnections();
    await closed;
  });

  for (const [accept, status] of [
    ["br, gzip", 200],
    ["gzip;q=0, *", 406],
    ["br", 406],
    ["x-gzip, identity;q=0", 200],
  ] as const) {
    it(`honors ${accept} for pre-encoded data`, async () => {
      const compressed = zlib.gzipSync("ready");
      app.use(new Compression(), (ct: Context) => {
        ct.response.set({
          "Content-Length": compressed.length,
          "Content-Encoding": "gzip",
          Vary: "Origin",
        });
        return ct.send(compressed);
      });
      const res = await request(url, {
        headers: { "accept-encoding": accept },
        signal: AbortSignal.timeout(2000),
      });
      deepStrictEqual(res.statusCode, status);
      deepStrictEqual(res.headers.vary, "Origin, Accept-Encoding");
      deepStrictEqual(
        res.headers["content-encoding"],
        status === 200 ? "gzip" : undefined,
      );
      deepStrictEqual(
        Buffer.from(await res.body.arrayBuffer()),
        status === 200 ? compressed : Buffer.alloc(0),
      );
    });
  }

  for (const [accept, status] of [
    ["gzip", 206],
    ["gzip, identity;q=0", 200],
    ["*;q=0", 406],
  ] as const) {
    it(`selects the file representation before slicing for ${accept}`, async () => {
      const file = new URL("../package.json", import.meta.url);
      const bytes = await readFile(file);
      app.use(new Compression(), (ct: Context) => ct.sendFile(file));
      const res = await request(url, {
        headers: { range: "bytes=0-9", "accept-encoding": accept },
        signal: AbortSignal.timeout(2000),
      });
      deepStrictEqual(res.statusCode, status);
      const body = Buffer.from(await res.body.arrayBuffer());
      deepStrictEqual(
        res.headers["content-range"],
        status === 206 ? `bytes 0-9/${bytes.length}` : undefined,
      );
      deepStrictEqual(
        res.headers["content-encoding"],
        status === 200 ? "gzip" : undefined,
      );
      if (status === 200) deepStrictEqual(await gunzip(body), bytes);
      else deepStrictEqual(body, bytes.subarray(0, status === 206 ? 10 : 0));
    });
  }

  it("merges late Vary even for an empty response", async () => {
    app.use(new Compression(), (ct: Context) =>
      ct.setHeader("Vary", "Origin").send(),
    );
    const res = await request(url);
    await res.body.dump();
    deepStrictEqual(res.headers.vary, "Origin, Accept-Encoding");
  });

  for (const [accept, status] of [
    ["ZSTD", 200],
    ["zstd;q=0, *", 406],
  ] as const) {
    it(`checks pre-encoded extension codings against ${accept}`, async () => {
      const body = zlib.zstdCompressSync(Buffer.from("ready"));
      app.use(new Compression(), (ct: Context) =>
        ct.setHeader("Content-Encoding", "zstd").send(body),
      );
      const res = await request(url, {
        headers: { "accept-encoding": accept },
      });
      deepStrictEqual(res.statusCode, status);
      deepStrictEqual(
        Buffer.from(await res.body.arrayBuffer()),
        status === 200 ? body : Buffer.alloc(0),
      );
    });
  }
  it("constructor (with default options)", async () => {
    const expected = "Hello World";
    const format = "deflate";
    app.use(new Compression(), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": format };
    const response = await request(url, { headers });

    deepStrictEqual(response.headers["content-encoding"], format);
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = (await inflate(body)).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (x-gzip)", async () => {
    const expected = "Hello World";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": "x-gzip" };
    const response = await request(url, { headers });

    deepStrictEqual(response.headers["content-encoding"], "gzip");
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = (await gunzip(body)).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (gzip)", async () => {
    const expected = "Hello World";
    const format = "gzip";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": format };
    const response = await request(url, { headers });

    deepStrictEqual(response.headers["content-encoding"], format);
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = (await gunzip(body)).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (br)", async () => {
    const expected = "Hello World";
    const format = "br";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": format };
    const response = await request(url, { headers });

    deepStrictEqual(response.headers["content-encoding"], format);
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = (await brotliDecompress(body)).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (identity)", async () => {
    const expected = "Hello World";
    const format = "* ;q= 0.6, identity ;q= 0.7";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": format };
    const response = await request(url, { headers });

    ok(typeof response.headers["content-encoding"] === "undefined");
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = Buffer.from(body).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (*)", async () => {
    const expected = "Hello World";
    const format = "* ;q= 0.8, identity ;q= 0.7";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": format };
    const response = await request(url, { headers });

    deepStrictEqual(response.headers.vary, "Accept-Encoding");
    deepStrictEqual(response.headers["content-encoding"], DefaultCompression);
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = (await brotliDecompress(body)).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (Default compression when no `Accept-Encoding` header is present)", async () => {
    const expected = "Hello World";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const response = await request(url);

    deepStrictEqual(response.headers["content-encoding"], DefaultCompression);
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = (await brotliDecompress(body)).toString();

    deepStrictEqual(actual, expected);
  });

  it("auto (unsupported)", async () => {
    const expected = "Hello World";
    const format = "compress";
    app.use(new Compression({ format: "auto" }), new TestMiddleware(expected));

    const headers = { "Accept-Encoding": format };
    const response = await request(url, { headers });

    ok(typeof response.headers["content-encoding"] === "undefined");
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const actual = Buffer.from(body).toString();

    deepStrictEqual(actual, expected);
  });

  it("gzip", async () => {
    const expected = "Hello World";
    const format = "gzip";
    app.use(new Compression({ format }), new TestMiddleware(expected));

    const response = await request(url);

    deepStrictEqual(response.headers["content-encoding"], format);
    deepStrictEqual(response.statusCode, 200);

    const raw = await response.body.arrayBuffer();
    const actual = (await gunzip(raw)).toString();

    deepStrictEqual(actual, expected);
  });

  it("br", async () => {
    const expected = "Hello World";
    const format = "br";
    app.use(new Compression({ format }), new TestMiddleware(expected));

    const response = await request(url);

    deepStrictEqual(response.headers["content-encoding"], format);
    deepStrictEqual(response.statusCode, 200);

    const raw = await response.body.arrayBuffer();
    const actual = (await brotliDecompress(raw)).toString();

    deepStrictEqual(actual, expected);
  });

  it("deflate", async () => {
    const expected = "Hello World";
    const format = "deflate";
    app.use(new Compression({ format }), new TestMiddleware(expected));

    const response = await request(url);

    deepStrictEqual(response.headers["content-encoding"], format);
    deepStrictEqual(response.statusCode, 200);

    const raw = await response.body.arrayBuffer();
    const actual = (await inflate(raw)).toString();

    deepStrictEqual(actual, expected);
  });

  it("Multiple compressions", async () => {
    const expected = "Hello World";
    const formats: readonly IComressFormats[] = ["gzip", "br", "deflate"];
    app.use(
      ...formats.map((format) => new Compression({ format })),
      new TestMiddleware(expected),
    );

    const response = await request(url);

    deepStrictEqual(
      response.headers["content-encoding"],
      [...formats].reverse(),
    );
    deepStrictEqual(response.statusCode, 200);

    const body = await response.body.arrayBuffer();
    const gzip = await gunzip(Buffer.from(body));
    const br = await brotliDecompress(gzip);
    const actual = (await inflate(br)).toString();

    deepStrictEqual(actual, expected);
  });

  for (const [input, expected, format = "auto"] of [
    ["", "identity"],
    ["gzip;q=0", "identity"],
    ["GZIP", "gzip"],
    ["br;q=0, *;q=1", "gzip"],
    ["*;q=1, br;q=0, gzip;q=0", "deflate"],
    ["gzip;q=0.4, br;Q=0.8", "br"],
    ["gzip, br", "gzip"],
    ["br, gzip", "br"],
    ["gzip;q=0, gzip;q=1", "identity"],
    ["X-GZIP;q=0, gzip, identity;q=0", "406"],
    ["gzip;q=1.1, gzip;q=0.7", "gzip"],
    ["gzip;q=0.0001", "identity"],
    ["*;q=0", "406"],
    ["identity;q=0, gzip;q=0", "406"],
    ["*;q=0, identity;q=0.1", "identity"],
    ["*;q=0, x-gzip", "gzip"],
    ["gzip;q=0, *", "identity", "gzip"],
    ["br", "identity", "gzip"],
    ["br, identity;q=0", "406", "gzip"],
    ["gzip;q=0, identity;q=0", "406", "gzip"],
    ["x-gzip", "gzip", "gzip"],
    ["*", "gzip", "gzip"],
    ["", "identity", "gzip"],
  ] as const) {
    it(`negotiates ${format} for "${input}"`, async () => {
      app.use(
        (ct: Context) => {
          ct.response.setHeader("Vary", "Origin");
        },
        new Compression({ format }),
        new TestMiddleware("content"),
      );
      const response = await request(url, {
        headers: { "accept-encoding": input },
      });
      const bytes = Buffer.from(await response.body.arrayBuffer());
      deepStrictEqual(response.statusCode, expected === "406" ? 406 : 200);
      deepStrictEqual(
        response.headers["content-encoding"],
        expected === "identity" || expected === "406" ? undefined : expected,
      );
      deepStrictEqual(response.headers.vary, "Origin, Accept-Encoding");
      if (expected === "406") deepStrictEqual(bytes.length, 0);
      else {
        const decoded =
          expected === "gzip"
            ? await gunzip(bytes)
            : expected === "br"
              ? await brotliDecompress(bytes)
              : expected === "deflate"
                ? await inflate(bytes)
                : bytes;
        deepStrictEqual(decoded.toString(), "content");
      }
    });
  }

  for (const vary of ["Origin, accept-encoding", "*"]) {
    it(`preserves Vary: ${vary}`, async () => {
      app.use(
        (ct: Context) => {
          ct.response.setHeader("Vary", vary);
        },
        new Compression(),
        new TestMiddleware("ok"),
      );
      const response = await request(url);
      await response.body.dump();
      deepStrictEqual(response.headers.vary, vary);
    });
  }

  for (const [status, options, expected] of [
    [400, { expose: true, message: "bad request" }, "bad request"],
    [400, { expose: true, json: { error: "bad" } }, '{"error":"bad"}'],
    [415, {}, ""],
  ] as const) {
    it(`leaves an early ${status} error uncompressed (${expected})`, async () => {
      app.use(
        new Compression({ format: "gzip" }),
        new Compression({ format: "br" }),
        (ct: Context) => {
          ct.throw(status, options);
        },
      );
      const res = await request(url);
      deepStrictEqual(res.statusCode, status);
      deepStrictEqual(await res.body.text(), expected);
      deepStrictEqual(res.headers["content-encoding"], undefined);
    });
  }

  it("does not encode an empty response", async () => {
    app.use(new Compression(), new TestMiddleware());
    const res = await request(url);
    deepStrictEqual(res.statusCode, 200);
    deepStrictEqual(res.headers["content-encoding"], undefined);
    deepStrictEqual(await res.body.text(), "");
  });

  it("leaves custom error responses uncompressed", async (t) => {
    const custom = new Binden({
      error_handler(ct) {
        ct.response.status(400).end("custom");
      },
    });
    custom.use(new Compression(), (ct: Context) => {
      ct.throw(400);
    });
    const other = custom.createServer().listen(0, "127.0.0.1");
    t.after(() => {
      other.closeAllConnections();
      return other[Symbol.asyncDispose]();
    });
    await once(other, "listening");
    const address = other.address();
    ok(address && typeof address !== "string");
    const res = await request(`http://127.0.0.1:${address.port}`);
    deepStrictEqual(res.statusCode, 400);
    deepStrictEqual(await res.body.text(), "custom");
    deepStrictEqual(res.headers["content-encoding"], undefined);
  });

  it("closes a partial encoded response instead of appending a plain error", async () => {
    app.use(new Compression({ format: "gzip" }), async (ct: Context) => {
      ct.response.write("partial");
      await new Promise<void>((resolve) => setImmediate(resolve));
      ct.throw(400, { expose: true, message: "wrong body" });
    });
    await rejects(
      async () => {
        const res = await request(url, { signal: AbortSignal.timeout(3000) });
        await res.body.text();
      },
      { code: "UND_ERR_SOCKET" },
    );
  });

  it("cleans up a compressed response on client disconnect", async () => {
    const closed = Promise.withResolvers<void>();
    app.use(new Compression({ format: "gzip" }), (ct: Context) => {
      ct.response.once("close", () => closed.resolve());
      ct.response.write("partial");
      ct.done = true;
    });
    const res = await request(url, { signal: AbortSignal.timeout(3000) });
    res.body.on("error", () => {});
    res.body.destroy();
    await closed.promise;
  });

  it("compresses a streamed response even when its first write is empty", async () => {
    app.use(new Compression({ format: "gzip" }), (ct: Context) => {
      ct.response.setHeader("Content-Length", "7");
      ct.response.write("");
      ct.response.write("pay");
      ct.response.end("load");
      ct.done = true;
    });
    const res = await request(url);
    deepStrictEqual(res.headers["content-encoding"], "gzip");
    deepStrictEqual(res.headers["content-length"], undefined);
    deepStrictEqual(
      (await gunzip(await res.body.arrayBuffer())).toString(),
      "payload",
    );
  });
});
