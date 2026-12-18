export function median(values) {
  if (!values.length || !values.every(Number.isFinite))
    throw new Error("Expected finite samples");
  const sorted = values.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor((sorted.length - 1) / 2)] +
      sorted[Math.floor(sorted.length / 2)]) /
    2
  );
}

function summarize(values) {
  const mid = median(values);
  return {
    count: values.length,
    median: mid,
    min: Math.min(...values),
    max: Math.max(...values),
    mad: median(values.map((x) => Math.abs(x - mid))),
  };
}

function change(rows, metric, lowerIsBetter, threshold) {
  const before = rows.map((r) => r.before[metric]),
    after = rows.map((r) => r.after[metric]);
  const ratios = before.map((a, i) => {
    const b = after[i];
    if (!(a > 0 && b > 0)) throw new Error("Invalid " + metric + " sample");
    return (100 * (b - a)) / a;
  });
  const delta = median(ratios);
  const gain = lowerIsBetter ? -delta : delta;
  const votes = after.filter(
    (v, i) => Math.sign(v - before[i]) === Math.sign(delta),
  ).length;
  let status = "Stable";
  if (Math.abs(gain) >= threshold || (threshold === 10 && gain <= -5)) {
    if (votes < Math.ceil((rows.length * 5) / 6)) status = "Inconclusive";
    else if (gain < 0 && gain > -threshold) status = "Watch";
    else if (gain < 0) status = gain <= -20 ? "Major regression" : "Regression";
    else status = gain >= 20 ? "Major improvement" : "Improvement";
  }
  return { delta, votes, status };
}

export function analyze(rows, kind, quick = false) {
  const summary = {};
  for (const name of Object.keys(rows[0])) {
    const values = {};
    for (const key of Object.keys(rows[0][name])) {
      values[key] = summarize(rows.map((row) => row[name][key]));
    }
    summary[name] = values;
  }
  const result = { summary };
  if (!summary.before || !summary.after) return result;
  const micro = kind === "micro";
  result.rate = change(rows, micro ? "ops" : "rps", false, micro ? 15 : 10);
  if (!micro) result.cpu = change(rows, "cpu", true, 10);
  if (quick) {
    result.rate.status = "Quick";
    if (result.cpu) result.cpu.status = "Quick";
  }
  return result;
}

export const regressed = (metric) =>
  ["Regression", "Major regression"].includes(metric?.status);

export const budgets = {
  plaintext: 3,
  json: 3,
  "json-1k": 3,
  "json-64k": 3,
  buffer: 3,
  readable: 5,
  file: 5,
  multipart: 5,
  gzip: 5,
  br: 5,
};

function over(metric, limit) {
  return metric.delta < -limit;
}

function needsRepeat(result, limit) {
  return (
    regressed(result.rate) ||
    regressed(result.cpu) ||
    (limit &&
      (over(result.rate, limit) ||
        result.rate.status === "Inconclusive" ||
        result.cpu.status === "Inconclusive"))
  );
}

function saturated(rows) {
  const { delta, votes } = change(rows, "rps", false, 10);
  return {
    delta,
    votes,
    confirmed: delta > 5 && votes >= Math.ceil((rows.length * 5) / 6),
  };
}

export async function control(run) {
  const samples = [await run()];
  if (saturated(samples[0]).confirmed) samples.push(await run());
  return samples;
}

// Recompute everything from samples so an archived report can be replayed.
export function evaluate(
  { kind, samples, controls = {}, limit },
  quick = false,
) {
  const series = samples.map((rows) => analyze(rows, kind, quick));
  const result = analyze(samples.flat(), kind, quick);
  if (series.length > 1) {
    for (const k of ["rate", "cpu"]) {
      if (!result[k]) continue;
      const confirmations = [...series, result].filter((x) =>
        regressed(x[k]),
      ).length;
      if (confirmations && confirmations !== series.length + 1)
        result[k].status = "Inconclusive";
    }
  }
  if (limit) {
    const all = [...series, result];
    const failed = all.filter((x) => over(x.rate, limit)).length;
    const unclear = all.some(
      (x) =>
        x.rate.status === "Inconclusive" ||
        x.cpu.status === "Inconclusive" ||
        (over(x.rate, limit) &&
          x.rate.votes < Math.ceil((x.summary.before.rps.count * 5) / 6)),
    );
    result.gate =
      unclear || (failed && failed !== all.length)
        ? "Inconclusive"
        : failed
          ? "Fail"
          : "Pass";
  }
  for (const [build, runs] of Object.entries(controls)) {
    const checks = runs.map(saturated);
    const limited =
      checks.length === 2 &&
      checks.every((x) => x.confirmed) &&
      saturated(runs.flat()).confirmed;
    (result.controls ??= {})[build] = { checks, limited };
    if (limited || checks.some((x) => x.confirmed)) {
      for (const m of [result.rate, result.cpu])
        if (m && m.status !== "Client limited")
          m.status = limited ? "Client limited" : "Inconclusive";
      if (limit) result.gate = "Inconclusive";
    }
  }
  return result;
}

export async function compare(run, kind, quick = false, limit) {
  const samples = [await run()];
  if (!quick && needsRepeat(analyze(samples[0], kind), limit))
    samples.push(await run());
  return { samples, result: evaluate({ kind, samples, limit }, quick) };
}
