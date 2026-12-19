import { deepStrictEqual as equal, ok, throws } from "node:assert";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { connect } from "node:net";
import { afterEach, beforeEach, it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { Binden, type Context, Cookie } from "binden";
import { request } from "undici";
import { Compression } from "../index.js";

let app: Binden;
let url: URL;
let server: ReturnType<Binden["createServer"]>;
beforeEach(async () => {
  app = new Binden().use(new Compression());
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

for (const failure of ["status", "reason", "object", "array"]) {
  it(`can retry writeHead after an invalid ${failure}`, async () => {
    const cookie = new Cookie({ key: "answer", value: "42" });
    let state;
    app.use((ct: Context) => {
      ct.done = true;
      const res = ct.response;
      res.statusMessage = "Original";
      res.set({
        Vary: "Origin",
        "X-Test": "original",
        "Set-Cookie": ["first=1"],
      });
      res.cookies.add(cookie);
      throws(() => {
        if (failure === "status") res.writeHead(1000);
        if (failure === "reason") res.writeHead(201, "bad\r\n");
        if (failure === "object")
          res.writeHead(201, { "X-Test": "changed", "X-Bad": "\n" });
        if (failure === "array")
          res.writeHead(201, ["X-Test", "changed", "X-Bad", "\n"]);
      });
      state = [
        res.headersSent,
        res.statusCode,
        res.statusMessage,
        res.getHeader("Vary"),
        res.getHeader("Content-Encoding"),
      ];
      res.end("abc");
    });
    const res = await request(url, {
      headers: { "accept-encoding": "gzip" },
      signal: AbortSignal.timeout(2000),
    });
    equal(state, [false, 200, "Original", "Origin", undefined]);
    equal(res.statusCode, 200);
    equal(res.headers["x-test"], "original");
    equal(res.headers["set-cookie"], ["first=1", cookie.toString()]);
    equal(res.headers.vary, "Origin, Accept-Encoding");
    equal(res.headers["content-encoding"], "gzip");
    equal(
      gunzipSync(Buffer.from(await res.body.arrayBuffer())).toString(),
      "abc",
    );
  });
}

it("routes the native writeHeader alias through negotiation only where supported", async () => {
  let present = false;
  app.use((ct: Context) => {
    const res = ct.response;
    ct.done = true;
    present = "writeHeader" in res;
    if ("writeHeader" in res && typeof res.writeHeader === "function")
      res.writeHeader(200);
    res.end("abc");
  });
  const res = await request(url, { headers: { "accept-encoding": "*;q=0" } });
  equal(present, "writeHeader" in ServerResponse.prototype);
  equal(res.statusCode, 406);
  equal(res.headers.vary, "Accept-Encoding");
  equal(await res.body.text(), "");
});

for (const mode of ["send", "pipe"]) {
  for (const chunked of [true, false]) {
    it(`keeps the socket after refusing ${mode}(request), chunked=${chunked}`, async () => {
      app.use((ct: Context) => {
        if (ct.request.url === "/next") return ct.text("ok");
        if (mode === "send") return ct.send(ct.request);
        ct.done = true;
        ct.request.pipe(ct.response);
        return;
      });
      const socket = connect(Number(url.port), "127.0.0.1");
      let raw = "";
      socket.setTimeout(2000, () => socket.destroy());
      socket.setEncoding("latin1").on("data", (chunk) => {
        raw += chunk;
      });
      const framing = chunked
        ? "Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n"
        : "Content-Length: 3\r\n\r\nabc";
      socket.write(
        "POST / HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: *;q=0\r\n" +
          framing +
          "GET /next HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n",
      );
      await once(socket, "close");
      equal(
        [...raw.matchAll(/HTTP\/1\.1 (\d+)/gu)].map((m) => m[1]),
        ["406", "200"],
      );
      ok(raw.includes("ok"));
    });
  }
}

for (const [accept, ready, tag] of [
  ["identity", false, '"abc"'],
  ["gzip", false, '"abc"'],
  ["gzip", false, 'W/"abc"'],
  ["gzip", true, '"abc"'],
] as const) {
  it(`validates ${accept} GET and HEAD metadata (ready=${ready}, ${tag})`, async () => {
    const bytes = ready ? gzipSync("abc") : Buffer.from("abc");
    const digest = "sha-256=:YWJj:";
    app.use((ct: Context) => {
      ct.done = true;
      const res = ct.response.set({
        ETag: tag,
        "Content-Digest": digest,
        "Repr-Digest": digest,
        Digest: digest,
      });
      if (ready) res.setHeader("Content-Encoding", "gzip");
      if (ct.request.method === "HEAD") res.end();
      else res.end(bytes);
    });
    const dynamic = !ready && accept === "gzip";
    for (const method of ["GET", "HEAD"] as const) {
      const res = await request(url, {
        method,
        headers: { "accept-encoding": accept },
      });
      equal(res.statusCode, 200);
      equal(
        res.headers["content-encoding"],
        accept === "gzip" ? "gzip" : undefined,
      );
      equal(res.headers.etag, dynamic ? 'W/"abc"' : tag);
      for (const field of ["content-digest", "repr-digest", "digest"])
        equal(res.headers[field], dynamic ? undefined : digest);
      const body = Buffer.from(await res.body.arrayBuffer());
      if (method === "HEAD") equal(body.length, 0);
      else equal(dynamic ? gunzipSync(body) : body, bytes);
    }
  });
}

for (const accept of ["gzip", "*;q=0"]) {
  it(`keeps 205 empty for ${accept}`, async () => {
    app.use((ct: Context) => {
      ct.done = true;
      ct.response.writeHead(205);
      ct.response.write("ignored");
      ct.response.end("ignored");
    });
    const res = await request(url, { headers: { "accept-encoding": accept } });
    equal(res.statusCode, 205);
    equal(res.headers["content-encoding"], undefined);
    equal(await res.body.text(), "");
  });
}

const file = new URL("../package.json", import.meta.url);
const bytes = await readFile(file);
const { mtime } = await stat(file);
for (const [accept, ready, status] of [
  ["*;q=0", false, 406],
  ["gzip;q=0, *", true, 406],
  ["gzip", false, 304],
] as const) {
  it(`checks ${accept} before returning 304 (ready=${ready})`, async () => {
    app.use((ct: Context) => {
      if (ready) ct.setHeader("Content-Encoding", "gzip");
      return ct.setHeader("ETag", '"file"').sendFile(file);
    });
    const res = await request(url, {
      headers: {
        "accept-encoding": accept,
        "if-modified-since": mtime.toUTCString(),
      },
    });
    equal(res.statusCode, status);
    equal(res.headers.etag, status === 304 ? 'W/"file"' : undefined);
    equal(await res.body.text(), "");
  });
}

for (const [method, initial, condition, status] of [
  ["HEAD", 200, "", 200],
  ["POST", 200, "", 200],
  ["GET", 404, "", 404],
  ["GET", 200, '"file"', 206],
  ["GET", 200, '"other"', 200],
  ["GET", 200, 'W/"file"', 200],
  ["GET", 200, "invalid", 200],
  ["GET", 200, mtime.toUTCString(), 200],
  ["GET", 200, new Date(mtime.getTime() + 10000).toUTCString(), 200],
  ["GET", 200, new Date(mtime.getTime() - 10000).toUTCString(), 200],
] as const) {
  it(`applies Range only to an eligible ${method} ${initial} with If-Range ${condition}`, async () => {
    app.use((ct: Context) =>
      ct.status(initial).setHeader("ETag", '"file"').sendFile(file),
    );
    const res = await request(url, {
      method,
      headers: {
        range: "bytes=0-2",
        "accept-encoding": "identity",
        ...(condition ? { "if-range": condition } : {}),
      },
    });
    equal(res.statusCode, status);
    equal(
      res.headers["content-range"],
      status === 206 ? `bytes 0-2/${bytes.length}` : undefined,
    );
    equal(
      Buffer.from(await res.body.arrayBuffer()),
      method === "HEAD"
        ? Buffer.alloc(0)
        : status === 206
          ? bytes.subarray(0, 3)
          : bytes,
    );
  });
}
