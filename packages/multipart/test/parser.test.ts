import { deepEqual, ok, throws } from "node:assert/strict";
import { describe, it } from "node:test";
import { BindenError } from "binden";
import multipart, { Multipart, type IMultipartLimits } from "../index.js";
import { resolveLimits } from "../src/limits.js";
import { MultipartParser } from "../src/parser.js";

const boundary = "abc123";
const delimiter = "--" + boundary;
const field = 'Content-Disposition: form-data; name="яб"';
const file = field + '; filename="мир.txt"\r\nContent-Type: text/plain';
const end = delimiter + "--";

function part(headers: string, data: string): string {
  return delimiter + "\r\n" + headers + "\r\n\r\n" + data + "\r\n";
}

function parse(chunks: Buffer[], limits: IMultipartLimits = {}): FormData {
  const parser = new MultipartParser(boundary, resolveLimits(limits));
  for (const chunk of chunks) parser.write(chunk);
  return parser.finish();
}

function status(code: number): (error: unknown) => boolean {
  return (error) => error instanceof BindenError && error.status === code;
}

function* splits(data: Buffer): Generator<Buffer[]> {
  for (let i = 0; i <= data.length; i++) {
    yield [data.subarray(0, i), data.subarray(i)];
  }
  yield Array.from(data, (_, i) => data.subarray(i, i + 1));
}

