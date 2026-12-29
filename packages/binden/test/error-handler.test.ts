import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { once } from "node:events";
import { Agent, type Server } from "node:http";
import { type TestContext, it } from "node:test";
import fetch from "node-fetch";
import { Binden, Cookie } from "../index.js";
import { headersToRemoveOnError } from "../src/binden.js";
import { close, listen } from "./server.js";

const staleHeaders: Record<(typeof headersToRemoveOnError)[number], string> = {
  "Content-Encoding": "gzip",
  "Content-Range": "bytes 0-99/200",
  "Transfer-Encoding": "chunked",
  Trailer: "Digest",
  "Content-Type": "text/html",
  ETag: '"old"',
  "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT",
  "Accept-Ranges": "bytes",
  "Content-Disposition": "attachment",
  "Content-Location": "/old",
  Digest: "old",
  "Content-Digest": "old",
  "Repr-Digest": "old",
};

async function serve(
  t: TestContext,
  app: Binden,
): Promise<{ server: Server; url: string }> {
  const server = app.use("/health", (ct) => ct.text("healthy")).createServer();
  const url = await listen(server);
  t.after(() => close(server));
  return { server, url };
}

async function checkHealth(url: string, agent?: Agent): Promise<void> {
  const response = await fetch(`${url}/health`, agent ? { agent } : {});
  strictEqual(response.status, 200);
  strictEqual(await response.text(), "healthy");
}

for (const failure of ["throw", "reject"]) {
  it(`sends an empty 500 when the error handler fails before headers (${failure})`, async (t) => {
    let calls = 0;
    const app = new Binden({
      error_handler({ response }): Promise<void> {
        calls += 1;
        response.statusMessage = "private reason";
        response.strictContentLength = true;
        response.set({
          ...staleHeaders,
          "Content-Length": "100",
          "Set-Cookie": ["a=1", "b=2"],
          "Access-Control-Allow-Origin": "*",
          Vary: "Origin",
          "X-Request-ID": "id",
        });
        response.addTrailers({ Digest: "old" });
        response.cookies.add(new Cookie({ key: "pending", value: "3" }));
        const error = new Error("handler failed");
        if (failure === "throw") {
          throw error;
        }
        return Promise.reject(error);
      },
    });
    const { url } = await serve(t, app);
    const response = await fetch(url);
    strictEqual(response.status, 500);
    strictEqual(response.statusText, "Internal Server Error");
    strictEqual(await response.text(), "");
    strictEqual(response.headers.get("content-length"), "0");
    for (const header of headersToRemoveOnError) {
      strictEqual(response.headers.get(header), null, header);
    }
    deepStrictEqual(response.headers.raw()["set-cookie"], ["a=1", "b=2"]);
    strictEqual(response.headers.get("access-control-allow-origin"), "*");
    strictEqual(response.headers.get("vary"), "Origin");
    strictEqual(response.headers.get("x-request-id"), "id");
    strictEqual(calls, 1);
    await checkHealth(url);
  });
}

it("contains an exception from the default error handler", async (t) => {
  const error = new Error("private");
  Object.defineProperty(error, "status", {
    get() {
      throw new Error("status unavailable");
    },
  });
  const { url } = await serve(
    t,
    new Binden().use("/", () => {
      throw error;
    }),
  );
  const response = await fetch(url);
  strictEqual(response.status, 500);
  strictEqual(await response.text(), "");
  await checkHealth(url);
});

it("aborts a partial response when its error handler rejects", async (t) => {
  const failure = Promise.withResolvers<never>();
  const app = new Binden({
    error_handler({ response }): Promise<void> {
      response.write("partial");
      return failure.promise;
    },
  });
  const { url } = await serve(t, app);
  const response = await fetch(url);
  const body = response.text();
  failure.reject(new Error("handler failed"));
  await rejects(body);
  await checkHealth(url);
});

for (const phase of ["end", "finish"]) {
  it(`preserves the complete response and keep-alive after ${phase}`, async (t) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => {
      agent.destroy();
    });
    const body = "x".repeat(8 * 1024 * 1024);
    const finished = Promise.withResolvers<boolean>();
    const app = new Binden({
      error_handler({ response }): Promise<void> {
        const fail = (): never => {
          finished.resolve(response.writableFinished);
          throw new Error(`after ${phase}`);
        };
        response.status(409).end(body);
        if (phase === "finish") {
          return once(response, "finish").then(fail);
        }
        return fail();
      },
    });
    const { server, url } = await serve(t, app);
    const connections = t.mock.fn();
    server.on("connection", connections);

    const response = await fetch(url, { agent });
    strictEqual(response.status, 409);
    strictEqual(await response.text(), body);
    strictEqual(await finished.promise, phase === "finish");
    await checkHealth(url, agent);
    strictEqual(connections.mock.callCount(), 1);
  });
}

it("closes the connection if the fallback itself fails", async (t) => {
  const app = new Binden({
    error_handler({ response }): never {
      t.mock.method(response, "writeHead", () => {
        throw new Error("cannot send headers");
      });
      throw new Error("handler failed");
    },
  });
  const { url } = await serve(t, app);
  await rejects(fetch(url), { code: "ECONNRESET" });
  await checkHealth(url);
});

it("lets a working async error handler finish a started response", async (t) => {
  const app = new Binden({
    async error_handler(ct): Promise<void> {
      await ct.send("handled");
    },
  }).use("/", (ct) => {
    ct.response.write("prefix");
    ct.throw(400);
  });
  const { url } = await serve(t, app);
  const response = await fetch(url);
  strictEqual(await response.text(), "prefixhandled");
});
