import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { matchesChannel } from "./release-channel.mjs";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

export function releaseBranch(channel, ref, event, protectedRef) {
  const branch =
    channel === "next" ? "next" : channel === "latest" ? "main" : null;
  if (
    branch === null ||
    ref !== `refs/heads/${branch}` ||
    event !== "workflow_dispatch" ||
    protectedRef !== "true"
  ) {
    throw new Error(
      "Dispatch next from protected next, or latest from protected main",
    );
  }
  return branch;
}

export function releasePlan(dir, head, channel) {
  const plan = JSON.parse(readFileSync(join(dir, "release-plan.json"), "utf8"));
  if (
    plan === null ||
    !matchesChannel(plan.version, channel) ||
    plan.sha !== head ||
    plan.channel !== channel ||
    typeof plan.notes !== "string"
  ) {
    throw new Error("Release plan does not match this dispatch and commit");
  }
  return plan;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

function node(...args) {
  execFileSync(process.execPath, args, { stdio: "inherit" });
}

function ensureNote(tag, channel) {
  const ref = `refs/notes/semantic-release-${tag}`;
  if (git("ls-remote", "--refs", "origin", ref) !== "") {
    git("fetch", "origin", `${ref}:${ref}`);
    const note = JSON.parse(git("notes", "--ref", ref, "show", tag));
    if (!Array.isArray(note.channels) || !note.channels.includes(channel)) {
      throw new Error(`Unexpected semantic-release channel note for ${tag}`);
    }
    return;
  }
  git(
    "-c",
    "user.name=semantic-release-bot",
    "-c",
    "user.email=semantic-release-bot@martynus.net",
    "notes",
    "--ref",
    ref,
    "add",
    "-m",
    JSON.stringify({ channels: [channel] }),
    tag,
  );
  git("push", "origin", ref);
}

async function findGitHubRelease(endpoint, headers, tag, request) {
  const existing = await request(`${endpoint}/tags/${tag}`, { headers });
  if (existing.status === 200) {
    const release = await existing.json();
    if (typeof release?.tag_name !== "string") {
      throw new Error(`Invalid GitHub Release metadata for ${tag}`);
    }
    return release;
  }
  if (existing.status !== 404) {
    throw new Error(
      `Cannot check GitHub Release ${tag}: HTTP ${existing.status}`,
    );
  }
  // The tag endpoint documents published releases. Listing with the release
  // job's credentials also finds a draft for the same tag.
  const perPage = 100;
  for (let page = 1; ; page += 1) {
    const response = await request(
      `${endpoint}?per_page=${perPage}&page=${page}`,
      { headers },
    );
    if (response.status !== 200) {
      throw new Error(
        `Cannot list GitHub Releases for ${tag}: HTTP ${response.status}`,
      );
    }
    const releases = await response.json();
    if (
      !Array.isArray(releases) ||
      releases.some((release) => typeof release?.tag_name !== "string")
    ) {
      throw new Error(`Invalid GitHub release list for ${tag}`);
    }
    const match = releases.find((release) => release.tag_name === tag);
    if (typeof match !== "undefined" || releases.length < perPage) {
      return match ?? null;
    }
  }
}

export async function ensureGitHubRelease(
  { api, repository, token, tag, notes, channel, request = fetch },
  publish,
) {
  const endpoint = `${api}/repos/${repository}/releases`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
  };
  const prerelease = channel === "next";
  const existing = await findGitHubRelease(endpoint, headers, tag, request);
  if (
    existing !== null &&
    (existing.tag_name !== tag ||
      existing.draft !== false ||
      existing.prerelease !== prerelease)
  ) {
    throw new Error(`Unexpected GitHub Release metadata for ${tag}`);
  }
  await publish();
  if (existing !== null) {
    return;
  }
  const created = await request(endpoint, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tag,
      name: tag,
      body: notes,
      prerelease,
      make_latest: prerelease ? "false" : "true",
    }),
  });
  if (!created.ok) {
    throw new Error(
      `Cannot create GitHub Release ${tag}: HTTP ${created.status}`,
    );
  }
}

async function main() {
  const { env } = process;
  const { RELEASE_CHANNEL: channel } = env;
  releaseBranch(
    channel,
    env.GITHUB_REF,
    env.GITHUB_EVENT_NAME,
    env.GITHUB_REF_PROTECTED,
  );
  if (process.argv[2] === "--check-context") {
    return;
  }
  if (
    env.GITHUB_REPOSITORY !== "binden-js/binden" ||
    env.GITHUB_WORKFLOW_REF !==
      `${env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@${env.GITHUB_REF}` ||
    env.GITHUB_JOB !== "release" ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ||
    !env.GITHUB_TOKEN
  ) {
    throw new Error("Publishing requires the protected release job with OIDC");
  }
  const head = git("rev-parse", "HEAD");
  if (head !== env.GITHUB_SHA) {
    throw new Error("Checkout does not match the dispatched commit");
  }
  if (!env.RELEASE_DIR) {
    throw new Error("Release archives are required");
  }
  const { version, notes } = releasePlan(env.RELEASE_DIR, head, channel);
  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  git("fetch", "--tags", "origin");
  await ensureGitHubRelease(
    {
      api: env.GITHUB_API_URL,
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
      tag,
      notes,
      channel,
    },
    () => {
      if (git("ls-remote", "--refs", "origin", ref) === "") {
        node("node_modules/semantic-release/bin/semantic-release.js");
        if (git("ls-remote", "--refs", "origin", ref) === "") {
          throw new Error(`Semantic-release did not create ${tag}`);
        }
      } else {
        if (git("rev-parse", `${ref}^{commit}`) !== head) {
          throw new Error(
            `Existing ${tag} does not identify the dispatched commit`,
          );
        }
        node("scripts/release.mjs", "version", version);
        node(
          "scripts/release.mjs",
          "publish",
          env.RELEASE_DIR,
          "--skip-existing",
        );
        ensureNote(tag, channel === "next" ? "next" : null);
      }
    },
  );
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  await main();
}
