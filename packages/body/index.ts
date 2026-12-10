import {
  BindenAbortError,
  BindenError,
  ContentEncoding,
  type ContentType,
  type Context,
  type IMiddlewareParams,
  Middleware,
  childLogger,
  described,
  formatStack,
  formatting,
  record,
  serializers,
} from "binden";
import { Duplex, Transform, Writable, pipeline } from "node:stream";
import { type IZstdBudget, ZstdDecoding } from "./src/zstd.js";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { addAbortListener } from "node:events";

/** How a selected body is parsed: JSON (with `parse`), text, a form or raw bytes */
export type IBodyKind = "form" | "json" | "raw" | "text";

/**
 * The bodies to parse: a list of media types (`type/subtype`, `type/*`,
 * `* /*`, or a structured syntax suffix such as `+json`), or a function of
 * the `Content-Type` that returns the kind of the body (`null` skips it)
 */
export type IBodyType =
  readonly string[] | ((content_type: ContentType) => IBodyKind | null);

/**
 * Parses a JSON body into its final value (`T`), synchronously or not:
 * `undefined` tells that the body is invalid (`400 Bad Request`)
 */
export type IParse<T = unknown> = (
  input: string,
) => T | undefined | Promise<T | undefined>;

/** What `verify` gets besides the decoded body */
export interface IVerifyInfo {
  /** The body as received (before its content codings are removed), with `verify_encoded` only */
  readonly encoded: Buffer | null;
}

/**
 * Checks a body (e.g. its signature) before it is parsed, synchronously or
 * not: a `BindenError` that it throws is the reply, any other failure is a
 * `500 Internal Server Error`
 */
export type IVerify = (
  decoded: Buffer,
  context: Context,
  info: IVerifyInfo,
) => unknown;

/** The options of a `BodyParser` */
export interface IBodyParserOptions<T = unknown> extends IMiddlewareParams {
  /**
   * Parses a JSON body (`JSON.parse()` by default): its result (or what its
   * promise resolves to) is `request.body`
   */
  parse?: IParse<T> | undefined;
  /**
   * The largest body in bytes once its content codings are removed, at every
   * stage of the decoding (no limit by default, `Infinity`): a larger one
   * gets a `413 Content Too Large`
   */
  limit?: number | undefined;
  /**
   * The largest body in bytes as received (no limit by default, `Infinity`):
   * a larger `Content-Length` gets a `413 Content Too Large` before the body
   * is read, as does a larger body once read
   */
  encoded_limit?: number | undefined;
  /**
   * The bodies to parse (JSON, `+json`, `text/plain` and forms by default):
   * the others are skipped, and left to the next middlewares
   */
  type?: IBodyType | undefined;
  /** Whether `application/octet-stream` is parsed, as a `Buffer` (`false`) */
  raw?: boolean | undefined;
  /** Whether the default `parse` accepts only an object or an array (`true`) */
  strict?: boolean | undefined;
  /** The most parameters of a form (`1000`): more get a `413 Content Too Large` */
  parameter_limit?: number | undefined;
  /** Checks the decoded body before it is parsed, even when it is empty */
  verify?: IVerify | undefined;
  /** Whether `verify` gets the body as received too (`false`) */
  verify_encoded?: boolean | undefined;
  /**
   * Whether the `zstd` content coding is decoded (`false`): the API of
   * Node.js is experimental. A request has at most 1024 `zstd` frames and
   * 64 MiB of their decoders (more get a `413 Content Too Large` of code
   * `zstd_frames`).
   */
  zstd?: boolean | undefined;
}

/** A decoding stream (of Node.js), which counts the bytes that it has consumed */
type IDecoding = Duplex & { readonly bytesWritten: number };

/**
 * A decoder of a content coding, created once every coding is known to be
 * supported: the `zstd` codings of a request share one `budget`
 */
type IDecoder = (budget: IZstdBudget) => IDecoding;

/** The outcome of a callback of the options that has settled */
type IOutcome<R> =
  | { readonly ok: true; readonly value: R }
  | { readonly ok: false; readonly error: unknown };

/** The logger of the parser (a child of `context.log`) */
type ILog = Context["log"];

/** What the parse of a body uses of its context, each read once (see `#start()`) */
interface IExchange {
  readonly request: Context["request"];
  readonly response: Context["response"];
  readonly signal: AbortSignal;
}

/** The body as read (see `#read()`): decoded, and as received with `verify_encoded` */
interface IRead {
  readonly decoded: Buffer;
  readonly encoded: Buffer | null;
}

