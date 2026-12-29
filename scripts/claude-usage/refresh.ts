import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export type RefreshOptions = { repositoryRoot: string; generator: readonly string[]; environment: Record<string, string | undefined> };

export type RefreshOutcome = "committed" | "pushed-earlier" | "unchanged";

const generatedFiles = ["data/claude-usage.json", "assets/claude-models.svg"];

const commitMessage = "chore: refresh Claude Code usage card";

const botName = "claude-usage";

const botEmail = "claude-usage@localhost";

const botIdentity = {
  GIT_AUTHOR_NAME: botName,
  GIT_AUTHOR_EMAIL: botEmail,
  GIT_COMMITTER_NAME: botName,
  GIT_COMMITTER_EMAIL: botEmail,
};

const descriptions: Record<RefreshOutcome, string> = {
  committed: "Committed the refreshed card and pushed it to origin/main.",
  "pushed-earlier": "Pushed commits left by an earlier run to origin/main.",
  unchanged: "The card and the ledger have not changed.",
};

export const describeRefresh = (outcome: RefreshOutcome): string => descriptions[outcome];

export const refresh = ({ repositoryRoot, generator, environment }: RefreshOptions): RefreshOutcome => {
  const gitEnvironment = { ...environment, ...botIdentity };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repositoryRoot, env: gitEnvironment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  const hasStagedChanges = (): boolean => {
    const { status } = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: repositoryRoot, env: gitEnvironment });
    if (status === 0) return false;
    if (status === 1) return true;
    throw new Error(`git diff --cached --quiet exited with ${String(status)}.`);
  };

  const currentBranch = (): string => {
    const { status, stdout } = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: repositoryRoot,
      env: gitEnvironment,
      encoding: "utf8",
    });
    return status === 0 ? stdout.trim() : "a detached HEAD";
  };

  const rebaseInProgress = (): boolean => existsSync(git("rev-parse", "--path-format=absolute", "--git-path", "rebase-merge"));

  const linesOf = (...args: string[]): string[] => git(...args).split("\n").filter((line) => line.length > 0);

  const assertOnlyOwnChanges = (): void => {
    const bot = `${botName} <${botEmail}>`;
    const strangers = new Set(linesOf("log", "--format=%an <%ae>%n%cn <%ce>", "origin/main..HEAD").filter((identity) => identity !== bot));
    if (strangers.size > 0) {
      throw new Error(`refresh.ts pushes only commits by ${bot}, and origin/main..HEAD also has commits by ${[...strangers].join(", ")}.`);
    }

    const changed = new Set(linesOf("log", "-m", "--name-only", "--format=", "origin/main..HEAD"));
    const others = [...changed].filter((file) => !generatedFiles.includes(file));
    if (others.length > 0) {
      throw new Error(`refresh.ts pushes only ${generatedFiles.join(" and ")}, and origin/main..HEAD also changes ${others.join(", ")}.`);
    }
  };

  const branch = currentBranch();
  if (branch !== "main") throw new Error(`refresh.ts runs only on main, and the clone is on ${branch}.`);

  git("restore", "--source=HEAD", "--staged", "--worktree", "--", ...generatedFiles);

  try {
    git("pull", "--quiet", "--rebase", "origin", "main");
  } catch (error) {
    if (!rebaseInProgress()) throw error;
    git("rebase", "--abort");
    assertOnlyOwnChanges();
    git("reset", "--quiet", "--keep", "origin/main");
  }

  const [command, ...args] = generator;
  execFileSync(command, args, { cwd: repositoryRoot, env: environment, stdio: "inherit" });

  git("add", "--", ...generatedFiles);
  const committed = hasStagedChanges();
  if (committed) git("commit", "--quiet", "--message", commitMessage);

  const ahead = Number(git("rev-list", "--count", "origin/main..HEAD"));
  if (ahead > 0) {
    assertOnlyOwnChanges();
    git("push", "--quiet", "origin", "HEAD:main");
  }

  if (committed) return "committed";
  return ahead > 0 ? "pushed-earlier" : "unchanged";
};

if (import.meta.main) {
  const repositoryRoot = resolve(import.meta.dirname, "..", "..");
  const generator = [process.execPath, join(repositoryRoot, "scripts", "claude-usage", "main.ts")];
  console.log(describeRefresh(refresh({ repositoryRoot, generator, environment: process.env })));
}
