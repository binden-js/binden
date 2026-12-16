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
    median: mid,
    min: Math.min(...values),
    max: Math.max(...values),
    mad: median(values.map((x) => Math.abs(x - mid))),
  };
}

function change(rows, metric, lowerIsBetter, threshold) {
  const before = rows.map((r) => r.before[metric]),
    after = rows.map((r) => r.after[metric]);
  const a = median(before),
    b = median(after);
  if (!(a > 0 && b > 0)) throw new Error("Invalid " + metric + " sample");
  const delta = (100 * (b - a)) / a;
  const gain = lowerIsBetter ? -delta : delta;
  const votes = after.filter(
    (v, i) => Math.sign(v - before[i]) === Math.sign(delta),
  ).length;
  let status = "Stable";
  if (Math.abs(gain) >= threshold) {
    if (votes < Math.ceil((rows.length * 5) / 6)) status = "Inconclusive";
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

// A repeat must independently confirm the same metric; never cherry-pick a run.
export async function compare(run, kind, quick) {
  const samples = [await run()];
  const first = analyze(samples[0], kind, quick);
  if (!regressed(first.rate) && !regressed(first.cpu))
    return { samples, result: first };
  samples.push(await run());
  const repeat = analyze(samples[1], kind, quick);
  const result = analyze(samples.flat(), kind, quick);
  for (const k of ["rate", "cpu"]) {
    if (!result[k]) continue;
    const confirmations = [first, repeat, result].filter((x) =>
      regressed(x[k]),
    ).length;
    if (confirmations > 0 && confirmations < 3)
      result[k].status = "Inconclusive";
  }
  return { samples, result };
}
