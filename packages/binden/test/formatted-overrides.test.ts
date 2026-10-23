import {
  BindenResponse,
  type IResponseOperation,
  kListen,
  kNegotiator,
  kOperation,
  kRepresentation,
  kRestoreFraming,
  kValidateHead,
  validateResponseOptions,
} from "../index.js";
import { IncomingMessage, ServerResponse } from "node:http";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { kFramework, kRevoke } from "../src/seal.js";
import { suite, test } from "node:test";
import { Readable } from "node:stream";
import { Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";

/** An error of the application's own (e.g. of a getter, or of a trap) */
class OwnError extends Error {}

/** What a call has thrown (or rejected with), and whether it was formatted then */
interface IOutcome {
  readonly thrown: unknown;
  readonly formatted: boolean;
}

/**
 * Runs a call while `Error.prepareStackTrace` records each error whose stack
 * V8 formats: what it throws (or its promise rejects with), and whether that
 * was formatted before the caller got it (`null` when it does not fail)
 */
async function outcome(run: () => unknown): Promise<IOutcome | null> {
  const formatted = new WeakSet<object>();
  const previous: unknown = Reflect.get(Error, "prepareStackTrace");
  Reflect.set(Error, "prepareStackTrace", (error: Error): string => {
    formatted.add(error);
    return `${error.name}: ${error.message}`;
  });
  try {
    await run();
    return null;
  } catch (thrown: unknown) {
    return {
      thrown,
      formatted: typeof thrown === "object" && formatted.has(thrown as object),
    };
  } finally {
    Reflect.set(Error, "prepareStackTrace", previous);
  }
}

/** A response to an HTTP/1.1 request, without a connection */
function detached(): BindenResponse {
  const request = new IncomingMessage(new Socket());
  request.httpVersionMajor = 1;
  request.httpVersionMinor = 1;
  return new BindenResponse(request);
}

/** A revoked proxy */
function revoked(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

/** A revoked proxy of a function */
function revokedFunction(): unknown {
  const { proxy, revoke } = Proxy.revocable(() => null, {});
  revoke();
  return proxy;
}

/** A proxy whose every trap throws `error` */
function throwing(error: Error): object {
  const trap = (): never => {
    throw error;
  };
  return new Proxy(
    {},
    {
      get: trap,
      getOwnPropertyDescriptor: trap,
      getPrototypeOf: trap,
      has: trap,
      ownKeys: trap,
    },
  );
}

/** A function that does nothing */
function noop(): void {
  // Nothing
}

/** The calls whose errors (of Node.js or of V8) binden must format */
const failures: [string, (response: BindenResponse) => unknown][] = [
  [
    "rawListeners()",
    (r): unknown => r.rawListeners(Object.create(null) as never),
  ],
  ["emit()", (r): unknown => r.emit(Object.create(null) as never)],
  [
    "on() of a listener that is not one",
    (r): unknown => r.on("x", null as never),
  ],
  ["once() of an event name", (r): unknown => r.once(revoked() as never, noop)],
  ["addListener()", (r): unknown => r.addListener("x", Symbol("s") as never)],
  ["prependListener()", (r): unknown => r.prependListener("x", {} as never)],
  [
    "prependOnceListener()",
    (r): unknown => r.prependOnceListener("x", 1 as never),
  ],
  ["writeHead()", (r): unknown => r.writeHead(Symbol("s") as never)],
  [
    "writeHead() of headers",
    (r): unknown => r.writeHead(200, revoked() as never),
  ],
  [
    "writeHead() of a cookie whose value converts with a line break",
    (r): unknown => {
      // Its `toString()` would pass the check of Node.js
      r.cookies.add({
        toString: (): unknown => ({
          valueOf: (): string => "v=1\r\nX-Injected: 1",
          toString: (): string => "v=1",
        }),
      } as never);
      return r.writeHead(200);
    },
  ],
  [
    "writeHeader()",
    (r): unknown => r.writeHeader(Object.create(null) as never),
  ],
  ["write()", (r): unknown => r.write(null)],
  ["end()", (r): unknown => r.end({})],
  ["setHeader()", (r): unknown => r.setHeader("x-a", Symbol("s") as never)],
  ["getHeader()", (r): unknown => r.getHeader(null as never)],
  ["appendHeader()", (r): unknown => r.appendHeader("x a", "b")],
  ["setHeaders()", (r): unknown => r.setHeaders({} as never)],
  [
    "setTimeout()",
    (r): unknown => {
      r.assignSocket(new Socket());
      return r.setTimeout("1" as never);
    },
  ],
  [
    "removeHeader()",
    (r): unknown => {
      r.removeHeader(null as never);
      return null;
    },
  ],
  [
    "addTrailers()",
    (r): unknown => {
      r.addTrailers(null as never);
      return null;
    },
  ],
  [
    "destroy()",
    (r): unknown => {
      r.assignSocket(new Socket());
      return r.destroy(revoked() as Error);
    },
  ],
  [
    "writeEarlyHints()",
    (r): unknown => {
      r.writeEarlyHints(null as never);
      return null;
    },
  ],
  [
    "[kValidateHead]()",
    (r): unknown => {
      r[kValidateHead](200, "OK", { "x a": "b" });
      return null;
    },
  ],
  [
    "[kRestoreFraming]()",
    (r): unknown => {
      r[kRestoreFraming](null as never);
      return null;
    },
  ],
  ["[kFramework]()", (r): unknown => r[kFramework](null as never)],
  [
    "run() of [kOperation]()",
    (r): unknown => (r[kOperation]() as IResponseOperation).run(5 as never),
  ],
  [
    "run() of [kOperation]() of a revoked function",
    (r): unknown =>
      (r[kOperation]() as IResponseOperation).run(revokedFunction() as never),
  ],
  [
    "[kNegotiator]() of no choose()",
    (r): unknown => {
      r[kNegotiator]({} as never);
      return null;
    },
  ],
  [
    "[kNegotiator]() of a revoked proxy",
    (r): unknown => {
      r[kNegotiator](revoked() as never);
      return null;
    },
  ],
  ["[kRevoke]()", (r): unknown => r[kRevoke](revoked() as never, null)],
  [
    "[kListen]() of options",
    (r): unknown => r[kListen]("close", noop, null as never),
  ],
  // Rejected
  ["send()", (r): unknown => r.status(200).send(revoked() as never)],
];

suite("The methods that binden defines over those of Node.js", () => {
  test("format what Node.js or V8 throws for their arguments (round 27)", async () => {
    for (const [label, run] of failures) {
      const failed = await outcome(() => run(detached()));
      ok(failed !== null, label);
      ok(failed.thrown instanceof TypeError, label);
      ok(failed.formatted, label);
    }
  });

  test("format what the application throws through them, which is passed on as it is", async () => {
    const calls: [string, (r: BindenResponse, own: Error) => unknown][] = [
      [
        "setHeader()",
        (r, own): unknown => r.setHeader("x-a", throwing(own) as never),
      ],
      [
        "writeHead() of a cookie",
        (r, own): unknown => {
          r.cookies.add({
            toString(): string {
              throw own;
            },
          } as never);
          return r.writeHead(200);
        },
      ],
      [
        "writeHead() of the conversion of the value of a cookie",
        (r, own): unknown => {
          r.cookies.add({
            toString: (): unknown => ({
              valueOf(): never {
                throw own;
              },
            }),
          } as never);
          return r.writeHead(200);
        },
      ],
      [
        "[kRevoke]() of a failure",
        (r, own): unknown => r[kRevoke]([], throwing(own) as never),
      ],
      [
        "sendFile() of options",
        (r, own): unknown => r.sendFile(join(tmpdir(), "a"), throwing(own)),
      ],
      [
        "sendFile() of a path",
        (r, own): unknown => r.sendFile(throwing(own) as never),
      ],
      [
        "run() of [kOperation]() of a callback",
        (r, own): unknown =>
          (r[kOperation]() as IResponseOperation).run(() => {
            throw own;
          }),
      ],
      [
        "transfer() of [kOperation]() of a writableEnded of its own",
        (r, own): unknown => {
          Object.defineProperty(r, "writableEnded", {
            get(): never {
              throw own;
            },
          });
          (r[kOperation]() as IResponseOperation).transfer();
          return null;
        },
      ],
      [
        "[kNegotiator]() of a negotiator",
        (r, own): unknown => {
          r[kNegotiator](throwing(own) as never);
          return null;
        },
      ],
      [
        "[kRepresentation]() of the choose() of the negotiator",
        (r, own): unknown => {
          r[kNegotiator]({
            choose(): never {
              throw own;
            },
            forget: noop,
          });
          return r[kRepresentation](1);
        },
      ],
    ];
    for (const [label, run] of calls) {
      // A fresh error each time: V8 formats a stack once
      const own = new OwnError("own");
      deepStrictEqual(
        await outcome(() => run(detached(), own)),
        { thrown: own, formatted: true },
        label,
      );
    }
  });

  test("format what reading the request of the response throws through writeContinue(), writeProcessing(), writeEarlyHints() and writeInformation(), which is passed on as it is", async () => {
    const calls: Record<string, (response: BindenResponse) => unknown> = {
      writeContinue: (response) => {
        response.writeContinue();
      },
      writeProcessing: (response) => {
        response.writeProcessing();
      },
      writeEarlyHints: (response) => {
        response.writeEarlyHints({ link: "</a>; rel=preload" });
      },
      writeInformation: (response) => {
        response.writeInformation(103);
      },
    };
    for (const [name, call] of Object.entries(calls)) {
      // A fresh error each time: V8 formats a stack once
      const own = new OwnError("own");
      let armed = false;
      // Whose getters throw once the response has been made
      const request = new Proxy(new IncomingMessage(new Socket()), {
        get(target, key): unknown {
          if (armed) {
            throw own;
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const response = new BindenResponse(request);
      armed = true;
      deepStrictEqual(
        await outcome(() => call(response)),
        { thrown: own, formatted: true },
        name,
      );
    }
  });

  test("format what an override of a subclass throws through flushHeaders() and writeHeader()", async () => {
    let own = new OwnError("own");
    class Subclass extends BindenResponse {
      // eslint-disable-next-line class-methods-use-this -- throws
      public override writeHead(): this {
        throw own;
      }
    }
    for (const run of [
      (response: BindenResponse): unknown => {
        response.flushHeaders();
        return null;
      },
      (response: BindenResponse): unknown => response.writeHeader(200),
    ]) {
      own = new OwnError("own");
      deepStrictEqual(
        await outcome(() =>
          run(new Subclass(new IncomingMessage(new Socket()))),
        ),
        { thrown: own, formatted: true },
      );
    }
  });

  test("format what an override of a subclass throws through send(), text() and the like", async () => {
    let own = new OwnError("own");
    class Subclass extends BindenResponse {
      public override setHeader(name: string, value: number | string): this {
        if (name === "Content-Type") {
          throw own;
        }
        return super.setHeader(name, value);
      }
    }
    for (const run of [
      (response: BindenResponse): unknown => response.send("x"),
      (response: BindenResponse): unknown => response.text("x"),
      (response: BindenResponse): unknown => response.json({}),
    ]) {
      own = new OwnError("own");
      deepStrictEqual(
        await outcome(() =>
          run(new Subclass(new IncomingMessage(new Socket()))),
        ),
        { thrown: own, formatted: true },
      );
    }
  });

  test("sendFile() reads its path and its options inside the formatting, and refuses an option of another type without converting it", async () => {
    let conversions = 0;
    const counting = {
      toString(): string {
        conversions += 1;
        return "no-cache";
      },
    };
    const file = join(tmpdir(), "a");
    for (const options of [
      { cache_control: counting },
      { validator: counting },
    ]) {
      const failed = await outcome(() =>
        detached().sendFile(file, options as never),
      );
      ok(failed?.thrown instanceof TypeError);
      ok(failed.formatted);
    }
    deepStrictEqual(conversions, 0);
    // A getter of a subclass of `URL`, and a revoked `root`
    const own = new OwnError("own");
    class Hostile extends URL {
      // eslint-disable-next-line class-methods-use-this -- throws
      public override get protocol(): string {
        throw own;
      }
    }
    deepStrictEqual(
      await outcome(() => detached().sendFile(new Hostile("file:///a"))),
      { thrown: own, formatted: true },
    );
    const failed = await outcome(() =>
      detached().sendFile("a", { root: revoked() as never }),
    );
    ok(failed?.thrown instanceof TypeError);
    ok(failed.formatted);
  });

  test("validateResponseOptions() refuses anything but an object, and formats what reading the options throws", async () => {
    for (const [given, message] of [
      [null, "`options` is not an object: null"],
      [5, "`options` is not an object: 5"],
    ] as const) {
      const failed = await outcome(() =>
        validateResponseOptions(given as never),
      );
      ok(failed?.thrown instanceof TypeError);
      deepStrictEqual(
        [failed.thrown.message, failed.formatted],
        [message, true],
      );
    }
    const own = new OwnError("own");
    deepStrictEqual(
      await outcome(() => validateResponseOptions(throwing(own) as never)),
      { thrown: own, formatted: true },
    );
    deepStrictEqual(validateResponseOptions({ etag: true }), { etag: true });
  });

  test("a Content-Length of another type (an element, also a hole) refuses send() of a stream, the stream-like and to HEAD before anything is sent: never converted, the head not committed, the source released", async () => {
    let conversions = 0;
    const counting = {
      toString(): string {
        conversions += 1;
        return "2";
      },
    };
    const sparse = ["2"];
    sparse[2] = "2";
    const cases: [unknown, string][] = [
      [counting, "(an object)"],
      [true, "true"],
      [null, "null"],
      [2n, "2n"],
      [[counting], "(an object)"],
      [sparse, "undefined"],
      [["2", Reflect.get({}, "absent")], "undefined"],
    ];
    for (const [value, described] of cases) {
      for (const kind of ["readable", "stream-like", "head"]) {
        const response =
          kind === "head"
            ? new BindenResponse(
                Object.assign(new IncomingMessage(new Socket()), {
                  httpVersionMajor: 1,
                  httpVersionMinor: 1,
                  method: "HEAD",
                }),
              )
            : detached();
        response.setHeader("Content-Length", value as never);
        const before = response.getHeader("Content-Length");
        // Converted by Node.js as it checks the value: not by binden
        conversions = 0;
        const source = new Readable({
          read(): void {
            // Never
          },
        });
        let paused = 0;
        const streamLike = {
          on: (): unknown => streamLike,
          pause: (): void => {
            paused += 1;
          },
          resume: (): void => {
            // Never read
          },
          removeListener: (): unknown => streamLike,
        };
        const failed = await outcome(() =>
          response.send(kind === "stream-like" ? streamLike : source),
        );
        ok(failed?.thrown instanceof TypeError, `${described} ${kind}`);
        deepStrictEqual(
          [
            failed.thrown.message,
            (failed.thrown as { code?: unknown }).code,
            failed.formatted,
            conversions,
            response.headersSent,
            response.getHeader("Content-Length"),
            // Released (see the informational status)
            kind === "stream-like" ? paused > 0 : source.destroyed,
          ],
          [
            `Invalid Content-Length: ${described}`,
            "ERR_HTTP_INVALID_HEADER_VALUE",
            true,
            0,
            false,
            before,
            true,
          ],
          `${described} ${kind}`,
        );
      }
    }
  });

  test("[kNegotiator]() reads choose and forget once and refuses them unless they are functions, described, keeping nothing; what forget() throws is logged where a send settles", async () => {
    for (const [given, message] of [
      [null, "`negotiator` is not an object: null"],
      [{}, "`negotiator.choose` is not a function: undefined"],
      [{ choose: noop, forget: 5 }, "`negotiator.forget` is not a function: 5"],
    ] as const) {
      const response = detached();
      const failed = await outcome(() => {
        response[kNegotiator](given as never);
      });
      ok(failed?.thrown instanceof TypeError);
      deepStrictEqual(
        [failed.thrown.message, failed.formatted],
        [message, true],
      );
      // Nothing is kept: the body as it is
      deepStrictEqual(response[kRepresentation](1), {
        coding: null,
        status: null,
      });
    }
    // Read once, called on the negotiator
    const reads: string[] = [];
    const receivers: unknown[] = [];
    const negotiator = {
      get choose(): (length: number | null) => unknown {
        reads.push("choose");
        return function choose(this: unknown, length: number | null): unknown {
          receivers.push(this);
          return { coding: null, status: length };
        };
      },
      get forget(): () => void {
        reads.push("forget");
        return noop;
      },
    };
    const response = detached();
    response[kNegotiator](negotiator as never);
    deepStrictEqual(
      [response[kRepresentation](406), response[kRepresentation](406)],
      [
        { coding: null, status: 406 },
        { coding: null, status: 406 },
      ],
    );
    deepStrictEqual(reads, ["choose", "forget"]);
    deepStrictEqual(receivers, [negotiator, negotiator]);
    // A forget() that throws as a send fails before its first chunk: the
    // send rejects with the error of its source
    const failing = detached();
    failing[kNegotiator]({
      choose: () => ({ coding: null, status: null }),
      forget(): never {
        throw new OwnError("forget");
      },
    });
    const gone = new OwnError("gone");
    const source = new Readable({
      read(): void {
        // Never
      },
    });
    source.on("error", noop).destroy(gone);
    strictEqual((await outcome(() => failing.send(source)))?.thrown, gone);
  });

  test("its constructor formats what the constructor of Node.js throws", async () => {
    for (const given of [null, revoked()]) {
      const failed = await outcome(
        () => new BindenResponse(given as IncomingMessage),
      );
      ok(failed?.thrown instanceof TypeError);
      ok(failed.formatted);
    }
    ok(
      new BindenResponse(new IncomingMessage(new Socket())) instanceof
        ServerResponse,
    );
  });

  test("[kListen]() refuses a listener that is not a function before it adds it, and [kRevoke]() reads its arguments at once", async () => {
    const response = detached();
    const failed = await outcome(() => response[kListen]("close", 1 as never));
    ok(failed?.thrown instanceof TypeError);
    deepStrictEqual(failed.thrown.message, "The listener is not a function: 1");
    ok(failed.formatted);
    // Nothing is added: the event is emitted as without it
    deepStrictEqual(response.emit("close"), false);
    // Once, without the default
    let runs = 0;
    response[kListen](
      "custom",
      () => {
        runs += 1;
      },
      { once: false },
    );
    response.emit("custom");
    response.emit("custom");
    deepStrictEqual(runs, 2);
  });
});