/** A parse that has started (see `#start()`), with what the rest of it needs */
interface IStarted {
  readonly request: Context["request"];
  readonly kind: IBodyKind;
  readonly decoder: TextDecoder | null;
  readonly log: ILog;
  readonly signal: AbortSignal;
  readonly read: Promise<IRead>;
}

/**
 * The first failure of a late call of a context, formatted: the rejection of
 * its parse (what is thrown may be anything, an error or not)
 */
interface IFailure {
  readonly error: Error;
}

/** The most content codings that a body may have */
const MAX_CODINGS = 2;

/** The error of the data after the end of a content coding */
const TRAILING = "Data after the end of a content coding";

/** The error of a parser that starts once the response has finished */
const DISCARDED = "The body has been discarded once the response finished";
const DECODED_STREAM = "The request must emit bytes; setEncoding() was called";
const CANCELLED = Symbol("cancelled");

const kinds: ReadonlySet<string> = new Set(["form", "json", "raw", "text"]);

const token = "[!#$%&'*+.^_`|~\\w-]+";

/** `type/subtype` (either may be `*`), or a structured syntax suffix (`+json`) */
const mediaRange = new RegExp(`^(?:${token}/${token}|\\+${token})$`, "u");

/** A JSON text that the strict default `parse` accepts: an object or an array */
const strictJSON = /^[\t\n\r ]*[[{]/u;

/** The requests whose body has been claimed by a parser (read, or being read) */
const claimed = new WeakSet<object>();

function isKind(value: unknown): value is IBodyKind {
  return typeof value === "string" && kinds.has(value);
}

/** Does nothing (e.g. with a rejection that is observed) */
function ignore(): void {
  // Observed
}

/** The outcome of a call that may throw */
function attempt<R>(call: () => R): IOutcome<R> {
  try {
    return { ok: true, value: call() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

/** Whether a media type matches an entry of `type` */
function matches(entry: string, type: string): boolean {
  if (entry.startsWith("+")) {
    return type.endsWith(entry) && !type.endsWith(`/${entry}`);
  }
  const [range = "", subrange = ""] = entry.split("/");
  const [main = "", sub = ""] = type.split("/");
  return (
    (range === "*" || range === main) && (subrange === "*" || subrange === sub)
  );
}

/** The kind of a media type that a list of `type` selects */
function kindOf(type: string): IBodyKind {
  if (type === "application/json" || type.endsWith("+json")) {
    return "json";
  } else if (type === "application/x-www-form-urlencoded") {
    return "form";
  } else if (type.startsWith("text/")) {
    return "text";
  }
  return "raw";
}

/** Whether a form has more than `max` parameters (counted without parsing it) */
function tooManyParameters(form: string, max: number): boolean {
  let count = 0;
  let start = 0;
  while (count <= max) {
    const end = form.indexOf("&", start);
    const stop = end === -1 ? form.length : end;
    if (stop > start) {
      count += 1;
    }
    if (end === -1) {
      break;
    }
    start = end + 1;
  }
  return count > max;
}

/**
 * The content codings of a body, in the order to remove them, or `null` when
 * one is unknown: `identity` is no coding (RFC 9110, section 8.4.1)
 */
function codingsOf(header: string | undefined): ContentEncoding[] | null {
  const codings = (header ?? "")
    .split(",")
    .filter((element) => element.trim().toLowerCase() !== "identity");
  return ContentEncoding.fromString(codings.join(","));
}

/** A limit: a non-negative integer, or `Infinity` */
function validateLimit(name: string, value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw formatStack(new TypeError(`\`${name}\` is not a number`));
  } else if (
    value !== Infinity &&
    !(Number.isSafeInteger(value) && value >= 0)
  ) {
    throw formatStack(
      new RangeError(
        `\`${name}\` is not a non-negative integer or \`Infinity\``,
      ),
    );
  }
  return value;
}

function validateBoolean(name: string, value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw formatStack(new TypeError(`\`${name}\` is not a boolean`));
  }
  return value;
}

/** The entries of a list of `type`, in lowercase */
function validateTypes(type: unknown): readonly string[] {
  if (!Array.isArray(type)) {
    throw formatStack(new TypeError("`type` is not an array or a function"));
  }
  return type.map((entry: unknown) => {
    if (typeof entry !== "string" || !mediaRange.test(entry)) {
      throw formatStack(
        new TypeError(`Invalid media type in \`type\`: ${described(entry)}`),
      );
    }
    return entry.toLowerCase();
  });
}

/**
 * The error of an aborted request: a client that has gone away is a
 * `400 Bad Request` (`aborted`), a deadline or a shutdown is the reason of
 * `context.signal`
 */
function abortError(reason: unknown): Error {
  return reason instanceof BindenAbortError && reason.reason !== "client_closed"
    ? reason
    : new BindenError(400, { code: "aborted", cause: reason });
}

/** Rejects a parse whose request has already been cancelled. */
function checkAbort(signal: AbortSignal, log: ILog): void {
  if (signal.aborted) {
    record(log, "debug", "The request has been aborted");
    throw abortError(signal.reason);
  }
}

/** The application changed the stream before the parser could read its bytes. */
function decodedStream(): BindenError {
  return new BindenError(500, { message: DECODED_STREAM });
}

/**
 * Counts the bytes that pass through it (and keeps them in `kept`, if any):
 * more than `limit` fails it with a `413 Content Too Large`
 */
function counter(
  limit: number,
  kept: Buffer[] | null,
  input = false,
): Transform {
  let size = 0;
  return new Transform({
    decodeStrings: !input,
    transform(chunk: Buffer | string, _encoding, callback): void {
      if (typeof chunk === "string") {
        callback(decodedStream());
        return;
      }
      size += chunk.byteLength;
      if (size > limit) {
        callback(new BindenError(413));
        return;
      }
      kept?.push(chunk);
      callback(null, chunk);
    },
  });
}

/**
 * Passes the bytes of a body to a decoder, and fails once the decoder has
 * ended: the decoders of Node.js ignore (and keep reading) what follows the
 * end of what they decode, which is an invalid body. Adds to `trailing` the
 * check of whether the decoder has left some of the bytes that it has been
 * given (e.g. in the chunk where its stream ends), once the body is read.
 */
function guard(decoder: IDecoding, trailing: (() => boolean)[]): Transform {
  let given = 0;
  trailing.push(() => decoder.bytesWritten < given);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      if (decoder.readableEnded) {
        callback(formatStack(new Error(TRAILING)));
        return;
      }
      given += chunk.byteLength;
      callback(null, chunk);
    },
  });
}

