import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import {
  type IncomingMessage,
  type OutgoingHttpHeader,
  type OutgoingHttpHeaders,
  ServerResponse,
  STATUS_CODES,
} from "node:http";
import { pipeline, Readable, type Transform, Writable } from "node:stream";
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

function dispose(source: Readable): void {
  if (source.destroyed) return;
  // A pending file open or a custom _destroy can still report an error.
  const ignore = (): void => {};
  source.once("error", ignore).once("close", () => source.off("error", ignore));
  source.destroy();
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

  #onPipe(source: Readable): void {
    // A source may never write. Reject before waiting for its first chunk.
    if (this.headersSent || this.#acceptable(this.statusCode)) return;
    source.unpipe(this);
    this.#refuse();
    dispose(source);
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
    if (this.#input) return true;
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

  #acceptable(status: number): boolean {
    if (status < 200 || status === 204 || status === 304) return true;
    const layers = this.#encodings!;
    const { allows } = layers[0];
    const existing = this.getHeader("Content-Encoding");
    if (existing !== undefined) {
      return String(existing)
        .toLowerCase()
        .split(",")
        .every((item) => allows(item.trim()));
    }
    if (status === 206) return allows("identity");
    return !layers.some(({ format }) => format === null);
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
      input.destroy();
    };
    this.once("close", close);
    input.on("drain", () => this.emit("drain"));
    pipeline([...streams, output], (error) => {
      this.off("close", close);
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
    let layers: Encoding[] | undefined;
    if (this.#encodings && !this.headersSent) {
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
      if (!this.#acceptable(status)) return this.#refuse();
      this.off("pipe", this.#onPipe);
      this.#vary();
      if (this.#empty) {
        if (this.hasHeader("Content-Encoding") && status !== 304)
          this.removeHeader("Content-Encoding");
      } else if (
        status >= 200 &&
        status !== 204 &&
        status !== 206 &&
        status !== 304 &&
        !this.hasHeader("Content-Encoding")
      ) {
        layers = this.#encodings.filter(({ format }) => format !== "identity");
        if (layers.length) {
          this.removeHeader("Content-Length");
          this.setHeader(
            "Content-Encoding",
            layers.map(({ format }) => format!),
          );
        }
      }
    }
    if (this.#cookies?.size && !this.headersSent) {
      for (const cookie of this.#cookies)
        this.appendHeader("Set-Cookie", cookie.toString());
    }
    super.writeHead(status, message, this.#encodings ? undefined : supplied);
    if (layers?.length && this.req.method !== "HEAD") this.#start(layers);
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
    if (this.#refused) {
      const done = typeof encoding === "function" ? encoding : callback;
      if (done) process.nextTick(done);
      return false;
    }
    const args: [unknown, BufferEncoding, typeof callback] = [
      chunk,
      encoding as BufferEncoding,
      callback,
    ];
    return this.#input ? this.#input.write(...args) : super.write(...args);
  }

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
        Number(this.getHeader("Content-Length")) > 0
      )
        this.#empty = false;
      this.writeHead(this.statusCode);
    }
    if (
      !this.#input &&
      !this.#refused &&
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
    if (this.writableEnded) {
      return Promise.resolve();
    }

    if (
      this.#encodings &&
      !this.headersSent &&
      !this.#acceptable(this.statusCode)
    ) {
      if (data instanceof Readable) dispose(data);
      return Promise.reject(new BindenError(406));
    }

    if (typeof data === "undefined" || data === "") {
      return new Promise<void>((resolve) => {
        this.end(resolve);
      });
    } else if (data instanceof Readable) {
      if (this.#encodings && this.req.method === "HEAD") {
        dispose(data);
        return new Promise<void>((resolve) => {
          if (
            !this.headersSent &&
            Number(this.getHeader("Content-Length")) !== 0
          )
            this.writeHead(this.statusCode);
          this.end(resolve);
        });
      }
      return new Promise<void>((resolve, reject) => {
        data.once("error", reject).once("end", resolve).pipe(this);
      });
    }

    if (
      !this.headersSent &&
      typeof this.getHeader("Content-Type") === "undefined"
    ) {
      this.setHeader("Content-Type", ct_text);
    }

    if (typeof data === "string" && encoding) {
      return new Promise<void>((resolve) => {
        this.end(data, encoding, resolve);
      });
    } else if (data instanceof Buffer || typeof data === "string") {
      return new Promise<void>((resolve) => {
        this.end(data, resolve);
      });
    }

    return new Promise<void>((resolve) => {
      this.end(data.toString(), resolve);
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

    const ims =
      this.req instanceof BindenRequest
        ? this.req.if_modified_since
        : IfModifiedSince.fromString(this.req.headers["if-modified-since"]);

    const { method = "GET" } = this.req;

    if ((method === "GET" || method === "HEAD") && ims && ims.date >= lm) {
      return this.status(304).send();
    }

    const range =
      this.req instanceof BindenRequest
        ? this.req.range.shift()
        : Range.fromString(this.req.headers.range).shift();

    const ifRange = new Date((this.req.headers["if-range"] ?? "") as string);

    if (
      !range ||
      ifRange < lm ||
      (this.#encodings &&
        !this.hasHeader("Content-Encoding") &&
        !this.#encodings[0].allows("identity"))
    ) {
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
