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

  it("normalizes media types without changing the supplied charset", () => {
    const text = new ContentType({
      type: " \tText/Plain\t ",
      charset: "UTF-8",
    });
    deepStrictEqual(text.type, "text/plain");
    deepStrictEqual(text.charset, "UTF-8");
    deepStrictEqual(text.toString(), "text/plain; charset=UTF-8");
    deepStrictEqual(ContentType.fromString(text.toString())?.charset, "utf-8");
    deepStrictEqual(
      new ContentType({ type: "Application/JSON" }).type,
      "application/json",
    );
  });

  it("normalizes multipart types and preserves case-sensitive boundaries", () => {
    for (const type of ["Multipart/Form-Data", "\t MULTIPART/FORM-DATA \t"]) {
      const value = new ContentType({
        type,
        boundary: "FoO",
        charset: "UTF-8",
      });
      deepStrictEqual(value.type, "multipart/form-data");
      deepStrictEqual(value.boundary, "FoO");
      deepStrictEqual(value.charset, null);
      deepStrictEqual(value.toString(), "multipart/form-data; boundary=FoO");
      const parsed = ContentType.fromString(value.toString());
      deepStrictEqual(parsed?.type, value.type);
      deepStrictEqual(parsed?.boundary, value.boundary);
    }
  });

  it("validates boundaries even for mixed-case multipart types", () => {
    const type = "Multipart/Form-Data";
    throws(() => new ContentType({ type }), TypeError);
    throws(() => new ContentType({ type, boundary: "FoO " }), TypeError);
  });

  it("agrees with the constructor on normalized media types and boundaries", () => {
    for (const type of [
      "application/json",
      " Text/Plain\t",
      "APPLICATION/XML",
    ]) {
      const parsed = ContentType.fromString(type);
      ok(parsed instanceof ContentType);
      deepStrictEqual(parsed.type, new ContentType({ type }).type);
    }
    for (const type of [
      "multipart/form-data",
      " \tMultipart/Form-Data ",
      "MULTIPART/FORM-DATA",
    ]) {
      for (const [boundary, wire] of [
        ["FoO", "FoO"],
        ["FoO=Bar", '"FoO=Bar"'],
      ]) {
        const direct = new ContentType({ type, boundary });
        const parsed = ContentType.fromString(type + "; boundary=" + wire);
        ok(parsed instanceof ContentType);
        deepStrictEqual(parsed.type, direct.type);
        deepStrictEqual(parsed.boundary, boundary);
        deepStrictEqual(parsed.toString(), direct.toString());
      }
      deepStrictEqual(
        ContentType.fromString(type + "; boundary=FoO; BOUNDARY=foo"),
        null,
      );
      deepStrictEqual(
        ContentType.fromString(type + "; boundary=FoO; bad"),
        null,
      );
    }
  });

  it("does not trust caller-supplied normalization markers", () => {
    const marker = Symbol("normalized");
    const options = {
      type: " \tMultipart/Form-DATA ",
      normalized: true,
      marker,
      [marker]: true,
    };
    throws(() => new ContentType(options), TypeError);
    throws(() => Reflect.construct(ContentType, [options, marker]), TypeError);
    const invalid = { ...options, boundary: "FoO " };
    throws(() => Reflect.construct(ContentType, [invalid, marker]), TypeError);
    throws(
      () => Reflect.construct(ContentType, [invalid, Symbol.for("normalized")]),
      TypeError,
    );
    const value = new ContentType({ ...options, boundary: "FoO" });
    deepStrictEqual(value.toString(), "multipart/form-data; boundary=FoO");
  });

  it("uses the same boundary grammar for construction and parsing", () => {
    const type = "multipart/form-data";
    for (const boundary of ["a", "a".repeat(70), " a b", "a'()+,_-./:=?b"]) {
      const value = new ContentType({ type, boundary });
      deepStrictEqual(
        ContentType.fromString(value.toString())?.boundary,
        boundary,
      );
    }
    for (const boundary of [
      "",
      "a".repeat(71),
      "a;b",
      "a ",
      " ",
      "a\tb",
      "é",
      "a\\b",
      'a"b',
    ]) {
      throws(() => new ContentType({ type, boundary }), TypeError);
      const quoted = boundary.replace(/["\\]/gu, "\\$&");
      deepStrictEqual(
        ContentType.fromString(type + '; boundary="' + quoted + '"'),
        null,
      );
    }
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

  it("round-trips quoted charsets including the US-ASCII alias with a colon", () => {
    const type = ContentType.fromString(
      'text/plain; charset="ISO_646.irv:1991"',
    );
    ok(type);
    deepStrictEqual(type.charset, "iso_646.irv:1991");
    deepStrictEqual(type.toString(), 'text/plain; charset="iso_646.irv:1991"');
    deepStrictEqual(
      ContentType.fromString(type.toString())?.charset,
      type.charset,
    );
  });

  it("quotes parameter values only when needed and escapes quoted pairs", () => {
    for (const [charset, expected] of [
      ["utf-8", "utf-8"],
      ["x!#$%&'*+.^_\x60|~-", "x!#$%&'*+.^_\x60|~-"],
      ['a\\b"c', '"a\\\\b\\"c"'],
      ["a\tb; c", '"a\tb; c"'],
    ]) {
      const type = new ContentType({ type: "text/plain", charset });
      deepStrictEqual(type.toString(), "text/plain; charset=" + expected);
      deepStrictEqual(
        ContentType.fromString(type.toString())?.charset,
        charset,
      );
    }
    for (const [boundary, expected] of [
      ["a'b", "a'b"],
      ["a b:c", '"a b:c"'],
      ["a=b", '"a=b"'],
    ]) {
      const type = new ContentType({ type: "multipart/form-data", boundary });
      deepStrictEqual(
        type.toString(),
        "multipart/form-data; boundary=" + expected,
      );
      deepStrictEqual(
        ContentType.fromString(type.toString())?.boundary,
        boundary,
      );
    }
  });

  it("rejects invalid control characters when serializing parameters", () => {
    for (const value of ["a\rb", "a\nb", "a\0b", "a\x7fb"]) {
      const text = new ContentType({ type: "text/plain", charset: value });
      throws(() => text.toString(), TypeError);
      throws(
        () => new ContentType({ type: "multipart/form-data", boundary: value }),
        TypeError,
      );
    }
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
