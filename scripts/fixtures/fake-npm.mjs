// A fake npm CLI for the tests of the release tooling, run as `npm_execpath` (see
// scripts/npm.mjs) from the root of a fixture repository. Every call is appended to
// FAKE_NPM_LOG (a JSON array of its arguments per line).
//
//   view <name>@<version> --json
//       the document of FAKE_NPM_REGISTRY (a JSON file: `name@version` -> document),
//       E404 otherwise, or the error FAKE_NPM_VIEW_ERROR (for FAKE_NPM_VIEW_ERROR_SPEC
//       only, when set; `crash` fails without a JSON error)
//   publish <tgz> [--dry-run]
//       adds the archive to the registry (its `gitHead` and its integrity), but fails
//       (E500) for the package FAKE_NPM_FAIL_PUBLISH
//   pack --workspaces --pack-destination <dir>
//       packs every file of every workspace inside `package/` as it is on disk, like npm,
//       but with the package.json fields of FAKE_NPM_PACK_PATCH in the archive only
//       ({ "<workspace>": { ...fields } }, written as `scripts/release.mjs version` writes
//       it), after the fields of FAKE_NPM_PREPACK are written into the package.json of the
//       workspace (as a `prepack` script could); fails when FAKE_NPM_FAIL_PACK is set.
//       FAKE_NPM_PACK_ARCHIVE replaces the archives of some workspaces with other bytes
//       ({ "<workspace>": "<base64>" }), as a packer that lies could
//   install
//       rewrites package-lock.json
//
// Every other command succeeds without doing anything.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { inspectTarball, integrity } from "../tarballs.mjs";
import { join, sep } from "node:path";
import { npmTarball } from "./tar.mjs";

const args = process.argv.slice(2);
const { env } = process;
appendFileSync(env.FAKE_NPM_LOG, `${JSON.stringify(args)}\n`);

const readJSON = (file) => JSON.parse(readFileSync(file, "utf8"));
function registry() {
  return existsSync(env.FAKE_NPM_REGISTRY)
    ? readJSON(env.FAKE_NPM_REGISTRY)
    : {};
}

function fail(code) {
  process.stdout.write(JSON.stringify({ error: { code } }));
  process.stderr.write(`npm error code ${code}\n`);
  process.exit(1);
}

function tags() {
  const file = `${env.FAKE_NPM_REGISTRY}.tags`;
  return existsSync(file) ? readJSON(file) : {};
}

function view([spec, field]) {
  const error = env.FAKE_NPM_VIEW_ERROR;
  if (
    error &&
    (!env.FAKE_NPM_VIEW_ERROR_SPEC || env.FAKE_NPM_VIEW_ERROR_SPEC === spec)
  ) {
    if (error === "crash") {
      process.stderr.write("npm error\n");
      process.exit(1);
    }
    fail(error);
  }
  const document = field === "dist-tags" ? tags()[spec] : registry()[spec];
  if (typeof document === "undefined") {
    fail("E404");
  }
  process.stdout.write(JSON.stringify(document));
}

function publish([file, ...options]) {
  const data = readFileSync(file);
  const { manifest } = inspectTarball(data);
  const tagIndex = options.indexOf("--tag");
  if (tagIndex === -1 && manifest.version.includes("-")) {
    fail("EPRERELEASE");
  }
  if (manifest.name === env.FAKE_NPM_FAIL_PUBLISH) {
    fail("E500");
  }
  if (!options.includes("--dry-run")) {
    const documents = registry();
    documents[`${manifest.name}@${manifest.version}`] = {
      name: manifest.name,
      version: manifest.version,
      gitHead: manifest.gitHead,
      dist: { integrity: integrity(data) },
    };
    writeFileSync(env.FAKE_NPM_REGISTRY, JSON.stringify(documents));
    const distTags = tags();
    const tag = tagIndex === -1 ? "latest" : options[tagIndex + 1];
    distTags[manifest.name] ??= {};
    distTags[manifest.name][tag] = manifest.version;
    writeFileSync(`${env.FAKE_NPM_REGISTRY}.tags`, JSON.stringify(distTags));
  }
}

function pack(options) {
  if (env.FAKE_NPM_FAIL_PACK) {
    fail("EPACK");
  }
  const destination = options[options.indexOf("--pack-destination") + 1];
  const patches = JSON.parse(env.FAKE_NPM_PACK_PATCH ?? "{}");
  const prepack = JSON.parse(env.FAKE_NPM_PREPACK ?? "{}");
  const archives = JSON.parse(env.FAKE_NPM_PACK_ARCHIVE ?? "{}");
  const write = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;
  for (const dir of readJSON("package.json").workspaces) {
    if (dir in prepack) {
      const file = join(dir, "package.json");
      writeFileSync(file, write({ ...readJSON(file), ...prepack[dir] }));
    }
    const files = {};
    for (const path of readdirSync(dir, { recursive: true })) {
      if (statSync(join(dir, path)).isFile()) {
        files[path.split(sep).join("/")] = readFileSync(join(dir, path));
      }
    }
    const manifest = JSON.parse(files["package.json"]);
    if (dir in patches) {
      files["package.json"] = write({ ...manifest, ...patches[dir] });
    }
    const file = `${manifest.name.replace("@", "").replace("/", "-")}-${manifest.version}.tgz`;
    const data =
      dir in archives
        ? Buffer.from(archives[dir], "base64")
        : npmTarball(files);
    writeFileSync(join(destination, file), data);
  }
}

const [command, ...rest] = args;
if (command === "view") {
  view(rest);
} else if (command === "publish") {
  publish(rest);
} else if (command === "pack") {
  pack(rest);
} else if (command === "install") {
  writeFileSync("package-lock.json", `${JSON.stringify({ args })}\n`);
}
