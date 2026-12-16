import { parseArgs } from "node:util";
import { cpus, availableParallelism } from "node:os";
import { join } from "node:path";
import { read, npm } from "../../scripts/common.mjs";
import { prepare, root } from "./builds.mjs";
import { scenarios, frameworks, supports } from "./scenarios.mjs";
import { compare, control, evaluate, budgets } from "./statistics.mjs";
import {
  series,
  startChild,
  microSeries,
  httpServer,
  controlSeries,
} from "./runner.mjs";
import { recordRun, replay } from "./report.mjs";
import { workflowRevisions } from "./revisions.mjs";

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
    stable: bool,
    replay: string,
  },
});
if (options.replay) {
  process.stdout.write(replay(options.replay));
} else await main();

async function main() {
  const {
    frameworks: manual,
    quick = false,
    stable,
    ci,
    micro,
    scenario,
    full,
  } = options;
  const dir = join(root, "benchmarks/results");
  const settings = {
    rounds: stable ? 10 : quick ? 2 : 6,
    warmup: quick ? 1 : 2,
    duration: stable ? 5 : quick ? 1 : 3,
    load: { connections: 32, workers: 2, pipelining: 1 },
  };
  const env = {
    method: "node:http/v2",
    created: new Date().toISOString(),
    node: process.version,
    platform: process.platform + " " + process.arch,
    cpu: cpus()[0]?.model,
    cores: availableParallelism(),
    builds: [],
    settings,
    quick,
    frameworks: manual,
    stable,
    micro: {
      rounds: settings.rounds,
      warmup: quick ? 20 : 80,
      duration: quick ? 30 : 120,
    },
  };
  const entries = await recordRun(dir, env, async (step) => {
    if (
      (options.only && !manual) ||
      (manual && (options.base || options.head || micro || ci || stable)) ||
      ((ci || stable) &&
        (quick || scenario || micro || full || options.base)) ||
      (ci && (stable || options.head))
    )
      throw new Error("Incompatible benchmark options");
    const names = options.only?.split(",") ?? frameworks;
    if (
      names.some((name) => !frameworks.includes(name)) ||
      new Set(names).size !== names.length
    )
      throw new Error("Choose unique frameworks from " + frameworks.join(", "));
    const selected = scenario?.split(",");
    const cases = scenarios.filter((s) =>
      stable
        ? Object.hasOwn(budgets, s.id)
        : (!manual || s.common) &&
          (selected ? selected.includes(s.id) : !s.extended || full),
    );
    if (
      !micro &&
      (!cases.length || selected?.some((id) => !cases.some((s) => s.id === id)))
    )
      throw new Error("Unknown or unsupported HTTP scenario");
    const revisions = ci
      ? workflowRevisions()
      : {
          base: stable ? "v4.0.0-rc.7" : options.base,
          head: stable ? (options.head ?? "HEAD") : options.head,
        };
    env.requested = {
      base: revisions.base ?? "(none)",
      head: revisions.head ?? "working tree",
    };
    env.head = revisions.prHead;
    env.event = revisions.event;
    env.npm = npm(["--version"]).trim();
    if ((stable || ci) && (env.node !== "v24.24.0" || env.npm !== "11.21.3"))
      throw new Error("Expected Node 24.24.0 and npm 11.21.3");
    if (manual) {
      const manifest = read(join(root, "benchmarks/package.json"));
      env.versions = Object.fromEntries(
        Object.keys(manifest.devDependencies).map((name) => [
          name,
          read(join(root, "benchmarks/node_modules", name, "package.json"))
            .version,
        ]),
      );
    }
    let prepared;
    try {
      await step("build", async () => {
        prepared = prepare(revisions.base, revisions.head);
        env.unavailable = prepared.unavailable;
        env.builds = prepared.builds.map(({ label, sha }) => ({ label, sha }));
      });
      const { builds } = prepared;
      if (env.unavailable) return;
      const participants = manual
        ? names.map((name) => ({ name, label: name, root }))
        : builds;
      if (!micro)
        for (const s of cases) {
          const active = participants.filter(({ name }) => supports(name, s));
          if (!active.length) {
            if (selected)
              throw new Error("No supported implementation for " + s.id);
            continue;
          }
          await step("http " + s.id, async () => {
            const limit = stable ? budgets[s.id] : undefined;
            const { samples } = await compare(
              () => series(active, (p) => httpServer(p, s), settings),
              "http",
              quick,
              limit,
            );
            const controls = {};
            if (
              !quick &&
              !manual &&
              (stable || ["plaintext", "json-64k", "gzip"].includes(s.id))
            ) {
              for (const b of builds)
                controls[b.label] = await control(() =>
                  controlSeries(b, s, settings),
                );
            }
            const allocations = {};
            if (stable) {
              for (const b of builds) {
                const server = await httpServer(b, s);
                try {
                  allocations[b.label] = await server.profile(settings);
                } finally {
                  await server.stop();
                }
              }
            }
            const entry = {
              kind: "http",
              id: s.id,
              samples,
              limit,
              controls,
              allocations,
            };
            const result = evaluate(entry, quick);
            console.log(
              "http",
              s.id,
              result.rate?.status ?? "complete",
              result.gate ?? "",
            );
            return { ...entry, result };
          });
        }
      if (micro || ci || (full && !manual && !selected)) {
        const discovery = await startChild(
          "./micro-worker.mjs",
          builds[0].root,
        );
        const ids = discovery.ready;
        await discovery.stop();
        for (const id of micro && selected ? selected : ids) {
          if (!ids.includes(id))
            throw new Error("Unknown microbenchmark " + id);
          await step("micro " + id, async () => ({
            id,
            kind: "micro",
            ...(await compare(
              () => microSeries(builds, id, env.micro),
              "micro",
              quick,
            )),
          }));
        }
      }
    } finally {
      prepared?.clean();
    }
  });
  if (
    stable &&
    (entries.length !== Object.keys(budgets).length ||
      entries.some((e) => e.result.gate !== "Pass"))
  )
    process.exitCode = 1;
}
