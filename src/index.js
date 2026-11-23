import path from 'node:path';
import {
  defaultGhRunner,
  listForks,
  fetchCompareStatus,
  fetchLiveCompare,
  fetchForkIdentity,
  fetchMergedUpstreamPrs,
  syncForkWithUpstream
} from './gh.js';
import {
  parseGitHubSlug,
  scanLocalClones,
  cloneMatchesFork,
  inspectMappedClone,
  getBranchTip,
  getRepoRemotes,
  pruneRepoBranches
} from './git.js';

export const DEFAULT_PROJECTS_DIR = 'D:\\Codex\\Projects';

export {
  defaultGhRunner,
  listForks,
  fetchCompareStatus,
  fetchLiveCompare,
  fetchForkIdentity,
  fetchMergedUpstreamPrs,
  syncForkWithUpstream,
  parseGitHubSlug,
  scanLocalClones,
  cloneMatchesFork,
  inspectMappedClone,
  getBranchTip,
  getRepoRemotes,
  pruneRepoBranches
};

export async function auditForks(options = {}) {
  const owner = options.owner ?? '@me';
  const projectsDir = path.resolve(options.projectsDir ?? DEFAULT_PROJECTS_DIR);
  const runner = options.runner ?? defaultGhRunner;

  const forks = await listForks({ owner, runner, cwd: options.cwd });
  const localClones = scanLocalClones(projectsDir);

  const audited = [];
  for (const fork of forks) {
    const matchedClones = localClones
      .filter((clone) => cloneMatchesFork(clone, fork))
      .map((clone) => inspectMappedClone(clone, fork));

    const remoteCompare = await fetchCompareStatus(fork, { runner, cwd: options.cwd });
    const mergedPrs = await fetchMergedUpstreamPrs(fork, { owner, runner, cwd: options.cwd });

    const primaryClone = matchedClones[0] ?? null;
    const behind = remoteCompare?.behind ?? primaryClone?.behind ?? 0;
    const ahead = remoteCompare?.ahead ?? primaryClone?.ahead ?? 0;

    const mergedBranchMap = new Map();
    for (const pr of mergedPrs) {
      // A PR branch name alone is not proof that the local branch is safe to
      // delete: the local branch may have moved on after the PR was merged.
      let localTipMatchesPr = null;
      for (const clone of matchedClones) {
        const tip = getBranchTip(clone.path, pr.branch);
        if (tip && pr.headSha) {
          localTipMatchesPr = localTipMatchesPr === false ? false : tip === pr.headSha;
        }
      }
      mergedBranchMap.set(pr.branch, {
        branch: pr.branch,
        source: 'upstream-pr',
        prNumber: pr.number,
        title: pr.title,
        url: pr.url,
        localTipMatchesPr
      });
    }
    for (const clone of matchedClones) {
      for (const localBranch of clone.mergedLocalBranches) {
        const existing = mergedBranchMap.get(localBranch);
        if (existing) {
          existing.source = 'both';
          existing.localClonePath = clone.path;
        } else {
          mergedBranchMap.set(localBranch, {
            branch: localBranch,
            source: 'local-clone',
            prNumber: null,
            localClonePath: clone.path
          });
        }
      }
    }

    audited.push({
      name: fork.name,
      nameWithOwner: fork.nameWithOwner,
      defaultBranch: fork.defaultBranch,
      parent: fork.parent,
      behind,
      ahead,
      status: behind > 0 && ahead > 0 ? 'diverged' : behind > 0 ? 'behind' : ahead > 0 ? 'ahead' : 'up-to-date',
      statusSource: remoteCompare?.source ?? (primaryClone?.ahead !== null ? 'local-git' : 'unknown'),
      localClones: matchedClones,
      mergedUpstreamPrs: mergedPrs,
      mergedBranches: [...mergedBranchMap.values()]
    });
  }

  return {
    owner,
    projectsDir,
    totalForks: audited.length,
    mappedLocalCount: audited.filter((item) => item.localClones.length > 0).length,
    behindCount: audited.filter((item) => item.behind > 0).length,
    forks: audited
  };
}

const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function matchesRepoFilter(fork, repoFilter) {
  if (!repoFilter) {
    return true;
  }
  const needle = repoFilter.trim().toLowerCase();
  return fork.name.toLowerCase() === needle || fork.nameWithOwner.toLowerCase() === needle;
}

