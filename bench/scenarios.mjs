/** A JSON body of about 1 KiB, also used as the echo's expected response. */
export const body = JSON.stringify({
  items: Array.from({ length: 16 }, (_, id) => ({ id, name: `item ${id}` })),
  text: "x".repeat(512),
});

export const hello = "Hello, World!";
export const json = { hello: "world", list: [1, 2, 3], nested: { ok: true } };
export const large = "binden: a simple HTTP framework\n".repeat(512);
export const routeCount = 500;

const echo = {
  path: "/echo",
  method: "POST",
  headers: {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  },
  body,
  expected: body,
};
const boundary = "binden-benchmark";
const upload = {
  path: "/upload",
  method: "POST",
  headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  body: [
    `--${boundary}`,
    'Content-Disposition: form-data; name="field"',
    "",
    "value",
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="hello.txt"',
    "Content-Type: text/plain",
    "",
    hello,
    `--${boundary}--`,
    "",
  ].join("\r\n"),
  expected: JSON.stringify(["value", "hello.txt", hello]),
};
const short = {
  path: "/hello",
  expected: hello,
  expectedHeaders: { "content-length": String(Buffer.byteLength(hello)) },
};

const scenarios = [
  {
    ...short,
    name: "hello-global-parser",
    monorepo: true,
    preflight: [echo],
  },
  {
    ...short,
    name: "hello-global-parsers",
    monorepo: true,
    preflight: [echo, upload],
  },
  {
    ...short,
    name: "hello-scoped-parsers",
    monorepo: true,
    preflight: [echo, upload],
  },
  { ...short, name: "hello-nested-access", path: "/api/hello", monorepo: true },
  { name: "stream", path: "/stream", expected: hello, monorepo: true },
  { name: "json", path: "/json", expected: JSON.stringify(json) },
  {
    name: "params",
    path: "/users/42/posts/hello%20world",
    expected: '{"user":"42","post":"hello world"}',
    strategy: "route",
  },
  {
    name: "compression",
    path: "/large",
    headers: { "accept-encoding": "br, gzip" },
    expectedHeaders: { "content-encoding": "br" },
    expected: large,
  },
];

for (const strategy of ["use", "route"]) {
  for (const scenario of [
    { ...short, name: "hello" },
    { ...echo, name: "body" },
    { name: "first", path: "/static/0", expected: "route 0", table: true },
    {
      name: "last",
      path: `/static/${routeCount - 1}`,
      expected: `route ${routeCount - 1}`,
      table: true,
    },
    {
      name: "last-encoded",
      path: "/static/%34%39%39",
      expected: "route 499",
      table: true,
    },
  ]) {
    scenarios.push({
      ...scenario,
      strategy,
      name: `${scenario.name}-${strategy}`,
    });
  }
}

export const requests = scenarios;