describe("streaming multipart", () => {
  it("preserves bytes and order at every split, including single-byte chunks", async () => {
    const bytes = Buffer.concat([
      Buffer.from([0xff, 0, 0x0d, 10, 45, 13]),
      Buffer.from(
        [
          "",
          "abc123",
          "a--abc123",
          "--abc12",
          "--abc123X",
          "--abc123-",
          "--abc123--!",
          "--abc123\t X",
          "--abc123\rX",
          "--abc123\r",
          "--abc123-\r",
          "tail\r\n",
        ].join("\r\n"),
      ),
    ]);
    const wire = Buffer.concat([
      Buffer.from("preamble\r\n" + delimiter + " \t\r\n" + file + "\r\n\r\n"),
      bytes,
      Buffer.from(
        "\r\n" + part(field, "🦊") + part(file, "") + end + "\t \r\nepilogue",
      ),
    ]);
    for (const chunks of splits(wire)) {
      const form = parse(chunks);
      deepEqual([...form.keys()], ["яб", "яб", "яб"]);
      const [one, text, two] = form.getAll("яб");
      ok(one instanceof File && two instanceof File);
      deepEqual(one.name, "мир.txt");
      deepEqual(one.type, "text/plain");
      deepEqual(Buffer.from(await one.arrayBuffer()), bytes);
      deepEqual(text, "🦊");
      deepEqual(two.size, 0);
    }
  });

  it("keeps byte limits at every split of a UTF-8 header and field", () => {
    const value = "\uFEFFé🦊";
    const wire = Buffer.from(part(field, value) + end + "\r\n");
    const headerSize = Buffer.byteLength(field) + 4;
    const fieldSize = Buffer.byteLength(value);
    for (const chunks of splits(wire)) {
      const limits = { headerSize, fieldSize };
      deepEqual(parse(chunks, limits).get("яб"), value);
      throws(() => parse(chunks, { headerSize: headerSize - 1 }), status(413));
      throws(() => parse(chunks, { fieldSize: fieldSize - 1 }), status(413));
    }
  });

  it("waits for the complete delimiter line before ending a text field", () => {
    const marker = "\r\n" + delimiter;
    const value = "a" + marker + "--!" + marker + "\t X" + marker + "\rZ";
    const body = part(field, "") + part(field, value) + part(field, "last");
    for (const suffix of ["", "\r\n", " \t\r\nepilogue"]) {
      for (const chunks of splits(Buffer.from(body + end + suffix))) {
        deepEqual(parse(chunks).getAll("яб"), ["", value, "last"]);
      }
    }
  });

  it("isolates header validation and decoding from adjacent binary bytes", async () => {
    const binary = Buffer.from([0xff, 0, 0xc0, 0x80]);
    const latin =
      'Content-Disposition: form-data; name="latin"' +
      "\r\nContent-Type: text/plain; charset=iso-8859-1";
    const wire = Buffer.concat([
      Buffer.from(
        part(field, "first") + delimiter + "\r\n" + file + "\r\n\r\n",
      ),
      binary,
      Buffer.from("\r\n" + part(latin, "caf\xe9"), "latin1"),
      Buffer.from(part(field, "last") + end + "\r\n"),
    ]);
    for (const chunks of splits(wire)) {
      const form = parse(chunks);
      const [first, item, last] = form.getAll("яб");
      deepEqual([first, form.get("latin"), last], ["first", "café", "last"]);
      ok(item instanceof File);
      deepEqual(Buffer.from(await item.arrayBuffer()), binary);
    }
  });

  it("handles repeated partial matches immediately before a real delimiter", () => {
    for (const tail of [
      "\r",
      "\r\n",
      "\r\n-",
      "\r\n--abc12",
      "\r\n--abc123-",
      "\r\n--abc123\r",
    ]) {
      const data = Buffer.from(part(field, tail) + end);
      for (const chunks of splits(data))
        deepEqual(parse(chunks).get("яб"), tail);
    }
  });

  it("round-trips deterministic random binary data with different chunk sizes", async () => {
    let seed = 0x12345678;
    function random(): number {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    }
    for (let round = 0; round < 60; round++) {
      const bytes = Buffer.alloc(16384 + (random() % 65536));
      for (let i = 0; i < bytes.length; i++) bytes[i] = random();
      for (let i = 100; i < bytes.length - 20; i += 1313) {
        bytes.write("\r\n--abc123X", i);
      }
      const wire = Buffer.concat([
        Buffer.from(delimiter + "\r\n" + file + "\r\n\r\n"),
        bytes,
        Buffer.from("\r\n" + end),
      ]);
      const parser = new MultipartParser(
        boundary,
        resolveLimits({ fileSize: bytes.length }),
      );
      let pos = 0;
      while (pos < wire.length) {
        const size =
          round === 0 ? 1 : 1 + (random() % (round % 2 ? 100 : 65536));
        parser.write(wire.subarray(pos, pos + size));
        pos += size;
      }
      const result = parser.finish().get("яб");
      ok(result instanceof File);
      deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    }
  });

  it("supports quoted parameters, case-insensitive tokens and both path separators", () => {
    const name = 'a;"b';
    for (const path of ["C:\\folder\\", "/tmp/", "../"]) {
      const header =
        'CoNtent-DisPosition: Form-Data; filename="' +
        path +
        'a;b.txt"; NAME = "a;\\"b"';
      const item = parse([Buffer.from(part(header, "x") + end)]).get(name);
      ok(item instanceof File);
      deepEqual(item.name, "a;b.txt");
    }
  });

  it("decodes explicit charsets, empty names, filename-less files and plain fields", () => {
    const wire = Buffer.from(
      part(
        'Content-Disposition: form-data; name=""\r\nContent-Type: text/plain; charset="iso-8859-1"',
        "café",
      ) +
        part('Content-Disposition: form-data; name=k; filename=""', "") +
        part(
          "Content-Disposition: form-data; name=k\r\nContent-Type: application/octet-stream",
          "abc",
        ) +
        part("Content-Disposition: form-data; name=k", "") +
        end,
      "latin1",
    );
    const form = parse([wire]);
    deepEqual(form.get(""), "café");
    const [a, b, c] = form.getAll("k");
    ok(a instanceof File && b instanceof File);
    deepEqual(
      [a.name, a.size, b.name, b.size, b.type, c],
      ["", 0, "", 3, "application/octet-stream", ""],
    );
  });

  it("keeps a UTF-8 BOM with default, mixed-case and equivalent charset labels", () => {
    const value = "\uFEFFok";
    for (const charset of [
      "",
      "utf-8",
      "UTF-8",
      "Utf8",
      "utf8",
      "unicode-1-1-utf-8",
      "x-unicode20utf8",
    ]) {
      const header = charset
        ? field + "\r\nContent-Type: text/plain; charset=" + charset
        : field;
      for (const chunks of splits(Buffer.from(part(header, value) + end))) {
        deepEqual(parse(chunks).get("яб"), value, charset);
      }
    }
  });

  it("retains TextDecoder BOM handling for UTF-16LE", () => {
    const header =
      'Content-Disposition: form-data; name="test"' +
      "\r\nContent-Type: text/plain; charset=UTF-16LE";
    const wire = Buffer.from(part(header, "\xff\xfeo\0k\0") + end, "latin1");
    deepEqual(parse([wire]).get("test"), "ok");
  });

  it("counts UTF-8 name bytes equally on the simple and general header paths", () => {
    for (const name of [
      "",
      "a",
      "яб",
      "🦊",
      "a%22",
      "a\\",
      "\uFEFFx",
      "\uFFFD",
    ]) {
      const size = Buffer.byteLength(name);
      for (const suffix of ["", "; note=more"]) {
        const header =
          'Content-Disposition: form-data; name="' + name + '"' + suffix;
        const wire = Buffer.from(part(header, "ok") + end);
        deepEqual(parse([wire], { fieldNameSize: size }).get(name), "ok");
        if (size)
          throws(() => parse([wire], { fieldNameSize: size - 1 }), status(413));
      }
    }
  });

  it("preserves literal name bytes when enforcing fieldNameSize", () => {
    const wire = Buffer.from(
      part('Content-Disposition: form-data; name="%22"', "ok") + end,
    );
    throws(() => parse([wire], { fieldNameSize: 2 }), status(413));
    deepEqual(parse([wire], { fieldNameSize: 3 }).get("%22"), "ok");
  });

  it("handles escaped inner quotes and literal Windows paths at every split", () => {
    const header =
      'Content-Disposition: form-data; name="a\\";b\\"; filename="C:\\dir\\c\\"d.txt"';
    for (const chunks of splits(Buffer.from(part(header, "ok") + end))) {
      const item = parse(chunks).get('a";b\\');
      ok(item instanceof File);
      deepEqual(item.name, 'c"d.txt');
    }
  });

  it("distinguishes escaped quotes from trailing backslashes at every split", () => {
    for (const [params, name, filename] of [
      ['name="a\\";b=c"', 'a";b=c'],
      [
        'name="a"; filename="photo\\";label=summer.jpg"',
        "a",
        'photo";label=summer.jpg',
      ],
      ['name="a\\";b=c;v=2"; filename=x', 'a";b=c;v=2', "x"],
      ['name="a\\"; filename="x"', "a\\", "x"],
      ['name="a\\" \t; note=1; filename=two', "a\\", "two"],
      ['name="a\\\\b"; filename="x"', "a\\\\b", "x"],
      ['name="a%22"; filename="p%22"', "a%22", "p%22"],
      ['name="a\\";b=c\\";d=e"', 'a";b=c";d=e'],
    ] as const) {
      const header = "Content-Disposition: form-data; " + params;
      for (const chunks of splits(Buffer.from(part(header, "data") + end))) {
        const form = parse(chunks);
        deepEqual([...form.keys()], [name], params);
        const item = form.get(name);
        if (filename === undefined) deepEqual(item, "data", params);
        else {
          ok(item instanceof File, params);
          deepEqual(item.name, filename, params);
        }
      }
    }
  });

  it("ignores empty Content-Type slots between real part parameters", () => {
    const header =
      'Content-Disposition: form-data; name="test"' +
      '\r\nContent-Type: text/plain; ; note="a;;b";;\tcharset=iso-8859-1;';
    const wire = Buffer.from(part(header, "caf\xe9") + end, "latin1");
    deepEqual(parse([wire]).get("test"), "café");
  });

  it("rejects malformed UTF-8 in header parameters without changing file data", () => {
    const wire = Buffer.from(part(field, "value") + end);
    wire[wire.indexOf("яб")] = 0xff;
    throws(() => parse([wire]), status(415));
  });

  it("handles both boundary length extremes and an empty form", () => {
    for (const length of [1, 70]) {
      const marker = "-".repeat(length);
      const parser = new MultipartParser(marker, resolveLimits({ parts: 0 }));
      for (const byte of Buffer.from("--" + marker + "--"))
        parser.write(Buffer.of(byte));
      deepEqual([...parser.finish()], []);
    }
  });

  it("rejects incomplete bodies, ambiguous parameters and malformed headers at every split", () => {
    const broken = [
      "",
      "garbage",
      delimiter,
      delimiter + "\r\n",
      part(field, "text"),
      part(field, "text") + end + "\r",
      part(field, "text") + end + "oops",
      ...[
        "Missing colon",
        "X-Test: only",
        "Content-Disposition: form-data",
        "Content-Disposition: attachment; name=k",
        'Content-Disposition: form-data; name="abc',
        'Content-Disposition: form-data; name="a"junk',
        'Content-Disposition: form-data; name="a\\";b=',
        'Content-Disposition: form-data; name="a\\"; filename="open',
        'Content-Disposition: form-data; name="a\\"; name=duplicate',
        'Content-Disposition: form-data; name="a\\"; filename=one; filename=two',
        field + "; name=b",
        field + "\r\n" + field,
        field + "\r\nBad header: a",
        field + "\r\nX: bad\0value",
        field + "\r\nContent-Type: text/plain; charset=invalid",
        field + "\r\nContent-Type: bad",
        field + "\r\nContent-Type: a/b;; bad",
        field + "\r\nContent-Type: a/b;; charset=",
        field + "\r\nContent-Type: a/b; charset=utf8;; CHARSET=UTF-8",
        field + '\r\nContent-Type: a/b; note="open\\"',
        field + ";",
        field + ';; filename="x"',
        field + "\r\nContent-Type: a/b\r\nContent-Type: a/b",
        field + "\r\nContent-Transfer-Encoding: base64",
        field + "; filename*=UTF-8''file.txt",
      ].map((header) => part(header, "x") + end),
    ];
    for (const body of broken) {
      for (const chunks of splits(Buffer.from(body))) {
        throws(() => parse(chunks), status(415), body);
      }
    }
  });
});

