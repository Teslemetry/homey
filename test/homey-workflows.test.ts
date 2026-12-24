import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Intent of this file (approved release hardening): only this repository's own
// pull request counts as the version PR, and the workflows run outside actions
// at exact commits.

const workflows = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

type PullRequest = {
  number: number;
  headRefName: string;
  baseRefName: string;
  state: string;
  isCrossRepository: boolean;
};

// The v1.10.0 version PR as `gh pr list` returns it, set back to open.
const ownPullRequest: PullRequest = {
  number: 159, headRefName: "release/v1.10.0", baseRefName: "main", state: "OPEN", isCrossRepository: false,
};
const forkPullRequest: PullRequest = { ...ownPullRequest, number: 160, isCrossRepository: true };

// Answers `gh pr list` as GitHub does: --head matches the branch name in any
// repository, --json returns only the named fields, and --jq is real jq.
const fakeGh = `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] === "pr" && args[1] === "create") {
  appendFileSync(process.env.CREATED, JSON.stringify({ base: flag("--base"), head: flag("--head") }) + "\\n");
} else if (args[0] === "pr" && args[1] === "list") {
  const fields = flag("--json").split(",");
  const found = JSON.parse(readFileSync(process.env.PULL_REQUESTS, "utf8"))
    .filter((pr) => pr.headRefName === flag("--head") && pr.baseRefName === flag("--base")
      && pr.state.toLowerCase() === flag("--state"))
    .map((pr) => Object.fromEntries(fields.map((field) => [field, pr[field]])));
  process.stdout.write(execFileSync("jq", ["-r", flag("--jq")], { input: JSON.stringify(found) }));
} else {
  throw new Error("unexpected gh call: " + args.join(" "));
}
`;

function versionPrScript(): string {
  const lines = readFileSync(path.join(workflows, "homey-app-release.yml"), "utf8").split("\n");
  const step = lines.findIndex((line) => line.includes("- name: Push the bump and open its PR"));
  const start = lines.findIndex((line, index) => index > step && line.trim() === "run: |") + 1;
  assert.ok(step >= 0 && start > 0, "the version PR step has a run script");
  const end = lines.findIndex((line, index) => index > start && /^ {0,9}\S/.test(line));
  return lines.slice(start, end).map((line) => line.slice(10)).join("\n");
}

/** Runs the workflow's own step in a scratch repository and returns the PRs it opened. */
function openedBy(pullRequests: PullRequest[]): { base: string; head: string }[] {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "homey-version-pr-"));
  try {
    const repo = path.join(scratch, "repo");
    const bin = path.join(scratch, "bin");
    const created = path.join(scratch, "created");
    mkdirSync(path.join(repo, ".homeycompose"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(path.join(bin, "gh"), fakeGh, { mode: 0o755 });
    writeFileSync(path.join(scratch, "prs.json"), JSON.stringify(pullRequests));
    writeFileSync(path.join(repo, ".homeycompose", "app.json"), '{\n  "version": "1.10.0"\n}\n');

    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: os.devNull,
      CREATED: created,
      PULL_REQUESTS: path.join(scratch, "prs.json"),
    };
    execFileSync("git", ["init", "--quiet", "--bare", "../origin.git"], { cwd: repo, env });
    execFileSync("git", ["init", "--quiet"], { cwd: repo, env });
    execFileSync("git", ["remote", "add", "origin", "../origin.git"], { cwd: repo, env });
    // The flags GitHub runs a step's script with.
    execFileSync("bash", ["-e", "-c", versionPrScript()], { cwd: repo, env, stdio: "pipe" });

    if (!existsSync(created)) return [];
    return readFileSync(created, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("a fork's pull request with the release branch name does not stop ours from opening", () => {
  assert.deepEqual(openedBy([forkPullRequest]), [{ base: "main", head: "release/v1.10.0" }]);
});

test("our own open version pull request is reused, with or without a fork's beside it", () => {
  assert.deepEqual(openedBy([ownPullRequest]), []);
  assert.deepEqual(openedBy([forkPullRequest, ownPullRequest]), []);
});

test("every outside action runs at a full commit, with its version beside it", () => {
  const outside = readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file)).flatMap((file) =>
    readFileSync(path.join(workflows, file), "utf8").split("\n")
      .map((line, index) => ({ at: `${file}:${index + 1}`, uses: /^\s*(?:- )?uses:\s*(.+)$/.exec(line)?.[1] }))
      .filter(({ uses }) => uses !== undefined && !uses.startsWith("./")));

  assert.ok(outside.length > 0, "the workflows use outside actions");
  assert.deepEqual(
    outside.filter(({ uses }) => !/^[\w.-]+(?:\/[\w.-]+)+@[0-9a-f]{40} # v\d+(?:\.\d+)*$/.test(uses!)),
    [],
  );
});
