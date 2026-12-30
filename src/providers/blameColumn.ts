import type { BlameLine } from '../git/blameParser';
import type { MergeBlame } from '../shared/protocol';

export type BlameColors = 'age' | 'author' | 'none';

export interface BlameLook {
  colors: BlameColors;
  /** As wide as the longest name, or always `nameLength` characters. */
  nameWidth: 'fit' | 'fixed';
  nameLength: number;
  /** Which end of a long name is cut off. The names line up at the other end. */
  ellipsis: 'left' | 'right';
}

export interface BlameCell {
  text: string;
  /** Missing when the cell has no color of its own. */
  background?: string;
}

/** From the oldest commit of the file to the newest. */
const AGE_COLORS = [
  [130, 200, 70],
  [230, 185, 45],
  [255, 120, 50],
  [255, 65, 125],
  [170, 95, 255],
];
/** Not close to any color above. */
const UNCOMMITTED_COLOR = [60, 150, 255];
/** The theme shows through, so the column stays quieter than the code on dark and light themes. */
const OPACITY = 0.28;

export const isUncommitted = (line: BlameLine) => /^0+$/.test(line.hash);

/** What a hover says about the commit of a line. */
export const blameDetails = (line: BlameLine) =>
  [line.summary, `${line.author} <${line.authorEmail}>, ${new Date(line.authorDate).toLocaleString()}`];

function shortDate(iso: string): string {
  const d = new Date(iso);
  return [d.getDate(), d.getMonth() + 1, d.getFullYear() % 100].map(n => String(n).padStart(2, '0')).join('/');
}

function cut(name: string, length: number, ellipsis: BlameLook['ellipsis']): string {
  const chars = [...name];
  if (chars.length <= length) return name;
  return ellipsis === 'left' ? '…' + chars.slice(chars.length - length + 1).join('') : chars.slice(0, length - 1).join('') + '…';
}

function ageColor(t: number): string {
  const at = t * (AGE_COLORS.length - 1);
  const i = Math.min(Math.floor(at), AGE_COLORS.length - 2);
  const mix = AGE_COLORS[i].map((c, k) => Math.round(c + (AGE_COLORS[i + 1][k] - c) * (at - i)));
  return `rgba(${mix.join(', ')}, ${OPACITY})`;
}

function authorColor(author: string): string {
  let h = 0;
  for (const ch of author) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return `hsla(${(h * 137) % 360}, 60%, 60%, ${OPACITY})`;
}

export interface BlameStyle {
  /** The cell of each commit, by hash. */
  cells: Map<string, BlameCell & { date: string }>;
  /** Characters for the name in each cell. */
  nameLength: number;
  /** For lines that are not committed yet. As long as the other cells, so the code stays aligned. */
  uncommitted: BlameCell;
  /** Like `uncommitted`, but never colored. */
  blank: BlameCell;
}

export function blameStyle(lines: BlameLine[], look: BlameLook): BlameStyle {
  const { colors } = look;
  const commits = new Map(lines.filter(l => !isUncommitted(l)).map(l => [l.hash, l]));
  const nameLength = commits.size === 0 ? 0
    : look.nameWidth === 'fixed' ? look.nameLength
    : Math.max(...[...commits.values()].map(l => [...l.author].length));
  const cell = (date: string, author: string) => {
    const space = ' '.repeat(nameLength - [...author].length);
    const name = look.ellipsis === 'left' ? space + author : author + space;
    return ` ${date.padEnd('dd/mm/yy'.length)}  ${name} `.replace(/ /g, '\u00a0');
  };

  // Colors follow the order of the commits, so a file with only old commits still shows differences
  const dates = [...new Set([...commits.values()].map(l => l.authorDate))].sort();
  const order = new Map(dates.map((date, i) => [date, dates.length > 1 ? i / (dates.length - 1) : 1]));

  const cells: BlameStyle['cells'] = new Map();
  for (const [hash, l] of commits) {
    const date = shortDate(l.authorDate);
    cells.set(hash, {
      date,
      text: cell(date, cut(l.author, nameLength, look.ellipsis)),
      background: colors === 'age' ? ageColor(order.get(l.authorDate)!)
        : colors === 'author' ? authorColor(l.author)
        : undefined,
    });
  }
  const text = cell('', '');
  const background = colors === 'none' ? undefined : `rgba(${UNCOMMITTED_COLOR.join(', ')}, ${OPACITY})`;
  return { cells, nameLength, uncommitted: { text, background }, blank: { text } };
}

/** The blame column of one side of a webview. Lines that are not committed have no commit. */
export function blameTable(lines: BlameLine[], look: BlameLook): MergeBlame {
  const { cells, nameLength } = blameStyle(lines, look);
  const hashes = [...cells.keys()];
  const at = new Map(hashes.map((hash, i) => [hash, i]));
  const first = new Map([...lines].reverse().map(l => [l.hash, l]));
  return {
    commits: hashes.map(hash => {
      const { date, background } = cells.get(hash)!;
      const line = first.get(hash)!;
      return { hash, date, author: line.author, background, details: blameDetails(line).join('\n') };
    }),
    nameLength,
    ellipsis: look.ellipsis,
    rows: lines.map(l => at.get(l.hash) ?? -1),
  };
}

export interface LineEdit {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  text: string;
}

/**
 * Follows edits of the text without running git: `rows` has the commit of each line, '' for a new line.
 * Returns the commits whose lines were touched, or undefined when no line was added or removed.
 */
export function followEdits(rows: string[], edits: readonly LineEdit[]): Set<string> | undefined {
  const touched = new Set<string>();
  // The ranges are those of the text before the edit, so the last ones go first
  for (const { range, text } of [...edits].sort((a, b) => b.range.start.line - a.range.start.line
    || b.range.start.character - a.range.start.character)) {
    const { start, end } = range;
    const added = text.split(/\r\n|\r|\n/).length - 1;
    if (added === 0 && start.line === end.line) continue;
    const old = rows.slice(start.line, end.line + 1);
    const first = old[0] ?? '';
    const last = old[old.length - 1] ?? '';
    // The first line keeps its commit if its start is left, the last one if all of it is left
    const next = added === 0
      ? [start.character === 0 ? last : first]
      : [start.character === 0 ? '' : first, ...new Array<string>(added - 1).fill(''), end.character === 0 ? last : ''];
    rows.splice(start.line, old.length, ...next);
    for (const row of [...old, ...next]) touched.add(row);
  }
  return touched.size > 0 ? touched : undefined;
}
