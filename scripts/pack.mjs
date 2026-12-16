import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, json, npm, paths, read } from "./common.mjs";
import { internalRange } from "./release-version.mjs";

const output = resolve(process.argv[2] ?? "release-artifacts");
mkdirSync(output, { recursive: true });
const sha = git(["rev-parse", "HEAD"]);
const plan = read(process.argv[3] ?? join(output, "release-plan.json"));
if (plan.sha !== sha || typeof plan.notes !== "string") {
  throw new Error("Expected a release plan for the current commit");
}
const { version } = plan;
const range = internalRange(version);
const expectedFiles = read("scripts/package-files.json");
const versioned = (object) => {
  object.version = version;
};
const root = read("package.json");
const lock = read("package-lock.json");
versioned(root);
versioned(lock);
versioned(lock.packages[""]);
json("package.json", root);
for (const path of paths) {
  const p = read(join(path, "package.json"));
  versioned(p);
  versioned(lock.packages[path]);
  if (p.peerDependencies?.binden) {
    p.peerDependencies.binden = range;
    lock.packages[path].peerDependencies.binden = range;
  }
  json(join(path, "package.json"), p);
}
json("package-lock.json", lock);
json(join(output, "package-lock.json"), lock);
npm(["run", "release:check"], { stdio: "inherit" });
npm(["run", "build"], { stdio: "inherit" });

const previous = join(output, "previous-CHANGELOG.md");
if (plan.previous !== "3.0.0" && !existsSync(previous)) {
  throw new Error("Missing changelog from the previous Binden release");
}
const prior = readFileSync(
  existsSync(previous) ? previous : "CHANGELOG.md",
  "utf8",
);
const changelog = `# Changelog\n\n${plan.notes.trim()}\n\n${prior.replace(/^# Changelog\s*/u, "")}`;
writeFileSync(join(output, "CHANGELOG.md"), changelog);
const previews = JSON.parse(
  npm(["pack", "--dry-run", "--workspaces", "--json", "--ignore-scripts"]),
);
const archives = paths.map((path) => {
  const [{ name, filename, integrity, files }] = JSON.parse(
    npm(
      [
        "pack",
        "--workspaces=false",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        output,
      ],
      { cwd: resolve(path) },
    ),
  );
  const contents = readFileSync(join(output, filename));
  if (
    integrity !==
    `sha512-${createHash("sha512").update(contents).digest("base64")}`
  ) {
    throw new Error(`npm integrity mismatch for ${name}`);
  }
  if (
    files.some(({ path: member }) =>
      /^(?:dist\/test|test|src|docs|scripts|node_modules)\//u.test(member),
    )
  ) {
    throw new Error(`Unexpected files in ${name}`);
  }
  const { main, types } = read(join(path, "package.json"));
  const preview = previews.find((item) => item.name === name);
  for (const entry of [main, types]) {
    const member = entry.replace(/^\.\//u, "");
    if (!preview?.files.some((file) => file.path === member)) {
      throw new Error(`Missing ${entry} in npm pack -w ${name}`);
    }
    if (!files.some((file) => file.path === member)) {
      throw new Error(`Missing ${entry} in ${name}`);
    }
  }
  if (
    plan.previous === "3.0.0" &&
    JSON.stringify(files.map((file) => file.path).sort()) !==
      JSON.stringify(expectedFiles[path.split("/").at(-1)])
  ) {
    throw new Error(`Published layout differs from upstream for ${name}`);
  }
  return { name, filename, integrity };
});
json(join(output, "release-manifest.json"), { sha, version, archives });
