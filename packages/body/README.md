# @binden/body ![CI Status](https://github.com/binden-js/body/workflows/CI/badge.svg) [![version](https://img.shields.io/github/package-json/v/binden-js/body?style=plastic)](https://github.com/binden-js/body) [![Known Vulnerabilities](https://snyk.io/test/github/binden-js/body/badge.svg)](https://snyk.io/test/github/binden-js/body) [![Coverage Status](https://coveralls.io/repos/github/binden-js/body/badge.svg?branch=main)](https://coveralls.io/github/binden-js/body?branch=main) [![code style: prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg)](https://github.com/prettier/prettier) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md) [![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release) [![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow.svg)](https://conventionalcommits.org) ![GitHub top language](https://img.shields.io/github/languages/top/binden-js/body) ![node version](https://img.shields.io/node/v/@binden/body) ![npm downloads](https://img.shields.io/npm/dt/@binden/body)

[Binden](https://github.com/binden-js/binden) body parser middleware. Supports the following [content types](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Type)

- `application/json`
- `application/x-www-form-urlencoded`
- `text/plain`

and any combination of the following [encodings](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Encoding)

- `br`
- `x-gzip`
- `gzip`
- `deflate`

Coding names are case-insensitive. The parser decodes in reverse order and skips `identity`. For supported media types, an unsupported coding anywhere in the list returns HTTP 415 before the application parser runs.

## Installation

```bash
npm install @binden/body
```

## Usage

```typescript check
import { Binden, Router } from "binden";
import bodyParser from "@binden/body";

const app = new Binden();
app.use(
  "/deposit",
  new Router().post(bodyParser, (context) => {
    if (context.request.body === undefined) return context.status(400).send();
    return context.status(204).send();
  }),
);
app.createServer().listen(3000);
```

### Custom `parse` function

Install `ajv` to use this example. Its JTD parser returns `undefined` when
the input does not match the schema. The route handles that result explicitly.

```typescript check
import { Binden, Router } from "binden";
import { Ajv, type JTDDataType } from "ajv/dist/jtd.js";
import { BodyParser } from "@binden/body";

const schema = {
  properties: { username: { type: "string" }, password: { type: "string" } },
  additionalProperties: false,
} as const;
const parse = new Ajv().compileParser<JTDDataType<typeof schema>>(schema);
const parser = new BodyParser({ parse });
const app = new Binden();
app.use(
  "/login",
  new Router().post(parser, (context) => {
    if (context.request.content_type?.type !== "application/json")
      return context.status(415).send();
    if (context.request.body === undefined) return context.status(400).send();
    return context.text("Valid login data");
  }),
);
app.createServer().listen(3000);
```

### Test

```bash
npm test
```
