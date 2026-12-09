import { described, formatting, objectOf } from "../formatting.js";
import {
  fieldLinesOf,
  fieldValue,
  isQvalue,
  offersOf,
  preferred,
  quote,
  qvalueRefusal,
  stringOf,
  token,
  weighted,
} from "./list.js";
import { formatStack } from "../exchange.js";

/** An element of `Accept`: a media range, its parameters and weight */
export interface IAccept {
  /** A media range: `*\/*`, `type/*` or `type/subtype` */
  type: string;
  /** The parameters of the media range (their names are case-insensitive) */
  parameters?: Readonly<Record<string, string>> | undefined;
  /** The weight: a qvalue from 0 to 1 (none by default, which weighs 1) */
  q_value?: number | null | undefined;
}

/** A media type of an offer, with its parameters by lowercase name */
interface IMediaType {
  readonly type: string;
  readonly subtype: string;
  readonly parameters: ReadonlyMap<string, string>;
}

/** An element of the `Accept` header (RFC 9110, section 12.5.1) */
export class Accept implements IAccept {
  readonly #type: string;
  readonly #parameters: ReadonlyMap<string, string>;
  readonly #q_value: number | null;

  /**
   * A media range (`*\/*`, `type/*` or `type/subtype`, of tokens), its
   * parameters (a token as name, other than `q`, and a value without control
   * characters) and its weight (a qvalue). Invalid ones throw a `TypeError`,
   * and so does an init or parameters that are not an object. What reading
   * them throws (e.g. a revoked proxy) is formatted (see `formatting()`).
   */
  public constructor(init: IAccept) {
    // Each value is read once (e.g. by a getter), and so are the parameters,
    // each converted once when it is not a string (see `stringOf()`): the
    // values checked are the ones kept
    const checked = formatting(() => {
      const {
        type,
        parameters = {},
        q_value = null,
      } = objectOf(init, "init") as IAccept;
      return Accept.#checked({ type, parameters, q_value });
    });
    if (typeof checked === "string") {
      throw formatStack(new TypeError(checked));
    }
    this.#type = checked.type;
    this.#parameters = checked.parameters;
    this.#q_value = checked.q_value;
  }

  /** The media range (in lowercase when parsed) */
  public get type(): string {
    return this.#type;
  }

  /** Every parameter (but the weight), by its name in lowercase */
  public get parameters(): Record<string, string> {
    return Object.fromEntries(this.#parameters);
  }

  /** The weight, or `null` without one (it weighs 1) */
  public get q_value(): number | null {
    return this.#q_value;
  }

  /**
   * The element as in the header: `type/subtype;name=value;q=weight`, with the
   * values that are not tokens quoted
   */
  public toString(): string {
    const parameters = [...this.#parameters].map(
      ([name, value]) => `;${name}=${quote(value)}`,
    );
    const weight = this.#q_value === null ? "" : `;q=${this.#q_value}`;
    return `${this.#type}${parameters.join("")}${weight}`;
  }

  /**
   * The valid elements of the header (with their media ranges in lowercase),
   * from the greatest weight (a missing one is 1), in their order on a tie.
   * An input that is neither a string, an array of strings nor `undefined`
   * throws a `TypeError`.
   */
  public static fromString(input?: string[] | string): Accept[] {
    return formatting(() =>
      Accept.#parse(fieldLinesOf(input)).toSorted(
        ({ q_value: a }, { q_value: b }) => (b ?? 1) - (a ?? 1),
      ),
    );
  }

  /**
   * The preferred one of the offered media types (`type/subtype`, maybe with
   * parameters), as given: the first one without the header, otherwise the one
   * of the greatest weight, given by the most specific media range that matches
   * it (`text/html;level=1`, then `text/html`, `text/*` and `*\/*`), or `false`
   * when none is acceptable (RFC 9110, section 12.5.1). An offer that is not a
   * media type (also one that is not a string), offers that are not an array
   * and a header of another type than `fromString()` takes throw a
   * `TypeError`.
   */
  public static negotiate(
    offers: readonly string[],
    input?: string[] | string,
  ): string | false {
    return formatting(() => {
      const types = new Map<string, IMediaType>();
      const list = offersOf(offers, "Invalid media type", (offer) => {
        const media = Accept.#offer(offer);
        types.set(offer, media as IMediaType);
        return media !== null;
      });
      const header = fieldLinesOf(input);
      if (typeof header === "undefined") {
        return list.at(0) ?? false;
      }
      return preferred(list, Accept.#parse(header), (range, offer) =>
        Accept.#specificity(range, types.get(offer) as IMediaType),
      );
    });
  }

