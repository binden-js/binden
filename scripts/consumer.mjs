import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { json, npm, read } from "./common.mjs";

const source = resolve(process.argv[2] ?? "release-artifacts");
const { archives, version } = read(join(source, "release-manifest.json"));
const license = readFileSync("LICENSE", "utf8");
const consumerTools = createRequire(import.meta.url);
const compiler = consumerTools.resolve("typescript/bin/tsc");
const nodeTypes = consumerTools.resolve("@types/node/package.json");

function typecheck(directory) {
  execFileSync(
    process.execPath,
    [
      compiler,
      "--module",
      "nodenext",
      "--target",
      "es2022",
      "--strict",
      "--typeRoots",
      dirname(dirname(nodeTypes)),
      "--types",
      "node",
      "--noEmit",
      "consumer.mts",
    ],
    { cwd: directory, stdio: "inherit" },
  );
}

function checkDependencies({ dependencies = {} }, forbidden) {
  for (const [name, pkg] of Object.entries(dependencies)) {
    assert(!forbidden.includes(name), `Unexpected dependency: ${name}`);
    checkDependencies(pkg, forbidden);
  }
}

function checkConsumer(packages, example, strategy = "hoisted") {
  const cwd = mkdtempSync(join(tmpdir(), "binden-consumer-"));
  try {
    json(join(cwd, "package.json"), { private: true, type: "module" });
    npm(
      [
        "install",
        "--strict-peer-deps",
        "--no-audit",
        "--no-fund",
        `--install-strategy=${strategy}`,
        ...packages.map(({ filename }) => join(source, filename)),
      ],
      { cwd, stdio: "inherit" },
    );
    const tree = JSON.parse(npm(["ls", "--all", "--json"], { cwd }));
    checkDependencies(tree, ["pino"]);
    if (tree.dependencies.binden) {
      checkDependencies(tree.dependencies.binden, ["@binden/logger"]);
    }
    for (const { name } of packages) {
      const dir = join(cwd, "node_modules", name);
      const manifest = read(join(dir, "package.json"));
      assert.equal(manifest.version, version, name + " version");
      assert.equal(manifest.license, "MIT", name + " license identifier");
      assert.equal(
        readFileSync(join(dir, "LICENSE"), "utf8"),
        license,
        name + " license text",
      );
    }
    writeFileSync(join(cwd, "consumer.mts"), example);
    typecheck(cwd);
    execFileSync(process.execPath, ["consumer.mts"], { cwd, stdio: "inherit" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const standalone = {
  binden: `
    import { Binden, type Logger } from "binden";
    import { dummyLogger } from "binden/dist/src/logger.js";
    const logger: Logger = dummyLogger;
    new Binden({ logger });
  `,
  "@binden/logger": `
    import assert from "node:assert/strict";
    import logger, { Logger } from "@binden/logger";
    assert.ok(logger instanceof Logger);
    logger.child().info("standalone");
  `,
};

for (const [name, example] of Object.entries(standalone)) {
  const archive = archives.find((item) => item.name === name);
  for (const strategy of ["hoisted", "nested"]) {
    checkConsumer([archive], example, strategy);
  }
}

checkConsumer(
  archives,
  `
  import assert from "node:assert/strict";
  import { once } from "node:events";
  import { Binden, ct_text, type Logger as BindenLogger } from "binden";
  import { BindenResponse } from "binden/dist/src/response.js";
  import { Logger } from "@binden/logger";
  import { BodyParser } from "@binden/body";
  import { Compression } from "@binden/compression";
  import { Multipart } from "@binden/multipart";

  assert.equal(ct_text, "text/plain");
  const logger: BindenLogger = new Logger({
    write(level, message, fields) {
      console.log(level, message, fields);
    },
  });
  logger.child().info("no fields");
  const app = new Binden({ logger });
  app.use("/invalid", new Compression({ format: "gzip" }), new BodyParser());
  app.use(new BodyParser(), new Multipart(), new Compression(), (context) => {
    assert.equal(context.log, logger);
    assert.ok(context.response instanceof BindenResponse);
    const body = context.request.body;
    const data = body instanceof FormData ? Object.fromEntries(body) : body;
    assert.ok(data && typeof data === "object" && "value" in data);
    return context.json(data);
  });

  const server = app.createServer().listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port;
    const invalid = await fetch(url + "/invalid", {
      method: "POST",
      headers: { "content-type": "application/json", "accept-encoding": "gzip" },
      body: "{",
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(invalid.status, 415);
    assert.equal(invalid.headers.get("content-encoding"), null);
    assert.equal(await invalid.text(), "");
    const form = new FormData();
    form.set("value", "multipart");
    for (const [options, expected] of [
      [{ body: JSON.stringify({ value: "json" }), headers: { "content-type": "application/json" } }, "json"],
      [{ body: form }, "multipart"],
    ] as const) {
      const response = await fetch(url, { ...options, method: "POST", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { value: expected });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
`,
);
