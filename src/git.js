import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['.git', '.cache', 'node_modules', '$RECYCLE.BIN', 'System Volume Information']);

export function parseGitHubSlug(remoteUrl) {
  if (typeof remoteUrl !== 'string' || !remoteUrl.trim()) {
    return null;
  }
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) {
    return `${httpsMatch[1]}/${httpsMatch[2]}`.toLowerCase();
  }
  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch) {
    return `${sshMatch[1]}/${sshMatch[2]}`.toLowerCase();
  }
  return null;
}

export function runGit(repoDir, args, options = {}) {
  const res = spawnSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs,
    // GIT_OPTIONAL_LOCKS=0 keeps read-only commands such as `git status` from
    // refreshing the index, so a dry run leaves .git byte for byte unchanged.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  });
  const stdout = String(res.stdout ?? '');
  const stderr = String(res.stderr ?? '');
  const exitCode = typeof res.status === 'number' ? res.status : 1;

  if (exitCode !== 0 && !options.allowFailure) {
    throw new Error(`git ${args.join(' ')} failed in ${repoDir}: ${(stderr || stdout).trim()}`);
  }
  return { exitCode, stdout, stderr };
}

export function isGitRepo(repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) {
    return false;
  }
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    const check = runGit(repoDir, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
    return check.exitCode === 0 && check.stdout.trim() === 'true';
  }
  return true;
}

export function getRepoRemotes(repoDir) {
  const res = runGit(repoDir, ['remote', '-v'], { allowFailure: true });
  if (res.exitCode !== 0) {
    return [];
  }
  const byName = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!match) {
      continue;
    }
    const [, name, url, kind] = match;
    if (!byName.has(name) || kind === 'fetch') {
      byName.set(name, {
        name,
        url,
        slug: parseGitHubSlug(url)
      });
    }
  }
  return [...byName.values()];
}

export function scanLocalClones(projectsDir) {
  if (!projectsDir || !fs.existsSync(projectsDir)) {
    return [];
  }
  const absProjects = path.resolve(projectsDir);
  let entries;
  try {
    entries = fs.readdirSync(absProjects, { withFileTypes: true });
  } catch {
    return [];
  }

  const clones = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) {
      continue;
    }
    const candidate = path.join(absProjects, entry.name);
    if (!fs.existsSync(path.join(candidate, '.git'))) {
      continue;
    }
    const remotes = getRepoRemotes(candidate);
    clones.push({
      path: candidate,
      dirName: entry.name,
      remotes
    });
  }
  return clones;
}

function refExists(repoDir, ref) {
  const res = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    allowFailure: true
  });
  return res.exitCode === 0;
}

export function getAheadBehind(repoDir, upstreamRef, localRef) {
  const res = runGit(repoDir, ['rev-list', '--left-right', '--count', `${upstreamRef}...${localRef}`], {
    allowFailure: true
  });
  if (res.exitCode !== 0) {
    return null;
  }
  const parts = res.stdout.trim().split(/\s+/);
  if (parts.length < 2) {
    return null;
  }
  const behind = Number.parseInt(parts[0], 10);
  const ahead = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(behind) || !Number.isFinite(ahead)) {
    return null;
  }
  return { ahead, behind };
}

