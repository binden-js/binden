import { deepEqual, equal, rejects } from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { publishArchives } from "./publish.mjs";

const version = "4.0.0-rc.1";
const previous = "4.0.0-rc.0";
const archives = [
  "@binden/logger",
  "binden",
  "@binden/body",
  "@binden/compression",
  "@binden/multipart",
].map((name, index) => ({
  name,
  filename: `${name.replace(/^@/u, "").replace("/", "-")}.tgz`,
  integrity: `sha512-fixture-${index}`,
}));

function fixture(readPublished) {
  const registry = "http://127.0.0.1/";
  const dir = join("fixtures", "release");
  const writes = [];
  const reads = [];
  const waits = [];
  let time = 0;
  let beforePublishCalls = 0;

  const publish = () =>
    publishArchives(
      dir,
      { version, archives },
      {
        registry,
        beforePublish() {
          beforePublishCalls += 1;
          equal(writes.length, 0);
          deepEqual(
            reads.map(({ name }) => name),
            archives.map(({ name }) => name),
          );
        },
        cli(args) {
          const archive = archives[writes.length];
          deepEqual(args, [
            "publish",
            join(dir, archive.filename),
            "--tag",
            "next",
            "--access",
            "public",
            "--registry",
            registry,
            "--ignore-scripts",
          ]);
          writes.push(archive.name);
        },
        fetchRegistry(url, { signal }) {
          equal(url.origin, "http://127.0.0.1");
          const name = decodeURIComponent(url.pathname.slice(1));
          reads.push({ name, time });
          if (!writes.length) {
            return packument(name);
          }
          equal(writes.length, archives.length);
          const archive = archives.find((item) => item.name === name);
          return readPublished(archive, time, signal);
        },
        now: () => time,
        sleep(delay) {
          waits.push(delay);
          time += delay;
        },
      },
    );

  return {
    publish,
    reads,
    writes,
    waits,
    beforePublishCalls: () => beforePublishCalls,
  };
}

function packument(name, integrity, next = previous) {
  return Response.json({
    name,
    versions:
      integrity === undefined ? {} : { [version]: { dist: { integrity } } },
    "dist-tags": { next },
  });
}

test("confirmation waits for a delayed npm version and tag without republishing", async () => {
  const [delayed] = archives;
  const { publish, reads, writes, waits, beforePublishCalls } = fixture(
    ({ name, integrity }, time) => {
      if (name !== delayed.name) {
        return packument(name, integrity, version);
      }
      if (time === 0) {
        return new Response(null, { status: 429 });
      }
      if (time === 5_000) {
        return new Response(null, { status: 503 });
      }
      if (time === 10_000) {
        throw new TypeError("fetch failed");
      }
      if (time < 115_000) {
        return packument(name);
      }
      if (time === 115_000) {
        return packument(name, integrity);
      }
      return packument(name, integrity, version);
    },
  );

  await publish();

  equal(beforePublishCalls(), 1);
  deepEqual(
    writes,
    archives.map(({ name }) => name),
  );
  deepEqual(
    reads.slice(archives.length, archives.length * 2),
    archives.map(({ name }) => ({ name, time: 0 })),
  );
  deepEqual(
    reads.slice(archives.length * 2),
    Array.from({ length: 24 }, (_, index) => ({
      name: delayed.name,
      time: (index + 1) * 5_000,
    })),
  );
  deepEqual(waits, Array(24).fill(5_000));
});

test("the shared confirmation deadline reports all pending packages", async () => {
  const pending = [archives[0].name, archives[4].name];
  const { publish, reads, writes, waits } = fixture(({ name, integrity }) =>
    pending.includes(name)
      ? packument(name)
      : packument(name, integrity, version),
  );

  const missing = pending.map((name) => `${name}@${version}`).join(", ");
  await rejects(publish(), {
    message: `Registry has not confirmed ${missing} within 5 minutes`,
  });
  deepEqual(
    writes,
    archives.map(({ name }) => name),
  );
  deepEqual(
    reads.slice(-2),
    pending.map((name) => ({ name, time: 295_000 })),
  );
  equal(
    waits.reduce((sum, delay) => sum + delay, 0),
    300_000,
  );
});

test("confirmation immediately rejects conflicts and invalid registry metadata", async () => {
  for (const [read, message] of [
    [({ name }) => packument(name, "sha512-other", version), /Conflicting/u],
    [
      ({ name, integrity }) => packument(name, integrity, "4.0.0-rc.2"),
      /Conflicting/u,
    ],
    [() => Response.json(null), /Invalid registry response/u],
    [() => new Response("{"), /Invalid registry response/u],
    [() => new Response(null, { status: 403 }), /returned 403/u],
  ]) {
    const { publish, writes, waits } = fixture((archive) =>
      archive === archives[0]
        ? read(archive)
        : packument(archive.name, archive.integrity, version),
    );

    await rejects(publish(), message);
    deepEqual(
      writes,
      archives.map(({ name }) => name),
    );
    deepEqual(waits, []);
  }
});

test("registry timeouts retry and the final read uses the remaining budget", async (t) => {
  const timeouts = [];
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const reason = new DOMException("timed out", "TimeoutError");
  t.mock.method(AbortSignal, "timeout", (delay) => {
    timeouts.push(delay);
    return delay === 5_000 ? AbortSignal.abort(reason) : nativeTimeout(delay);
  });
  const { publish, waits } = fixture(({ name, integrity }, time, signal) => {
    if (name !== archives[0].name) {
      return packument(name, integrity, version);
    }
    if (time === 295_000) {
      signal.throwIfAborted();
    }
    return packument(name);
  });

  await rejects(publish(), /Registry has not confirmed @binden\/logger/u);
  deepEqual(timeouts.slice(-4), [15_000, 15_000, 10_000, 5_000]);
  equal(
    waits.reduce((sum, delay) => sum + delay, 0),
    300_000,
  );
});