  /** The valid elements of the header, in their order */
  static #parse(input?: string[] | string): Accept[] {
    return weighted(input).flatMap(({ value, parameters, q_value }) => {
      // Checked first: an invalid element (e.g. of a client) creates no
      // error, whose stack would be formatted (see `formatStack()`)
      const init = {
        type: value.toLowerCase(),
        parameters: Object.fromEntries(parameters),
        q_value,
      };
      return typeof Accept.#checked(init) === "string"
        ? []
        : [new Accept(init)];
    });
  }

  /**
   * A valid element (see the constructor): its media range, its parameters by
   * their names in lowercase (the first one of a name wins), each read once,
   * and its weight, the strings converted once (see `stringOf()`), or why the
   * element is invalid
   */
  static #checked({ type, parameters = {}, q_value = null }: IAccept):
    | {
        readonly type: string;
        readonly parameters: ReadonlyMap<string, string>;
        readonly q_value: number | null;
      }
    | string {
    const range = stringOf(type);
    const [main = "", subtype = "", ...rest] = range.split("/");
    if (
      rest.length > 0 ||
      !token.test(main) ||
      !token.test(subtype) ||
      (main === "*" && subtype !== "*")
    ) {
      return `Invalid media range: ${range}`;
    } else if (!isQvalue(q_value)) {
      return qvalueRefusal(q_value);
    } else if (
      typeof parameters !== "object" ||
      (parameters as unknown) === null
    ) {
      return `\`parameters\` is not an object: ${described(parameters)}`;
    }
    const all = new Map<string, string>();
    for (const [name, given] of Object.entries(parameters)) {
      const key = name.toLowerCase();
      if (!token.test(key) || key === "q") {
        return `Invalid parameter name: ${name}`;
      }
      const value = stringOf(given);
      if (!fieldValue.test(value)) {
        return `Invalid value of the parameter ${name}`;
      } else if (!all.has(key)) {
        all.set(key, value);
      }
    }
    return { type: range, parameters: all, q_value };
  }

  /** A media type, without wildcards nor a weight, or `null` */
  static #offer(offer: string): IMediaType | null {
    // One element (without a weight): an offer with a `,` would be several
    const [element = null, ...others] = weighted(offer);
    const [type = "", subtype = "", ...rest] =
      element?.value.toLowerCase().split("/") ?? [];
    if (
      element === null ||
      others.length > 0 ||
      element.q_value !== null ||
      rest.length > 0 ||
      !token.test(type) ||
      !token.test(subtype) ||
      type === "*" ||
      subtype === "*"
    ) {
      return null;
    }
    return { type, subtype, parameters: new Map(element.parameters) };
  }

  /**
   * How specific a media range that matches the media type is (its type,
   * subtype and parameters), or `null` when it does not match. The names of
   * the parameters are case-insensitive, and so is the value of `charset`
   * only (RFC 9110, section 8.3.1): the other values are compared as they are.
   */
  static #specificity(
    range: Accept,
    media: IMediaType,
  ): readonly [number, number] | null {
    const [type = "", subtype = ""] = range.type.toLowerCase().split("/");
    const parameters = [...range.#parameters];
    const level = type === "*" ? 0 : subtype === "*" ? 1 : 2;
    const same = (name: string, value: string): boolean => {
      const offered = media.parameters.get(name);
      return name === "charset"
        ? offered?.toLowerCase() === value.toLowerCase()
        : offered === value;
    };
    if (
      (level > 0 && type !== media.type) ||
      (level > 1 && subtype !== media.subtype) ||
      parameters.some(([name, value]) => !same(name, value))
    ) {
      return null;
    }
    return [level, parameters.length];
  }
}

export default Accept;
