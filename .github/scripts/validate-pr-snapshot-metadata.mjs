export const validateIdentifiers = (sha, prNumber) => {
  if (!/^[a-f0-9]{40}$/.test(sha) || !/^[1-9][0-9]{0,9}$/.test(prNumber)) {
    throw new Error("Invalid snapshot identifiers");
  }
};

export const validateSnapshot = ({ sha, prNumber, repository, event, pr }) => {
  validateIdentifiers(sha, prNumber);
  const run = event.workflow_run;
  if (
    event.repository?.full_name !== repository ||
    run?.event !== "pull_request" ||
    run.conclusion !== "success" ||
    run.path !== ".github/workflows/pr-snapshot.yml"
  ) {
    throw new Error("Snapshot did not come from a successful PR build");
  }
  if (
    pr.number !== Number(prNumber) ||
    pr.base?.repo?.full_name !== repository ||
    pr.head?.repo?.full_name !== run.head_repository?.full_name
  ) {
    throw new Error(
      "Snapshot does not belong to the originating PR repository",
    );
  }
  // Old or closed PR runs must not replace a newer preview image. Fork runs
  // often have no pull_requests entry, so verify their artifact against the API.
  if (
    pr.state !== "open" ||
    pr.head.sha !== run.head_sha ||
    pr.merge_commit_sha !== sha
  ) {
    return null;
  }
  return { sha, prNumber };
};
