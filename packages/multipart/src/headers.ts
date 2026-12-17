import { isUtf8 } from "node:buffer";
import { BindenError } from "binden";
import type { Limits } from "./limits.js";

export interface Part {
  name: string;
  filename?: string;
  type: string;
  charset: string;
}

function parameters(
  value: string,
  start: number,
  kind: "disposition" | "type",
): Map<string, string> {
  const params = new Map<string, string>();
  const key = /;[ \t]*(?:([!#$%&'*+.^_\x60|~\w-]+)[ \t]*=[ \t]*|(?=;|$))/uy;
  const token = /([!#$%&'*+.^_\x60|~\w-]+)[ \t]*(?=;|$)/uy;
  // FormData sends literal backslashes. Close at the first quote followed
  // by another parameter or EOF, even if the name ends in a backslash.
  // Only an interior quote needs a preceding backslash.
  const quoted =
    kind === "disposition"
      ? /"((?:[^"]|(?<=\\)")*?)"[ \t]*(?=;[ \t]*[!#$%&'*+.^_\x60|~\w-]+[ \t]*=|$)/uy
      : /"((?:[^"\\]|\\.)*)"[ \t]*(?=;|$)/uy;
  key.lastIndex = start;
  while (key.lastIndex < value.length) {
    const match = key.exec(value);
    if (!match) throw new BindenError(415);
    if (match[1] === undefined) {
      if (kind === "type") continue;
      throw new BindenError(415);
    }
    const name = match[1].toLowerCase();
    if (params.has(name)) throw new BindenError(415);
    const pattern = value[key.lastIndex] === '"' ? quoted : token;
    pattern.lastIndex = key.lastIndex;
    const param = pattern.exec(value);
    if (!param) throw new BindenError(415);
    key.lastIndex = pattern.lastIndex;
    const text = param[1];
    params.set(
      name,
      kind === "disposition"
        ? text.replace(/\\"/gu, '"')
        : text.replace(/\\(.)/gu, "$1"),
    );
  }
  return params;
}

export function parseHeaders(data: Buffer, limits: Limits): Part {
  if (!limits.headerPairs) throw new BindenError(413);
  if (!isUtf8(data)) throw new BindenError(415);
  const text = data.toString();
  // Browser text fields normally have just one header and one quoted name.
  // Only inner quotes, extra parameters and other headers need the general parser.
  const field =
    /^Content-Disposition: form-data; name="([^"\x00-\x1f\x7f]*)"$/u.exec(text);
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
  const params = parameters(disposition, form[0].length, "disposition");
  const name = params.get("name");
  if (name === undefined) throw new BindenError(415);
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
    charset =
      parameters(contentType, mime[0].length, "type")
        .get("charset")
        ?.toLowerCase() ?? charset;
  }

  const filename = params.get("filename");
  if (filename === undefined && params.has("filename*"))
    throw new BindenError(415);
  if (filename !== undefined || type === "application/octet-stream") {
    const leaf = (filename ?? "").split(/[\\/]/u).at(-1) ?? "";
    return {
      name,
      filename: leaf === "." || leaf === ".." ? "" : leaf,
      type: type || "application/octet-stream",
      charset,
    };
  }
  return { name, type, charset };
}
