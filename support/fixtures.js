import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../src/git.js';

// Fixtures use only local bare repositories as "remotes" and mocked gh output.
// Nothing here contacts GitHub or any network host.

export function git(dir, args) {
  return runGit(dir, args).stdout.trim();
}

export function commitFile(dir, fileName, content, message) {
  fs.writeFileSync(path.join(dir, fileName), content, 'utf8');
  git(dir, ['add', fileName]);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

export function makeBranch(cloneDir, name, files = 1, from = 'main') {
  git(cloneDir, ['checkout', '-b', name, from]);
  let tip = null;
  for (let i = 0; i < files; i += 1) {
    tip = commitFile(cloneDir, `${name}-${i}.txt`, `${name} ${i}\n`, `${name} commit ${i}`);
  }
  git(cloneDir, ['checkout', 'main']);
  return tip;
}

export function createRemoteWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forksync-safety-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const upstreamGit = path.join(root, 'upstream.git');
  const originGit = path.join(root, 'origin.git');
  git(root, ['init', '--bare', '-b', 'main', upstreamGit]);
  git(root, ['init', '--bare', '-b', 'main', originGit]);

  const projectsDir = path.join(root, 'projects');
  const cloneDir = path.join(projectsDir, 'widget');
  fs.mkdirSync(cloneDir, { recursive: true });
  git(cloneDir, ['init', '-b', 'main']);
  git(cloneDir, ['config', 'user.email', 'test@example.com']);
  git(cloneDir, ['config', 'user.name', 'Test User']);
  git(cloneDir, ['remote', 'add', 'origin', originGit]);
  git(cloneDir, ['remote', 'add', 'upstream', upstreamGit]);
  // Parsed for identity checks only. It is never fetched or contacted.
  git(cloneDir, ['remote', 'add', 'github', 'https://github.com/epbal/widget.git']);

  commitFile(cloneDir, 'README.md', '# Widget\n', 'Initial commit');
  git(cloneDir, ['push', 'upstream', 'main']);
  git(cloneDir, ['push', 'origin', 'main']);
  git(cloneDir, ['fetch', 'upstream']);
  git(cloneDir, ['fetch', 'origin']);

  return { root, projectsDir, cloneDir, upstreamGit, originGit };
}

/** Advance upstream main from a throwaway clone (simulates other people's merges). */
export function advanceUpstream(ws, fileName, content, message) {
  const seed = path.join(ws.root, `seed-${Math.random().toString(16).slice(2)}`);
  git(ws.root, ['clone', ws.upstreamGit, seed]);
  git(seed, ['config', 'user.email', 'test@example.com']);
  git(seed, ['config', 'user.name', 'Test User']);
  const sha = commitFile(seed, fileName, content, message);
  git(seed, ['push', 'origin', 'main']);
  return sha;
}

export function snapshotGitDir(repoDir) {
  const gitDir = path.join(repoDir, '.git');
  const rows = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const stat = fs.statSync(full);
        rows.push(`${path.relative(gitDir, full)}|${stat.size}|${stat.mtimeMs}`);
      }
    }
  };
  walk(gitDir);
  return rows.sort();
}

export function recordingRunner(handler) {
  const calls = [];
  const runner = async (args, options) => {
    calls.push(args);
    return handler(args, options, calls);
  };
  runner.calls = calls;
  return runner;
}

export function ghFork({
  name = 'widget',
  owner = 'epbal',
  parentOwner = 'upstream-org',
  branch = 'main',
  parentBranch = 'main',
  archived = false,
  extra = {}
} = {}) {
  return {
    name,
    nameWithOwner: `${owner}/${name}`,
    owner: { login: owner },
    url: `https://github.com/${owner}/${name}`,
    defaultBranchRef: { name: branch },
    isArchived: archived,
    parent: {
      name,
      nameWithOwner: `${parentOwner}/${name}`,
      owner: { login: parentOwner },
      defaultBranchRef: { name: parentBranch }
    },
    ...extra
  };
}
