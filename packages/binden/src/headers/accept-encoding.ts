export type IAcceptEncodings =
  "*" | "br" | "compress" | "deflate" | "gzip" | "identity" | "x-gzip";

export interface IAcceptEncoding {
  encoding: IAcceptEncodings;
  q_value?: number | null;
}

export class AcceptEncoding implements IAcceptEncoding {
  readonly #encoding: IAcceptEncodings;
  readonly #q_value: number | null;

  public constructor({ encoding, q_value = null }: IAcceptEncoding) {
    this.#encoding = encoding;
    this.#q_value = q_value;
  }

  public get encoding(): IAcceptEncodings {
    return this.#encoding;
  }

  public get q_value(): number | null {
    return this.#q_value;
  }

  public toString(): string {
    const { q_value, encoding } = this;
    return typeof q_value === "number" ? `${encoding};q=${q_value}` : encoding;
  }

  public static fromString(string?: string[] | string): AcceptEncoding[] {
    const input = Array.isArray(string) ? string.join(",") : string;
    const parsed: AcceptEncoding[] = [];
    for (const [name, q_value] of codingWeights(input)) {
      if (
        ["br", "compress", "deflate", "gzip", "identity", "*"].includes(name)
      ) {
        parsed.push(
          new AcceptEncoding({ encoding: name as IAcceptEncodings, q_value }),
        );
      }
    }
    return parsed.sort(({ q_value: a }, { q_value: b }) => (b ?? 1) - (a ?? 1));
  }
}

/** @internal RFC 9110 §8.4.1 aliases apply to both request and response codings. */
export function canonicalCoding(name: string): string {
  return name === "x-gzip" || name === "x-compress" ? name.slice(2) : name;
}

/** @internal Preserve extension codings for already encoded responses. */
export function codingWeights(input?: string): Map<string, number | null> {
  const weights = new Map<string, number | null>();
  for (const part of input?.split(",") ?? []) {
    const match =
      /^([!#$%&'*+.^_\x60|~\w-]+)(?:[ \t]*;[ \t]*q[ \t]*=[ \t]*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/u.exec(
        part.trim().toLowerCase(),
      );
    if (!match) continue;
    const name = canonicalCoding(match[1]);
    if (!weights.has(name))
      weights.set(name, match[2] === undefined ? null : Number(match[2]));
  }
  return weights;
}

export default AcceptEncoding;
