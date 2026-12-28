import { deepEqual, equal, rejects, throws } from "node:assert/strict";
import { test } from "node:test";
import {
  isNextPR,
  nextTags,
  planNext,
  rehearsalBase,
  requireMergedPush,
} from "./next-plan.mjs";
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
  tag_name: `v${version}`,
  assets: [
    {
      name: "CHANGELOG.md",
      state: "uploaded",
      digest: `sha256:${base}${"f".repeat(24)}`,
    },
  ],
});
const completed = (version) => Promise.resolve(release(version));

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
      planNext({ ...input, getRelease: () => Promise.resolve(record) }),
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

const prEnv = { GITHUB_EVENT_NAME: "pull_request" };
const pr = (branch, sha) => ({
  pull_request: { base: { ref: branch, sha }, head: { sha: head } },
});

test("stacked PRs reject missing and moved parent branches before checking ancestry", () => {
  const event = pr("feature/example", base);
  const check = () => {
    throw new Error("Unexpected ancestry check");
  };
  const rehearse = (parent) =>
    rehearsalBase(prEnv, event, head, { next: first, parent }, check);
  throws(() => rehearse(), /feature\/example.*missing/u);
  throws(() => rehearse(second), /feature\/example.*moved/u);
});

test("stacked PRs must include both remote tips", () => {
  const event = pr("feature/example", base);
  const rehearse = (missing) =>
    rehearsalBase(
      prEnv,
      event,
      head,
      { next: first, parent: base },
      (sha, commit) => {
        equal(commit, head);
        if (sha === missing) {
          throw Object.assign(new Error("not an ancestor"), { status: 1 });
        }
      },
    );
  throws(() => rehearse(base), /feature\/example.*not an ancestor/u);
  throws(() => rehearse(first), /next.*not an ancestor/u);
});

test("stacked PRs preserve Git failures other than a negative ancestry result", () => {
  const event = pr("feature/example", base);
  const refs = { next: first, parent: base };
  for (const status of [128, undefined]) {
    const failure = Object.assign(new Error("git failed"), { status });
    throws(
      () =>
        rehearsalBase(prEnv, event, head, refs, () => {
          throw failure;
        }),
      (error) => error === failure,
    );
  }
});

test("direct and stacked PRs rehearse against the current completed next RC", async () => {
  const direct = pr("next", first);
  const stacked = pr("feature/example", base);
  const rehearse = (event, next, checkout = head) =>
    rehearsalBase(prEnv, event, checkout, { next, parent: base }, () => {
      // Both tips are ancestors of the checkout.
    });
  const expected = { onPush: false, previousSha: first };
  equal(isNextPR({}, undefined), false);
  equal(isNextPR({ GITHUB_EVENT_NAME: "push" }, stacked), false);
  equal(isNextPR(prEnv, pr("main", first)), false);
  equal(isNextPR(prEnv, direct), true);
  deepEqual(rehearse(direct, first), expected);
  for (const branch of ["feature/example", "fix/parent", "development"]) {
    const event = pr(branch, base);
    equal(isNextPR(prEnv, event), true);
    deepEqual(rehearse(event, first), expected);
  }
  throws(() => rehearse(pr("main", first), first), /Expected a push/u);
  throws(() => rehearse(direct, second), /base moved/u);
  throws(() => rehearse(stacked, first, base), /checkout/u);
  const plan = (next, number) =>
    planNext({
      ...rehearse(stacked, next),
      sha: head,
      base,
      tags: tags([[next, number]]),
      getRelease: completed,
    });
  equal((await plan(first, 7)).version, "4.0.0-rc.8");
  equal((await plan(second, 8)).version, "4.0.0-rc.9");
});

test("only a push to the current next tip uses the previous push SHA", () => {
  const env = { GITHUB_EVENT_NAME: "push", GITHUB_REF: ref, GITHUB_SHA: head };
  const event = { before: first };
  deepEqual(rehearsalBase(env, event, head, { next: head }), {
    onPush: true,
    previousSha: first,
  });
  throws(
    () => rehearsalBase(env, event, head, { next: second }),
    /base moved/u,
  );
  throws(
    () =>
      rehearsalBase({ ...env, GITHUB_REF: "refs/heads/main" }, event, head, {
        next: head,
      }),
    /Expected a push/u,
  );
});
