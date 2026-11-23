import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { syncForks } from '../src/index.js';
import { runGit, listLocalBranches, pruneRepoBranches } from '../src/git.js';
import {
  advanceUpstream,
  commitFile,
  createRemoteWorkspace,
  ghFork,
  git,
  makeBranch,
  recordingRunner,
  snapshotGitDir
} from '../support/fixtures.js';

// All GitHub responses are mocked fixtures. All git remotes are local bare
// repositories. Nothing here performs a network write or contacts GitHub.

const SYNC_ARGS = ['--repo', 'epbal/widget', '--upstream', 'upstream-org/widget'];

function syncRunner({ fork = ghFork(), compares = [{ behind: 3, ahead: 0 }], syncError = null } = {}) {
  let compareIndex = 0;
  let synced = false;
  return recordingRunner((args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify([fork]);
    }
    if (args[0] === 'api') {
      if (compares === 'fail') {
        throw new Error('HTTP 502 from mock');
      }
      const entry = compares[Math.min(compareIndex, compares.length - 1)];
      compareIndex += 1;
      const value = synced && entry.afterSync ? entry.afterSync : entry;
      return JSON.stringify({ status: 'x', ahead_by: value.ahead, behind_by: value.behind });
    }
    if (args[0] === 'repo' && args[1] === 'sync') {
      if (syncError) {
        throw new Error(syncError);
      }
      synced = true;
      return '';
    }
    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  });
}

const syncCallsOf = (runner) => runner.calls.filter((a) => a[0] === 'repo' && a[1] === 'sync');

// ---------------------------------------------------------------- sync


test('prune never deletes a branch checked out in a linked worktree, even with --force', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir, root } = ws;
  git(cloneDir, ['branch', 'feat-task']);
  git(cloneDir, ['branch', 'feat-gone-wt']);
  const wtPath = path.join(root, 'wt-task');
  const gonePath = path.join(root, 'wt-gone');
  git(cloneDir, ['worktree', 'add', wtPath, 'feat-task']);
  git(cloneDir, ['worktree', 'add', gonePath, 'feat-gone-wt']);
  // Simulate a worktree directory deleted by hand: git still records the branch.
  fs.rmSync(gonePath, { recursive: true, force: true });

  const report = pruneRepoBranches(cloneDir, { apply: true, force: true });
  assert.deepEqual(report.deleted, []);
  const task = report.refused.find((r) => r.branch === 'feat-task');
  assert.equal(task.reason, 'checked-out-in-worktree');
  assert.equal(path.resolve(task.worktree).toLowerCase(), path.resolve(wtPath).toLowerCase());
  assert.equal(report.refused.find((r) => r.branch === 'feat-gone-wt').reason, 'worktree-prunable');
  assert.ok(fs.existsSync(path.join(wtPath, '.git')));
  assert.equal(listLocalBranches(cloneDir).includes('feat-task'), true);
});

test('prune keeps branches named as active tasks', (t) => {
  const ws = createRemoteWorkspace(t);
  git(ws.cloneDir, ['branch', 'feat-active']);
  git(ws.cloneDir, ['branch', 'feat-idle']);
  const report = pruneRepoBranches(ws.cloneDir, { apply: true, keep: ['feat-active'] });
  assert.deepEqual(report.deleted, ['feat-idle']);
  assert.equal(report.refused.find((r) => r.branch === 'feat-active').reason, 'kept-active-task');
});

test('prune refuses everything while a rebase, merge or cherry-pick is in progress', (t) => {
  const ws = createRemoteWorkspace(t);
  git(ws.cloneDir, ['branch', 'feat-idle']);
  fs.mkdirSync(path.join(ws.cloneDir, '.git', 'rebase-merge'));
  const report = pruneRepoBranches(ws.cloneDir, { apply: true });
  assert.equal(report.busyOperation, 'rebase');
  assert.deepEqual(report.deleted, []);
  assert.equal(report.refused[0].reason, 'repo-busy');
  assert.equal(listLocalBranches(ws.cloneDir).includes('feat-idle'), true);
});

test('prune apply refreshes the base from the remote before judging branches', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir } = ws;
  // Work that was merged upstream after the last fetch.
  makeBranch(cloneDir, 'feat-late');
  git(cloneDir, ['push', 'upstream', 'feat-late']);
  const seed = path.join(ws.root, 'seed-merge');
  git(ws.root, ['clone', ws.upstreamGit, seed]);
  git(seed, ['config', 'user.email', 'test@example.com']);
  git(seed, ['config', 'user.name', 'Test User']);
  git(seed, ['fetch', 'origin', 'feat-late']);
  git(seed, ['merge', '--no-ff', 'FETCH_HEAD', '-m', 'merge feat-late']);
  git(seed, ['push', 'origin', 'main']);
  // Drop the tracking ref the push created so only merge evidence can justify deletion.
  git(cloneDir, ['update-ref', '-d', 'refs/remotes/upstream/feat-late']);
  runGit(ws.upstreamGit, ['update-ref', '-d', 'refs/heads/feat-late']);

  const dry = pruneRepoBranches(cloneDir, {});
  assert.equal(dry.baseFreshness.fresh, false, 'dry run reports the stale base without fetching');
  assert.equal(dry.refused.find((r) => r.branch === 'feat-late')?.reason, 'unique-commits');

  const applied = pruneRepoBranches(cloneDir, { apply: true });
  assert.equal(applied.baseFreshness.fresh, true);
  assert.equal(applied.baseFreshness.refreshed, true);
  assert.deepEqual(applied.deleted, ['feat-late']);
});

test('prune apply deletes nothing when the base cannot be verified against the remote', (t) => {
  const ws = createRemoteWorkspace(t);
  git(ws.cloneDir, ['branch', 'feat-idle']);
  git(ws.cloneDir, ['remote', 'set-url', 'upstream', path.join(ws.root, 'does-not-exist.git')]);

  const report = pruneRepoBranches(ws.cloneDir, { apply: true });
  assert.equal(report.baseFreshness.fresh, false);
  assert.deepEqual(report.deleted, []);
  assert.equal(report.refused.find((r) => r.branch === 'feat-idle').reason, 'base-not-fresh');
  assert.equal(listLocalBranches(ws.cloneDir).includes('feat-idle'), true);
});