export function listLocalBranches(repoDir) {
  const res = runGit(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], {
    allowFailure: true
  });
  if (res.exitCode !== 0) {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function getCurrentBranch(repoDir) {
  const res = runGit(repoDir, ['branch', '--show-current'], { allowFailure: true });
  if (res.exitCode !== 0) {
    return null;
  }
  const branch = res.stdout.trim();
  return branch || null;
}

export function isWorktreeDirty(repoDir) {
  const res = runGit(repoDir, ['status', '--porcelain'], { allowFailure: true });
  return res.exitCode === 0 && res.stdout.trim().length > 0;
}

export function isBranchMergedInto(repoDir, branchName, baseRef) {
  const res = runGit(repoDir, ['merge-base', '--is-ancestor', `refs/heads/${branchName}`, baseRef], {
    allowFailure: true
  });
  return res.exitCode === 0;
}

export function resolveBaseRef(repoDir, explicitBase) {
  if (explicitBase) {
    if (!refExists(repoDir, explicitBase)) {
      throw new Error(`Base ref "${explicitBase}" does not exist in ${repoDir}.`);
    }
    return explicitBase;
  }

  const candidates = [
    'upstream/main',
    'upstream/master',
    'origin/main',
    'origin/master',
    'main',
    'master'
  ];
  for (const candidate of candidates) {
    if (refExists(repoDir, candidate)) {
      return candidate;
    }
  }
  if (refExists(repoDir, 'HEAD')) {
    return getCurrentBranch(repoDir) ?? 'HEAD';
  }
  throw new Error(`Could not resolve a base branch in ${repoDir}.`);
}

export function cloneMatchesFork(clone, fork) {
  const forkSlug = fork.nameWithOwner.toLowerCase();
  const parentSlug = fork.parent?.nameWithOwner?.toLowerCase() ?? null;
  const forkNameLower = fork.name.toLowerCase();
  const dirLower = clone.dirName.toLowerCase();

  for (const remote of clone.remotes) {
    if (remote.slug === forkSlug) {
      return true;
    }
  }
  if (dirLower === forkNameLower || dirLower.endsWith(`-${forkNameLower}`)) {
    if (parentSlug && clone.remotes.some((r) => r.slug === parentSlug)) {
      return true;
    }
    if (
      clone.remotes.some((r) => {
        const cleanUrl = r.url.replace(/\\/g, '/').replace(/\.git\/?$/i, '').toLowerCase();
        return cleanUrl.endsWith(`/${forkNameLower}`) || cleanUrl.endsWith(`/${forkSlug}`);
      })
    ) {
      return true;
    }
  }
  return false;
}

export function inspectMappedClone(clone, fork) {
  const parentSlug = fork.parent?.nameWithOwner?.toLowerCase() ?? null;
  const parentBranch = fork.parent?.defaultBranch ?? fork.defaultBranch ?? 'main';
  const forkBranch = fork.defaultBranch ?? 'main';

  let upstreamRemoteName = null;
  for (const remote of clone.remotes) {
    if (parentSlug && remote.slug === parentSlug) {
      upstreamRemoteName = remote.name;
      break;
    }
  }
  if (!upstreamRemoteName && clone.remotes.some((r) => r.name === 'upstream')) {
    upstreamRemoteName = 'upstream';
  }

  let upstreamRef = null;
  if (upstreamRemoteName && refExists(clone.path, `${upstreamRemoteName}/${parentBranch}`)) {
    upstreamRef = `${upstreamRemoteName}/${parentBranch}`;
  } else if (refExists(clone.path, `upstream/${parentBranch}`)) {
    upstreamRef = `upstream/${parentBranch}`;
  } else if (refExists(clone.path, `origin/${forkBranch}`)) {
    upstreamRef = `origin/${forkBranch}`;
  } else if (refExists(clone.path, forkBranch)) {
    upstreamRef = forkBranch;
  }

  const localRef = refExists(clone.path, forkBranch) ? forkBranch : 'HEAD';
  const divergence = upstreamRef ? getAheadBehind(clone.path, upstreamRef, localRef) : null;

  const protectedNames = new Set(['main', 'master', forkBranch, parentBranch]);
  const allBranches = listLocalBranches(clone.path);
  const mergedLocalBranches = [];
  if (upstreamRef) {
    for (const branch of allBranches) {
      if (!protectedNames.has(branch) && isBranchMergedInto(clone.path, branch, upstreamRef)) {
        mergedLocalBranches.push(branch);
      }
    }
  }

  return {
    path: clone.path,
    currentBranch: getCurrentBranch(clone.path),
    dirty: isWorktreeDirty(clone.path),
    upstreamRef,
    localRef,
    ahead: divergence?.ahead ?? null,
    behind: divergence?.behind ?? null,
    mergedLocalBranches
  };
}

const NETWORK_TIMEOUT_MS = 60_000;

export function getBranchTip(repoDir, branch) {
  const res = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], {
    allowFailure: true
  });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

function countUniqueCommits(repoDir, tip, baseRef) {
  const res = runGit(repoDir, ['rev-list', '--count', `${baseRef}..${tip}`], { allowFailure: true });
  const count = Number.parseInt(res.stdout.trim(), 10);
  return res.exitCode === 0 && Number.isFinite(count) ? count : null;
}

export function listRemoteNames(repoDir) {
  const res = runGit(repoDir, ['remote'], { allowFailure: true });
  return res.exitCode === 0
    ? res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
}

