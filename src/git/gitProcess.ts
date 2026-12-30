import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { sessionAuth } from './remoteAuth';

/** Settings that would change output we parse, pinned to git's defaults for our own calls. */
const PARSE_SAFE_CONFIG = [
  'core.quotepath=false',
  'color.ui=false',
  'color.diff=false',
  'color.status=false',
  'color.branch=false',
  'diff.noprefix=false',
  'diff.mnemonicPrefix=false',
  'diff.context=3',
  'diff.interHunkContext=0',
].flatMap(c => ['-c', c]);

const DEFAULT_MAX_BUFFER = 100 * 1024 * 1024;

export interface RunGitOptions {
  /** Written to git's stdin. */
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  timeout?: number;
  signal?: AbortSignal;
}

/** Git messages are matched as text, so git must always answer in English. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', LANGUAGE: '', LC_ALL: 'en_US.UTF-8', ...extra };
}

/** Runs git and returns raw stdout. A rejected error carries `stdout` and `stderr` as text. */
export function runGit(cwd: string, args: string[], options: RunGitOptions = {}): Promise<Buffer> {
  // An external diff tool or textconv would replace the patch text we parse
  const at = args[0] === '--literal-pathspecs' ? 1 : 0;
  const command = args[at] === 'diff'
    ? [...args.slice(0, at + 1), '--no-ext-diff', '--no-textconv', ...args.slice(at + 1)]
    : args;
  const auth = sessionAuth(cwd, args[0]);
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...PARSE_SAFE_CONFIG, ...auth.config, ...command], {
      cwd,
      encoding: 'buffer',
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      timeout: options.timeout && options.timeout > 0 ? options.timeout : undefined,
      signal: options.signal,
      env: gitEnv({ ...auth.env, ...options.env }),
    }, (err: any, stdout, stderr) => {
      if (!err) {
        resolve(stdout);
        return;
      }
      err.stdout = stdout?.toString('utf8') ?? '';
      err.stderr = stderr?.toString('utf8') ?? '';
      if (typeof err.code === 'number') {
        const shown = args.join(' ');
        err.message = `Command failed: git ${shown.length > 300 ? shown.slice(0, 300) + '…' : shown}\n${err.stderr}`;
      }
      reject(err);
    });
    child.stdin?.on('error', () => {}); // git may exit before reading everything
    child.stdin?.end(options.input);
  });
}

/** Everything git said about a failure. Conflicts are reported on stdout, not stderr. */
export function gitErrorText(err: any): string {
  return [err?.message, err?.stdout, err?.stderr].filter(Boolean).join('\n').trim() || String(err);
}

/**
 * The top folder of the repository containing `dir`, or `dir` itself outside a repository.
 * Git reports paths relative to this folder, so commands have to run there too.
 */
export function findRepoRoot(dir: string): string {
  const walkUp = (start: string): string | null => {
    for (let cur = start; ; cur = path.dirname(cur)) {
      if (isGitMarker(path.join(cur, '.git'))) return cur;
      if (path.dirname(cur) === cur) return null;
    }
  };
  const direct = walkUp(path.resolve(dir));
  if (direct) return direct;
  try {
    return walkUp(fs.realpathSync(dir)) ?? dir;
  } catch {
    return dir;
  }
}

function isGitMarker(dotGit: string): boolean {
  try {
    return fs.statSync(dotGit).isFile() || fs.existsSync(path.join(dotGit, 'HEAD'));
  } catch {
    return false;
  }
}

/** The git folder of a repository. In linked worktrees and submodules `.git` is a file pointing to it. */
export function gitDirOf(repoRoot: string): string {
  const dotGit = path.join(repoRoot, '.git');
  try {
    if (fs.statSync(dotGit).isFile()) {
      const target = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
      if (target) return path.resolve(repoRoot, target[1]);
    }
  } catch {}
  return dotGit;
}

export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

/** The operation that stopped half way in this repository, if any. */
export function operationInProgress(repoRoot: string): GitOperation | null {
  const has = (name: string) => fs.existsSync(path.join(gitDirOf(repoRoot), name));
  // First: a rebase also leaves CHERRY_PICK_HEAD behind when it stops
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  return null;
}
