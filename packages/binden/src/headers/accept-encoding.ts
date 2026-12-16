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
    const parsed = new Map<string, AcceptEncoding>();
    for (const part of input?.split(",") ?? []) {
      const match =
        /^(br|compress|deflate|gzip|x-gzip|identity|\*)(?:[ \t]*;[ \t]*q[ \t]*=[ \t]*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/u.exec(
          part.trim().toLowerCase(),
        );
      if (!match) continue;

      const encoding = (
        match[1] === "x-gzip" ? "gzip" : match[1]
      ) as IAcceptEncodings;
      if (!parsed.has(encoding)) {
        const q_value = match[2] === undefined ? null : Number(match[2]);
        parsed.set(encoding, new AcceptEncoding({ encoding, q_value }));
      }
    }

    return [...parsed.values()].sort(
      ({ q_value: a }, { q_value: b }) => (b ?? 1) - (a ?? 1),
    );
  }
}

export default AcceptEncoding;