/**
 * Parse `git worktree list --porcelain`. Includes the main worktree.
 */
export function listWorktrees(repoDir) {
  const res = runGit(repoDir, ['worktree', 'list', '--porcelain'], { allowFailure: true });
  if (res.exitCode !== 0) {
    return [];
  }
  const entries = [];
  for (const block of res.stdout.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) {
      continue;
    }
    const entry = { path: null, branch: null, detached: false, locked: false, prunable: false };
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        entry.path = line.slice('worktree '.length);
      } else if (line.startsWith('branch refs/heads/')) {
        entry.branch = line.slice('branch refs/heads/'.length);
      } else if (line === 'detached') {
        entry.detached = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        entry.locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        entry.prunable = true;
      }
    }
    if (entry.path) {
      entries.push(entry);
    }
  }
  return entries;
}

function samePath(a, b) {
  const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Name of an in-progress git operation (rebase, merge, cherry-pick, revert,
 * bisect) or null. Deleting branches during one is never safe.
 */
export function detectBusyOperation(repoDir) {
  const markers = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['BISECT_LOG', 'bisect']
  ];
  for (const [name, label] of markers) {
    const res = runGit(repoDir, ['rev-parse', '--git-path', name], { allowFailure: true });
    if (res.exitCode !== 0) {
      continue;
    }
    const target = path.resolve(repoDir, res.stdout.trim());
    if (fs.existsSync(target)) {
      return label;
    }
  }
  return null;
}

function remoteHeadSha(repoDir, remote, branch) {
  const res = runGit(repoDir, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], {
    allowFailure: true,
    timeoutMs: NETWORK_TIMEOUT_MS
  });
  if (res.exitCode !== 0) {
    return { ok: false, sha: null, error: (res.stderr || res.stdout).trim() || 'ls-remote failed' };
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.endsWith(`\trefs/heads/${branch}`));
  return { ok: true, sha: line ? line.split('\t')[0] : null, error: null };
}

/**
 * Split a remote-tracking ref like refs/remotes/<remote>/<branch> into parts,
 * matching against the configured remote names (remote names may contain "/").
 */
function splitRemoteRef(refName, remoteNames) {
  const rest = refName.replace(/^refs\/remotes\//, '');
  const matches = remoteNames
    .filter((name) => rest.startsWith(`${name}/`))
    .sort((a, b) => b.length - a.length);
  if (matches.length === 0) {
    return null;
  }
  return { remote: matches[0], branch: rest.slice(matches[0].length + 1) };
}

/**
 * Verify the base ref against the live remote. In apply mode the remote-tracking
 * ref is refreshed first; in dry-run mode nothing is written and the result only
 * reports whether the local ref is current. A local-branch base has no remote to
 * verify and is reported as `local`.
 */
export function verifyBaseFreshness(repoDir, baseRef, { refresh }) {
  const remotes = listRemoteNames(repoDir);
  const parts = splitRemoteRef(`refs/remotes/${baseRef}`, remotes);
  if (!parts || !refExists(repoDir, `refs/remotes/${baseRef}`)) {
    return { kind: 'local', fresh: null, refreshed: false };
  }

  let refreshed = false;
  if (refresh) {
    const fetch = runGit(
      repoDir,
      [
        'fetch',
        '--no-tags',
        parts.remote,
        `+refs/heads/${parts.branch}:refs/remotes/${parts.remote}/${parts.branch}`
      ],
      { allowFailure: true, timeoutMs: NETWORK_TIMEOUT_MS }
    );
    if (fetch.exitCode !== 0) {
      return {
        kind: 'remote-tracking',
        fresh: false,
        refreshed: false,
        error: (fetch.stderr || fetch.stdout).trim() || 'git fetch failed'
      };
    }
    refreshed = true;
  }

  const live = remoteHeadSha(repoDir, parts.remote, parts.branch);
  const local = runGit(repoDir, ['rev-parse', '--verify', `refs/remotes/${baseRef}`], {
    allowFailure: true
  }).stdout.trim();
  if (!live.ok || !live.sha) {
    return {
      kind: 'remote-tracking',
      fresh: false,
      refreshed,
      error: live.error ?? `${parts.remote} has no branch ${parts.branch}`
    };
  }
  return { kind: 'remote-tracking', fresh: live.sha === local, refreshed, localSha: local, remoteSha: live.sha };
}

/**
 * Remote branches that currently hold `tip`, verified against the live remote
 * (a stale tracking ref for a branch that was deleted upstream is not backup).
 */
export function findVerifiedRemoteBackups(repoDir, tip) {
  const remotes = listRemoteNames(repoDir);
  const res = runGit(
    repoDir,
    ['for-each-ref', '--contains', tip, '--format=%(refname)%09%(objectname)', 'refs/remotes/'],
    { allowFailure: true }
  );
  if (res.exitCode !== 0) {
    return [];
  }
  const verified = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const [refName, sha] = line.trim().split('\t');
    if (!refName || !sha || refName.endsWith('/HEAD')) {
      continue;
    }
    const parts = splitRemoteRef(refName, remotes);
    if (!parts) {
      continue;
    }
    const live = remoteHeadSha(repoDir, parts.remote, parts.branch);
    if (live.ok && live.sha === sha) {
      verified.push(`${parts.remote}/${parts.branch}`);
    }
  }
  return verified;
}