/** The options of a `BodyParser`, each read once (see `readOptions()`) */
interface IReadOptions {
  readonly parse: unknown;
  readonly limit: unknown;
  readonly encoded_limit: unknown;
  readonly type: unknown;
  readonly raw: unknown;
  readonly strict: unknown;
  readonly parameter_limit: unknown;
  readonly verify: unknown;
  readonly verify_encoded: unknown;
  readonly zstd: unknown;
  readonly rest: IMiddlewareParams;
}

/** The settings of a `BodyParser`, validated */
interface ISettings<T> {
  readonly parse: IParse<T> | null;
  readonly limit: number;
  readonly encoded_limit: number;
  readonly types: readonly string[] | null;
  readonly type: ((content_type: ContentType) => unknown) | null;
  readonly strict: boolean;
  readonly parameter_limit: number;
  readonly verify: IVerify | null;
  readonly verify_encoded: boolean;
  readonly zstd: boolean;
}

/** The media types that a `BodyParser` parses by default */
const defaultTypes: readonly string[] = [
  "application/json",
  "+json",
  "text/plain",
  "application/x-www-form-urlencoded",
];

/**
 * Reads the options of a `BodyParser` once, with their defaults: anything but
 * an object is refused with a `TypeError` before anything is read, which
 * describes it (see `described()`)
 */
function readOptions(options: unknown): IReadOptions {
  if (typeof options !== "object" || options === null) {
    throw formatStack(
      new TypeError(`\`options\` is not an object: ${described(options)}`),
    );
  }
  const {
    parse,
    limit = Infinity,
    encoded_limit = Infinity,
    type,
    raw = false,
    strict = true,
    parameter_limit = 1000,
    verify,
    verify_encoded = false,
    zstd = false,
    ...rest
  } = options as IBodyParserOptions;
  return {
    parse,
    limit,
    encoded_limit,
    type,
    raw,
    strict,
    parameter_limit,
    verify,
    verify_encoded,
    zstd,
    rest,
  };
}

