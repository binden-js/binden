import { deepStrictEqual, ok } from "node:assert";
import { describe, it } from "node:test";

import { Authorization } from "../../index.js";

describe("Authorization", () => {
  it("constructor", () => {
    const type = "Bearer";
    const credentials = "credentials";
    const authorization = new Authorization({ type, credentials });
    deepStrictEqual(authorization.type, type);
    deepStrictEqual(authorization.credentials, credentials);
    deepStrictEqual(authorization.toString(), `${type} ${credentials}`);
  });

  it("constructor (no `credentials`)", () => {
    const type = "AWS4-HMAC-SHA256";
    const authorization = new Authorization({ type });
    deepStrictEqual(authorization.type, type);
    deepStrictEqual(authorization.credentials, null);
    deepStrictEqual(authorization.toString(), type);
  });

  it("Authorization.fromString()", () => {
    deepStrictEqual(Authorization.fromString(), null);
    deepStrictEqual(Authorization.fromString(""), null);
    deepStrictEqual(Authorization.fromString("Unknown"), null);
    deepStrictEqual(Authorization.fromString("Unknown token"), null);
    deepStrictEqual(Authorization.isValidType("Unknown"), false);
    deepStrictEqual(Authorization.isValidType(), false);
    const input = "Bearer credentials";
    const parsed = Authorization.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "Bearer");
    deepStrictEqual(parsed.credentials, "credentials");
    deepStrictEqual(parsed.toString(), input);
  });

  for (const type of [
    "AWS4-HMAC-SHA256",
    "Basic",
    "Bearer",
    "Digest",
    "HOBA",
    "Mutual",
    "OAuth",
    "SCRAM-SHA-1",
    "SCRAM-SHA-256",
    "vapid",
  ]) {
    it(`Authorization.fromString() parses ${type} case-insensitively`, () => {
      const credentials = "AbC.dEf==";
      const mixed =
        type.slice(0, 1).toLowerCase() + type.slice(1).toUpperCase();
      for (const scheme of [
        type,
        type.toLowerCase(),
        type.toUpperCase(),
        mixed,
      ]) {
        for (const value of [scheme, "  " + scheme + "   "]) {
          const bare = Authorization.fromString(value);
          ok(bare);
          deepStrictEqual(bare.type, type);
          deepStrictEqual(bare.credentials, null);
          deepStrictEqual(bare.toString(), type);
        }
        const parsed = Authorization.fromString(`${scheme} ${credentials}`);
        ok(parsed, scheme);
        deepStrictEqual(parsed.type, type);
        deepStrictEqual(parsed.credentials, credentials);
        deepStrictEqual(parsed.toString(), `${type} ${credentials}`);
        deepStrictEqual(Authorization.isValidType(scheme), scheme === type);
      }
    });
  }

  it("Authorization.fromString() preserves all Digest parameters", () => {
    const credentials = 'username="Jane Doe",  realm="example", nonce="abc=="';
    const input = `Digest ${credentials}`;
    const parsed = Authorization.fromString(input);
    ok(parsed);
    deepStrictEqual(parsed.type, "Digest");
    deepStrictEqual(parsed.credentials, credentials);
    deepStrictEqual(parsed.toString(), input);
  });

  it("Authorization.fromString() skips extra spaces after Bearer", () => {
    const parsed = Authorization.fromString("Bearer   token==");
    ok(parsed);
    deepStrictEqual(parsed.type, "Bearer");
    deepStrictEqual(parsed.credentials, "token==");
    deepStrictEqual(parsed.toString(), "Bearer token==");
  });
});
