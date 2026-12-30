import type { HunkLines } from '../shared/scrollSync';
import type { DiffBlock } from './types';

export type ViewerMode = 'side' | 'unified';
export type IgnorePolicy = 'none' | 'trim' | 'whitespace' | 'whitespaceAndEmpty';
export type HighlightPolicy = 'lines' | 'words' | 'chars' | 'none';

export interface ViewOptions {
  viewer: ViewerMode;
  ignore: IgnorePolicy;
  highlight: HighlightPolicy;
  collapse: boolean;
  /** Unchanged lines that stay visible around a change. */
  context: number;
  syncScroll: boolean;
  whitespaces: boolean;
  lineNumbers: boolean;
  indentGuides: boolean;
}

export const DEFAULT_OPTIONS: ViewOptions = {
  viewer: 'side',
  ignore: 'none',
  highlight: 'words',
  collapse: false,
  context: 4,
  syncScroll: true,
  whitespaces: false,
  lineNumbers: true,
  indentGuides: false,
};

/** Lines [l0, l1) of the base replaced by lines [r0, r1) of the current version, counted from 1. */
export interface Gap { l0: number; l1: number; r0: number; r1: number }

/** A block as it is shown. Its range can be smaller than the block that git reports. */
export interface ViewBlock extends DiffBlock {
  gaps: Gap[];
}

const MAX_LCS_CELLS = 1_000_000;

