import { once } from "node:events";
import { bindenServer } from "./binden.mjs";
import { frameworkServer } from "./frameworks.mjs";
import { scenarios } from "./scenarios.mjs";

const [name, id] = process.argv.slice(2);
const scenario = scenarios.find((s) => s.id === id);
const server =
  name === "binden"
    ? await bindenServer(process.cwd(), scenario)
    : await frameworkServer(name, scenario);
server.keepAliveTimeout = 60_000;
server.listen(0, "127.0.0.1");
await once(server, "listening");
// Only a separate diagnostic process is ever sampled.
let session;
process.on("message", async (message) => {
  if (message === "cpu") return process.send(process.cpuUsage());
  if (message === "start-sampling") {
    const { Session } = await import("node:inspector/promises");
    session = new Session();
    session.connect();
    await session.post("HeapProfiler.startSampling", {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    process.send("sampling");
    return;
  }
  const { profile } = await session.post("HeapProfiler.stopSampling");
  session.disconnect();
  let bytes = 0;
  const sites = [];
  function visit({ selfSize, callFrame, children }) {
    if (selfSize) {
      bytes += selfSize;
      sites.push({
        bytes: selfSize,
        name: callFrame.functionName,
        url: callFrame.url,
        line: callFrame.lineNumber + 1,
      });
    }
    children.forEach(visit);
  }
  visit(profile.head);
  process.send({
    bytes,
    sites: sites.sort((a, b) => b.bytes - a.bytes).slice(0, 10),
  });
});
process.once("disconnect", () => {
  server.close();
  server.closeAllConnections();
});
process.send(server.address().port);
