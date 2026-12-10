/* eslint-disable no-undefined -- distinguish a missing body and an absent content coding */
import {
  BindenAbortError,
  BindenError,
  ContentType,
  type Context,
} from "binden";
import { BodyParser, type IBodyParserOptions } from "../index.js";
import { EventEmitter, getEventListeners } from "node:events";
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { suite, test } from "node:test";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { setImmediate } from "node:timers/promises";
import { within } from "./helpers.js";

/** A request with a real Readable and a signal controlled at event boundaries. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- infer the PassThrough fixture
function input(mediaType = "text/plain", coding?: string) {
  const socket = new EventEmitter();
  const request = Object.assign(new PassThrough(), {
    method: "POST",
    headers: typeof coding === "string" ? { "content-encoding": coding } : {},
    content_type: ContentType.fromString(mediaType),
    socket,
    complete: true,
    body: undefined,
  });
  const controller = new AbortController();
  const headers = new Map<string, string>();
  const response = {
    writableFinished: false,
    headersSent: false,
    setHeader: (name: string, value: string): void => {
      headers.set(name, value);
    },
  };
  const context = {
    request,
    response,
    signal: controller.signal,
  } as unknown as Context;
  return { request, controller, context, headers, socket };
}

const orderError = (error: unknown): boolean =>
  error instanceof BindenError && error.status === 500;

suite("BodyParser (read lifecycle)", () => {
  for (const source of ["deadline", "shutdown"] as const) {
    for (const checks of [false, true]) {
      test(`abort at end (${source}, verify: ${checks})`, async () => {
        const { request, controller, context } = input();
        let calls = 0;
        const verify = (): void => {
          calls += 1;
        };
        const done = new BodyParser(checks ? { verify } : {}).run(context);
        const reason = new BindenAbortError(source);
        request.once("end", () => {
          controller.abort(reason);
        });
        request.end("ab");
        await rejects(within(done), (error) => error === reason);
        await setImmediate();
        deepStrictEqual([request.body, calls], [undefined, 0]);
      });
    }
  }

  test("an async parse that settles just before cancellation cannot publish", async () => {
    const { request, controller, context } = input("application/json");
    const { signal } = controller;
    const remove = signal.removeEventListener.bind(signal);
    const reason = new BindenAbortError("shutdown");
    let disposes = 0;
    signal.removeEventListener = (
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ): void => {
      remove(...args);
      disposes += 1;
      if (disposes === 2) {
        queueMicrotask(() => {
          controller.abort(reason);
        });
      }
    };
    const done = new BodyParser({
      parse: (): Promise<{ parsed: boolean }> =>
        Promise.resolve({ parsed: true }),
    }).run(context);
    request.end("{}");
    await rejects(within(done), (error) => error === reason);
    strictEqual(request.body, undefined);
  });

  test("abort prevents a queued verify from starting", async () => {
    const { request, controller, context } = input();
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const reason = new BindenAbortError("deadline");
    let attaches = 0;
    signal.addEventListener = (
      ...args: Parameters<AbortSignal["addEventListener"]>
    ): void => {
      add(...args);
      attaches += 1;
      if (attaches === 2) {
        queueMicrotask(() => {
          controller.abort(reason);
        });
      }
    };
    let calls = 0;
    const done = new BodyParser({
      verify: (): void => {
        calls += 1;
      },
    }).run(context);
    request.end("abc");
    await rejects(within(done), (error) => error === reason);
    await setImmediate();
    deepStrictEqual(
      [calls, request.body, getEventListeners(signal, "abort").length],
      [0, undefined, 0],
    );
  });

  for (const coding of [undefined, "gzip"]) {
    test(`abort during a data subscription (${coding ?? "identity"})`, async () => {
      const { request, controller, context, socket, headers } = input(
        "text/plain",
        coding,
      );
      const reason = new BindenAbortError("deadline");
      request.pause();
      request.on("newListener", (event) => {
        if (event === "data") {
          controller.abort(reason);
        }
      });
      try {
        await rejects(
          within(new BodyParser().run(context)),
          (error) => error === reason,
        );
        await setImmediate();
        deepStrictEqual(
          ["data", "end", "error", "close"].map((name) =>
            request.listenerCount(name),
          ),
          [0, 0, 0, 0],
        );
        deepStrictEqual(
          [
            request.readableFlowing,
            socket.listenerCount("close"),
            request.body,
            headers.get("Connection"),
          ],
          [false, 0, undefined, "close"],
        );
      } finally {
        request.destroy();
      }
    });
  }

  test("abort before or during the reader setup releases all listeners", async () => {
    for (const event of [
      "before",
      "end",
      "socket",
      "flowing",
      "resume",
    ] as const) {
      const { request, controller, context, socket } = input();
      const reason = new BindenAbortError("shutdown");
      request.pause();
      if (event === "before") {
        controller.abort(reason);
      } else if (event === "end") {
        request.on("newListener", (name) => {
          if (name === "end") {
            controller.abort(reason);
          }
        });
      } else if (event === "socket") {
        socket.on("newListener", (name) => {
          if (name === "close") {
            controller.abort(reason);
          }
        });
      } else if (event === "flowing") {
        Object.defineProperty(request, "readableFlowing", {
          get: (): boolean => {
            controller.abort(reason);
            return false;
          },
        });
      } else {
        const resume = request.resume.bind(request);
        request.resume = (): typeof request => {
          controller.abort(reason);
          return resume();
        };
      }
      await rejects(
        within(new BodyParser().run(context)),
        (error) => error === reason,
      );
      await setImmediate();
      strictEqual(request.listenerCount("data"), 0);
      strictEqual(socket.listenerCount("close"), 0);
      strictEqual(getEventListeners(controller.signal, "abort").length, 0);
      request.destroy();
    }
  });

  test("callbacks already selected for delivery ignore a settled read", async () => {
    const { request, context, controller } = input();
    const reason = new BindenAbortError("deadline");
    const done = new BodyParser().run(context);
    const [end] = request.listeners("end") as (() => void)[];
    const [data] = request.listeners("data") as ((chunk: Buffer) => void)[];
    controller.abort(reason);
    end();
    data(Buffer.from("abc"));
    await rejects(within(done), (error) => error === reason);
    strictEqual(request.body, undefined);
    request.destroy();
  });

  test("the reader defers end while installing a listener", async () => {
    const { request, context } = input();
    request.on("newListener", (event) => {
      if (event === "data") {
        request.emit("end");
      }
    });
    await within(new BodyParser().run(context));
    strictEqual(request.listenerCount("data"), 0);
    strictEqual(request.body, "");
    request.destroy();
  });

  test("end cannot replace an abort deferred during listener registration", async () => {
    const { request, context, controller } = input();
    const reason = new BindenAbortError("shutdown");
    request.on("newListener", (event) => {
      if (event === "data") {
        controller.abort(reason);
        request.setEncoding("utf16le");
        request.emit("end");
      }
    });
    try {
      await rejects(
        within(new BodyParser({ verify_encoded: true }).run(context)),
        (error) => error === reason,
      );
      strictEqual(request.listenerCount("data"), 0);
      strictEqual(request.body, undefined);
    } finally {
      request.destroy();
    }
  });

  test("an abort while checking byte mode at end still wins", async () => {
    const { request, context, controller } = input();
    const reason = new BindenAbortError("deadline");
    const result = new BodyParser({ verify_encoded: true }).run(context);
    Object.defineProperty(request, "readableEncoding", {
      get(): null {
        controller.abort(reason);
        return null;
      },
    });
    try {
      request.push(null);
      await rejects(within(result), (error) => error === reason);
      strictEqual(request.body, undefined);
      strictEqual(request.listenerCount("data"), 0);
    } finally {
      request.destroy();
    }
  });

  for (const encoding of ["latin1", "utf8"] as const) {
    for (const mode of ["raw", "verify", "verify_encoded", "gzip"] as const) {
      test(`byte mode ${mode} rejects a stream set to ${encoding}`, async () => {
        const { request, context, headers } = input(
          mode === "raw" ? "application/octet-stream" : "text/plain",
          mode === "gzip" ? "gzip" : undefined,
        );
        let called = 0;
        const options: IBodyParserOptions =
          mode === "raw"
            ? { raw: true }
            : mode === "gzip"
              ? {}
              : {
                  verify_encoded: mode === "verify_encoded",
                  verify: (): void => {
                    called += 1;
                  },
                };
        request.setEncoding(encoding);
        try {
          const done = new BodyParser(options).run(context);
          request.end(Buffer.from([0xe9]));
          await rejects(within(done), orderError);
          deepStrictEqual(
            [request.body, called, headers.get("Connection")],
            [undefined, 0, "close"],
          );
        } finally {
          request.destroy();
        }
      });
    }
  }

  test("switching to strings after attachment fails on the identity and gzip paths", async () => {
    for (const coding of [undefined, "gzip"]) {
      const { request, context } = input("text/plain", coding);
      let called = 0;
      const done = new BodyParser({
        verify: (): void => {
          called += 1;
        },
      }).run(context);
      request.setEncoding("latin1");
      request.end(
        typeof coding === "string" ? gzipSync("abc") : Buffer.from([0xe9]),
      );
      await rejects(within(done), orderError);
      deepStrictEqual([request.body, called], [undefined, 0]);
      request.destroy();
    }
  });

  test("preserves the original byte, empty body and gzip wire bytes", async () => {
    for (const coding of [undefined, "gzip"]) {
      for (const raw of [Buffer.alloc(0), Buffer.from([0xe9])]) {
        const { request, context } = input("application/octet-stream", coding);
        const wire = typeof coding === "string" ? gzipSync(raw) : raw;
        const done = new BodyParser({
          raw: true,
          verify_encoded: true,
          verify: (decoded, _context, { encoded }): void => {
            deepStrictEqual([decoded, encoded], [raw, wire]);
          },
        }).run(context);
        request.end(wire);
        await within(done);
        deepStrictEqual(request.body, raw);
      }
    }
  });
});
