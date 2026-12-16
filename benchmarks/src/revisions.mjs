import { execFileSync } from "node:child_process";
import { read } from "../../scripts/common.mjs";

export function revisions(event, data, sha, parents) {
  let base, head, prHead;
  if (event === "pull_request") {
    const pr = data.pull_request;
    if (!/^(main|next|codex\/.+)$/.test(pr.base.ref))
      throw new Error("Unexpected PR base");
    base = pr.base.sha;
    prHead = pr.head.sha;
    head = sha;
    if (parents.length !== 2 || parents[0] !== base || parents[1] !== prHead)
      throw new Error("Prospective merge parents differ from the pull request");
  } else if (
    event === "push" &&
    ["refs/heads/main", "refs/heads/next"].includes(data.ref)
  ) {
    base = data.before;
    head = data.after;
    if (sha !== head) throw new Error("Push SHA mismatch");
  } else throw new Error("Unexpected benchmark event");
  for (const ref of [base, head, ...(prHead ? [prHead] : [])])
    if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error("Invalid event SHA");
  return { event, base, head, prHead };
}

export function workflowRevisions() {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_EVENT_PATH: path,
    GITHUB_SHA: sha,
  } = process.env;
  const metadata = execFileSync(
    "git",
    ["show", "-s", "--format=%H %P", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  const [current, ...parents] = metadata.split(" ");
  if (current !== sha) throw new Error("Unexpected checkout");
  return revisions(event, read(path), sha, parents);
}
