const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const candidate = /^(?<base>.+)-rc\.[1-9]\d*$/u;

/** The publishable versions of the two release channels. */
export function matchesChannel(version, channel) {
  if (typeof version !== "string") {
    return false;
  }
  if (channel === "latest") {
    return stable.test(version);
  }
  if (channel === "next") {
    const base = candidate.exec(version)?.groups.base;
    return typeof base === "string" && stable.test(base);
  }
  return false;
}
