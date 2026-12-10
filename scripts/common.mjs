import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const workspaces = [
  "logger",
  "binden",
  "body",
  "compression",
  "multipart",
];
export const paths = workspaces.map((name) => `packages/${name}`);
export const read = (path) => JSON.parse(readFileSync(path, "utf8"));
export const json = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
export const git = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function npm(args, options) {
  const cli =
    process.env.npm_execpath ??
    join(
      dirname(process.execPath),
      process.platform === "win32"
        ? "node_modules/npm/bin/npm-cli.js"
        : "../lib/node_modules/npm/bin/npm-cli.js",
    );
  return execFileSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    ...options,
  });
}
