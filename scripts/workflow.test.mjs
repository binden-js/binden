import {
  deepEqual,
  equal,
  match,
  ok,
  rejects,
  throws,
} from "node:assert/strict";
import {
  ensureGitHubRelease,
  releaseBranch,
  releasePlan,
} from "./publish-release.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { matchesChannel } from "./release-channel.mjs";
import { parseAudit } from "./audit-report.mjs";
import { test } from "node:test";
import { tmpdir } from "node:os";

const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const job = (name) => workflow.split(`\n  ${name}:\n`)[1].split(/\n {2}\S/u)[0];

test("only the release job can publish, using the original package artifact", () => {
  const actions = workflow.match(/^\s*- uses:.*$/gmu);
  ok(actions.length > 10);
  for (const action of actions) {
    match(action, /uses: [\w.-]+\/[\w.-]+@[\da-f]{40} # v\d+\.\d+\.\d+$/u);
  }
  match(job("release"), /if: github\.event_name == 'workflow_dispatch'/u);
  match(
    job("release"),
    /needs: \[validate-release, lint, test, windows, macos, package, audit\]/u,
  );
  match(job("release"), /environment: release/u);
  match(
    job("release"),
    /artifact-ids: .*needs\.package\.outputs\.artifact-id/u,
  );
  match(job("release"), /needs\.package\.outputs\.plan-digest/u);
  match(job("release"), /needs\.package\.outputs\.manifest-digest/u);
  match(job("release"), /package-manager-cache: false/u);
  match(job("release"), /npm ci --ignore-scripts/u);
  match(job("package"), /contents: read/u);
  match(job("package"), /release-plan\.json/u);
  match(job("package"), /consumer-check\.mjs --tarballs/u);
  match(job("package"), /pack-check\.mjs --tarballs/u);
  equal(workflow.match(/id-token: write/gu)?.length, 2);
  match(job("pages"), /pages: write/u);
  ok(!/id-token: write/u.test(job("package")));
  ok(
    !/NODE_AUTH_TOKEN|NPM_TOKEN|recover-package:|npm audit fix/u.test(workflow),
  );
});

test("publishing accepts only manual dispatch from the matching protected branch", () => {
  for (const [channel, branch] of [
    ["next", "next"],
    ["latest", "main"],
  ]) {
    const ref = `refs/heads/${branch}`;
    equal(releaseBranch(channel, ref, "workflow_dispatch", "true"), branch);
    for (const rejected of [
      [channel, "refs/tags/v4.0.0", "workflow_dispatch", "true"],
      [channel, ref, "push", "true"],
      [channel, ref, "workflow_dispatch", "false"],
      ["other", ref, "workflow_dispatch", "true"],
      [
        channel === "latest" ? "next" : "latest",
        ref,
        "workflow_dispatch",
        "true",
      ],
    ]) {
      throws(() => releaseBranch(...rejected), /protected/u);
    }
  }
});

test("release plans bind version and notes to the channel and checked-out SHA", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "binden-workflow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const valid = {
    version: "4.0.0-rc.1",
    sha: "abc",
    channel: "next",
    notes: "Notes",
  };
  const write = (value) =>
    writeFileSync(join(dir, "release-plan.json"), JSON.stringify(value));
  write(valid);
  deepEqual(releasePlan(dir, "abc", "next"), valid);
  for (const change of [
    { version: "4.0.0" },
    { version: "4.0.0-rc.0" },
    { sha: "def" },
    { channel: "latest" },
    { notes: null },
  ]) {
    write({ ...valid, ...change });
    throws(() => releasePlan(dir, "abc", "next"), /does not match/u);
  }
  write({ ...valid, version: "4.0.0", channel: "latest" });
  equal(releasePlan(dir, "abc", "latest").version, "4.0.0");
});

test("only canonical stable and RC versions match their release channels", () => {
  for (const [version, stable, rc] of [
    ["0.0.0", true, false],
    ["4.0.0-rc.12", false, true],
    ["4.0.0-rc.01", false, false],
    ["4.0.0-rc.0", false, false],
    ["4.0.0-alpha-rc.1", false, false],
    ["4.0.0-rc.1+build", false, false],
    ["4.0.0+build", false, false],
    ["04.0.0", false, false],
    ["4.0.0\n", false, false],
    [null, false, false],
  ]) {
    equal(matchesChannel(version, "latest"), stable, String(version));
    equal(matchesChannel(version, "next"), rc, String(version));
    equal(matchesChannel(version, "beta"), false, String(version));
  }
});

