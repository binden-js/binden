import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import semver from "semver";
import { git, npm, paths, read } from "./common.mjs";

export function readRelease(
  dir,
  sha,
  verifyNames = paths.map((p) => read(join(p, "package.json")).name),
) {
  const plan = read(join(dir, "release-plan.json"));
  const manifest = read(join(dir, "release-manifest.json"));
  const { archives, version } = manifest;
  if (
    manifest.sha !== sha ||
    plan.sha !== sha ||
    plan.version !== version ||
    typeof plan.notes !== "string" ||
    semver.valid(version) !== version ||
    semver.prerelease(version) ||
    JSON.stringify(archives?.map((item) => item.name)) !==
      JSON.stringify(verifyNames)
  ) {
    throw new Error(
      "The release plan, archives and checked-out commit disagree",
    );
  }
  for (const item of archives) {
    const expected = `${item.name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
    if (item.filename !== expected)
      throw new Error(`Unexpected archive name for ${item.name}`);
    const integrity = `sha512-${createHash("sha512")
      .update(readFileSync(join(dir, expected)))
      .digest("base64")}`;
    if (integrity !== item.integrity)
      throw new Error(`Invalid integrity for ${item.name}`);
  }
  return { ...manifest, notes: plan.notes };
}

export async function publishArchives(
  dir,
  release,
  { registry, beforePublish = () => {}, cli = npm },
) {
  const { version, archives } = release;
  async function state(name) {
    const response = await fetch(new URL(encodeURIComponent(name), registry), {
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return { existing: null, latest: null };
    if (!response.ok)
      throw new Error(`Registry read for ${name} returned ${response.status}`);
    const packument = await response.json();
    if (
      packument.name !== name ||
      !packument.versions ||
      typeof packument.versions !== "object" ||
      Array.isArray(packument.versions)
    ) {
      throw new Error(`Invalid registry response for ${name}`);
    }
    return {
      existing: packument.versions[version] ?? null,
      latest: packument["dist-tags"]?.latest ?? null,
    };
  }
  const states = await Promise.all(archives.map(({ name }) => state(name)));
  for (const [index, { name, integrity }] of archives.entries()) {
    const { existing, latest } = states[index];
    if (
      (latest !== null &&
        (!semver.valid(latest) || semver.gt(latest, version))) ||
      (existing !== null &&
        (existing.dist?.integrity !== integrity || latest !== version)) ||
      (existing === null && latest === version)
    ) {
      throw new Error(`Conflicting version, archive or latest for ${name}`);
    }
  }
  await beforePublish();
  for (const [index, { name, filename }] of archives.entries()) {
    if (states[index].existing !== null) {
      console.log(`Already published: ${name}@${version}`);
      continue;
    }
    await cli(
      [
        "publish",
        join(dir, filename),
        "--tag",
        "latest",
        "--access",
        "public",
        "--registry",
        registry,
        "--ignore-scripts",
      ],
      { stdio: "inherit" },
    );
  }
  for (const { name, integrity } of archives) {
    let confirmed = false;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const { existing, latest } = await state(name);
      if (latest === version && existing?.dist?.integrity === integrity) {
        confirmed = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 2000));
    }
    if (!confirmed)
      throw new Error(`Registry has not confirmed ${name}@${version}`);
  }
}

async function main() {
  const env = process.env;
  if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    env.GITHUB_REPOSITORY !== "binden-js/binden" ||
    env.GITHUB_WORKFLOW_REF !==
      "binden-js/binden/.github/workflows/ci.yml@refs/heads/main" ||
    env.GITHUB_JOB !== "release" ||
    env.BINDEN_RELEASE_READY !== "true" ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ||
    !env.GH_TOKEN
  ) {
    throw new Error("Publishing requires the protected GitHub release job");
  }
  const sha = git(["rev-parse", "HEAD"]);
  if (sha !== env.GITHUB_SHA)
    throw new Error("The checkout does not match the requested release");
  const dir = resolve(process.argv[2] ?? "release-artifacts");
  const release = readRelease(dir, sha);
  const tag = `v${release.version}`;
  const ref = `refs/tags/${tag}`;
  if (
    git(["ls-remote", "origin", "refs/heads/main"]).split(/\s+/u)[0] !== sha &&
    git(["ls-remote", "--refs", "origin", ref]) === ""
  ) {
    throw new Error("A new release must target the current protected main");
  }
  git(["fetch", "--tags", "origin"]);
  const tracked = git(["tag", "--list", "v*"])
    .split("\n")
    .filter(
      (value) =>
        semver.valid(value) &&
        semver.gte(value, "4.0.0") &&
        !semver.prerelease(value),
    )
    .sort(semver.rcompare);
  const last = tracked[0];
  const api = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases`;
  const headers = {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
  };
  const getRelease = (name) => fetch(`${api}/tags/${name}`, { headers });
  if (last && last !== tag) {
    if (semver.gt(last, release.version))
      throw new Error(`A newer release is already tagged: ${last}`);
    const previous = await getRelease(last);
    const record = previous.ok ? await previous.json() : null;
    if (
      record?.draft !== false ||
      record.prerelease !== false ||
      !record.assets?.some((asset) => asset.name === "CHANGELOG.md")
    )
      throw new Error(`Finish ${last} before starting another release`);
  }
  const existing = await getRelease(tag);
  if (existing.status !== 404 && !existing.ok)
    throw new Error("Cannot read GitHub Release");
  if (existing.ok) {
    const record = await existing.json();
    if (
      record.draft !== false ||
      record.prerelease !== false ||
      record.tag_name !== tag ||
      last !== tag ||
      git(["rev-parse", `${ref}^{commit}`]) !== sha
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
      if (last === tag) {
        if (git(["rev-parse", `${ref}^{commit}`]) !== sha)
          throw new Error("Release tag points to another commit");
      } else {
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
      prerelease: false,
    }),
  });
  if (!created.ok)
    throw new Error(`Cannot create GitHub Release: HTTP ${created.status}`);
  await publishChangelog((await created.json()).id);

  async function publishChangelog(id) {
    const changelog = readFileSync(join(dir, "CHANGELOG.md"));
    const response = await fetch(`${api}/${id}/assets`, { headers });
    if (!response.ok) throw new Error("Cannot read GitHub Release assets");
    const current = (await response.json()).find(
      (item) => item.name === "CHANGELOG.md",
    );
    if (current) {
      const expected = `sha256:${createHash("sha256").update(changelog).digest("hex")}`;
      if (current.digest !== expected)
        throw new Error("GitHub Release changelog conflicts with this run");
      return;
    }
    const endpoint = `https://uploads.github.com/repos/${env.GITHUB_REPOSITORY}/releases/${id}/assets?name=CHANGELOG.md`;
    const upload = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Content-Type": "text/markdown" },
      body: changelog,
    });
    if (!upload.ok)
      throw new Error(`Cannot upload changelog: HTTP ${upload.status}`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main();
