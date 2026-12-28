import { ok } from "node:assert";
import { once } from "node:events";
import type { Server } from "node:http";
import { Server as SecureServer } from "node:https";

export async function listen(server: Server | SecureServer): Promise<string> {
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  ok(address !== null && typeof address !== "string");
  const protocol = server instanceof SecureServer ? "https" : "http";
  return `${protocol}://127.0.0.1:${address.port}`;
}

export async function close(server: Server | SecureServer): Promise<void> {
  const closed = server[Symbol.asyncDispose]();
  server.closeAllConnections();
  await closed;
}
