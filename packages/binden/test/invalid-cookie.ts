import fetch from "node-fetch";
import { Binden, Cookie } from "../index.js";
import { close, listen } from "./server.js";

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
try {
  const response = await fetch(url);
  const body = await response.text();
  const next = await fetch(`${url}/health`);
  process.stdout.write(
    JSON.stringify({
      status: response.status,
      body,
      cookies: response.headers.raw()["set-cookie"],
      next: [next.status, await next.text()],
    }),
  );
} finally {
  await close(server);
}
