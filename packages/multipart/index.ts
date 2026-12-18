import {
  BindenError,
  type Context,
  type IMiddlewareParams,
  Middleware,
} from "binden";
import { finished, type Readable } from "node:stream";
import busboy, { type BusboyConfig } from "busboy";

export type IMultipartConfig = Omit<BusboyConfig, "headers">;

export interface IMultipartOptions extends IMiddlewareParams {
  config?: IMultipartConfig;
  throw_limits?: boolean;
}

export class Multipart extends Middleware {
  readonly #config: IMultipartConfig;
  readonly #throw_limits: boolean;

  public constructor({
    config = {},
    throw_limits = true,
    ...rest
  }: IMultipartOptions = {}) {
    super(rest);
    // Busboy signals truncation as soon as it reaches the limit.
    this.#config = throw_limits
      ? {
          ...config,
          limits: {
            ...config.limits,
            fieldSize: (config.limits?.fieldSize ?? 1024 * 1024) + 1,
            fileSize: (config.limits?.fileSize ?? Infinity) + 1,
            parts: (config.limits?.parts ?? Infinity) + 1,
          },
        }
      : config;
    this.#throw_limits = throw_limits;
  }

  public async run(context: Context): Promise<void> {
    const { log, request } = context;
    const { headers, method, content_type } = request;

    /* eslint-disable @typescript-eslint/switch-exhaustiveness-check */
    switch (method) {
      case "GET":
      case "HEAD":
      case "OPTIONS":
      case "TRACE":
        log.trace("Method does not support incoming body", { method });
        return;
      default:
        break;
    }

    if (
      headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !==
      "multipart/form-data"
    ) {
      log.trace("`Content-Type` is not `multipart/form-data`", {
        "Content-Type": content_type?.type,
      });
      return;
    }

    if (!content_type?.boundary) throw new BindenError(415);
    // Give Busboy the same validated boundary, including quoted separators.
    const bb = busboy({
      ...this.#config,
      headers: { "content-type": content_type.toString() },
    });
    const files = new Set<Readable>();
    const parts: [
      string,
      string | { chunks: Buffer[]; filename: string; type: string },
    ][] = [];
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const fail = (cause: Error): void =>
      reject(new BindenError(415, { cause }));
    const limit = (name: string): void => {
      if (this.#throw_limits) fail(new Error(`Multipart exceeds ${name}`));
    };
    const stop = finished(request, (error) => {
      if (error) fail(error);
    });

    bb.on("error", fail)
      .once("close", () => bb.off("error", fail))
      .once("finish", resolve)
      .on("field", (name, value, { valueTruncated }) => {
        if (valueTruncated) limit("fieldSize");
        parts.push([name, value]);
      })
      .on("file", (name, stream, { mimeType: type, filename }) => {
        files.add(stream);
        stream.once("error", fail);
        // Busboy emits partsLimit only at the end of the extra part.
        if (
          this.#throw_limits &&
          parts.length + 1 === this.#config.limits?.parts
        )
          return limit("parts");

        const chunks: Buffer[] = [];
        parts.push([name, { chunks, filename, type }]);
        stream
          .once("end", () => files.delete(stream))
          .on("data", (chunk: Buffer) => chunks.push(chunk))
          .once("limit", () => limit("fileSize"));
      })
      .once("fieldsLimit", () => limit("fields"))
      .once("filesLimit", () => limit("files"))
      .once("partsLimit", () => limit("parts"));

    try {
      request.pipe(bb);
      await promise;
      const fd = new FormData();
      for (const [name, value] of parts) {
        fd.append(
          name,
          typeof value === "string"
            ? value
            : new File(value.chunks, value.filename, { type: value.type }),
        );
      }
      request.body = fd;
    } finally {
      stop();
      request.unpipe(bb);
      bb.destroy();
      for (const file of files) file.destroy();
    }
  }
}

export default (config: IMultipartConfig = {}): Multipart =>
  new Multipart({ config });
