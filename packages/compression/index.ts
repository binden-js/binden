import { type Context, type IMiddlewareParams, Middleware } from "binden";
import { registerEncoding } from "binden/dist/src/response.js";
import { createBrotliCompress, createDeflate, createGzip } from "node:zlib";

export const DefaultCompression = "br";

export type IComressFormats = "auto" | "br" | "deflate" | "gzip";

export interface ICompressionOptions extends IMiddlewareParams {
  format?: IComressFormats;
}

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
    const { request, response } = context;
    const accepted = request.accept_encoding;
    const allows = (coding: string) => {
      if (request.headers["accept-encoding"] === undefined) return true;
      const name = coding === "x-gzip" ? "gzip" : coding;
      const exact = accepted.find(({ encoding }) => encoding === name);
      if (exact) return exact.q_value !== 0;
      const wildcard = accepted.find(({ encoding }) => encoding === "*");
      return wildcard ? wildcard.q_value !== 0 : name === "identity";
    };
    const format = Compression.#getFormat(context, this.format);
    response[registerEncoding]({
      allows,
      format,
      create:
        format === "br"
          ? createBrotliCompress
          : format === "gzip"
            ? createGzip
            : createDeflate,
    });
    return context;
  }

  static #getFormat(
    context: Context,
    format: IComressFormats,
  ): Exclude<IComressFormats, "auto"> | "identity" | null {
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
      return null;
    }
    return "identity";
  }
}

export default new Compression();