for (const [channel, tag] of [
  ["next", "v4.0.0-rc.1"],
  ["latest", "v4.0.0"],
]) {
  const prerelease = channel === "next";
  const endpoint = "https://api.github.example/repos/owner/repo/releases";
  const published = { tag_name: tag, draft: false, prerelease };
  const notFound = () => new Response(null, { status: 404 });
  const check = (responses, calls, publish) =>
    ensureGitHubRelease(
      {
        api: "https://api.github.example",
        repository: "owner/repo",
        token: "fixture",
        tag,
        notes: "Original notes",
        channel,
        request: async (url, init) => {
          const { method = "GET", body, headers } = init;
          equal(headers.Authorization, "Bearer fixture");
          calls.push([method, url, body ?? null]);
          return responses.shift();
        },
      },
      publish,
    );

  test(`recovery reuses a matching ${channel} GitHub Release`, async () => {
    const calls = [];
    await check([Response.json(published)], calls, () => calls.push("publish"));
    deepEqual(calls, [["GET", `${endpoint}/tags/${tag}`, null], "publish"]);
  });

  test(`recovery creates a missing ${channel} GitHub Release after publishing`, async () => {
    const calls = [];
    const list = `${endpoint}?per_page=100&page=`;
    await check(
      [
        notFound(),
        Response.json(Array(100).fill({ tag_name: "v1.0.0" })),
        Response.json([]),
        new Response(null, { status: 201 }),
      ],
      calls,
      () => calls.push("publish"),
    );
    deepEqual(calls.slice(0, 4), [
      ["GET", `${endpoint}/tags/${tag}`, null],
      ["GET", `${list}1`, null],
      ["GET", `${list}2`, null],
      "publish",
    ]);
    const [, , , , [method, url, body]] = calls;
    equal(method, "POST");
    equal(url, endpoint);
    deepEqual(JSON.parse(body), {
      tag_name: tag,
      name: tag,
      body: "Original notes",
      prerelease,
      make_latest: prerelease ? "false" : "true",
    });
    calls.length = 0;
    await rejects(
      check([notFound(), Response.json([])], calls, () => {
        throw new Error("npm failed");
      }),
      /npm failed/u,
    );
    equal(calls.length, 2);
  });

  test(`recovery refuses invalid or inaccessible ${channel} GitHub Release metadata`, async () => {
    const draft = { ...published, draft: true };
    for (const responses of [
      [Response.json(draft)],
      [Response.json({ ...published, prerelease: !prerelease })],
      [Response.json({ ...published, tag_name: "v1.0.0" })],
      [Response.json({ tag_name: tag })],
      [Response.json(null)],
      [new Response("{")],
      [new Response(null, { status: 403 })],
      [new Response(null, { status: 503 })],
      [notFound(), Response.json([draft])],
      [notFound(), Response.json({})],
      [notFound(), new Response(null, { status: 403 })],
    ]) {
      const calls = [];
      const count = responses.length;
      await rejects(check(responses, calls, () => calls.push("publish")));
      equal(calls.length, count);
      ok(calls.every(([method]) => method === "GET"));
    }
  });
}

test("audit counts are informational and transport or schema errors fail", () => {
  const zero = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
  const report = (vulnerabilities, counts) =>
    JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities,
      metadata: { vulnerabilities: counts },
    });
  equal(parseAudit(0, report({}, zero)).metadata.vulnerabilities.total, 0);
  equal(
    parseAudit(1, report({ fixture: {} }, { ...zero, high: 1, total: 1 }))
      .metadata.vulnerabilities.high,
    1,
  );
  for (const [status, body] of [
    [1, "{}"],
    [1, report({}, zero)],
    [1, '{"error":{"code":"ENOTFOUND"}}'],
    [2, report({}, zero)],
    [0, "{"],
    [0, report({}, { ...zero, high: 1, total: 1 })],
  ]) {
    throws(() => parseAudit(status, body));
  }
});
