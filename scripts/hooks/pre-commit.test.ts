/**
 * Drives the real .githooks/pre-commit through a real git commit in an offline
 * fixture repo. Each test asserts on the commit's exit code, its output, and
 * whether HEAD moved, never on the hook's source text.
 *
 * The hook is a secret-file check only. The writing rules are instructions in
 * CLAUDE.md, per the operator ruling of 2026-12-21, so dash characters commit.
 *
 * Every child process gets a minimal env: PATH, plus HOME at an empty scratch
 * dir. No inherited GIT_DIR or similar can point a hook at this repository,
 * and no central voice core under the real HOME is reachable.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PRE_COMMIT_PATH = join(__dirname, "..", "..", ".githooks", "pre-commit");

const GIT_IDENTITY = [
  "-c",
  "user.name=pre-commit-test",
  "-c",
  "user.email=pre-commit-test@example.invalid",
  "-c",
  "gc.auto=0",
];

// Escape sequences, not literal glyphs, so this file reads clean to any
// writing linter a reader may still run by hand.
const EM_DASH = "\u2014";

function minimalEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" };
}

function git(args: string[], cwd: string, home: string): string {
  return execFileSync("git", [...GIT_IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
    env: minimalEnv(home),
    timeout: 15000,
  }).trim();
}

function writeFile(dir: string, name: string, content: string) {
  const full = join(dir, name);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

interface CommitResult {
  status: number;
  combined: string;
  before: string;
  head: string;
}

/** A hard 15s timeout, so a hung hook fails the test, not the run. */
function commit(workDir: string, home: string, message: string): CommitResult {
  const before = git(["rev-parse", "HEAD"], workDir, home);
  const result = spawnSync("git", [...GIT_IDENTITY, "commit", "-m", message], {
    cwd: workDir,
    encoding: "utf8",
    env: minimalEnv(home),
    timeout: 15000,
  });
  const head = git(["rev-parse", "HEAD"], workDir, home);
  return { status: result.status ?? -1, combined: (result.stdout ?? "") + (result.stderr ?? ""), before, head };
}

/** Lands a root commit with no hook wired, then wires the hook under test. */
function initFixture(root: string, home: string, hookSource: string = PRE_COMMIT_PATH): string {
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  git(["init", "--quiet", "-b", "main"], workDir, home);
  writeFile(workDir, "README.md", "root\n");
  git(["add", "."], workDir, home);
  git(["commit", "--quiet", "-m", "root"], workDir, home);
  mkdirSync(join(workDir, ".githooks"), { recursive: true });
  execFileSync("cp", [hookSource, join(workDir, ".githooks", "pre-commit")]);
  execFileSync("chmod", ["+x", join(workDir, ".githooks", "pre-commit")]);
  git(["config", "core.hooksPath", join(workDir, ".githooks")], workDir, home);
  return workDir;
}

describe(".githooks/pre-commit, secret-file check only (_R1#227)", () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pre-commit-")));
    home = join(root, "empty-home");
    mkdirSync(home, { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("an em dash in a comment in a staged .ts file commits, HEAD advances", () => {
    const workDir = initFixture(root, home);
    writeFile(workDir, "src/example.ts", `// a comment with a dash ${EM_DASH} on purpose\nexport const x = 1;\n`);
    git(["add", "src/example.ts"], workDir, home);
    const result = commit(workDir, home, "add ts file with em dash comment");
    expect(result.status).toBe(0);
    expect(result.head).not.toBe(result.before);
  });

  it("an em dash in a staged .md file commits, HEAD advances", () => {
    const workDir = initFixture(root, home);
    writeFile(workDir, "notes.md", `# notes\n\nThis line has an em dash ${EM_DASH} on purpose.\n`);
    git(["add", "notes.md"], workDir, home);
    const result = commit(workDir, home, "add md file with em dash");
    expect(result.status).toBe(0);
    expect(result.head).not.toBe(result.before);
  });

  it("with HOME at an empty dir, so no central voice core exists, a clean commit succeeds", () => {
    const workDir = initFixture(root, home);
    writeFile(workDir, "src/clean.ts", "export const x = 1;\n");
    git(["add", "src/clean.ts"], workDir, home);
    const result = commit(workDir, home, "clean ts commit, no core");
    expect(result.status).toBe(0);
    expect(result.combined).not.toMatch(/voice-lint/);
    expect(result.head).not.toBe(result.before);
  });

  it("a staged .env is still refused, exit 1, HEAD unchanged", () => {
    const workDir = initFixture(root, home);
    writeFile(workDir, ".env", "SECRET=value\n");
    git(["add", ".env"], workDir, home);
    const result = commit(workDir, home, "add env file");
    expect(result.status).toBe(1);
    expect(result.combined).toMatch(/pre-commit BLOCK: possible secret file/);
    expect(result.combined).toMatch(/\.env/);
    expect(result.head).toBe(result.before);
  });

  it("mutation control: with the hook replaced by an empty script, the same .env commit succeeds, so the refusal above comes from the hook", () => {
    const emptyHook = join(root, "empty-pre-commit");
    writeFileSync(emptyHook, "#!/bin/sh\n");
    const workDir = initFixture(root, home, emptyHook);
    writeFile(workDir, ".env", "SECRET=value\n");
    git(["add", ".env"], workDir, home);
    const result = commit(workDir, home, "add env file, empty hook");
    expect(result.status).toBe(0);
    expect(result.head).not.toBe(result.before);
  });
});
