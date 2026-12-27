import type { GitService } from './gitService';
import type { StatusEntry } from './gitTypes';

type ExecTarget = Pick<GitService, 'exec'>;

export interface FileRepoEntry {
  relativePath: string;
  gitService: GitService;
}

export async function status(gs: ExecTarget): Promise<StatusEntry[]> {
  const raw = await gs.exec(['status', '--porcelain=v1', '-z', '-uall']);
  const fields = raw.split('\0');
  const result: StatusEntry[] = [];
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const field = fields[i];
    const x = field[0];
    const y = field[1];
    const entry: StatusEntry = { x, y, path: field.slice(3) };
    if (/[RC]/.test(x + y)) entry.origPath = fields[++i];
    result.push(entry);
  }
  return result;
}

const isStaged = (e: StatusEntry) => ![' ', '?', '!'].includes(e.x);

function pathsFor(entries: StatusEntry[]): string[] {
  return [...new Set(entries.flatMap(e => (e.x === 'R' ? [e.origPath!, e.path] : [e.path])))];
}

async function resolveEntries(gs: ExecTarget, paths: string[]): Promise<{ all: StatusEntry[]; entries: StatusEntry[] }> {
  const all = await status(gs);
  const selected = new Set(paths);
  const entries = all.filter(e => selected.has(e.path));
  if (!selected.size || entries.length !== selected.size || new Set(entries.map(e => e.path)).size !== selected.size) {
    throw new Error('File list changed or contains ambiguous paths. Refresh and retry.');
  }
  return { all, entries };
}

export async function changeIndex(gs: ExecTarget, paths: string[], remove: boolean): Promise<void> {
  const { entries } = await resolveEntries(gs, paths);
  if (entries.some(e => /U/.test(e.x + e.y) || ['DD', 'AA'].includes(e.x + e.y))) {
    throw new Error('Resolve conflicts before changing the index.');
  }
  const targets = remove ? pathsFor(entries) : entries.map(e => e.path);
  await gs.exec(['--literal-pathspecs', ...(remove ? ['reset', '-q'] : ['add', '-A']), '--', ...targets]);
}

export async function commit(
  gs: ExecTarget,
  paths: string[],
  mode: 'staging' | 'changelists',
  message: string,
  amend: boolean,
): Promise<void> {
  if (!message?.trim()) throw new Error('Enter a commit message.');
  const { all, entries } = await resolveEntries(gs, paths);
  const args = ['--literal-pathspecs', 'commit', ...(amend ? ['--amend'] : []), '-m', message];
  if (mode === 'staging') {
    const actual = all.filter(isStaged);
    if (actual.length !== entries.length || entries.some(e => !isStaged(e))) {
      throw new Error('Staged files changed. Review the refreshed list and try again.');
    }
    await gs.exec(args);
    return;
  }
  if (mode !== 'changelists') throw new Error('Reopen Jet Changes to choose a commit mode.');
  const targets = pathsFor(entries);
  const fresh = entries.filter(e => e.x === '?' && e.y === '?').map(e => e.path);
  if (entries.some(e => e.x === 'R' && all.some(o => o.path === e.origPath))) {
    throw new Error('The old path of a rename was recreated. Review it in Staging Area.');
  }
  // --only uses the selected working copies, leaving unrelated staged blobs untouched.
  // Git needs an intent-to-add entry for every previously unknown file.
  if (fresh.length) await gs.exec(['--literal-pathspecs', 'add', '-N', '--', ...fresh]);
  try {
    await gs.exec([...args, '--only', '--', ...targets]);
  } catch (err) {
    if (fresh.length) {
      const now = await status(gs);
      const undo = now.filter(e => fresh.includes(e.path) && e.x === ' ' && e.y === 'A').map(e => e.path);
      if (undo.length) await gs.exec(['--literal-pathspecs', 'reset', '-q', '--', ...undo]);
    }
    throw err;
  }
}

export function groups<T extends FileRepoEntry>(map: Map<string, T>, paths: string[]): Map<GitService, string[]> {
  const result = new Map<GitService, string[]>();
  if (!Array.isArray(paths) || !paths.length) throw new Error('Select files to commit or stage first.');
  for (const key of new Set(paths)) {
    const item = map.get(key);
    if (!item) throw new Error('File list changed. Refresh and retry.');
    if (!result.has(item.gitService)) result.set(item.gitService, []);
    result.get(item.gitService)!.push(item.relativePath);
  }
  return result;
}
