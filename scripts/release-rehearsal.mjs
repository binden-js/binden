#!/usr/bin/env node
// Rehearses the release of the current commit, without tagging or publishing
// anything: semantic-release (with its analyzer and its notes only) computes the
// next version in a clone whose remote is a local mirror. `scripts/release.mjs` then
// runs as the CI jobs do. In that clone, as the `package` job: `verify` (no workspace
// is published at that version yet), `version` and `pack` (the archives and their
// manifest). In another clone of the commit, as the `release` job does before the tag
// (`prepareCmd` of .releaserc.json): `version`, then `publish --dry-run` of these
// archives (their checks against the workspaces and HEAD, the registry check, then
// `npm publish --dry-run` of every archive). When no release is due, the current
// version is packed.
//
//   node scripts/release-rehearsal.mjs [<dir>] [latest|next]
//
// <dir> (missing or empty) keeps the archives and their manifest, for the checks that
// run on them (`scripts/pack-check.mjs --tarballs <dir>`, `scripts/consumer-check.mjs
// --tarballs <dir>`) and for the artifact of the `package` job.
import { join, resolve } from "node:path";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import semanticRelease from "semantic-release";
import { tmpdir } from "node:os";

const root = join(import.meta.dirname, "..");
const [destination, channel = "latest"] = process.argv.slice(2);
if (channel !== "latest" && channel !== "next") {
  throw new Error(`Unknown release channel: ${channel}`);
}
const branch = channel === "next" ? "next" : "main";
const dir = mkdtempSync(join(tmpdir(), "binden-rehearsal-"));
const mirror = join(dir, "mirror.git");
const work = join(dir, "work");
// The checkout of the release job, which publishes the archives packed in `work`
const publisher = join(dir, "publisher");
const archives =
  typeof destination === "undefined"
    ? join(dir, "archives")
    : resolve(destination);
const plugins = new Set([
  "@semantic-release/commit-analyzer",
  "@semantic-release/release-notes-generator",
]);

function log(message) {
  process.stderr.write(`[rehearsal] ${message}\n`);
}

function git(args, cwd = work) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function node(args, cwd = work) {
  execFileSync(process.execPath, args, {
    cwd,
    stdio: ["ignore", process.stderr, "inherit"],
    env: { ...process.env, RELEASE_CHANNEL: channel },
  });
}

try {
  const head = git(["rev-parse", "HEAD"], root);
  git(["clone", "--quiet", "--bare", root, mirror], dir);
  // A CI checkout may have only a detached HEAD or one checked-out branch.
  for (const releaseBranch of ["main", "next"]) {
    const source = `refs/remotes/origin/${releaseBranch}`;
    if (git(["for-each-ref", "--format=%(refname)", source], root) === source) {
      git(
        ["fetch", "--quiet", root, `+${source}:refs/heads/${releaseBranch}`],
        mirror,
      );
    }
  }
  git(["fetch", "--quiet", root, "+refs/notes/*:refs/notes/*"], mirror);
  git(["clone", "--quiet", mirror, work], dir);
  git(["checkout", "--quiet", "-B", branch, head]);
  git(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`]);
  const repositoryUrl = JSON.parse(
    readFileSync(join(work, "package.json"), "utf8"),
  ).repository.url.replace(/^git\+/u, "");
  git(["config", "--local", `url.${mirror}.insteadOf`, repositoryUrl]);

  const configFile = join(work, ".releaserc.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.plugins = config.plugins.filter((plugin) =>
    plugins.has(Array.isArray(plugin) ? plugin[0] : plugin),
  );
  writeFileSync(configFile, JSON.stringify(config));
  symlinkSync(
    join(root, "node_modules"),
    join(work, "node_modules"),
    "junction",
  );

  // Not the CI of the repository, without its tokens
  const hidden = new Set([
    "CI",
    "GITHUB_ACTIONS",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "NODE_AUTH_TOKEN",
    "NPM_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
  ]);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !hidden.has(name)),
  );
  const result = await semanticRelease(
    { dryRun: true, ci: false, repositoryUrl },
    { cwd: work, env },
  );

  // `pack` packs committed files only
  git(["checkout", "--quiet", "--", ".releaserc.json"]);

  const release = result?.nextRelease;
  const version = release?.version;
  if (typeof version === "undefined") {
    if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
      throw new Error("No release is due for this branch");
    }
    const { workspaces } = JSON.parse(
      readFileSync(join(work, "package.json"), "utf8"),
    );
    const { version: current } = JSON.parse(
      readFileSync(join(work, workspaces[0], "package.json"), "utf8"),
    );
    log(`no release is due: packing the current version (${current})`);
    node(["scripts/release.mjs", "version", current]);
    node(["scripts/release.mjs", "pack", archives]);
  } else {
    node(["scripts/release.mjs", "verify", version]);
    node(["scripts/release.mjs", "version", version]);
    node(["scripts/release.mjs", "pack", archives]);

    // Nothing of `work` but the archives: a fresh checkout of the same commit
    git(["clone", "--quiet", "--no-checkout", mirror, publisher], dir);
    git(["checkout", "--quiet", "--detach", head], publisher);
    node(["scripts/release.mjs", "version", version], publisher);
    node(["scripts/release.mjs", "publish", archives, "--dry-run"], publisher);
    // The original run's plan is used after semantic-release has tagged HEAD.
    writeFileSync(
      join(archives, "release-plan.json"),
      `${JSON.stringify({ version, sha: head, channel, notes: release.notes }, null, 2)}\n`,
    );
    log(`the next release is ${version}`);
  }
  log(`archives: ${archives}`);
} finally {
  rmSync(dir, { force: true, recursive: true });
}
