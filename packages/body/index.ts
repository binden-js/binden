import { finished, type Readable } from "node:stream";
import { createInflate, createGunzip, createBrotliDecompress } from "node:zlib";
import {
  BindenError,
  Middleware,
  type IMiddlewareParams,
  type Context,
  ct_text,
  ct_json,
  ct_form,
} from "binden";

export type IBodyContentType = typeof ct_form | typeof ct_json | typeof ct_text;

export type IParse<T = unknown> = (input: string) => T | undefined;

export interface IBodyParserOptions<T = unknown> extends IMiddlewareParams {
  parse?: IParse<T>;
}

export class BodyParser<T = unknown> extends Middleware {
  readonly #parse: IParse<T>;

  public constructor({ parse, ...rest }: IBodyParserOptions = {}) {
    super(rest);
    if (typeof parse !== "undefined" && typeof parse !== "function") {
      throw new TypeError("`parse` is not a function");
    }
    this.#parse = parse ?? JSON.parse;
  }

  public async run(context: Context): Promise<void> {
    const { name: middleware } = BodyParser;
    const { request, log: logger } = context;
    const log = logger.child({ middleware });
    const { destroyed, method = "GET" } = request;

    if (BodyParser.#methods.has(method)) {
      log.debug("Unsupported method", { method });
      return;
    }

    if (destroyed) {
      log.debug("Skip parsing", { destroyed });
      return;
    }

    const { content_type } = request;

    const type = content_type?.type ?? null;

    if (type !== ct_json && type !== ct_text && type !== ct_form) {
      log.debug("Unsupported Content-Type", { content_type: type });
      return;
    }

    const decoders = request.content_encoding.map(({ encoding }) => {
      if (encoding === "gzip" || encoding === "x-gzip") return createGunzip;
      if (encoding === "deflate") return createInflate;
      if (encoding === "br") return createBrotliDecompress;
      log.debug("Unsupported encoding", { encoding });
      throw new BindenError(415);
    });

    const streams = decoders.map((create) => create());
    const output = streams.at(-1) ?? request;
    const chunks: Buffer[] = [];
    const collect = (chunk: Buffer): void => {
      chunks.push(chunk);
    };
    const cleanup: (() => void)[] = [];

    try {
      await new Promise<void>((resolve, reject) => {
        // A decoder can still be flushing when the incoming request closes
        // normally. Only the final readable signals a complete body.
        const watch = (stream: Readable): void => {
          cleanup.push(
            finished(stream, (error) => {
              if (error) reject(error);
              else if (stream === output) resolve();
            }),
          );
        };
        watch(request);
        let upstream: Readable = request;
        for (const decoder of streams) {
          watch(decoder);
          upstream.pipe(decoder);
          upstream = decoder;
        }
        output.on("data", collect);
      });
    } catch (error) {
      log.debug("Reading request body failed", { error });
      throw new BindenError(415, { cause: error });
    } finally {
      output.off("data", collect);
      for (const stop of cleanup) stop();
      let upstream: Readable = request;
      for (const decoder of streams) {
        upstream.unpipe(decoder);
        decoder.destroy();
        upstream = decoder;
      }
    }

    const body = Buffer.concat(chunks).toString();
    try {
      request.body =
        type === ct_json
          ? this.#parse(body)
          : type === ct_form
            ? new URLSearchParams(body)
            : body;
    } catch (error: unknown) {
      log.debug("Request body does not match provided Content-Type", {
        error,
        type,
        body,
      });

      throw new BindenError(415, { cause: error as Error });
    }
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

export default new BodyParser();
