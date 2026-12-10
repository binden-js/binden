import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(resolve("package.json"));
execFileSync(
  process.execPath,
  [
    "--import",
    new URL("./body-dispatcher.mjs", import.meta.url).href,
    require.resolve("mocha/bin/mocha.js"),
    "--no-config",
    "--ui",
    "tdd",
    "--recursive",
    "--extension",
    "js",
    "--full-trace",
    "dist/test",
  ],
  { stdio: "inherit" },
);
