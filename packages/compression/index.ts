import { type Context, type IMiddlewareParams, Middleware } from "binden";
import {
  canonicalCoding,
  codingWeights,
} from "binden/dist/src/headers/accept-encoding.js";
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
    const header = request.headers["accept-encoding"];
    const accepted = codingWeights(header);
    const allows = (coding: string) => {
      if (header === undefined) return true;
      const name = canonicalCoding(coding);
      if (accepted.has(name)) return accepted.get(name) !== 0;
      return accepted.has("*") ? accepted.get("*") !== 0 : name === "identity";
    };
    const format =
      header === undefined
        ? this.format === "auto"
          ? DefaultCompression
          : this.format
        : Compression.#getFormat(accepted, this.format);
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
    accepted: Map<string, number | null>,
    format: IComressFormats,
  ): Exclude<IComressFormats, "auto"> | "identity" | null {
    const offered =
      format === "auto" ? (["br", "gzip", "deflate"] as const) : [format];
    const ranked = [...accepted].sort(([, a], [, b]) => (b ?? 1) - (a ?? 1));
    for (const [encoding, q_value] of ranked) {
      if (q_value === 0) continue;
      if (encoding === "identity") return encoding;

      const match = offered.find((item) =>
        encoding === "*" ? !accepted.has(item) : item === encoding,
      );
      if (match) return match;
    }

    if (accepted.has("identity") || accepted.get("*") === 0) return null;
    return "identity";
  }
}

export default new Compression();
