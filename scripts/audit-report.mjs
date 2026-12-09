import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { npm } from "./npm.mjs";
import { pathToFileURL } from "node:url";

const levels = ["info", "low", "moderate", "high", "critical"];

export function parseAudit(status, stdout) {
  if (status !== 0 && status !== 1) {
    throw new Error(`npm audit failed with exit status ${status}`);
  }
  const report = JSON.parse(stdout);
  const counts = report?.metadata?.vulnerabilities;
  const vulnerabilities = report?.vulnerabilities;
  if (
    report?.error ||
    report?.auditReportVersion !== 2 ||
    !vulnerabilities ||
    typeof vulnerabilities !== "object" ||
    Array.isArray(vulnerabilities) ||
    !counts ||
    ![...levels, "total"].every(
      (level) => Number.isSafeInteger(counts[level]) && counts[level] >= 0,
    ) ||
    counts.total !==
      levels.reduce((total, level) => total + counts[level], 0) ||
    counts.total !== Object.keys(vulnerabilities).length ||
    (status === 1 && counts.total === 0)
  ) {
    throw new Error("npm audit returned an invalid report");
  }
  return report;
}

function runAudit(args) {
  try {
    const stdout = npm(args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (error) {
    if (typeof error.stdout !== "string") {
      throw error;
    }
    return error;
  }
}

function writeAudit(dir, name, options) {
  const { stdout, status } = runAudit(["audit", "--json", ...options]);
  writeFileSync(join(dir, `${name}.json`), stdout);
  return parseAudit(status, stdout).metadata.vulnerabilities;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const dir = resolve(process.argv[2] ?? "coverage/npm-audit");
  mkdirSync(dir, { recursive: true });
  const reports = [
    ["Runtime", writeAudit(dir, "runtime", ["--omit=dev"])],
    ["Full", writeAudit(dir, "full", [])],
  ];
  const summary = [
    "### npm audit (manual review)",
    "",
    "| Scope | Info | Low | Moderate | High | Critical | Total |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...reports.map(
      ([label, counts]) =>
        `| ${[label, ...levels.map((level) => counts[level]), counts.total].join(" | ")} |`,
    ),
    "",
  ].join("\n");
  process.stdout.write(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}
