import { deepStrictEqual, throws } from "node:assert";
import { describe, it } from "node:test";

import { BindenError, ContentEncoding } from "../../index.js";

describe("ContentEncoding", () => {
  it("constructor", () => {
    const encoding = "br";
    const ac = new ContentEncoding({ encoding });
    deepStrictEqual(ac.encoding, encoding);
    deepStrictEqual(ac.toString(), encoding);
  });

  it("ContentEncoding.fromString()", () => {
    deepStrictEqual(ContentEncoding.fromString(), []);
    deepStrictEqual(ContentEncoding.fromString(""), []);
    const input = " X-GZIP , Br , identity, DEFLATE ";
    const parsed = ContentEncoding.fromString(input);
    deepStrictEqual(parsed.length, 3);

    deepStrictEqual(parsed[0].encoding, "deflate");
    deepStrictEqual(parsed[0].toString(), "deflate");

    deepStrictEqual(parsed[1].encoding, "br");
    deepStrictEqual(parsed[1].toString(), "br");

    deepStrictEqual(parsed[2].encoding, "x-gzip");
    deepStrictEqual(parsed[2].toString(), "x-gzip");
  });

  it("rejects the entire list on an unknown content coding", () => {
    deepStrictEqual(ContentEncoding.fromString(" IDENTITY "), []);
    deepStrictEqual(ContentEncoding.fromString("COMPRESS").map(String), [
      "compress",
    ]);
    for (const value of ["unknown", "unknown, gzip", "gzip, unknown"]) {
      throws(
        () => ContentEncoding.fromString(value),
        (error) => error instanceof BindenError && error.status === 415,
      );
    }
  });
});
