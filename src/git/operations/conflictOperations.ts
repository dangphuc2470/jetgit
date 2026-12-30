import * as fs from 'fs';
import * as path from 'path';
import { ConflictInfo } from '../gitTypes';
import { gitDirOf, operationInProgress } from '../gitProcess';

export interface GitExecContext {
  cwd: string;
  exec(args: string[], maxBuffer?: number, retries?: number): Promise<string>;
  getStatus(): Promise<any[]>;
  getCurrentBranch(): Promise<string>;
  stageFiles(paths: string[]): Promise<void>;
  getMergeMessage(): Promise<string>;
}

export async function getUnmergedFiles(ctx: GitExecContext): Promise<string[]> {
  const output = await ctx.exec(['diff', '--name-only', '--diff-filter=U', '-z']);
  return [...new Set(output.split('\0').filter(Boolean))];
}

/**
 * Index stages (git's "ours" and "theirs") from the user's point of view. A rebase replays the
 * user's commits onto the other branch, so there git's "theirs" is what the user calls "yours".
 */
export function conflictStages(cwd: string): { yours: 2 | 3; theirs: 2 | 3 } {
  return operationInProgress(cwd) === 'rebase' ? { yours: 3, theirs: 2 } : { yours: 2, theirs: 3 };
}

/**
 * The commit that one side of a conflict comes from, and the name of the file there.
 * Undefined when no commit has that content, as after a squash merge.
 */
export async function conflictSource(
  ctx: Pick<GitExecContext, 'exec'>,
  filePath: string,
  stage: 2 | 3,
): Promise<{ rev: string; path: string } | undefined> {
  const read = (...args: string[]) => ctx.exec(args).then(out => out.trim(), () => '');
  const blob = await read('rev-parse', '--verify', '-q', `:${stage}:${filePath}`);
  if (!blob) return undefined;
  const revs = stage === 2
    ? ['HEAD']
    : ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD^', 'stash@{0}'];
  const commits: string[] = [];
  for (const name of revs) {
    const rev = await read('rev-parse', '--verify', '-q', `${name}^{commit}`);
    if (!rev) continue;
    if (await read('rev-parse', '--verify', '-q', `${rev}:${filePath}`) === blob) return { rev, path: filePath };
    commits.push(rev);
  }
  // The other side may have the file under its old name
  for (const rev of commits) {
    const files = await read('ls-tree', '-r', '-z', '--full-tree', rev);
    const entry = files.split('\0').find(e => e.split(/\s/, 3)[2] === blob);
    if (entry) return { rev, path: entry.slice(entry.indexOf('\t') + 1) };
  }
  return undefined;
}

