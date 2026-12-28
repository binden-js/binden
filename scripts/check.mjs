import { createHash } from "node:crypto";
import { globSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { paths, read, workspaces } from "./common.mjs";
import { internalRange } from "./release-version.mjs";

const upstream = read("scripts/upstream.json");
const root = read("package.json");
const lock = read("package-lock.json");
if (
  !root.private ||
  JSON.stringify(root.workspaces) !== JSON.stringify(paths) ||
  lock.version !== root.version ||
  lock.packages[""].version !== root.version
) {
  throw new Error("Unexpected workspace root or lockfile version");
}
const expectedRange = internalRange(root.version);
const mitLicense = readFileSync("LICENSE");
const relicensed = new Set(["body", "compression", "multipart"]);
const verifyUpstream = process.argv.includes("--upstream");
for (const [index, path] of paths.entries()) {
  const workspace = workspaces[index];
  const { files, sha } = upstream[workspace];
  const licenseChanged = relicensed.has(workspace);
  if (verifyUpstream) {
    const found = {};
    for (const entry of ["index.ts", "LICENSE", "src", "test", "fixtures"]) {
      if (
        Object.keys(files).some(
          (name) => name === entry || name.startsWith(`${entry}/`),
        )
      ) {
        walk(entry);
      } else if (readdirSync(path).includes(entry)) {
        throw new Error(`Unexpected ${path}/${entry}`);
      }
    }
    function walk(relative) {
      const location = join(path, relative);
      const stat = lstatSync(location);
      if (stat.isDirectory()) {
        for (const entry of readdirSync(location)) {
          walk(`${relative}/${entry}`);
        }
        return;
      }
      if (!stat.isFile()) {
        throw new Error(`Unexpected file type: ${location}`);
      }
      const contents = readFileSync(location);
      found[relative] = [
        stat.mode & 0o111 ? "100755" : "100644",
        createHash("sha1")
          .update(`blob ${contents.length}\0`)
          .update(contents)
          .digest("hex"),
      ];
    }
    for (const file of new Set([
      ...Object.keys(files),
      ...Object.keys(found),
    ])) {
      // The migration snapshot retains the original AGPL license blobs.
      if (
        !(file === "LICENSE" && licenseChanged) &&
        String(files[file]) !== String(found[file])
      ) {
        throw new Error(`Upstream mismatch: ${path}/${file}`);
      }
    }
  }
  const manifest = read(join(path, "package.json"));
  if (!manifest.scripts?.test?.trim()) {
    throw new Error(`Missing test script in ${path}/package.json`);
  }
  const tests = globSync("test/**/*.test.ts", {
    cwd: path,
    withFileTypes: true,
  });
  if (!tests.some((file) => file.isFile())) {
    throw new Error(`No test files matching test/**/*.test.ts in ${path}`);
  }
  const entry = lock.packages[path];
  if (
    manifest.license !== "MIT" ||
    entry?.license !== "MIT" ||
    !readFileSync(join(path, "LICENSE")).equals(mitLicense)
  ) {
    throw new Error(
      `Invalid MIT license metadata or text for ${manifest.name}`,
    );
  }
  const lockedLink = lock.packages[`node_modules/${manifest.name}`];
  const isMiddleware = workspace !== "logger" && workspace !== "binden";
  if (
    manifest.version !== root.version ||
    entry.version !== root.version ||
    !lockedLink?.link ||
    lockedLink.resolved !== path ||
    (isMiddleware &&
      (manifest.peerDependencies?.binden !== expectedRange ||
        entry.peerDependencies?.binden !== expectedRange))
  ) {
    throw new Error(`Versions are out of lockstep: ${path}`);
  }
  if (verifyUpstream) {
    const count = Object.keys(files).length - Number(licenseChanged);
    console.log(
      `${manifest.name}: ${count} upstream blobs match ${sha}, MIT verified`,
    );
  }
}
