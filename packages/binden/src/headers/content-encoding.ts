import { BindenError } from "../error.js";
import AcceptEncoding from "./accept-encoding.js";

export type IEncodings = "br" | "compress" | "deflate" | "gzip" | "x-gzip";

export interface IContentEncoding {
  encoding: IEncodings;
}

export class ContentEncoding
  extends AcceptEncoding
  implements IContentEncoding
{
  public constructor({ encoding }: IContentEncoding) {
    super({ encoding });
  }

  public get encoding(): IEncodings {
    return super.encoding as IEncodings;
  }

  public static fromString(input?: string): ContentEncoding[] {
    const result: ContentEncoding[] = [];
    for (const part of input?.split(",") ?? []) {
      const encoding = part.trim().toLowerCase();
      if (!encoding || encoding === "identity") continue;
      if (
        encoding !== "gzip" &&
        encoding !== "x-gzip" &&
        encoding !== "br" &&
        encoding !== "deflate" &&
        encoding !== "compress"
      ) {
        throw new BindenError(415);
      }
      result.push(new ContentEncoding({ encoding }));
    }
    return result.reverse();
  }
}

export default ContentEncoding;
