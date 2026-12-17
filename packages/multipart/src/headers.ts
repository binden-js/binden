import { isUtf8 } from "node:buffer";
import { BindenError } from "binden";
import type { Limits } from "./limits.js";

export interface Part {
  name: string;
  filename?: string;
  type: string;
  charset: string;
}

function parameters(value: string, start: number): Map<string, string> {
  const params = new Map<string, string>();
  // Anchor each match at the previous parameter's end. Quoted values can
  // contain semicolons and escaped quotes, including literal Windows paths.
  const param =
    /;[ \t]*([!#$%&'*+.^_\x60|~\w-]+)[ \t]*=[ \t]*(?:([!#$%&'*+.^_\x60|~\w-]+)|"((?:[^"\\]|\\.)*)")[ \t]*(?=;|$)/uy;
  param.lastIndex = start;
  while (param.lastIndex < value.length) {
    const match = param.exec(value);
    if (!match) throw new BindenError(415);
    const key = match[1].toLowerCase();
    if (params.has(key)) throw new BindenError(415);
    params.set(key, match[2] ?? match[3].replace(/\\(["\\])/gu, "$1"));
  }
  return params;
}

// HTML form serialization escapes these three characters in quoted names.
function unescapeName(value: string): string {
  return value.replace(/%(?:0A|0D|22)/giu, (code) =>
    String.fromCharCode(Number.parseInt(code.slice(1), 16)),
  );
}

export function parseHeaders(data: Buffer, limits: Limits): Part {
  if (!limits.headerPairs) throw new BindenError(413);
  if (!isUtf8(data)) throw new BindenError(415);
  const text = data.toString();
  // Browser text fields normally have just one header and one quoted name.
  // Leave escapes, extra parameters and other headers to the general parser.
  const field =
    /^Content-Disposition: form-data; name="([^"\\%\x00-\x1f\x7f]*)"$/u.exec(
      text,
    );
  if (field) {
    const name = field[1];
    if (Buffer.byteLength(name) > limits.fieldNameSize)
      throw new BindenError(413);
    return { name, type: "", charset: "utf-8" };
  }
  const lines = text.split(
    "\r\n",
    Math.min(data.length + 1, limits.headerPairs + 1),
  );
  if (lines.length > limits.headerPairs) throw new BindenError(413);
  let disposition: string | undefined;
  let contentType: string | undefined;
  for (const line of lines) {
    const match =
      /^([!#$%&'*+.^_\x60|~\w-]+):([^\x00-\x08\x0a-\x1f\x7f]*)$/u.exec(line);
    if (!match) throw new BindenError(415);
    const value = match[2].trim();
    switch (match[1].toLowerCase()) {
      case "content-disposition":
        if (disposition !== undefined) throw new BindenError(415);
        disposition = value;
        break;
      case "content-type":
        if (contentType !== undefined) throw new BindenError(415);
        contentType = value;
        break;
      case "content-transfer-encoding":
        if (!/^(?:7bit|8bit|binary)$/iu.test(value)) throw new BindenError(415);
        break;
    }
  }

  if (!disposition) throw new BindenError(415);
  const form = /^form-data[ \t]*(?=;|$)/iu.exec(disposition);
  if (!form) throw new BindenError(415);
  const params = parameters(disposition, form[0].length);
  const rawName = params.get("name");
  if (rawName === undefined) throw new BindenError(415);
  const name = unescapeName(rawName);
  if (Buffer.byteLength(name) > limits.fieldNameSize)
    throw new BindenError(413);

  let type = "";
  let charset = "utf-8";
  if (contentType !== undefined) {
    const mime =
      /^([!#$%&'*+.^_\x60|~\w-]+\/[!#$%&'*+.^_\x60|~\w-]+)[ \t]*(?=;|$)/u.exec(
        contentType,
      );
    if (!mime) throw new BindenError(415);
    type = mime[1].toLowerCase();
    charset = parameters(contentType, mime[0].length).get("charset") ?? charset;
  }

  const filename = params.get("filename");
  if (filename === undefined && params.has("filename*"))
    throw new BindenError(415);
  if (filename !== undefined || type === "application/octet-stream") {
    const leaf =
      unescapeName(filename ?? "")
        .split(/[\\/]/u)
        .at(-1) ?? "";
    return {
      name,
      filename: leaf === "." || leaf === ".." ? "" : leaf,
      type: type || "application/octet-stream",
      charset,
    };
  }
  return { name, type, charset };
}
