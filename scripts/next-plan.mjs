import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import { git, json, read } from "./common.mjs";
import { rcNumber } from "./release-version.mjs";

const nextRef = "refs/heads/next";
const isSha = (value) =>
  typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);

export function nextTags(entries) {
  return entries
    .trim()
    .split("\n")
    .flatMap((entry) => {
      const [sha, ref] = entry.split("\t");
      const version = ref?.slice("refs/tags/v".length);
      const number = ref?.startsWith("refs/tags/v") ? rcNumber(version) : null;
      return isSha(sha) && number !== null ? [{ sha, version, number }] : [];
    })
    .sort((a, b) => b.number - a.number);
}

export function requireMergedPush(
  eventName,
  event,
  sha,
  parents,
  pullRequests,
) {
  const merged = pullRequests.find(
    (pr) =>
      pr.state === "closed" &&
      pr.merged_at &&
      pr.merge_commit_sha === sha &&
      pr.base?.ref === "next" &&
      pr.base?.repo?.full_name === "binden-js/binden" &&
      pr.head?.sha === parents[1],
  );
  if (
    eventName !== "push" ||
    event.ref !== nextRef ||
    event.created !== false ||
    event.deleted !== false ||
    event.forced !== false ||
    event.after !== sha ||
    parents.length !== 2 ||
    event.before !== parents[0] ||
    !merged
  ) {
    throw new Error("The next push must be a single GitHub PR merge");
  }
  return merged;
}

export function completedPrerelease(release, version) {
  return (
    release?.draft === false &&
    release.prerelease === true &&
    release.tag_name === `v${version}` &&
    release.assets?.some(
      ({ name, state, digest }) =>
        name === "CHANGELOG.md" &&
        state === "uploaded" &&
        /^sha256:[0-9a-f]{64}$/u.test(digest),
    )
  );
}

export async function planNext({ sha, base, previousSha, tags, getRelease }) {
  const latest = tags[0];
  const same = tags.filter((tag) => tag.sha === sha);
  if (same.length > 1 || (same.length && latest !== same[0]))
    throw new Error("The commit has a conflicting or superseded RC tag");

  const previous = same.length ? tags[1] : latest;
  if (previous) {
    if (
      previous.sha !== previousSha ||
      !completedPrerelease(await getRelease(previous.version), previous.version)
    ) {
      throw new Error(
        `Finish v${previous.version} on next before the next merge`,
      );
    }
  } else if (previousSha !== base) {
    throw new Error("The previous next commit has no completed RC");
  }

  const number = (previous?.number ?? -1) + 1;
  const version = `4.0.0-rc.${number}`;
  if (
    rcNumber(version) !== number ||
    (same.length && same[0].version !== version)
  )
    throw new Error("Unexpected RC sequence");

  return { version, previous: previous?.version ?? "3.0.0" };
}

export async function githubRead(path, token) {
  const url = new URL("https://api.github.com/");
  url.pathname = "/repos/binden-js/binden/" + path;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  return response.json();
}

export async function githubMerge(eventName, event, sha, parents, token) {
  let pullRequests;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await githubRead(`commits/${sha}/pulls`, token);
    if (Array.isArray(result)) {
      pullRequests = result;
      if (result.some((pr) => pr.merged_at && pr.merge_commit_sha === sha))
        break;
    }
    if (attempt < 3) await setTimeout(1000);
  }
  return requireMergedPush(eventName, event, sha, parents, pullRequests ?? []);
}

export function remoteNext() {
  return git(["ls-remote", "--exit-code", "origin", nextRef]).split("\t", 1)[0];
}

export function remoteRcTags() {
  return nextTags(
    git(["ls-remote", "--refs", "origin", "refs/tags/v4.0.0-rc.*"]),
  );
}

export function mergeParents(sha) {
  return git(["show", "-s", "--format=%P", sha]).split(" ");
}

export function rehearsalBase(
  env,
  event,
  sha,
  next,
  checkAncestor = (ancestor, head) =>
    git(["merge-base", "--is-ancestor", ancestor, head]),
) {
  const onPush = env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === nextRef;
  const pr = event.pull_request;
  if (!onPush && !isNextPR(env, event))
    throw new Error("Expected a push to next or a pull request outside main");

  const stacked = !onPush && pr.base.ref !== "next";
  if (
    sha !== (onPush ? env.GITHUB_SHA : pr.head.sha) ||
    (!stacked && next !== (onPush ? sha : pr.base.sha))
  )
    throw new Error(
      "The checkout or next base moved. Re-run against the updated branch",
    );
  if (stacked) {
    try {
      checkAncestor(next, sha);
    } catch (cause) {
      throw new Error(
        "The current next tip is not an ancestor of this PR. Update the branch before rehearsing.",
        { cause },
      );
    }
  }
  return { onPush, previousSha: onPush ? event.before : next };
}

export function isNextPR(env, event) {
  const base = event?.pull_request?.base?.ref;
  return env.GITHUB_EVENT_NAME === "pull_request" && !!base && base !== "main";
}

export async function writeNextPlan(
  event = read(process.env.GITHUB_EVENT_PATH),
) {
  const env = process.env;
  const sha = git(["rev-parse", "HEAD"]);
  const base = env.BINDEN_NEXT_BASE;
  if (
    !isSha(base) ||
    !env.GH_TOKEN ||
    env.GITHUB_REPOSITORY !== "binden-js/binden"
  )
    throw new Error("Expected the Binden next workflow and its starting SHA");
  const { onPush, previousSha } = rehearsalBase(env, event, sha, remoteNext());
  const pullRequest = onPush
    ? await githubMerge(
        env.GITHUB_EVENT_NAME,
        event,
        sha,
        mergeParents(sha),
        env.GH_TOKEN,
      )
    : event.pull_request;
  const tags = remoteRcTags();
  const { version, previous } = await planNext({
    sha,
    base,
    previousSha,
    tags,
    getRelease: (version) =>
      githubRead(`releases/tags/v${version}`, env.GH_TOKEN),
  });
  const summary =
    pullRequest.title?.trim() || git(["log", "-1", "--format=%s", sha]);
  const url = `https://github.com/binden-js/binden/compare/v${previous}...v${version}`;
  json(resolve(process.argv[2] ?? "release-plan.json"), {
    sha,
    version,
    previous,
    notes: `## [${version}](${url})\n\n${summary}\n`,
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await writeNextPlan();
