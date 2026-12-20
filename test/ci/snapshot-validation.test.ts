import { expect, test } from "bun:test";
import { validateSnapshot } from "../../.github/scripts/validate-pr-snapshot-metadata.mjs";

const fixture = () => {
  const repository = "bunkerlab-net/mochi";
  const sha = "a".repeat(40);
  const head = "b".repeat(40);
  return {
    sha,
    prNumber: "42",
    repository,
    event: {
      repository: { full_name: repository },
      workflow_run: {
        event: "pull_request",
        conclusion: "success",
        path: ".github/workflows/pr-snapshot.yml",
        head_sha: head,
        head_repository: { full_name: "contributor/mochi" },
      },
    },
    pr: {
      number: 42,
      state: "open",
      head: { sha: head, repo: { full_name: "contributor/mochi" } },
      base: { repo: { full_name: repository } },
      merge_commit_sha: sha,
    },
  };
};

test("accepts a successful snapshot bound to the active PR merge ref", () => {
  const input = fixture();
  expect(validateSnapshot(input)).toEqual({
    sha: input.sha,
    prNumber: "42",
  });
});

test("rejects snapshot artifacts not bound to their source run and PR", () => {
  const input = fixture();
  input.event.workflow_run.conclusion = "failure";
  expect(() => validateSnapshot(input)).toThrow("successful PR build");
  input.event.workflow_run.conclusion = "success";
  input.pr.number++;
  expect(() => validateSnapshot(input)).toThrow("originating PR");
});

test("skips stale revisions and closed PRs", () => {
  const input = fixture();
  input.pr.merge_commit_sha = "c".repeat(40);
  expect(validateSnapshot(input)).toBeNull();
  input.pr.merge_commit_sha = input.sha;
  input.pr.state = "closed";
  expect(validateSnapshot(input)).toBeNull();
});

test("rejects malformed snapshot identifiers", () => {
  const input = fixture();
  input.sha = "short";
  expect(() => validateSnapshot(input)).toThrow("Invalid snapshot identifiers");
});
