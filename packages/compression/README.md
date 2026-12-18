# @binden/compression ![CI Status](https://github.com/binden-js/compression/workflows/CI/badge.svg) [![version](https://img.shields.io/github/package-json/v/binden-js/compression?style=plastic)](https://github.com/binden-js/compression/releases) [![Known Vulnerabilities](https://snyk.io/test/github/binden-js/compression/badge.svg)](https://snyk.io/test/github/binden-js/compression) [![Coverage Status](https://coveralls.io/repos/github/binden-js/compression/badge.svg?branch=main)](https://coveralls.io/github/binden-js/compression?branch=main) [![code style: prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg)](https://github.com/prettier/prettier) [![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md) [![semantic-release](https://img.shields.io/badge/semantic--release-conventional--commits-e10079.svg?logo=semantic-release)](https://github.com/semantic-release/semantic-release) [![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow.svg)](https://conventionalcommits.org) ![GitHub top language](https://img.shields.io/github/languages/top/binden-js/compression) ![node version](https://img.shields.io/node/v/@binden/compression) ![npm downloads](https://img.shields.io/npm/dt/@binden/compression)

[Binden](https://github.com/binden-js/binden) compression middleware (supports `br`, `gzip` and `deflate`).

## Installation

```bash
npm install @binden/compression
```

## Usage

```typescript
import Compression from "@binden/compression";

app.use(Compression);
```

Automatic negotiation prefers Brotli when `Accept-Encoding` is absent. An empty header requests an uncompressed response. Equal weights follow client order. The first valid weight for a coding wins, including the aliases `x-gzip` for `gzip` and `x-compress` for `compress`. A fixed format also respects client restrictions. If neither a supported format nor identity is acceptable, the response is HTTP 406. Responses vary on `Accept-Encoding`.

HEAD selects the same representation as GET without compressing a body. For dynamic compression, the original content length is omitted. When a representation is refused, `await context.send(stream)` passes the 406 error to Binden’s error handler. Direct writes and piped streams receive an empty 406 response. A cancelled source can report `ERR_STREAM_PREMATURE_CLOSE` to the Node.js pipeline callback.

### Test

```bash
npm test
```

### Coverage

```bash
npm run coverage
```
