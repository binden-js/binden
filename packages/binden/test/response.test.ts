/* eslint-disable init-declarations */
import { deepStrictEqual, ok, throws, rejects } from "node:assert";
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { writeFile, rm, mkdtemp, stat } from "node:fs/promises";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, PassThrough, Transform } from "node:stream";
import { registerEncoding, resetEncoding } from "../src/response.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import fastJSON from "fast-json-stringify";
import fetch, { type RequestInit } from "node-fetch";

import {
  BindenResponse,
  BindenRequest,
  Cookie,
  ct_json,
  ct_text,
  ct_form,
  ct_html,
} from "../index.js";
import { close, listen } from "./server.js";

describe("BindenResponse", () => {
  let filePath: string;
  let dirPath: string;
  let url: string;
  let msg: Buffer;
  let server: Server<typeof IncomingMessage, typeof BindenResponse>;
  let file_stats: Stats;
  let dir_stats: Stats;

  beforeEach(async () => {
    server = createServer<typeof IncomingMessage, typeof BindenResponse>({
      ServerResponse: BindenResponse,
    });
    url = await listen(server);
    msg = Buffer.from(randomUUID());
    dirPath = await mkdtemp(join(tmpdir(), "binden-response-"));
    filePath = join(dirPath, "file");
    await writeFile(filePath, msg);
    dir_stats = await stat(dirPath);
    file_stats = await stat(filePath);
  });

  afterEach(async () => {
    try {
      await close(server);
    } finally {
      if (dirPath) await rm(dirPath, { recursive: true, force: true });
    }
  });

  it("forwards encoder backpressure and completes end callbacks on HTTP finish", async () => {
    const result = Promise.withResolvers<boolean>();
    const bytes = Buffer.alloc(256 * 1024, 65);
    server.once("request", (_req, res) => {
      res[registerEncoding]({
        format: "test",
        allows: () => true,
        create: () =>
          new Transform({
            highWaterMark: 1024,
            transform(chunk, _encoding, callback) {
              setImmediate(callback, null, chunk);
            },
          }),
      });
      res.writeHead(200, ["Vary", "Origin"]);
      const accepted = res.write(bytes);
      const end = () =>
        res.end("tail", () =>
          result.resolve(!accepted && res.writableFinished),
        );
      if (accepted) end();
      else res.once("drain", end);
    });
    const response = await fetch(url, { compress: false });
    deepStrictEqual(response.headers.get("vary"), "Origin, Accept-Encoding");
    deepStrictEqual(response.headers.get("content-encoding"), "test");
    deepStrictEqual(
      Buffer.from(await response.arrayBuffer()),
      Buffer.concat([bytes, Buffer.from("tail")]),
    );
    ok(await result.promise);
  });

  it("rejects a premature source close before committing headers", async () => {
    const done = Promise.withResolvers<void>();
    server.once("request", (_req, res) => {
      const source = new Readable({
        read() {
          this.destroy();
        },
      });
      res[registerEncoding]({
        format: "test",
        allows: () => true,
        create: () => new PassThrough(),
      });
      rejects(res.send(source), { code: "ERR_STREAM_PREMATURE_CLOSE" }).then(
        () => {
          res.status(500).end();
          done.resolve();
        },
        done.reject,
      );
    });
    const response = await fetch(url);
    deepStrictEqual(response.status, 500);
    await done.promise;
  });

  it("rejects send when the client disconnects while waiting for the source", async () => {
    const done = Promise.withResolvers<void>();
    const source = new PassThrough();
    server.once("request", (_req, res) => {
      res[registerEncoding]({
        format: "test",
        allows: () => true,
        create: () => new PassThrough(),
      });
      rejects(res.send(source), /before finish/).then(
        done.resolve,
        done.reject,
      );
      res.destroy();
    });
    await rejects(fetch(url));
    await done.promise;
    ok(source.destroyed);
  });

  it("rejects an unavailable representation before streaming", async () => {
    const done = Promise.withResolvers<void>();
    server.once("request", (_req, res) => {
      res[registerEncoding]({
        format: null,
        allows: () => false,
        create: () => new PassThrough(),
      });
      rejects(res.send(Readable.from(["item"])), { status: 406 }).then(() => {
        res[resetEncoding]();
        res.status(406).end();
        done.resolve();
      }, done.reject);
    });
    const response = await fetch(url);
    deepStrictEqual(response.status, 406);
    await done.promise;
  });

  it("delivers data through the registered stream on a scalar send", async () => {
    server.once("request", (_req, res) => {
      res[registerEncoding]({
        format: "test",
        allows: () => true,
        create: () => new PassThrough(),
      });
      res.write("begin", () => res.end("tail", "utf8"));
    });
    const response = await fetch(url, { compress: false });
    deepStrictEqual(await response.text(), "begintail");
  });
  it("disposes skipped sources even when destroy reports an error", async () => {
    const source = new Readable({
      read() {},
      destroy(_error, done) {
        done(new Error("late failure"));
      },
    });
    server.once("request", (_req, res) => {
      void res.status(204).send(source);
    });
    const response = await fetch(url);
    deepStrictEqual(response.status, 204);
    ok(source.destroyed);
  });

  it("ServerResponse", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        try {
          deepStrictEqual(response instanceof BindenResponse, true);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url);
    await serverPromise;
  });

  it(".status()", async () => {
    const status = 401;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        try {
          ok(response.status(status) instanceof BindenResponse);
          deepStrictEqual(response.statusCode, status);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    const response = await fetch(url);
    await serverPromise;

    deepStrictEqual(response.status, status);
  });

  it(".status() (throws TypeError with unsupported code)", async () => {
    const status = 499;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        try {
          throws(
            () => response.status(status),
            new TypeError(`Status code ${status} is invalid`),
          );
          deepStrictEqual(response.statusCode, 200);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url);
    await serverPromise;
  });

  it(".set()", async () => {
    const x = "X-Header";
    const y = "Y-Header";
    const z = "Z-Header";
    const headers = { [x]: 0, [y]: "0", [z]: ["0", "1"] };
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        try {
          ok(response.set(headers) instanceof BindenResponse);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    const response = await fetch(url);
    await serverPromise;

    deepStrictEqual(response.headers.get(x), headers[x].toString());
    deepStrictEqual(response.headers.get(y), headers[y]);
    deepStrictEqual(response.headers.get(z), headers[z].join(", "));
  });

  it(".send()", async () => {
    const cookie1 = new Cookie({ key: "__Secure-K1", value: "V1" });
    const cookie2 = new Cookie({ key: "__Host-K2", value: "V2" });
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.setHeader("Set-Cookie", [cookie1.toString()]);
        response.cookies.add(cookie2);
        response.send().then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), null);
    deepStrictEqual(
      response.headers.get("Set-Cookie"),
      [cookie1, cookie2].map((c) => c.toString()).join(", "),
    );
    ok(response.ok);
  });

  it(".send() (`writableEnded === true`)", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.end(() => {
          try {
            deepStrictEqual(response.writableEnded, true);
            response.send().then(resolve).catch(reject);
          } catch (error) {
            reject(error);
          }
        });
      });
    });
    const response = await fetch(url);
    await serverPromise;
    await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), null);
    ok(response.ok);
  });

  it(".send() (with encoding)", async () => {
    const cookie1 = new Cookie({ key: "__Secure-K1", value: "V1" });
    const cookie2 = new Cookie({ key: "__Host-K2", value: "V2" });
    const string = "Hello World!";
    const encoding = "base64";
    const encoded = Buffer.from(string).toString(encoding);
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.setHeader("Set-Cookie", cookie1.toString());
        response.cookies.add(cookie2);
        response.send(encoded, encoding).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), ct_text);
    deepStrictEqual(
      response.headers.get("Set-Cookie"),
      [cookie1, cookie2].map((c) => c.toString()).join(", "),
    );
    deepStrictEqual(data, string);
  });

  it(".send() (Buffer)", async () => {
    const cookie1 = new Cookie({ key: "__Secure-K1", value: "V1" });
    const cookie2 = new Cookie({ key: "__Host-K2", value: "V2" });
    const string = "Hello World!";
    const buffer = Buffer.from(string);

    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.cookies.add(cookie1).add(cookie2);
        response.send(buffer).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;

    const data = Buffer.from(await response.arrayBuffer());

    deepStrictEqual(response.headers.get("Content-Type"), ct_text);
    deepStrictEqual(
      response.headers.get("Set-Cookie"),
      [cookie1, cookie2].map((c) => c.toString()).join(", "),
    );
    deepStrictEqual(data, buffer);
  });

  it(".send() (number)", async () => {
    const number = 1;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.send(number).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), ct_text);
    deepStrictEqual(data, number.toString());
  });

  it(".send() (bigint)", async () => {
    const bigint = 1n;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.send(bigint).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), ct_text);
    deepStrictEqual(data, bigint.toString());
  });

  it(".json()", async () => {
    const json = { currency: "💶" };
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.json(json).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.json();

    deepStrictEqual(response.headers.get("Content-Type"), ct_json);
    deepStrictEqual(data, json);
  });

  it(".json() (an array)", async () => {
    const json = [1, "2", { currency: "💶" }];
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.json(json).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.json();

    deepStrictEqual(response.headers.get("Content-Type"), ct_json);
    deepStrictEqual(data, json);
  });

  it(".json() (with a custom `stringify`)", async () => {
    const json = { currency: "💶", value: 120 };
    const stringify = fastJSON({
      title: "Example Schema",
      type: "object",
      properties: {
        currency: {
          type: "string",
        },
        value: {
          type: "integer",
        },
      },
      required: ["currency", "value"],
      additionalProperties: false,
    });
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.json(json, stringify).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.json();

    deepStrictEqual(response.headers.get("Content-Type"), ct_json);
    deepStrictEqual(data, json);
  });

  it(".text()", async () => {
    const text = "😀";
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.text(text).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), ct_text);
    deepStrictEqual(data, text);
  });

  it(".html()", async () => {
    const html = "<html></html>";
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.html(html).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), ct_html);
    deepStrictEqual(data, html);
  });

  it(".form()", async () => {
    const form = new URLSearchParams();
    form.append("1", "2");
    form.set("0", "1");
    form.append("1", "3");
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.form(form).then(resolve).catch(reject);
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();

    deepStrictEqual(response.headers.get("Content-Type"), ct_form);
    deepStrictEqual(new URLSearchParams(data), form);
  });

  it(".sendFile()", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response
          .sendFile(filePath, file_stats)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    const response = await fetch(url);
    deepStrictEqual(response.status, 200);
    await serverPromise;
    const data = Buffer.from(await response.arrayBuffer());

    deepStrictEqual(data, msg);
  });

  async function fetchFile(options: RequestInit, stats?: Stats) {
    const sent = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response.sendFile(filePath, stats).then(resolve, reject);
      });
    });
    const [response] = await Promise.all([fetch(url, options), sent]);
    return response;
  }

  it(".sendFile() (304 response with `If-Modified-Since`)", async () => {
    const response = await fetchFile({ method: "GET" }, file_stats);
    const lm = response.headers.get("Last-Modified");
    ok(lm !== null);
    ok(!Number.isNaN(Date.parse(lm)));
    deepStrictEqual(response.status, 200);

    const data = Buffer.from(await response.arrayBuffer());
    deepStrictEqual(data, msg);

    const headers = { "If-Modified-Since": lm };
    const response2 = await fetchFile({ headers });
    deepStrictEqual(response2.status, 304);

    const data2 = await response2.text();
    deepStrictEqual(data2, "");
  });

  it(".sendFile() (304 response with `If-Modified-Since` HEAD)", async () => {
    const response = await fetchFile({ method: "HEAD" }, file_stats);
    const lm = response.headers.get("Last-Modified");
    ok(lm !== null);
    ok(!Number.isNaN(Date.parse(lm)));
    deepStrictEqual(response.status, 200);

    const data = await response.text();
    deepStrictEqual(data, "");

    const headers = { "If-Modified-Since": lm };
    const response2 = await fetchFile({ method: "HEAD", headers });
    deepStrictEqual(response2.status, 304);

    const data2 = await response2.text();
    deepStrictEqual(data2, "");
  });

  it(".sendFile() (416 response with invalid `Range`)", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response
          .sendFile(filePath, file_stats)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });

    const range = `bytes=${msg.byteLength}-`;
    const response = await fetch(url, { headers: { Range: range } });
    deepStrictEqual(response.status, 416);
    const cr = response.headers.get("Content-Range");
    deepStrictEqual(cr, `bytes */${msg.byteLength}`);

    await serverPromise;
    const data = await response.text();
    deepStrictEqual(data, "");
  });

  it(".sendFile() (Partial response with `Range`)", async () => {
    const start = 10;
    const end = 20;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response
          .sendFile(filePath, file_stats)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    const headers = { Range: `bytes= ${start} - ${end} ` };
    const response = await fetch(url, { headers });
    const cr = response.headers.get("Content-Range");
    deepStrictEqual(cr, `bytes ${start}-${end}/${msg.byteLength}`);
    deepStrictEqual(response.status, 206);

    await serverPromise;
    const data = Buffer.from(await response.arrayBuffer());
    deepStrictEqual(data, msg.subarray(start, end + 1));
  });

  it(".sendFile() (Full response with invalid `If-Range`)", async () => {
    const start = 10;
    const end = 20;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response
          .sendFile(filePath, file_stats)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    const headers = {
      Range: `bytes= ${start} - ${end} `,
      "If-Range": `${new Date(file_stats.mtimeMs - 10000).toUTCString()}`,
    };
    const response = await fetch(url, { headers });
    deepStrictEqual(response.headers.get("Content-Range"), null);
    deepStrictEqual(response.status, 200);

    await serverPromise;
    const data = Buffer.from(await response.arrayBuffer());
    deepStrictEqual(data, msg);
  });

  it(".sendFile() (Partial response with suffix length)", async () => {
    const end = 20;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response
          .sendFile(filePath, file_stats)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    const headers = { Range: `bytes=  - ${end} ` };
    const response = await fetch(url, { headers });
    await serverPromise;
    const data = Buffer.from(await response.arrayBuffer());
    const cr = response.headers.get("Content-Range");
    deepStrictEqual(
      cr,
      `bytes ${msg.byteLength - end}-${msg.byteLength - 1}/${msg.byteLength}`,
    );
    deepStrictEqual(response.status, 206);
    deepStrictEqual(data, msg.subarray(msg.byteLength - end));
  });

  it(".sendFile() (`this.req instanceof BindenRequest`)", async (t) => {
    const newServer = createServer({
      ServerResponse: BindenResponse,
      IncomingMessage: BindenRequest,
    });

    const newUrl = await listen(newServer);
    t.after(() => close(newServer));

    const end = 100;
    const serverPromise = new Promise<void>((resolve, reject) => {
      newServer.once("request", (_request, response) => {
        response
          .sendFile(filePath)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    const headers = { Range: `bytes=  - ${end} ` };
    const response = await fetch(newUrl, { headers });
    await serverPromise;
    const data = Buffer.from(await response.arrayBuffer());
    deepStrictEqual(response.headers.get("Content-Range"), null);
    deepStrictEqual(response.status, 200);
    deepStrictEqual(data, msg.subarray(msg.byteLength - end));
  });

  it(".sendFile() (with `URL`)", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        response
          .sendFile(pathToFileURL(filePath), file_stats)
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    const response = await fetch(url);
    await serverPromise;
    const data = await response.text();
    deepStrictEqual(data, msg.toString());
  });

  it(".sendFile() (with invalid protocol)", async () => {
    const path = new URL("https:/www.example.com/");
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        rejects(
          () => response.sendFile(path, file_stats),
          new TypeError(`Protocol ${path.protocol} is not supported`),
        )
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    await fetch(url);
    await serverPromise;
  });

  it(".sendFile() (not a regular file)", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (_request, response) => {
        rejects(
          () => response.sendFile(dirPath, dir_stats),
          new Error(`Provided path does not correspond to a regular file`),
        )
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    await fetch(url);
    await serverPromise;
  });
});
