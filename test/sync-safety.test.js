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
