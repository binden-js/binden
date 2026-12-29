/* eslint-disable init-declarations */
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { type Server, createServer } from "node:http";
import { Socket } from "node:net";
import { stringify, parse } from "node:querystring";
import { afterEach, beforeEach, describe, it } from "node:test";
import fetch from "node-fetch";

import {
  Range,
  BindenRequest,
  ContentType,
  Forwarded,
  Cookie,
  IfModifiedSince,
} from "../index.js";
import { close, listen } from "./server.js";

describe("BindenRequest", () => {
  let server: Server<typeof BindenRequest>;
  let url: string;

  beforeEach(async () => {
    server = createServer({ IncomingMessage: BindenRequest });
    url = await listen(server);
  });

  afterEach(() => close(server));

  it(".accept_encoding", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.accept_encoding.length, 4);

          deepStrictEqual(request.accept_encoding[0].encoding, "*");
          deepStrictEqual(request.accept_encoding[0].q_value, null);

          deepStrictEqual(request.accept_encoding[1].encoding, "x-gzip");
          deepStrictEqual(request.accept_encoding[1].q_value, 0.3);

          deepStrictEqual(request.accept_encoding[2].encoding, "br");
          deepStrictEqual(request.accept_encoding[2].q_value, 0.2);

          deepStrictEqual(request.accept_encoding[3].encoding, "compress");
          deepStrictEqual(request.accept_encoding[3].q_value, 0.15);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url, {
      headers: { "Accept-Encoding": "compress;q=0.15,br;q=0.2,x-gzip;q=0.3,*" },
    });
    await serverPromise;
  });

  it(".authorization", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.authorization?.type, "Basic");
          deepStrictEqual(
            request.authorization.credentials,
            "YWxhZGRpbjpvcGVuc2VzYW1l",
          );
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url, {
      headers: { Authorization: "Basic YWxhZGRpbjpvcGVuc2VzYW1l" },
    });
    await serverPromise;
  });

  it(".content_encoding", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const { content_encoding } = request;
          deepStrictEqual(content_encoding.length, 3);

          deepStrictEqual(content_encoding[0].encoding, "x-gzip");
          deepStrictEqual(content_encoding[0].q_value, null);

          deepStrictEqual(content_encoding[1].encoding, "br");
          deepStrictEqual(content_encoding[1].q_value, null);

          deepStrictEqual(content_encoding[2].encoding, "compress");
          deepStrictEqual(content_encoding[2].q_value, null);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url, {
      headers: { "Content-Encoding": "compress, br, x-gzip" },
    });
    await serverPromise;
  });

  it(".content_type", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const { content_type } = request;
          ok(content_type);
          deepStrictEqual(content_type.charset, null);
          deepStrictEqual(content_type.type, "multipart/form-data");
          deepStrictEqual(content_type.boundary, "something");
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url, {
      headers: { "Content-Type": "multipart/form-data; boundary=something" },
    });
    await serverPromise;
  });

  it("caches content_type only while the raw header is unchanged", (t) => {
    const socket = new Socket();
    t.after(() => {
      socket.destroy();
    });
    const request = new BindenRequest(socket);
    const parsed = t.mock.method(ContentType, "fromString");
    const headers = request.headers;
    const read = () => request.content_type;
    strictEqual(read(), null);

    headers["content-type"] = "multipart/form-data; boundary=x";
    const first = read();
    strictEqual(first?.boundary, "x");
    const calls = parsed.mock.callCount();
    strictEqual(read(), first);
    strictEqual(parsed.mock.callCount(), calls);

    headers["content-type"] = "multipart/form-data; boundary=y";
    strictEqual(read()?.boundary, "y");
    headers["content-type"] = "multipart/form-data";
    strictEqual(read(), null);
    strictEqual(read(), null);
    strictEqual(parsed.mock.callCount(), calls + 2);

    headers["content-type"] = "text/plain";
    strictEqual(read()?.type, "text/plain");
    delete headers["content-type"];
    strictEqual(read(), null);
  });

  it(".id", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const { id } = request;
          ok(id);
          ok(typeof id === "string");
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

  it("secure", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.secure, false);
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

  it("protocol", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.protocol, "http:");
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

  it(".query()", async () => {
    const query = { a: 1, b: ["2", "3"], c: "4" };
    const expected = { ...parse(stringify(query)) };
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          ok(Array.isArray(request.query.b));
          deepStrictEqual(request.query.b.pop(), "3");
          deepStrictEqual(request.query, expected);

          const previous = request.query;
          request.URL.searchParams.append("b", "5");
          request.URL.searchParams.delete("a");
          deepStrictEqual(request.query, { b: ["2", "3", "5"], c: "4" });
          deepStrictEqual(previous, expected);

          request.URL.search = "?q=one+two&q=three%2Bfour";
          deepStrictEqual(request.query, { q: ["one two", "three+four"] });
          request.URL.search = "";
          deepStrictEqual(request.query, {});
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });

    const urlQuery = new URL(url);
    urlQuery.search = stringify(query);
    await Promise.all([fetch(urlQuery.toString()), serverPromise]);
  });

  it(".body", async () => {
    const body = { a: 1 } as Record<string, number>;
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(typeof request.body, "undefined");
          request.body = body;
          deepStrictEqual(request.body, body);
          request.body = {};
          deepStrictEqual(request.body, body);
          body.b = 3;
          deepStrictEqual(request.body, body);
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

  it(".cookies", async () => {
    const cookie = new Cookie({ key: "key", value: "value" });
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.cookies, [cookie]);
          deepStrictEqual(request.cookies[0].key, cookie.key);
          deepStrictEqual(request.cookies[0].value, cookie.value);
          deepStrictEqual(request.cookies[0].secure, cookie.secure);
          deepStrictEqual(request.cookies[0].domain, cookie.domain);
          deepStrictEqual(request.cookies[0].expires, cookie.expires);
          deepStrictEqual(request.cookies[0].http_only, cookie.http_only);
          deepStrictEqual(request.cookies[0].max_age, cookie.max_age);
          deepStrictEqual(request.cookies[0].path, cookie.path);
          deepStrictEqual(request.cookies[0].same_site, cookie.same_site);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });

    await fetch(url, { headers: { Cookie: "key=value" } });
    await serverPromise;
  });

  it(".forwarded", async () => {
    const forwarded = new Forwarded({ for: "8:8:8:8", proto: "https" });
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.protocol, "https:");
          ok(request.secure);
          deepStrictEqual(request.forwarded, [forwarded]);
          deepStrictEqual(request.forwarded[0].for, forwarded.for);
          deepStrictEqual(request.forwarded[0].proto, forwarded.proto);
          deepStrictEqual(request.forwarded[0].by, forwarded.by);
          deepStrictEqual(request.forwarded[0].secret, forwarded.secret);
          deepStrictEqual(request.forwarded[0].host, forwarded.host);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });

    await fetch(url, { headers: { Forwarded: "for=8:8:8:8;proto=https" } });
    await serverPromise;
  });

  it(".if_modified_since", async () => {
    const ims = new IfModifiedSince({ date: new Date() });
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          ok(request.if_modified_since);
          deepStrictEqual(
            request.if_modified_since.date,
            new Date(ims.date.toUTCString()),
          );
          deepStrictEqual(request.if_modified_since.toString(), ims.toString());
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url, { headers: { "If-Modified-Since": ims.toString() } });
    await serverPromise;
  });

  it(".range", async () => {
    const range = new Range({ start: 0, end: 499 });
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.range.length, 1);
          const [actual] = request.range;
          ok(actual instanceof Range);
          deepStrictEqual(actual.start, range.start);
          deepStrictEqual(actual.end, range.end);
          deepStrictEqual(actual.toString(), range.toString());
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url, { headers: { Range: range.toString() } });
    await serverPromise;
  });

  it(".URL", async () => {
    const newUrl = new URL("/p/a/t/h?a=1&a=2&b=3c", url);
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const parsed = request.URL;
          deepStrictEqual(parsed, newUrl);
          strictEqual(request.URL, parsed);

          request.url = "/changed";
          request.headers.host = "changed.example";
          strictEqual(request.URL, parsed);
          deepStrictEqual(request.URL.href, newUrl.href);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });

    await Promise.all([fetch(newUrl.toString()), serverPromise]);
  });

  it(".header()", async () => {
    const value = "some value";
    const headers = { "X-CUSTOM-HEADER": value };
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          deepStrictEqual(request.header("X-CUSTOM-HEADER"), value);
          deepStrictEqual(request.header("x-custom-header"), value);
        } catch (error) {
          reject(error);
        } finally {
          response.end(resolve);
        }
      });
    });

    await fetch(url, { headers });
    await serverPromise;
  });
});
