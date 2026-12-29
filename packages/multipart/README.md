# @binden/multipart

Parse `multipart/form-data` in Binden using Node.js streams and buffers. The
middleware reads uploads incrementally and sets `request.body` to a complete
`FormData` only after the request ends. Files stay in memory as `File` objects.

## Usage

Install `binden` and `@binden/multipart` at the same version. For the release candidate, run

```sh
npm install binden@next @binden/multipart@next
```

```ts
import { Binden } from "binden";
import multipart, { type IMultipartOptions } from "@binden/multipart";

const app = new Binden();
const options: IMultipartOptions = {
  limits: { bodySize: 16 * 1024 * 1024, fileSize: 8 * 1024 * 1024, files: 2 },
};

app.use("/upload", multipart(options), (context) => {
  const { body } = context.request;
  if (!(body instanceof FormData)) return context.status(415).send();
  const files = body
    .getAll("attachment")
    .filter((item) => item instanceof File);
  return context.json({ sizes: files.map((item) => item.size) });
});
```

Both `multipart(options)` and `new Multipart(options)` accept `IMultipartOptions`,
including the standard `disabled` and `ignore_errors` middleware options.
Requests using GET, HEAD, OPTIONS or TRACE, other media types and requests with
an existing body pass through unchanged.

Run the middleware before reading any bytes from the request stream. It
resumes a paused, unread stream. If a previous reader has consumed any bytes
or a `readable` listener is installed before or during parsing, the middleware
returns HTTP 415 with `Connection: close`. This keeps an unread upload from
blocking the next request. The middleware preserves other listeners.

Omit `Content-Encoding` or use `identity` (case-insensitive).
Compressed bodies, unknown encodings and lists of encodings also return 415.

## Limits

Set any of these properties on `options.limits` (`IMultipartLimits`). Values
must be nonnegative safe integers. The constructor reads each limit once and
validates inherited values as well. Omit a limit to use its default. Explicit
`null` and `undefined` values are invalid.

Each maximum is inclusive. For example,
`files: 0` rejects file parts and `fileSize: 0` permits only empty files.

| Property        |    Default | What it counts                                                                |
| --------------- | ---------: | ----------------------------------------------------------------------------- |
| `bodySize`      |     16 MiB | Entire request body including boundaries, part headers, preamble and epilogue |
| `fileSize`      | `bodySize` | Bytes in one file                                                             |
| `fieldSize`     |      1 MiB | Bytes in one text field before decoding                                       |
| `fieldNameSize` |        100 | UTF-8 bytes in a field or file part's name                                    |
| `headerSize`    |     16 KiB | Header bytes per part including the terminating blank line                    |
| `headerPairs`   |        100 | Header lines per part                                                         |
| `parts`         |      1,000 | Total fields and files                                                        |
| `files`         |    `parts` | File parts                                                                    |
| `fields`        |    `parts` | Text fields                                                                   |

The parser checks `Content-Length` before reading and counts bytes as they
arrive, including for chunked requests. Exceeding any limit raises a
`BindenError` with status 413. If supplied, `Content-Length` must match the
final byte count. A length mismatch, missing or invalid boundary, malformed
part, unsupported charset or incomplete upload raises status 415. An error
leaves the body unset, even if the application uses `ignore_errors`.

Allow for the multipart framing when setting `bodySize`. A 16 MiB file
requires a body limit above 16 MiB. Creating a `File` copies its buffers, so
memory use can temporarily exceed the size of the upload. Choose limits with
the number of concurrent requests in mind.

## Form data

- Preserve entry order, repeated names, empty strings and empty files.
- Header parameters and text fields use UTF-8 by default. UTF-8 fields keep
  a leading BOM for every supported UTF-8 label. Other explicit charsets use
  Node's `TextDecoder`.
- Field names and filenames keep percent sequences such as `%22`, `%0A` and
  `%0D` literally. Browsers serialize a quote and the literal text `%22` to
  the same bytes. Both arrive as `%22`. Use `getAll()` for repeated keys.
