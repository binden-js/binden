/* eslint-disable init-declarations, @typescript-eslint/no-loop-func */
import { ok, deepStrictEqual, strictEqual } from "node:assert";
import { type Server, createServer } from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";
import fastJSON from "fast-json-stringify";
import fetch from "node-fetch";
import sinon from "sinon";

import {
  Context,
  BindenError,
  BindenRequest,
  BindenResponse,
} from "../index.js";
import { close, listen } from "./server.js";

describe("Context", () => {
  let server: Server<typeof BindenRequest, typeof BindenResponse>;
  let url: string;

  beforeEach(async () => {
    server = createServer({
      IncomingMessage: BindenRequest,
      ServerResponse: BindenResponse,
    });
    url = await listen(server);
  });

  afterEach(() => close(server));

  it("constructor", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const context = new Context({ request, response });
          ok(context instanceof Context);
          ok(!context.done);
          deepStrictEqual(context.request, request);
          deepStrictEqual(context.response, response);
          deepStrictEqual(typeof context.id, "string");
          deepStrictEqual(context.url, new URL(url));

          context.log.child().info("test");

          const log = { ...context.log };
          const original = new Context({ request, response, log });

          strictEqual(new Context(original).log, log);

          context.done = true;
          ok(context.done);

          context.done = false;
          ok(context.done);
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

  it(".setHeader()", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const context = new Context({ request, response });
          const name = "name";
          const value = ["value1", "value2"];
          const mock = sinon
            .mock(response)
            .expects("setHeader")
            .once()
            .withExactArgs(name, value);

          deepStrictEqual(context.setHeader(name, value), context);
          mock.verify();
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

  it("status", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        try {
          const status = 401;
          const context = new Context({ request, response });

          const mock = sinon
            .mock(response)
            .expects("status")
            .once()
            .withExactArgs(status);

          deepStrictEqual(context.status(status), context);
          mock.verify();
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

  const params = [
    ["send", 1n],
    ["sendFile", "./path.temp"],
    ["form", new URLSearchParams({ item: "123" })],
    ["html", "<html></html>"],
    ["json", { message: "Hello World!" }],
    ["text", "Hello World!"],
  ] as const;

  for (const [method, args] of params) {
    it(`.${method}()`, async () => {
      const serverPromise = new Promise<void>((resolve, reject) => {
        server.once("request", (request, response) => {
          const context = new Context({ request, response });

          const mock = sinon
            .mock(response)
            .expects(method)
            .once()
            .withExactArgs(args);

          try {
            let promise: Promise<void>;

            if (method === "send") {
              deepStrictEqual(args, params[0][1]);
              promise = context.send(args);
            } else if (method === "sendFile") {
              deepStrictEqual(args, params[1][1]);
              promise = context.sendFile(args);
            } else if (method === "form") {
              deepStrictEqual(args, params[2][1]);
              promise = context.form(args);
            } else if (method === "html") {
              deepStrictEqual(args, params[3][1]);
              promise = context.html(args);
            } else if (method === "json") {
              deepStrictEqual(args, params[4][1]);
              promise = context.json(args);
            } else {
              deepStrictEqual(args, params[5][1]);
              promise = context.text(args);
            }

            promise
              .then(() => {
                mock.verify();
                deepStrictEqual(context.done, true);
              })
              .catch(reject)
              .finally(() => context.response.end(resolve));
          } catch (error) {
            context.response.end(() => {
              reject(error);
            });
          }
        });
      });
      await fetch(url);
      await serverPromise;
    });
  }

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
      server.once("request", (request, response) => {
        const context = new Context({ request, response });

        const mock = sinon
          .mock(response)
          .expects("json")
          .once()
          .withExactArgs(json, stringify);

        context
          .json(json, stringify)
          .then(() => {
            mock.verify();
            deepStrictEqual(context.done, true);
          })
          .catch(reject)
          .finally(() => response.end(resolve));
      });
    });
    await fetch(url);
    await serverPromise;
  });

  it(".throw()", async () => {
    const serverPromise = new Promise<void>((resolve, reject) => {
      server.once("request", (request, response) => {
        const status = 401;
        const message = "Text";
        const expose = true;
        const context = new Context({ request, response });
        const json = { message };
        try {
          context.throw(status, { message, expose, json });
          reject(new Error("Should throw `BindenError`"));
        } catch (error: unknown) {
          try {
            ok(error instanceof BindenError);
            deepStrictEqual(error.expose, expose);
            deepStrictEqual(error.message, message);
            deepStrictEqual(error.json, json);
            deepStrictEqual(error.status, status);
          } catch (err) {
            reject(err);
          }
        } finally {
          response.end(resolve);
        }
      });
    });
    await fetch(url);
    await serverPromise;
  });
});
