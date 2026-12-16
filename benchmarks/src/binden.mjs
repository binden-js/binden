import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { file, hello, object } from "./scenarios.mjs";

// Resolve all five packages from the selected build, including middleware peers.
export async function loadBuild(root) {
  const require = createRequire(join(root, "package.json"));
  const modules = {};
  for (const name of ["binden", "body", "logger", "multipart", "compression"]) {
    const path = require.resolve(name === "binden" ? name : "@binden/" + name);
    assert.equal(
      realpathSync(path),
      realpathSync(join(root, "packages", name, "dist/index.js")),
    );
    if (name !== "logger")
      assert.equal(
        createRequire(path).resolve("binden"),
        require.resolve("binden"),
      );
    modules[name] = await import(pathToFileURL(path));
  }
  return modules;
}

export async function bindenServer(root, s) {
  const {
    binden: { Binden, Router },
    body: { BodyParser },
    logger: { Logger },
    multipart: { Multipart },
    compression: { Compression },
  } = await loadBuild(root);
  let record;
  const logger =
    s.id === "logger-memory"
      ? new Logger({
          level: "info",
          write(level, message, fields) {
            record = { level, message, fields };
          },
        })
      : undefined;
  const app = new Binden({ logger });
  const router = new Router({ guarded: s.status === 405 });
  const ok = (c) => c.text(hello);
  if (s.count) {
    for (let i = 0; i < s.count; i++)
      app.use(
        "/route/" + i,
        new Router().get((c) => c.text("route " + i)),
      );
  } else if (s.depth) {
    const increment = (c) => {
      c.steps = (c.steps ?? 0) + 1;
    };
    app.use(
      "/",
      router.get(...Array(s.depth).fill(increment), (c) =>
        c.text(String(c.steps)),
      ),
    );
  } else if (s.encoding) {
    app.use(
      "/",
      new Compression({ format: s.encoding }),
      router.get((c) => c.text(s.expected)),
    );
  } else if (s.json && s.method === "POST") {
    app.use(
      "/",
      router.post(new BodyParser(), (c) => c.json(c.request.body)),
    );
  } else {
    switch (s.id) {
      case "json":
        app.use(
          "/",
          router.get((c) => c.json(object)),
        );
        break;
      case "regexp":
        app.use(/^\/item\/\d+$/u, router.get(ok));
        break;
      case "headers":
        app.use(
          "/",
          router.get((c) => {
            const r = c.request;
            return c.text(
              [
                r.authorization.credentials,
                r.cookies[0].value,
                r.query.name,
              ].join("/"),
            );
          }),
        );
        break;
      case "global-middleware":
        app.use(new BodyParser(), new Multipart()).use("/", router.get(ok));
        break;
      case "form":
      case "multipart":
        app.use(
          "/",
          router.post(
            s.id === "form" ? new BodyParser() : new Multipart(),
            (c) => c.text(c.request.body.get("field")),
          ),
        );
        break;
      case "head":
        app.use(
          "/",
          router.get((c) => c.setHeader("Content-Length", 0).send()),
        );
        break;
      case "buffer":
      case "readable": {
        const data = Buffer.from(s.expected);
        app.use(
          "/",
          router.get((c) =>
            c.send(s.id === "buffer" ? data : Readable.from([data])),
          ),
        );
        break;
      }
      case "file":
        app.use(
          "/",
          router.get((c) => c.sendFile(file)),
        );
        break;
      case "request-id":
        app.use(
          "/",
          router.get((c) => c.text(String(c.id.length))),
        );
        break;
      case "logger-off":
      case "logger-memory":
        app.use(
          "/",
          router.get((c) => {
            record = undefined;
            c.log.info("request", { method: c.request.method });
            return c.text(record?.fields.method === "GET" ? "1" : "0");
          }),
        );
        break;
      case "method-not-allowed":
      case "not-found":
      case "plaintext":
        app.use("/", router.get(ok));
        break;
      default:
        throw new Error("Unknown scenario " + s.id);
    }
  }
  return app.createServer();
}