function findSquashMergeEvidence(branch, tip, options) {
  const forkOwner = options.forkOwner?.toLowerCase() ?? null;
  const forkName = options.forkName?.toLowerCase() ?? null;
  if (!forkOwner || !forkName) {
    return null;
  }
  return (
    (options.mergedPrs ?? []).find(
      (pr) =>
        pr.branch === branch &&
        pr.headSha &&
        pr.headSha === tip &&
        pr.headOwner?.toLowerCase() === forkOwner &&
        pr.headRepo?.toLowerCase() === forkName
    ) ?? null
  );
}

/**
 * Prune local branches whose work is provably safe elsewhere.
 *
 * A branch is deletable only with evidence, in this order:
 *   merged-ancestor   its tip is an ancestor of the verified base ref
 *   squash-merged-pr  a merged upstream PR from this exact fork and branch has
 *                     the branch's current tip as its head (squash or rebase merge)
 *   remote-backup     its tip is on a branch that still exists on the remote
 *   discard-unmerged  explicit --discard-unmerged for one named --branch
 * Branches checked out in any linked worktree, kept as active tasks, or in a
 * repository with an operation in progress are never deleted. --force only
 * allows switching away from the current branch; it never overrides evidence.
 * Dry run (default) writes nothing.
 */
export function pruneRepoBranches(repoDir, options = {}) {
  const absRepo = path.resolve(repoDir);
  if (!isGitRepo(absRepo)) {
    throw new Error(`Not a git repository: ${absRepo}`);
  }

  const apply = Boolean(options.apply);
  const force = Boolean(options.force);
  const discardUnmerged = Boolean(options.discardUnmerged);
  const targetBranch = options.branch ? String(options.branch) : null;
  const keep = new Set((options.keep ?? []).map(String));

  if (discardUnmerged && !targetBranch) {
    throw new Error('--discard-unmerged requires --branch <name> so exactly one branch is named.');
  }

  const baseRef = resolveBaseRef(absRepo, options.base);
  const baseShort = baseRef.includes('/') ? baseRef.split('/').slice(1).join('/') : baseRef;
  const protectedBranches = new Set(['main', 'master', baseRef, baseShort]);

  const currentBranch = getCurrentBranch(absRepo);
  const allBranches = listLocalBranches(absRepo);

  if (targetBranch && !allBranches.includes(targetBranch)) {
    throw new Error(`Branch "${targetBranch}" does not exist in ${absRepo}.`);
  }

  const busyOperation = detectBusyOperation(absRepo);
  const baseFreshness = verifyBaseFreshness(absRepo, baseRef, { refresh: apply && !busyOperation });
  const worktrees = listWorktrees(absRepo);
  const otherWorktreeByBranch = new Map();
  for (const wt of worktrees) {
    if (wt.branch && !samePath(wt.path, absRepo)) {
      otherWorktreeByBranch.set(wt.branch, wt);
    }
  }

  const mergedBranches = [];
  for (const branch of allBranches) {
    if (!protectedBranches.has(branch) && isBranchMergedInto(absRepo, branch, baseRef)) {
      mergedBranches.push(branch);
    }
  }
  const mergedSet = new Set(mergedBranches);

  const candidatesToInspect = targetBranch
    ? [targetBranch]
    : allBranches.filter((b) => !protectedBranches.has(b));

  const decisions = [];
  const refused = [];

  const refuse = (branch, reason, extra = {}) => {
    const merged = mergedSet.has(branch);
    const entry = { branch, reason, merged, ...extra };
    refused.push(entry);
    decisions.push({ branch, action: 'refuse', reason, ...extra });
  };

  for (const branch of candidatesToInspect) {
    if (protectedBranches.has(branch)) {
      refused.push({ branch, reason: 'protected-base', merged: true });
      decisions.push({ branch, action: 'refuse', reason: 'protected-base' });
      continue;
    }

    const isCurrent = branch === currentBranch;
    const isMerged = mergedSet.has(branch);
    const tip = getBranchTip(absRepo, branch);

    if (keep.has(branch)) {
      refuse(branch, 'kept-active-task');
      continue;
    }
    if (busyOperation) {
      refuse(branch, 'repo-busy', { operation: busyOperation });
      continue;
    }
    if (apply && baseFreshness.fresh === false) {
      refuse(branch, 'base-not-fresh', { detail: baseFreshness.error ?? 'base ref does not match the remote' });
      continue;
    }
    const wt = otherWorktreeByBranch.get(branch);
    if (wt) {
      refuse(branch, wt.prunable ? 'worktree-prunable' : 'checked-out-in-worktree', {
        worktree: wt.path,
        locked: wt.locked
      });
      continue;
    }
    if (isCurrent && !force) {
      refuse(branch, 'current-branch');
      continue;
    }
    if (!tip) {
      refuse(branch, 'unresolvable-tip');
      continue;
    }

    let evidence = null;
    let detail = {};
    if (isMerged) {
      evidence = 'merged-ancestor';
    } else {
      const pr = findSquashMergeEvidence(branch, tip, options);
      if (pr) {
        evidence = 'squash-merged-pr';
        detail = { pr: pr.number, prUrl: pr.url ?? null };
      } else {
        const backups = findVerifiedRemoteBackups(absRepo, tip);
        if (backups.length > 0) {
          evidence = 'remote-backup';
          detail = { backups };
        } else if (discardUnmerged && branch === targetBranch) {
          evidence = 'discard-unmerged';
        }
      }
    }

    if (!evidence) {
      refuse(branch, 'unique-commits', { uniqueCommits: countUniqueCommits(absRepo, tip, baseRef), tip });
      continue;
    }

    let switchTo = null;
    if (isCurrent) {
      switchTo = [baseShort, 'main', 'master'].find(
        (candidate) =>
          candidate !== branch && allBranches.includes(candidate) && !otherWorktreeByBranch.has(candidate)
      );
      if (!switchTo || isWorktreeDirty(absRepo)) {
        refuse(branch, 'current-branch-dirty-or-no-base');
        continue;
      }
    }

    decisions.push({ branch, action: 'delete', evidence, tip, switchTo, ...detail });
  }

  const wouldDelete = [];
  const deleted = [];
  const recovery = {};
  let switchedToBase = null;

  for (const decision of decisions) {
    if (decision.action !== 'delete') {
      continue;
    }
    if (!apply) {
      wouldDelete.push(decision.branch);
      continue;
    }

    try {
      if (getBranchTip(absRepo, decision.branch) !== decision.tip) {
        throw new Error('branch moved since it was inspected');
      }
      if (decision.switchTo) {
        runGit(absRepo, ['checkout', decision.switchTo]);
        switchedToBase = decision.switchTo;
      }
      runGit(absRepo, ['branch', '-D', decision.branch]);
      deleted.push(decision.branch);
      recovery[decision.branch] = decision.tip;
    } catch (err) {
      refused.push({ branch: decision.branch, reason: 'git-error', merged: mergedSet.has(decision.branch), detail: err.message });
    }
  }

  return {
    repoDir: absRepo,
    dryRun: !apply,
    force,
    baseRef,
    baseFreshness,
    busyOperation,
    currentBranch,
    switchedToBase,
    mergedBranches,
    wouldDelete,
    deleted,
    // Restore a deleted branch with: git branch <name> <sha>
    recovery,
    refused,
    decisions,
    blockedTarget: Boolean(targetBranch && refused.length > 0)
  };
}
