import { createRequire } from "node:module";
import { resolve } from "node:path";

// The old suite checks the exact SocketError class of its npm Undici.
// On newer Node, the bundled dispatcher may otherwise be installed first.
const require = createRequire(resolve("package.json"));
const { Agent, setGlobalDispatcher } = require("undici");
setGlobalDispatcher(new Agent());
