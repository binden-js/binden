import {
  BindenError,
  Context,
  type IMiddlewareParams,
  Middleware,
} from "binden";
import type { Transform } from "node:stream";
import { createBrotliCompress, createDeflate, createGzip } from "node:zlib";

export const DefaultCompression = "br";

export type IComressFormats = "auto" | "br" | "deflate" | "gzip";

export interface ICompressionOptions extends IMiddlewareParams {
  format?: IComressFormats;
}

// Prepare earlier layers before committing the complete Content-Encoding list.
const prepare = new WeakMap<Context["response"], () => void>();

export class Compression extends Middleware {
  readonly #format: IComressFormats;

  public constructor({ format = "auto", ...rest }: ICompressionOptions = {}) {
    super(rest);
    this.#format = format;
  }

  public get format(): IComressFormats {
    return this.#format;
  }

  public run(context: Context): Context {
    const vary = String(context.response.getHeader("Vary") ?? "");
    const fields = vary
      .toLowerCase()
      .split(",")
      .map((field) => field.trim());
    if (!fields.includes("*") && !fields.includes("accept-encoding")) {
      context.response.setHeader(
        "Vary",
        vary ? vary + ", Accept-Encoding" : "Accept-Encoding",
      );
    }
    const format = Compression.#getFormat(context, this.format);

    if (format === "identity") {
      return context;
    }

    const { response } = context;

    let stream: Transform | undefined;
    function start(): void {
      if (stream) return;
      prepare.get(response)?.();
      const raw = response.getHeader("Content-Encoding");
      response.setHeader(
        "Content-Encoding",
        raw === undefined
          ? format
          : [format, ...(Array.isArray(raw) ? raw : [String(raw)])],
      );
      response.removeHeader("Content-Length");
      const encoder =
        format === "br"
          ? createBrotliCompress()
          : format === "deflate"
            ? createDeflate()
            : createGzip();
      stream = encoder;
      encoder.once("error", () => response.destroy());
      response.once("close", () => encoder.destroy());
      encoder.pipe(response);
    }

    const proxyResponse = new Proxy(response, {
      get(_r, p: string): unknown {
        if (p === "write" || p === "end") {
          return (...args: unknown[]) => {
            const data = args[0];
            const empty =
              data == null ||
              typeof data === "function" ||
              data === "" ||
              (data instanceof Uint8Array && !data.length);
            if (
              !stream &&
              (p === "write" || !empty) &&
              !response.headersSent &&
              !response.destroyed
            ) {
              start();
              response.flushHeaders();
            }
            const target = stream ?? response;
            const result: unknown = Reflect.apply(target[p], target, args);
            return p === "end" ? proxyResponse : result;
          };
        }
        return Reflect.get(response, p);
      },
    });
    prepare.set(proxyResponse, start);

    return new Proxy(context, {
      get(_ct, p: string): unknown {
        if (p === "response") {
          return proxyResponse;
        }

        return (context as unknown as Record<string, unknown>)[p];
      },

      set(_ct, p: string, value: unknown): boolean {
        (context as unknown as Record<string, unknown>)[p] = value;
        return true;
      },
    });
  }

  static #getFormat(
    context: Context,
    format: IComressFormats,
  ): Exclude<IComressFormats, "auto"> | "identity" {
    const { request } = context;
    if (request.headers["accept-encoding"] === undefined) {
      return format === "auto" ? DefaultCompression : format;
    }

    const offered =
      format === "auto" ? (["br", "gzip", "deflate"] as const) : [format];
    const accepted = request.accept_encoding;
    const explicit = new Set(accepted.map(({ encoding }) => encoding));
    for (const { encoding, q_value } of accepted) {
      if (q_value === 0) continue;
      if (encoding === "identity") return encoding;

      const match = offered.find((item) =>
        encoding === "*" ? !explicit.has(item) : item === encoding,
      );
      if (match) return match;
    }

    if (
      explicit.has("identity") ||
      accepted.some(
        ({ encoding, q_value }) => encoding === "*" && q_value === 0,
      )
    ) {
      throw new BindenError(406);
    }
    return "identity";
  }
}

export default new Compression();
