/* eslint-disable init-declarations, @typescript-eslint/no-floating-promises, sort-imports */
import { deepEqual, ok } from "node:assert/strict";
import { once } from "node:events";
import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Binden, Context } from "binden";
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
      for (const event of ["data", "end", "error", "close"]) {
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

  it("Replies with 415 error when FormData reaches the `fields` limit (by default)", async () => {
    const body = new FormData();
    body.append("k1", "v1");
    body.append("k2", "v2");

    app.use(multipart({ limits: { fields: 1 } }));

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 415);
  });

  it("Passes an incomplete FormData when it reaches the `fields` limit (`throw_limits = false`)", async () => {
    const body = new FormData();
    body.append("k1", "v1");
    body.append("k2", "v2");

    const assert = (context: Context): Promise<void> => {
      ok(context.request.body instanceof FormData);
      deepEqual(context.request.body.getAll("k1"), ["v1"]);
      ok(context.request.body.get("k2") === null);
      return context.send();
    };

    app.use(
      new Multipart({ config: { limits: { fields: 1 } }, throw_limits: false }),
      assert,
    );

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 200);
  });

  it("Replies with 415 error when FormData reaches the `files` limit (by default)", async () => {
    const body = new FormData();
    body.append("file1", new File([Buffer.allocUnsafe(50)], "file1.txt"));
    body.append("file2", new File([Buffer.allocUnsafe(150)], "file2.txt"));

    app.use(multipart({ limits: { files: 1 } }));

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 415);
  });

  it("Passes an incomplete FormData when it reaches the `files` limit (`throw_limits = false`)", async () => {
    const body = new FormData();
    const file1 = new File([Buffer.allocUnsafe(50)], "file1.txt", {
      type: "application/octet-stream",
    });
    const file2 = new File([Buffer.allocUnsafe(150)], "file2.txt", {
      type: "application/octet-stream",
    });
    body.append("file1", file1);
    body.append("file2", file2);

    const assert = (context: Context): Promise<void> => {
      ok(context.request.body instanceof FormData);

      const actual_file1 = context.request.body.get("file1");
      const actual_file2 = context.request.body.get("file2");

      ok(actual_file1 instanceof File);
      ok(actual_file2 === null);

      deepEqual(actual_file1.name, file1.name);
      deepEqual(actual_file1.size, file1.size);
      deepEqual(actual_file1.type, file1.type);

      return context.send();
    };

    app.use(
      new Multipart({ config: { limits: { files: 1 } }, throw_limits: false }),
      assert,
    );

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 200);
  });

  it("Replies with 415 error when FormData exceeds the `fileSize` limit (by default)", async () => {
    const body = new FormData();
    body.append("file1", new File([Buffer.allocUnsafe(50)], "file1.txt"));
    body.append("file2", new File([Buffer.allocUnsafe(150)], "file2.txt"));

    app.use(multipart({ limits: { fileSize: 100 } }));

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 415);
  });

  it("Passes an incomplete FormData when it reaches the `fileSize` limit (`throw_limits = false`)", async () => {
    const body = new FormData();
    const file1 = new File([Buffer.allocUnsafe(50)], "file1.txt", {
      type: "application/octet-stream",
    });
    const file2 = new File([Buffer.allocUnsafe(150)], "file2.txt", {
      type: "application/octet-stream",
    });
    body.append("file1", file1);
    body.append("file2", file2);

    const assert = (context: Context): Promise<void> => {
      ok(context.request.body instanceof FormData);

      const actual_file1 = context.request.body.get("file1");
      const actual_file2 = context.request.body.get("file2");

      ok(actual_file1 instanceof File);
      ok(actual_file2 instanceof File);

      deepEqual(actual_file1.name, file1.name);
      deepEqual(actual_file1.size, file1.size);
      deepEqual(actual_file1.type, file1.type);

      deepEqual(actual_file2.name, file2.name);
      deepEqual(actual_file2.size, 100);
      deepEqual(actual_file2.type, file2.type);

      return context.send();
    };

    app.use(
      new Multipart({
        config: { limits: { fileSize: 100 } },
        throw_limits: false,
      }),
      assert,
    );

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 200);
  });

  it("Replies with 415 error when FormData exceeds the `parts` limit (by default)", async () => {
    const body = new FormData();
    const file = new File(["123"], "file.txt", {
      type: "plain/txt",
    });
    body.append("file", file);
    body.append("k1", "v1");
    body.append("k2", "v2");

    app.use(multipart({ limits: { parts: 2 } }));

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 415);
  });

  it("Passes an incomplete FormData when it reaches the `parts` limit (`throw_limits = false`)", async () => {
    const body = new FormData();
    const file = new File(["123"], "file.txt", {
      type: "plain/txt",
    });
    body.append("file", file);
    body.append("k1", "v1");
    body.append("k2", "v2");

    const assert = (context: Context): Promise<void> => {
      ok(context.request.body instanceof FormData);

      const actual_file = context.request.body.get("file");
      ok(actual_file instanceof File);
      deepEqual(actual_file.name, file.name);
      deepEqual(actual_file.size, file.size);
      deepEqual(actual_file.type, file.type);
      deepEqual(context.request.body.get("k1"), "v1");
      deepEqual(context.request.body.get("k2"), null);

      return context.send();
    };

    app.use(
      new Multipart({ config: { limits: { parts: 2 } }, throw_limits: false }),
      assert,
    );

    const response = await fetch(url, { method: "POST", body });
    await response.text();
    deepEqual(response.status, 200);
  });

  for (const [limit, value, status] of [
    [3, "ab", 200],
    [3, "abc", 200],
    [3, "abcd", 415],
    [0, "", 200],
    [0, "a", 415],
    [4, "аб", 200],
    [3, "аб", 415],
    [4, "🙂", 200],
    [3, "🙂", 415],
    [undefined, "a".repeat(1024 * 1024), 200],
    [undefined, "a".repeat(1024 * 1024 + 1), 415],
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

  it("keeps Busboy byte truncation for a split UTF-8 field in soft mode", async () => {
    app.use(
      new Multipart({
        config: { limits: { fieldSize: 3 } },
        throw_limits: false,
      }),
      async (ct: Context) => {
        ok(ct.request.body instanceof FormData);
        await ct.json(ct.request.body.getAll("key"));
      },
    );
    const body = new FormData();
    for (const value of ["abc", "abcd", "аб", "🙂"]) body.append("key", value);
    const result = await fetch(url, { method: "POST", body });
    deepEqual(result.status, 200);
    deepEqual(await result.json(), ["abc", "abc", "а�", "�"]);
  });

  for (const limits of [
    { fieldSize: 1 },
    { fields: 1 },
    { fileSize: 1 },
    { files: 1 },
    { parts: 2 },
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
          await ct.json(ct.request.body.getAll("first"));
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
      deepEqual(response.status, 415);
      await response.text();
      ok(firstRequest);
      deepEqual(firstRequest.body, undefined);
      deepEqual(calls, 0);

      const valid = new FormData();
      valid.append("first", "b");
      const success = await fetch(url, { method: "POST", body: valid });
      deepEqual(success.status, 200);
      deepEqual(await success.json(), ["b"]);
      deepEqual(calls, 1);
      deepEqual(firstRequest.body, undefined);
    });
  }

  for (const [fileSize, value, throw_limits, status] of [
    [3, "ab", true, 200],
    [3, "abc", true, 200],
    [3, "abcd", true, 415],
    [0, "", true, 200],
    [0, "a", true, 415],
    [3, "аб", false, 200],
    [0, "a", false, 200],
  ] as const) {
    it(`limits files to ${fileSize} bytes (received ${Buffer.byteLength(value)}, strict=${throw_limits})`, async () => {
      app.use(
        new Multipart({
          config: { limits: Object.freeze({ fileSize }) },
          throw_limits,
        }),
        async (ct: Context) => {
          ok(ct.request.body instanceof FormData);
          const file = ct.request.body.get("file");
          ok(file instanceof File);
          await ct.send(Buffer.from(await file.arrayBuffer()));
        },
      );
      const body = new FormData();
      body.append("file", new File([value], "sample.txt"));
      const result = await fetch(url, { method: "POST", body });
      deepEqual(result.status, status);
      if (status === 200)
        deepEqual(
          Buffer.from(await result.arrayBuffer()),
          Buffer.from(value).subarray(0, fileSize),
        );
    });
  }

  for (const parts of [0, 2]) {
    it(`rejects an unfinished extra file at parts=${parts}`, async () => {
      let firstRequest: Context["request"] | undefined;
      let calls = 0;
      app.use(
        (ct: Context) => {
          firstRequest = ct.request;
        },
        multipart({ limits: Object.freeze({ parts }) }),
        () => {
          calls++;
        },
      );

      const client = request(url, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        signal: AbortSignal.timeout(3000),
      });
      const field =
        '--x\r\nContent-Disposition: form-data; name="key"\r\n\r\na';
      const file =
        '--x\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nb';
      try {
        const response = once(client, "response");
        // Leave the last file open. The parser must reject it before the next boundary.
        if (parts) client.write(field + "\r\n" + file + "\r\n");
        client.write(file);
        const [result] = await response;
        deepEqual(result.statusCode, 415);
        result.resume();
        ok(firstRequest);
        deepEqual(firstRequest.body, undefined);
        deepEqual(calls, 0);
      } finally {
        client.destroy();
      }
    });
  }

  for (const [parts, extra, strict, status] of [
    [2, false, true, 200],
    [2, true, true, 415],
    [2, true, false, 200],
    [3, true, true, 200],
    [0, false, true, 415],
    [0, false, false, 200],
  ] as const) {
    it(`allows ${parts} parts (received ${extra ? 3 : 2}, strict=${strict})`, async () => {
      app.use(
        new Multipart({ config: { limits: { parts } }, throw_limits: strict }),
        async (ct: Context) => {
          ok(ct.request.body instanceof FormData);
          const file = ct.request.body.get("file");
          await ct.json({
            field: ct.request.body.get("field"),
            file: file instanceof File ? await file.text() : null,
            extra: ct.request.body.get("extra"),
          });
        },
      );
      const body = new FormData();
      body.append("field", "first");
      body.append("file", new File(["last"], "file.txt"));
      if (extra) body.append("extra", "third");
      const result = await fetch(url, { method: "POST", body });
      deepEqual(result.status, status);
      if (status === 200)
        deepEqual(await result.json(), {
          field: parts ? "first" : null,
          file: parts ? "last" : null,
          extra: parts === 3 ? "third" : null,
        });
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
});
