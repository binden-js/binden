/** A JSON body of about 1 KiB, also used as the echo's expected response. */
export const body = JSON.stringify({
  items: Array.from({ length: 16 }, (_, id) => ({ id, name: `item ${id}` })),
  text: "x".repeat(512),
});

export const hello = "Hello, World!";
export const json = { hello: "world", list: [1, 2, 3], nested: { ok: true } };
export const large = "binden: a simple HTTP framework\n".repeat(512);
export const routeCount = 500;

const scenarios = [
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
    { name: "hello", path: "/hello", expected: hello },
    {
      name: "body",
      path: "/echo",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
      body,
      expected: body,
    },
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
