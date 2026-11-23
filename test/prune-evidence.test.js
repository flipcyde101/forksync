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


test('prune deletes only branches with evidence and never force-deletes unique commits', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir } = ws;

  makeBranch(cloneDir, 'feat-merged');
  git(cloneDir, ['merge', '--no-ff', 'feat-merged', '-m', 'Merge feat-merged']);
  git(cloneDir, ['push', 'upstream', 'main']);
  git(cloneDir, ['fetch', 'upstream']);
  const wipTip = makeBranch(cloneDir, 'feat-wip', 2);

  const dry = pruneRepoBranches(cloneDir, {});
  assert.deepEqual(dry.wouldDelete, ['feat-merged']);
  const wipRefusal = dry.refused.find((r) => r.branch === 'feat-wip');
  assert.equal(wipRefusal.reason, 'unique-commits');
  assert.equal(wipRefusal.uniqueCommits, 2);

  // --force no longer overrides evidence.
  const applied = pruneRepoBranches(cloneDir, { apply: true, force: true });
  assert.deepEqual(applied.deleted, ['feat-merged']);
  assert.equal(applied.recovery['feat-merged'].length, 40);
  assert.equal(listLocalBranches(cloneDir).includes('feat-wip'), true);
  assert.equal(git(cloneDir, ['rev-parse', 'feat-wip']), wipTip);
  assert.equal(applied.baseFreshness.fresh, true);
});

test('prune --discard-unmerged needs one named branch, deletes it, and prints how to restore it', async (t) => {
  const ws = createRemoteWorkspace(t);
  const tip = makeBranch(ws.cloneDir, 'feat-wip');

  assert.throws(
    () => pruneRepoBranches(ws.cloneDir, { apply: true, discardUnmerged: true }),
    /requires --branch/
  );

  let out = '';
  const code = await runCli(
    ['prune-branches', ws.cloneDir, '--branch', 'feat-wip', '--discard-unmerged', '--apply', '--json'],
    { stdout: (s) => { out += s; }, stderr: () => {} }
  );
  assert.equal(code, 0);
  const report = JSON.parse(out);
  assert.deepEqual(report.deleted, ['feat-wip']);
  assert.equal(report.recovery['feat-wip'], tip);
  assert.equal(listLocalBranches(ws.cloneDir).includes('feat-wip'), false);
  git(ws.cloneDir, ['branch', 'restored', report.recovery['feat-wip']]);
  assert.equal(git(ws.cloneDir, ['rev-parse', 'restored']), tip);
});

test('prune recognises a squash merge only when a merged PR matches this fork, branch and exact tip', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir } = ws;
  const tip = makeBranch(cloneDir, 'feat-squash', 2);

  git(cloneDir, ['merge', '--squash', 'feat-squash']);
  git(cloneDir, ['commit', '-m', 'Squash feat-squash (#7)']);
  git(cloneDir, ['push', 'upstream', 'main']);
  git(cloneDir, ['fetch', 'upstream']);

  const pr = { number: 7, branch: 'feat-squash', headSha: tip, headOwner: 'epbal', headRepo: 'widget', url: 'u' };
  const identity = { forkOwner: 'epbal', forkName: 'widget' };

  const without = pruneRepoBranches(cloneDir, {});
  assert.equal(without.refused.find((r) => r.branch === 'feat-squash').reason, 'unique-commits');

  const moved = pruneRepoBranches(cloneDir, { ...identity, mergedPrs: [{ ...pr, headSha: 'a'.repeat(40) }] });
  assert.equal(moved.refused.find((r) => r.branch === 'feat-squash').reason, 'unique-commits');

  const foreign = pruneRepoBranches(cloneDir, { ...identity, mergedPrs: [{ ...pr, headOwner: 'someone-else' }] });
  assert.equal(foreign.refused.find((r) => r.branch === 'feat-squash').reason, 'unique-commits');

  const noIdentity = pruneRepoBranches(cloneDir, { mergedPrs: [pr] });
  assert.equal(noIdentity.refused.find((r) => r.branch === 'feat-squash').reason, 'unique-commits');

  const ok = pruneRepoBranches(cloneDir, { ...identity, mergedPrs: [pr], apply: true });
  assert.deepEqual(ok.deleted, ['feat-squash']);
  assert.equal(ok.decisions.find((d) => d.branch === 'feat-squash').evidence, 'squash-merged-pr');
  assert.equal(ok.recovery['feat-squash'], tip);
});

test('a branch that moved on after its PR merged keeps its extra commits', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir } = ws;
  const tip = makeBranch(cloneDir, 'feat-squash', 1);
  git(cloneDir, ['merge', '--squash', 'feat-squash']);
  git(cloneDir, ['commit', '-m', 'Squash (#9)']);
  git(cloneDir, ['push', 'upstream', 'main']);
  git(cloneDir, ['fetch', 'upstream']);
  // New local work after the PR was merged.
  git(cloneDir, ['checkout', 'feat-squash']);
  commitFile(cloneDir, 'later.txt', 'later\n', 'post-merge work');
  git(cloneDir, ['checkout', 'main']);

  const report = pruneRepoBranches(cloneDir, {
    apply: true,
    forkOwner: 'epbal',
    forkName: 'widget',
    mergedPrs: [{ number: 9, branch: 'feat-squash', headSha: tip, headOwner: 'epbal', headRepo: 'widget' }]
  });
  assert.deepEqual(report.deleted, []);
  assert.equal(report.refused.find((r) => r.branch === 'feat-squash').reason, 'unique-commits');
  assert.equal(listLocalBranches(ws.cloneDir).includes('feat-squash'), true);
});

test('prune accepts a pushed branch as backup only while the remote still has it', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir } = ws;
  makeBranch(cloneDir, 'feat-pushed');
  git(cloneDir, ['push', 'origin', 'feat-pushed']);
  makeBranch(cloneDir, 'feat-gone');
  git(cloneDir, ['push', 'origin', 'feat-gone']);
  // The remote branch disappears, leaving a stale remote-tracking ref behind.
  runGit(ws.originGit, ['update-ref', '-d', 'refs/heads/feat-gone']);
  assert.ok(git(cloneDir, ['rev-parse', 'origin/feat-gone']));

  const report = pruneRepoBranches(cloneDir, {});
  const pushed = report.decisions.find((d) => d.branch === 'feat-pushed');
  assert.equal(pushed.action, 'delete');
  assert.equal(pushed.evidence, 'remote-backup');
  assert.deepEqual(pushed.backups, ['origin/feat-pushed']);
  assert.equal(report.refused.find((r) => r.branch === 'feat-gone').reason, 'unique-commits');
});
