import * as fs from 'fs';
import * as path from 'path';
import type { StatusEntry } from '../gitTypes';
import type { RunGitOptions } from '../gitProcess';
import { parseStatus, type TextEncoding } from '../gitParsers';

export interface StagingExecContext {
  cwd: string;
  exec(args: string[], maxBuffer?: number, retries?: number): Promise<string>;
  run(args: string[], options?: RunGitOptions): Promise<string>;
  execBuffer(args: string[]): Promise<Buffer>;
  getStatus(): Promise<StatusEntry[]>;
}

/** Command lines are limited to about 32 000 characters on Windows. */
const MAX_PATHS_LENGTH = 20_000;

/** Runs `git <args> -- <paths>` in as many calls as needed. Paths are names, not patterns. */
async function execWithPaths(ctx: StagingExecContext, args: string[], paths: string[]): Promise<string> {
  let output = '';
  for (let i = 0; i < paths.length; ) {
    const chunk: string[] = [];
    for (let length = 0; i < paths.length && (chunk.length === 0 || length + paths[i].length < MAX_PATHS_LENGTH); i++) {
      chunk.push(paths[i]);
      length += paths[i].length + 3;
    }
    output += await ctx.exec(['--literal-pathspecs', ...args, '--', ...chunk]);
  }
  return output;
}

export async function getStatus(ctx: StagingExecContext): Promise<StatusEntry[]> {
  return parseStatus(await ctx.exec(['status', '--porcelain=v1', '-uall', '-z']));
}

export async function stageFiles(ctx: StagingExecContext, paths: string[]): Promise<void> {
  if (!paths || paths.length === 0) return;
  const existing: string[] = [];
  const missing: string[] = [];
  const folders: string[] = [];
  for (const p of paths) {
    const full = path.resolve(ctx.cwd, p);
    const relative = path.isAbsolute(p) ? path.relative(ctx.cwd, p) : p;
    try {
      // lstat: a link whose target is missing is still a file to commit
      const isFolder = fs.lstatSync(full).isDirectory() && !fs.existsSync(path.join(full, '.git'));
      (isFolder ? folders : existing).push(relative);
    } catch {
      missing.push(relative);
    }
  }
  // Removals first, so that a file replaced by a folder does not collide with it
  if (missing.length > 0) {
    await ctx.run(['update-index', '--remove', '--ignore-skip-worktree-entries', '-z', '--stdin'], { input: missing.join('\0') + '\0' });
  }
  if (existing.length > 0) {
    await ctx.run(['update-index', '--add', '--replace', '-z', '--stdin'], { input: existing.join('\0') + '\0' });
  }
  await execWithPaths(ctx, ['add'], folders);
}

/** Stages a version of the file that differs from the one on disk (some of its changes). */
export async function stageFileContent(ctx: StagingExecContext, filePath: string, content: Buffer): Promise<void> {
  // --path applies the same line ending conversion and filters as `git add`
  const sha = (await ctx.run(['hash-object', '-w', '--stdin', '--path', filePath], { input: content })).trim();
  await ctx.exec(['update-index', '--add', '--cacheinfo', `${await fileMode(ctx, filePath)},${sha},${filePath}`]);
}

