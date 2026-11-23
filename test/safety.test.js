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

test('sync --apply refuses a bare name, a missing upstream, or no repo at all, and never calls gh repo sync', async () => {
  for (const extra of [
    ['--repo', 'widget', '--upstream', 'upstream-org/widget'],
    ['--repo', 'epbal/widget'],
    ['--upstream', 'upstream-org/widget'],
    []
  ]) {
    const runner = syncRunner();
    const errors = [];
    const code = await runCli(['sync', '--apply', ...extra], {
      runner,
      stdout: () => {},
      stderr: (m) => errors.push(m)
    });
    assert.equal(code, 2, `args ${extra.join(' ')}`);
    assert.match(errors.join(''), /--apply requires/);
    assert.equal(syncCallsOf(runner).length, 0);
  }
});

test('sync dry-run only reads: no gh repo sync, no non-GET api calls', async () => {
  const runner = syncRunner();
  const report = await syncForks({ runner });
  assert.equal(report.dryRun, true);
  assert.equal(report.results[0].action, 'would-sync');
  assert.equal(report.results[0].verified, true);
  assert.equal(syncCallsOf(runner).length, 0);
  for (const args of runner.calls) {
    assert.ok(['repo', 'api', 'pr'].includes(args[0]));
    assert.equal(args.includes('--method') || args.includes('-X') || args.includes('-f') || args.includes('--field'), false);
    assert.equal(args[0] === 'repo' && args[1] === 'sync', false);
  }
});

test('sync --apply pins the exact source, re-verifies, then confirms the result', async () => {
  const runner = syncRunner({
    compares: [{ behind: 3, ahead: 0 }, { behind: 3, ahead: 0 }, { behind: 3, ahead: 0, afterSync: { behind: 0, ahead: 0 } }]
  });
  const report = await syncForks({ runner, apply: true, repo: 'epbal/widget', upstream: 'upstream-org/widget' });
  assert.equal(report.results[0].action, 'synced');
  assert.equal(report.results[0].verified, true);
  assert.equal(report.blockedCount, 0);
  assert.deepEqual(syncCallsOf(runner), [
    ['repo', 'sync', 'epbal/widget', '--source', 'upstream-org/widget', '--branch', 'main']
  ]);
  const apiCalls = runner.calls.filter((a) => a[0] === 'api').length;
  assert.equal(apiCalls, 3, 'compare before, immediately before sync, and after sync');
});

test('sync --apply blocks when GitHub reports a different upstream than expected', async () => {
  const runner = syncRunner({ fork: ghFork({ parentOwner: 'someone-else' }) });
  let out = '';
  const code = await runCli(['sync', '--apply', ...SYNC_ARGS, '--json'], {
    runner,
    stdout: (s) => {
      out += s;
    },
    stderr: () => {}
  });
  assert.equal(code, 1);
  const report = JSON.parse(out);
  assert.equal(report.results[0].action, 'blocked-upstream-mismatch');
  assert.match(report.results[0].reason, /someone-else\/widget/);
  assert.equal(syncCallsOf(runner).length, 0);
});

test('sync --apply refuses to act on unverified state, even when cached metadata says behind', async () => {
  const fork = ghFork({ extra: { behindBy: 9, aheadBy: 0 } });
  const runner = syncRunner({ fork, compares: 'fail' });
  const report = await syncForks({ runner, apply: true, repo: 'epbal/widget', upstream: 'upstream-org/widget' });
  assert.equal(report.results[0].action, 'blocked-unverified');
  assert.equal(report.blockedCount, 1);
  assert.equal(syncCallsOf(runner).length, 0);

  // A dry run still shows best effort numbers, clearly marked unverified.
  const dry = await syncForks({ runner: syncRunner({ fork, compares: 'fail' }) });
  assert.equal(dry.results[0].verified, false);
  assert.equal(dry.results[0].source, 'repo-metadata');
  assert.equal(dry.results[0].action, 'would-sync');
});

