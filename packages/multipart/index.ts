import { finished } from "node:stream";
import {
  BindenError,
  type Context,
  type IMiddlewareParams,
  Middleware,
} from "binden";
import {
  resolveLimits,
  type IMultipartLimits,
  type Limits,
} from "./src/limits.js";
import { MultipartParser } from "./src/parser.js";

export type { IMultipartLimits } from "./src/limits.js";

export interface IMultipartOptions extends IMiddlewareParams {
  limits?: IMultipartLimits;
}

function hasReader(request: Context["request"]): boolean {
  return request.readableDidRead || request.listenerCount("readable") > 0;
}

export class Multipart extends Middleware {
  readonly #limits: Limits;

  public constructor(options: IMultipartOptions = {}) {
    super(options);
    if (typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("Expected multipart options");
    }
    for (const key of Object.keys(options)) {
      if (key !== "limits" && key !== "disabled" && key !== "ignore_errors") {
        throw new TypeError(`Unknown multipart option: ${key}`);
      }
    }
    this.#limits = resolveLimits(options.limits);
  }

  public async run({ request, response }: Context): Promise<void> {
    const { method, headers } = request;
    if (
      method === "GET" ||
      method === "HEAD" ||
      method === "OPTIONS" ||
      method === "TRACE" ||
      request.body !== undefined ||
      headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !==
        "multipart/form-data"
    ) {
      return;
    }

    function readerConflict(): BindenError {
      // A competing reader may leave the upload paused with bytes still
      // pending. Reusing this socket could stall the next request.
      if (!response.headersSent) response.setHeader("Connection", "close");
      return new BindenError(415);
    }

    if (hasReader(request)) throw readerConflict();
    const encoding = headers["content-encoding"];
    const boundary = request.content_type?.boundary;
    if (
      !boundary ||
      (encoding !== undefined && encoding.trim().toLowerCase() !== "identity")
    ) {
      throw new BindenError(415);
    }
    const length = headers["content-length"];
    const expectedLength = length === undefined ? undefined : Number(length);
    if (
      expectedLength !== undefined &&
      expectedLength > this.#limits.bodySize
    ) {
      throw new BindenError(413);
    }

    const parser = new MultipartParser(boundary, this.#limits);
    await new Promise<void>((resolve, reject) => {
      const stop = finished(request, (error) => {
        cleanup();
        if (error) reject(new BindenError(415, { cause: error }));
        else resolve();
      });

      function onNewListener(event: string | symbol): void {
        if (event !== "readable") return;
        cleanup();
        reject(readerConflict());
      }

      function cleanup(): void {
        request.off("newListener", onNewListener);
        request.off("data", onData);
        stop();
      }

      function onData(chunk: Buffer): void {
        try {
          parser.write(chunk);
        } catch (error) {
          cleanup();
          // Drain the remaining bytes without destroying the response socket.
          request.resume();
          reject(error);
        }
      }

      request.on("data", onData);
      request.on("newListener", onNewListener);
      // Registering listeners can itself trigger user code synchronously.
      if (hasReader(request)) {
        cleanup();
        reject(readerConflict());
        return;
      }
      request.resume();
    });
    request.body = parser.finish(expectedLength);
  }
}

export default (options?: IMultipartOptions): Multipart =>
  new Multipart(options);
