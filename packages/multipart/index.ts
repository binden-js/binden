import {
  BindenError,
  type Context,
  type IMiddlewareParams,
  Middleware,
} from "binden";
import { type Readable, finished } from "node:stream";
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

    // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- Other methods can carry a body.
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
      typeof content_type?.boundary === "undefined" ||
      content_type.boundary === null
    ) {
      log.trace("`Content-Type` is not `multipart/form-data`", {
        "Content-Type": content_type?.type,
      });
      return;
    }

    const bb = busboy({ headers, ...this.#config });
    const files = new Set<Readable>();
    const fd = new FormData();
    let parts = 0;
    const { promise, resolve, reject }: PromiseWithResolvers<void> =
      Promise.withResolvers();
    const fail = (cause: Error): void => {
      reject(new BindenError(415, { cause }));
    };
    const limit = (name: string): void => {
      if (this.#throw_limits) {
        fail(new Error(`Multipart exceeds ${name}`));
      }
    };
    const stop = finished(request, (error) => {
      if (error) {
        fail(error);
      }
    });

    bb.on("error", fail)
      .once("close", () => bb.off("error", fail))
      .once("finish", resolve)
      .on("field", (name, value, { valueTruncated }) => {
        parts += 1;
        if (valueTruncated) {
          limit("fieldSize");
        }
        fd.append(name, value);
      })
      .on("file", (name, stream, { mimeType: type, filename }) => {
        files.add(stream);
        stream.once("error", fail);
        // Busboy emits partsLimit only at the end of the extra part.
        parts += 1;
        if (this.#throw_limits && parts === this.#config.limits?.parts) {
          limit("parts");
          return;
        }

        const chunks: Buffer[] = [];
        stream
          .once("end", () => {
            files.delete(stream);
            fd.append(name, new File(chunks, filename, { type }));
          })
          .on("data", (chunk: Buffer) => chunks.push(chunk))
          .once("limit", () => {
            limit("fileSize");
          });
      })
      .once("fieldsLimit", () => {
        limit("fields");
      })
      .once("filesLimit", () => {
        limit("files");
      })
      .once("partsLimit", () => {
        limit("parts");
      });

    try {
      request.pipe(bb);
      await promise;
      request.body = fd;
    } finally {
      stop();
      request.unpipe(bb);
      bb.destroy();
      for (const file of files) {
        file.destroy();
      }
    }
  }
}

export default (config: IMultipartConfig = {}): Multipart =>
  new Multipart({ config });
