import { state } from './state';
import { DiffBlock } from './types';

/** Lines with their line ending, so that a missing newline at the end of the file is kept. */
function toLines(content: string): string[] {
  return (content || '').match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

interface LineEdit { start: number; end: number; added: string[] }

/** Reads a patch into replacements of base lines [start, end), 0-based. */
function patchEdits(patch: string): LineEdit[] {
  const edits: LineEdit[] = [];
  let edit: LineEdit | null = null;
  let base = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let previous = '';
  for (const line of patch.split('\n')) {
    if (line.startsWith('\\')) {
      if (previous === '+' && edit) edit.added.push(edit.added.pop()!.slice(0, -1));
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
      if (!m) continue;
      oldLeft = Number(m[2] ?? 1);
      newLeft = Number(m[3] ?? 1);
      base = oldLeft === 0 ? Number(m[1]) : Number(m[1]) - 1;
      edit = null;
      continue;
    }
    previous = line[0];
    if (previous === '+' || previous === '-') {
      if (!edit) edits.push(edit = { start: base, end: base, added: [] });
      if (previous === '+') {
        edit.added.push(line.slice(1) + '\n');
        newLeft--;
      } else {
        edit.end = ++base;
        oldLeft--;
      }
    } else {
      edit = null;
      base++;
      oldLeft--;
      newLeft--;
    }
  }
  return edits;
}

function applyEdits(lines: string[], edits: LineEdit[], start = 0, end = lines.length): string[] {
  const result: string[] = [];
  let cur = start;
  for (const e of edits) {
    result.push(...lines.slice(cur, e.start), ...e.added);
    cur = e.end;
  }
  return result.concat(lines.slice(cur, end));
}

/** The base lines a block replaces, as [start, end), 0-based. */
function baseRange(b: DiffBlock): [number, number] {
  const start = Math.max(0, b.leftStart - 1);
  return [start, start + (b.delCount || 0)];
}

/**
 * Ticks the blocks that are in the index. The index must be the base with some of the blocks
 * applied, so look for the choice of blocks that gives exactly its content.
 */
export function markStagedBlocks(blocks: DiffBlock[], stagedDiff: string | undefined, baseContent: string): void {
  for (const b of blocks) b.staged = false;
  if (blocks.length === 0 || !stagedDiff?.trim()) return;

  const base = toLines(baseContent);
  const edits = patchEdits(stagedDiff);
  const index = applyEdits(base, edits);
  const sorted = [...blocks].sort((a, b) => a.leftStart - b.leftStart);
  const matchesAt = (pos: number, lines: string[]) => lines.every((l, k) => index[pos + k] === l);

  // steps[i]: positions in the index reachable after i blocks, with the choice that led there
  type Step = { from: number; staged: boolean };
  const steps: Map<number, Step>[] = [];
  let reachable = [0];
  let cur = 0;
  for (const b of sorted) {
    const [start, end] = baseRange(b);
    const common = base.slice(cur, start);
    const step = new Map<number, Step>();
    for (const from of reachable) {
      if (!matchesAt(from, common)) continue;
      const pos = from + common.length;
      for (const [lines, staged] of [[base.slice(start, end), false], [b.addedLines ?? [], true]] as const) {
        const next = pos + lines.length;
        if (!step.has(next) && matchesAt(pos, lines)) step.set(next, { from, staged });
      }
    }
    steps.push(step);
    reachable = [...step.keys()];
    cur = end;
  }
  const rest = base.slice(cur);
  let pos = index.length - rest.length;
  if (steps[steps.length - 1].has(pos) && matchesAt(pos, rest)) {
    for (let i = sorted.length - 1; i >= 0; i--) {
      const step = steps[i].get(pos)!;
      sorted[i].staged = step.staged;
      pos = step.from;
    }
    return;
  }

  // Something else is staged too, such as single lines of a block. Tick only whole blocks.
  for (const b of sorted) {
    const [start, end] = baseRange(b);
    const inside = edits.filter(e => e.start <= end && e.end >= start);
    const isContained = inside.length > 0 && inside.every(e => e.start >= start && e.end <= end);
    b.staged = isContained && applyEdits(base, inside, start, end).join('') === (b.addedLines ?? []).join('');
  }
}

export function buildStagedContent(
  baseContent: string,
  currentContent: string,
  blocks: DiffBlock[]
): string {
  const base = toLines(baseContent);
  const current = toLines(currentContent);
  const edits = blocks
    .filter(b => b.staged)
    .sort((a, b) => a.leftStart - b.leftStart)
    .map(b => {
      const [start, end] = baseRange(b);
      return { start, end, added: current.slice(b.rightStart - 1, b.rightStart - 1 + (b.addCount || 0)) };
    });
  return applyEdits(base, edits).join('');
}

export function parseDiffData(rawDiff: string): void {
  state.baseLines = state.baseContent ? state.baseContent.split('\n') : [];
  state.currentLines = state.currentContent ? state.currentContent.split('\n') : [];

  const L_total = state.baseLines.length;
  const R_total = state.currentLines.length;

  if (!rawDiff || !rawDiff.trim()) {
    if (L_total === 0 && R_total > 0) {
      state.blocks = [{
        id: 0,
        type: 'add',
        leftStart: 1,
        leftEnd: 1,
        isLeftEmpty: true,
        rightStart: 1,
        rightEnd: R_total,
        isRightEmpty: false,
        staged: false,
        patchContent: ''
      }];
    } else if (R_total === 0 && L_total > 0) {
      state.blocks = [{
        id: 0,
        type: 'del',
        leftStart: 1,
        leftEnd: L_total,
        isLeftEmpty: false,
        rightStart: 1,
        rightEnd: 1,
        isRightEmpty: true,
        staged: false,
        patchContent: ''
      }];
    } else {
      state.blocks = [];
    }
    return;
  }

  const lines = rawDiff.split('\n');
  const hunks: any[] = [];
  let currentHunk: any = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('@@')) {
      const match = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (match) {
        currentHunk = {
          header: line,
          oldStart: parseInt(match[1], 10),
          oldCount: match[2] !== undefined ? parseInt(match[2], 10) : 1,
          newStart: parseInt(match[3], 10),
          newCount: match[4] !== undefined ? parseInt(match[4], 10) : 1,
          diffLines: [],
          noNewlineAt: new Set<number>(),
          rawLines: [line]
        };
        hunks.push(currentHunk);
      }
    } else if (currentHunk) {
      currentHunk.rawLines.push(line);
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
        currentHunk.diffLines.push(line);
      } else if (line.startsWith('\\')) {
        currentHunk.noNewlineAt.add(currentHunk.diffLines.length - 1);
      }
    }
  }

  // Fallback: reconstruct minimal lines from hunks if full content failed to load
  if (state.baseLines.length === 0 && state.currentLines.length === 0 && hunks.length > 0) {
    const recBase: string[] = [];
    const recCurr: string[] = [];
    for (const hunk of hunks) {
      while (recBase.length < hunk.oldStart - 1) {
        recBase.push('');
      }
      while (recCurr.length < hunk.newStart - 1) {
        recCurr.push('');
      }
      for (const dl of hunk.diffLines) {
        if (dl.startsWith(' ')) {
          recBase.push(dl.slice(1));
          recCurr.push(dl.slice(1));
        } else if (dl.startsWith('-')) {
          recBase.push(dl.slice(1));
        } else if (dl.startsWith('+')) {
          recCurr.push(dl.slice(1));
        }
      }
    }
    state.baseLines = recBase;
    state.currentLines = recCurr;
  }

  const blocks: DiffBlock[] = [];
  hunks.forEach((hunk) => {
    let bLine = hunk.oldStart;
    let cLine = hunk.newStart;
    let dIdx = 0;

    while (dIdx < hunk.diffLines.length) {
      const d = hunk.diffLines[dIdx];
      if (d.startsWith(' ')) {
        bLine++;
        cLine++;
        dIdx++;
      } else {
        const startLeft = bLine;
        const startRight = cLine;
        let delCount = 0;
        let addCount = 0;
        const addedLines: string[] = [];

        while (dIdx < hunk.diffLines.length && (hunk.diffLines[dIdx].startsWith('-') || hunk.diffLines[dIdx].startsWith('+'))) {
          const cur = hunk.diffLines[dIdx];
          if (cur.startsWith('-')) {
            delCount++;
            bLine++;
          } else if (cur.startsWith('+')) {
            addCount++;
            cLine++;
            addedLines.push(cur.slice(1) + (hunk.noNewlineAt.has(dIdx) ? '' : '\n'));
          }
          dIdx++;
        }

        let blockType: 'add' | 'del' | 'mod' = 'mod';
        if (delCount > 0 && addCount === 0) blockType = 'del';
        else if (addCount > 0 && delCount === 0) blockType = 'add';
        else blockType = 'mod';

        let patch = `--- a/${state.filePath}\n+++ b/${state.filePath}\n${hunk.header}\n`;
        hunk.rawLines.slice(1).forEach((l: string) => { patch += l + '\n'; });

        const bObj: DiffBlock = {
          id: blocks.length,
          type: blockType,
          leftStart: startLeft,
          leftEnd: delCount > 0 ? (startLeft + delCount - 1) : startLeft,
          isLeftEmpty: delCount === 0,
          rightStart: startRight,
          rightEnd: addCount > 0 ? (startRight + addCount - 1) : startRight,
          isRightEmpty: addCount === 0,
          delCount,
          addCount,
          addedLines,
          staged: false,
          patchContent: patch
        };
        blocks.push(bObj);
      }
    }
  });

  markStagedBlocks(blocks, state.stagedDiff, state.baseContent);
  state.blocks = blocks;
}
