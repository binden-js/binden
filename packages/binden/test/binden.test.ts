/* eslint-disable init-declarations, class-methods-use-this, @typescript-eslint/no-throw-literal */
import {
  deepStrictEqual,
  notStrictEqual,
  strictEqual,
  throws,
} from "node:assert";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import { Agent } from "node:https";
import { afterEach, beforeEach, describe, it } from "node:test";
import fetch from "node-fetch";

import {
  DefaultErrorCode,
  Binden,
  BindenError,
  type IBindenErrorOptions,
  Middleware,
  type IMiddlewareParams,
  Context,
  Cookie,
  Router,
  ct_text,
  ct_json,
  ct_html,
} from "../index.js";
import { close, listen } from "./server.js";

class CustomMiddleware extends Middleware {
  public readonly id: string;
  public constructor(params?: IMiddlewareParams) {
    super(params);
    this.id = randomUUID();
  }
  public run(context: Context): Context | Promise<Context> | Promise<void> {
    return context;
  }
}
class SendMiddleware extends CustomMiddleware {
  public run(context: Context): Promise<void> {
    return context.send(this.id);
  }
}
class ErrorMiddleware extends CustomMiddleware {
  readonly #error: BindenError;
  public constructor(
    params?: IMiddlewareParams,
    status = 401,
    error_params: IBindenErrorOptions = {},
  ) {
    super(params);
    this.#error = new BindenError(status, error_params);
  }
  public run(): Promise<never> {
    return Promise.reject(this.#error);
  }
}

describe("Binden", () => {
  let app: Binden;
  let server: Server;
  let url: string;

  beforeEach(async () => {
    app = new Binden();
    server = app.createServer();
    url = await listen(server);
  });

  afterEach(() => close(server));

  it(".createSecureServer()", async (t) => {
    const newApp = new Binden();
    const agent = new Agent({ rejectUnauthorized: false });
    t.after(() => agent.destroy());

    const key = await readFile("./test/cert/key.pem", { encoding: "utf-8" });
    const cert = await readFile("./test/cert/cert.pem", { encoding: "utf-8" });

    const newServer = newApp.createSecureServer({ key, cert });
    const secureUrl = await listen(newServer);
    t.after(() => close(newServer));

    const m = new SendMiddleware();
    newApp.use(m);
    const response = await fetch(secureUrl, { agent });
    deepStrictEqual(response.status, 200);
    const data = await response.text();
    deepStrictEqual(data, m.id);
  });

  it("stack (use/off)", () => {
    const m1 = new CustomMiddleware();
    const m2 = new CustomMiddleware();
    const m3 = new CustomMiddleware();
    const r1 = new Router();
    const r2 = new Router();

    const reg = new RegExp("Something", "u");

    deepStrictEqual(app.stack, []);

    deepStrictEqual(app.use().stack, []);

    deepStrictEqual(app.use("/path", m1).stack, [[[m1], "/path"]]);

    throws(() => {
      app.use("/", {} as Router);
    }, new TypeError("Unsupported Middleware/Router"));

    deepStrictEqual(app.use("/path", m2).stack, [[[m1, m2], "/path"]]);

    deepStrictEqual(app.off(), []);
    deepStrictEqual(app.stack, [[[m1, m2], "/path"]]);

    deepStrictEqual(app.use("/path", r2, m3).stack, [
      [[m1, m2, r2, m3], "/path"],
    ]);

    deepStrictEqual(app.use("/path2", r1).stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
    ]);

    deepStrictEqual(app.use(m3).stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m3], null],
    ]);

