import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { npm } from "./common.mjs";

const dir = process.argv[2] ?? "coverage/npm-audit";
mkdirSync(dir, { recursive: true });
for (const [name, flags] of [
  ["runtime", ["--omit=dev"]],
  ["full", []],
]) {
  // eslint-disable-next-line init-declarations -- Both exit codes supply a report.
  let body;
  try {
    body = npm(["audit", "--json", ...flags], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (error.status !== 1 || typeof error.stdout !== "string") {
      throw error;
    }
    body = error.stdout;
  }
  const report = JSON.parse(body);
  if (
    report.error ||
    report.auditReportVersion !== 2 ||
    !Number.isSafeInteger(report.metadata?.vulnerabilities?.total)
  ) {
    throw new Error(`Invalid npm audit report: ${name}`);
  }
  writeFileSync(join(dir, `${name}.json`), body);
  console.log(name, report.metadata.vulnerabilities);
}
