import { deepStrictEqual, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { it } from "node:test";

it("keeps valid cookies in the default 500 response and serves the next request", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "test/invalid-cookie.ts"],
    { encoding: "utf8", timeout: 5000 },
  );

  strictEqual(status, 0, stderr);
  deepStrictEqual(JSON.parse(stdout), {
    status: 500,
    body: "",
    cookies: [
      "existing=1",
      "first=1; Path=/; HttpOnly; SameSite=Lax",
      "last=2; Path=/; HttpOnly; SameSite=Lax",
    ],
    next: [200, "healthy"],
  });
});