describe("multipart limits", () => {
  const body = Buffer.from(
    part(field, "🦊") + part(file, "123") + part(file, "") + end,
  );
  const sizes: Required<IMultipartLimits> = {
    bodySize: body.length,
    fileSize: 3,
    fieldSize: 4,
    fieldNameSize: 4,
    headerSize: Buffer.byteLength(file) + 4,
    headerPairs: 2,
    parts: 3,
    files: 2,
    fields: 1,
  };
  for (const [key, size] of Object.entries(sizes)) {
    it(
      key + " is inclusive and counts bytes independently of chunk boundaries",
      () => {
        const fragments = Array.from(body, (_, i) => body.subarray(i, i + 1));
        for (const chunks of [[body], fragments]) {
          for (const value of [0, size - 1, size, size + 1]) {
            const run = () => parse(chunks, Object.freeze({ [key]: value }));
            if (value < size) throws(run, status(413));
            else deepEqual([...run().keys()], ["яб", "яб", "яб"]);
          }
        }
      },
    );
  }

  it("permits an empty file and an empty field at zero byte limits", () => {
    const form = parse([Buffer.from(part(file, "") + part(field, "") + end)], {
      fileSize: 0,
      fieldSize: 0,
    });
    const [a, b] = form.getAll("яб");
    ok(a instanceof File);
    deepEqual([a.size, b], [0, ""]);
  });

  it("applies defaults and inherits overridden body and part limits", () => {
    deepEqual(resolveLimits(), {
      bodySize: 16777216,
      fileSize: 16777216,
      fieldSize: 1048576,
      fieldNameSize: 100,
      headerSize: 16384,
      headerPairs: 100,
      files: 1000,
      fields: 1000,
      parts: 1000,
    });
    const limits = resolveLimits({ bodySize: 23, parts: 5 });
    deepEqual([limits.fileSize, limits.files, limits.fields], [23, 5, 5]);
  });

  it("validates inherited and non-enumerable limits", () => {
    class InvalidLimits {
      get fileSize() {
        return NaN;
      }
    }
    throws(() => new Multipart({ limits: new InvalidLimits() }), TypeError);
    for (const key of Object.keys(sizes)) {
      for (const value of [undefined, null, -1, 0.5, Infinity, "1"]) {
        const hidden = Object.defineProperty({}, key, { value });
        throws(() => resolveLimits(hidden), TypeError, key);
        throws(() => resolveLimits(Object.create(hidden)), TypeError, key);
      }
    }
  });

  it("reads each configured value once and derives defaults from the same values", () => {
    let bodyReads = 0;
    let partReads = 0;
    const limits = resolveLimits({
      get bodySize() {
        return ++bodyReads === 1 ? 23 : NaN;
      },
      get parts() {
        return ++partReads === 1 ? 5 : NaN;
      },
    });
    deepEqual([bodyReads, partReads], [1, 1]);
    deepEqual([limits.bodySize, limits.fileSize], [23, 23]);
    deepEqual([limits.parts, limits.files, limits.fields], [5, 5, 5]);

    let reads = 0;
    const invalid = {
      get files() {
        return ++reads === 1 ? NaN : 1;
      },
    };
    throws(() => multipart({ limits: invalid }), TypeError);
    deepEqual(reads, 1);
  });

  it("applies valid prototype limits and rejects unknown properties without reading them", () => {
    class Inherited {
      get bodySize() {
        return 9;
      }
      get parts() {
        return 0;
      }
    }
    const limits = resolveLimits(new Inherited());
    deepEqual([limits.fileSize, limits.files, limits.fields], [9, 0, 0]);
    const unknown = Object.defineProperty({}, "file_size", {
      get() {
        throw new Error("unknown option was read");
      },
    });
    throws(() => resolveLimits(unknown), TypeError);
  });

  it("rejects invalid limits and removed options at construction", () => {
    for (const value of [
      -1,
      NaN,
      Infinity,
      1.2,
      Number.MAX_SAFE_INTEGER + 1,
      null,
      "1",
    ]) {
      // @ts-expect-error exercise invalid JavaScript settings
      throws(() => multipart({ limits: { fileSize: value } }), TypeError);
    }
    for (const key of [
      "throw_limits",
      "config",
      "fileHwm",
      "highWaterMark",
      "preservePath",
      "defCharset",
      "defParamCharset",
    ]) {
      throws(() => new Multipart({ [key]: false }), TypeError);
    }
    for (const limits of [null, "invalid", 1, []]) {
      // @ts-expect-error exercise invalid JavaScript settings
      throws(() => multipart({ limits }), TypeError);
    }
    // @ts-expect-error unknown options must also fail at runtime
    throws(() => multipart({ limits: { file_size: 300 } }), TypeError);
    ok(multipart({ disabled: true, ignore_errors: true }).disabled);
  });
});
