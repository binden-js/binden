import { deepStrictEqual, strictEqual } from "node:assert";
import { it } from "node:test";
import fetch from "node-fetch";
import { Binden, Cookie } from "../index.js";
import { close, listen } from "./server.js";

it("keeps valid cookies in the default 500 response and serves the next request", async (t) => {
  const server = new Binden()
    .use("/", (ct) => {
      ct.response.setHeader("Set-Cookie", "existing=1");
      ct.response.cookies
        .add(new Cookie({ key: "first", value: "1" }))
        .add(new Cookie({ key: "session", value: "Тест" }))
        .add(new Cookie({ key: "last", value: "2" }));
      return ct.text("ok");
    })
    .use("/health", (ct) => ct.text("healthy"))
    .createServer();
  const url = await listen(server);
  t.after(() => close(server));

  const response = await fetch(url);
  strictEqual(response.status, 500);
  strictEqual(await response.text(), "");
  deepStrictEqual(response.headers.raw()["set-cookie"], [
    "existing=1",
    "first=1; Path=/; HttpOnly; SameSite=Lax",
    "last=2; Path=/; HttpOnly; SameSite=Lax",
  ]);

  const next = await fetch(`${url}/health`);
  strictEqual(next.status, 200);
  strictEqual(await next.text(), "healthy");
});
