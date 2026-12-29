import assert from "node:assert/strict";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";

export function operations(api) {
  const {
    BindenRequest,
    Context,
    Router,
    Authorization,
    Cookie,
    ContentType,
    AcceptEncoding,
    Forwarded,
    Range,
    ContentRange,
  } = api;
  const socket = new Socket();
  function request() {
    const req = new BindenRequest(socket);
    req.url = "/hello?page=1";
    req.headers = {
      host: "example.test",
      cookie: "a=b; c=d",
      authorization: "Bearer example",
    };
    return req;
  }
  const req = request();
  const ctx = new Context({ request: req, response: {} });
  const router = new Router().get(() => {}).post(() => {});
  const cases = new Map();
  function add(name, run, expected) {
    cases.set(name, { run, expected });
  }
  for (const [name, header, expected] of [
    ["basic", "Basic abc", "Basic"],
    ["bearer", "Bearer abc", "Bearer"],
    ["digest", 'Digest a="x", b="y"', "Digest"],
    ["unknown", "Unknown abc", undefined],
  ])
    add("auth-" + name, () => Authorization.fromString(header)?.type, expected);
  for (const count of [1, 10, 50]) {
    const header = Array.from(
      { length: count },
      (_, i) => "key" + i + "=example",
    ).join("; ");
    add("cookies-" + count, () => Cookie.fromString(header).length, count);
  }
  add(
    "content-type",
    () => ContentType.fromString("application/json; charset=utf-8").charset,
    "utf-8",
  );
  add(
    "accept-encoding",
    () => AcceptEncoding.fromString("gzip, br;q=0.5").length,
    2,
  );
  add(
    "forwarded",
    () => Forwarded.fromString("for=192.0.2.1;proto=https")[0].proto,
    "https",
  );
  add("range", () => Range.fromString("bytes=0-99")[0].end, 99);
  add("range-multiple", () => Range.fromString("bytes=0-99,200-299").length, 2);
  add(
    "content-range",
    () => ContentRange.fromString("bytes 0-99/1000")[0].size,
    1000,
  );
  add("request-new", () => request().url, req.url);
  add("request-url", () => req.URL.pathname, "/hello");
  for (const [key, read, expected] of [
    ["query", (r) => r.query.page, "1"],
    ["cookies", (r) => r.cookies.length, 2],
    ["auth", (r) => r.authorization.credentials, "example"],
    ["id", (r) => r.id.length, 36],
  ]) {
    add("request-" + key + "-first", () => read(request()), expected);
    add("request-" + key + "-cached", () => read(req), expected);
  }
  add(
    "context-new",
    () => new Context({ request: req, response: ctx.response }).request,
    req,
  );
  add("context-copy", () => new Context(ctx).request, req);
  add("router-methods", () => router.methods.has("POST"), true);
  add("router-lookup", () => router.middlewares("GET").length, 1);
  return cases;
}

// Use the result of every operation. Keep the clock outside the inner loop.
export function measureOperation({ run, expected }, ms) {
  assert.equal(run(), expected);
  let n = 0,
    correct = 0,
    elapsed;
  const start = performance.now();
  do {
    for (let i = 0; i < 256; i++) correct += Number(run() === expected);
    n += 256;
    elapsed = performance.now() - start;
  } while (elapsed < ms);
  assert.equal(correct, n);
  return {
    n,
    duration: elapsed / 1000,
    ops: (n * 1000) / elapsed,
    ns: (elapsed * 1e6) / n,
  };
}