async function fileMode(ctx: StagingExecContext, filePath: string): Promise<string> {
  const staged = await ctx.exec(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', filePath]);
  const mode = staged.match(/^100(?:644|755)/)?.[0];
  if (mode) return mode;
  try {
    const executable = process.platform !== 'win32' && (fs.statSync(path.join(ctx.cwd, filePath)).mode & 0o100) !== 0;
    return executable ? '100755' : '100644';
  } catch {
    return '100644';
  }
}

/** Adds the old names of renamed files: git treats a rename as a deletion plus an addition. */
async function withRenameSources(ctx: StagingExecContext, paths: string[]): Promise<string[]> {
  const wanted = new Set(paths);
  for (const s of await ctx.getStatus()) {
    if (s.x === 'R' && s.origPath && wanted.has(s.path)) wanted.add(s.origPath);
  }
  return [...wanted];
}

export async function unstageFiles(ctx: StagingExecContext, paths: string[]): Promise<void> {
  await execWithPaths(ctx, ['reset', '-q', 'HEAD'], await withRenameSources(ctx, paths));
}

export async function rollbackFiles(ctx: StagingExecContext, paths: string[]): Promise<void> {
  const status = await ctx.getStatus();
  const untracked = new Set(status.filter(s => s.x === '?' && s.y === '?').map(s => s.path));
  const toClean = paths.filter(p => untracked.has(p));
  const toRestore = await withRenameSources(ctx, paths.filter(p => !untracked.has(p)));
  try {
    await execWithPaths(ctx, ['restore', '--source=HEAD', '--staged', '--worktree'], toRestore);
  } catch (err: any) {
    if (!/is not a git command/.test(err?.stderr || '')) throw err;
    await execWithPaths(ctx, ['checkout', 'HEAD'], toRestore); // git before 2.23
  }
  for (const p of toClean) {
    fs.rmSync(path.join(ctx.cwd, p), { recursive: true, force: true });
  }
}

export async function getFileDiff(ctx: StagingExecContext, filePath: string, encoding: TextEncoding = 'utf8'): Promise<string> {
  const status = await ctx.getStatus().catch(() => []);
  const entry = status.find(s => s.path === filePath)
    ?? status.find(s => s.path.endsWith('/' + filePath) || filePath.endsWith('/' + s.path));
  if (entry && entry.x === '?' && entry.y === '?') {
    try {
      const fullPath = path.isAbsolute(filePath)
        ? filePath
        : (fs.existsSync(path.join(ctx.cwd, filePath)) ? path.join(ctx.cwd, filePath) : path.join(ctx.cwd, entry.path));
      if (fs.existsSync(fullPath) && !fs.statSync(fullPath).isDirectory()) {
        const content = fs.readFileSync(fullPath, encoding);
        const lines = content.split('\n');
        const diffHeader = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n`;
        return diffHeader + lines.map(l => `+${l}`).join('\n');
      }
    } catch {
      return '';
    }
  }
  const diff = async (...args: string[]) =>
    (await ctx.execBuffer(['--literal-pathspecs', 'diff', ...args, '--', filePath])).toString(encoding);
  try {
    return await diff('HEAD') || await diff();
  } catch {
    // No commit yet: everything is new compared to an empty tree
    try {
      return await diff((await ctx.run(['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim());
    } catch {
      return '';
    }
  }
}

export async function applyHunkPatch(ctx: StagingExecContext, patchContent: string, reverse = false): Promise<string> {
  const args = ['apply', '--cached', '--recount', '--whitespace=nowarn'];
  if (reverse) args.push('--reverse');
  args.push('-');
  return ctx.run(args, { input: patchContent });
}

export interface SkippedFileEntry {
  path: string;
  name: string;
  dir: string;
  mode: 'skip-worktree' | 'assume-unchanged';
  hasLocalChanges: boolean;
  repoName?: string;
  repoPath?: string;
}

export async function getSkippedFiles(
  ctx: StagingExecContext,
  repoName?: string,
  repoPath?: string
): Promise<SkippedFileEntry[]> {
  try {
    // S: skip-worktree, lower case: assume-unchanged
    const skipped = (await ctx.exec(['ls-files', '-v', '-z']))
      .split('\0')
      .filter(l => /^[Sa-z] /.test(l))
      .map(l => ({ flag: l[0], filePath: l.slice(2) }));
    if (skipped.length === 0) return [];

    const indexShaMap = new Map<string, string>();
    const staged = await execWithPaths(ctx, ['ls-files', '-s', '-z'], skipped.map(s => s.filePath));
    for (const line of staged.split('\0')) {
      const tab = line.indexOf('\t');
      if (tab !== -1) indexShaMap.set(line.slice(tab + 1), line.slice(0, tab).split(' ')[1]);
    }

    const dirtyFiles = new Set<string>();
    for (const { filePath } of skipped) {
      const diskSha = await ctx.exec(['hash-object', '--', filePath]).catch(() => ''); // missing file: changed
      if (diskSha.trim() !== indexShaMap.get(filePath)) dirtyFiles.add(filePath);
    }

    const results: SkippedFileEntry[] = [];
    for (const { flag, filePath } of skipped) {
      const lastSlash = filePath.lastIndexOf('/');
      results.push({
        path: filePath,
        name: filePath.slice(lastSlash + 1),
        dir: lastSlash !== -1 ? filePath.slice(0, lastSlash) : '',
        mode: flag.toUpperCase() === 'S' ? 'skip-worktree' : 'assume-unchanged',
        hasLocalChanges: dirtyFiles.has(filePath),
        repoName,
        repoPath: repoPath || ctx.cwd,
      });
    }
    return results;
  } catch {
    return [];
  }
}

export async function unskipFile(
  ctx: StagingExecContext,
  filePath: string
): Promise<void> {
  await ctx.exec(['update-index', '--no-skip-worktree', '--', filePath]);
  await ctx.exec(['update-index', '--no-assume-unchanged', '--', filePath]);
}

export async function skipFile(
  ctx: StagingExecContext,
  filePath: string
): Promise<void> {
  await ctx.exec(['update-index', '--skip-worktree', '--', filePath]);
}
