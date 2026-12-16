import { parseArgs } from "node:util";
import { cpus, availableParallelism } from "node:os";
import { join } from "node:path";
import { read, npm } from "../../scripts/common.mjs";
import { prepare, root } from "./builds.mjs";
import { scenarios, frameworks, supports } from "./scenarios.mjs";
import { compare } from "./statistics.mjs";
import { series, startChild, httpServer } from "./runner.mjs";
import { report } from "./report.mjs";

const string = { type: "string" },
  bool = { type: "boolean" };
const { values: options } = parseArgs({
  options: {
    base: string,
    head: string,
    scenario: string,
    quick: bool,
    full: bool,
    frameworks: bool,
    only: string,
    micro: bool,
    ci: bool,
  },
});
const manual = !!options.frameworks,
  quick = !!options.quick;
if (
  (options.only && !manual) ||
  (manual && (options.base || options.head || options.micro || options.ci)) ||
  (options.micro && options.ci)
)
  throw new Error(
    "Use --only with --frameworks, separate from --base, --micro and --ci",
  );
if (options.ci && (!options.base || !options.head || quick || options.scenario))
  throw new Error("CI requires both revisions and the complete PR suite");
const names = options.only?.split(",") ?? frameworks;
if (
  names.some((name) => !frameworks.includes(name)) ||
  new Set(names).size !== names.length
)
  throw new Error("Choose unique frameworks from " + frameworks.join(", "));
const selected = options.scenario?.split(",");
const cases = scenarios.filter(
  (s) =>
    (!manual || s.common) &&
    (selected ? selected.includes(s.id) : !s.extended || options.full),
);
if (
  !options.micro &&
  (!cases.length || selected?.some((id) => !cases.some((s) => s.id === id)))
)
  throw new Error("Unknown or unsupported HTTP scenario");

const settings = {
  rounds: quick ? 2 : 6,
  warmup: quick ? 1 : 2,
  duration: quick ? 1 : 3,
  load: { connections: 32, workers: 2, pipelining: 1 },
};
const micro = {
  rounds: settings.rounds,
  warmup: quick ? 20 : 80,
  duration: quick ? 30 : 120,
};
const manifest = read(join(root, "benchmarks/package.json"));
const installed = Object.keys({
  ...manifest.dependencies,
  ...(manual ? manifest.devDependencies : {}),
});
const { builds, clean } = prepare(options.base, options.head);
try {
  const env = {
    created: new Date().toISOString(),
    node: process.version,
    npm: npm(["--version"]).trim(),
    platform: process.platform + " " + process.arch,
    cpu: cpus()[0]?.model,
    cores: availableParallelism(),
    builds: builds.map(({ label, sha }) => ({ label, sha })),
    head: options.ci ? process.env.PR_HEAD : undefined,
    settings,
    micro,
    quick,
    frameworks: manual,
    versions: Object.fromEntries(
      installed.map((name) => [
        name,
        read(join(root, "benchmarks/node_modules", name, "package.json"))
          .version,
      ]),
    ),
  };
  const entries = [];
  const record = async (id, kind, run) => {
    const data = await compare(run, kind, quick);
    entries.push({ id, kind, ...data });
    console.log(kind, id, data.result.rate?.status ?? "complete");
  };
  if (builds.length && !options.micro) {
    const participants = manual
      ? names.map((name) => ({ name, label: name, root }))
      : builds;
    for (const s of cases) {
      const active = participants.filter(({ name }) => supports(name, s));
      if (!active.length) {
        if (selected)
          throw new Error("No supported implementation for " + s.id);
        continue;
      }
      await record(s.id, "http", () =>
        series(active, (p) => httpServer(p, s), settings),
      );
    }
  }
  if (
    builds.length &&
    (options.micro || options.ci || (options.full && !manual && !selected))
  ) {
    const workers = new Map();
    try {
      for (const b of builds)
        workers.set(b.label, await startChild("./micro-worker.mjs", b.root));
      const ids = workers.values().next().value.ready;
      const list = options.micro && selected ? selected : ids;
      for (const id of list) {
        if (!ids.includes(id)) throw new Error("Unknown microbenchmark " + id);
        await record(id, "micro", () =>
          series(
            builds,
            ({ label }) => ({
              measure: (ms) => workers.get(label).read({ id, ms }),
            }),
            micro,
          ),
        );
      }
    } finally {
      await Promise.all([...workers.values()].map((w) => w.stop()));
    }
  }
  report(join(root, "benchmarks/results"), env, entries);
} finally {
  clean();
}
