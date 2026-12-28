import semver from "semver";

export function rcNumber(version) {
  const match = /^4\.0\.0-rc\.(?<rc>0|[1-9][0-9]*)$/u.exec(version);
  const number = match ? Number(match.groups.rc) : NaN;
  return Number.isSafeInteger(number) ? number : null;
}

export function releaseChannel(version) {
  if (typeof version !== "string" || semver.valid(version) !== version) {
    throw new Error("Invalid release version");
  }
  if (rcNumber(version) !== null) {
    return "next";
  }
  if (!semver.prerelease(version)) {
    return "latest";
  }
  throw new Error("Unsupported prerelease version");
}

export function internalRange(version) {
  return releaseChannel(version) === "next" ? version : `^${version}`;
}
