const schemes = [
  "AWS4-HMAC-SHA256",
  "Basic",
  "Bearer",
  "Digest",
  "HOBA",
  "Mutual",
  "OAuth",
  "SCRAM-SHA-1",
  "SCRAM-SHA-256",
  "vapid",
] as const;

export type IAuthenticationType = (typeof schemes)[number];

const canonicalSchemes = new Map(
  schemes.map((scheme) => [scheme.toLowerCase(), scheme] as const),
);

export interface IAuthorization {
  type: IAuthenticationType;
  credentials?: string | null;
}

export class Authorization implements IAuthorization {
  readonly #type: IAuthenticationType;
  readonly #credentials: string | null;

  public constructor({ type, credentials = null }: IAuthorization) {
    this.#type = type;
    this.#credentials = credentials;
  }

  public get type(): IAuthenticationType {
    return this.#type;
  }

  public get credentials(): string | null {
    return this.#credentials;
  }

  public toString(): string {
    return typeof this.#credentials === "string"
      ? `${this.#type} ${this.#credentials}`
      : this.#type;
  }

  public static fromString(input?: string): Authorization | null {
    if (typeof input === "undefined" || input.length === 0) {
      return null;
    }

    const value = input.trim();
    const index = value.indexOf(" ");
    const scheme = index === -1 ? value : value.slice(0, index);
    const type = canonicalSchemes.get(scheme.toLowerCase());
    if (!type) {
      return null;
    }

    const credentials =
      index === -1 ? null : value.slice(index + 1).trimStart();
    return new Authorization({ type, credentials });
  }

  public static isValidType(input?: string): input is IAuthenticationType {
    return schemes.some((scheme) => scheme === input);
  }
}

export default Authorization;