/** Index pairs of a longest common subsequence. Very long inputs match only at both ends. */
export function matchEqual(a: string[], b: string[]): Array<[number, number]> {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);

  const m = endA - start;
  const n = endB - start;
  if (m > 0 && n > 0 && m * n <= MAX_LCS_CELLS) {
    const cols = n + 1;
    const length = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        length[i * cols + j] = a[start + i] === b[start + j]
          ? length[(i + 1) * cols + j + 1] + 1
          : Math.max(length[(i + 1) * cols + j], length[i * cols + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < m && j < n;) {
      if (a[start + i] === b[start + j]) pairs.push([start + i++, start + j++]);
      else if (length[(i + 1) * cols + j] >= length[i * cols + j + 1]) i++;
      else j++;
    }
  }

  for (let k = 0; endA + k < a.length; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

function lineKey(line: string, ignore: IgnorePolicy): string {
  if (ignore === 'none') return line;
  return ignore === 'trim' ? line.trim() : line.replace(/\s+/g, '');
}

const leftCount = (b: DiffBlock) => (b.isLeftEmpty ? 0 : b.leftEnd - b.leftStart + 1);
const rightCount = (b: DiffBlock) => (b.isRightEmpty ? 0 : b.rightEnd - b.rightStart + 1);

/**
 * The blocks to show. A block without differences under the policy is left out, and the others shrink to
 * their differences. The ids stay, because staging and reverting always work on whole blocks.
 */
export function visibleBlocks(
  blocks: DiffBlock[], base: string[], current: string[], ignore: IgnorePolicy,
): ViewBlock[] {
  const result: ViewBlock[] = [];
  for (const b of blocks) {
    if (ignore === 'none') {
      const { leftStart: l0, rightStart: r0 } = b;
      result.push({ ...b, gaps: [{ l0, l1: l0 + leftCount(b), r0, r1: r0 + rightCount(b) }] });
      continue;
    }

    const lines = (all: string[], start: number, count: number) => {
      const numbers: number[] = [];
      for (let n = start; n < start + count; n++) {
        if (ignore !== 'whitespaceAndEmpty' || all[n - 1]?.trim()) numbers.push(n);
      }
      return numbers;
    };
    const left = lines(base, b.leftStart, leftCount(b));
    const right = lines(current, b.rightStart, rightCount(b));
    const pairs = matchEqual(
      left.map(n => lineKey(base[n - 1] ?? '', ignore)),
      right.map(n => lineKey(current[n - 1] ?? '', ignore)),
    );

    const gaps: Gap[] = [];
    const range = (numbers: number[], from: number, to: number, start: number): [number, number] => {
      if (from < to) return [numbers[from], numbers[to - 1] + 1];
      const at = from > 0 ? numbers[from - 1] + 1 : start;
      return [at, at];
    };
    let i = 0;
    let j = 0;
    for (const [pi, pj] of [...pairs, [left.length, right.length]]) {
      if (pi > i || pj > j) {
        const [l0, l1] = range(left, i, pi, b.leftStart);
        const [r0, r1] = range(right, j, pj, b.rightStart);
        gaps.push({ l0, l1, r0, r1 });
      }
      i = pi + 1;
      j = pj + 1;
    }
    if (gaps.length === 0) continue;

    const first = gaps[0];
    const last = gaps[gaps.length - 1];
    const isLeftEmpty = last.l1 === first.l0;
    const isRightEmpty = last.r1 === first.r0;
    result.push({
      ...b,
      type: isLeftEmpty ? 'add' : isRightEmpty ? 'del' : 'mod',
      leftStart: first.l0,
      leftEnd: isLeftEmpty ? first.l0 : last.l1 - 1,
      isLeftEmpty,
      rightStart: first.r0,
      rightEnd: isRightEmpty ? first.r0 : last.r1 - 1,
      isRightEmpty,
      gaps,
    });
  }
  return result;
}

export interface LineChange {
  kind: 'add' | 'del' | 'mod';
  /** The line it is compared with on the other side. */
  other?: number;
}

export function lineChanges(blocks: ViewBlock[]): { left: Map<number, LineChange>; right: Map<number, LineChange> } {
  const left = new Map<number, LineChange>();
  const right = new Map<number, LineChange>();
  for (const { gaps } of blocks) {
    for (const { l0, l1, r0, r1 } of gaps) {
      for (let l = l0; l < l1; l++) {
        const other = r0 + l - l0;
        left.set(l, { kind: r1 > r0 ? 'mod' : 'del', other: other < r1 ? other : undefined });
      }
      for (let r = r0; r < r1; r++) {
        const other = l0 + r - r0;
        right.set(r, { kind: l1 > l0 ? 'mod' : 'add', other: other < l1 ? other : undefined });
      }
    }
  }
  return { left, right };
}

/** UTF-16 offsets [start, end) in a line. */
export type Mark = [number, number];

/** The parts of two lines that differ. */
export function inlineMarks(
  left: string, right: string, by: 'words' | 'chars', ignore: IgnorePolicy,
): { left: Mark[]; right: Mark[] } {
  if (left === right) return { left: [], right: [] };
  const tokens = (line: string) => (by === 'chars' ? Array.from(line) : line.match(/[\p{L}\p{M}\p{N}_$]+|\s+|[^\s]/gu) ?? []);
  const a = tokens(left);
  const b = tokens(right);
  const pairs = matchEqual(a, b);
  // Lines that share only spaces and punctuation are different lines
  const related = pairs.some(([i]) => /[\p{L}\p{N}]/u.test(a[i]));

  const marks = (list: string[], matched: Set<number>): Mark[] => {
    const result: Mark[] = [];
    const isIgnored = (i: number) => {
      if (list[i].trim()) return false;
      const atEdge = list.slice(0, i).every(t => !t.trim()) || list.slice(i + 1).every(t => !t.trim());
      return ignore === 'none' ? !related && atEdge : ignore !== 'trim' || atEdge;
    };
    let offset = 0;
    list.forEach((token, i) => {
      const end = offset + token.length;
      if ((!related || !matched.has(i)) && !isIgnored(i)) {
        const last = result[result.length - 1];
        if (last && last[1] === offset) last[1] = end;
        else result.push([offset, end]);
      }
      offset = end;
    });
    return result;
  };
  return { left: marks(a, new Set(pairs.map(p => p[0]))), right: marks(b, new Set(pairs.map(p => p[1]))) };
}

/** Adds marks and visible whitespace to highlighted code, without changing its text. */
export function decorate(html: string, marks: Mark[], markClass: string, whitespaces: boolean): string {
  if (marks.length === 0 && !whitespaces) return html;
  let out = '';
  let offset = 0;
  let next = 0;
  let isMarked = false;
  let space = '';
  const setSpace = (value: string) => {
    if (value === space) return;
    if (space) out += '</span>';
    if (value) out += `<span class="${value}">`;
    space = value;
  };
  const setMarked = (value: boolean) => {
    if (value === isMarked) return;
    setSpace('');
    out += value ? `<span class="${markClass}">` : '</span>';
    isMarked = value;
  };
  for (const [part] of html.matchAll(/<[^>]*>|&[^;\s]+;|[^]/gu)) {
    if (part.length > 1 && part[0] === '<') {
      setMarked(false);
      setSpace('');
      out += part;
      continue;
    }
    while (next < marks.length && marks[next][1] <= offset) next++;
    setMarked(next < marks.length && marks[next][0] <= offset);
    setSpace(whitespaces ? (part === ' ' ? 'ws' : part === '\t' ? 'ws-tab' : '') : '');
    out += part;
    offset += part[0] === '&' && part.length > 1 ? 1 : part.length;
  }
  setMarked(false);
  setSpace('');
  return out;
}

/** Unchanged lines that are hidden, as inclusive ranges counted from 1. */
export interface Fold {
  left: [number, number];
  right: [number, number];
}

/**
 * The unchanged parts to hide. Lines before the first and after the last change are hidden up to the ends
 * of the file. `expanded` holds base lines whose fold was opened.
 */
export function computeFolds(
  blocks: DiffBlock[], shown: ViewBlock[], baseCount: number, currentCount: number,
  context: number, expanded: number[],
): Fold[] {
  if (shown.length === 0) return [];
  const shownIds = new Set(shown.map(b => b.id));
  const folds: Fold[] = [];
  let l = 1;
  let r = 1;
  let isFirst = true;
  /** Positions where both sides are at the start of the same line. */
  let same: Array<[number, number]> = [];

  const close = (isLast: boolean) => {
    const [l0, r0] = same[0];
    const top = isFirst ? 0 : context;
    const bottom = isLast ? 0 : context;
    const from = same.find(p => p[0] - l0 >= top && p[1] - r0 >= top);
    const to = [...same].reverse().find(p => l - p[0] >= bottom && r - p[1] >= bottom);
    if (from && to && to[0] - from[0] >= 2 && to[1] - from[1] >= 2) {
      const fold: Fold = { left: [from[0], to[0] - 1], right: [from[1], to[1] - 1] };
      if (!expanded.some(n => n >= fold.left[0] && n <= fold.left[1])) folds.push(fold);
    }
    isFirst = false;
  };

  for (const b of blocks) {
    same.push([l, r]);
    while (r < b.rightStart && l < b.leftStart) same.push([++l, ++r]);
    if (shownIds.has(b.id)) {
      close(false);
      same = [];
    }
    l += leftCount(b);
    r += rightCount(b);
  }
  same.push([l, r]);
  while (l <= baseCount && r <= currentCount) same.push([++l, ++r]);
  close(true);
  return folds;
}

/** Where every line of one side is drawn. A fold takes one row. */
export class Rows {
  /** Line numbers, or the index of a fold as -1 - index. */
  readonly items: number[] = [];
  private rowOf: number[] = [0];

  constructor(count: number, folds: Array<[number, number]>) {
    let f = 0;
    for (let line = 1; line <= count; line++) {
      const fold = folds[f];
      if (fold && line >= fold[0]) {
        if (line === fold[0]) this.items.push(-1 - f);
        this.rowOf.push(this.items.length - 1);
        if (line === fold[1]) f++;
      } else {
        this.items.push(line);
        this.rowOf.push(this.items.length - 1);
      }
    }
  }

  /** The row of a line, counted from 0. The line after the last one is the end. */
  row(line: number): number {
    return this.rowOf[Math.max(line, 1)] ?? this.items.length;
  }
}

/** Matching heights of both sides, with the current version as the center. */
export function scrollHunks(blocks: DiffBlock[], left: Rows, right: Rows): HunkLines[] {
  const hunks: HunkLines[] = [];
  let l = 0;
  let r = 0;
  const upTo = (nextL: number, nextR: number) => {
    hunks.push({ center: Math.max(0, nextR - r), side: Math.max(0, nextL - l) });
    l = Math.max(l, nextL);
    r = Math.max(r, nextR);
  };
  for (const b of blocks) {
    upTo(left.row(b.leftStart), right.row(b.rightStart));
    upTo(left.row(b.leftStart + leftCount(b)), right.row(b.rightStart + rightCount(b)));
  }
  upTo(left.items.length, right.items.length);
  return hunks;
}

export type UnifiedRow =
  | { fold: number }
  | { left?: number; right?: number; kind: 'same' | 'add' | 'del'; blockId?: number; isFirst?: boolean };

/** One column with the removed lines above the added ones. */
export function unifiedRows(
  blocks: DiffBlock[], shown: ViewBlock[], baseCount: number, currentCount: number, folds: Fold[],
): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  const byId = new Map(shown.map(b => [b.id, b]));
  let l = 1;
  let r = 1;
  let f = 0;
  const same = (left: number | undefined, right: number) => {
    while (f < folds.length && right > folds[f].right[1]) f++;
    const fold = folds[f];
    if (!fold || right < fold.right[0]) rows.push({ left, right, kind: 'same' });
    else if (right === fold.right[0]) rows.push({ fold: f });
  };

  for (const b of blocks) {
    while (r < b.rightStart && l < b.leftStart) same(l++, r++);
    const endL = l + leftCount(b);
    const endR = r + rightCount(b);
    let isFirst = true;
    for (const gap of byId.get(b.id)?.gaps ?? []) {
      while (r < gap.r0) same(undefined, r++);
      for (let n = gap.l0; n < gap.l1; n++, isFirst = false) rows.push({ left: n, kind: 'del', blockId: b.id, isFirst });
      for (; r < gap.r1; r++, isFirst = false) rows.push({ right: r, kind: 'add', blockId: b.id, isFirst });
    }
    while (r < endR) same(undefined, r++);
    l = endL;
  }
  while (r <= currentCount) same(l <= baseCount ? l : undefined, r++), l++;
  return rows;
}

/** Columns of whitespace at the start of a line. */
export function indentOf(line: string): number {
  let columns = 0;
  for (const ch of line) {
    if (ch === ' ') columns++;
    else if (ch === '\t') columns += 8 - (columns % 8);
    else return columns;
  }
  return 0;
}

export function statusText(shown: ViewBlock[], total: number, options: ViewOptions, readOnly: boolean): string {
  if (options.highlight === 'none') return 'Differences highlighting is off';
  if (shown.length === 0) return total > 0 ? 'Differences ignored' : 'No differences';
  const count = shown.length === 1 ? '1 difference' : `${shown.length} differences`;
  return readOnly ? count : `${count}, ${shown.filter(b => b.staged).length} included`;
}

/**
 * The blame rows of a text that was edited after git read it: lines before and after the edit keep their
 * commit, the others have none.
 */
export function followRows(rows: readonly number[], before: readonly string[], after: readonly string[]): number[] {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  let end = 0;
  while (end < shorter - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const shift = before.length - after.length;
  return after.map((_, i) => (i < start ? rows[i] : i >= after.length - end ? rows[i + shift] : undefined) ?? -1);
}