export async function getConflictInfo(ctx: GitExecContext): Promise<ConflictInfo> {
  const gitDir = gitDirOf(ctx.cwd);
  const operation = operationInProgress(ctx.cwd);
  const isMerging = operation === 'merge';
  const isRebasing = operation === 'rebase';

  let yoursBranch = '';
  try {
    yoursBranch = await ctx.getCurrentBranch();
  } catch {}
  if (!yoursBranch) yoursBranch = 'HEAD';

  let theirsBranch = '';
  if (isMerging) {
    try {
      const mergeMsg = await ctx.getMergeMessage();
      const m = mergeMsg.match(/Merge branch '([^']+)'/) || mergeMsg.match(/Merge commit '([^']+)'/);
      if (m) {
        theirsBranch = m[1];
      } else {
        const mergeHead = fs.readFileSync(path.join(gitDir, 'MERGE_HEAD'), 'utf8').trim();
        theirsBranch = mergeHead.slice(0, 7);
      }
    } catch {}
  } else if (isRebasing) {
    const read = (name: string) => {
      for (const folder of ['rebase-merge', 'rebase-apply']) {
        try {
          return fs.readFileSync(path.join(gitDir, folder, name), 'utf8').trim();
        } catch {}
      }
      return '';
    };
    yoursBranch = read('head-name').replace('refs/heads/', '') || yoursBranch;
    const onto = read('onto');
    if (onto) {
      const names = await ctx.exec(['for-each-ref', `--points-at=${onto}`, '--format=%(refname:lstrip=2)', 'refs/heads', 'refs/remotes']).catch(() => '');
      theirsBranch = names.split('\n').find(n => n && n !== yoursBranch) || onto.slice(0, 7);
    }
  }
  if (!theirsBranch) theirsBranch = 'Theirs';

  const statusEntries = await ctx.getStatus();
  const conflictCodes = new Set(['UU', 'UD', 'DU', 'AA', 'DD', 'AU', 'UA']);
  const conflictEntries = statusEntries.filter(
    e => conflictCodes.has(`${e.x}${e.y}`) || e.x === 'U' || e.y === 'U'
  );

  const conflicts = conflictEntries.map(e => {
    let yours = 'Modified';
    let theirs = 'Modified';
    const code = `${e.x}${e.y}`;
    if (code === 'UD') {
      yours = 'Modified';
      theirs = 'Deleted';
    } else if (code === 'DU') {
      yours = 'Deleted';
      theirs = 'Modified';
    } else if (code === 'AA') {
      yours = 'Added';
      theirs = 'Added';
    } else if (code === 'DD') {
      yours = 'Deleted';
      theirs = 'Deleted';
    } else if (code === 'AU') {
      yours = 'Added';
      theirs = 'Modified';
    } else if (code === 'UA') {
      yours = 'Modified';
      theirs = 'Added';
    }
    if (isRebasing) [yours, theirs] = [theirs, yours];
    return {
      path: e.path,
      name: path.basename(e.path),
      dir: path.dirname(e.path) === '.' ? '' : path.dirname(e.path),
      yours,
      theirs,
      hasBothModified: yours === 'Modified' && theirs === 'Modified',
    };
  });

  return {
    hasConflicts: conflicts.length > 0,
    isMerging,
    isRebasing: operation !== null && !isMerging,
    operation,
    yoursBranch,
    theirsBranch,
    conflicts,
  };
}

export async function acceptYours(ctx: GitExecContext, filePath: string): Promise<void> {
  return acceptStage(ctx, filePath, conflictStages(ctx.cwd).yours);
}

export async function acceptTheirs(ctx: GitExecContext, filePath: string): Promise<void> {
  return acceptStage(ctx, filePath, conflictStages(ctx.cwd).theirs);
}

async function acceptStage(ctx: GitExecContext, filePath: string, stage: 2 | 3): Promise<void> {
  // "<mode> <hash> <stage>\t<path>" for every side that has the file
  const sides = await ctx.exec(['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', filePath]);
  if (sides.split('\0').some(l => l.split('\t')[0].endsWith(` ${stage}`))) {
    await ctx.exec(['--literal-pathspecs', 'checkout', stage === 2 ? '--ours' : '--theirs', '--', filePath]);
    await ctx.stageFiles([filePath]);
  } else {
    // That side deleted or renamed the file away
    await ctx.exec(['--literal-pathspecs', 'rm', '-f', '--', filePath]).catch(() =>
      ctx.exec(['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '--', filePath])
    );
  }
}

export async function abortMerge(ctx: GitExecContext): Promise<void> {
  await ctx.exec([operationInProgress(ctx.cwd) ?? 'merge', '--abort']);
}

export async function getMergeMessage(cwd: string): Promise<string> {
  try {
    const mergeMsgPath = path.join(gitDirOf(cwd), 'MERGE_MSG');
    if (fs.existsSync(mergeMsgPath)) {
      // Git lists the conflicted files as comments, which `commit -m` would keep in the message
      return fs.readFileSync(mergeMsgPath, 'utf8').replace(/^(\S+) Conflicts:\n(?:\1\t.*(?:\n|$))+/m, '').trim();
    }
  } catch {}
  return '';
}
