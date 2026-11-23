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

test('prune text report shows base freshness, dry-run wording, busy state and restore commands', async (t) => {
  const ws = createRemoteWorkspace(t);
  git(ws.cloneDir, ['branch', 'feat-idle']);
  const run = async (args) => {
    let out = '';
    const code = await runCli(['prune-branches', ws.cloneDir, ...args], {
      stdout: (s) => {
        out += s;
      },
      stderr: () => {}
    });
    return { code, out };
  };

  const dry = await run([]);
  assert.equal(dry.code, 0);
  assert.match(dry.out, /Base freshness:\s+remote-tracking \(matches remote\) \[dry-run: not refreshed\]/);
  assert.match(dry.out, /Would delete:\s+feat-idle/);

  const applied = await run(['--apply']);
  assert.match(applied.out, /Base freshness:\s+remote-tracking \(matches remote\)\n/);
  assert.equal(applied.out.includes('dry-run: not refreshed'), false);
  assert.match(applied.out, /Restore feat-idle: git branch feat-idle [0-9a-f]{40}/);

  fs.mkdirSync(path.join(ws.cloneDir, '.git', 'rebase-merge'));
  git(ws.cloneDir, ['branch', 'feat-other']);
  const busy = await run([]);
  assert.match(busy.out, /Repo busy:\s+rebase in progress/);
  assert.match(busy.out, /feat-other \(repo-busy\)/);
});

test('prune text report marks an unverifiable base', async (t) => {
  const ws = createRemoteWorkspace(t);
  git(ws.cloneDir, ['branch', 'feat-idle']);
  git(ws.cloneDir, ['remote', 'set-url', 'upstream', path.join(ws.root, 'does-not-exist.git')]);
  let out = '';
  await runCli(['prune-branches', ws.cloneDir, '--apply'], {
    stdout: (s) => {
      out += s;
    },
    stderr: () => {}
  });
  assert.match(out, /Base freshness:\s+remote-tracking \(NOT verified\)/);
  assert.match(out, /feat-idle \(base-not-fresh\)/);
});

test('prune --fork and --upstream must both be valid owner/name slugs', async (t) => {
  const ws = createRemoteWorkspace(t);
  const runner = recordingRunner(() => {
    throw new Error('gh must not be called for malformed input');
  });
  for (const args of [
    ['--fork', 'not-a-slug', '--upstream', 'upstream-org/widget'],
    ['--fork', 'epbal/widget', '--upstream', 'not-a-slug'],
    ['--fork', 'epbal/widget'],
    ['--upstream', 'upstream-org/widget']
  ]) {
    const errors = [];
    const code = await runCli(['prune-branches', ws.cloneDir, ...args], {
      runner,
      stdout: () => {},
      stderr: (m) => errors.push(m)
    });
    assert.equal(code, 2, args.join(' '));
    assert.match(errors.join(''), /must be given together/);
  }
  assert.equal(runner.calls.length, 0);
});
