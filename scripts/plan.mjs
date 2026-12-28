import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import semanticRelease from "semantic-release";
import { git, json, read } from "./common.mjs";
import { isNextPR, writeNextPlan } from "./next-plan.mjs";

const event =
  process.env.GITHUB_EVENT_NAME === "pull_request"
    ? read(process.env.GITHUB_EVENT_PATH)
    : null;
if (isNextPR(process.env, event)) {
  await writeNextPlan(event);
} else {
  await writeStablePlan();
}

async function writeStablePlan() {
  const output = resolve(process.argv[2] ?? "release-plan.json");
  const root = process.cwd();
  const sha = git(["rev-parse", "HEAD"], root);
  const temp = mkdtempSync(join(tmpdir(), "binden-plan-"));
  try {
    const mirror = join(temp, "mirror.git");
    const checkout = join(temp, "checkout");
    git(["clone", "--quiet", "--bare", root, mirror]);
    git(["--git-dir", mirror, "update-ref", "refs/heads/main", sha]);
    git(["clone", "--quiet", "--branch", "main", mirror, checkout]);
    const repository = "https://github.com/binden-js/binden.git";
    git(
      [
        "config",
        "--local",
        `url.${pathToFileURL(mirror).href}.insteadOf`,
        repository,
      ],
      checkout,
    );
    symlinkSync(
      join(root, "node_modules"),
      join(checkout, "node_modules"),
      "junction",
    );
    const config = read(".releaserc.json");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          ![
            "CI",
            "GITHUB_ACTIONS",
            "GITHUB_TOKEN",
            "GH_TOKEN",
            "NPM_TOKEN",
            "NODE_AUTH_TOKEN",
          ].includes(name),
      ),
    );
    const result = await semanticRelease(
      {
        ...config,
        dryRun: true,
        ci: false,
        repositoryUrl: repository,
      },
      { cwd: checkout, env },
    );
    const plan = result
      ? {
          sha,
          version: result.nextRelease.version,
          previous: result.lastRelease.version,
          notes: result.nextRelease.notes,
        }
      : { sha, version: null };
    json(output, plan);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