- Quoted field names keep backslashes, including doubled and trailing ones.
  In a hand-written header, `name="a\";b=c"` produces the key `a";b=c`.
  In `name="a\"; filename="x"`, the key ends in a literal backslash and
  the filename is `x`. Both `/` and `\` separate directory components in filenames.
- Identify files by the presence of `filename` (including an empty string) or
  a media type of `application/octet-stream`. File bytes are preserved.
- Drop directory components from filenames. Generate your own storage names
  and validate file types before using uploads.
- Use separate file parts with the same name for multiple uploads. The parser
  does not unpack nested multipart bodies, decode base64 transfer encoding or
  interpret `filename*` as a substitute for `filename`.

## Migrating from the Busboy-based middleware

- Replace `new Multipart({ config: { limits } })` with `new Multipart({ limits })`.
  Existing `multipart({ limits })` calls keep their shape.
- Replace `IMultipartConfig` with `IMultipartOptions`. Remove `@types/busboy`
  from your project if nothing else uses it.
- Remove `throw_limits`. Partial results are no longer returned. Handle 413
  for limits and 415 for malformed forms, including a missing boundary.
- Remove `highWaterMark`, `fileHwm`, `defCharset`, `defParamCharset` and
  `preservePath`. Unknown options and invalid limits throw a `TypeError` at
  construction. Names now default to UTF-8.
- Review the new total size and part limits before upgrading large uploads.
  The parser also enforces `fieldNameSize` and `headerPairs`.

## Development

From the workspace root, build all packages and run the HTTP and parser tests.

```sh
npm run build
npm test -w @binden/multipart
node --expose-gc scripts/benchmark-multipart.mjs
```

## Benchmarking

Build each checkout with its own dependencies. Run the benchmark from the
workspace root. With no arguments it measures the local middleware using
a stream of 64 KiB chunks. It validates every fixture before timing it.

```sh
node --expose-gc scripts/benchmark-multipart.mjs --case ten --rounds 30 \
  ../baseline/packages/multipart/dist/index.js \
  packages/multipart/dist/index.js > comparison.json
node --expose-gc scripts/benchmark-multipart.mjs --mode request --case ten
node --expose-gc scripts/benchmark-multipart.mjs --mode cached --case unique
node --expose-gc scripts/benchmark-multipart.mjs --mode parser --case unique
node --expose-gc scripts/benchmark-multipart.mjs --mode http --case mixed
```

Use `--case ten` to measure ten 32-byte fields with the same name in isolation.
Other cases are `empty`, `one`, `unique` (ten different names), `thousand`,
`mixed` (two fields and a 4 KiB file), `small` (64 KiB file) and `large`
(8 MiB file). The default `all` runs text cases before uploads.

- `--mode middleware` creates a Readable, parses Content-Type up front and
  runs the middleware to produce FormData.
- `--mode request` uses a fresh BindenRequest with buffered input and lets
  Multipart read Content-Type first. It uses no network I/O.
- `--mode cached` also uses a fresh BindenRequest. It reads Content-Type
  once before running Multipart, so the timed operation includes both
  filling the cache and reading it again with unchanged headers.
- `--mode parser` feeds buffers directly to MultipartParser. This requires
  a checkout with the internal parser.
- `--mode http` uses a local Binden server and one keep-alive connection.
  Times include the Node HTTP client and server.

Each case calibrates the batch size over 18 warm-up batches targeting 15 ms
per batch. JSON output includes all 21 measured batch averages in milliseconds
per request, the median and p90. With multiple paths or rounds, each build
runs in a fresh process. The launch order rotates and reverses between rounds.

The summary reports the median of run medians and the median of run p90s.
For each earlier path, `vsLast` compares the last path against that build
within each round. Negative values mean the last build took less time.
The 95% intervals use binomial ranks of paired differences and percentage
changes. Fewer than six rounds give `null` intervals. Use at least 30 rounds
for the main comparison.

The default middleware run also measures the change in
`process.memoryUsage().arrayBuffers` with a fresh 15 MiB upload, immediately
after parsing and after garbage collection with the result retained.
Peak process RSS is outside this measurement.
