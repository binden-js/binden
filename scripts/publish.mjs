import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import semver from "semver";
import { git, npm, paths, read } from "./common.mjs";
import { releaseChannel } from "./release-version.mjs";
import {
  githubMerge,
  githubRead,
  mergeParents,
  planNext,
  remoteNext,
  remoteRcTags,
} from "./next-plan.mjs";

export function readRelease(
  dir,
  sha,
  verifyNames = paths.map((p) => read(join(p, "package.json")).name),
) {
  const plan = read(join(dir, "release-plan.json"));
  const manifest = read(join(dir, "release-manifest.json"));
  const { archives, version } = manifest;
  releaseChannel(version);
  if (
    manifest.sha !== sha ||
    plan.sha !== sha ||
    plan.version !== version ||
    typeof plan.notes !== "string" ||
    JSON.stringify(archives?.map((item) => item.name)) !==
      JSON.stringify(verifyNames)
  ) {
    throw new Error(
      "The release plan, archives and checked-out commit disagree",
    );
  }
  for (const item of archives) {
    const expected = `${item.name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
    if (item.filename !== expected) {
      throw new Error(`Unexpected archive name for ${item.name}`);
    }
    const integrity = `sha512-${createHash("sha512")
      .update(readFileSync(join(dir, expected)))
      .digest("base64")}`;
    if (integrity !== item.integrity) {
      throw new Error(`Invalid integrity for ${item.name}`);
    }
  }
  return { ...manifest, notes: plan.notes, previous: plan.previous };
}

const registryReadTimeout = 15_000;
const confirmationTimeout = 300_000;
const confirmationInterval = 5_000;

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export async function publishArchives(
  dir,
  release,
  {
    registry,
    beforePublish = () => {
      // Only the first publication needs to create a tag.
    },
    cli = npm,
    fetchRegistry = fetch,
    now = () => performance.now(),
    sleep = setTimeout,
  },
) {
  const { version, archives } = release;
  const channel = releaseChannel(version);

  async function state(
    name,
    timeout = registryReadTimeout,
    retryTransient = false,
  ) {
    const url = new URL(encodeURIComponent(name), registry);
    const signal = AbortSignal.timeout(timeout);
    // eslint-disable-next-line init-declarations -- Only a successful read reaches validation.
    let packument;
    try {
      const response = await fetchRegistry(url, {
        headers: { "Cache-Control": "no-cache" },
        signal,
      });
      if (!response.ok) {
        // Polling can discard many error responses. Release each response body.
        await response.body?.cancel().catch(() => {
          // Preserve the HTTP status even if cancelling the body fails.
        });
        if (response.status === 404) {
          return { existing: null, tagged: null };
        }
        if (
          retryTransient &&
          (response.status === 429 ||
            (response.status >= 500 && response.status <= 599))
        ) {
          return null;
        }
        throw new Error(
          `Registry read for ${name} returned ${response.status}`,
        );
      }
      packument = await response.json();
    } catch (error) {
      if (retryTransient && (signal.aborted || error instanceof TypeError)) {
        return null;
      }
      if (error instanceof SyntaxError) {
        throw new Error(`Invalid registry response for ${name}`, {
          cause: error,
        });
      }
      throw error;
    }
    if (
      !isRecord(packument) ||
      packument.name !== name ||
      !isRecord(packument.versions) ||
      (typeof packument["dist-tags"] !== "undefined" &&
        !isRecord(packument["dist-tags"]))
    ) {
      throw new Error(`Invalid registry response for ${name}`);
    }
    const existing = packument.versions[version];
    if (Object.hasOwn(packument.versions, version) && !isRecord(existing)) {
      throw new Error(`Invalid registry response for ${name}`);
    }
    return {
      existing: existing ?? null,
      tagged: packument["dist-tags"]?.[channel] ?? null,
    };
  }

  function hasTagConflict(tagged) {
    return (
      tagged !== null && (!semver.valid(tagged) || semver.gt(tagged, version))
    );
  }

  const states = await Promise.all(archives.map(({ name }) => state(name)));
  for (const [index, { name, integrity }] of archives.entries()) {
    const { existing, tagged } = states[index];
    if (
      hasTagConflict(tagged) ||
      (existing !== null &&
        (existing.dist?.integrity !== integrity || tagged !== version)) ||
      (existing === null && tagged === version)
    ) {
      throw new Error(`Conflicting version, archive or ${channel} for ${name}`);
    }
  }
  await beforePublish();
  for (const [index, { name, filename }] of archives.entries()) {
    if (states[index].existing === null) {
      await cli(
        [
          "publish",
          join(dir, filename),
          "--tag",
          channel,
          "--access",
          "public",
          "--registry",
          registry,
          "--ignore-scripts",
        ],
        { stdio: "inherit" },
      );
    } else {
      console.log(`Already published: ${name}@${version}`);
    }
  }
  const deadline = now() + confirmationTimeout;
  const pending = new Set(archives);
  while (pending.size && now() < deadline) {
    await Promise.all(
      [...pending].map(async (archive) => {
        const remaining = Math.floor(deadline - now());
        if (remaining < 1) {
          return;
        }
        const { name, integrity } = archive;
        const result = await state(
          name,
          Math.min(registryReadTimeout, remaining),
          true,
        );
        if (result === null) {
          return;
        }
        const { existing, tagged } = result;
        if (
          hasTagConflict(tagged) ||
          (existing !== null && existing.dist?.integrity !== integrity)
        ) {
          throw new Error(
            `Conflicting version, archive or ${channel} for ${name}`,
          );
        }
        if (tagged === version && existing !== null && now() <= deadline) {
          pending.delete(archive);
        }
      }),
    );
    const remaining = deadline - now();
    if (pending.size && remaining > 0) {
      await sleep(Math.min(confirmationInterval, remaining));
    }
  }
  if (pending.size) {
    const packages = [...pending].map(({ name }) => `${name}@${version}`);
    throw new Error(
      `Registry has not confirmed ${packages.join(", ")} within 5 minutes`,
    );
  }
}

export function publishChannel(env) {
  if (
    env.GITHUB_EVENT_NAME === "push" &&
    env.GITHUB_REF === "refs/heads/next" &&
    env.GITHUB_REF_PROTECTED === "true" &&
    env.GITHUB_REPOSITORY === "binden-js/binden" &&
    env.GITHUB_WORKFLOW_REF ===
      "binden-js/binden/.github/workflows/ci.yml@refs/heads/next" &&
    env.GITHUB_JOB === "release" &&
    env.BINDEN_RELEASE_READY === "true" &&
    env.ACTIONS_ID_TOKEN_REQUEST_URL &&
    env.ACTIONS_ID_TOKEN_REQUEST_TOKEN &&
    env.GH_TOKEN
  ) {
    return "next";
  }
  throw new Error("Publishing requires a push to protected next");
}

async function waitForAnalysis(sha, token) {
  for (let attempt = 0; attempt < 72; attempt += 1) {
    const result = await githubRead(`commits/${sha}/check-runs`, token);
    const check = result?.check_runs?.find(
      ({ name, head_sha, app }) =>
        name === "Analyze (javascript-typescript)" &&
        head_sha === sha &&
        app?.id === 15368,
    );
    if (check?.status === "completed") {
      if (check.conclusion === "success") {
        return;
      }
      throw new Error(`CodeQL analysis concluded ${check.conclusion}`);
    }
    await setTimeout(5000);
  }
  throw new Error("Timed out waiting for CodeQL analysis on next");
}

async function main() {
  const { env } = process;
  const channel = publishChannel(env);
  const sha = git(["rev-parse", "HEAD"]);
  if (sha !== env.GITHUB_SHA) {
    throw new Error("The checkout does not match the requested release");
  }
  const dir = resolve(process.argv[2] ?? "release-artifacts");
  const release = readRelease(dir, sha);
  if (releaseChannel(release.version) !== channel) {
    throw new Error("Release artifacts do not match the publish channel");
  }
  const tag = `v${release.version}`;
  const ref = `refs/tags/${tag}`;
  const event = read(env.GITHUB_EVENT_PATH);
  await githubMerge(
    env.GITHUB_EVENT_NAME,
    event,
    sha,
    mergeParents(sha),
    env.GH_TOKEN,
  );
  await waitForAnalysis(sha, env.GH_TOKEN);
  if (remoteNext() !== sha) {
    throw new Error("Publishing requires the current protected next commit");
  }
  const tags = remoteRcTags();
  const tagged = tags.find(({ version }) => version === release.version);
  const expected = await planNext({
    sha,
    base: env.BINDEN_NEXT_BASE,
    previousSha: event.before,
    tags,
    getRelease: (version) =>
      githubRead(`releases/tags/v${version}`, env.GH_TOKEN),
  });
  if (
    expected.version !== release.version ||
    expected.previous !== release.previous
  ) {
    throw new Error("Release artifacts do not match the next RC sequence");
  }
  const api = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases`;
  const headers = {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
  };
  const getRelease = (name) => fetch(`${api}/tags/${name}`, { headers });
  const existing = await getRelease(tag);
  if (existing.status !== 404 && !existing.ok) {
    throw new Error("Cannot read GitHub Release");
  }
  if (existing.ok) {
    const record = await existing.json();
    if (
      record.draft !== false ||
      record.prerelease !== true ||
      record.tag_name !== tag ||
      tagged?.sha !== sha
    ) {
      throw new Error("GitHub Release metadata conflicts with this archive");
    }
    await publishArchives(dir, release, {
      registry: "https://registry.npmjs.org/",
      cli() {
        throw new Error(
          "GitHub Release already exists but npm is missing an archive",
        );
      },
    });
    await publishChangelog(record.id);
    return;
  }
  await publishArchives(dir, release, {
    registry: "https://registry.npmjs.org/",
    beforePublish() {
      if (tagged && tagged.sha !== sha) {
        throw new Error("Release tag points to another commit");
      }
      if (!tagged) {
        git(["push", "origin", `${sha}:${ref}`]);
      }
    },
  });
  // GitHub creates the Release only after npm confirms all five archives.
  // Upload from the same artifact so a failed upload can be retried independently.
  const created = await fetch(api, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tag,
      name: tag,
      body: release.notes,
      draft: false,
      prerelease: true,
      make_latest: "false",
    }),
  });
  if (!created.ok) {
    throw new Error(`Cannot create GitHub Release: HTTP ${created.status}`);
  }
  await publishChangelog((await created.json()).id);

  async function publishChangelog(id) {
    const changelog = readFileSync(join(dir, "CHANGELOG.md"));
    const response = await fetch(`${api}/${id}/assets`, { headers });
    if (!response.ok) {
      throw new Error("Cannot read GitHub Release assets");
    }
    const current = (await response.json()).find(
      (item) => item.name === "CHANGELOG.md",
    );
    if (current) {
      const digest = `sha256:${createHash("sha256").update(changelog).digest("hex")}`;
      if (current.digest !== digest) {
        throw new Error("GitHub Release changelog conflicts with this run");
      }
      return;
    }
    const endpoint = `https://uploads.github.com/repos/${env.GITHUB_REPOSITORY}/releases/${id}/assets?name=CHANGELOG.md`;
    const upload = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Content-Type": "text/markdown" },
      body: changelog,
    });
    if (!upload.ok) {
      throw new Error(`Cannot upload changelog: HTTP ${upload.status}`);
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  await main();
}
