import { deepStrictEqual, ok, throws } from "node:assert";
import { describe, it } from "node:test";

import { ContentType } from "../../index.js";

describe("ContentType", () => {
  it("constructor", () => {
    const type = "video/mp4";
    const ct = new ContentType({ type });
    deepStrictEqual(ct.type, type);
    deepStrictEqual(ct.charset, null);
    deepStrictEqual(ct.boundary, null);
    deepStrictEqual(ct.toString(), type);

    throws(
      () => new ContentType({ type: "multipart/form-data" }),
      new TypeError("`boundary` is missing"),
    );
  });

  it("constructor(with charset)", () => {
    const type = "text/plain";
    const charset = "UTF-8";
    const boundary = "__boundary";
    const ct = new ContentType({ type, charset, boundary });
    deepStrictEqual(ct.type, type);
    deepStrictEqual(ct.charset, charset);
    deepStrictEqual(ct.boundary, null);
    deepStrictEqual(ct.toString(), `${type}; charset=${charset}`);
  });

  it("constructor(with boundary)", () => {
    const type = "multipart/form-data";
    const charset = "UTF-8";
    const boundary = "__boundary";
    const ct = new ContentType({ type, charset, boundary });
    deepStrictEqual(ct.type, type);
    deepStrictEqual(ct.charset, null);
    deepStrictEqual(ct.boundary, boundary);
    deepStrictEqual(ct.toString(), `${type}; boundary=${boundary}`);
  });

  it("ContentType.fromString()", () => {
    const input = ` text/html `;
    const parsed = ContentType.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "text/html");
    deepStrictEqual(parsed.charset, null);
    deepStrictEqual(parsed.boundary, null);
    deepStrictEqual(parsed.toString(), "text/html");
  });

  it("ContentType.fromString() (charset)", () => {
    const input = ` text/html ;   charset  =  utf-8  `;
    const parsed = ContentType.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "text/html");
    deepStrictEqual(parsed.charset, "utf-8");
    deepStrictEqual(parsed.boundary, null);
    deepStrictEqual(parsed.toString(), "text/html; charset=utf-8");
  });

  it("ContentType.fromString() (with quoted charset)", () => {
    const input = ` text/html ;   charset  =  "UtF-8"  `;
    const parsed = ContentType.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "text/html");
    deepStrictEqual(parsed.charset, "utf-8");
    deepStrictEqual(parsed.boundary, null);
    deepStrictEqual(parsed.toString(), "text/html; charset=utf-8");
  });

  it("ContentType.fromString() (with boudary)", () => {
    const input = `  multipart/form-data  ; boundary  =  something  `;
    const parsed = ContentType.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "multipart/form-data");
    deepStrictEqual(parsed.charset, null);
    deepStrictEqual(parsed.boundary, "something");
    deepStrictEqual(
      parsed.toString(),
      "multipart/form-data; boundary=something",
    );
  });

  it("ContentType.fromString() (with empty charset)", () => {
    const input = `text/plain; charset=""`;
    const parsed = ContentType.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "text/plain");
    deepStrictEqual(parsed.boundary, null);
    deepStrictEqual(parsed.charset, null);
    deepStrictEqual(parsed.toString(), "text/plain");
  });

  it("ContentType.fromString() (invalid input)", () => {
    deepStrictEqual(ContentType.fromString(), null);
    deepStrictEqual(ContentType.fromString(""), null);
    deepStrictEqual(ContentType.fromString(";"), null);
    deepStrictEqual(ContentType.fromString(`  multipart/form-data   `), null);
  });

  it("skips empty slots while validating nonempty multipart parameters", () => {
    for (const params of [
      "; boundary=x;",
      "; boundary=x;; note=1",
      "; ; boundary=x",
      ";;\tboundary=x; ;",
    ]) {
      deepStrictEqual(
        ContentType.fromString("multipart/form-data" + params)?.boundary,
        "x",
      );
    }
    deepStrictEqual(
      ContentType.fromString("text/plain;; charset=UTF-8;")?.charset,
      "utf-8",
    );
    for (const params of [
      ";; =x",
      ";; bad",
      ";; note=",
      ';; note="abc',
      ';; note="abc\\"',
      ";; BOUNDARY=x",
    ]) {
      const value = "multipart/form-data; boundary=x" + params;
      deepStrictEqual(ContentType.fromString(value), null, value);
    }
  });

  it("parses every parameter, preserving quoted boundaries", () => {
    const type = ContentType.fromString(
      'multipart/form-data; a="x;\\"y"; BOUNDARY="a=b"; charset=utf-8',
    );
    deepStrictEqual(type?.boundary, "a=b");
    deepStrictEqual(ContentType.fromString(type?.toString())?.boundary, "a=b");
    deepStrictEqual(
      ContentType.fromString('text/plain; note=";"; charset=UTF-8')?.charset,
      "utf-8",
    );
    deepStrictEqual(
      ContentType.fromString("text/plain; charset=UTF-8; charset=ascii; bad")
        ?.charset,
      "utf-8",
    );
    deepStrictEqual(
      ContentType.fromString('multipart/form-data; boundary="x "'),
      null,
    );
  });
});
