# forksync

Zero-dependency Node 24 ESM CLI for auditing GitHub forks against local clones, safely syncing behind forks with upstream, and pruning merged local branches.

## Safety Defaults

Every mutating subcommand (`sync` and `prune-branches`) runs in **dry-run mode by default**. A dry run only reads: it never calls `gh repo sync`, never fetches, and leaves `.git` unchanged (git runs with optional locks disabled, so even `git status` does not refresh the index).

**`sync --apply`** acts only on verified state:

- `--repo <owner>/<name>` (exact fork, not a bare name) and `--upstream <owner>/<name>` are both required, and the upstream must match what GitHub reports as the fork's parent.
- A live GitHub compare must succeed. Cached metadata and local clones are never used to justify a change.
- The fork must not be archived, must share the upstream's default branch name, and must have no commits of its own (`skipped-diverged` otherwise).
- State is re-verified immediately before the sync, which pins the source (`gh repo sync <fork> --source <upstream> --branch <branch>`, no `--force`), then checked again afterwards. Anything unverified is reported as `blocked-*` or `synced-unverified` and the command exits 1.

**`prune-branches --apply`** deletes only branches with evidence that nothing is lost:

| Evidence | Meaning |
| --- | --- |
| `merged-ancestor` | The tip is an ancestor of the base. On apply, a remote-tracking base is fetched and compared with the live remote first; if that cannot be verified, nothing is deleted. |
| `squash-merged-pr` | With `--fork` and `--upstream` (both verified against GitHub and the clone's remotes), a merged upstream PR from this exact fork and branch has the branch's current tip as its head. A branch that moved on after the PR keeps its commits. |
| `remote-backup` | The tip is on a branch that still exists on the remote (checked live, so a stale tracking ref does not count). |
| `discard-unmerged` | Explicit `--discard-unmerged` together with one named `--branch`. |

Never deleted: branches checked out in any linked worktree (including prunable entries), branches named in `--keep` (active tasks), and every branch while a rebase, merge, cherry-pick, revert or bisect is in progress. `--force` only allows switching away from the current branch to delete it; it no longer overrides evidence. Every deletion reports the tip commit so it can be restored with `git branch <name> <sha>`.

> Windows PowerShell note: use `npm.cmd` (for example `npm.cmd test`) when PowerShell execution policy blocks `npm.ps1`.

## Usage

```bash
# Audit forks on GitHub, map to local clones, check behind/ahead vs upstream, and list merged PR branches
node ./bin/forksync.js audit --owner @me --projects-dir D:\Codex\Projects
node ./bin/forksync.js audit --json

# Sync forks that are behind upstream (dry-run by default; --apply needs the exact fork and upstream)
node ./bin/forksync.js sync --owner @me
node ./bin/forksync.js sync --repo me/my-fork --upstream org/my-fork --apply

# Prune local branches already merged into base (dry-run by default; pass --apply to delete)
node ./bin/forksync.js prune-branches D:\Codex\Projects\my-fork
node ./bin/forksync.js prune-branches D:\Codex\Projects\my-fork --apply
node ./bin/forksync.js prune-branches D:\Codex\Projects\my-fork --fork me/my-fork --upstream org/my-fork --keep active-task-branch --apply
node ./bin/forksync.js prune-branches D:\Codex\Projects\my-fork --branch old-work --discard-unmerged --apply
```

## Testing

```bash
node --test
# or on Windows PowerShell:
npm.cmd test
```