test('sync never syncs a fork with commits of its own', async () => {
  for (const apply of [false, true]) {
    const runner = syncRunner({ compares: [{ behind: 2, ahead: 4 }] });
    const report = await syncForks({
      runner,
      apply,
      repo: 'epbal/widget',
      upstream: 'upstream-org/widget'
    });
    assert.equal(report.results[0].action, 'skipped-diverged');
    assert.match(report.results[0].reason, /4 commit/);
    assert.equal(syncCallsOf(runner).length, 0);
  }
});

test('sync --apply blocks when state changes between verification and the sync', async () => {
  const runner = syncRunner({ compares: [{ behind: 3, ahead: 0 }, { behind: 0, ahead: 0 }] });
  const report = await syncForks({ runner, apply: true, repo: 'epbal/widget', upstream: 'upstream-org/widget' });
  assert.equal(report.results[0].action, 'blocked-state-changed');
  assert.equal(syncCallsOf(runner).length, 0);

  const runner2 = syncRunner({ compares: [{ behind: 3, ahead: 0 }, { behind: 3, ahead: 1 }] });
  const report2 = await syncForks({ runner: runner2, apply: true, repo: 'epbal/widget', upstream: 'upstream-org/widget' });
  assert.equal(report2.results[0].action, 'blocked-state-changed');
  assert.equal(syncCallsOf(runner2).length, 0);
});

test('sync blocks archived forks and default branch mismatches', async () => {
  const archived = await syncForks({
    runner: syncRunner({ fork: ghFork({ archived: true }) }),
    apply: true,
    repo: 'epbal/widget',
    upstream: 'upstream-org/widget'
  });
  assert.equal(archived.results[0].action, 'blocked-archived');

  const mismatch = await syncForks({
    runner: syncRunner({ fork: ghFork({ branch: 'main', parentBranch: 'develop' }) }),
    apply: true,
    repo: 'epbal/widget',
    upstream: 'upstream-org/widget'
  });
  assert.equal(mismatch.results[0].action, 'blocked-default-branch-mismatch');
});

