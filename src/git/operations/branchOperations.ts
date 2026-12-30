import * as path from 'path';
import { BranchInfo, TagInfo, PushInfo } from '../gitTypes';
import { getCommitFiles } from './commitOperations';

export interface BranchExecContext {
  cwd: string;
  exec(args: string[], maxBuffer?: number, retries?: number, timeout?: number, signal?: AbortSignal): Promise<string>;
  getCurrentBranch(): Promise<string>;
  getRepoRoot(): Promise<string>;
  getRemotes(): Promise<string[]>;
  getDefaultRemote(branch?: string): Promise<string>;
}

export async function getBranches(ctx: BranchExecContext): Promise<BranchInfo[]> {
  const localOutput = await ctx.exec([
    'branch', '--format',
    // Not `:short`, which turns into heads/name when a tag has the same name
    '%(HEAD)%(refname:lstrip=2)\t%(objectname:short)\t%(upstream:lstrip=2)\t%(upstream:track,nobracket)',
  ]);
  const remoteOutput = await ctx.exec([
    'branch', '-r', '--format',
    '%(refname:lstrip=2)\t%(objectname:short)',
  ]);

  const branches: BranchInfo[] = [];

  for (const line of localOutput.split('\n')) {
    if (!line.trim()) continue;
    const current = line[0] === '*';
    const rest = line.slice(1);
    const [name, hash, upstream, track] = rest.split('\t');
    let ahead = 0;
    let behind = 0;
    if (track) {
      const aheadMatch = track.match(/ahead (\d+)/);
      if (aheadMatch) ahead = parseInt(aheadMatch[1], 10);
      const behindMatch = track.match(/behind (\d+)/);
      if (behindMatch) behind = parseInt(behindMatch[1], 10);
    }
    const trimmedName = name.trim();
    if (trimmedName.startsWith('(') || trimmedName.startsWith('HEAD detached')) {
      continue;
    }
    branches.push({
      name: trimmedName,
      current,
      remote: undefined,
      upstream: upstream || undefined,
      hash: hash.trim(),
      ahead: ahead || undefined,
      behind: behind || undefined,
    });
  }

  for (const line of remoteOutput.split('\n')) {
    if (!line.trim()) continue;
    if (line.includes(' -> ')) continue;
    const [name, hash] = line.split('\t');
    const trimmedName = name.trim();
    if (!trimmedName.includes('/') || trimmedName.endsWith('/HEAD')) {
      continue;
    }
    const slashIdx = trimmedName.indexOf('/');
    const remoteName = slashIdx !== -1 ? trimmedName.slice(0, slashIdx) : 'origin';
    branches.push({
      name: trimmedName,
      current: false,
      remote: remoteName,
      upstream: undefined,
      hash: hash.trim(),
    });
  }

  return branches;
}

export async function getTags(ctx: BranchExecContext): Promise<TagInfo[]> {
  const output = await ctx.exec([
    'tag', '-l', '--format', '%(refname:short)\t%(objectname:short)',
  ]);
  const tags: TagInfo[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const [name, hash] = line.split('\t');
    tags.push({ name, hash });
  }
  return tags;
}

