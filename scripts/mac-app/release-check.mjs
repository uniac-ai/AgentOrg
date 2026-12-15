// The person cutting the release verifies independent review before tagging.
// Confirm that the tag still names exactly what the PR and main jobs exercised.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function checkReleaseFiles(root, version) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const name of ["DESKTOP.md", `release-notes/desktop-v${version}.md`]) {
    const file = fs.lstatSync(resolve(root, name));
    assert(file.isFile() && file.size > 0, `Expected a nonempty ${name}`);
  }
}

export function checkRelease({ repo, tag, sha, version }, get) {
  assert.equal(repo, "uniac-ai/AgentOrg");
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(tag, `desktop-v${version}`);
  assert.equal(get(`commits/refs/tags/${tag}`).sha, sha, "Moved tag");
  assert.equal(get("git/ref/heads/main").object.sha, sha, "Moved main");

  const commit = get(`commits/${sha}`);
  const merged = get(`commits/${sha}/pulls`).filter(
    (pr) =>
      pr.merged_at &&
      pr.merge_commit_sha === sha &&
      pr.base.repo.full_name === repo &&
      pr.base.ref === "main",
  );
  assert.equal(merged.length, 1, "Expected a single merged PR");
  const [pr] = merged;
  assert.deepEqual(
    commit.parents.map((p) => p.sha),
    [pr.base.sha],
    "Expected the squash parent",
  );
  const head = pr.head.sha;
  assert.equal(get(`commits/${head}`).commit.tree.sha, commit.commit.tree.sha, "PR tree changed");

  for (const [id, event] of [
    [head, "pull_request"],
    [sha, "push"],
  ]) {
    const { workflow_runs: runs } = get(`actions/runs?head_sha=${id}&event=${event}&per_page=100`);
    for (const [workflow, required] of [
      ["ci", ["check (22)", "check (24)"]],
      ["release-desktop", ["desktop"]],
    ]) {
      // A tag push shares its SHA with main. Never skip a newer failed or pending main run.
      const run = runs.find(
        (r) =>
          r.head_sha === id &&
          r.event === event &&
          (event !== "push" || r.head_branch === "main") &&
          r.path === `.github/workflows/${workflow}.yml`,
      );
      assert(run, `Missing ${event} ${workflow}`);
      assert.equal(run.conclusion, "success", `Required ${event} ${workflow} did not pass`);
      // GitHub can return an empty list after the branch has merged.
      if (event === "pull_request" && run.pull_requests.length)
        assert(run.pull_requests.some((item) => item.number === pr.number));
      const { jobs } = get(`actions/runs/${run.id}/jobs`);
      for (const name of required)
        assert(
          jobs.some(
            (job) =>
              job.run_id === run.id &&
              job.head_sha === id &&
              job.name === name &&
              job.conclusion === "success",
          ),
          `Missing successful ${event} job: ${name}`,
        );
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(fs.readFileSync("packages/app/package.json", "utf8"));
  checkReleaseFiles(process.cwd(), version);
  if (process.argv[2] === "--files") process.exit(0);

  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: tag, GITHUB_SHA: sha } = process.env;
  checkRelease({ repo, tag, sha, version }, (path) => {
    const args = ["api", "--method", "GET", `repos/${repo}/${path}`];
    // A large squash diff can exceed the child process buffer. Only read commit metadata.
    if (/^commits\/(?:refs\/tags\/)?[^/]+$/.test(path))
      args.push("--jq", "{sha, parents, commit: {tree: .commit.tree}}");
    return JSON.parse(execFileSync("gh", args));
  });
}
