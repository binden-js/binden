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

HEAD describes the GET representation without compressing a body. Dynamic compression weakens strong ETags and removes the original length and digest fields. An accepted pre-encoded response keeps its bytes and validators. Status 205 has no content.

`sendFile()` checks encoding availability before returning 304. It applies a range to a successful GET when the selected bytes are available without dynamic compression. An `If-Range` condition requires an exact strong ETag match. Dates result in a full response because a file timestamp cannot rule out multiple changes in the same second.

On refusal, `await context.send(stream)` passes a 406 error to Binden’s error handler. Direct writes and pipes receive an empty 406 response. With `context.send(context.request)` or `context.request.pipe(context.response)`, the server can finish reading the upload and reuse the connection. Node.js controls cancellation in `pipeline()`. Its callback may receive `ERR_STREAM_PREMATURE_CLOSE`, and destroying the incoming request can close the socket before the response reaches the client.

Compression starts on the first write, nonempty end, explicit `writeHead()` or `flushHeaders()`. If identity is forbidden for a file range, the server can ignore Range and send the complete compressed file with HTTP 200.

`await context.send(stream)` waits for HTTP `finish`. If the source closes prematurely, the client disconnects, or a late header change causes a 406, the pending send rejects and releases the source. Empty responses and errors handled before writing have no compression header. If middleware fails during a partial encoded response, Binden closes the connection to prevent an unencoded error from corrupting the stream.

### Test

```bash
npm test
```

### Coverage

```bash
npm run coverage
```
