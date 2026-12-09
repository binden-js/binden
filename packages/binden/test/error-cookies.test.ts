import {
  Binden,
  type BindenResponse,
  type Context,
  Cookie,
  type IBindenOptions,
} from "../index.js";
import { capture, listen } from "./helpers.js";
import { deepStrictEqual, ok } from "node:assert/strict";
import { suite, test } from "node:test";
import { converse } from "./connection.js";

/** A cookie whose `toString()` throws from its second call on */
function failingLater(): object {
  let calls = 0;
  return {
    toString(): string {
      calls += 1;
      if (calls > 1) {
        throw new Error("Failed later");
      }
      return "later=1";
    },
  };
}

/** The cookies (but the valid one) that fail whenever they are serialised */
const failing: Record<string, () => object> = {
  throwing: () => ({
    toString(): never {
      throw new Error("Failed");
    },
  }),
  "revoked proxy": () => {
    const { proxy, revoke } = Proxy.revocable(
      new Cookie({ key: "r", value: "1" }),
      {},
    );
    revoke();
    return proxy;
  },
  derived: () => Object.create(new Cookie({ key: "d", value: "1" })) as object,
  "null prototype": () => Object.create(null) as object,
  symbol: () => ({ toString: (): unknown => Symbol("s") }),
  "line break": () => ({ toString: (): string => "b=1\r\nX-Injected: 1" }),
  // Not a string: converted as Node.js converts it in the head, by its
  // `valueOf()` first (Node.js would check its `toString()`, and write this)
  "line break of valueOf()": () => ({
    toString: (): unknown => ({
      valueOf: (): string => "v=1\r\nX-Injected: 1",
      toString: (): string => "v=1",
    }),
  }),
  "throwing valueOf()": () => ({
    toString: (): unknown => ({
      valueOf(): never {
        throw new Error("Failed valueOf");
      },
      toString: (): string => "v=1",
    }),
  }),
};

/** The error of each of them (its type and message), as it is logged */
const errors: Record<string, unknown[]> = {
  throwing: ["Error", "Failed"],
  "revoked proxy": [
    "TypeError",
    "Cannot perform 'get' on a proxy that has been revoked",
  ],
  derived: [
    "TypeError",
    "Cannot read private member #key from an object whose class did not declare it",
  ],
  "null prototype": ["TypeError", "cookie.toString is not a function"],
  symbol: ["TypeError", "Cannot convert a Symbol value to a string"],
  "line break": [
    "TypeError",
    'Invalid character in header content ["Set-Cookie"]',
  ],
  "line break of valueOf()": [
    "TypeError",
    'Invalid character in header content ["Set-Cookie"]',
  ],
  "throwing valueOf()": ["Error", "Failed valueOf"],
};

/** A cookie that deletes itself from the cookies of its response as it is serialised */
class SelfDeleting extends Cookie {
  readonly #response: BindenResponse;

  public constructor(response: BindenResponse) {
    super({ key: "once", value: "1" });
    this.#response = response;
  }

  public override toString(): string {
    this.#response.cookies.delete(this);
    return super.toString();
  }
}

/** A request that fails, and the pipelined one after it */
const requests =
  "GET /fail HTTP/1.1\r\nHost: localhost\r\n\r\nGET /next HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";