export async function getCurrentBranch(ctx: BranchExecContext): Promise<string> {
  const ref = await ctx.exec(['symbolic-ref', '--quiet', 'HEAD']).catch(() => '');
  if (!ref.trim()) {
    try {
      const desc = await ctx.exec(['describe', '--tags', '--exact-match', 'HEAD']);
      return `HEAD (detached at ${desc.trim()})`;
    } catch {
      const hash = await ctx.exec(['rev-parse', '--short', 'HEAD']);
      return `HEAD (detached at ${hash.trim()})`;
    }
  }
  return ref.trim().replace(/^refs\/heads\//, '');
}

const isDetached = (branch: string) => branch === 'HEAD' || branch.startsWith('HEAD (detached');

/** The remote and branch that `branch` is pushed to: its upstream if it has one. */
export async function getPushTarget(ctx: BranchExecContext, branch: string): Promise<{ remote: string; branch: string }> {
  const remote = await getDefaultRemote(ctx, branch);
  const config = (key: string) => ctx.exec(['config', `branch.${branch}.${key}`]).then(v => v.trim(), () => '');
  const merge = (await config('remote')) === remote ? await config('merge') : '';
  return { remote, branch: merge.replace(/^refs\/heads\//, '') || branch };
}

export interface CheckoutOptions {
  name?: string;
  force?: boolean;
}

export async function checkout(
  ctx: BranchExecContext,
  ref: string,
  options?: CheckoutOptions
): Promise<void> {
  const force = options?.force === true;
  let isRemoteBranch = false;
  let targetRemote = '';
  let localBranchName = options?.name || '';

  try {
    const remotes = await ctx.getRemotes();
    for (const remote of remotes) {
      if (ref.startsWith(remote + '/')) {
        isRemoteBranch = true;
        targetRemote = remote;
        if (!localBranchName) {
          localBranchName = ref.slice(remote.length + 1);
        }
        break;
      }
    }
  } catch {}

  if (isRemoteBranch && targetRemote && localBranchName) {

    const branchCheck = await ctx.exec(['branch', '--list', localBranchName]);
    const branchExists = !!branchCheck.trim();

    if (force) {
      await ctx.exec(['checkout', '-B', localBranchName, ref]);
      await ctx.exec(['branch', '--set-upstream-to', ref, localBranchName]).catch(() => {});
      return;
    }

    if (branchExists) {
      await ctx.exec(['checkout', localBranchName]);
      const upstream = await ctx.exec(['rev-parse', '--abbrev-ref', `${localBranchName}@{upstream}`]).catch(() => '');
      if (!upstream.trim()) {
        await ctx.exec(['branch', '--set-upstream-to', ref, localBranchName]).catch(() => {});
      }
    } else {
      await ctx.exec(['checkout', '-b', localBranchName, '--track', ref]);
    }
    return;
  }

  if (force && localBranchName) {
    await ctx.exec(['checkout', '-B', localBranchName, ref]);
    return;
  }

  await ctx.exec(['checkout', ref]);
}

export async function createBranch(
  ctx: BranchExecContext,
  name: string,
  startPoint?: string,
  checkout = true,
  force = false
): Promise<void> {
  if (checkout) {
    const args = ['checkout', force ? '-B' : '-b', name];
    if (startPoint) args.push(startPoint);
    await ctx.exec(args);
  } else {
    const args = ['branch'];
    if (force) args.push('-f');
    args.push(name);
    if (startPoint) args.push(startPoint);
    await ctx.exec(args);
  }
}

export async function getRemotes(ctx: BranchExecContext): Promise<string[]> {
  try {
    const out = await ctx.exec(['remote']);
    return out.split('\n').map(s => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export async function getDefaultRemote(ctx: BranchExecContext, branch?: string): Promise<string> {
  try {
    const curBranch = branch || await ctx.getCurrentBranch().catch(() => '');
    if (curBranch) {
      try {
        const r = await ctx.exec(['config', `branch.${curBranch}.remote`]);
        if (r.trim() && r.trim() !== '.') return r.trim(); // '.': tracks a local branch
      } catch {}
    }
    const remotes = await getRemotes(ctx);
    if (remotes.includes('origin')) return 'origin';
    if (remotes.length > 0) return remotes[0];
  } catch {}
  return 'origin';
}

export async function getRemoteUrl(ctx: BranchExecContext): Promise<string> {
  try {
    const remote = await getDefaultRemote(ctx);
    const out = await ctx.exec(['remote', 'get-url', remote]);
    return out.trim();
  } catch {
    return '';
  }
}

export async function pull(ctx: BranchExecContext, branch?: string, signal?: AbortSignal): Promise<string> {
  const curBranch = await ctx.getCurrentBranch();
  if (!branch || branch === curBranch) {
    // Git refuses to pull diverged branches until one of these is set; IntelliJ merges by default
    let isConfigured = false;
    for (const key of [`branch.${curBranch}.rebase`, 'pull.rebase', 'pull.ff']) {
      isConfigured ||= Boolean((await ctx.exec(['config', key]).catch(() => '')).trim());
    }
    return ctx.exec(isConfigured ? ['pull'] : ['pull', '--no-rebase'], undefined, undefined, undefined, signal);
  }

  try {
    const remote = await getDefaultRemote(ctx, branch);

    let targetBranch = branch;
    if (branch.startsWith(remote + '/')) {
      targetBranch = branch.slice(remote.length + 1);
    }

    const branchCheck = await ctx.exec(['branch', '--list', targetBranch], undefined, undefined, undefined, signal);
    if (branchCheck.trim()) {
      const out = await ctx.exec(['fetch', remote, `refs/heads/${(await getPushTarget(ctx, targetBranch)).branch}:refs/heads/${targetBranch}`], undefined, undefined, undefined, signal);
      return out || `Updated branch '${targetBranch}' successfully.`;
    } else {
      const out = await ctx.exec(['fetch', remote, targetBranch], undefined, undefined, undefined, signal);
      return out || `Fetched '${targetBranch}' successfully.`;
    }
  } catch (err: any) {
    if (err.message && (err.message.includes('non-fast-forward') || err.message.includes('rejected'))) {
      throw new Error(`Cannot fast-forward branch '${branch}' because local commits diverged. Please checkout '${branch}' to merge or rebase.`);
    }
    throw err;
  }
}

export async function getPushInfo(ctx: BranchExecContext, targetBranch?: string): Promise<PushInfo> {
  const branch = targetBranch || await ctx.getCurrentBranch();
  const detached = isDetached(branch);
  const currentBranch = detached ? 'HEAD' : branch;
  const target = detached
    ? {
        remote: await getDefaultRemote(ctx),
        branch: `detached-${(await ctx.exec(['rev-parse', '--short', 'HEAD'])).trim()}`,
      }
    : await getPushTarget(ctx, branch);
  const { remote, branch: remoteBranch } = target;
  const repoRoot = await ctx.getRepoRoot().catch(() => ctx.cwd);
  const repoName = path.basename(repoRoot);

  let isNew = true;
  try {
    await ctx.exec(['rev-parse', '--verify', `refs/remotes/${remote}/${remoteBranch}`]);
    isNew = false;
  } catch {
    isNew = true;
  }

  const source = await branchRef(ctx, currentBranch);
  let logArgs: string[] = [];
  if (!isNew) {
    logArgs = ['log', `refs/remotes/${remote}/${remoteBranch}..${source}`, '--format=%H%x00%h%x00%an%x00%ad%x00%s'];
  } else {
    logArgs = ['log', source, `--not`, `--remotes=${remote}`, '--format=%H%x00%h%x00%an%x00%ad%x00%s'];
  }

  let rawLog = '';
  try {
    rawLog = await ctx.exec(logArgs);
  } catch {
    try {
      rawLog = await ctx.exec(['log', '-n', '10', '--format=%H%x00%h%x00%an%x00%ad%x00%s']);
    } catch {}
  }

  const lines = rawLog.split('\n').filter(l => l.trim());
  const commits: PushInfo['commits'] = [];
  const fileMap = new Map<string, { status: string; path: string; name: string; dir: string }>();

  for (const line of lines) {
    const parts = line.split('\0');
    if (parts.length < 5) continue;
    const [hash, shortHash, author, date, message] = parts;

    let commitFiles: Array<{ status: string; path: string; name: string; dir: string }> = [];
    try {
      commitFiles = (await getCommitFiles(ctx, hash)).map(({ status, path: p }) => ({
        status,
        path: p,
        name: path.basename(p),
        dir: path.dirname(p) === '.' ? '' : path.dirname(p),
      }));
      for (const f of commitFiles) {
        if (!fileMap.has(f.path)) fileMap.set(f.path, f);
      }
    } catch {}

    commits.push({
      hash,
      shortHash,
      message,
      author,
      date,
      files: commitFiles,
    });
  }

  const totalFiles = Array.from(fileMap.values());
  const remotes = await getRemotes(ctx);

  return {
    currentBranch,
    remote,
    remoteBranch,
    remotes: remotes.length > 0 ? remotes : [remote],
    repoName,
    isNew,
    commits,
    totalFiles,
  };
}

/** The full name of a local branch, so that a tag with the same name is not meant instead. */
async function branchRef(ctx: BranchExecContext, name: string): Promise<string> {
  const ref = `refs/heads/${name}`;
  return ctx.exec(['show-ref', '--verify', '--quiet', ref]).then(() => ref, () => name);
}

export async function push(
  ctx: BranchExecContext,
  branch?: string,
  force = false,
  setUpstream = false,
  remoteName?: string,
  tags = false,
  targetBranch?: string,
  signal?: AbortSignal
): Promise<string> {
  const curBranch = branch || await ctx.getCurrentBranch();
  const remote = remoteName || await getDefaultRemote(ctx, curBranch);
  const args = ['push'];
  if (force) args.push('--force-with-lease');
  if (tags) args.push('--tags');

  const detached = isDetached(curBranch);
  const remoteBranch = targetBranch?.trim() || curBranch;
  if (detached && isDetached(remoteBranch)) {
    throw new Error('HEAD is detached. Choose the name of the remote branch to push to.');
  }
  const source = detached ? 'HEAD' : await branchRef(ctx, curBranch);
  const hasUpstream = await ctx
    .exec(['rev-parse', '--abbrev-ref', `${curBranch}@{u}`], undefined, undefined, undefined, signal)
    .then(out => Boolean(out.trim()), () => false);

  if (!detached && (setUpstream || !hasUpstream || remoteBranch !== curBranch)) args.push('-u');
  args.push(remote, `${source}:refs/heads/${remoteBranch}`);

  return ctx.exec(args, undefined, undefined, undefined, signal);
}