/** Validates the options of a `BodyParser` (see `readOptions()`) */
function settingsOf<T>({
  parse,
  limit,
  encoded_limit,
  type,
  raw,
  strict,
  parameter_limit,
  verify,
  verify_encoded,
  zstd,
}: IReadOptions): ISettings<T> {
  if (typeof parse !== "undefined" && typeof parse !== "function") {
    throw formatStack(new TypeError("`parse` is not a function"));
  } else if (typeof verify !== "undefined" && typeof verify !== "function") {
    throw formatStack(new TypeError("`verify` is not a function"));
  }
  const limits = {
    limit: validateLimit("limit", limit),
    encoded_limit: validateLimit("encoded_limit", encoded_limit),
    parameter_limit: validateLimit("parameter_limit", parameter_limit),
  };
  const raws = validateBoolean("raw", raw);
  const flags = {
    strict: validateBoolean("strict", strict),
    verify_encoded: validateBoolean("verify_encoded", verify_encoded),
    zstd: validateBoolean("zstd", zstd),
  };

  let types: readonly string[] | null = null;
  let select: ((content_type: ContentType) => unknown) | null = null;
  if (typeof type === "function") {
    if (raws) {
      throw formatStack(
        new TypeError("`raw` cannot be used with a `type` function"),
      );
    }
    select = type as (content_type: ContentType) => unknown;
  } else {
    const listed =
      typeof type === "undefined" ? defaultTypes : validateTypes(type);
    types = raws ? [...listed, "application/octet-stream"] : listed;
  }

  return {
    ...limits,
    ...flags,
    types,
    type: select,
    // `JSON.parse` itself is the default parse
    parse:
      typeof parse === "undefined" || parse === JSON.parse
        ? null
        : (parse as IParse<T>),
    verify: (verify as IVerify | undefined) ?? null,
  };
}

/**
 * Parses the body of a request into `request.body`: JSON (with `parse`),
 * text, a form (`URLSearchParams`) or raw bytes (a `Buffer`), once its
 * content codings are removed. The bodies that `type` does not select are
 * skipped (e.g. left to `@binden/multipart`).
 */
export class BodyParser<T = unknown> extends Middleware {
  readonly #parse: IParse<T> | null;
  readonly #limit: number;
  readonly #encoded_limit: number;
  readonly #types: readonly string[] | null;
  readonly #type: ((content_type: ContentType) => unknown) | null;
  readonly #strict: boolean;
  readonly #parameter_limit: number;
  readonly #verify: IVerify | null;
  readonly #verify_encoded: boolean;
  readonly #zstd: boolean;

  /**
   * A body parser with its options (see `IBodyParserOptions`), checked: an
   * invalid one throws a `TypeError` (or a `RangeError` for a limit that is not
   * a non-negative integer or `Infinity`), and so does anything but an object
   * (or `undefined`, the defaults). What reading them throws (e.g. a revoked
   * proxy, or a getter that throws) is formatted (see `formatting()`).
   */
  public constructor(options: IBodyParserOptions<T> = {}) {
    const read = formatting(() => readOptions(options));
    super(read.rest);
    const settings = formatting(() => settingsOf<T>(read));
    this.#parse = settings.parse;
    this.#limit = settings.limit;
    this.#encoded_limit = settings.encoded_limit;
    this.#types = settings.types;
    this.#type = settings.type;
    this.#strict = settings.strict;
    this.#parameter_limit = settings.parameter_limit;
    this.#verify = settings.verify;
    this.#verify_encoded = settings.verify_encoded;
    this.#zstd = settings.zstd;
  }

  /**
   * Parses the body of the request into `request.body`, unless the method has
   * no body, its `Content-Type` is not selected, or it has already been parsed:
   * a `BindenError` for a body that cannot be parsed (see the README)
   */
  public async run(context: Context): Promise<void> {
    // What reading the context throws (e.g. of a value that is not a
    // context) is formatted (see `formatting()`): it is read before anything
    // is awaited, each of its properties once, and what it gives is kept
    const started = formatting(() => this.#start(context));
    if (started === null) {
      return;
    }
    try {
      await this.#complete(context, started);
    } catch (error: unknown) {
      // Also what the context gives throws once something has been awaited
      // (e.g. its signal or the setter of `request.body`)
      throw formatStack(error as Error);
    }
  }

  /** Verifies and parses the body once it is read (see `run()`) */
  async #complete(
    context: Context,
    { request, kind, decoder, log, signal, read }: IStarted,
  ): Promise<void> {
    const { decoded, encoded } = await read;
    checkAbort(signal, log);

    if (this.#verify) {
      const verify = this.#verify;
      const info: IVerifyInfo = {
        encoded: this.#verify_encoded ? (encoded ?? decoded) : null,
      };
      const outcome = await BodyParser.#call(
        () => verify(decoded, context, info),
        signal,
        log,
      );
      if (!outcome.ok) {
        record(log, "debug", "`verify` has refused the body", {
          failure: serializers.error(outcome.error),
        });
        throw outcome.error instanceof BindenError
          ? outcome.error
          : new BindenError(500, { cause: outcome.error });
      }
    }

