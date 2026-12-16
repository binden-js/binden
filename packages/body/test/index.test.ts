/* eslint-disable init-declarations */
import { deepEqual, ok, fail, throws } from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { Ajv as AJV, type JTDDataType } from "ajv/dist/jtd.js";
import { Agent, errors, request } from "undici";
import { Binden, Context, ct_text, ct_json, ct_form } from "binden";

import { BodyParser, type IParse } from "../index.js";

const brotliCompress = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const deflate = promisify(zlib.deflate);

describe("BodyParser", () => {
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

  it("constructor (with an invalid `parse` option)", () => {
    throws(
      () => new BodyParser({ parse: 2 as unknown as IParse }),
      new TypeError("`parse` is not a function"),
    );
  });

  it("text", async () => {
    const body = "Hello World";
    const assert = (ct: Context): Promise<void> => {
      deepEqual(ct.request.body, body);
      return ct.send();
    };

    app.use(new BodyParser(), assert);

    const headers = { "Content-Type": ct_text };
    const response = await request(url, { method: "POST", body, headers });
    ok(response.statusCode === 200);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("Unsupported methods", async () => {
    const assert = (ct: Context): Promise<void> => {
      ok(typeof ct.request.body === "undefined");
      return ct.send();
    };

    app.use(new BodyParser(), assert);

    const { unsupported_methods } = BodyParser;
    // `CONNECT` is not supported, if any
    unsupported_methods.delete("CONNECT");

    for (const method of unsupported_methods) {
      const headers = { "Content-Type": ct_text };
      const response = await request(url, {
        method: method as "GET",
        headers,
      });
      ok(response.statusCode === 200);
      const text = await response.body.text();
      deepEqual(text, "");
    }
  });

  it("Destroyed socket", async (t) => {
    const dispatcher = new Agent();
    t.after(() => dispatcher.close());
    const promise = new Promise<void>((resolve) => {
      const destroy = (ct: Context): void => {
        ct.request.destroy();
        deepEqual(ct.request.destroyed, true);
      };
      const assert = (ct: Context): Promise<void> => {
        ok(typeof ct.request.body === "undefined");
        resolve();
        return ct.send();
      };

      app.use(destroy, new BodyParser(), assert);
    });

    const body = "Hello World";
    const headers = { "Content-Type": ct_text };
    try {
      await request(url, { method: "POST", body, headers, dispatcher });
      fail("Should throw an Error");
    } catch (error: unknown) {
      ok(error instanceof errors.SocketError);
      deepEqual(error.message, `other side closed`);
      deepEqual(error.code, `UND_ERR_SOCKET`);
    }
    await promise;
  });

  for (const [part, option] of [
    ["JSON", ""],
    ["gzip", "gzip"],
    ["layered", "br, gzip"],
  ] as const) {
    it(`settles an interrupted ${part} upload and removes its listeners`, async () => {
      const reading = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<Context>();
      let calls = 0;
      app.use(
        async (ct: Context) => {
          ct.request.once("data", () => reading.resolve());
          try {
            await new BodyParser().run(ct);
          } finally {
            settled.resolve(ct);
          }
        },
        () => {
          calls++;
        },
      );
      const client = httpRequest(url, {
        method: "POST",
        headers: { "content-type": ct_json, "content-encoding": option },
      });
      client.on("error", () => {});
      client.write(option ? Buffer.from([0x1f]) : '{"partial":');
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

  for (const encoding of ["identity", "gzip"]) {
    it(`removes request listeners after a successful ${encoding} upload`, async () => {
      let remaining: number[] = [];
      app.use(new BodyParser(), (ct: Context) => {
        remaining = ["data", "error", "close"].map((event) =>
          ct.request.listenerCount(event),
        );
        return ct.send();
      });
      const response = await request(url, {
        method: "POST",
        body: encoding === "identity" ? "{}" : await gzip("{}"),
        headers: { "Content-Type": ct_json, "Content-Encoding": encoding },
      });
      await response.body.text();
      deepEqual(response.statusCode, 200);
      deepEqual(remaining, [0, 0, 0]);
    });
  }

  it("JSON", async () => {
    const expected = { message: "Hello World" };
    const assert = (ct: Context): Promise<void> => {
      deepEqual(ct.request.body, expected);
      return ct.send();
    };

    app.use(new BodyParser(), assert);

    const headers = { "Content-Type": ct_json };
    const body = JSON.stringify(expected);
    const response = await request(url, { method: "POST", body, headers });
    ok(response.statusCode === 200);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("JSON (with a custom `parse`)", async () => {
    const ajv = new AJV();
    const schema = {
      properties: {
        username: { type: "string" },
        password: { type: "string" },
      },
      additionalProperties: false,
    };
    const parse = ajv.compileParser<JTDDataType<typeof schema>>(schema);
    const inputs: string[] = [];
    const bodies: unknown[] = [];
    app.use(
      new BodyParser({
        parse(input) {
          inputs.push(input);
          return parse(input);
        },
      }),
      (context) => {
        bodies.push(context.request.body);
        return context.send();
      },
    );

    const valid = { username: "someusername", password: "somepassword" };
    const invalid = { username: "someusername" };
    const headers = { "Content-Type": ct_json };
    const requests = [JSON.stringify(valid), JSON.stringify(invalid)];
    for (const body of requests) {
      const response = await request(url, { method: "POST", body, headers });
      deepEqual(response.statusCode, 200);
      deepEqual(await response.body.text(), "");
    }
    deepEqual(inputs, requests);
    deepEqual(bodies, [valid, undefined]);
  });

  it("JSON (invalid)", async () => {
    app.use(new BodyParser());

    const headers = { "Content-Type": ct_json };
    const body = "Not a JSON";
    const response = await request(url, { method: "POST", body, headers });
    deepEqual(response.statusCode, 415);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("form", async () => {
    const body = new URLSearchParams({ message: "Hello World" });
    const assert = (ct: Context): Promise<void> => {
      deepEqual(ct.request.body, body);
      return ct.send();
    };

    app.use(new BodyParser(), assert);

    const headers = { "Content-Type": ct_form };
    const response = await request(url, {
      method: "POST",
      headers,
      body: body.toString(),
    });
    ok(response.statusCode === 200);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("encoding", async () => {
    const expected = { message: "Hello World" };
    let parsed: unknown;
    app.use(new BodyParser(), (context) => {
      parsed = context.request.body;
      return context.send();
    });

    const brotli = await brotliCompress(JSON.stringify(expected));
    const doubleGzip = await gzip(await gzip(brotli));
    const body = await deflate(doubleGzip);

    const ce = "br, x-gzip, gzip, deflate";
    const headers = { "Content-Encoding": ce, "Content-Type": ct_json };
    const response = await request(url, { method: "POST", body, headers });
    deepEqual(response.statusCode, 200);
    deepEqual(parsed, expected);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("Missing `Content-Type`", async () => {
    const body = "Hello World";
    const assert = (ct: Context): Promise<void> => {
      ok(typeof ct.request.body === "undefined");
      return ct.send();
    };

    app.use(new BodyParser(), assert);

    const headers = { "Content-Type": "" };

    const response = await request(url, { method: "POST", body, headers });
    deepEqual(response.statusCode, 200);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("Unsupported `Content-Type`", async () => {
    const body = "Hello World";
    const assert = (ct: Context): Promise<void> => {
      ok(typeof ct.request.body === "undefined");
      return ct.send();
    };

    app.use(new BodyParser(), assert);

    const headers = {
      "Content-Type": "__unsupported__",
      "Content-Encoding": "unknown",
    };
    const response = await request(url, { method: "POST", body, headers });
    deepEqual(response.statusCode, 200);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("Unsupported `Content-Encoding`", async () => {
    const body = "Hello World";

    app.use(new BodyParser());

    const headers = { "Content-Type": ct_json, "Content-Encoding": "compress" };
    const response = await request(url, { method: "POST", body, headers });
    deepEqual(response.statusCode, 415);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  it("Decompressions errors", async () => {
    const body = "Hello World";

    app.use(new BodyParser());

    const headers = { "Content-Type": ct_text, "Content-Encoding": "br" };
    const response = await request(url, { method: "POST", body, headers });
    deepEqual(response.statusCode, 415);
    const text = await response.body.text();
    deepEqual(text, "");
  });

  for (const encoding of [
    "GZIP",
    "identity",
    "unknown",
    "unknown, gzip",
    "gzip, unknown",
    "compress",
    "compress, gzip",
  ]) {
    it(`validates the entire Content-Encoding before parsing ${encoding}`, async () => {
      let calls = 0;
      app.use(
        new BodyParser({
          parse(input) {
            calls++;
            return JSON.parse(input) as unknown;
          },
        }),
        (ct: Context) => ct.send(),
      );
      const input = '{"ok":true}';
      const body = encoding.toLowerCase().includes("gzip")
        ? await gzip(input)
        : input;
      const headers = { "Content-Type": ct_json, "Content-Encoding": encoding };
      const res = await request(url, { method: "POST", body, headers });
      await res.body.text();
      const supported = encoding === "GZIP" || encoding === "identity";
      deepEqual(res.statusCode, supported ? 200 : 415);
      deepEqual(calls, supported ? 1 : 0);
    });
  }
});