test('sync reports a failed or unconfirmed sync as blocked and exits non-zero', async () => {
  const failing = syncRunner({ syncError: 'gh: not fast-forward' });
  const report = await syncForks({ runner: failing, apply: true, repo: 'epbal/widget', upstream: 'upstream-org/widget' });
  assert.equal(report.results[0].action, 'sync-failed');
  assert.equal(report.results[0].synced, false);

  const stillBehind = syncRunner({ compares: [{ behind: 3, ahead: 0 }] });
  let out = '';
  const code = await runCli(['sync', '--apply', ...SYNC_ARGS, '--json'], {
    runner: stillBehind,
    stdout: (s) => {
      out += s;
    },
    stderr: () => {}
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(out).results[0].action, 'synced-unverified');
});

test('sync --repo with owner/name selects exactly that fork, case-insensitively', async () => {
  const forks = [ghFork({ name: 'widget' }), ghFork({ name: 'widget', owner: 'other-user' })];
  const makeRunner = () =>
    recordingRunner((args) => {
      if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify(forks);
      if (args[0] === 'api') return JSON.stringify({ status: 'identical', ahead_by: 0, behind_by: 0 });
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

  const exact = await syncForks({
    runner: makeRunner(),
    apply: true,
    repo: 'EPBAL/Widget',
    upstream: 'UPSTREAM-ORG/widget'
  });
  assert.equal(exact.checkedCount, 1);
  assert.equal(exact.results[0].repo, 'epbal/widget');
  assert.equal(exact.results[0].action, 'up-to-date');

  // A bare name is only acceptable for a read-only dry run, where it may match several forks.
  const bare = await syncForks({ runner: makeRunner(), repo: 'widget' });
  assert.equal(bare.checkedCount, 2);

  await assert.rejects(
    syncForks({ runner: makeRunner(), apply: true, repo: 'epbal/missing', upstream: 'upstream-org/widget' }),
    /No matching fork/
  );
});

// --------------------------------------------------------------- prune

test('prune dry-run writes nothing to .git, even with a stale index', (t) => {
  const ws = createRemoteWorkspace(t);
  makeBranch(ws.cloneDir, 'feat-wip');
  // Make tracked file stat data stale so a default `git status` would refresh and rewrite the index.
  const readme = path.join(ws.cloneDir, 'README.md');
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(readme, old, old);

  const before = snapshotGitDir(ws.cloneDir);
  const report = pruneRepoBranches(ws.cloneDir, {});
  assert.equal(report.dryRun, true);
  assert.deepEqual(snapshotGitDir(ws.cloneDir), before);
  assert.equal(listLocalBranches(ws.cloneDir).includes('feat-wip'), true);
});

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

test('--force switches away from a clean current branch only when the base is free to check out', (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir, root } = ws;
  git(cloneDir, ['branch', 'feat-current']);
  git(cloneDir, ['checkout', 'feat-current']);

  const noForce = pruneRepoBranches(cloneDir, { apply: true });
  assert.equal(noForce.refused.find((r) => r.branch === 'feat-current').reason, 'current-branch');

  fs.writeFileSync(path.join(cloneDir, 'README.md'), '# dirty\n', 'utf8');
  const dirty = pruneRepoBranches(cloneDir, { apply: true, force: true });
  assert.equal(dirty.refused.find((r) => r.branch === 'feat-current').reason, 'current-branch-dirty-or-no-base');
  assert.equal(git(cloneDir, ['branch', '--show-current']), 'feat-current');
  git(cloneDir, ['checkout', '--', 'README.md']);

  // main is checked out in another worktree, so switching to it would fail: refuse up front.
  const wt = path.join(root, 'wt-main');
  git(cloneDir, ['worktree', 'add', wt, 'main']);
  const blocked = pruneRepoBranches(cloneDir, { apply: true, force: true });
  assert.equal(blocked.refused.find((r) => r.branch === 'feat-current').reason, 'current-branch-dirty-or-no-base');
  assert.equal(git(cloneDir, ['branch', '--show-current']), 'feat-current');
  git(cloneDir, ['worktree', 'remove', wt]);

  const clean = pruneRepoBranches(cloneDir, { apply: true, force: true });
  assert.equal(clean.switchedToBase, 'main');
  assert.deepEqual(clean.deleted, ['feat-current']);
  assert.equal(git(cloneDir, ['branch', '--show-current']), 'main');
});

test('prune --branch on a branch without evidence exits 1 and keeps it', async (t) => {
  const ws = createRemoteWorkspace(t);
  makeBranch(ws.cloneDir, 'feat-wip');
  const code = await runCli(['prune-branches', ws.cloneDir, '--branch', 'feat-wip', '--apply'], {
    stdout: () => {},
    stderr: () => {}
  });
  assert.equal(code, 1);
  assert.equal(listLocalBranches(ws.cloneDir).includes('feat-wip'), true);
});

test('prune CLI verifies fork and upstream with GitHub before trusting PR evidence', async (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir } = ws;
  const tip = makeBranch(cloneDir, 'feat-squash');
  git(cloneDir, ['merge', '--squash', 'feat-squash']);
  git(cloneDir, ['commit', '-m', 'Squash (#7)']);
  git(cloneDir, ['push', 'upstream', 'main']);
  git(cloneDir, ['fetch', 'upstream']);

  const prList = [
    {
      number: 7,
      title: 'Squash',
      headRefName: 'feat-squash',
      headRefOid: tip,
      baseRefName: 'main',
      headRepository: { name: 'widget' },
      headRepositoryOwner: { login: 'epbal' },
      url: 'https://example.invalid/pull/7'
    }
  ];
  const makeRunner = (parentOwner) =>
    recordingRunner((args) => {
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify(ghFork({ parentOwner }));
      if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(prList);
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });
  const base = ['prune-branches', cloneDir, '--fork', 'epbal/widget', '--upstream', 'upstream-org/widget', '--json'];

  let out = '';
  const okRunner = makeRunner('upstream-org');
  const code = await runCli(base, { runner: okRunner, stdout: (s) => { out += s; }, stderr: () => {} });
  assert.equal(code, 0);
  const report = JSON.parse(out);
  assert.deepEqual(report.wouldDelete, ['feat-squash']);
  assert.ok(okRunner.calls.every((a) => a[0] === 'repo' || a[0] === 'pr'));

  // GitHub says the upstream is someone else: evidence is not trusted at all.
  const errors = [];
  const badCode = await runCli(base, { runner: makeRunner('imposter'), stdout: () => {}, stderr: (m) => errors.push(m) });
  assert.equal(badCode, 2);
  assert.match(errors.join(''), /not a fork of upstream-org\/widget/);

  // The clone must actually point at the named fork.
  const errors2 = [];
  const badFork = await runCli(
    ['prune-branches', cloneDir, '--fork', 'epbal/other', '--upstream', 'upstream-org/widget'],
    { runner: makeRunner('upstream-org'), stdout: () => {}, stderr: (m) => errors2.push(m) }
  );
  assert.equal(badFork, 2);
  assert.match(errors2.join(''), /no remote pointing at epbal\/other/);

  // --fork without --upstream is refused.
  const errors3 = [];
  const half = await runCli(['prune-branches', cloneDir, '--fork', 'epbal/widget'], {
    runner: makeRunner('upstream-org'),
    stdout: () => {},
    stderr: (m) => errors3.push(m)
  });
  assert.equal(half, 2);
  assert.match(errors3.join(''), /must be given together/);
});

test('audit marks PR-listed branches whose local tip no longer matches the merged PR', async (t) => {
  const ws = createRemoteWorkspace(t);
  const { cloneDir, projectsDir } = ws;
  const tip = makeBranch(cloneDir, 'feat-a');
  makeBranch(cloneDir, 'feat-b');
  const runner = recordingRunner((args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify([ghFork({ extra: { url: 'https://github.com/epbal/widget' } })]);
    }
    if (args[0] === 'api') return JSON.stringify({ status: 'identical', ahead_by: 0, behind_by: 0 });
    if (args[0] === 'pr') {
      return JSON.stringify([
        { number: 1, title: 'a', headRefName: 'feat-a', headRefOid: tip, url: 'u1' },
        { number: 2, title: 'b', headRefName: 'feat-b', headRefOid: 'f'.repeat(40), url: 'u2' },
        { number: 3, title: 'c', headRefName: 'feat-missing', headRefOid: 'e'.repeat(40), url: 'u3' }
      ]);
    }
    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  });
  let out = '';
  await runCli(['audit', '--projects-dir', projectsDir, '--json'], {
    runner,
    stdout: (s) => { out += s; },
    stderr: () => {}
  });
  const entries = Object.fromEntries(JSON.parse(out).forks[0].mergedBranches.map((m) => [m.branch, m.localTipMatchesPr]));
  assert.equal(entries['feat-a'], true);
  assert.equal(entries['feat-b'], false);
  assert.equal(entries['feat-missing'], null);
});

test('audit and sync dry-run inspect local clones without writing to .git', async (t) => {
  const ws = createRemoteWorkspace(t);
  makeBranch(ws.cloneDir, 'feat-wip');
  // Stale stat data makes a default `git status` refresh and rewrite .git/index.
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(ws.cloneDir, 'README.md'), old, old);

  const runner = recordingRunner((args) => {
    if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify([ghFork()]);
    if (args[0] === 'api') throw new Error('compare unavailable');
    if (args[0] === 'pr') return '[]';
    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  });

  const before = snapshotGitDir(ws.cloneDir);
  const audit = await runCli(['audit', '--projects-dir', ws.projectsDir, '--json'], {
    runner,
    stdout: () => {},
    stderr: () => {}
  });
  assert.equal(audit, 0);
  assert.deepEqual(snapshotGitDir(ws.cloneDir), before, 'audit must not modify .git');

  const sync = await syncForks({ runner, projectsDir: ws.projectsDir });
  assert.equal(sync.dryRun, true);
  assert.equal(sync.results[0].source, 'local-git');
  assert.deepEqual(snapshotGitDir(ws.cloneDir), before, 'sync dry-run must not modify .git');
});