    deepStrictEqual(app.use(m2).stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m3, m2], null],
    ]);

    deepStrictEqual(app.use(reg, m3, r1, m1).stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m3, m2], null],
      [[m3, r1, m1], reg],
    ]);

    deepStrictEqual(app.off(m3), [m3]);
    deepStrictEqual(app.stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m2], null],
      [[m3, r1, m1], reg],
    ]);

    deepStrictEqual(app.use(m3).stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m2], null],
      [[m3, r1, m1], reg],
      [[m3], null],
    ]);

    deepStrictEqual(app.off(reg, r1), [r1]);
    deepStrictEqual(app.stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m2], null],
      [[m3, m1], reg],
      [[m3], null],
    ]);

    deepStrictEqual(app.off(reg, m1, m3), [m1, m3]);
    deepStrictEqual(app.stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m2, m3], null],
    ]);

    deepStrictEqual(app.use("/path3", m3).stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m2, m3], null],
      [[m3], "/path3"],
    ]);

    deepStrictEqual(app.off(m2, m3), [m2, m3]);
    deepStrictEqual(app.stack, [
      [[m1, m2, r2, m3], "/path"],
      [[r1], "/path2"],
      [[m3], "/path3"],
    ]);

    deepStrictEqual(app.off("/path", m1, m2, r2, m3), [m1, m2, r2, m3]);
    deepStrictEqual(app.stack, [
      [[r1], "/path2"],
      [[m3], "/path3"],
    ]);

    deepStrictEqual(app.off("/path2", m3, r1), [r1]);
    deepStrictEqual(app.stack, [[[m3], "/path3"]]);

    deepStrictEqual(app.off("/path3", m3, r1), [m3]);
    deepStrictEqual(app.stack, []);
  });

  it("Disabled middleware", async () => {
    const m1 = new SendMiddleware({ disabled: true });
    const m2 = new SendMiddleware();
    app.use(m1, m2);
    const response = await fetch(url);
    deepStrictEqual(response.status, 200);
    const text = await response.text();
    deepStrictEqual(text, m2.id);
  });

  it("auto_head", async () => {
    const m = new SendMiddleware();
    app.use("/", new Router().get(m));
    const response = await fetch(url, { method: "HEAD" });
    deepStrictEqual(response.status, 200);
  });

  it("shares URL rewrites across contexts for one request", async () => {
    const urls: URL[] = [];
    app.use("/old", (context) => {
      urls.push(context.request.URL);
      context.url.pathname = "/new";
      return new Context(context);
    });
    app.use("/new", (context) => {
      urls.push(context.url);
      return context.text(context.url.pathname);
    });

    for (let i = 0; i < 2; i++) {
      const response = await fetch(url + "/old");
      deepStrictEqual(response.status, 200);
      deepStrictEqual(await response.text(), "/new");
    }
    strictEqual(urls[0], urls[1]);
    strictEqual(urls[2], urls[3]);
    notStrictEqual(urls[0], urls[2]);
  });

  it("function middlewares", async () => {
    const message = { message: "Hello World!" };
    const m = (context: Context): Promise<void> => context.json(message);
    app.use("/", new Router().get(m));
    const response = await fetch(url);
    const data = await response.json();
    deepStrictEqual(response.status, 200);
    deepStrictEqual(data, message);
  });

  it("Middleware `ignore_errors === true`", async () => {
    const m1 = new SendMiddleware();
    const m2 = new ErrorMiddleware({ ignore_errors: true });
    app.use(m2, m1);
    const response = await fetch(url);
    deepStrictEqual(response.status, 200);
    const text = await response.text();
    deepStrictEqual(text, m1.id);
  });

  it("404 error (context.done === false)", async () => {
    app.use(new CustomMiddleware());
    const response = await fetch(url);
    deepStrictEqual(response.status, 404);
  });

  it("404 error (Empty `guarded` router)", async () => {
    app.use(new Router({ guarded: true }));
    const response = await fetch(url, { method: "POST" });
    deepStrictEqual(response.status, 404);
    deepStrictEqual(response.headers.get("Allow"), null);
  });

  it("405 error (`guarded` router)", async () => {
    const m = new CustomMiddleware();
    const router = new Router({ guarded: true }).patch(m).get(m);
    app.use(router);
    const response = await fetch(url, { method: "POST" });
    deepStrictEqual(response.status, 405);
    deepStrictEqual(response.headers.get("Allow"), "PATCH, GET, HEAD");
  });

  it("405 error (`guarded` router `auto_head === false`)", async (t) => {
    const newApp = new Binden({ auto_head: false });
    const newServer = newApp.createServer();
    const newUrl = await listen(newServer);
    t.after(() => close(newServer));

    const m = new CustomMiddleware();
    const router = new Router({ guarded: true }).patch(m).get(m);
    newApp.use(router);
    const response = await fetch(newUrl, { method: "POST" });
    deepStrictEqual(response.status, 405);
    deepStrictEqual(response.headers.get("Allow"), "PATCH, GET");
  });

  describe("Error handler", () => {
    for (const status of [400, 406, 415]) {
      it(`discards stale representation headers on ${status}`, async () => {
        app.use((ct: Context) => {
          ct.response.cookies.add(
            new Cookie({ key: "session", value: "value" }),
          );
          ct.response.set({
            "Content-Length": "100",
            "Content-Encoding": "gzip",
            "Content-Type": "text/html",
            "Content-Range": "bytes 0-99/200",
            "Transfer-Encoding": "chunked",
            Trailer: "Digest",
            ETag: '"old"',
            "Last-Modified": new Date().toUTCString(),
            "Set-Cookie": "existing=1",
            Allow: "GET",
            "WWW-Authenticate": "Basic",
            Vary: "Origin",
            "X-Frame-Options": "DENY",
          });
          ct.throw(status, { expose: status === 400, message: "bad" });
        });
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        deepStrictEqual(res.status, status);
        deepStrictEqual(await res.text(), status === 400 ? "bad" : "");
        for (const key of [
          "content-encoding",
          "content-range",
          "trailer",
          "etag",
          "last-modified",
        ])
          deepStrictEqual(res.headers.get(key), null);
        deepStrictEqual(
          res.headers.get("content-type"),
          status === 400 ? ct_text : null,
        );
        deepStrictEqual(res.headers.get("allow"), "GET");
        deepStrictEqual(res.headers.get("www-authenticate"), "Basic");
        deepStrictEqual(res.headers.get("vary"), "Origin");
        deepStrictEqual(res.headers.get("x-frame-options"), "DENY");
        deepStrictEqual(
          res.headers.raw()["set-cookie"].map((value) => value.split(";")[0]),
          ["existing=1", "session=value"],
        );
      });
    }
    it("custom `error_handler`", async (t) => {
      function error_handler(context: Context): void {
        context.response
          .status(401)
          .setHeader("X-HEADER", "Value")
          .end("Secret");
      }
      const newApp = new Binden({ error_handler });
      const newServer = newApp.createServer();
      const newUrl = await listen(newServer);
      t.after(() => close(newServer));

      const status = 405;
      const message = "Hello World!";
      const expose = true;
      newApp.use(new ErrorMiddleware({}, status, { message, expose }));

      const response = await fetch(newUrl);
      deepStrictEqual(response.status, 401);
      deepStrictEqual(response.headers.get("X-HEADER"), "Value");

      const text = await response.text();
      deepStrictEqual(text, "Secret");
    });

    it("errorHadler (default error code when no `status`)", async () => {
      const status = 405;
      const message = "Hello World!";
      const expose = true;

      class EM extends ErrorMiddleware {
        public run(): Promise<never> {
          throw { expose, message };
        }
      }

      app.use(new EM({}, status, { message, expose }));

      const response = await fetch(url);

      deepStrictEqual(response.status, DefaultErrorCode);
      deepStrictEqual(response.headers.get("Content-Type"), ct_text);

      const received = await response.text();
      deepStrictEqual(received, message);
    });

    it("errorHadler (`message` is not a string)", async () => {
      const status = 405;
      const message = 1;
      const expose = true;

      const regexp = new RegExp("/", "u");

      class EM extends ErrorMiddleware {
        public run(): Promise<never> {
          throw { expose, message };
        }
      }

      app.use(regexp, new EM({}, status, { message: "2", expose }));

      const response = await fetch(url);

      deepStrictEqual(response.status, DefaultErrorCode);
      deepStrictEqual(response.headers.get("Content-Type"), null);

      const received = await response.text();
      deepStrictEqual(received, "");
    });

    it("errorHadler (`expose === true`)", async () => {
      const status = 405;
      const message = "Hello World!";
      const expose = true;
      app.use(new ErrorMiddleware({}, status, { message, expose }));

      const response = await fetch(url);

      deepStrictEqual(response.status, status);
      deepStrictEqual(response.headers.get("Content-Type"), ct_text);

      const received = await response.text();

      deepStrictEqual(received, message);
    });

    it("errorHadler (`expose === false`)", async () => {
      const status = 405;
      const message = "Hello World!";
      const expose = false;
      app.use(new ErrorMiddleware({}, status, { message, expose }));

      const response = await fetch(url);

      deepStrictEqual(response.status, status);
      deepStrictEqual(response.headers.get("Content-Type"), null);

      const received = await response.text();

      deepStrictEqual(received, "");
    });

    it("errorHadler (`json`)", async () => {
      const status = 405;
      const message = "Something happend";
      const json = { message: "Hello World!" };
      const expose = true;
      app.use(new ErrorMiddleware({}, status, { message, json, expose }));

      const response = await fetch(url);

      deepStrictEqual(response.status, status);
      deepStrictEqual(response.headers.get("Content-Type"), ct_json);

      const received = await response.json();

      deepStrictEqual(received, json);
    });

    it("resets the previous content type before exposing an error", async () => {
      const status = 405;
      const message = "<html></html>";
      const expose = true;
      class CTMiddleware extends Middleware {
        public run(context: Context): void {
          context.response.setHeader("Content-Type", ct_html);
        }
      }
      app.use(
        new CTMiddleware(),
        new ErrorMiddleware({}, status, { message, expose }),
      );

      const response = await fetch(url);

      deepStrictEqual(response.status, status);
      deepStrictEqual(response.headers.get("Content-Type"), ct_text);

      const received = await response.text();

      deepStrictEqual(received, message);
    });

    it("errorHadler (invalid `json`)", async () => {
      const status = 405;
      const message = "Something happend";
      const json = { message: 1n };
      const expose = true;
      app.use(new ErrorMiddleware({}, status, { message, json, expose }));

      const response = await fetch(url);

      deepStrictEqual(response.status, status);
      deepStrictEqual(response.headers.get("Content-Type"), null);

      const received = await response.text();

      deepStrictEqual(received, "");
    });

    it(".errorHandler() (`headersSent === true`)", async () => {
      const message = "<html></html>";
      const html = "text/html";

      class WM extends Middleware {
        public run(context: Context): Promise<void> {
          return new Promise<void>((resolve, reject) => {
            context.response
              .set({ "Content-Type": html })
              .status(201)
              .write(message, (err) => {
                if (err) {
                  reject(err);
                } else {
                  resolve();
                }
              });
          });
        }
      }
      let headersSent: boolean | undefined;
      let writableEnded: boolean | undefined;
      app.use(new WM(), ({ response }) => {
        headersSent = response.headersSent;
        writableEnded = response.writableEnded;
        throw new BindenError(401);
      });

      const response = await fetch(url);

      deepStrictEqual(response.status, 201);
      deepStrictEqual(response.headers.get("Content-Type"), html);

      const received = await response.text();

      deepStrictEqual(headersSent, true);
      deepStrictEqual(writableEnded, false);
      deepStrictEqual(received, message);
    });

    it(".errorHandler() (`writableEnded === true`)", async () => {
      const expose = true;
      const status = 200;
      const message = "<html></html>";
      const html = "text/html";
      const error = new BindenError(500, { expose, message });

      class WM extends Middleware {
        public run(context: Context): Promise<void> {
          return new Promise<void>((resolve) => {
            context.response
              .set({ "Content-Type": html })
              .status(status)
              .end(message, resolve);
          });
        }
      }
      let writableEnded: boolean | undefined;
      app.use(new WM(), ({ response }) => {
        writableEnded = response.writableEnded;
        throw error;
      });

      const response = await fetch(url);

      deepStrictEqual(response.status, status);
      deepStrictEqual(response.headers.get("Content-Type"), html);

      const received = await response.text();

      deepStrictEqual(writableEnded, true);
      deepStrictEqual(received, message);
    });
  });
});
