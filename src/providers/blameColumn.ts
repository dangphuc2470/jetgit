import type { BlameLine } from '../git/blameParser';

export type BlameColors = 'age' | 'author' | 'none';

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
const MAX_AUTHOR = 18;

export const isUncommitted = (line: BlameLine) => /^0+$/.test(line.hash);

function shortDate(iso: string): string {
  const d = new Date(iso);
  return [d.getDate(), d.getMonth() + 1, d.getFullYear() % 100].map(n => String(n).padStart(2, '0')).join('/');
}

function shortAuthor(author: string): string {
  return author.length > MAX_AUTHOR ? author.slice(0, MAX_AUTHOR - 1) + '…' : author;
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
  cells: Map<string, BlameCell>;
  /** For lines that are not committed yet. As long as the other cells, so the code stays aligned. */
  uncommitted: BlameCell;
  /** Like `uncommitted`, but never colored. */
  blank: BlameCell;
}

export function blameStyle(lines: BlameLine[], colors: BlameColors): BlameStyle {
  const commits = new Map(lines.filter(l => !isUncommitted(l)).map(l => [l.hash, l]));
  const authorWidth = [...commits.values()].reduce((n, l) => Math.max(n, shortAuthor(l.author).length), 0);
  const cell = (date: string, author: string) =>
    ` ${date.padEnd('dd/mm/yy'.length)}  ${author.padEnd(authorWidth)} `.replace(/ /g, '\u00a0');

  // Colors follow the order of the commits, so a file with only old commits still shows differences
  const dates = [...new Set([...commits.values()].map(l => l.authorDate))].sort();
  const order = new Map(dates.map((date, i) => [date, dates.length > 1 ? i / (dates.length - 1) : 1]));

  const cells = new Map<string, BlameCell>();
  for (const [hash, l] of commits) {
    cells.set(hash, {
      text: cell(shortDate(l.authorDate), shortAuthor(l.author)),
      background: colors === 'age' ? ageColor(order.get(l.authorDate)!)
        : colors === 'author' ? authorColor(l.author)
        : undefined,
    });
  }
  const text = cell('', '');
  const background = colors === 'none' ? undefined : `rgba(${UNCOMMITTED_COLOR.join(', ')}, ${OPACITY})`;
  return { cells, uncommitted: { text, background }, blank: { text } };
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
