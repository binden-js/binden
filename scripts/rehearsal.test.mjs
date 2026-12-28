import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { deepEqual, rejects } from "node:assert/strict";
import { publishArchives, readRelease } from "./publish.mjs";
import { read } from "./common.mjs";
import { releaseChannel } from "./release-version.mjs";

function fetchNpmRegistry(pathname, fetcher = fetch) {
  const upstream = new URL("https://registry.npmjs.org/");
  upstream.pathname = pathname;
  return fetcher(upstream, {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
}

test("rehearsal registry pins upstream requests to npm without redirects", async () => {
  const paths = ["/pino", "/%40types%2Fnode", "/@types/node/-/node-24.0.0.tgz"];
  const response = new Response();
  const requests = [];
  const fetcher = (url, { redirect, signal }) => {
    requests.push({
      origin: url.origin,
      pathname: url.pathname,
      redirect,
      active: signal instanceof AbortSignal && !signal.aborted,
    });
    return Promise.resolve(response);
  };
  for (const pathname of paths) {
    deepEqual(await fetchNpmRegistry(pathname, fetcher), response);
  }
  deepEqual(
    requests,
    paths.map((pathname) => ({
      origin: "https://registry.npmjs.org",
      pathname,
      redirect: "error",
      active: true,
    })),
  );
});

const directory = process.env.BINDEN_RELEASE_ARTIFACTS;
test(
  "lockstep publication, conflict preflight and recovery via npm CLI",
  {
    skip: directory ? false : "set BINDEN_RELEASE_ARTIFACTS to CI pack output",
    timeout: 120_000,
  },
  async (t) => {
    const dir = resolve(directory);
    const first = readRelease(dir, read(join(dir, "release-plan.json")).sha);
    const temporary = mkdtempSync(join(tmpdir(), "binden-registry-"));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const channel = releaseChannel(first.version);
    const names = first.archives.map(({ name }) => name);
    const stable = ["2.0.3", "2.0.4", "2.0.1", "3.0.0", "2.0.3"];
    const data = new Map(
      names.map((name, index) => [
        name,
        {
          name,
          versions: { [stable[index]]: { name, version: stable[index] } },
          "dist-tags": { latest: stable[index] },
        },
      ]),
    );
    const checkStable = () => {
      if (channel === "next") {
        deepEqual(
          names.map((name) => data.get(name)["dist-tags"].latest),
          stable,
        );
      }
    };
    const tarballs = new Map();
    const writes = [];
    let failName = names.at(2);
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const registry = `http://127.0.0.1:${server.address().port}/`;
    server.on("request", async (req, res) => {
      try {
        const url = new URL(req.url, "http://127.0.0.1");
        const key = decodeURIComponent(url.pathname.slice(1));
        if (req.method === "PUT") {
          const chunks = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const input = JSON.parse(Buffer.concat(chunks));
          const [version] = Object.keys(input.versions);
          writes.push(key);
          if (failName === key) {
            failName = null;
            return reply(500, { error: "injected publication interruption" });
          }
          const stored = data.get(key) ?? {
            name: key,
            versions: {},
            "dist-tags": {},
          };
          if (stored.versions[version]) {
            return reply(409, { error: "already published" });
          }
          Object.assign(stored.versions, input.versions);
          Object.assign(stored["dist-tags"], input["dist-tags"]);
          const { _attachments: attachments } = input;
          for (const [file, encoded] of Object.entries(attachments)) {
            const path = `${key}/-/${file}`;
            tarballs.set(path, Buffer.from(encoded.data, "base64"));
            stored.versions[version].dist.tarball = `${registry}${path}`;
          }
          data.set(key, stored);
          return reply(201, { ok: true });
        }
        if (tarballs.has(key)) {
          res.setHeader("Content-Type", "application/octet-stream");
          return res.end(tarballs.get(key));
        }
        if (data.has(key)) {
          return reply(200, data.get(key));
        }
        if (key !== "binden" && !key.startsWith("@binden/")) {
          const isTarball = key.endsWith(".tgz");
          const upstream = await fetchNpmRegistry(
            isTarball ? url.pathname : `/${encodeURIComponent(key)}`,
          );
          if (isTarball) {
            res.writeHead(upstream.status, {
              "Content-Type": "application/octet-stream",
            });
            return res.end(Buffer.from(await upstream.arrayBuffer()));
          }
          return reply(upstream.status, await upstream.json());
        }
        return reply(404, { error: "not found" });
        function reply(status, body) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(body));
        }
      } catch {
        return res.writeHead(500).end();
      }
    });
    t.after(
      () =>
        new Promise((done) => {
          server.closeAllConnections();
          server.close(done);
        }),
    );
    const userconfig = join(temporary, ".npmrc");
    writeFileSync(
      userconfig,
      `//127.0.0.1:${server.address().port}/:_authToken=local-fixture\n`,
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/^npm_config_|TOKEN|^CI$|^GITHUB_|^ACTIONS_/iu.test(name),
      ),
    );
    const cli = (args) =>
      new Promise((done, fail) => {
        const child = spawn(
          process.execPath,
          [
            process.env.npm_execpath,
            ...args,
            "--userconfig",
            userconfig,
            "--registry",
            registry,
            "--fetch-retries=0",
          ],
          {
            cwd: temporary,
            env: { ...env, npm_config_cache: join(temporary, "cache") },
            stdio: "inherit",
          },
        );
        child.once("error", fail);
        child.once("exit", (status) =>
          status === 0 ? done() : fail(new Error(`npm exited ${status}`)),
        );
      });
    const options = { registry, cli };
    await rejects(publishArchives(dir, first, options), /npm exited/u);
    deepEqual(
      names.filter((name) => data.get(name).versions[first.version]),
      names.slice(0, 2),
    );
    checkStable();
    await publishArchives(dir, first, options);
    deepEqual(writes, [...names.slice(0, 3), ...names.slice(2)]);
    for (const name of names) {
      deepEqual(data.get(name)["dist-tags"][channel], first.version);
    }
    checkStable();
    const writesBefore = writes.length;
    const existing = data.get(names[0]).versions[first.version];
    const oldIntegrity = existing.dist.integrity;
    existing.dist.integrity = "sha512-other";
    await rejects(publishArchives(dir, first, options), /Conflicting/u);
    existing.dist.integrity = oldIntegrity;
    data.get(names[0])["dist-tags"][channel] =
      channel === "next" ? "4.0.0-rc.100" : "9.0.0";
    await rejects(publishArchives(dir, first, options), /Conflicting/u);
    data.get(names[0])["dist-tags"][channel] = first.version;
    deepEqual(writes.length, writesBefore);

    writeFileSync(
      join(temporary, "package.json"),
      '{"private":true,"type":"module"}\n',
    );
    await cli([
      "install",
      "--no-audit",
      "--no-fund",
      "--strict-peer-deps",
      `binden@${first.version}`,
    ]);
    const smoke = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import {Binden} from 'binden'; new Binden();",
      ],
      { cwd: temporary, stdio: "inherit" },
    );
    const [status] = await once(smoke, "exit");
    deepEqual(status, 0);

    if (process.env.BINDEN_PATCH_ARTIFACTS) {
      const patch = resolve(process.env.BINDEN_PATCH_ARTIFACTS);
      const next = readRelease(
        patch,
        read(join(patch, "release-plan.json")).sha,
      );
      deepEqual(next.version, channel === "next" ? "4.0.0-rc.1" : "4.0.1");
      await publishArchives(patch, next, options);
      for (const name of names) {
        deepEqual(data.get(name)["dist-tags"][channel], next.version);
      }
      checkStable();
      const writesAfterPatch = writes.length;
      await rejects(publishArchives(dir, first, options), /Conflicting/u);
      deepEqual(writes.length, writesAfterPatch);
    }
  },
);
