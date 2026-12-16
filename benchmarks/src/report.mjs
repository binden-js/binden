import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { regressed } from "./statistics.mjs";

const number = (x, places = 0) =>
  x.toLocaleString("en-US", { maximumFractionDigits: places });
const percent = (x) => (x >= 0 ? "+" : "") + number(x, 2) + "%";
function label({ status }) {
  return (
    {
      "Major improvement": "🚀",
      Improvement: "🟢",
      Stable: "⚪",
      Regression: "🟠",
      "Major regression": "🔴",
      Inconclusive: "🟡",
      Quick: "–",
    }[status] +
    " " +
    status
  );
}

export function render(env, entries) {
  const lines = [
    "# Binden performance",
    "",
    env.builds.map((b) => b.label + " `" + b.sha + "`").join(" → "),
    ...(env.head ? ["PR head `" + env.head + "`"] : []),
    "",
    [
      env.node,
      env.platform,
      env.cpu,
      env.settings.rounds + " rounds",
      env.settings.load.connections + " connections",
      env.settings.load.pipelining + " pipelining",
      env.settings.load.workers + " workers",
    ].join(" · "),
    "",
  ];
  const warnings = [];
  if (!env.builds.length)
    lines.push(
      "Baseline unavailable. The base revision predates the five workspaces.",
    );
  if (env.quick) lines.push("Quick run. No regression classification.");
  if (env.frameworks)
    lines.push(
      "Manual comparison. Unsupported cases are omitted.",
      Object.entries(env.versions)
        .map(([name, v]) => name + " " + v)
        .join(", "),
      "",
    );
  for (const kind of ["http", "micro"]) {
    const micro = kind === "micro",
      rows = entries.filter((e) => e.kind === kind);
    if (!rows.length) continue;
    const rate = micro ? "ops" : "rps",
      unit = micro ? "ops/s" : "RPS",
      cost = micro ? "ns" : "cpu",
      costUnit = micro ? "ns/op" : "µs CPU/req";
    lines.push(micro ? "## Microbenchmarks" : "## HTTP", "");
    if (rows[0].result.rate) {
      lines.push(
        "| Scenario | Before " +
          unit +
          " | After " +
          unit +
          " | Δ | Result | Before " +
          costUnit +
          " | After " +
          costUnit +
          " |" +
          (micro ? "" : " Δ CPU | CPU result |"),
        "|---|---:|---:|---:|---|---:|---:|" + (micro ? "" : "---:|---|"),
      );
      for (const { id, result: r, samples } of rows) {
        const { before: a, after: b } = r.summary;
        const name = id + (samples.length > 1 ? " (retested)" : "");
        lines.push(
          "| " +
            [
              name,
              number(a[rate].median),
              number(b[rate].median),
              percent(r.rate.delta),
              label(r.rate),
              number(a[cost].median, 2),
              number(b[cost].median, 2),
              ...(micro ? [] : [percent(r.cpu.delta), label(r.cpu)]),
            ].join(" | ") +
            " |",
        );
        for (const [metric, what] of [
          [r.rate, unit],
          [r.cpu, "CPU/req"],
        ]) {
          if (regressed(metric))
            warnings.push(
              id +
                " " +
                what +
                " " +
                percent(metric.delta) +
                " after repeat (" +
                metric.votes +
                "/" +
                samples.flat().length +
                " pairs)",
            );
        }
      }
      lines.push(
        "",
        "<details><summary>Dispersion and per-build metrics</summary>",
        "",
      );
    }
    lines.push(
      "| Scenario | Build | " +
        unit +
        " | Min – max | MAD | " +
        costUnit +
        " |" +
        (micro
          ? ""
          : " p50 / p90 / p97.5 / p99 (ms) | MiB/s | Errors / timeouts |"),
      "|---|---|---:|---:|---:|---:|" + (micro ? "" : "---|---:|---:|"),
    );
    for (const {
      id,
      result: { summary },
    } of rows) {
      for (const [name, s] of Object.entries(summary)) {
        const v = s[rate];
        lines.push(
          "| " +
            [
              id,
              name,
              number(v.median),
              number(v.min) + " – " + number(v.max),
              number(v.mad),
              number(s[cost].median, 2),
              ...(micro
                ? []
                : [
                    ["p50", "p90", "p97_5", "p99"]
                      .map((p) => number(s[p].median, 2))
                      .join(" / "),
                    number(s.mib.median, 2),
                    s.errors.max + " / " + s.timeouts.max,
                  ]),
            ].join(" | ") +
            " |",
        );
      }
    }
    if (rows[0].result.rate) lines.push("", "</details>");
    lines.push("");
  }
  lines.push(
    "Medians across samples. MAD is median absolute deviation. Lower CPU time and latency are better.",
  );
  return { markdown: lines.join("\n") + "\n", warnings };
}

export function report(dir, env, entries) {
  mkdirSync(dir, { recursive: true });
  const { markdown, warnings } = render(env, entries);
  const json = (name, value) =>
    writeFileSync(
      join(dir, name + ".json"),
      JSON.stringify(value, null, 2) + "\n",
    );
  json("environment", env);
  json(
    "samples",
    entries.map(({ id, kind, samples }) => ({ id, kind, samples })),
  );
  json(
    "results",
    entries.map(({ id, kind, result }) => ({ id, kind, ...result })),
  );
  writeFileSync(join(dir, "report.md"), markdown);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  console.log(markdown);
  for (const warning of warnings)
    console.warn("::warning title=Performance regression::" + warning);
}
