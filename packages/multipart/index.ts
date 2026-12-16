import {
  BindenError,
  type Context,
  type IMiddlewareParams,
  Middleware,
} from "binden";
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
      typeof content_type?.boundary === "undefined" ||
      content_type.boundary === null
    ) {
      log.trace("`Content-Type` is not `multipart/form-data`", {
        "Content-Type": content_type?.type,
      });
      return;
    }

    request.body = await new Promise<FormData>((resolve, reject) => {
      const fd = new FormData();
      const fail = (cause: Error): void => {
        reject(
          new BindenError(415, { message: "`busboy` internal error", cause }),
        );
      };
      const bb = busboy({ headers, ...this.#config })
        .once("error", fail)
        .once("close", () => resolve(fd))
        .on("field", (name, value, { valueTruncated }) => {
          if (this.#throw_limits && valueTruncated) {
            reject(
              new BindenError(415, {
                cause: new Error("Field exceeds fieldSize"),
              }),
            );
            return;
          }
          fd.append(name, value);
        })
        .on("file", (name, stream, { mimeType: type, filename }) => {
          const chunks: Buffer[] = [];
          stream
            .once("error", fail)
            .once("close", () => {
              fd.append(name, new File(chunks, filename, { type }));
            })
            .on("data", (chunk: Buffer) => {
              chunks.push(chunk);
            })
            .once("limit", () => {
              if (this.#throw_limits) {
                const cause = new Error("`busboy` reached `fileSize` limit ");
                const error = new BindenError(415, { cause });
                reject(error);
              }
            });
        })
        .on("fieldsLimit", () => {
          if (this.#throw_limits) {
            const cause = new Error("`busboy` reached fields limit ");
            const error = new BindenError(415, { cause });
            reject(error);
          }
        })
        .on("filesLimit", () => {
          if (this.#throw_limits) {
            const cause = new Error("`busboy` reached files limit ");
            const error = new BindenError(415, { cause });
            reject(error);
          }
        })
        .once("partsLimit", () => {
          if (this.#throw_limits) {
            const cause = new Error("`busboy` reached parts limit ");
            const error = new BindenError(415, { cause });
            reject(error);
          }
        });
      request.pipe(bb);
    });
  }
}

export default (config: IMultipartConfig = {}): Multipart =>
  new Multipart({ config });
