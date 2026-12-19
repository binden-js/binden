import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import {
  type IncomingMessage,
  type OutgoingHttpHeader,
  type OutgoingHttpHeaders,
  ServerResponse,
  validateHeaderValue,
  STATUS_CODES,
} from "node:http";
import {
  finished,
  pipeline,
  Readable,
  type Transform,
  Writable,
} from "node:stream";
import { pathToFileURL } from "node:url";
import { BindenError } from "./error.js";
import ContentRange from "./headers/content-range.js";
import type Cookie from "./headers/cookie.js";
import IfModifiedSince from "./headers/if-modified-since.js";
import Range from "./headers/range.js";
import { BindenRequest } from "./request.js";

export const ct_json = "application/json";
export const ct_text = "text/plain";
export const ct_html = "text/html";
export const ct_form = "application/x-www-form-urlencoded";

export type IHeadersValue = number | string | readonly string[];

export type IHeaders = Record<string, IHeadersValue>;

/** @internal Shared only with @binden/compression and the error handler. */
export const registerEncoding = Symbol("registerEncoding");
export const prepareError = Symbol("prepareError");

interface Encoding {
  allows: (coding: string) => boolean;
  format: string | null;
  create: () => Transform;
}

function strongTag(value: unknown): value is string {
  return typeof value === "string" && /^"[!#-~\x80-\xff]*"$/u.test(value);
}

function checkChunk(chunk: unknown, encoding: unknown): void {
  if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
    throw new TypeError("Expected a string or Uint8Array");
  }
  if (
    typeof chunk === "string" &&
    typeof encoding === "string" &&
    !Buffer.isEncoding(encoding)
  ) {
    throw new TypeError("Unknown encoding");
  }
}

export class BindenResponse<
  Request extends IncomingMessage = IncomingMessage,
