import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { json, npm, paths } from "./common.mjs";

const cwd = mkdtempSync(join(process.cwd(), ".examples-"));
try {
  for (const name of ["package.json", "package-lock.json"]) {
    copyFileSync(join("scripts", "examples", name), join(cwd, name));
  }
  json(join(cwd, "tsconfig.json"), {
    extends: "../tsconfig.base.json",
    compilerOptions: { noEmit: true },
    include: ["*.mts"],
  });

  for (const path of paths) {
    const readme = readFileSync(join(path, "README.md"), "utf8");
    const examples = readme.matchAll(
      /^```(?:ts|typescript) check\r?\n([\s\S]*?)^```\r?$/gmu,
    );
    let count = 0;
    for (const [, source] of examples) {
      const file = path.split("/").at(-1) + "-" + ++count + ".mts";
      writeFileSync(join(cwd, file), source);
    }
    if (!count) throw new Error(`No checked examples in ${path}/README.md`);
    console.log(path, count);
  }

  // Only the two optional logger adapters need dependencies outside the workspaces.
  npm(
    ["ci", "--workspaces=false", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd, stdio: "inherit" },
  );
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "--project", cwd], { stdio: "inherit" });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
