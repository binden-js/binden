import { BindenError } from "binden";
import { parseHeaders, type Part } from "./headers.js";
import type { Limits } from "./limits.js";

const headerEnd = Buffer.from("\r\n\r\n");
const dashes = Buffer.from("--");
const cr = Buffer.from("\r");
const empty = Buffer.alloc(0);

// Keep large slices intact for File. Coalesce long runs of tiny fragments so
// even byte-at-a-time uploads don't retain one Buffer object per byte.
class Chunks {
  #first?: Buffer;
  #buffers?: Buffer[];

  get buffers(): Buffer[] {
    return this.#buffers ?? (this.#first ? [this.#first] : []);
  }
  size = 0;
  #page?: Buffer;
  #used = 0;

  append(data: Buffer): void {
    if (!data.length) return;
    this.size += data.length;
    if (!this.#first) {
      this.#first = data;
      return;
    }
    const buffers = (this.#buffers ??= [this.#first]);
    if (data.length >= 4096 || buffers.length < 8) {
      this.#used = 0;
      buffers.push(data);
      return;
    }
    if (
      !this.#page ||
      this.#used === 0 ||
      this.#used + data.length > this.#page.length
    ) {
      this.#page = Buffer.allocUnsafe(4096);
      this.#used = 0;
      buffers.push(this.#page);
    }
    data.copy(this.#page, this.#used);
    this.#used += data.length;
    buffers[buffers.length - 1] = this.#page.subarray(0, this.#used);
  }

  bytes(): Buffer {
    return this.#buffers
      ? Buffer.concat(this.#buffers, this.size)
      : (this.#first ?? Buffer.alloc(0));
  }
}

type State = "content" | "suffix" | "headers" | "done";

export class MultipartParser {
  readonly #limits: Limits;
  readonly #marker: Buffer;
  readonly #form = new FormData();
  #received = 0;
  #parts = 0;
  #fields = 0;
  #files = 0;
  #part: Part | undefined;
  #chunks: Chunks | undefined;
  #state: State = "content";
  // The first boundary may start at byte zero. Pretend we already saw CRLF.
  #matched = 2;
  #dashes = 0;
  #padding: Chunks | undefined;
  #cr = false;

  constructor(boundary: string, limits: Limits) {
    this.#marker = Buffer.from("\r\n--" + boundary);
    this.#limits = limits;
  }

  write(chunk: Buffer): void {
    if (!Buffer.isBuffer(chunk)) throw new BindenError(415);
    this.#received += chunk.length;
    if (this.#received > this.#limits.bodySize) throw new BindenError(413);

    let offset = 0;
    while (offset < chunk.length) {
      switch (this.#state) {
        case "done":
          return; // Ignore the epilogue, but count it towards bodySize.
        case "suffix":
          offset = this.#suffix(chunk, offset);
          break;
        case "content":
        case "headers":
          offset = this.#search(chunk, offset);
          break;
      }
    }
  }

  finish(expectedLength?: number): FormData {
    if (expectedLength !== undefined && this.#received !== expectedLength) {
      throw new BindenError(415);
    }
    // The final "--" may be followed by EOF instead of a CRLF.
    if (this.#state === "suffix" && this.#dashes === 2 && !this.#cr) {
      this.#delimiter();
    }
    if (this.#state !== "done") throw new BindenError(415);
    return this.#form;
  }

  #append(data: Buffer): void {
    if (!data.length) return;
    let limit: number;
    if (this.#state === "headers") {
      limit = this.#limits.headerSize - headerEnd.length;
    } else if (!this.#part) {
      return; // Preamble.
    } else {
      limit =
        this.#part.filename === undefined
          ? this.#limits.fieldSize
          : this.#limits.fileSize;
    }
    const chunks = (this.#chunks ??= new Chunks());
    if (chunks.size + data.length > limit) throw new BindenError(413);
    chunks.append(data);
  }

  #search(chunk: Buffer, offset: number): number {
    const token = this.#state === "headers" ? headerEnd : this.#marker;
    if (!this.#matched) {
      const at = chunk.indexOf(token, offset);
      if (at !== -1) {
        if (this.#state === "headers" && !this.#chunks) {
          if (at - offset + headerEnd.length > this.#limits.headerSize)
            throw new BindenError(413);
          this.#found(chunk.subarray(offset, at));
          return at + headerEnd.length;
        }
        if (
          !this.#chunks &&
          this.#part &&
          this.#part.filename === undefined &&
          (this.#part.charset === "utf-8" || this.#part.charset === "utf8")
        ) {
          // Only consume a complete delimiter line. Split, padded and false
          // matches still need the suffix state to decide what belongs to the field.
          const suffix = at + token.length;
          const closing = chunk[suffix] === 45 && chunk[suffix + 1] === 45;
          const lineEnd = closing ? suffix + 2 : suffix;
          if (chunk[lineEnd] === 13 && chunk[lineEnd + 1] === 10) {
            if (at - offset > this.#limits.fieldSize)
              throw new BindenError(413);
            if (closing) this.#dashes = 2;
            this.#delimiter(chunk, offset, at);
            return lineEnd + 2;
          }
        }
        this.#append(chunk.subarray(offset, at));
        this.#found();
        return at + token.length;
      }
      // Only the last token.length - 1 bytes can start a split token.
      const tail = chunk.indexOf(
        13,
        Math.max(offset, chunk.length - token.length + 1),
      );
      if (tail === -1) {
        this.#append(offset ? chunk.subarray(offset) : chunk);
        return chunk.length;
      }
      this.#append(chunk.subarray(offset, tail));
      offset = tail;
    }

    // A token spanning chunks needs only a prefix length, not a concatenation.
    while (offset < chunk.length && chunk[offset] === token[this.#matched]) {
      offset++;
      if (++this.#matched === token.length) {
        this.#matched = 0;
        this.#found();
        return offset;
      }
    }
    if (offset < chunk.length) {
      this.#append(token.subarray(0, this.#matched));
      this.#matched = 0;
    }
    return offset;
  }

  #found(headers?: Buffer): void {
    if (this.#state === "content") {
      this.#state = "suffix";
      return;
    }
    this.#part = parseHeaders(
      headers ?? this.#chunks?.bytes() ?? empty,
      this.#limits,
    );
    if (this.#part.filename === undefined) {
      if (++this.#fields > this.#limits.fields) throw new BindenError(413);
    } else if (++this.#files > this.#limits.files) {
      throw new BindenError(413);
    }
    this.#chunks = undefined;
    this.#state = "content";
  }

  // A candidate delimiter is valid only after optional closing dashes,
  // optional transport padding and CRLF (or EOF for the final delimiter).
  #suffix(chunk: Buffer, offset: number): number {
    const byte = chunk[offset];
    if (this.#cr) {
      if (byte === 10) {
        this.#delimiter();
        return offset + 1;
      }
    } else if (byte === 45 && this.#dashes < 2 && !this.#padding) {
      this.#dashes++;
      return offset + 1;
    } else if (this.#dashes !== 1) {
      if (byte === 13) {
        this.#cr = true;
        return offset + 1;
      }
      if (byte === 32 || byte === 9) {
        let end = offset + 1;
        while (chunk[end] === 32 || chunk[end] === 9) end++;
        this.#padding ??= new Chunks();
        this.#padding.append(chunk.subarray(offset, end));
        return end;
      }
    }

    // False match. Restore the exact bytes and rescan the mismatching byte,
    // which may itself be the start of a delimiter.
    this.#append(this.#marker);
    if (this.#dashes) this.#append(dashes.subarray(0, this.#dashes));
    if (this.#padding) {
      for (const data of this.#padding.buffers) this.#append(data);
    }
    if (this.#cr) this.#append(cr);
    this.#resetSuffix();
    this.#state = "content";
    return offset;
  }

  #resetSuffix(): void {
    this.#dashes = 0;
    this.#padding = undefined;
    this.#cr = false;
  }

  #delimiter(chunk?: Buffer, start?: number, end?: number): void {
    if (this.#part) {
      const { name, filename, type, charset } = this.#part;
      if (filename !== undefined) {
        this.#form.append(
          name,
          new File(this.#chunks?.buffers ?? [], filename, { type }),
        );
      } else {
        const data = chunk ?? this.#chunks?.bytes() ?? empty;
        try {
          const decoder =
            charset === "utf-8" || charset === "utf8"
              ? undefined
              : new TextDecoder(charset);
          // Buffer preserves the BOM for every UTF-8 alias.
          const text =
            !decoder || decoder.encoding === "utf-8"
              ? data.toString("utf8", start, end)
              : decoder.decode(data);
          this.#form.append(name, text);
        } catch (cause) {
          throw new BindenError(415, { cause });
        }
      }
      this.#chunks = undefined;
      this.#part = undefined;
    }
    if (this.#dashes === 2) {
      this.#state = "done";
    } else {
      if (
        ++this.#parts > this.#limits.parts ||
        this.#limits.headerSize < headerEnd.length
      ) {
        throw new BindenError(413);
      }
      this.#state = "headers";
    }
    this.#resetSuffix();
  }
}
