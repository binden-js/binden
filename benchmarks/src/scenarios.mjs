import { readFileSync } from "node:fs";

export const hello = "Hello, World!";
export const object = { hello: "world" };
export const file = new URL("./scenarios.mjs", import.meta.url);
const text = "0123456789abcdef".repeat(1024);
const cases = [];
function add(id, options = {}) {
  cases.push({
    id,
    path: "/",
    method: "GET",
    status: 200,
    expected: hello,
    contentType: options.json ? "application/json" : undefined,
    ...options,
  });
}
function routes(id, count, index, extra = {}) {
  add(id, {
    count,
    path: "/route/" + index,
    expected: "route " + index,
    ...extra,
  });
}
function echo(id, size, extra = {}) {
  const body = JSON.stringify({ k: "b".repeat(size - 8) });
  add(id, {
    method: "POST",
    body,
    headers: { "content-type": "application/json" },
    expected: body,
    json: true,
    ...extra,
  });
}
function chain(id, depth, extra = {}) {
  add(id, { depth, expected: String(depth), ...extra });
}

const common = { common: true };
add("plaintext", common);
add("json", { ...common, expected: JSON.stringify(object), json: true });
routes("routes-first", 500, 0, common);
routes("routes-last", 500, 499, common);
add("regexp", { path: "/item/123" });
chain("middleware", 10, common);
echo("json-1k", 1024, common);
echo("json-64k", 65536, common);
add("not-found", { ...common, path: "/missing", status: 404, expected: "" });
add("global-middleware");
add("headers", {
  path: "/?name=example",
  headers: { authorization: "Bearer sample", cookie: "id=42; theme=dark" },
  expected: "sample/42/example",
});

const more = { extended: true };
for (const n of [1, 10, 100, 1000]) routes("routes-" + n, n, n - 1, more);
for (const n of [1, 5, 50]) chain("middleware-" + n, n, more);
echo("json-1m", 1024 * 1024, more);
add("head", { ...more, method: "HEAD", expected: "" });
add("method-not-allowed", {
  ...more,
  method: "POST",
  status: 405,
  expected: "",
});
add("form", {
  ...more,
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "field=example",
  expected: "example",
});
add("multipart", {
  method: "POST",
  headers: { "content-type": "multipart/form-data; boundary=binden" },
  body: '--binden\r\nContent-Disposition: form-data; name="field"\r\n\r\nexample\r\n--binden--\r\n',
  expected: "example",
});
for (const id of ["buffer", "readable"]) add(id, { expected: text });
add("file", { expected: readFileSync(file, "utf8") });
for (const encoding of ["gzip", "br"])
  add(encoding, {
    encoding,
    headers: { "accept-encoding": encoding },
    expected: text,
  });
add("request-id", { ...more, expected: "36" });
add("logger-off", { ...more, expected: "0" });
add("logger-memory", { ...more, expected: "1" });

export const scenarios = cases;
export const frameworks = [
  "binden",
  "node",
  "fastify",
  "express",
  "koa",
  "hono",
  "hapi",
];

export function supports(name, scenario) {
  return (
    name === "binden" ||
    (scenario.common &&
      !(name === "node" && (scenario.depth || scenario.count)))
  );
}
