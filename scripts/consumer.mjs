import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { npm, read } from "./common.mjs";

const source = resolve(process.argv[2] ?? "release-artifacts");
const { archives, version } = read(join(source, "release-manifest.json"));
const dir = mkdtempSync(join(tmpdir(), "binden-consumer-"));
try {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  npm(
    [
      "install",
      "--strict-peer-deps",
      "--no-audit",
      "--no-fund",
      ...archives.map(({ filename }) => join(source, filename)),
    ],
    { cwd: dir, stdio: "inherit" },
  );
  npm(["ls", "--all"], { cwd: dir, stdio: "inherit" });
  writeFileSync(
    join(dir, "smoke.mjs"),
    `
    import { strictEqual } from "node:assert";
    import { readFileSync } from "node:fs";
    import { Binden, ct_text } from "binden";
    import { BindenResponse } from "binden/dist/src/response.js";
    import { Logger } from "@binden/logger";
    import { BodyParser } from "@binden/body";
    import { Compression } from "@binden/compression";
    import { Multipart } from "@binden/multipart";
    import { once } from "node:events";
    for (const name of ${JSON.stringify(archives.map(({ name }) => name))}) {
      const manifestUrl = import.meta.resolve(name + "/package.json");
      const manifest = JSON.parse(readFileSync(new URL(manifestUrl)));
      strictEqual(manifest.version, ${JSON.stringify(version)}, name + " version");
      strictEqual(manifest.license, "MIT", name + " license identifier");
      strictEqual(
        readFileSync(new URL("LICENSE", manifestUrl), "utf8"),
        ${JSON.stringify(readFileSync("LICENSE", "utf8"))},
        name + " license text",
      );
    }
    strictEqual(ct_text, "text/plain");
    for (const ctor of [Binden, BindenResponse, Logger, BodyParser, Compression, Multipart]) {
      strictEqual(typeof ctor, "function");
    }
    const app = new Binden();
    app.use(new BodyParser(), new Multipart(), new Compression(), (context) => {
      const body = context.request.body;
      return context.json(body instanceof FormData ? Object.fromEntries(body) : body);
    });
    const server = app.createServer().listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const url = "http://127.0.0.1:" + server.address().port;
      const form = new FormData();
      form.set("value", "multipart");
      for (const [options, expected] of [
        [{ body: JSON.stringify({ value: "json" }), headers: { "content-type": "application/json" } }, "json"],
        [{ body: form }, "multipart"],
      ]) {
        const response = await fetch(url, { ...options, method: "POST", signal: AbortSignal.timeout(5000) });
        strictEqual(response.status, 200);
        strictEqual((await response.json()).value, expected);
      }
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  `,
  );
  execFileSync(process.execPath, ["smoke.mjs"], { cwd: dir, stdio: "inherit" });
  writeFileSync(
    join(dir, "consumer.mts"),
    `
    import { Binden } from "binden";
    import { BindenResponse } from "binden/dist/src/response.js";
    import { Logger } from "@binden/logger";
    import { BodyParser } from "@binden/body";
    import { Compression } from "@binden/compression";
    import { Multipart } from "@binden/multipart";
    export const instances = [new Binden(), BindenResponse, new Logger(),
      new BodyParser(), new Compression(), new Multipart()];
  `,
  );
  // Invoke the standalone consumer against the types installed with the archives.
  const compiler = createRequire(
    resolve("packages/compression/package.json"),
  ).resolve("typescript/bin/tsc");
  execFileSync(
    process.execPath,
    [
      compiler,
      "--module",
      "nodenext",
      "--target",
      "es2022",
      "--strict",
      "--types",
      "node",
      "--noEmit",
      "consumer.mts",
    ],
    { cwd: dir, stdio: "inherit" },
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
