import { readFileSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import {
  validateIdentifiers,
  validateSnapshot,
} from "./validate-pr-snapshot-metadata.mjs";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const sha = readFileSync("/tmp/snapshot-sha/sha.txt", "utf8").trim();
    const prNumber = readFileSync(
      "/tmp/snapshot-pr/pull_request_number.txt",
      "utf8",
    ).trim();
    validateIdentifiers(sha, prNumber);
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error("Invalid repository");
    }
    const event = JSON.parse(
      readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
    );
    const pr = JSON.parse(
      execFileSync("gh", ["api", `repos/${repository}/pulls/${prNumber}`], {
        encoding: "utf8",
      }),
    );
    const snapshot = validateSnapshot({ sha, prNumber, repository, event, pr });
    if (snapshot) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `sha=${snapshot.sha}\npr_number=${snapshot.prNumber}\n`,
      );
    } else {
      console.log("Skipping snapshot for a closed or superseded PR revision.");
    }
  } catch {
    console.error("PR snapshot validation failed; nothing will be published.");
    process.exitCode = 1;
  }
}