suite("The cookies of an error reply of binden", () => {
  test("each cookie that fails as its head is committed is dropped and logged (also one that first fails then): the reply is sent with the others, framed, and the pipelined request is answered (R3 P2-4)", async () => {
    const valid = new Cookie({ key: "a", value: "1" });
    const handlers: Record<string, IBindenOptions> = {
      default: {},
      // Its reply fails as well: the empty `500` of binden replaces it
      "failing error_handler": {
        error_handler: async ({ response }: Context): Promise<void> => {
          await response.status(503).send("handled");
        },
      },
    };
    for (const [handler, options] of Object.entries(handlers)) {
      for (const [shape, make] of Object.entries(failing)) {
        const name = `${handler}, ${shape}`;
        const ordinary = handler === "default";
        const captured = capture();
        const rejections: unknown[] = [];
        let kept: ReadonlySet<Cookie> = new Set();
        // A valid cookie, read once by each commit
        let conversions = 0;
        const counted = {
          toString(): string {
            conversions += 1;
            return "c=1";
          },
        };
        const app = new Binden({
          ...options,
          logger: captured.logger,
          log_error_details: true,
        });
        app.use(async ({ response, url }: Context) => {
          if (url.pathname === "/next") {
            await response.send("next");
            return;
          }
          // The second fails later, once the reply of the application has
          // failed by the third
          for (const cookie of [counted, failingLater(), make(), valid]) {
            response.cookies.add(cookie as Cookie);
          }
          kept = response.cookies;
          try {
            await response.send("x");
          } catch (error: unknown) {
            // The reply of the application is not guarded
            rejections.push(error);
            throw error;
          }
        });
        const listening = await listen(app);
        try {
          const { received, closed } = await converse(listening.port, requests);
          ok(closed, name);
          const [first = "", second = ""] = received
            .split(/(?=HTTP\/1\.1 )/u)
            .map((reply) => reply.replaceAll(/\r\nDate: [^\r]*/gu, ""));
          deepStrictEqual(
            first,
            `HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n${
              ordinary
                ? "Set-Cookie: c=1\r\nSet-Cookie: a=1; Path=/; HttpOnly; SameSite=Lax\r\n"
                : ""
            }Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\n`,
            name,
          );
          ok(second.startsWith("HTTP/1.1 200 OK\r\n"), `${name}: ${second}`);
          ok(second.endsWith("\r\n\r\nnext"), `${name}: ${second}`);
        } finally {
          await listening.close();
        }
        // Refused by the error of the cookie that fails
        deepStrictEqual(
          rejections.map((error) => {
            const { name: type, message } = error as Error;
            return [type, message];
          }),
          [errors[shape]],
          name,
        );
        // Dropped from its cookies
        deepStrictEqual([...kept], ordinary ? [counted, valid] : [], name);
        // By the reply of the application, of the `error_handler`, and of
        // binden
        deepStrictEqual(conversions, 2, name);
        const dropped = captured.records.filter(
          ({ msg }) =>
            msg === "A cookie has not been sent with the error reply",
        );
        deepStrictEqual(
          dropped.map(({ level, failure }) => {
            const { location, status, type, message } = failure as Record<
              string,
              unknown
            >;
            return [level, location, status, type, message];
          }),
          ordinary
            ? [
                [40, "send", 500, "Error", "Failed later"],
                [40, "send", 500, ...errors[shape]],
              ]
            : [],
          name,
        );
        deepStrictEqual(
          captured.records.filter(
            ({ msg }) => msg === "The error reply has not been sent",
          ),
          [],
          name,
        );
      }
    }
  });
  test("a cookie is sent alike by the reply of the application and an error reply: a value that is not a string converted once, as Node.js converts it in the head (by its valueOf() first), and one that deletes itself as it is serialised (C32-1, C32-2)", async () => {
    const calls: string[] = [];
    const cookies: Record<string, (response: BindenResponse) => object> = {
      "Set-Cookie: v=valueOf": () => ({
        toString(): unknown {
          calls.push("toString");
          return {
            valueOf(): string {
              calls.push("valueOf");
              return "v=valueOf";
            },
            toString(): string {
              calls.push("toString of the value");
              return "v=toString";
            },
          };
        },
      }),
      "Set-Cookie: once=1; Path=/; HttpOnly; SameSite=Lax": (response) =>
        new SelfDeleting(response),
    };
    for (const [line, make] of Object.entries(cookies)) {
      calls.length = 0;
      const captured = capture();
      const app = new Binden({ logger: captured.logger });
      app.use(async ({ response, url }: Context) => {
        if (url.pathname === "/next") {
          await response.send("next");
          return;
        }
        response.cookies.add(make(response) as Cookie);
        if (url.pathname === "/fail") {
          throw new Error("Failed");
        }
        await response.send("ok");
      });
      const listening = await listen(app);
      try {
        const { received, closed } = await converse(
          listening.port,
          `GET /ok HTTP/1.1\r\nHost: localhost\r\n\r\n${requests}`,
        );
        ok(closed, line);
        const heads = received
          .split(/(?=HTTP\/1\.1 )/u)
          .map((reply) => reply.split("\r\n\r\n")[0]?.split("\r\n") ?? []);
        deepStrictEqual(
          heads.map((head) => [
            head[0],
            head.filter((field) => field.startsWith("Set-Cookie:")),
          ]),
          [
            ["HTTP/1.1 200 OK", [line]],
            ["HTTP/1.1 500 Internal Server Error", [line]],
            ["HTTP/1.1 200 OK", []],
          ],
          line,
        );
        ok(received.endsWith("\r\n\r\nnext"), line);
      } finally {
        await listening.close();
      }
      if (line.includes("valueOf")) {
        deepStrictEqual(calls, ["toString", "valueOf", "toString", "valueOf"]);
      }
      deepStrictEqual(
        captured.records.filter(({ level }) => (level as number) === 40),
        [],
        line,
      );
    }
  });
});
