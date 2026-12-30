// Copyright 2000-2024 JetBrains s.r.o. and contributors. Use of this source code is governed by the Apache 2.0 license.
// Aligned with platform/diff-impl/src/com/intellij/diff/merge/MergeUtil.java and MergeResolveUtil.kt

export interface ConflictHunk {
  id: number;
  type: 'common' | 'conflict';
  commonLines?: string[];
  baseLines?: string[];
  yoursLines?: string[];
  theirsLines?: string[];
  resolved?: boolean;
  chosen?: 'yours' | 'theirs' | 'custom' | 'ignored' | null;
  leftStatus?: 'pending' | 'accepted' | 'ignored';
  rightStatus?: 'pending' | 'accepted' | 'ignored';
  resultLines?: string[];
  changeKind?: 'conflict' | 'insert' | 'modify';
  activeSide?: 'yours' | 'theirs' | 'both';
}

export function areLinesEqual(a?: string[], b?: string[]): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface AutoResolveResult {
  canResolve: boolean;
  side?: 'yours' | 'theirs';
  lines?: string[];
  reason?: 'identical_modifications' | 'yours_unmodified' | 'theirs_unmodified' | 'one_sided_addition';
}

/**
 * Checks whether a single conflict hunk can be resolved automatically without human intervention.
 * Implements the IntelliJ IDEA MergeResolveUtil logic:
 * 1. Identical modifications: both sides made the exact same edit.
 * 2. One-sided modification: only one side changed relative to base, the other side is unchanged.
 */
export function checkAutoResolveHunk(hunk: ConflictHunk): AutoResolveResult {
  if (hunk.type !== 'conflict') {
    return { canResolve: false };
  }

  const yours = hunk.yoursLines || [];
  const theirs = hunk.theirsLines || [];
  const base = hunk.baseLines;

  // 1. Identical modifications on both sides (left == right)
  if (areLinesEqual(yours, theirs)) {
    return {
      canResolve: true,
      side: 'yours',
      lines: [...yours],
      reason: 'identical_modifications',
    };
  }

  // 2. Base is available: 3-way analysis
  if (base !== undefined) {
    const yoursModified = !areLinesEqual(yours, base);
    const theirsModified = !areLinesEqual(theirs, base);

    // Only Yours modified; Theirs matches Base -> Accept Yours
    if (yoursModified && !theirsModified) {
      return {
        canResolve: true,
        side: 'yours',
        lines: [...yours],
        reason: 'theirs_unmodified',
      };
    }

    // Only Theirs modified; Yours matches Base -> Accept Theirs
    if (theirsModified && !yoursModified) {
      return {
        canResolve: true,
        side: 'theirs',
        lines: [...theirs],
        reason: 'yours_unmodified',
      };
    }
  }

  // 3. One side is completely empty and base was empty (one-sided addition)
  if (base && base.length === 0) {
    if (yours.length > 0 && theirs.length === 0) {
      return {
        canResolve: true,
        side: 'yours',
        lines: [...yours],
        reason: 'one_sided_addition',
      };
    }
    if (theirs.length > 0 && yours.length === 0) {
      return {
        canResolve: true,
        side: 'theirs',
        lines: [...theirs],
        reason: 'one_sided_addition',
      };
    }
  }

  return { canResolve: false };
}

export type NonConflictingSide = 'left' | 'all' | 'right';

function matchesSide(result: AutoResolveResult, side: NonConflictingSide): boolean {
  if (!result.canResolve || !result.lines || !result.side) return false;
  if (side === 'all') return true;
  if (result.reason === 'identical_modifications') return true;
  if (side === 'left') return result.side === 'yours';
  return result.side === 'theirs';
}

/**
 * Checks whether there is at least one unresolved non-conflicting hunk for the given side.
 * Aligned with IntelliJ MergeConflictModel.hasNonConflictedChanges(ThreeSide).
 */
