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
  const bodySize = "bodySize" in input ? input.bodySize : 16 * 1024 * 1024;
  const parts = "parts" in input ? input.parts : 1000;
  const limits: Limits = {
    bodySize,
    fileSize: "fileSize" in input ? input.fileSize : bodySize,
    fieldSize: "fieldSize" in input ? input.fieldSize : 1024 * 1024,
    fieldNameSize: "fieldNameSize" in input ? input.fieldNameSize : 100,
    headerSize: "headerSize" in input ? input.headerSize : 16 * 1024,
    headerPairs: "headerPairs" in input ? input.headerPairs : 100,
    parts,
    files: "files" in input ? input.files : parts,
    fields: "fields" in input ? input.fields : parts,
  };
  for (const key of Reflect.ownKeys(input)) {
    if (!Object.hasOwn(limits, key)) {
      throw new TypeError(`Unknown multipart limit: ${String(key)}`);
    }
  }
  // Validate the snapshot, including inherited values, without re-reading getters.
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`Invalid multipart limit: ${key}`);
    }
  }
  return limits;
}
