export interface IMultipartLimits {
  /** Maximum bytes on the wire, including the multipart framing. */
  bodySize?: number;
  fileSize?: number;
  fieldSize?: number;
  fieldNameSize?: number;
  /** Maximum header bytes per part, including the terminating blank line. */
  headerSize?: number;
  headerPairs?: number;
  parts?: number;
  files?: number;
  fields?: number;
}

export type Limits = Readonly<Required<IMultipartLimits>>;

export function resolveLimits(input: IMultipartLimits = {}): Limits {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Expected multipart limits");
  }
  const bodySize = input.bodySize ?? 16 * 1024 * 1024;
  const parts = input.parts ?? 1000;
  const limits = {
    bodySize,
    fileSize: input.fileSize ?? bodySize,
    fieldSize: input.fieldSize ?? 1024 * 1024,
    fieldNameSize: input.fieldNameSize ?? 100,
    headerSize: input.headerSize ?? 16 * 1024,
    headerPairs: input.headerPairs ?? 100,
    parts,
    files: input.files ?? parts,
    fields: input.fields ?? parts,
  };
  for (const [key, value] of Object.entries(input)) {
    if (
      !Object.hasOwn(limits, key) ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new TypeError(`Invalid multipart limit: ${key}`);
    }
  }
  return limits;
}
