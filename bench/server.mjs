import { Readable, Writable } from "node:stream";
import { hello, json, large, requests, routeCount } from "./scenarios.mjs";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [root, name] = process.argv.slice(2);
const scenario = requests.find((entry) => entry.name === name);
const { strategy = "use", table = false } = scenario;
const legacy = !existsSync(join(root, "packages/binden/package.json"));
const core = legacy ? "dist/index.js" : "packages/binden/dist/index.js";
const { Binden, Router, Stack } = await import(
  pathToFileURL(join(root, core)).href
);
const require = createRequire(join(root, "package.json"));
const workspace = (packageName) =>
  import(
    pathToFileURL(
      legacy
        ? require.resolve(`@binden/${packageName}`)
        : join(root, "packages", packageName, "dist/index.js"),
    ).href
  );

const nested = name === "hello-nested-access";
const app = new Binden(
  nested
    ? {
        access_log: true,
        logger: new (await workspace("logger")).Logger({
          level: "info",
          destination: new Writable({
            write(_chunk, _encoding, done) {
              done();
            },
          }),
        }),
      }
    : {},
);

if (
  name === "hello-global-parser" ||
  name === "hello-global-parsers" ||
  name === "hello-scoped-parsers"
) {
  const scoped = name === "hello-scoped-parsers";
  const { BodyParser } = await workspace("body");
  const bodyParser = new BodyParser();
  const multipart =
    name === "hello-global-parser"
      ? null
      : new (await workspace("multipart")).Multipart();
  if (!scoped) {
    app.use(...(multipart ? [bodyParser, multipart] : [bodyParser]));
  }
  app.use(
    "/echo",
    new Router().post(...(scoped ? [bodyParser] : []), (context) =>
      context.json(context.request.body),
    ),
  );
  if (multipart) {
    app.use(
      "/upload",
      new Router().post(...(scoped ? [multipart] : []), async (context) => {
        const form = context.request.body;
        const file = form.get("file");
        await context.json([form.get("field"), file.name, await file.text()]);
      }),
    );
  }
}

if (nested) {
  const routes = new Stack().use(
    "/hello",
    new Router().get((context) => context.text(hello)),
  );
  app.mount("/api", routes);
} else if (table) {
  for (let index = 0; index < routeCount; index += 1) {
    const path =
      index === routeCount - 1 && name === "last-encoded-use"
        ? scenario.path
        : `/static/${index}`;
    app[strategy](
      path,
      new Router().get((context) => context.text(`route ${index}`)),
    );
  }
} else if (name.startsWith("hello")) {
  app[strategy](
    "/hello",
    new Router().get((context) => context.text(hello)),
  );
} else if (name.startsWith("body")) {
  const { BodyParser } = await workspace("body");
  app[strategy](
    "/echo",
    new BodyParser({ limit: 1024 * 1024, encoded_limit: 1024 * 1024 }),
    new Router().post((context) => context.json(context.request.body)),
  );
} else if (name === "stream") {
  const chunk = Buffer.from(hello);
  app.use(
    "/stream",
    new Router().get((context) => context.send(Readable.from([chunk]))),
  );
} else if (name === "json") {
  app[strategy](
    "/json",
    new Router().get((context) => context.json(json)),
  );
} else if (name === "params") {
  app.route(
    "/users/:user/posts/:post",
    new Router().get((context) => context.json(context.params)),
  );
} else {
  const { Compression } = await workspace("compression");
  app[strategy](
    "/large",
    new Compression(),
    new Router().get((context) => context.text(large)),
  );
}

const server = app.createServer({ keepAliveTimeout: 60_000 });
server.listen(0, "127.0.0.1", () => {
  process.send({ port: server.address().port });
});
process.on("message", () => process.send(process.cpuUsage()));
process.on("disconnect", () => {
  server.close();
  server.closeAllConnections();
});
