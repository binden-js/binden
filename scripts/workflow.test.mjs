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

test("a retry restores the GitHub Release with the original notes only after a 404", async () => {
  for (const [channel, version] of [
    ["next", "4.0.0-rc.1"],
    ["latest", "4.0.0"],
  ]) {
    for (const status of [200, 404, 403, 503]) {
      const calls = [];
      const options = {
        api: "https://api.github.example",
        repository: "owner/repo",
        token: "fixture",
        tag: `v${version}`,
        notes: "Original notes",
        channel,
        request: async (url, init) => {
          calls.push([url, init]);
          return new Response(null, {
            status: calls.length === 1 ? status : 201,
          });
        },
      };
      if (status === 403 || status === 503) {
        await rejects(ensureGitHubRelease(options), /Cannot check/u);
      } else {
        await ensureGitHubRelease(options);
      }
      equal(calls.length, status === 404 ? 2 : 1);
      if (status === 404) {
        deepEqual(JSON.parse(calls[1][1].body), {
          tag_name: `v${version}`,
          name: `v${version}`,
          body: "Original notes",
          prerelease: channel === "next",
          make_latest: channel === "next" ? "false" : "true",
        });
      }
    }
  }
});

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
