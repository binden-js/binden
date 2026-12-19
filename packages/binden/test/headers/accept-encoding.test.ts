import { deepStrictEqual } from "node:assert";
import { describe, it } from "node:test";

import { AcceptEncoding } from "../../index.js";

describe("AcceptEncoding", () => {
  it("constructor", () => {
    const encoding = "br";
    const q_value = 0.02;
    const ac = new AcceptEncoding({ encoding, q_value });
    deepStrictEqual(ac.encoding, encoding);
    deepStrictEqual(ac.q_value, q_value);
    deepStrictEqual(ac.toString(), `${encoding};q=${q_value}`);
  });

  it("constructor (no `q_value`)", () => {
    const encoding = "br";
    const ac = new AcceptEncoding({ encoding });
    deepStrictEqual(ac.encoding, encoding);
    deepStrictEqual(ac.q_value, null);
    deepStrictEqual(ac.toString(), encoding);
  });

  it("AcceptEncoding.fromString()", () => {
    deepStrictEqual(AcceptEncoding.fromString(), []);
    deepStrictEqual(AcceptEncoding.fromString(""), []);
    deepStrictEqual(AcceptEncoding.fromString([]), []);
    deepStrictEqual(AcceptEncoding.fromString([""]), []);
    deepStrictEqual(AcceptEncoding.fromString(["", ""]), []);

    const input =
      " deflate , gzip;q=0.3,x-gzip ;q= 0.4 , *;q=0.54 , identity;q=0.1, br;q=1,compress;q=0.7, ignored;q=2";
    const parsed = AcceptEncoding.fromString(input);
    deepStrictEqual(parsed.length, 6);

    deepStrictEqual(parsed[0].encoding, "deflate");
    deepStrictEqual(parsed[0].q_value, null);
    deepStrictEqual(parsed[0].toString(), "deflate");

    deepStrictEqual(parsed[1].encoding, "br");
    deepStrictEqual(parsed[1].q_value, 1);
    deepStrictEqual(parsed[1].toString(), "br;q=1");

    deepStrictEqual(parsed[2].encoding, "compress");
    deepStrictEqual(parsed[2].q_value, 0.7);
    deepStrictEqual(parsed[2].toString(), "compress;q=0.7");

    deepStrictEqual(parsed[3].encoding, "*");
    deepStrictEqual(parsed[3].q_value, 0.54);
    deepStrictEqual(parsed[3].toString(), "*;q=0.54");

    deepStrictEqual(parsed[4].encoding, "gzip");
    deepStrictEqual(parsed[4].q_value, 0.3);
    deepStrictEqual(parsed[4].toString(), "gzip;q=0.3");

    deepStrictEqual(parsed[5].encoding, "identity");
    deepStrictEqual(parsed[5].q_value, 0.1);
    deepStrictEqual(parsed[5].toString(), "identity;q=0.1");
  });

  it("resolves x-compress before deduplicating codings", () => {
    const parsed = AcceptEncoding.fromString("X-COMPRESS;q=0, compress, GZIP");
    deepStrictEqual(parsed.map(String), ["gzip", "compress;q=0"]);
  });

  it("validates weights and takes the first valid coding before sorting", () => {
    const parsed = AcceptEncoding.fromString([
      "GZip;Q=bad, gzip;q=0, x-gzip",
      "BR;q=1.000, deflate;q=1.01, *;q=-1, identity;q=0.1111",
    ]);
    deepStrictEqual(parsed.map(String), ["br;q=1", "gzip;q=0"]);
  });
});
