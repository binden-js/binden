import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { prepare } from "../src/builds.mjs";
import {
  analyze,
  compare,
  evaluate,
  control,
  budgets,
} from "../src/statistics.mjs";
import { recordRun, replay } from "../src/report.mjs";
import { revisions } from "../src/revisions.mjs";
import { scenarios } from "../src/scenarios.mjs";

const rows = (after = 100, n = 6) =>
  Array.from({ length: n }, () => ({
    before: { cpu: 20, rps: 100 },
    after: { cpu: 20, rps: after },
  }));
test("use median of paired ratios, including stable boundaries", async () => {
  const data = rows(90);
  data[0].before.rps = data[1].before.rps = data[2].before.rps = 200;
  assert.equal(analyze(data, "http").rate.delta, -32.5);
  assert.equal(analyze(rows(95), "http").rate.status, "Watch");
  const split = rows(95);
  split[2].after.rps = split[3].after.rps = 111;
  assert.equal(analyze(split, "http").rate.status, "Inconclusive");
  const cpu = rows();
  for (const r of cpu) r.after.cpu = 21;
  assert.equal(analyze(cpu, "http").cpu.status, "Watch");
  for (const limit of [3, 5]) {
    const stable = async (...rates) =>
      compare(async () => rows(rates.shift(), 10), "http", false, limit);
    assert.equal((await stable(100 - limit)).result.gate, "Pass");
    const bad = await stable(99 - limit, 99 - limit);
    assert.equal(bad.samples.length, 2);
    assert.equal(bad.result.gate, "Fail");
    assert.equal((await stable(99 - limit, 100)).result.gate, "Inconclusive");
  }
  assert.deepEqual(
    scenarios
      .filter((s) => s.id in budgets)
      .map((s) => s.id)
      .sort(),
    Object.keys(budgets).sort(),
  );
  assert.equal(scenarios.length, 31);
  for (const { id, extended } of scenarios)
    if (id in budgets) assert.ok(!extended);
});
test("only confirmed 2 vs 4 worker gains above five percent mark a client limit", async () => {
  const mixed = evaluate({
    kind: "http",
    samples: [rows()],
    controls: { before: [rows(110), rows(112)], after: [rows(111), rows()] },
  });
  assert.equal(mixed.rate.status, "Client limited");
  const absolute = evaluate({
    kind: "http",
    samples: [rows().map(({ after }) => ({ after }))],
    controls: { after: [rows(110), rows(112)] },
  });
  assert.equal(absolute.controls.after.limited, true);
  for (const [gains, expected] of [
    [[105], "Regression"],
    [[106, 100], "Inconclusive"],
    [[108, 109], "Client limited"],
  ]) {
    const controls = { after: await control(async () => rows(gains.shift())) };
    const result = evaluate({
      kind: "http",
      samples: [rows(90, 10), rows(90, 10)],
      limit: 5,
      controls,
    });
    assert.equal(result.rate.status, expected);
    if (expected !== "Regression") assert.equal(result.gate, "Inconclusive");
    assert.equal(gains.length, 0);
  }
});

const a = "a".repeat(40),
  b = "b".repeat(40),
  c = "c".repeat(40);
test("CI matches PR parents, stacked bases and push revisions", () => {
  for (const ref of [
    "main",
    "next",
    "feature/example",
    "fix/parent",
    "development",
  ]) {
    const data = { pull_request: { base: { ref, sha: a }, head: { sha: b } } };
    const pr = revisions("pull_request", data, c, [a, b]);
    assert.equal(pr.base, a);
    assert.equal(pr.head, c);
    assert.equal(pr.prHead, b);
    assert.throws(() => revisions("pull_request", data, c, [b, a]), /parents/);
  }
  for (const ref of ["refs/heads/next", "refs/heads/main"]) {
    const data = { ref, before: a, after: b };
    const push = revisions("push", data, b, []);
    assert.equal(push.base, a);
    assert.equal(push.head, b);
    assert.throws(() => revisions("push", data, c, []), /mismatch/);
    assert.throws(() =>
      revisions("push", { ...data, ref: "refs/heads/feature/example" }, b, []),
    );
  }
});

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "binden-report-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}
const environment = () => ({
  method: "node:http/v2",
  builds: [],
  requested: { base: a, head: b },
  settings: { rounds: 6, load: { workers: 2, connections: 32, pipelining: 1 } },
});
test("a failed manual setup overwrites a previous report before versions are available", async (t) => {
  const dir = temporary(t);
  const env = { ...environment(), frameworks: true };
  await assert.rejects(
    recordRun(dir, env, async () => {
      throw new Error("install failed");
    }),
    /install failed/,
  );
  assert.match(replay(dir), /setup.*install failed/);
});
test("report keeps earlier samples on failure, replaces stale output and replays from raw pairs", async (t) => {
  const dir = temporary(t);
  writeFileSync(join(dir, "report.md"), "stale");
  const env = environment();
  const data = async () =>
    Array.from({ length: 6 }, () => ({
      before: { ns: 100, ops: 10 },
      after: { ns: 100, ops: 10 },
    }));
  await assert.rejects(
    recordRun(dir, env, async (step) => {
      assert.doesNotMatch(
        readFileSync(join(dir, "report.md"), "utf8"),
        /stale/,
      );
      await step("first", async () => ({
        id: "first",
        kind: "micro",
        ...(await compare(data, "micro")),
      }));
      await step("last", async () => {
        throw new Error("bad body");
      });
    }),
    /bad body/,
  );
  assert.equal(env.state, "failed");
  assert.equal(env.failure.stage, "last");
  const markdown = readFileSync(join(dir, "report.md"), "utf8");
  assert.match(markdown, /first/);
  assert.match(markdown, /last.*bad body/);
  writeFileSync(join(dir, "results.json"), "[]");
  assert.equal(replay(dir), markdown);
});
test("missing base keeps both requested revisions, never silently compares HEAD", async (t) => {
  const dir = temporary(t),
    env = environment();
  await recordRun(dir, env, async () => {
    const { unavailable, clean } = prepare(a, b);
    try {
      env.unavailable = unavailable;
    } finally {
      clean();
    }
  });
  assert.equal(env.state, "unavailable");
  for (const s of [a, b, "Base commit is unavailable"])
    assert.ok(replay(dir).includes(s));
});
