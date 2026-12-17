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

## Limits

Set any of these properties on `options.limits` (`IMultipartLimits`). Values
must be nonnegative safe integers. Each maximum is inclusive. For example,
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

The parser checks `Content-Length` when available and counts bytes as they
arrive, including for chunked requests. Exceeding any limit raises a
`BindenError` with status 413. Missing or invalid boundaries, malformed parts,
unsupported charsets and incomplete uploads raise status 415. An error leaves
the body unset, even if the application uses `ignore_errors`.

Allow for the multipart framing when setting `bodySize`. A 16 MiB file
requires a body limit above 16 MiB. Creating a `File` copies its buffers, so
memory use can temporarily exceed the size of the upload. Choose limits with
the number of concurrent requests in mind.

## Form data

- Preserve entry order, repeated names, empty strings and empty files.
- Use UTF-8 for header parameters and text fields. An explicit charset on a
  field uses Node's `TextDecoder`.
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

To compare revisions, run the same benchmark with the path to another
checkout's built `packages/multipart/dist/index.js` as the final argument.
Each checkout needs its own dependencies and built `binden` package.

The benchmark times complete middleware calls over a synthetic 64 KiB-chunk
stream without network I/O. It reports milliseconds per request across 21
batches after seven warm-up batches. The memory test allocates fresh buffers
for a 15 MiB upload and reports the change in `process.memoryUsage().arrayBuffers`
after parsing and after garbage collection with the result retained.
