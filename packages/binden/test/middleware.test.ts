import { deepStrictEqual } from "node:assert";
import { describe, it } from "node:test";

import { Middleware } from "../index.js";

class CustomMiddleware extends Middleware {
  public i = 0;
  public run(): void {
    this.i += 1;
  }
}

describe("Middleware", () => {
  it("constructor (default values)", () => {
    const middleware = new CustomMiddleware();
    deepStrictEqual(middleware.disabled, false);
    deepStrictEqual(middleware.ignore_errors, false);
  });

  it("constructor (disabled)", () => {
    const middleware = new CustomMiddleware({ disabled: true });
    deepStrictEqual(middleware.disabled, true);
    middleware.disabled = false;
    deepStrictEqual(middleware.disabled, false);
    deepStrictEqual(middleware.ignore_errors, false);
  });

  it("constructor (ignore errors)", () => {
    const middleware = new CustomMiddleware({ ignore_errors: true });
    deepStrictEqual(middleware.ignore_errors, true);
    middleware.ignore_errors = false;
    deepStrictEqual(middleware.ignore_errors, false);
    deepStrictEqual(middleware.disabled, false);
  });

  it("constructor (ignore errors and disabled)", () => {
    const middleware = new CustomMiddleware({
      disabled: true,
      ignore_errors: true,
    });
    deepStrictEqual(middleware.disabled, true);
    deepStrictEqual(middleware.ignore_errors, true);
    middleware.disabled = false;
    deepStrictEqual(middleware.disabled, false);
    middleware.ignore_errors = false;
    deepStrictEqual(middleware.ignore_errors, false);
  });
});
