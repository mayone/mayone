import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { describeRefresh, refresh } from "./refresh.ts";

type Repos = { root: string; remote: string; seed: string; clone: string; missing: string };

const withoutGitVariables = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

const isolated: Record<string, string | undefined> = { ...withoutGitVariables, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const seedIdentity = {
  GIT_AUTHOR_NAME: "Seed",
  GIT_AUTHOR_EMAIL: "seed@example.com",
  GIT_COMMITTER_NAME: "Seed",
  GIT_COMMITTER_EMAIL: "seed@example.com",
};

const botIdentity = {
  GIT_AUTHOR_NAME: "claude-usage",
  GIT_AUTHOR_EMAIL: "claude-usage@localhost",
  GIT_COMMITTER_NAME: "claude-usage",
  GIT_COMMITTER_EMAIL: "claude-usage@localhost",
};

const gitAs =
  (identity: Record<string, string>) =>
  (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env: { ...isolated, ...identity }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const git = gitAs(seedIdentity);

const botGit = gitAs(botIdentity);

const repos = (context: TestContext): Repos => {
  const root = mkdtempSync(join(tmpdir(), "claude-usage-refresh-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const clone = join(root, "clone");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(root, "init", "--quiet", "--initial-branch=main", seed);
  git(seed, "remote", "add", "origin", remote);
  mkdirSync(join(seed, "data"));
  mkdirSync(join(seed, "assets"));
  writeFileSync(join(seed, "README.md"), "# profile\n");
  writeFileSync(join(seed, "data", "claude-usage.json"), "ledger v0\n");
  writeFileSync(join(seed, "assets", "claude-models.svg"), "card v0\n");
  git(seed, "add", "--all");
  git(seed, "commit", "--quiet", "--message", "seed");
  git(seed, "push", "--quiet", "--set-upstream", "origin", "main");
  git(root, "clone", "--quiet", remote, clone);

  return { root, remote, seed, clone, missing: join(root, "missing.git") };
};

const seedCommit = (r: Repos, path: string, content: string): string => {
  writeFileSync(join(r.seed, path), content);
  git(r.seed, "commit", "--quiet", "--all", "--message", `change ${path}`);
  git(r.seed, "push", "--quiet", "origin", "main");
  return git(r.seed, "rev-parse", "HEAD");
};

const writes = (ledger: string, card: string): readonly string[] => [
  process.execPath,
  "-e",
  `const fs = require("node:fs"); fs.writeFileSync("data/claude-usage.json", ${JSON.stringify(ledger)}); fs.writeFileSync("assets/claude-models.svg", ${JSON.stringify(card)});`,
];

const commitOf = (repository: string, ref: string) => {
  const [author, committer, subject] = git(repository, "log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%s", ref).split("\n");
  const files = git(repository, "show", "--name-only", "--format=", ref).split("\n").sort();
  return { author, committer, subject, files };
};

const refreshWithBrokenPush = (r: Repos, generator: readonly string[]): void => {
  git(r.clone, "remote", "set-url", "--push", "origin", r.missing);
  assert.throws(() => refresh({ repositoryRoot: r.clone, generator, environment: isolated }));
  git(r.clone, "remote", "set-url", "--push", "origin", r.remote);
};

// Equivalence Class: generator output differs from main — one commit by claude-usage, pushed to main
test("commits a changed card as claude-usage and pushes it to main", (context) => {
  const r = repos(context);
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }), "committed");
  assert.deepEqual(commitOf(r.remote, "main"), {
    author: "claude-usage <claude-usage@localhost>",
    committer: "claude-usage <claude-usage@localhost>",
    subject: "chore: refresh Claude Code usage card",
    files: ["assets/claude-models.svg", "data/claude-usage.json"],
  });
  assert.equal(git(r.remote, "rev-parse", "main"), git(r.clone, "rev-parse", "HEAD"));
});

// Equivalence Class: generator output equal to main — no commit, main unchanged
test("leaves main alone when the card has not changed", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v0\n", "card v0\n"), environment: isolated }), "unchanged");
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: main moved on since the clone was last updated — commit placed on top of it, no merge commit
test("puts its commit on top of what reached main in the meantime", (context) => {
  const r = repos(context);
  const readme = seedCommit(r, "README.md", "# profile v2\n");
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }), "committed");
  assert.equal(git(r.remote, "rev-parse", "main^"), readme);
  assert.equal(git(r.remote, "rev-list", "--merges", "main"), "");
});

// Equivalence Class: earlier push failed after the commit — that commit pushed on the next run
test("pushes a commit left by a failed push on the next run", (context) => {
  const r = repos(context);
  refreshWithBrokenPush(r, writes("ledger v1\n", "card v1\n"));
  assert.equal(git(r.clone, "rev-list", "--count", "origin/main..HEAD"), "1");
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }), "pushed-earlier");
  assert.equal(git(r.remote, "rev-parse", "main"), git(r.clone, "rev-parse", "HEAD"));
});

// Equivalence Class: commit left by a failed push while main moved on — rebased commit keeps claude-usage as committer
test("keeps claude-usage as committer when it rebases a commit left behind", (context) => {
  const r = repos(context);
  refreshWithBrokenPush(r, writes("ledger v1\n", "card v1\n"));
  const readme = seedCommit(r, "README.md", "# profile v2\n");
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }), "pushed-earlier");
  assert.equal(git(r.remote, "rev-parse", "main^"), readme);
  assert.equal(commitOf(r.remote, "main").committer, "claude-usage <claude-usage@localhost>");
});

