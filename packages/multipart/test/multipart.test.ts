/* eslint-disable init-declarations, @typescript-eslint/no-floating-promises, sort-imports */
import { deepEqual, ok } from "node:assert/strict";
import { once } from "node:events";
import { Agent, request, type Server } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { BodyParser } from "@binden/body";
import { Binden, ContentType, Context } from "binden";
import multipart, { Multipart } from "../index.js";

describe("Multipart", () => {
  let app: Binden;
  let server: Server;
  let url: string;

  beforeEach(async () => {
    app = new Binden();
    server = app.createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    ok(address && typeof address !== "string");
    url = `http://127.0.0.1:${address.port}/`;
  });

  afterEach(async () => {
    const closed = server[Symbol.asyncDispose]();
    server.closeAllConnections();
    await closed;
  });

  const multipartType = "multipart/form-data; boundary=x";
  const first = '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n';
  const both =
    first +
    '--x\r\nContent-Disposition: form-data; name="b"\r\n\r\n2\r\n--x--\r\n';

  // Observe cleanup before the server adds any listeners for an early response.
  function observeParser(
    parser = multipart(),
    afterStart?: (ct: Context) => void,
  ) {
    const events = ["data", "end", "error", "close", "newListener"];
    let observed: Context | undefined;
    let remaining: string[] = [];
    app.use(
      async (ct: Context) => {
        observed = ct;
        const listeners = events.map((event) => ct.request.listeners(event));
        try {
          const parsed = parser.run(ct);
          afterStart?.(ct);
          await parsed;
        } finally {
          remaining = events.filter((event, i) =>
            ct.request
              .listeners(event)
              .some((fn) => !listeners[i].includes(fn)),
          );
        }
      },
      (ct: Context) => ct.send(),
    );
    return () => {
      ok(observed);
      deepEqual(remaining, []);
      return observed.request;
    };
  }

  for (const timing of ["before", "during setup", "during"] as const) {
    it(
      "rejects a competing readable listener " + timing + " parsing",
      async () => {
        const reader = () => {};
        const listen = ({ request }: Context) => {
          request.on("readable", reader);
        };
        if (timing === "before") app.use(listen);
        if (timing === "during setup") {
          app.use((ct: Context) => {
            ct.request.on("newListener", (event) => {
              if (event === "data") listen(ct);
            });
          });
        }
        const result = observeParser(multipart(), (ct) => {
          if (timing === "during") ct.request.once("data", () => listen(ct));
        });
        const client = request(url, {
          method: "POST",
          headers: { "Content-Type": multipartType },
          signal: AbortSignal.timeout(2000),
        });
        try {
          const done = once(client, "response");
          if (timing === "during") {
            // Leave the upload open after the first part.
            client.write(first + "--x\r\n");
          } else client.end(both);
          const [response] = await done;
          response.resume();
          await once(response, "end");
          deepEqual(response.statusCode, 415);
          deepEqual(response.headers.connection, "close");
          const incoming = result();
          deepEqual(incoming.body, undefined);
          ok(incoming.listeners("readable").includes(reader));
          incoming.off("readable", reader);
        } finally {
          client.destroy();
        }
      },
    );
  }

  for (const event of ["end", "close", "data"]) {
    it(
      "rejects a synchronous read during registration of " + event,
      async () => {
        let consumed: Buffer | null = null;
        app.use(async ({ request }: Context) => {
          if (request.readableLength < first.length)
            await once(request, "readable");
          function readPrefix(name: string | symbol): void {
            if (name !== event) return;
            request.off("newListener", readPrefix);
            consumed = request.read(first.length);
          }
          request.on("newListener", readPrefix);
        });
        const result = observeParser();
        const client = request(url, {
          method: "POST",
          headers: {
            "Content-Type": multipartType,
            "Transfer-Encoding": "chunked",
          },
          signal: AbortSignal.timeout(2000),
        });
        const done = once(client, "response");
        client.end(both);
        const [response] = await done;
        response.resume();
        await once(response, "end");
        deepEqual(consumed, Buffer.from(first));
        deepEqual(response.statusCode, 415);
        deepEqual(response.headers.connection, "close");
        deepEqual(result().body, undefined);
      },
    );
  }

  const upload =
    first +
    '--x\r\nContent-Disposition: form-data; name="k"\r\n\r\n' +
    "x".repeat(256 * 1024) +
    "\r\n--x--\r\n";

  async function checkKeepAlive(
    result: ReturnType<typeof observeParser>,
    chunked: boolean,
    status: number,
    { conflict = false, type = multipartType, gzip = false } = {},
  ) {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const payload = gzip ? gzipSync(upload, { level: 0 }) : upload;
    try {
      for (const method of ["POST", "GET"]) {
        const post = method === "POST";
        const client = request(url, {
          method,
          agent,
          headers: post
            ? {
                "Content-Type": type,
                ...(gzip && { "Content-Encoding": "gzip" }),
                ...(chunked
                  ? { "Transfer-Encoding": "chunked" }
                  : { "Content-Length": Buffer.byteLength(payload) }),
              }
            : {},
          signal: AbortSignal.timeout(3000),
        });
        const done = once(client, "response");
        client.end(post ? payload : undefined);
        const [response] = await done;
        response.resume();
        await once(response, "end");
        deepEqual(response.statusCode, post ? status : 200);
        if (post) {
          deepEqual(
            response.headers.connection,
            conflict ? "close" : "keep-alive",
          );
          const { body } = result();
          if (status === 200) ok(body instanceof FormData);
          else deepEqual(body, undefined);
        } else deepEqual(client.reusedSocket, !conflict);
      }
    } finally {
      agent.destroy();
    }
  }

  for (const mode of ["readable", "byte", "pause", "unread"]) {
    for (const chunked of [false, true]) {
      it(`handles keep-alive after ${mode} (chunked=${chunked})`, async () => {
        const conflict = mode !== "unread";
        app.use(async ({ request }: Context) => {
          if (request.method !== "POST") return;
          if (mode === "readable") request.on("readable", () => {});
          if (mode === "byte") {
            while (!request.read(1)) await once(request, "readable");
          }
          if (mode === "pause") {
            await new Promise<void>((resolve) => {
              request.once("data", () => {
                request.pause();
                resolve();
              });
            });
          }
        });
        await checkKeepAlive(observeParser(), chunked, conflict ? 415 : 200, {
          conflict,
        });
      });
    }
  }

  for (const mode of ["unread", "paused", "read(0)", "once readable"]) {
    for (const chunked of [false, true]) {
      for (const reason of ["bodySize", "missing boundary", "gzip"]) {
        it(`reuses the socket after ${reason} with ${mode} (chunked=${chunked})`, async () => {
          app.use(async ({ request }: Context) => {
            if (request.method !== "POST") return;
            if (mode === "paused") request.pause();
            if (mode === "read(0)") request.read(0);
            if (mode === "once readable") await once(request, "readable");
          });
          const oversized = reason === "bodySize";
          const result = observeParser(
            oversized
              ? multipart({ limits: { bodySize: 64 * 1024 } })
              : multipart(),
          );
          await checkKeepAlive(result, chunked, oversized ? 413 : 415, {
            type:
              reason === "missing boundary"
                ? "multipart/form-data"
                : multipartType,
            gzip: reason === "gzip",
          });
        });
      }
    }
  }

  for (const boundary of ["x", "y"]) {
    it(`uses the boundary set after BodyParser (body=${boundary})`, async () => {
      app.use(new BodyParser(), ({ request }: Context) => {
        request.headers["content-type"] = "multipart/form-data; boundary=y";
      });
      const result = observeParser();
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": multipartType },
        body: both.replaceAll("--x", "--" + boundary),
        signal: AbortSignal.timeout(2000),
      });
      await response.text();
      const { body } = result();
      if (boundary === "x") {
        deepEqual(response.status, 415);
        deepEqual(body, undefined);
      } else {
        deepEqual(response.status, 200);
        ok(body instanceof FormData);
        deepEqual(
          [...body],
          [
            ["a", "1"],
            ["b", "2"],
          ],
        );
      }
    });
  }

  it("resumes an explicitly paused, unread request", async () => {
    app.use((ct: Context) => {
      ct.request.pause();
    });
    const result = observeParser();
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": multipartType },
      body: both,
      signal: AbortSignal.timeout(2000),
    });
    await response.text();
    deepEqual(response.status, 200);
    const { body } = result();
    ok(body instanceof FormData);
    deepEqual(
      [...body],
      [
        ["a", "1"],
        ["b", "2"],
      ],
    );
  });

  for (const [encoding, level] of [
    ["gzip", 0],
    ["gzip", 6],
    ["gzip"],
    ["br"],
    ["deflate"],
    ["unknown"],
    ["identity, gzip"],
    ["identity, identity"],
    ["IdEnTiTy"],
  ] as const) {
    it(`checks raw Content-Encoding ${encoding} (gzip level ${level ?? "none"})`, async () => {
      const result = observeParser();
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": multipartType,
          "Content-Encoding": encoding,
        },
        body: level === undefined ? both : gzipSync(both, { level }),
      });
      await response.text();
      const { body } = result();
      if (encoding === "IdEnTiTy") {
        deepEqual(response.status, 200);
        ok(body instanceof FormData);
        deepEqual(
          [...body],
          [
            ["a", "1"],
            ["b", "2"],
          ],
        );
      } else {
        deepEqual(response.status, 415);
        deepEqual(body, undefined);
      }
    });
  }

  for (const chunked of [false, true]) {
    it(`rejects a request with the first part consumed (chunked=${chunked})`, async () => {
      app.use(async ({ request: incoming }: Context) => {
        let prefix = incoming.read(first.length);
        while (prefix === null) {
          await once(incoming, "readable");
          prefix = incoming.read(first.length);
        }
        deepEqual(prefix, Buffer.from(first));
      });
      const result = observeParser();
      const client = request(url, {
        method: "POST",
        headers: {
          "Content-Type": multipartType,
          ...(chunked
            ? { "Transfer-Encoding": "chunked" }
            : { "Content-Length": Buffer.byteLength(both) }),
        },
        signal: AbortSignal.timeout(2000),
      });
      const done = once(client, "response");
      client.end(both);
      const [response] = await done;
      response.resume();
      await once(response, "end");
      deepEqual(response.statusCode, 415);
      deepEqual(result().body, undefined);
    });
  }

  for (const delta of [-1, 1]) {
    it(`checks Content-Length against bytes received (delta=${delta})`, async () => {
      // Alter the middleware-visible length only, leaving HTTP framing intact.
      app.use(({ request }: Context) => {
        request.headers["content-length"] = String(
          Buffer.byteLength(both) + delta,
        );
      });
      const result = observeParser();
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": multipartType },
        body: both,
      });
      await response.text();
      deepEqual(response.status, 415);
      deepEqual(result().body, undefined);
    });
  }

  for (const [part, option] of [
    ["field", ""],
    ["file", '; filename="file.txt"'],
  ] as const) {
    it(`settles an interrupted multipart ${part} upload and removes its listeners`, async () => {
      const reading = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<Context>();
      let calls = 0;
      app.use(
        async (ct: Context) => {
          ct.request.once("data", () => reading.resolve());
          try {
            await new Multipart().run(ct);
          } finally {
            settled.resolve(ct);
          }
        },
        () => {
          calls++;
        },
      );
      const client = request(url, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
      });
      client.on("error", () => {});
      client.write(
        `--x\r\nContent-Disposition: form-data; name="part"${option}\r\n\r\npartial`,
      );
      await reading.promise;
      client.destroy();
      const ct = await settled.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      deepEqual(ct.request.body, undefined);
      deepEqual(calls, 0);
      for (const event of ["data", "end", "error", "close", "newListener"]) {
        deepEqual(ct.request.listenerCount(event), 0, event);
      }
    });
  }

  it("Skips when method is `GET`", async () => {
    const message = { success: true };
    const assert = async (ct: Context): Promise<void> => {
      ok(ct.request.method === "GET");
      ok(typeof ct.request.body === "undefined");
      await ct.json(message);
    };

    app.use(new Multipart(), assert);

    const response = await fetch(url);
    const data = (await response.json()) as unknown;
    deepEqual(response.status, 200);
    deepEqual(data, message);
  });

  it("Skips when method is `HEAD`", async () => {
    const assert = async (ct: Context): Promise<void> => {
      ok(ct.request.method === "HEAD");
      ok(typeof ct.request.body === "undefined");
      await ct.send();
    };

    app.use(new Multipart(), assert);

    const response = await fetch(url, { method: "HEAD" });
    const data = (await response.text()) as unknown;
    deepEqual(response.status, 200);
    deepEqual(data, "");
  });

  it("Skips when no `Content-Type` header is present", async () => {
    const body = "Hello World";
    const assert = async (ct: Context): Promise<void> => {
      ok(typeof ct.request.headers["content-type"] === "undefined");
      ok(typeof ct.request.body === "undefined");
      await ct.send();
    };

    app.use(multipart(), assert);

    await new Promise<void>((resolve, reject) => {
      request(url, { method: "POST" })
        .on("response", (response) => {
          const chunks: Buffer[] = [];
          response
            .on("data", (chunk: Buffer) => {
              chunks.push(chunk);
            })
            .on("error", reject)
            .on("end", () => {
              try {
                deepEqual(Buffer.concat(chunks).toString(), "");
                ok(response.statusCode === 200);
                resolve();
              } catch (error) {
                reject(error as Error);
              }
            });
        })
        .on("error", reject)
        .end(body);
    });
  });

  it("Skips when `Content-Type` is not `multipart/form-data`", async () => {
    const body = "Hello World";
    const ct = "image/jpeg";
    const assert = async (context: Context): Promise<void> => {
      deepEqual(context.request.headers["content-type"], ct);
      ok(typeof context.request.body === "undefined");
      await context.send();
    };

    app.use(multipart(), assert);

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": ct },
      body,
    });
    const data = (await response.text()) as unknown;
    deepEqual(response.status, 200);
    deepEqual(data, "");
  });

  for (const [delimiter, status] of [
    ["FoO", 200],
    ["foo", 415],
  ] as const) {
    it(
      "matches the constructed Content-Type boundary against " + delimiter,
      async () => {
        const result = observeParser();
        const type = new ContentType({
          type: "Multipart/Form-Data",
          boundary: "FoO",
        });
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": type.toString() },
          body: both.replaceAll("--x", "--" + delimiter),
        });
        await response.text();
        deepEqual(response.status, status);
        const { body } = result();
        if (status === 415) deepEqual(body, undefined);
        else {
          ok(body instanceof FormData);
          deepEqual(
            [...body],
            [
              ["a", "1"],
              ["b", "2"],
            ],
          );
        }
      },
    );
  }

  it("recognizes only a complete multipart media type", async () => {
    const result = observeParser();
    for (const type of [
      "multipart/form-datax",
      "text/plain; note=multipart/form-data",
      "multipart/form-data extra",
    ]) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": type },
        body: both,
      });
      await response.text();
      deepEqual(response.status, 200);
      deepEqual(result().body, undefined);
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "Multipart/Form-DATA \t; boundary=x" },
      body: both,
    });
    await response.text();
    deepEqual(response.status, 200);
    ok(result().body instanceof FormData);
  });

  for (const suffix of [
    "",
    "; boundary=",
    '; boundary=""',
    '; boundary="abc',
    "; boundary=x; bad",
    "; boundary=x; boundary=y",
    '; boundary="bad;"',
    "; boundary=" + "a".repeat(71),
  ]) {
    it("rejects invalid multipart parameters " + suffix, async () => {
      app.use(multipart(), (ct: Context) => ct.send());
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "multipart/form-data" + suffix },
        body: "--x--\r\n",
      });
      await res.text();
      deepEqual(res.status, 415);
    });
  }

  for (const type of [
    multipartType + ";",
    multipartType + ";; note=1",
    "multipart/form-data; ; boundary=x",
  ]) {
    it("accepts empty parameter slots in " + type, async () => {
      const result = observeParser();
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": type },
        body: both,
      });
      await response.text();
      deepEqual(response.status, 200);
      const { body } = result();
      ok(body instanceof FormData);
      deepEqual(
        [...body],
        [
          ["a", "1"],
          ["b", "2"],
        ],
      );
    });
  }

  it("accepts boundary after quoted parameters and escaped characters", async () => {
    app.use(multipart(), (ct: Context) => {
      ok(ct.request.body instanceof FormData);
      return ct.json([...ct.request.body.entries()]);
    });
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type":
          'Multipart/Form-Data; note="a;\\"b"; charset=utf-8; Boundary="x=y"',
      },
      body: '--x=y\r\nContent-Disposition: form-data; name="field"\r\n\r\nvalue\r\n--x=y--\r\n',
    });
    deepEqual(response.status, 200);
    deepEqual(await response.json(), [["field", "value"]]);
  });

  it("Parses body as `FormData`", async () => {
    const msg = { success: true };
    const body = new FormData();
    body.append("name1", "value11");
    body.append("name1", "value12");
    body.append("name2", "value2");
    const file11 = new File(
      [JSON.stringify({ hello: "world" })],
      "file11.json",
      { type: "application/json" },
    );
    const file12 = new File(["<html></html>"], "file12.html", {
      type: "plain/html",
    });
    const file2 = new File(["Hello World"], "file2.txt", {
      type: "plain/txt",
    });
    body.append("file1", file11);
    body.append("file1", file12);
    body.append("file2", file2);

    const assert = async (context: Context): Promise<void> => {
      deepEqual(context.request.content_type?.type, "multipart/form-data");
      ok(context.request.content_type.boundary !== null);
      const { body: actual } = context.request;
      ok(actual instanceof FormData);
      deepEqual([...actual.keys()], [...body.keys()]);
      for (const key of new Set(actual.keys())) {
        const values = (form: FormData) =>
          form
            .getAll(key)
            .map((item) => (typeof item === "string" ? item : item.name));
        deepEqual(values(actual), values(body));
      }
      const [actual_file11, actual_file12] = actual.getAll("file1") as File[];
      deepEqual(actual_file11.name, file11.name);
      deepEqual(actual_file11.size, file11.size);
      deepEqual(actual_file11.type, file11.type);
      deepEqual(actual_file12.name, file12.name);
      deepEqual(actual_file12.type, file12.type);
      deepEqual(actual_file12.size, file12.size);
      const [files2] = actual.getAll("file2") as File[];
      deepEqual(files2.name, file2.name);
      deepEqual(files2.type, file2.type);
      deepEqual(files2.size, file2.size);
      await context.json(msg);
    };

    app.use(multipart(), assert);

    const response = await fetch(url, { method: "POST", body });
    const data = (await response.json()) as unknown;
    deepEqual(response.status, 200);
    deepEqual(data, msg);
  });

  it("Replies with 415 error when request body is not a valid FormData", async () => {
    const ct = "multipart/form-data; boundary=----formdata-undici-064882379910";

    app.use(multipart());

    const response = await fetch(url, {
      method: "POST",
      body: "Hello World",
      headers: { "Content-Type": ct },
    });
    const data = await response.text();
    deepEqual(response.status, 415);
    deepEqual(data, "");
  });

  for (const [limit, value, status] of [
    [3, "ab", 200],
    [3, "abc", 200],
    [3, "abcd", 413],
    [0, "", 200],
    [0, "a", 413],
    [4, "аб", 200],
    [3, "аб", 413],
    [4, "🙂", 200],
    [3, "🙂", 413],
    [undefined, "a".repeat(1024 * 1024), 200],
    [undefined, "a".repeat(1024 * 1024 + 1), 413],
  ] as const) {
    it(`limits each field to ${limit ?? "the default"} bytes (received ${Buffer.byteLength(value)} bytes, ${value.slice(0, 2)})`, async () => {
      const limits = Object.freeze(
        limit === undefined ? {} : { fieldSize: limit },
      );
      app.use(multipart({ limits }), async (ct: Context) => {
        ok(ct.request.body instanceof FormData);
        await ct.json(ct.request.body.getAll("key"));
      });
      const body = new FormData();
      body.append("key", "");
      body.append("key", value);
      const result = await fetch(url, { method: "POST", body });
      deepEqual(result.status, status);
      if (status === 200) deepEqual(await result.json(), ["", value]);
    });
  }

  for (const [fileSize, value, status] of [
    [3, "ab", 200],
    [3, "abc", 200],
    [3, "abcd", 413],
    [0, "", 200],
    [0, "a", 413],
    [3, "аб", 413],
    [4, "аб", 200],
  ] as const) {
    it(`limits files to ${fileSize} bytes (received ${Buffer.byteLength(value)})`, async () => {
      const result = observeParser(
        new Multipart({ limits: Object.freeze({ fileSize }) }),
      );
      const body = new FormData();
      body.append("file", new File([value], "sample.txt"));
      const response = await fetch(url, { method: "POST", body });
      await response.text();
      deepEqual(response.status, status);
      const parsed = result().body;
      if (status === 413) deepEqual(parsed, undefined);
      else {
        ok(parsed instanceof FormData);
        const file = parsed.get("file");
        ok(file instanceof File);
        deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(value));
      }
    });
  }

  for (const limits of [
    { fieldSize: 1 },
    { fields: 1 },
    { fileSize: 1 },
    { files: 1 },
    { parts: 1 },
    { bodySize: 16 },
    { fieldNameSize: 2 },
    { headerSize: 10 },
    { headerPairs: 1 },
    {},
  ]) {
    it(`never exposes partial data after ${Object.keys(limits)[0] ?? "malformed input"}`, async () => {
      let firstRequest: Context["request"] | undefined;
      let calls = 0;
      app.use(
        (ct: Context) => {
          firstRequest ??= ct.request;
        },
        multipart({ limits }),
        async (ct: Context) => {
          calls++;
          ok(ct.request.body instanceof FormData);
          await ct.json(ct.request.body.getAll("k"));
        },
      );
      const body = new FormData();
      body.append("first", "a");
      body.append("second", "bb");
      body.append("file", new File(["ab"], "file.txt"));
      body.append("file", new File(["cd"], "other.txt"));
      const options = Object.keys(limits).length
        ? { body }
        : {
            headers: { "content-type": "multipart/form-data; boundary=x" },
            body: '--x\r\nContent-Disposition: form-data; name="field"\r\n\r\nok\r\n--x\r\ninvalid\r\n\r\n',
          };
      const response = await fetch(url, { method: "POST", ...options });
      deepEqual(response.status, Object.keys(limits).length ? 413 : 415);
      await response.text();
      ok(firstRequest);
      deepEqual(firstRequest.body, undefined);
      deepEqual(calls, 0);

      // The smallest body and header limits can only fit an empty form.
      const empty = "bodySize" in limits || "headerSize" in limits;
      const valid = new FormData();
      valid.append("k", "b");
      const success = await fetch(url, {
        method: "POST",
        ...(empty
          ? { headers: { "Content-Type": multipartType }, body: "--x--\r\n" }
          : { body: valid }),
      });
      deepEqual(success.status, 200);
      deepEqual(await success.json(), empty ? [] : ["b"]);
      deepEqual(calls, 1);
      deepEqual(firstRequest.body, undefined);
    });
  }

  it("preserves wire order across files and fields with repeated names", async () => {
    const body = new FormData();
    body.append("item", new File(["one"], "a.txt"));
    body.append("item", "field");
    body.append("item", new File(["two"], "b.txt"));
    body.append("other", "last");
    let parsed: unknown;
    app.use(multipart(), (ct: Context) => {
      parsed = ct.request.body;
      return ct.send();
    });
    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 200);
    ok(parsed instanceof FormData);
    deepEqual(
      [...parsed.entries()].map(([name, value]) => [
        name,
        typeof value === "string" ? value : value.name,
      ]),
      [
        ["item", "a.txt"],
        ["item", "field"],
        ["item", "b.txt"],
        ["other", "last"],
      ],
    );
  });
  for (const extra of [0, 1]) {
    it(`counts chunked bytes including the epilogue (extra=${extra})`, async () => {
      const form =
        '--x\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--x--\r\n';
      const limits = Object.freeze({
        bodySize: Buffer.byteLength(form),
        parts: 1,
      });
      const result = observeParser(new Multipart({ limits }));
      const client = request(url, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
      });
      const done = once(client, "response");
      client.write(form);
      client.end("!".repeat(extra));
      const [response] = await done;
      response.resume();
      await once(response, "end");
      deepEqual(response.statusCode, extra ? 413 : 200);
      const { headers, body } = result();
      deepEqual(headers["content-length"], undefined);
      if (extra) deepEqual(body, undefined);
      else {
        ok(body instanceof FormData);
        deepEqual(body.get("k"), "v");
      }
    });
  }

  for (const parts of [0, 2]) {
    it("rejects an unfinished extra file at parts=" + parts, async () => {
      const result = observeParser(
        multipart({ limits: Object.freeze({ parts }) }),
      );
      const client = request(url, {
        method: "POST",
        headers: { "Content-Type": multipartType },
        signal: AbortSignal.timeout(3000),
      });
      const file =
        '--x\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nb';
      try {
        const response = once(client, "response");
        if (parts) client.write(first + file + "\r\n");
        // Leave the extra file open. The parser must reject it before the next boundary.
        client.write(file);
        const [res] = await response;
        res.resume();
        deepEqual(res.statusCode, 413);
        deepEqual(result().body, undefined);
      } finally {
        client.destroy();
      }
    });
  }

  for (const [parts, extra, status] of [
    [2, false, 200],
    [2, true, 413],
    [3, true, 200],
    [0, false, 413],
  ] as const) {
    it(`allows ${parts} parts (received ${extra ? 3 : 2})`, async () => {
      const result = observeParser(new Multipart({ limits: { parts } }));
      const form = new FormData();
      form.append("field", "first");
      form.append("file", new File(["last"], "file.txt"));
      if (extra) form.append("extra", "third");
      const response = await fetch(url, { method: "POST", body: form });
      await response.text();
      deepEqual(response.status, status);
      const { body } = result();
      if (status === 413) deepEqual(body, undefined);
      else {
        ok(body instanceof FormData);
        deepEqual(body.get("field"), "first");
        const file = body.get("file");
        ok(file instanceof File);
        deepEqual(await file.text(), "last");
        deepEqual(body.get("extra"), extra ? "third" : null);
      }
    });
  }

  it("rejects an excessive Content-Length without waiting for the body", async () => {
    app.use(multipart({ limits: { bodySize: 10 } }));
    const client = request(url, {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": 11,
      },
    });
    try {
      const done = once(client, "response");
      client.flushHeaders();
      const [response] = await done;
      deepEqual(response.statusCode, 413);
      response.resume();
    } finally {
      client.destroy();
    }
  });

  it("preserves literal percent sequences and backslashes in FormData", async () => {
    const form = new FormData();
    const names = ["a%22", "a%0A", "a%0D", "a%0a", "a\\", "a\\\\b", "a\\b"];
    for (const name of names) form.append(name, name);
    form.append("a\\", new File(["one"], "100%0a.txt"));
    form.append("a\\\\b", new File(["two"], "a%22%0D%0A.txt"));
    const result = observeParser();
    const response = await fetch(url, { method: "POST", body: form });
    await response.text();
    deepEqual(response.status, 200);
    const { body } = result();
    ok(body instanceof FormData);
    deepEqual([...body.keys()], [...form.keys()]);
    for (const name of names) deepEqual(body.get(name), name);
    const [, one] = body.getAll("a\\");
    const [, two] = body.getAll("a\\\\b");
    ok(one instanceof File && two instanceof File);
    deepEqual(one.name, "100%0a.txt");
    deepEqual(two.name, "a%22%0D%0A.txt");
  });

  it("keeps identical wire names together and preserves UTF-8, file types and bytes", async () => {
    const form = new FormData();
    const bytes = Buffer.from([255, 0, 13, 10, 45, 45, 127]);
    form.append('имя;"', "значение");
    form.append("имя;%22", "совпадение");
    form.append(
      "файл",
      new File([bytes], 'снимок".png', { type: "image/png" }),
    );
    let parsed: unknown;
    app.use(multipart(), (ct: Context) => {
      parsed = ct.request.body;
      return ct.send();
    });
    const response = await fetch(url, { method: "POST", body: form });
    await response.text();
    deepEqual(response.status, 200);
    ok(parsed instanceof FormData);
    deepEqual(parsed.getAll("имя;%22"), ["значение", "совпадение"]);
    const file = parsed.get("файл");
    ok(file instanceof File);
    deepEqual(file.name, "снимок%22.png");
    deepEqual(file.type, "image/png");
    deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  });
});
