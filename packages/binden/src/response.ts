import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import {
  type IncomingMessage,
  type OutgoingHttpHeader,
  type OutgoingHttpHeaders,
  ServerResponse,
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
export const resetEncoding = Symbol("resetEncoding");

interface Encoding {
  allows: (coding: string) => boolean;
  format: string | null;
  create: () => Transform;
}

function dispose(source: Readable): void {
  if (source.destroyed) return;
  // A custom _destroy or an in-flight file open can still report an error.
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

  public [registerEncoding](encoding: Encoding): void {
    if (!this.headersSent) (this.#encodings ??= []).unshift(encoding);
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

  public [resetEncoding](): boolean {
    if (!this.headersSent && this.#encodings) {
      this.#vary();
      this.#encodings = undefined;
    }
    if (!this.#input) return false;
    // An explicit end() has handed the last bytes to the encoder. Let it
    // flush even if dispatch subsequently reaches the end of the stack.
    if (!this.#input.writableEnded) this.destroy();
    return true;
  }

  #select(status: number): Encoding[] {
    const layers = this.#encodings!;
    const { allows } = layers[0];
    const existing = this.getHeader("Content-Encoding");
    if (existing !== undefined) {
      const codings = String(existing)
        .toLowerCase()
        .split(",")
        .map((item) => item.trim());
      if (!codings.every(allows)) throw new BindenError(406);
      return [];
    }
    if (status === 206) {
      if (!allows("identity")) throw new BindenError(406);
      return [];
    }
    if (layers.some(({ format }) => format === null))
      throw new BindenError(406);
    return layers.filter(({ format }) => format !== "identity");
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
      this.#vary();
      if (
        this.req.method !== "HEAD" &&
        status >= 200 &&
        status !== 204 &&
        status !== 304
      ) {
        layers = this.#select(status);
        if (this.#empty) {
          layers = [];
          if (this.hasHeader("Content-Encoding"))
            this.removeHeader("Content-Encoding");
        }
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
    if (layers?.length) this.#start(layers);
    return this;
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
    encoding: BufferEncoding,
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
      this.writeHead(this.statusCode);
    }
    if (!this.#input)
      return super.end(chunk, encoding as BufferEncoding, callback);
    const done =
      typeof chunk === "function"
        ? (chunk as () => void)
        : typeof encoding === "function"
          ? encoding
          : callback;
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
      if (source) dispose(source);
      return this.writableFinished
        ? Promise.resolve()
        : Promise.reject(new Error("Response closed"));
    }
    return new Promise<void>((resolve, reject) => {
      let stop: (() => void) | undefined;
      const finish = (): void => {
        cleanup();
        resolve();
      };
      const fail = (error: Error): void => {
        cleanup();
        if (source) dispose(source);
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
        try {
          // Wait for data before committing, so an open/read failure can still
          // become an HTTP error. Pipe straight to the stream that owns drain.
          if (this.#encodings && !this.headersSent) {
            if (source!.readableLength) this.flushHeaders();
            else {
              source!.resume();
              this.end();
              return;
            }
          }
          source!.pipe(this.#input ?? this);
        } catch (error) {
          fail(error as Error);
        }
      };

      this.once("finish", finish).once("error", fail).once("close", close);
      if (this.writableEnded || this.#input?.writableEnded) {
        if (source) dispose(source);
        return;
      }
      if (source) {
        if (
          this.req.method === "HEAD" ||
          this.statusCode === 204 ||
          this.statusCode === 304
        ) {
          dispose(source);
          this.end();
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

    const ims =
      this.req instanceof BindenRequest
        ? this.req.if_modified_since
        : IfModifiedSince.fromString(this.req.headers["if-modified-since"]);

    const { method = "GET" } = this.req;

    if ((method === "GET" || method === "HEAD") && ims && ims.date >= lm) {
      return this.status(304).send();
    }

    if (method === "HEAD") return this.setHeader("Content-Length", size).send();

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
