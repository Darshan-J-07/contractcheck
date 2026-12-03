import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "dist", "cli.js");
const WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "contractcheck.yml");

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed (${result.status}): ${result.stderr}`,
  );
  return result.stdout.trim();
}

test("GitHub Actions workflow enforces read-only permissions, no secrets, exact commit reads, and summary output", () => {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const workflow = parse(raw) as {
    on?: Record<string, unknown>;
    permissions?: Record<string, string>;
    jobs?: Record<
      string,
      {
        steps?: Array<{ run?: string; env?: Record<string, string> }>;
      }
    >;
  };

  assert.ok(workflow.on && "pull_request" in workflow.on);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(raw.includes("secrets."), false);
  assert.match(raw, /fetch-depth: 2/);
  assert.match(raw, /persist-credentials: false/);
  assert.match(raw, /BASE_SHA="\$\(git rev-parse HEAD\^1\)"/);
  assert.match(raw, /MERGE_SHA="\$\(git rev-parse HEAD\)"/);
  assert.match(raw, /git show "\$\{MERGE_SHA\}:\$\{OPENAPI_SPEC_PATH\}"/);
  assert.match(raw, /GITHUB_STEP_SUMMARY/);
  assert.match(raw, /exit "\$\{CLI_EXIT\}"/);
  assert.match(raw, /Missing baseline OpenAPI spec at commit/);
  assert.match(raw, /Missing candidate OpenAPI spec at commit/);
});

test("a stale PR preserves operations added to the base branch in its merge snapshot", () => {
  const tempRepo = mkdtempSync(join(tmpdir(), "contractcheck-merge-"));
  try {
    runGit(tempRepo, ["init", "-b", "main"]);
    runGit(tempRepo, ["config", "user.name", "ContractCheck Test"]);
    runGit(tempRepo, ["config", "user.email", "ci@example.invalid"]);

    const specPath = join(tempRepo, "openapi.yaml");
    const source = readFileSync(join(REPO_ROOT, "examples", "base.yaml"), "utf8");
    writeFileSync(specPath, source);
    runGit(tempRepo, ["add", "openapi.yaml"]);
    runGit(tempRepo, ["commit", "-m", "Add baseline API spec"]);
    runGit(tempRepo, ["branch", "pr"]);

    writeFileSync(specPath, source.replace("paths:\n", [
      "paths:", "  /health:", "    get:", "      responses:",
      '        "204":', "          description: Healthy", "",
    ].join("\n")));
    runGit(tempRepo, ["commit", "-am", "Add health endpoint on main"]);
    runGit(tempRepo, ["checkout", "pr"]);
    writeFileSync(join(tempRepo, "notes.txt"), "Example pull request\n");
    runGit(tempRepo, ["add", "notes.txt"]);
    runGit(tempRepo, ["commit", "-m", "Add notes on the PR branch"]);
    runGit(tempRepo, ["checkout", "main"]);
    runGit(tempRepo, ["merge", "--no-ff", "--no-edit", "pr"]);

    const baseline = join(tempRepo, "baseline.yaml");
    const candidate = join(tempRepo, "candidate.yaml");
    writeFileSync(baseline, runGit(tempRepo, ["show", "HEAD^1:openapi.yaml"]));

    for (const [ref, expectedExit] of [["pr", 1], ["HEAD", 0]] as const) {
      writeFileSync(candidate, runGit(tempRepo, ["show", `${ref}:openapi.yaml`]));
      const result = spawnSync(process.execPath, [
        CLI_ENTRY, "compare", "--base", baseline, "--head", candidate, "--format", "text",
      ], { encoding: "utf8" });
      assert.equal(result.status, expectedExit, `${ref}: ${result.stdout}\n${result.stderr}`);
    }
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test("local git base/head commit extraction reproduces PR workflow pass, fail, and missing-spec handling", () => {
  const tempRepo = mkdtempSync(join(tmpdir(), "contractcheck-git-"));
  try {
    runGit(tempRepo, ["init", "-b", "main"]);
    runGit(tempRepo, ["config", "user.name", "ContractCheck Test"]);
    runGit(tempRepo, ["config", "user.email", "ci@example.invalid"]);

    const baseContent = readFileSync(join(REPO_ROOT, "examples", "base.yaml"), "utf8");
    const breakingContent = readFileSync(join(REPO_ROOT, "examples", "breaking.yaml"), "utf8");
    const safeContent = readFileSync(join(REPO_ROOT, "examples", "safe.yaml"), "utf8");

    const specPath = join(tempRepo, "openapi.yaml");
    writeFileSync(specPath, baseContent);
    runGit(tempRepo, ["add", "openapi.yaml"]);
    runGit(tempRepo, ["commit", "-m", "Baseline spec"]);
    const baseSha = runGit(tempRepo, ["rev-parse", "HEAD"]);

    // PR 1: breaking change on branch
    runGit(tempRepo, ["checkout", "-b", "pr-breaking"]);
    writeFileSync(specPath, breakingContent);
    runGit(tempRepo, ["add", "openapi.yaml"]);
    runGit(tempRepo, ["commit", "-m", "Require currency"]);
    const breakingHeadSha = runGit(tempRepo, ["rev-parse", "HEAD"]);

    // PR 2: safe change on branch
    runGit(tempRepo, ["checkout", "-b", "pr-safe", baseSha]);
    writeFileSync(specPath, safeContent);
    runGit(tempRepo, ["add", "openapi.yaml"]);
    runGit(tempRepo, ["commit", "-m", "Add optional currency"]);
    const safeHeadSha = runGit(tempRepo, ["rev-parse", "HEAD"]);

    // PR 3: missing spec on branch
    runGit(tempRepo, ["checkout", "-b", "pr-missing", baseSha]);
    runGit(tempRepo, ["rm", "openapi.yaml"]);
    runGit(tempRepo, ["commit", "-m", "Remove spec"]);
    const missingHeadSha = runGit(tempRepo, ["rev-parse", "HEAD"]);

    const extractedBase = join(tempRepo, "extracted-base.yaml");
    const extractedBreaking = join(tempRepo, "extracted-breaking.yaml");
    const extractedSafe = join(tempRepo, "extracted-safe.yaml");

    writeFileSync(extractedBase, runGit(tempRepo, ["show", `${baseSha}:openapi.yaml`]) + "\n");
    writeFileSync(
      extractedBreaking,
      runGit(tempRepo, ["show", `${breakingHeadSha}:openapi.yaml`]) + "\n",
    );
    writeFileSync(extractedSafe, runGit(tempRepo, ["show", `${safeHeadSha}:openapi.yaml`]) + "\n");

    const breakingCli = spawnSync(
      process.execPath,
      [CLI_ENTRY, "compare", "--base", extractedBase, "--head", extractedBreaking, "--format", "text"],
      { encoding: "utf8" },
    );
    assert.equal(breakingCli.status, 1);
    assert.match(breakingCli.stdout, /POST \/orders \u2192 \$\.currency/);

    const safeCli = spawnSync(
      process.execPath,
      [CLI_ENTRY, "compare", "--base", extractedBase, "--head", extractedSafe, "--format", "json"],
      { encoding: "utf8" },
    );
    assert.equal(safeCli.status, 0);
    assert.equal((JSON.parse(safeCli.stdout) as { status: string }).status, "pass");

    const missingCheck = spawnSync("git", ["cat-file", "-e", `${missingHeadSha}:openapi.yaml`], {
      cwd: tempRepo,
      encoding: "utf8",
    });
    assert.notEqual(missingCheck.status, 0);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});