function sameSlug(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function baseResult(fork) {
  return {
    repo: fork.nameWithOwner,
    parent: fork.parent ? fork.parent.nameWithOwner : null,
    branch: fork.defaultBranch,
    behind: 0,
    ahead: 0,
    action: null,
    synced: false,
    verified: false,
    source: null
  };
}

/**
 * Report on, and optionally fast-forward, forks that are behind upstream.
 *
 * Dry run (default) only reads. Applying requires the exact intended fork and
 * upstream (`repo` and `upstream` as owner/name), a fresh GitHub compare taken
 * immediately before the change, and a fork with no unique commits. Anything
 * that cannot be verified is blocked rather than guessed.
 */
export async function syncForks(options = {}) {
  const owner = options.owner ?? '@me';
  const repoFilter = options.repo ?? null;
  const upstreamFilter = options.upstream ?? null;
  const apply = Boolean(options.apply);
  const runner = options.runner ?? defaultGhRunner;
  const projectsDir = options.projectsDir ? path.resolve(options.projectsDir) : null;

  if (apply) {
    if (!repoFilter || !SLUG_RE.test(repoFilter.trim())) {
      throw new Error('--apply requires --repo <owner>/<name> (exact fork, not a bare name).');
    }
    if (!upstreamFilter || !SLUG_RE.test(upstreamFilter.trim())) {
      throw new Error('--apply requires --upstream <owner>/<name> (the exact upstream you expect).');
    }
  }
  if (upstreamFilter && !SLUG_RE.test(upstreamFilter.trim())) {
    throw new Error('--upstream must be <owner>/<name>.');
  }

  const allForks = await listForks({ owner, runner, cwd: options.cwd });
  const selected = allForks.filter((fork) => matchesRepoFilter(fork, repoFilter));

  if (repoFilter && selected.length === 0) {
    throw new Error(`No matching fork found for --repo "${repoFilter}".`);
  }
  if (apply && selected.length !== 1) {
    throw new Error(`--repo "${repoFilter}" matched ${selected.length} forks; refusing to apply.`);
  }

  const localClones = projectsDir ? scanLocalClones(projectsDir) : [];
  const results = [];

  for (const fork of selected) {
    const result = baseResult(fork);
    results.push(result);

    if (!fork.parent) {
      result.action = 'skipped-no-parent';
      continue;
    }
    if (upstreamFilter && !sameSlug(fork.parent.nameWithOwner, upstreamFilter.trim())) {
      result.action = 'blocked-upstream-mismatch';
      result.reason = `expected upstream ${upstreamFilter.trim()} but GitHub reports ${fork.parent.nameWithOwner}`;
      continue;
    }
    if (fork.isArchived) {
      result.action = 'blocked-archived';
      result.reason = 'fork is archived';
      continue;
    }
    if (fork.defaultBranch !== fork.parent.defaultBranch) {
      result.action = 'blocked-default-branch-mismatch';
      result.reason = `fork default branch ${fork.defaultBranch} differs from upstream ${fork.parent.defaultBranch}`;
      continue;
    }

    let compare = null;
    try {
      compare = await fetchLiveCompare(fork, { runner, cwd: options.cwd });
    } catch (err) {
      if (apply) {
        result.action = 'blocked-unverified';
        result.reason = err.message;
        continue;
      }
    }

    if (compare) {
      result.behind = compare.behind;
      result.ahead = compare.ahead;
      result.verified = true;
      result.source = compare.source;
    } else {
      // Dry run only: show best-effort numbers, clearly marked unverified.
      const fallback = await fetchCompareStatus(fork, { runner, cwd: options.cwd });
      let behind = fallback?.behind ?? null;
      let ahead = fallback?.ahead ?? 0;
      result.source = fallback?.source ?? null;
      if (behind === null && localClones.length > 0) {
        const matched = localClones.find((clone) => cloneMatchesFork(clone, fork));
        if (matched) {
          const inspected = inspectMappedClone(matched, fork);
          behind = inspected.behind ?? 0;
          ahead = inspected.ahead ?? 0;
          result.source = 'local-git';
        }
      }
      result.behind = Math.max(0, behind ?? 0);
      result.ahead = ahead;
    }

    if (result.behind <= 0) {
      result.behind = 0;
      result.action = 'up-to-date';
      continue;
    }
    if (result.ahead > 0) {
      result.action = 'skipped-diverged';
      result.reason = `fork has ${result.ahead} commit(s) not in upstream; gh repo sync only fast-forwards`;
      continue;
    }
    if (!apply) {
      result.action = 'would-sync';
      continue;
    }

    // Re-verify immediately before changing anything.
    try {
      const fresh = await fetchLiveCompare(fork, { runner, cwd: options.cwd });
      if (fresh.behind <= 0 || fresh.ahead > 0) {
        result.action = 'blocked-state-changed';
        result.reason = `state changed before sync (behind=${fresh.behind}, ahead=${fresh.ahead})`;
        result.behind = fresh.behind;
        result.ahead = fresh.ahead;
        continue;
      }
      result.behind = fresh.behind;
    } catch (err) {
      result.action = 'blocked-unverified';
      result.reason = err.message;
      continue;
    }

    try {
      await syncForkWithUpstream(fork, { runner, cwd: options.cwd });
    } catch (err) {
      result.action = 'sync-failed';
      result.reason = err.message;
      continue;
    }
    result.synced = true;

    try {
      const after = await fetchLiveCompare(fork, { runner, cwd: options.cwd });
      result.action = after.behind === 0 ? 'synced' : 'synced-unverified';
      if (after.behind !== 0) {
        result.reason = `fork is still ${after.behind} commit(s) behind after sync`;
      }
    } catch (err) {
      result.action = 'synced-unverified';
      result.reason = err.message;
    }
  }

  const blocked = results.filter(
    (r) => r.action.startsWith('blocked') || r.action === 'sync-failed' || r.action === 'synced-unverified'
  );
  return {
    owner,
    dryRun: !apply,
    checkedCount: results.length,
    behindCount: results.filter((r) => r.behind > 0).length,
    syncedCount: results.filter((r) => r.synced).length,
    blockedCount: blocked.length,
    results
  };
}
