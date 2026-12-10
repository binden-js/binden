import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import semanticRelease from "semantic-release";
import { git, json, read } from "./common.mjs";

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
      repositoryUrl: mirror,
    },
    { cwd: checkout, env },
  );
  const plan = result
    ? {
        sha,
        version: result.nextRelease.version,
        previous: result.lastRelease.version,
        notes: result.nextRelease.notes
          .split(mirror)
          .join("https://github.com/binden-js/binden")
          .split("file://https://")
          .join("https://"),
      }
    : { sha, version: null };
  json(output, plan);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