export function hasNonConflictingForSide(hunks: ConflictHunk[], side: NonConflictingSide): boolean {
  for (const h of hunks) {
    if (h.type === 'conflict' && !h.resolved) {
      const result = checkAutoResolveHunk(h);
      if (matchesSide(result, side)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Applies non-conflicting changes for the specified side ('left', 'all', or 'right').
 * Modifies hunks in-place and returns the number of newly resolved blocks.
 */
export function applyNonConflictingForSide(
  hunks: ConflictHunk[],
  side: NonConflictingSide,
): { resolvedCount: number; remainingCount: number } {
  let resolvedCount = 0;

  for (const h of hunks) {
    if (h.type === 'conflict' && !h.resolved) {
      const result = checkAutoResolveHunk(h);
      if (matchesSide(result, side) && result.lines && result.side) {
        h.resolved = true;
        h.chosen = result.side;
        h.resultLines = result.lines;
        if (result.reason === 'identical_modifications') {
          h.leftStatus = 'accepted';
          h.rightStatus = 'accepted';
        } else if (result.side === 'yours') {
          h.leftStatus = 'accepted';
          h.rightStatus = 'ignored';
        } else if (result.side === 'theirs') {
          h.leftStatus = 'ignored';
          h.rightStatus = 'accepted';
        }
        resolvedCount++;
      } else {
        if (!h.leftStatus) h.leftStatus = 'pending';
        if (!h.rightStatus) h.rightStatus = 'pending';
      }
    }
  }

  const remainingCount = hunks.filter(h => h.type === 'conflict' && !h.resolved).length;
  return { resolvedCount, remainingCount };
}

/**
 * Applies all non-conflicting changes to the provided array of hunks.
 * Modifies hunks in-place and returns the number of newly resolved blocks.
 */
export function applyAllNonConflicting(hunks: ConflictHunk[]): { resolvedCount: number; remainingCount: number } {
  return applyNonConflictingForSide(hunks, 'all');
}

function normalizeWhitespaceLines(lines: string[]): string[] {
  return lines.map(l => l.trim().replace(/\s+/g, ' '));
}

/**
 * Checks whether a conflicting hunk is a "simple conflict" that can be auto-resolved
 * (aligned with IntelliJ MagicResolvedConflictsAction / SimpleConflictResolver):
 * 1. Whitespace-only conflict: yours and theirs match after whitespace normalization,
 *    or one side only changed whitespace relative to base.
 * 2. Pure additive conflict on empty base where both sides inserted non-overlapping lines
 *    (or one side's edit is purely a prefix/suffix addition around the other side's edit).
 * 3. Both sides changed the same lines, but different words of them.
 */
export function checkSimpleConflictHunk(hunk: ConflictHunk): { canResolve: boolean; lines?: string[] } {
  if (hunk.type !== 'conflict' || hunk.resolved || hunk.changeKind !== 'conflict') {
    return { canResolve: false };
  }
  if (hunk.leftStatus !== 'pending' || hunk.rightStatus !== 'pending') {
    return { canResolve: false };
  }

  const base = hunk.baseLines || [];
  const yours = hunk.yoursLines || [];
  const theirs = hunk.theirsLines || [];

  // 1. Both sides equal ignoring whitespace -> accept yours
  const normBase = normalizeWhitespaceLines(base);
  const normYours = normalizeWhitespaceLines(yours);
  const normTheirs = normalizeWhitespaceLines(theirs);

  if (areLinesEqual(normYours, normTheirs)) {
    return { canResolve: true, lines: [...yours] };
  }

  // 2. Only one side made a non-whitespace change relative to base
  const yoursContentChanged = !areLinesEqual(normYours, normBase);
  const theirsContentChanged = !areLinesEqual(normTheirs, normBase);
  if (yoursContentChanged && !theirsContentChanged) {
    return { canResolve: true, lines: [...yours] };
  }
  if (theirsContentChanged && !yoursContentChanged) {
    return { canResolve: true, lines: [...theirs] };
  }

  // 3. One side only added/removed lines at edges while the other side modified a disjoint inner part
  if (base.length > 0 && yours.length === base.length && theirs.length === base.length) {
    const merged: string[] = [];
    let hasLineOverlap = false;
    for (let i = 0; i < base.length; i++) {
      const yDiff = yours[i] !== base[i];
      const tDiff = theirs[i] !== base[i];
      if (yDiff && tDiff && yours[i] !== theirs[i]) {
        hasLineOverlap = true;
        break;
      }
      merged.push(yDiff ? yours[i] : tDiff ? theirs[i] : base[i]);
    }
    if (!hasLineOverlap) {
      return { canResolve: true, lines: merged };
    }
  }

  // 4. Both sides changed different words
  let lines = wordMerges.get(hunk);
  if (lines === undefined) {
    lines = mergeWords(base, yours, theirs) ?? mergeWords(base, yours, theirs, true);
    wordMerges.set(hunk, lines);
  }
  return lines ? { canResolve: true, lines: [...lines] } : { canResolve: false };
}

/** The sides of a hunk never change, and the toolbar asks again after every edit. */
const wordMerges = new WeakMap<ConflictHunk, string[] | null>();

interface Token {
  text: string;
  start: number;
  end: number;
  line: number;
}

/**
 * Takes the changes of both sides, or null when they changed the same place.
 * Like IntelliJ's MergeResolveUtil.tryResolve: words are matched first, then the punctuation between them.
 * Spaces never separate two changes, so neighboring words that were changed on different sides are a conflict.
 */
function mergeWords(base: string[], yours: string[], theirs: string[], ignoreSpaces = false): string[] | null {
  // Lines that one side deleted, or that both added, have no order to merge them in
  if (base.length === 0 || yours.length === 0 || theirs.length === 0) return null;
  const [b, y, t] = [base, yours, theirs].map(lines => lines.join('\n'));
  const inYours = matchTokens(b, y);
  const inTheirs = matchTokens(b, t);
  const isSame = (a: string, c: string) => a === c || (ignoreSpaces && a.replace(/\s+/g, '') === c.replace(/\s+/g, ''));

  let merged = '';
  let at = { b: 0, y: 0, t: 0 };
  const takeUntil = (to: typeof at): boolean => {
    const [old, left, right] = [b.slice(at.b, to.b), y.slice(at.y, to.y), t.slice(at.t, to.t)];
    if (isSame(right, old) && (left !== old || right === old)) merged += left;
    else if (isSame(left, old) || isSame(left, right)) merged += right;
    else return false;
    return true;
  };
  for (const [start, left] of inYours) {
    const right = inTheirs.get(start);
    if (!right) continue;
    if (!takeUntil({ b: start, y: left.start, t: right.start })) return null;
    merged += left.text;
    at = { b: start + left.text.length, y: left.end, t: right.end };
  }
  return takeUntil({ b: b.length, y: y.length, t: t.length }) ? merged.split('\n') : null;
}

/**
 * The words, line ends and punctuation of `target` that are also in `base`, by their place in `base`.
 * Only lines that share at least half of their words count as the same line: a stray word that two other lines
 * have in common would split the text at the wrong place.
 */
function matchTokens(base: string, target: string): Map<number, Token> {
  const tokens = (text: string, pattern: RegExp): Token[] => {
    let line = 0;
    let at = 0;
    return [...text.matchAll(pattern)].map(m => {
      for (; at < m.index; at++) if (text[at] === '\n') line++;
      return { text: m[0], start: m.index, end: m.index + m[0].length, line };
    });
  };
  const match = (a: Token[], c: Token[]): Array<[Token, Token]> => {
    const pairs: Array<[number, number]> = [];
    matchLines(a.map(x => x.text), c.map(x => x.text), 0, a.length, 0, c.length, pairs);
    return pairs.map(([i, j]) => [a[i], c[j]]);
  };
  const wordsPerLine = (list: Token[]) => {
    const counts: number[] = [];
    for (const { text, line } of list) if (text !== '\n') counts[line] = (counts[line] ?? 0) + 1;
    return counts;
  };

  const WORDS = /[\p{L}\p{M}\p{N}_]+|\n/gu;
  const PUNCTUATION = /[^\p{L}\p{M}\p{N}_\s]/gu;
  const [baseWords, targetWords] = [tokens(base, WORDS), tokens(target, WORDS)];
  const [baseCounts, targetCounts] = [wordsPerLine(baseWords), wordsPerLine(targetWords)];
  const pairs = match(baseWords, targetWords);
  const shared = new Map<string, number>();
  for (const [old, now] of pairs) {
    const key = `${old.line}:${now.line}`;
    if (old.text !== '\n') shared.set(key, (shared.get(key) ?? 0) + 1);
  }
  const isSameLine = (b: number, t: number) =>
    (shared.get(`${b}:${t}`) ?? 0) * 2 >= Math.max(baseCounts[b] ?? 1, targetCounts[t] ?? 1);

  const matched = new Map<number, Token>();
  const [baseMarks, targetMarks] = [tokens(base, PUNCTUATION), tokens(target, PUNCTUATION)];
  let [bAt, tAt] = [0, 0];
  const matchMarksUntil = (bTo: number, tTo: number) => {
    const between = (list: Token[], from: number, to: number) => list.filter(x => x.start >= from && x.end <= to);
    for (const [old, now] of match(between(baseMarks, bAt, bTo), between(targetMarks, tAt, tTo))) {
      if (isSameLine(old.line, now.line)) matched.set(old.start, now);
    }
  };
  for (const [old, now] of pairs) {
    const isKept = isSameLine(old.line, now.line) || (old.text === '\n' && isSameLine(old.line + 1, now.line + 1));
    if (!isKept) continue;
    matchMarksUntil(old.start, now.start);
    matched.set(old.start, now);
    [bAt, tAt] = [old.end, now.end];
  }
  matchMarksUntil(base.length, target.length);
  return matched;
}

/** Whether `resolveSimpleConflicts` has anything to do. */
export function hasSimpleConflicts(hunks: ConflictHunk[]): boolean {
  return hasNonConflictingForSide(hunks, 'all') || hunks.some(h => checkSimpleConflictHunk(h).canResolve);
}

/**
 * Resolves everything that needs no decision, in-place: the changes of only one side and the simple conflicts.
 */
export function resolveSimpleConflicts(hunks: ConflictHunk[]): { resolvedCount: number; remainingCount: number } {
  let { resolvedCount } = applyNonConflictingForSide(hunks, 'all');
  for (const h of hunks) {
    const res = checkSimpleConflictHunk(h);
    if (res.canResolve && res.lines) {
      h.resolved = true;
      h.chosen = 'custom';
      h.leftStatus = 'accepted';
      h.rightStatus = 'accepted';
      h.resultLines = res.lines;
      resolvedCount++;
    }
  }
  const remainingCount = hunks.filter(h => h.type === 'conflict' && !h.resolved).length;
  return { resolvedCount, remainingCount };
}

/**
 * Parses conflict hunks from file content on disk.
 * Supports standard 2-way conflict markers (<<<<<<<, =======, >>>>>>>)
 * and 3-way diff3 markers (<<<<<<<, |||||||, =======, >>>>>>>).
 */
export function parseConflictHunksFromText(
  fileOnDisk: string,
  yoursContent: string = '',
  theirsContent: string = '',
  baseContent: string = '',
): ConflictHunk[] {
  const hunks: ConflictHunk[] = [];
  let hunkId = 1;

  if (fileOnDisk.includes('<<<<<<<') && fileOnDisk.includes('=======')) {
    const lines = fileOnDisk.split(/\r?\n/);
    let currentCommon: string[] = [];
    let currentYours: string[] = [];
    let currentBase: string[] = [];
    let currentTheirs: string[] = [];
    let inOurs = false;
    let inBase = false;
    let inTheirs = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('<<<<<<<')) {
        if (currentCommon.length > 0) {
          hunks.push({
            id: hunkId++,
            type: 'common',
            commonLines: currentCommon,
          });
          currentCommon = [];
        }
        inOurs = true;
        inBase = false;
        inTheirs = false;
        currentYours = [];
        currentBase = [];
        currentTheirs = [];
      } else if (inOurs && line.startsWith('|||||||')) {
        inOurs = false;
        inBase = true;
        currentBase = [];
      } else if ((inOurs || inBase) && line.startsWith('=======')) {
        inOurs = false;
        inBase = false;
        inTheirs = true;
        currentTheirs = [];
      } else if (inTheirs && line.startsWith('>>>>>>>')) {
        inTheirs = false;
        hunks.push({
          id: hunkId++,
          type: 'conflict',
          yoursLines: currentYours,
          baseLines: currentBase.length > 0 || fileOnDisk.includes('|||||||') ? currentBase : undefined,
          theirsLines: currentTheirs,
          resolved: false,
          chosen: null,
          leftStatus: 'pending',
          rightStatus: 'pending',
          resultLines: [],
        });
        currentYours = [];
        currentBase = [];
        currentTheirs = [];
      } else {
        if (inOurs) {
          currentYours.push(line);
        } else if (inBase) {
          currentBase.push(line);
        } else if (inTheirs) {
          currentTheirs.push(line);
        } else {
          currentCommon.push(line);
        }
      }
    }

    if (currentCommon.length > 0) {
      hunks.push({
        id: hunkId++,
        type: 'common',
        commonLines: currentCommon,
      });
    }
    return hunks;
  }

  // Fallback if no conflict markers
  const yLines = yoursContent ? yoursContent.split(/\r?\n/) : [];
  const tLines = theirsContent ? theirsContent.split(/\r?\n/) : [];
  const bLines = baseContent ? baseContent.split(/\r?\n/) : undefined;

  if (yoursContent === theirsContent && yoursContent.length > 0) {
    return [{
      id: 1,
      type: 'common',
      commonLines: yLines,
    }];
  }

  return [{
    id: 1,
    type: 'conflict',
    yoursLines: yLines,
    baseLines: bLines,
    theirsLines: tLines,
    resolved: false,
    chosen: null,
    leftStatus: 'pending',
    rightStatus: 'pending',
    resultLines: [],
    changeKind: 'conflict',
    activeSide: 'both',
  }];
}

interface DiffEdit {
  baseStart: number;
  baseEnd: number;
  targetStart: number;
  targetEnd: number;
}

/** Above this many cells an exact line diff costs too much time and memory. */
const MAX_LCS_CELLS = 2_000_000;

function computeLineDiffEdits(base: string[], target: string[]): DiffEdit[] {
  const matches: Array<[number, number]> = [];
  matchLines(base, target, 0, base.length, 0, target.length, matches);
  matches.push([base.length, target.length]);

  const edits: DiffEdit[] = [];
  let curB = 0;
  let curT = 0;
  for (const [mb, mt] of matches) {
    if (mb > curB || mt > curT) {
      edits.push({ baseStart: curB, baseEnd: mb, targetStart: curT, targetEnd: mt });
    }
    curB = mb + 1;
    curT = mt + 1;
  }
  return edits;
}

/** Appends pairs of equal lines between the two ranges, in order. */
function matchLines(
  base: string[], target: string[],
  bStart: number, bEnd: number, tStart: number, tEnd: number,
  out: Array<[number, number]>,
): void {
  while (bStart < bEnd && tStart < tEnd && base[bStart] === target[tStart]) {
    out.push([bStart++, tStart++]);
  }
  let suffix = 0;
  while (bEnd > bStart && tEnd > tStart && base[bEnd - 1] === target[tEnd - 1]) {
    bEnd--;
    tEnd--;
    suffix++;
  }

  if (bStart < bEnd && tStart < tEnd) {
    if ((bEnd - bStart) * (tEnd - tStart) <= MAX_LCS_CELLS) {
      matchLongestCommon(base, target, bStart, bEnd, tStart, tEnd, out);
    } else {
      // Split at lines that occur once on both sides and diff the parts between them.
      // Without any, the whole part counts as changed: coarser, never wrong.
      let b = bStart;
      let t = tStart;
      const anchors = uniqueCommonLines(base, target, bStart, bEnd, tStart, tEnd);
      for (const [ab, at] of anchors) {
        matchLines(base, target, b, ab, t, at, out);
        out.push([ab, at]);
        b = ab + 1;
        t = at + 1;
      }
      if (anchors.length > 0) matchLines(base, target, b, bEnd, t, tEnd, out);
    }
  }

  for (let k = 0; k < suffix; k++) out.push([bEnd + k, tEnd + k]);
}

function matchLongestCommon(
  base: string[], target: string[],
  bStart: number, bEnd: number, tStart: number, tEnd: number,
  out: Array<[number, number]>,
): void {
  const m = bEnd - bStart;
  const n = tEnd - tStart;
  const cols = n + 1;
  const dp = new Uint32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const bLine = base[bStart + i];
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (bLine === target[tStart + j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (base[bStart + i] === target[tStart + j]) {
      out.push([bStart + i++, tStart + j++]);
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
}

/** The longest ordered run of lines that occur exactly once in both ranges (patience diff). */
function uniqueCommonLines(
  base: string[], target: string[],
  bStart: number, bEnd: number, tStart: number, tEnd: number,
): Array<[number, number]> {
  const uniqueIn = (lines: string[], start: number, end: number) => {
    const seen = new Map<string, number>(); // -1: more than once
    for (let k = start; k < end; k++) seen.set(lines[k], seen.has(lines[k]) ? -1 : k);
    return seen;
  };
  const inTarget = uniqueIn(target, tStart, tEnd);
  const pairs: Array<[number, number]> = [];
  for (const [line, b] of uniqueIn(base, bStart, bEnd)) {
    const t = inTarget.get(line) ?? -1;
    if (b !== -1 && t !== -1) pairs.push([b, t]);
  }
  pairs.sort((x, y) => x[0] - y[0]);

  // Longest increasing subsequence by target position
  const tails: number[] = [];
  const previous = new Array<number>(pairs.length);
  pairs.forEach(([, t], k) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < t) lo = mid + 1;
      else hi = mid;
    }
    previous[k] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = k;
  });
  const result: Array<[number, number]> = [];
  for (let k = tails.length > 0 ? tails[tails.length - 1] : -1; k !== -1; k = previous[k]) result.push(pairs[k]);
  return result.reverse();
}

function mapBaseRangeToTarget(
  bStart: number,
  bEnd: number,
  edits: DiffEdit[],
): [number, number] {
  let offsetBefore = 0;
  let deltaInside = 0;

  for (const e of edits) {
    if (e.baseEnd < bStart || (e.baseEnd === bStart && e.baseStart < bStart)) {
      offsetBefore += (e.targetEnd - e.targetStart) - (e.baseEnd - e.baseStart);
    } else if (e.baseStart < bEnd || (e.baseStart === bEnd && e.baseEnd === bEnd)) {
      // An edit that replaces lines starting at bEnd belongs to the next range; an insertion there to this one
      deltaInside += (e.targetEnd - e.targetStart) - (e.baseEnd - e.baseStart);
    }
  }

  const tStart = bStart + offsetBefore;
  const tEnd = bEnd + offsetBefore + deltaInside;
  return [tStart, tEnd];
}

/**
 * Computes IntelliJ-style 3-way merge hunks directly from Base, Yours, and Theirs contents.
 * Distinguishes between insertions (green), modifications (blue), and true conflicts (red).
 */
export function computeThreeWayHunks(
  baseContent: string,
  yoursContent: string,
  theirsContent: string,
): ConflictHunk[] {
  const baseLines = baseContent === '' ? [] : baseContent.split(/\r?\n/);
  const yoursLines = yoursContent === '' ? [] : yoursContent.split(/\r?\n/);
  const theirsLines = theirsContent === '' ? [] : theirsContent.split(/\r?\n/);

  const yoursEdits = computeLineDiffEdits(baseLines, yoursLines);
  const theirsEdits = computeLineDiffEdits(baseLines, theirsLines);
  const combined = [
    ...yoursEdits.map(e => ({ ...e })),
    ...theirsEdits.map(e => ({ ...e })),
  ].sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);

  const mergedRanges: Array<{ baseStart: number; baseEnd: number }> = [];
  for (const edit of combined) {
    const last = mergedRanges[mergedRanges.length - 1];
    if (!last) {
      mergedRanges.push({ baseStart: edit.baseStart, baseEnd: edit.baseEnd });
      continue;
    }
    const overlaps =
      edit.baseStart < last.baseEnd ||
      (edit.baseStart === last.baseEnd && (edit.baseStart === edit.baseEnd || last.baseStart === last.baseEnd));
    if (overlaps) {
      if (edit.baseEnd > last.baseEnd) {
        last.baseEnd = edit.baseEnd;
      }
    } else {
      mergedRanges.push({ baseStart: edit.baseStart, baseEnd: edit.baseEnd });
    }
  }

  const hunks: ConflictHunk[] = [];
  let hunkId = 1;
  let cursor = 0;

  for (const range of mergedRanges) {
    if (range.baseStart > cursor) {
      hunks.push({
        id: hunkId++,
        type: 'common',
        commonLines: baseLines.slice(cursor, range.baseStart),
      });
    }

    const [yStart, yEnd] = mapBaseRangeToTarget(range.baseStart, range.baseEnd, yoursEdits);
    const [tStart, tEnd] = mapBaseRangeToTarget(range.baseStart, range.baseEnd, theirsEdits);

    const baseSlice = baseLines.slice(range.baseStart, range.baseEnd);
    const yoursSlice = yoursLines.slice(yStart, yEnd);
    const theirsSlice = theirsLines.slice(tStart, tEnd);

    const yoursChanged = !areLinesEqual(baseSlice, yoursSlice);
    const theirsChanged = !areLinesEqual(baseSlice, theirsSlice);

    if (!yoursChanged && !theirsChanged) {
      if (baseSlice.length > 0) {
        hunks.push({
          id: hunkId++,
          type: 'common',
          commonLines: baseSlice,
        });
      }
    } else if (yoursChanged && theirsChanged && areLinesEqual(yoursSlice, theirsSlice)) {
      if (yoursSlice.length > 0) {
        hunks.push({
          id: hunkId++,
          type: 'common',
          commonLines: yoursSlice,
        });
      }
    } else if (yoursChanged && !theirsChanged) {
      hunks.push({
        id: hunkId++,
        type: 'conflict',
        baseLines: baseSlice,
        yoursLines: yoursSlice,
        theirsLines: theirsSlice,
        resolved: false,
        chosen: null,
        leftStatus: 'pending',
        rightStatus: 'ignored',
        resultLines: [...baseSlice],
        changeKind: baseSlice.length === 0 ? 'insert' : 'modify',
        activeSide: 'yours',
      });
    } else if (!yoursChanged && theirsChanged) {
      hunks.push({
        id: hunkId++,
        type: 'conflict',
        baseLines: baseSlice,
        yoursLines: yoursSlice,
        theirsLines: theirsSlice,
        resolved: false,
        chosen: null,
        leftStatus: 'ignored',
        rightStatus: 'pending',
        resultLines: [...baseSlice],
        changeKind: baseSlice.length === 0 ? 'insert' : 'modify',
        activeSide: 'theirs',
      });
    } else {
      hunks.push({
        id: hunkId++,
        type: 'conflict',
        baseLines: baseSlice,
        yoursLines: yoursSlice,
        theirsLines: theirsSlice,
        resolved: false,
        chosen: null,
        leftStatus: 'pending',
        rightStatus: 'pending',
        resultLines: [...baseSlice],
        changeKind: 'conflict',
        activeSide: 'both',
      });
    }

    cursor = range.baseEnd;
  }

  if (cursor < baseLines.length) {
    hunks.push({
      id: hunkId++,
      type: 'common',
      commonLines: baseLines.slice(cursor),
    });
  }

  return hunks;
}

/**
 * Where line `line` of the merge result is in the file on disk. That file may have conflict markers, or another
 * version of the line, so the closest line around it that both have tells the place.
 */
export function lineOnDisk(fileLines: string[], line: number, around: { first: number; lines: string[] }): number {
  const nearest = (text: string, at: number) => {
    let found = -1;
    fileLines.forEach((other, i) => {
      if (other === text && (found < 0 || Math.abs(i - at) < Math.abs(found - at))) found = i;
    });
    return found;
  };
  const clamp = (at: number) => Math.max(0, Math.min(at, fileLines.length - 1));
  for (let distance = 0; distance <= around.lines.length; distance++) {
    for (const at of distance === 0 ? [line] : [line - distance, line + distance]) {
      const text = around.lines[at - around.first];
      // Lines like `},` are everywhere, so they say nothing about the place of others
      if (text === undefined || (distance > 0 && text.trim().length < 4)) continue;
      const found = nearest(text, at);
      if (found >= 0) return clamp(found + line - at);
    }
  }
  return clamp(line);
}
