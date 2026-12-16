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
process.on("message", () => process.send(process.cpuUsage()));
process.once("disconnect", () => {
  server.close();
  server.closeAllConnections();
});
process.send(server.address().port);