> extends ServerResponse<Request> {
  // On older Node releases this alias points directly to the native method.
  static {
    if ("writeHeader" in ServerResponse.prototype)
      Object.defineProperty(this.prototype, "writeHeader", {
        value: this.prototype.writeHead,
        configurable: true,
        writable: true,
      });
  }

  #cookies?: Set<Cookie>;

  public get cookies(): Set<Cookie> {
    if (!this.#cookies) {
      this.#cookies = new Set<Cookie>();
    }
    return this.#cookies;
  }

  /** Set the status code */
  public status(code: number): this {
    if (typeof STATUS_CODES[code] === "undefined") {
      throw new TypeError(`Status code ${code} is invalid`);
    }
    this.statusCode = code;
    return this;
  }

  /** Set headers */
  public set(headers: IHeaders): this {
    for (const name in headers) {
      this.setHeader(name, headers[name]);
    }
    return this;
  }

  #encodings: Encoding[] | undefined;
  #input?: Transform;
  #empty = false;
  #refused = false;

  public [registerEncoding](encoding: Encoding): void {
    if (this.headersSent) return;
    if (!this.#encodings) {
      this.#encodings = [];
      this.on("pipe", this.#onPipe);
    }
    this.#encodings.unshift(encoding);
  }

  #dispose(source: Readable): void {
    if (source.destroyed) return;
    // Destroying our IncomingMessage would also close the response socket.
    if (source === this.req) {
      source.resume();
      return;
    }
    // A pending file open or a custom _destroy can still report an error.
    const ignore = (): void => {};
    source
      .once("error", ignore)
      .once("close", () => source.off("error", ignore));
    source.destroy();
  }

  #onPipe(source: Readable): void {
    // A source may never write. Reject before waiting for its first chunk.
    if (this.headersSent || this.#select(this.statusCode) !== "reject") return;
    source.unpipe(this);
    this.#refuse();
    this.#dispose(source);
  }

  public override destroy(error?: Error): this {
    // Cancelling a pipeline also destroys its destination. A queued 406
    // still needs the socket until earlier HTTP responses have flushed.
    if (
      this.#refused &&
      error &&
      !this.writableFinished &&
      !this.req.socket.destroyed
    )
      return this;
    return super.destroy(error);
  }

  #vary(): void {
    const value = String(this.getHeader("Vary") ?? "");
    const fields = value
      .toLowerCase()
      .split(",")
      .map((field) => field.trim());
    if (!fields.includes("*") && !fields.includes("accept-encoding")) {
      this.setHeader(
        "Vary",
        value ? value + ", Accept-Encoding" : "Accept-Encoding",
      );
    }
  }

  public [prepareError](): boolean {
    if (this.#input) {
      // Let a completed end() flush. A partial compressed body cannot be
      // followed by a plain error response.
      if (!this.#input.writableEnded) this.destroy();
      return true;
    }
    if (this.headersSent) return false;
    if (this.#encodings) {
      this.#vary();
      this.off("pipe", this.#onPipe);
      this.#encodings = undefined;
    }
    this.statusMessage = "";
    this.addTrailers({});
    for (const header of [
      "Content-Length",
      "Content-Encoding",
      "Content-Range",
      "Transfer-Encoding",
      "Trailer",
      "Content-Type",
      "ETag",
      "Last-Modified",
      "Accept-Ranges",
      "Content-Disposition",
      "Content-Location",
      "Digest",
      "Content-Digest",
      "Repr-Digest",
    ]) {
      if (this.hasHeader(header)) this.removeHeader(header);
    }
    return false;
  }

  #select(status: number) {
    if (status < 200 || status === 204 || status === 205 || status === 304)
      return "empty";
    const layers = this.#encodings;
    if (!layers) return "identity";
    const { allows } = layers[0];
    const existing = this.getHeader("Content-Encoding");
    if (existing !== undefined) {
      return String(existing)
        .toLowerCase()
        .split(",")
        .every((item) => allows(item.trim()))
        ? "encoded"
        : "reject";
    }
    if (status === 206) return allows("identity") ? "identity" : "reject";
    if (layers.some(({ format }) => format === null)) return "reject";
    return layers.some(({ format }) => format !== "identity")
      ? "compress"
      : "identity";
  }

  #compressedHeaders(): Encoding[] {
    const layers = this.#encodings!.filter(
      ({ format }) => format !== "identity",
    );
    this.removeHeader("Content-Length");
    this.setHeader(
      "Content-Encoding",
      layers.map(({ format }) => format!),
    );
    const tag = this.getHeader("ETag");
    if (strongTag(tag)) this.setHeader("ETag", "W/" + tag);
    for (const name of ["Content-Digest", "Repr-Digest", "Digest"])
      if (this.hasHeader(name)) this.removeHeader(name);
    return layers;
  }

  #refuse(): this {
    // Direct writes may happen outside the middleware promise.
    this[prepareError]();
    this.#refused = true;
    this.statusCode = 406;
    return super.end();
  }

  #start(layers: Encoding[]): void {
    const streams = layers.map((layer) => layer.create());
    const input = streams[0];
    this.#input = input;
    // Keep the native HTTP writer outside the pipeline. Its write callback
    // throttles the final encoder until the socket accepts the output.
    const output = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        super.write(chunk, callback);
      },
      final: (callback) => {
        super.end(callback);
      },
    });
    const close = (): void => {
      if (!this.writableFinished) output.destroy();
    };
    this.once("close", close);
    const drain = () => this.emit("drain");
    input.on("drain", drain);
    pipeline([...streams, output], (error) => {
      this.off("close", close);
      input.off("drain", drain);
      if (error) this.destroy(error);
    });
  }

  public override writeHead(
    status: number,
    reason?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): this {
    const message = typeof reason === "string" ? reason : undefined;
    const supplied =
      headers ?? (typeof reason === "string" ? undefined : reason);
    if (
      this.headersSent ||
      (!this.#encodings && !this.#cookies?.size && status !== 205)
    )
      return super.writeHead(status, message, supplied);

    // Node can change the status and some headers before rejecting a later
    // header or reason phrase. Keep a retry independent of the failed attempt.
    if (status < 100 || status > 999 || !Number.isInteger(status))
      throw new RangeError("Invalid HTTP status code: " + status);
    if (message !== undefined) validateHeaderValue("statusMessage", message);
    const { statusCode, statusMessage, sendDate } = this;
    const original =
      supplied ||
      this.#cookies?.size ||
      this.hasHeader("Trailer") ||
      statusMessage
        ? this.getHeaders()
        : undefined;
    let layers: Encoding[] | undefined;
    try {
      if (Array.isArray(supplied)) {
        if (supplied.length % 2) throw new TypeError("Expected header pairs");
        for (let i = 0; i < supplied.length; i += 2)
          this.removeHeader(String(supplied[i]));
        for (let i = 0; i < supplied.length; i += 2)
          this.appendHeader(String(supplied[i]), String(supplied[i + 1]));
      } else if (supplied) {
        for (const [key, value] of Object.entries(supplied))
          this.setHeader(key, value!);
      }
      if (this.#encodings) {
        const choice = this.#select(status);
        if (choice === "reject") return this.#refuse();
        this.#vary();
        if (this.#empty) {
          if (this.hasHeader("Content-Encoding") && status !== 304)
            this.removeHeader("Content-Encoding");
        } else if (choice === "compress") layers = this.#compressedHeaders();
      }
      if (status === 205) {
        this.removeHeader("Content-Encoding");
        this.removeHeader("Transfer-Encoding");
        this.removeHeader("Trailer");
        this.setHeader("Content-Length", 0);
      }
      if (this.#cookies?.size) {
        const cookies = this.getHeader("Set-Cookie");
        const values =
          cookies === undefined ? [] : [cookies].flat().map(String);
        for (const cookie of this.#cookies) values.push(cookie.toString());
        this.setHeader("Set-Cookie", values);
      }
      super.writeHead(status, message);
    } catch (error) {
      if (original && !this.headersSent) {
        this.statusCode = statusCode;
        this.statusMessage = statusMessage;
        for (const name of this.getHeaderNames())
          if (!(name in original)) this.removeHeader(name);
        for (const [name, value] of Object.entries(original))
          this.setHeader(name, value!);
        this.sendDate = sendDate;
      }
      throw error;
    }
    if (this.#encodings) this.off("pipe", this.#onPipe);
    if (layers && this.req.method !== "HEAD") this.#start(layers);
    return this;
  }

  public override flushHeaders(): void {
    if (this.#encodings && !this.headersSent) this.writeHead(this.statusCode);
    if (!this.#refused) super.flushHeaders();
  }

  public override write(
    chunk: unknown,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean {
    if (this.#encodings && !this.headersSent) {
      checkChunk(chunk, encoding);
      this.flushHeaders();
    }
    if (this.statusCode === 205 && !this.headersSent) this.writeHead(205);
    if (this.#refused || this.statusCode === 205) {
      const done = typeof encoding === "function" ? encoding : callback;
      if (done) process.nextTick(done);
      return !this.#refused;
    }
    if (!this.#input)
      return super.write(chunk, encoding as BufferEncoding, callback);
    return typeof encoding === "function"
      ? this.#input.write(chunk, encoding)
      : this.#input.write(chunk, encoding as BufferEncoding, callback);
  }

  public override end(callback?: () => void): this;
  public override end(chunk: unknown, callback?: () => void): this;
  public override end(
    chunk: unknown,
    encoding?: BufferEncoding,
    callback?: () => void,
  ): this;
  public override end(
    chunk?: unknown,
    encoding?: BufferEncoding | (() => void),
    callback?: () => void,
  ): this {
    const data = typeof chunk === "function" ? undefined : chunk;
    if (this.#encodings && !this.headersSent) {
      if (data != null) checkChunk(data, encoding);
      this.#empty =
        data == null ||
        data === "" ||
        (data instanceof Uint8Array && !data.length);
      // HEAD may describe a nonempty representation without passing a chunk.
      if (
        this.req.method === "HEAD" &&
        Number(this.getHeader("Content-Length")) !== 0
      )
        this.#empty = false;
      try {
        this.writeHead(this.statusCode);
      } finally {
        this.#empty = false;
      }
    }
    if (
      !this.#input &&
      !this.#refused &&
      this.statusCode !== 205 &&
      (!this.#encodings || this.req.method !== "HEAD")
    ) {
      return super.end(chunk, encoding as BufferEncoding, callback);
    }
    const done =
      typeof chunk === "function"
        ? (chunk as () => void)
        : typeof encoding === "function"
          ? encoding
          : callback;
    if (!this.#input) return super.end(done);
    if (done) this.once("finish", done);
    if (data == null) this.#input.end();
    else if (typeof encoding === "string") this.#input.end(data, encoding);
    else this.#input.end(data);
    return this;
  }

  /** Send a response */
  public send(
    data?: Buffer | Readable | bigint | number | string,
  ): Promise<void>;
  public send(data: string, encoding: BufferEncoding): Promise<void>;
  public send(
    data?: Buffer | Readable | bigint | number | string,
    encoding?: BufferEncoding,
  ): Promise<void> {
    const source = data instanceof Readable ? data : undefined;
    if (this.writableFinished || this.destroyed) {
      if (source) this.#dispose(source);
      return this.writableFinished
        ? Promise.resolve()
        : Promise.reject(new Error("Response closed"));
    }
    if (
      this.#encodings &&
      !this.headersSent &&
      this.#select(this.statusCode) === "reject"
    ) {
      if (source) this.#dispose(source);
      return Promise.reject(new BindenError(406));
    }
    return new Promise<void>((resolve, reject) => {
      let stop: (() => void) | undefined;
      const finish = (): void => {
        // An explicit writeHead/flushHeaders can refuse a pending send
        // before the source has produced its first byte.
        if (this.#refused) return fail(new BindenError(406));
        cleanup();
        resolve();
      };
      const fail = (error: Error): void => {
        cleanup();
        if (source) this.#dispose(source);
        reject(error);
      };
      const close = (): void =>
        fail(new Error("Response closed before finish"));
      const cleanup = (): void => {
        this.off("finish", finish).off("error", fail).off("close", close);
        source?.off("readable", start);
        source?.unpipe(this.#input ?? this);
        stop?.();
      };
      const start = (): void => {
        if (!source || this.#refused) return;
        try {
          // Wait for data before committing, so an open/read failure can still
          // become an HTTP error. Pipe straight to the stream that owns drain.
          if (this.#encodings && !this.headersSent) {
            // Headers may have changed while the source was opening.
            if (this.#select(this.statusCode) === "reject") {
              fail(new BindenError(406));
              return;
            }
            if (!source.readableLength) {
              source.resume();
              this.end();
              return;
            }
            this.flushHeaders();
          }
          source.pipe(this.#input ?? this);
        } catch (error) {
          fail(error as Error);
        }
      };

      this.once("finish", finish).once("error", fail).once("close", close);
      if (this.writableEnded || this.#input?.writableEnded) {
        if (source) this.#dispose(source);
        return;
      }
      if (source) {
        if (
          this.req.method === "HEAD" ||
          this.#select(this.statusCode) === "empty"
        ) {
          this.#dispose(source);
          try {
            this.end();
          } catch (error) {
            fail(error as Error);
          }
          return;
        }
        stop = finished(source, { writable: false }, (error) => {
          if (error) fail(error);
        });
        if (
          this.#encodings &&
          !this.headersSent &&
          !source.readableLength &&
          !source.readableEnded
        ) {
          source.once("readable", start);
        } else start();
        return;
      }

      try {
        if (data === undefined || data === "") this.end();
        else {
          if (!this.headersSent && !this.hasHeader("Content-Type"))
            this.setHeader("Content-Type", ct_text);
          this.end(
            typeof data === "string" || Buffer.isBuffer(data)
              ? data
              : data.toString(),
            encoding as BufferEncoding,
          );
        }
      } catch (error) {
        fail(error as Error);
      }
    });
  }

  /** Send response as `application/json` */
  public async json(
    data: Record<string, unknown> | unknown[],
    stringify = (input: Record<string, unknown> | unknown[]): string =>
      JSON.stringify(input),
  ): Promise<void> {
    const msg = stringify(data);
    return this.setHeader("Content-Type", ct_json).send(msg);
  }

  /** Send response as `text/plain` */
  public text(data: string): Promise<void> {
    return this.setHeader("Content-Type", ct_text).send(data);
  }

  /** Send response as `text/html` */
  public html(data: string): Promise<void> {
    return this.setHeader("Content-Type", ct_html).send(data);
  }

  /** Send response as `application/x-www-form-urlencoded` */
  public form(params: URLSearchParams): Promise<void> {
    return this.setHeader("Content-Type", ct_form).send(params.toString());
  }

  /** Send a file */
  public async sendFile(
    path: URL | string,
    options?: Pick<Stats, "isFile" | "mtime" | "size">,
  ): Promise<void> {
    const url = path instanceof URL ? new URL(path.href) : pathToFileURL(path);

    if (url.protocol !== "file:") {
      throw new TypeError(`Protocol ${url.protocol} is not supported`);
    }

    const stats = options ?? (await stat(path));

    if (!stats.isFile()) {
      throw new Error(`Provided path does not correspond to a regular file`);
    }

    const { mtime, size } = stats;
    const lm = new Date(mtime.toUTCString());

    this.set({ "Last-Modified": lm.toUTCString(), "Accept-Ranges": "bytes" });

    const choice = this.#select(this.statusCode);
    if (choice === "reject") throw new BindenError(406);

    const ims =
      this.req instanceof BindenRequest
        ? this.req.if_modified_since
        : IfModifiedSince.fromString(this.req.headers["if-modified-since"]);

    const { method = "GET" } = this.req;

    if (
      this.statusCode === 200 &&
      (method === "GET" || method === "HEAD") &&
      ims &&
      ims.date >= lm
    ) {
      if (choice === "compress") this.#compressedHeaders();
      return this.status(304).send();
    }

    if (method === "HEAD") return this.setHeader("Content-Length", size).send();

    // mtime alone cannot rule out multiple changes in a single second.
    // Only an exact strong tag can satisfy If-Range.
    const condition = this.req.headers["if-range"];
    const canSlice =
      method === "GET" &&
      this.statusCode === 200 &&
      (condition === undefined ||
        (strongTag(condition) && condition === this.getHeader("ETag"))) &&
      this.#select(206) !== "reject";
    const range = canSlice
      ? this.req instanceof BindenRequest
        ? this.req.range[0]
        : Range.fromString(this.req.headers.range)[0]
      : undefined;

    if (!range) {
      const stream = createReadStream(url);
      return this.setHeader("Content-Length", size).send(stream);
    } else if (typeof range.start === "number" && range.start >= size) {
      const cr = new ContentRange({ size }).toString();
      return this.setHeader("Content-Range", cr).status(416).send();
    }

    const opts = { start: range.start ?? 0, end: size - 1 };

    if (typeof range.end === "number") {
      if (typeof range.start !== "number") {
        const suffix = size - range.end;
        opts.start = suffix < 0 ? 0 : suffix;
      } else if (range.end < opts.end) {
        opts.end = range.end;
      }
    }

    const { start, end } = opts;
    const cl = end - start + 1;

    this.setHeader("Content-Length", cl);

    if (cl === size) {
      const stream = createReadStream(url);
      return this.send(stream);
    }

    const stream = createReadStream(url, { start, end });
    const cr = new ContentRange({ size, start, end }).toString();
    return this.setHeader("Content-Range", cr).status(206).send(stream);
  }
}