// Equivalence Class: generator exits with an error — no commit, nothing pushed
test("stops without a commit when the generator fails", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  assert.throws(() => refresh({ repositoryRoot: r.clone, generator: [process.execPath, "-e", "process.exit(3)"], environment: isolated }));
  assert.equal(git(r.clone, "rev-parse", "HEAD"), before);
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: each outcome — one line for the journal
test("describes each outcome in one line", () => {
  assert.equal(describeRefresh("committed"), "Committed the refreshed card and pushed it to origin/main.");
  assert.equal(describeRefresh("pushed-earlier"), "Pushed commits left by an earlier run to origin/main.");
  assert.equal(describeRefresh("unchanged"), "The card and the ledger have not changed.");
});

// Equivalence Class: HEAD on a branch other than main — refused, nothing pushed
test("refuses to run on a branch other than main", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  git(r.clone, "switch", "--quiet", "--create", "feat/other");
  assert.throws(() => refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }), /main/);
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: generated files left half-written and staged by an interrupted run — run starts from the committed files
test("starts from the committed files after an interrupted run", (context) => {
  const r = repos(context);
  writeFileSync(join(r.clone, "data", "claude-usage.json"), "partial");
  git(r.clone, "add", "data/claude-usage.json");
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }), "committed");
  assert.equal(git(r.remote, "show", "main:data/claude-usage.json"), "ledger v1");
});

// Equivalence Class: main cannot be fetched — stops before generating, files and HEAD unchanged
test("stops before generating when main cannot be fetched", (context) => {
  const r = repos(context);
  const before = git(r.clone, "rev-parse", "HEAD");
  git(r.clone, "remote", "set-url", "origin", r.missing);
  assert.throws(() => refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }));
  assert.equal(readFileSync(join(r.clone, "data", "claude-usage.json"), "utf8"), "ledger v0\n");
  assert.equal(git(r.clone, "rev-parse", "HEAD"), before);
});

// Equivalence Class: unrelated uncommitted edit in the clone — edit kept, run stops
test("keeps an unrelated edit and stops", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  writeFileSync(join(r.clone, "README.md"), "# edited\n");
  assert.throws(() => refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }));
  assert.equal(readFileSync(join(r.clone, "README.md"), "utf8"), "# edited\n");
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: clone holds a commit by someone other than claude-usage — refused, nothing pushed
test("refuses to push a commit it did not make", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  writeFileSync(join(r.clone, "data", "claude-usage.json"), "ledger by hand\n");
  git(r.clone, "commit", "--quiet", "--all", "--message", "by hand");
  assert.throws(
    () => refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }),
    /only commits by claude-usage/,
  );
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: clone holds a claude-usage commit that changes another file — refused, nothing pushed
test("refuses to push a file other than the card and the ledger", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  writeFileSync(join(r.clone, "README.md"), "# by the bot\n");
  botGit(r.clone, "commit", "--quiet", "--all", "--message", "bot touches README");
  assert.throws(
    () => refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }),
    /only data\/claude-usage\.json and assets\/claude-models\.svg/,
  );
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: clone holds a claude-usage commit that adds another file and one that removes it — refused, nothing pushed
test("refuses to push a file that a later commit removes", (context) => {
  const r = repos(context);
  const before = git(r.remote, "rev-parse", "main");
  writeFileSync(join(r.clone, "notes.txt"), "private\n");
  botGit(r.clone, "add", "notes.txt");
  botGit(r.clone, "commit", "--quiet", "--message", "add notes");
  botGit(r.clone, "rm", "--quiet", "notes.txt");
  botGit(r.clone, "commit", "--quiet", "--message", "remove notes");
  assert.throws(
    () => refresh({ repositoryRoot: r.clone, generator: writes("ledger v1\n", "card v1\n"), environment: isolated }),
    /also changes notes\.txt/,
  );
  assert.equal(git(r.remote, "rev-parse", "main"), before);
});

// Equivalence Class: claude-usage commit left behind while main changed the same generated file — that commit dropped, files recomputed on top of main
test("starts over from main when main changed the same file", (context) => {
  const r = repos(context);
  refreshWithBrokenPush(r, writes("ledger v1\n", "card v1\n"));
  seedCommit(r, "README.md", "# profile v2\n");
  const onMain = seedCommit(r, "data/claude-usage.json", "ledger v2\n");
  assert.equal(refresh({ repositoryRoot: r.clone, generator: writes("ledger v3\n", "card v3\n"), environment: isolated }), "committed");
  assert.equal(git(r.remote, "rev-parse", "main^"), onMain);
  assert.equal(git(r.remote, "show", "main:data/claude-usage.json"), "ledger v3");
  assert.equal(commitOf(r.remote, "main").committer, "claude-usage <claude-usage@localhost>");
});

// Equivalence Class: commit by someone else conflicts with main — refused, rebase aborted, that commit kept in the clone
test("keeps a conflicting commit it did not make and stops", (context) => {
  const r = repos(context);
  writeFileSync(join(r.clone, "data", "claude-usage.json"), "ledger by hand\n");
  git(r.clone, "commit", "--quiet", "--all", "--message", "by hand");
  const byHand = git(r.clone, "rev-parse", "HEAD");
  const onMain = seedCommit(r, "data/claude-usage.json", "ledger v2\n");
  assert.throws(
    () => refresh({ repositoryRoot: r.clone, generator: writes("ledger v3\n", "card v3\n"), environment: isolated }),
    /only commits by claude-usage/,
  );
  assert.equal(git(r.clone, "rev-parse", "main"), byHand);
  assert.equal(existsSync(git(r.clone, "rev-parse", "--path-format=absolute", "--git-path", "rebase-merge")), false);
  assert.equal(git(r.remote, "rev-parse", "main"), onMain);
});
