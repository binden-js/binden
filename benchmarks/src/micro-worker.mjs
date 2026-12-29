import { loadBuild } from "./binden.mjs";
import { operations, measureOperation } from "./micro.mjs";

const { binden } = await loadBuild(process.cwd());
const cases = operations(binden);
process.on("message", ({ id, ms }) =>
  process.send(measureOperation(cases.get(id), ms)),
);
process.send([...cases.keys()]);