    let text = "";
    if (decoder) {
      try {
        text = decoder.decode(decoded);
      } catch (error: unknown) {
        record(log, "debug", "The body is not valid in its charset", {
          charset: decoder.encoding,
        });
        throw new BindenError(400, { cause: error });
      }
    }

    if (kind === "json" && text === "") {
      // An empty JSON body has no value (`undefined`)
      return;
    }
    const body =
      kind === "json"
        ? await this.#json(text, signal, log)
        : kind === "form"
          ? this.#form(text, log)
          : kind === "text"
            ? text
            : decoded;
    checkAbort(signal, log);
    request.body = body;
  }

  /**
   * Starts the parse of the body of the request of a context (see `run()`):
   * `null` when it is not parsed, otherwise the read of the body (see
   * `#read()`), and what the rest of the parse needs of the context
   */
  #start(context: Context): IStarted | null {
    const { request } = context;
    const { method = "GET" } = request;
    if (BodyParser.#methods.has(method)) {
      return null;
    }
    const { signal } = context;
    // Read once (see `run()`): what getting it throws (e.g. a `log` getter of
    // a subclass of `Context`) drops the records of the parse, never the
    // parse, as binden drops its own (a logger of binden over nothing drops
    // them)
    let parent: unknown = null;
    try {
      parent = context.log;
    } catch {
      // Dropped
    }
    // Made by the private path of binden: never a `child()` (nor a method)
    // that the application has replaced
    const log = childLogger(parent as Context["log"], {
      middleware: BodyParser.name,
    });
    const { content_type } = request;

    const kind = content_type === null ? null : this.#kind(content_type, log);
    if (kind === null) {
      record(log, "debug", "The `Content-Type` is not selected", {
        content_type: content_type?.type ?? null,
      });
      return null;
    } else if (claimed.has(request)) {
      record(log, "debug", "The body has already been parsed");
      return null;
    }
    claimed.add(request);

    const exchange: IExchange = { request, response: context.response, signal };
    const { decoders, decoder } = this.#prepare(
      exchange,
      content_type as ContentType,
      kind,
      log,
    );
    const read = this.#read(exchange, decoders, this.#requiresBytes(kind), log);
    return { request, kind, decoder, log, signal, read };
  }

  /** The kind of a body, `null` when `type` does not select it */
  #kind(content_type: ContentType, log: ILog): IBodyKind | null {
    if (this.#types !== null) {
      const { type } = content_type;
      return this.#types.some((entry) => matches(entry, type))
        ? kindOf(type)
        : null;
    }

    const select = this.#type as (content_type: ContentType) => unknown;
    const outcome = attempt(() => select(content_type));
    if (!outcome.ok) {
      record(log, "error", "The `type` function has failed", {
        failure: serializers.error(outcome.error),
      });
      throw new BindenError(500, { cause: outcome.error });
    }
    const kind = outcome.value;
    if (kind === null || isKind(kind)) {
      return kind;
    }
    // E.g. a promise, whose rejection is observed
    Promise.resolve(kind).catch(ignore);
    record(log, "error", "The `type` function has returned an invalid kind");
    throw new BindenError(500);
  }

  /** Whether interpreting string chunks would corrupt the bytes we promise. */
  #requiresBytes(kind: IBodyKind): boolean {
    return kind === "raw" || this.#verify !== null || this.#verify_encoded;
  }

  /**
   * Checks what can be checked before the body is read: the request, its
   * content codings (decoders are created only once all are supported), its
   * charset and its `Content-Length`. A refusal closes the connection after
   * the reply, as the body is not read.
   */
  #prepare(
    { request, response }: IExchange,
    content_type: ContentType,
    kind: IBodyKind,
    log: ILog,
  ): { decoders: IDecoder[]; decoder: TextDecoder | null } {
    const refuse = (error: Error, message: string, extra?: object): Error => {
      record(log, "debug", message, { ...extra });
      if (!response.headersSent) {
        response.setHeader("Connection", "close");
      }
      return error;
    };

    // An aborted signal stops the reading (see `#read()`)
    if (response.writableFinished) {
      // Node.js reads and discards what has not been read once the response
      // has finished: what is left of the body would be missing
      record(log, "error", DISCARDED);
      throw new BindenError(500, { message: DISCARDED });
    } else if (request.readableDidRead || request.readableEnded) {
      // E.g. by a middleware that has read the stream itself
      record(log, "error", "The body has already been read");
      throw new BindenError(500);
    } else if (request.destroyed) {
      throw refuse(abortError(null), "The request has been aborted");
    }

    const codings = codingsOf(request.headers["content-encoding"]);
    if (codings === null) {
      throw refuse(new BindenError(415), "Unsupported content coding");
    } else if (codings.length > MAX_CODINGS) {
      throw refuse(new BindenError(415), "Too many content codings", {
        codings: codings.length,
      });
    }

    const decoders: IDecoder[] = [];
    for (const { encoding } of codings) {
      const decoder = this.#decoder(encoding);
      if (decoder === null) {
        throw refuse(new BindenError(415), "Unsupported content coding", {
          encoding,
        });
      }
      decoders.push(decoder);
    }

    if (
      (decoders.length > 0 || this.#requiresBytes(kind)) &&
      request.readableEncoding !== null
    ) {
      throw refuse(decodedStream(), DECODED_STREAM);
    }

    let decoder: TextDecoder | null = null;
    if (kind !== "raw") {
      const charset = content_type.charset ?? "utf-8";
      try {
        decoder = new TextDecoder(charset, { fatal: true });
      } catch (error: unknown) {
        const unsupported = new BindenError(415, { cause: error });
        throw refuse(unsupported, "Unsupported charset", { charset });
      }
    }

    const length = Number(request.headers["content-length"] ?? Number.NaN);
    if (
      length > this.#encoded_limit ||
      (decoders.length === 0 && length > this.#limit)
    ) {
      throw refuse(new BindenError(413), "The body is too large", { length });
    }

    return { decoders, decoder };
  }

  /** The decoder of a content coding, `null` when it is not supported */
  #decoder(encoding: string): IDecoder | null {
    if (encoding === "gzip" || encoding === "x-gzip") {
      return (): IDecoding => createGunzip();
    } else if (encoding === "deflate") {
      return (): IDecoding => createInflate();
    } else if (encoding === "br") {
      return (): IDecoding => createBrotliDecompress();
    } else if (encoding === "zstd" && this.#zstd) {
      return (budget): IDecoding => new ZstdDecoding(budget);
    }
    return null;
  }

  /**
   * Reads an undecoded body directly, or counts the input and each decoder's
   * output separately (`encoded_limit` and `limit`). A refusal (or an abort) stops the reading: the
   * request is paused (not destroyed, so that the reply is sent), every
   * decoder destroyed and the connection closed after the reply. A client
   * that goes away is an abort, also once the response has finished. What a
   * later call of the request, the response, the signal or the logger
   * throws (e.g. of a context that only looks like one) stops it the same
   * way, and is the rejection, formatted (the first one, see `IFailure`).
   */
  #read(
    { request, response, signal }: IExchange,
    decoders: readonly IDecoder[],
    requiresBytes: boolean,
    log: ILog,
  ): Promise<IRead> {
    const direct = decoders.length === 0;
    const kept: Buffer[] | null = this.#verify_encoded && !direct ? [] : null;
    const wire = direct ? null : counter(this.#encoded_limit, kept, true);
    const stages: (Duplex | Writable)[] = [];
    const trailing: (() => boolean)[] = [];
    const chunks: Buffer[] = [];
    if (wire !== null) {
      // Over every `zstd` coding of the body
      const budget: IZstdBudget = { frames: 0, memory: 0 };
      stages.push(wire);
      for (const create of decoders) {
        const decoder = create(budget);
        stages.push(
          guard(decoder, trailing),
          decoder,
          counter(this.#limit, null),
        );
      }
      stages.push(
        new Writable({
          write(chunk: Buffer, _encoding, callback): void {
            chunks.push(chunk);
            callback();
          },
        }),
      );
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const hasSettled = (): boolean => settled;
      let failure: IFailure | null = null;
      let registering = false;
      let afterRegistration: (() => void) | null = null;
      const cleanups: (() => void)[] = [];
      const keep = (error: unknown): IFailure => {
        failure ??= { error: formatStack(error as Error) };
        return failure;
      };
      // A call of the context: what it throws is recorded, and the parse
      // goes on stopping (or ending)
      const guarded = (call: () => void): void => {
        try {
          call();
        } catch (error: unknown) {
          keep(error);
        }
      };
      const settle = (): boolean => {
        if (hasSettled()) {
          return false;
        }
        settled = true;
        for (const cleanup of cleanups) {
          guarded(cleanup);
        }
        return true;
      };
      const fail = (error: Error, message: string): void => {
        if (registering) {
          afterRegistration ??= (): void => {
            fail(error, message);
          };
          return;
        }
        if (!settle()) {
          return;
        }
        guarded(() => {
          record(log, "debug", message, { failure: serializers.error(error) });
        });
        // Paused (once nothing else reads it), not destroyed: the reply is sent
        guarded(() => {
          if (wire === null) {
            request.pause();
          } else {
            request.unpipe(wire);
          }
        });
        for (const stream of stages) {
          stream.destroy();
        }
        guarded(() => {
          if (!response.headersSent) {
            response.setHeader("Connection", "close");
          }
        });
        reject(failure === null ? error : failure.error);
      };
      // newListener and pipe can run code before the attachment has finished.
      // Defer cleanup until the new attachment actually exists.
      const register = (attach: () => void, detach?: () => void): void => {
        if (hasSettled()) {
          return;
        }
        if (detach) {
          cleanups.push(detach);
        }
        registering = true;
        try {
          attach();
        } finally {
          registering = false;
          const pending = afterRegistration;
          afterRegistration = null;
          pending?.();
        }
      };
      // A callback of the signal or of the streams of the context: what it
      // throws stops the parse
      const late = (call: () => void): void => {
        try {
          call();
        } catch (error: unknown) {
          fail(keep(error).error, "A call of the context has failed");
        }
      };
      const finish = (): void => {
        if (registering) {
          afterRegistration ??= (): void => {
            late(finish);
          };
          return;
        }
        if (hasSettled()) {
          return;
        }
        // Construct the buffers before detaching: if an allocation fails,
        // the read still fails through the same guarded cleanup.
        const decoded = Buffer.concat(chunks);
        const encoded = kept === null ? null : Buffer.concat(kept);
        if (settle()) {
          if (failure === null) {
            resolve({ decoded, encoded });
          } else {
            reject(failure.error);
          }
        }
      };

      // What Node.js throws for what the context has given (e.g. a signal
      // that is not an `AbortSignal`) stops it too, formatted
      try {
        const aborted = (): void => {
          late(() => {
            fail(abortError(signal.reason), "The request has been aborted");
          });
        };
        let listener: Disposable | null = null;
        register(
          () => {
            listener = addAbortListener(signal, aborted);
            if (signal.aborted) {
              aborted();
            }
          },
          () => {
            listener?.[Symbol.dispose]();
          },
        );
        if (hasSettled()) {
          return;
        }
        // Not `finished()`, whose listeners read the request again, outside
        // of any guard: an error of the request, or a close before its end,
        // is an abort
        let ended = false;
        const onEnd = (): void => {
          ended = true;
          late(() => {
            if (hasSettled() || afterRegistration !== null) {
              return;
            }
            // A decoder can consume an incomplete code unit without emitting
            // a string chunk. Check the source before accepting its end.
            if (
              (!direct || requiresBytes) &&
              request.readableEncoding !== null
            ) {
              fail(decodedStream(), DECODED_STREAM);
            } else if (direct) {
              finish();
            }
          });
        };
        const onError = (error: unknown): void => {
          late(() => {
            fail(abortError(error), "The request has been aborted");
          });
        };
        const onClose = (): void => {
          if (!ended) {
            late(() => {
              fail(abortError(null), "The request has been aborted");
            });
          }
        };
        register(
          () => {
            request.once("end", onEnd);
          },
          () => {
            request.off("end", onEnd);
          },
        );
        register(
          () => {
            request.on("error", onError);
          },
          () => {
            request.off("error", onError);
          },
        );
        register(
          () => {
            request.once("close", onClose);
          },
          () => {
            request.off("close", onClose);
          },
        );
        if (hasSettled()) {
          return;
        }
        // Once the response has finished, Node.js no longer tells the request
        // that the client has gone away, but its connection closes. A body that
        // has been received whole is still read. (A parser does not start once
        // the response has finished, and before, a closed connection has
        // destroyed the request.)
        const { socket } = request;
        const closed = (): void => {
          late(() => {
            if (!request.complete) {
              fail(abortError(null), "The request has been aborted");
            }
          });
        };
        register(
          () => {
            socket.once("close", closed);
          },
          () => {
            socket.off("close", closed);
          },
        );
        if (hasSettled()) {
          return;
        }
        if (wire === null) {
          const limit = Math.min(this.#limit, this.#encoded_limit);
          let size = 0;
          const onData = (input: Buffer | string): void => {
            if (hasSettled() || afterRegistration !== null) {
              return;
            }
            late(() => {
              if (requiresBytes && typeof input === "string") {
                fail(decodedStream(), DECODED_STREAM);
                return;
              }
              // Preserve string-mode compatibility for ordinary parsing.
              const chunk =
                typeof input === "string" ? Buffer.from(input) : input;
              size += chunk.byteLength;
              if (size > limit) {
                fail(new BindenError(413), "The body is too large");
              } else {
                chunks.push(chunk);
              }
            });
          };
          register(
            () => {
              request.on("data", onData);
            },
            () => {
              request.off("data", onData);
            },
          );
          const paused = !hasSettled() && request.readableFlowing === false;
          if (paused) {
            // Adding a data listener leaves an explicitly paused stream paused.
            register(() => {
              request.resume();
            });
          }
        } else {
          pipeline(stages, (error) => {
            if (error instanceof BindenError) {
              fail(
                error,
                error.status === 500 ? DECODED_STREAM : "The body is too large",
              );
            } else if (error) {
              const invalid = new BindenError(400, { cause: error });
              fail(invalid, "The body cannot be decoded");
            } else if (trailing.some((left) => left())) {
              const cause = formatStack(new Error(TRAILING));
              const invalid = new BindenError(400, { cause });
              fail(invalid, "The body cannot be decoded");
            } else if (!hasSettled()) {
              late(finish);
            }
          });
          register(() => {
            request.pipe(wire);
          });
        }
      } catch (error: unknown) {
        fail(keep(error).error, "The body cannot be read");
      }
    });
  }

  /**
   * The value of a JSON body that is not empty: a `400 Bad Request` when it
   * has only whitespace or cannot be parsed
   */
  async #json(text: string, signal: AbortSignal, log: ILog): Promise<unknown> {
    if (text.trim() === "") {
      record(log, "debug", "The JSON body has only whitespace");
      throw new BindenError(400);
    }

    if (this.#parse === null) {
      if (this.#strict && !strictJSON.test(text)) {
        record(log, "debug", "The JSON body is not an object or an array");
        throw new BindenError(400);
      }
      try {
        return JSON.parse(text) as unknown;
      } catch (error: unknown) {
        record(log, "debug", "The JSON body cannot be parsed");
        throw new BindenError(400, { cause: error });
      }
    }

    const parse = this.#parse;
    const outcome = await BodyParser.#call(() => parse(text), signal, log);
    if (!outcome.ok) {
      record(log, "debug", "`parse` has failed", {
        failure: serializers.error(outcome.error),
      });
      throw outcome.error instanceof BindenError
        ? outcome.error
        : new BindenError(500, { cause: outcome.error });
    } else if (typeof outcome.value === "undefined") {
      // E.g. a parser of `ajv`, which tells why in its `message`
      const { message } = parse as { message?: unknown };
      record(log, "debug", "`parse` has not parsed the body");
      throw new BindenError(400, {
        ...(typeof message === "string" ? { message } : {}),
      });
    }
    return outcome.value;
  }

  /** The parameters of a form, at most `parameter_limit` of them */
  #form(text: string, log: ILog): URLSearchParams {
    if (tooManyParameters(text, this.#parameter_limit)) {
      record(log, "debug", "The form has too many parameters", {
        parameter_limit: this.#parameter_limit,
      });
      throw new BindenError(413);
    }
    return new URLSearchParams(text);
  }

  /**
   * Calls a callback of the options (`parse` or `verify`) and awaits its
   * result, unless the request is aborted first: its late result is then
   * ignored, and its late rejection observed
   */
  static async #call<R>(
    call: () => R | PromiseLike<R>,
    signal: AbortSignal,
    log: ILog,
  ): Promise<IOutcome<R>> {
    const outcome = await new Promise<IOutcome<R> | null>((resolve, reject) => {
      // Called (in a microtask) when the signal has already been aborted
      const listener = addAbortListener(signal, () => {
        resolve(null);
      });
      // What removing the listener throws (e.g. of a signal that only looks
      // like one) is the rejection: the outcome is observed either way
      const done = (settled: IOutcome<R> | null): void => {
        try {
          listener[Symbol.dispose]();
          resolve(settled);
        } catch (error: unknown) {
          reject(formatStack(error as Error));
        }
      };
      Promise.resolve()
        .then(() => (signal.aborted ? CANCELLED : call()))
        .then(
          (value) => {
            done(value === CANCELLED ? null : { ok: true, value });
          },
          (error: unknown) => {
            done({ ok: false, error });
          },
        );
    });
    if (outcome === null) {
      record(log, "debug", "The request has been aborted");
      throw abortError(signal.reason);
    }
    checkAbort(signal, log);
    return outcome;
  }

  /** Set of methods with no request body */
  public static get unsupported_methods(): Set<string> {
    return new Set(BodyParser.#methods);
  }

  static readonly #methods: ReadonlySet<string> = new Set([
    "GET",
    "HEAD",
    "OPTIONS",
    "TRACE",
  ]);
}

/**
 * A `BodyParser` with the default options: without limits (set `limit` and
 * `encoded_limit` in production)
 */
export default new BodyParser();
