import {
  mkdirSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { regressed, evaluate } from "./statistics.mjs";

const number = (x, places = 0) =>
  x.toLocaleString("en-US", { maximumFractionDigits: places });
const percent = (x) => (x >= 0 ? "+" : "") + number(x, 2) + "%";
function label({ status }) {
  return (
    {
      "Major improvement": "🚀",
      Improvement: "🟢",
      Stable: "⚪",
      Watch: "🟡",
      "Client limited": "⚠️",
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
    [env.method, env.state].filter(Boolean).join(" · "),
    ...(env.requested
      ? [
          "Requested `" +
            env.requested.base +
            "` → `" +
            env.requested.head +
            "`",
        ]
      : []),
    ...(env.failure
      ? ["**Failed** " + env.failure.stage + " — " + env.failure.message]
      : []),
    ...(env.active ? ["Running " + env.active] : []),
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
  if (env.unavailable) lines.push("Baseline unavailable. " + env.unavailable);
  if (env.quick) lines.push("Quick run. No regression classification.");
  if (env.frameworks)
    lines.push(
      "Manual comparison. Unsupported cases are omitted.",
      Object.entries(env.versions ?? {})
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
          if (
            regressed(metric) ||
            metric?.status === "Watch" ||
            metric?.status === "Client limited"
          )
            warnings.push(
              id +
                " " +
                what +
                " " +
                percent(metric.delta) +
                " " +
                metric.status +
                " (" +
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
          : " p50 / p90 / p95 / p97.5 / p99 (ms) | MiB/s | Errors / timeouts |"),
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
                    ["p50", "p90", "p95", "p97_5", "p99"]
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
    for (const { id, result, limit, allocations } of rows) {
      if (limit)
        lines.push(
          "",
          id + " · max RPS loss " + limit + "% · **" + result.gate + "**",
        );
      if (allocations?.before && allocations.after)
        lines.push(
          "",
          id +
            " · sampled V8 allocation (bytes/request) " +
            number(allocations.before.bytesPerRequest) +
            " → " +
            number(allocations.after.bytesPerRequest),
        );
      for (const [name, { checks, limited }] of Object.entries(
        result.controls ?? {},
      )) {
        lines.push(
          "",
          id +
            " (" +
            name +
            ") 2 → 4 workers at 32 connections: " +
            checks
              .map((c) => percent(c.delta) + " (" + c.votes + "/6)")
              .join(", ") +
            (limited ? " · client limited" : ""),
        );
      }
    }
    lines.push("");
  }
  lines.push(
    "Deltas use the median of paired changes. MAD is median absolute deviation. Lower CPU time and latency are better.",
  );
  return { markdown: lines.join("\n") + "\n", warnings };
}

export function replay(dir) {
  const read = (name) =>
    JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
  const env = read("environment");
  if (env.method !== "node:http/v2")
    throw new Error("Historical report uses another methodology");
  const entries = read("samples").map((entry) => ({
    ...entry,
    result: evaluate(entry, env.quick),
  }));
  return render(env, entries).markdown;
}

export function report(dir, env, entries, final = false) {
  mkdirSync(dir, { recursive: true });
  const { markdown, warnings } = render(env, entries);
  function save(name, data) {
    const file = join(dir, name);
    writeFileSync(file + ".tmp", data);
    renameSync(file + ".tmp", file);
  }
  const json = (name, data) =>
    save(name + ".json", JSON.stringify(data, null, 2) + "\n");
  json("environment", env);
  json(
    "samples",
    entries.map(({ id, kind, samples, controls, limit, allocations }) => ({
      id,
      kind,
      samples,
      controls,
      allocations,
      limit,
    })),
  );
  json(
    "results",
    entries.map(({ id, kind, limit, result }) => ({
      id,
      kind,
      limit,
      ...result,
    })),
  );
  save("report.md", markdown);
  if (!final) return;
  if (env.event && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  console.log(markdown);
  for (const warning of warnings)
    console.warn("::warning title=Benchmark::" + warning);
}

// Write a fresh, explicitly incomplete report before either build starts.
export async function recordRun(dir, env, execute) {
  const entries = [];
  env.state = "incomplete";
  const save = () => report(dir, env, entries);
  save();
  try {
    await execute(async (stage, run) => {
      env.active = stage;
      save();
      const entry = await run();
      if (entry) entries.push(entry);
      delete env.active;
      save();
    });
    env.state = env.unavailable ? "unavailable" : "complete";
    return entries;
  } catch (error) {
    env.state = "failed";
    env.failure = { stage: env.active ?? "setup", message: error.message };
    delete env.active;
    throw error;
  } finally {
    report(dir, env, entries, true);
  }
}
