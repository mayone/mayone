# Claude Code usage card

`npm run usage` reads the Claude Code transcripts under `~/.claude`, merges the weekly totals into `data/claude-usage.json`, and redraws `assets/claude-models.svg`.

## Daily refresh

A systemd user timer runs `refresh.ts` once a day in a clone kept only for it, `~/.local/state/claude-usage-card/mayone`. One run:

1. Stops unless the clone is on `main`.
2. Restores `data/claude-usage.json` and `assets/claude-models.svg` to the committed version, dropping anything an interrupted run left behind.
3. Rebases the clone onto `origin/main`. A conflicting rebase is aborted and the run fails.
4. Runs the generator in its own process, so a change merged to `main` is already in use.
5. Commits the two files when either changed.
6. Pushes `HEAD` to `main` when the clone is ahead, including a commit left by an earlier run whose push failed. Before pushing it checks that every commit it is about to push was made by `claude-usage` and changes only those two files, and fails otherwise. It never force-pushes.

The commits are authored and committed by `claude-usage <claude-usage@localhost>`, an address tied to no GitHub account, so they do not count as profile contributions.

A failed run is retried 15 minutes later, and the wait grows to 4 hours while it keeps failing. A run that starts the moment the laptop wakes, before the network is back, succeeds on the retry.

Run `refresh.ts` only in that clone: it pushes `HEAD` to `main`.

### Install

```sh
git clone git@github.com:mayone/mayone.git ~/.local/state/claude-usage-card/mayone
git -C ~/.local/state/claude-usage-card/mayone config user.name claude-usage
git -C ~/.local/state/claude-usage-card/mayone config user.email claude-usage@localhost
systemctl --user link ~/.local/state/claude-usage-card/mayone/scripts/claude-usage/systemd/claude-usage-card.service
systemctl --user enable --now ~/.local/state/claude-usage-card/mayone/scripts/claude-usage/systemd/claude-usage-card.timer
```

The service runs Node from `~/.local/share/mise/installs/node/lts`, which needs Node 24 or later.

### Check and run

```sh
systemctl --user status claude-usage-card.service
systemctl --user list-timers claude-usage-card.timer
journalctl --user -u claude-usage-card.service
systemctl --user start claude-usage-card.service
```

### When a run keeps failing

If the journal shows that the rebase onto `origin/main` failed (`could not apply …`), the clone holds a refresh commit that conflicts with a change on `main`. Drop the clone's own commits and run again:

```sh
git -C ~/.local/state/claude-usage-card/mayone reset --keep origin/main
systemctl --user start claude-usage-card.service
```

This loses nothing while the transcripts are still on disk: the run recomputes both files from them, and the ledger keeps the larger value of each cell. Do not rebase or commit by hand in the clone; `refresh.ts` refuses to push a commit it did not make.

After the unit files change on `main` and the clone has pulled them, reload systemd:

```sh
systemctl --user daemon-reload
```

### Stop

```sh
systemctl --user disable --now claude-usage-card.timer claude-usage-card.service
```
