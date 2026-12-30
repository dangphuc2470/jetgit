import { Commit, FileChange, LOG_FORMAT, SEP } from '../gitTypes';
import { LRUCache } from '../../cache';
import { parseNameStatus } from '../gitParsers';

export interface CommitExecContext {
  cwd: string;
  commitCache: LRUCache<string, Commit>;
  exec(args: string[], maxBuffer?: number, retries?: number): Promise<string>;
  stageFiles(paths: string[]): Promise<void>;
  push(): Promise<string>;
}

export function parseRefs(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw.split(', ').map(r => {
    r = r.trim();
    r = r.replace(/^HEAD -> /, '');
    r = r.replace(/^refs\/heads\//, '');
    r = r.replace(/^(?:tag: )?refs\/tags\//, 'tag: ');
    r = r.replace(/^refs\/remotes\//, '');
    return r;
  });
}

/** Tells from the ref names of a commit, as git prints them, whether it is checked out. */
function pointsToHead(raw: string): boolean {
  return raw.split(', ').some(r => /^HEAD( -> |$)/.test(r.trim()));
}

/** Checks that a ref exists, fetching a remote branch that is known but not fetched yet. */
async function ensureRef(ctx: CommitExecContext, ref: string): Promise<boolean> {
  const exists = () => ctx.exec(['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false);
  if (await exists()) return true;
  const slashIdx = ref.indexOf('/');
  if (slashIdx === -1) return false;
  const remote = ref.slice(0, slashIdx);
  const branch = ref.slice(slashIdx + 1);
  try {
    await ctx.exec(['fetch', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
  } catch {
    return false;
  }
  return exists();
}

export async function getLog(
  ctx: CommitExecContext,
  options: {
    maxCount?: number;
    skip?: number;
    branch?: string;
    author?: string;
    after?: string;
    before?: string;
    path?: string;
    all?: boolean;
    query?: string;
    order?: 'date' | 'topo';
    firstParent?: boolean;
    noMerges?: boolean;
  } = {}
): Promise<Commit[]> {
  const args = ['log', `--format=${LOG_FORMAT}`];
  if (options.order === 'topo') {
    args.push('--topo-order');
  } else {
    args.push('--date-order');
  }
  if (options.firstParent) {
    args.push('--first-parent');
  }
  if (options.noMerges) {
    args.push('--no-merges');
  }

  // JetBrains IntelliJ Git standard:
  // Instead of '--all' (which exposes internal refs/stash and refs/notes as dangling commits),
  // query HEAD, --branches, --remotes, and --tags explicitly.
  const LOG_ALL = ['HEAD', '--branches', '--remotes', '--tags'];

  if (options.all === true || (!options.branch && options.all !== false)) {
    args.push(...LOG_ALL);
  }
  args.push('--decorate=full');

  if (options.maxCount) args.push(`-n${options.maxCount}`);
  if (options.skip) args.push(`--skip=${options.skip}`);
  if (options.author) args.push(`--author=${options.author}`);
  if (options.after) args.push(`--after=${options.after}`);
  if (options.before) args.push(`--before=${options.before}`);
  if (options.query) {
    args.push(`--grep=${options.query}`);
    args.push('-i');
  }
  if (options.branch) {
    const range = options.branch.split(/\.{2,3}/);
    const found = await Promise.all(range.map(ref => ensureRef(ctx, ref || 'HEAD')));
    const missing = range.filter((_, i) => !found[i]);
    if (range.length > 1 && missing.length > 0) {
      throw new Error(`Unknown branch or commit: ${missing.join(', ')}`);
    }
    if (missing.length === 0) {
      args.push(options.branch);
    } else if (!args.includes('--branches')) {
      args.push(...LOG_ALL);
    }
  }
  if (options.path) {
    args.push('--');
    args.push(options.path);
  }

  const output = await ctx.exec(args).catch(async err => {
    const hasCommit = await ctx.exec(['rev-parse', '--verify', '--quiet', 'HEAD']).then(() => true, () => false);
    if (hasCommit) throw err;
    // The current branch has no commit yet; other branches may have some
    const others = args.filter(a => a !== 'HEAD');
    return others.length < args.length ? ctx.exec(others) : '';
  });
  const commits: Commit[] = [];

  for (const chunk of output.split('\0')) {
    if (!chunk.trim()) continue;
    const parts = chunk.split(SEP);
    if (parts.length < 9) continue;

    const commit: Commit = {
      hash: parts[0].trim(),
      abbreviatedHash: parts[1],
      parents: parts[2] ? parts[2].split(' ').filter(Boolean) : [],
      author: parts[3],
      authorEmail: parts[4],
      authorDate: parts[5],
      subject: parts[6],
      body: parts[7],
      refs: parts[8] ? parseRefs(parts[8]) : [],
      isHead: pointsToHead(parts[8]),
    };
    ctx.commitCache.set(commit.hash, commit);
    commits.push(commit);
  }

  if (options.query && /^[0-9a-f]{4,40}$/i.test(options.query.trim())) {
    try {
      const hashOut = await ctx.exec(['log', '-n1', `--format=${LOG_FORMAT}`, '--decorate=full', options.query.trim()]);
      for (const chunk of hashOut.split('\0')) {
        if (!chunk.trim()) continue;
        const parts = chunk.split(SEP);
        if (parts.length >= 9) {
          const hashCommit: Commit = {
            hash: parts[0].trim(),
            abbreviatedHash: parts[1],
            parents: parts[2] ? parts[2].split(' ').filter(Boolean) : [],
            author: parts[3],
            authorEmail: parts[4],
            authorDate: parts[5],
            subject: parts[6],
            body: parts[7],
            refs: parts[8] ? parseRefs(parts[8]) : [],
            isHead: pointsToHead(parts[8]),
          };
          ctx.commitCache.set(hashCommit.hash, hashCommit);
          if (!commits.some(c => c.hash === hashCommit.hash)) {
            commits.unshift(hashCommit);
          }
        }
      }
    } catch {}
  }

  return commits;
}

/** Files changed by a commit. A merge is compared with its first parent: what it brought in. */
export async function getCommitFiles(ctx: Pick<CommitExecContext, 'exec'>, hash: string): Promise<FileChange[]> {
  return parseNameStatus(await ctx.exec([
    '-c', 'log.showRoot=true', 'show', '--first-parent', '-m', '--no-show-signature', '--format=', '--name-status', '-M', '-z', hash,
  ]));
}

export async function getCommitBranches(ctx: CommitExecContext, hash: string): Promise<string[]> {
  try {
    const output = await ctx.exec(['branch', '-a', '--contains', hash]);
    const result: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of output.split('\n')) {
      let line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('* ') || line.startsWith('+ ')) {
        line = line.slice(2).trim();
      }
      if (line.includes(' -> ') || line.startsWith('(HEAD detached')) {
        continue;
      }
      if (line.startsWith('remotes/')) {
        line = line.slice('remotes/'.length);
      }
      if (line && !seen.has(line)) {
        seen.add(line);
        result.push(line);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export async function getAuthorRecentCommitMessages(ctx: CommitExecContext, count = 10): Promise<string[]> {
  try {
    let author = '';
    try {
      author = (await ctx.exec(['config', 'user.email'])).trim();
    } catch {}
    if (!author) {
      try {
        author = (await ctx.exec(['config', 'user.name'])).trim();
      } catch {}
    }

    const isMergeOrMr = (msg: string) => {
      const lower = msg.toLowerCase().trim();
      return (
        lower.startsWith('merge ') ||
        lower.startsWith('merge branch') ||
        lower.startsWith('merge remote-tracking') ||
        lower.startsWith('revert ') ||
        lower.startsWith('resolve conflict') ||
        lower.includes('merge request') ||
        lower.includes('pull request') ||
        lower.startsWith('see merge request') ||
        /^mr\s*!/i.test(lower) ||
        /^pr\s*#/i.test(lower)
      );
    };

    const args = ['log', '-n', '50', '--no-merges', '--pretty=%s'];
    if (author) {
      args.push(`--author=${author}`);
    }

    let out = '';
    try {
      out = await ctx.exec(args);
    } catch {
      out = await ctx.exec(['log', '-n', '30', '--no-merges', '--pretty=%s']);
    }

    const cleanList = out
      .split('\n')
      .map(s => s.trim())
      .filter(s => Boolean(s) && !isMergeOrMr(s));

    if (cleanList.length > 0) {
      return cleanList.slice(0, count);
    }

    const fallbackOut = await ctx.exec(['log', '-n', '30', '--no-merges', '--pretty=%s']);
    return fallbackOut
      .split('\n')
      .map(s => s.trim())
      .filter(s => Boolean(s) && !isMergeOrMr(s))
      .slice(0, count);
  } catch {
    return [];
  }
}

export async function getStashes(ctx: CommitExecContext): Promise<{ index: string; message: string; date: string }[]> {
  try {
    const out = await ctx.exec(['stash', 'list', '--format=%gd\x1e%gs\x1e%cr']);
    const list: { index: string; message: string; date: string }[] = [];
    for (const line of out.split('\n')) {
      if (!line.trim()) continue;
      const [index, message, date] = line.split('\x1e');
      list.push({ index: index?.trim(), message: message?.trim(), date: date?.trim() });
    }
    return list;
  } catch {
    return [];
  }
}

export async function commitFiles(
  ctx: CommitExecContext,
  message: string,
  filesToStage?: string[],
  amend = false
): Promise<void> {
  if (filesToStage && filesToStage.length > 0) {
    await ctx.stageFiles(filesToStage);
  }
  const args = ['commit'];
  if (amend) args.push('--amend');
  args.push('-m', message);
  await ctx.exec(args);
}
