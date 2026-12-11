import { deepEqual, equal, rejects, throws } from "node:assert/strict";
import { test } from "node:test";
import { nextTags, planNext, requireMergedPush } from "./next-plan.mjs";
import { publishChannel } from "./publish.mjs";
import { internalRange, releaseChannel } from "./release-version.mjs";

const base = "a".repeat(40);
const first = "b".repeat(40);
const second = "c".repeat(40);
const head = "d".repeat(40);
const ref = "refs/heads/next";
const tags = (entries) =>
  nextTags(
    entries
      .map(([sha, number]) => `${sha}\trefs/tags/v4.0.0-rc.${number}`)
      .join("\n"),
  );
const release = (version) => ({
  draft: false,
  prerelease: true,
  tag_name: "v" + version,
  assets: [
    {
      name: "CHANGELOG.md",
      state: "uploaded",
      digest: "sha256:" + base + "f".repeat(24),
    },
  ],
});
const completed = async (version) => release(version);

test("next allocates rc.0, increments a completed RC, and reuses the same tag on retry", async () => {
  deepEqual(
    await planNext({
      sha: first,
      base,
      previousSha: base,
      tags: [],
      getRelease: completed,
    }),
    { version: "4.0.0-rc.0", previous: "3.0.0" },
  );
  const input = {
    sha: second,
    base,
    previousSha: first,
    tags: tags([[first, 0]]),
    getRelease: completed,
  };
  const expected = { version: "4.0.0-rc.1", previous: "4.0.0-rc.0" };
  deepEqual(await planNext(input), expected);
  deepEqual(
    await planNext({
      ...input,
      tags: tags([
        [first, 0],
        [second, 1],
      ]),
    }),
    expected,
  );

  const later = tags([
    [first, 9],
    [second, 10],
  ]);
  deepEqual(
    later.map(({ number }) => number),
    [10, 9],
  );
  deepEqual(await planNext({ ...input, tags: later }), {
    version: "4.0.0-rc.10",
    previous: "4.0.0-rc.9",
  });
});

test("next blocks missing and incomplete predecessors, conflicting tags and stale retries", async () => {
  const input = {
    sha: second,
    base,
    previousSha: first,
    tags: tags([[first, 0]]),
    getRelease: completed,
  };
  await rejects(planNext({ ...input, tags: [] }), /no completed RC/u);
  for (const record of [
    null,
    { ...release("4.0.0-rc.0"), draft: true },
    { ...release("4.0.0-rc.0"), prerelease: false },
    { ...release("4.0.0-rc.0"), assets: [] },
  ]) {
    await rejects(
      planNext({ ...input, getRelease: async () => record }),
      /Finish v4/u,
    );
  }
  await rejects(
    planNext({
      ...input,
      tags: tags([
        [first, 0],
        [head, 1],
      ]),
    }),
    /Finish v4/u,
  );
  await rejects(
    planNext({
      ...input,
      sha: first,
      tags: tags([
        [first, 0],
        [second, 1],
      ]),
    }),
    /superseded/u,
  );
});

test("a release push must match the merged PR, both parents, and the next ref", () => {
  const event = {
    ref,
    created: false,
    deleted: false,
    forced: false,
    before: base,
    after: first,
  };
  const pr = {
    state: "closed",
    title: "metadata: license all Binden packages under MIT",
    merged_at: "2026-12-11T00:00:00Z",
    merge_commit_sha: first,
    base: { ref: "next", repo: { full_name: "binden-js/binden" } },
    head: { sha: head },
  };
  equal(requireMergedPush("push", event, first, [base, head], [pr]), pr);
  for (const kind of ["pull_request", "workflow_dispatch"]) {
    throws(
      () => requireMergedPush(kind, event, first, [base, head], [pr]),
      /single GitHub PR merge/u,
    );
  }
  for (const changed of [
    { ref: "refs/heads/main" },
    { forced: true },
    { before: head },
  ]) {
    throws(
      () =>
        requireMergedPush(
          "push",
          { ...event, ...changed },
          first,
          [base, head],
          [pr],
        ),
      /single GitHub PR merge/u,
    );
  }
  throws(
    () =>
      requireMergedPush(
        "push",
        event,
        first,
        [base, head],
        [{ ...pr, merged_at: null }],
      ),
    /single GitHub PR merge/u,
  );
  throws(
    () => requireMergedPush("push", event, first, [base], []),
    /single GitHub PR merge/u,
  );
});

test("publish credentials are confined to the next push workflow", () => {
  const env = {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: ref,
    GITHUB_REF_PROTECTED: "true",
    GITHUB_REPOSITORY: "binden-js/binden",
    GITHUB_WORKFLOW_REF:
      "binden-js/binden/.github/workflows/ci.yml@refs/heads/next",
    GITHUB_JOB: "release",
    BINDEN_RELEASE_READY: "true",
    GH_TOKEN: "fixture",
    ACTIONS_ID_TOKEN_REQUEST_URL: "fixture",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
  };
  equal(publishChannel(env), "next");
  for (const changed of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF_PROTECTED: "false" },
    { BINDEN_RELEASE_READY: "false" },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
    { GITHUB_JOB: "package" },
    {
      GITHUB_WORKFLOW_REF:
        "binden-js/binden/.github/workflows/ci.yml@refs/heads/main",
    },
  ]) {
    throws(() => publishChannel({ ...env, ...changed }), /protected next/u);
  }
  equal(releaseChannel("4.0.0-rc.10"), "next");
  equal(internalRange("4.0.0-rc.10"), "4.0.0-rc.10");
  equal(internalRange("4.0.0"), "^4.0.0");
  for (const invalid of [
    "4.0.0-rc.01",
    "4.0.0-rc0",
    "5.0.0-rc.0",
    "v4.0.0-rc.0",
    "4.0.0-rc.0+build",
  ]) {
    throws(() => releaseChannel(invalid), /release version/u);
  }
});
