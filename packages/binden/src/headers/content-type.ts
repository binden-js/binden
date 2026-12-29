export interface IContentType {
  type: string;
  charset?: string | null;
  boundary?: string | null;
}

const normalized = Symbol("normalized");

function normalizeType(type: string): string {
  return type.trim().toLowerCase();
}

function validBoundary(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 70 &&
    !value.endsWith(" ") &&
    !/[^\w'()+,.\/:=? -]/u.test(value)
  );
}

function parameterValue(value: string): string {
  if (/^[!#$%&'*+.^_\x60|~\w-]+$/u.test(value)) return value;
  if (/[\x00-\x08\x0a-\x1f\x7f]/u.test(value)) {
    throw new TypeError("Invalid Content-Type parameter");
  }
  return '"' + value.replace(/["\\]/gu, "\\$&") + '"';
}

export class ContentType implements IContentType {
  readonly #type: string;
  readonly #charset: string | null;
  readonly #boundary: string | null;

  public constructor({ type, charset, boundary }: IContentType);
  public constructor(
    { type, charset = null, boundary = null }: IContentType,
    marker: typeof normalized | undefined = undefined,
  ) {
    this.#type = marker === normalized ? type : normalizeType(type);
    this.#boundary = null;
    this.#charset = null;
    if (this.#type === "multipart/form-data") {
      if (typeof boundary !== "string" || !boundary) {
        throw new TypeError("`boundary` is missing");
      }
      if (marker !== normalized && !validBoundary(boundary)) {
        throw new TypeError("Invalid multipart boundary");
      }
      this.#boundary = boundary;
    } else if (typeof charset === "string" && charset) {
      this.#charset = charset;
    }
  }

  public get type(): string {
    return this.#type;
  }

  public get charset(): string | null {
    return this.#charset;
  }

  public get boundary(): string | null {
    return this.#boundary;
  }

  public toString(): string {
    if (this.boundary !== null) {
      return `${this.type}; boundary=${parameterValue(this.boundary)}`;
    }
    if (this.charset !== null) {
      return `${this.type}; charset=${parameterValue(this.charset)}`;
    }
    return this.type;
  }

  public static fromString(input?: string): ContentType | null {
    if (typeof input === "undefined" || input.length === 0) {
      return null;
    }

    const separator = input.indexOf(";");
    const type = normalizeType(
      separator < 0 ? input : input.slice(0, separator),
    );
    if (!type) return null;

    const form = type === "multipart/form-data";
    const parameters = new Map<string, string>();
    const parameter =
      /;[ \t]*(?:([!#$%&'*+.^_\x60|~\w-]+)[ \t]*=[ \t]*(?:([!#$%&'*+.^_\x60|~\w-]+)|"((?:[^\x00-\x08\x0a-\x1f\x7f"\\]|\\[\t\x20-\x7e\x80-\xff])*)")[ \t]*)?(?=;|$)/uy;
    parameter.lastIndex = separator < 0 ? input.length : separator;
    while (parameter.lastIndex < input.length) {
      const match = parameter.exec(input);
      if (!match) {
        if (form) return null;
        break;
      }
      if (match[1] === undefined) continue; // Empty parameter slot.
      const name = match[1].toLowerCase();
      if (parameters.has(name)) {
        if (form) return null;
        continue;
      }
      parameters.set(name, match[2] ?? match[3].replace(/\\(.)/gu, "$1"));
    }
    if (form) {
      const boundary = parameters.get("boundary");
      if (!boundary || !validBoundary(boundary)) return null;
      return new ParsedContentType({ type, boundary }, normalized);
    }
    return new ParsedContentType(
      {
        type,
        charset: parameters.get("charset")?.toLowerCase() ?? null,
      },
      normalized,
    );
  }
}

// Only fromString passes this marker, after normalizing the type and validating any boundary.
const ParsedContentType: new (
  options: IContentType,
  marker: typeof normalized,
) => ContentType = ContentType;

export default ContentType;
