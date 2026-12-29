import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, npm } from "../../scripts/common.mjs";

export const root = fileURLToPath(new URL("../../", import.meta.url));
const version = (ref) =>
  git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], root);
const work = join(root, "benchmarks", ".runs");

function snapshot(ref, dir) {
  const sha = version(ref);
  const archive = join(dir, "source.tar");
  execFileSync("git", ["archive", "--format=tar", "--output", archive, sha], {
    cwd: root,
  });
  const cwd = join(dir, "checkout");
  mkdirSync(cwd);
  execFileSync("tar", ["-xf", archive, "-C", cwd]);
  const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  if (
    manifest.name === "binden" &&
    !manifest.workspaces &&
    !existsSync(join(cwd, "packages/binden/package.json"))
  )
    return null;
  const options = {
    cwd,
    stdio: "inherit",
    env: { ...process.env, HUSKY: "0" },
  };
  npm(["ci", "--strict-peer-deps", "--no-audit", "--no-fund"], options);
  npm(["run", "build"], options);
  return { root: cwd, sha };
}

export function prepare(base, head) {
  mkdirSync(work, { recursive: true });
  const temp = mkdtempSync(join(work, "run-"));
  const clean = () => rmSync(temp, { recursive: true, force: true });
  function build(label, ref) {
    if (ref) {
      const dir = resolve(temp, label);
      mkdirSync(dir);
      return snapshot(ref, dir);
    }
    npm(["run", "build"], { cwd: root, stdio: "inherit" });
    const dirty = git(["status", "--porcelain"], root);
    return { root, sha: version("HEAD") + (dirty ? " (working tree)" : "") };
  }
  try {
    const builds = [];
    if (base) {
      if (
        /^[0-9a-f]{40}$/.test(base) &&
        spawnSync("git", ["cat-file", "-e", base + "^{commit}"], { cwd: root })
          .status !== 0
      )
        return {
          builds,
          clean,
          unavailable: "Base commit is unavailable in the checkout",
        };
      const previous = build("before", base);
      if (!previous)
        return {
          builds,
          clean,
          unavailable: "Base predates the five workspaces",
        };
      builds.push({ name: "binden", label: "before", ...previous });
    }
    const candidate = build("after", head);
    if (!candidate) throw new Error("Candidate predates the Binden workspaces");
    builds.push({ name: "binden", label: "after", ...candidate });
    return { builds, clean };
  } catch (error) {
    clean();
    throw error;
  }
}
