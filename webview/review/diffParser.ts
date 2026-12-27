import { LINE_HEIGHT, state } from './state';
import { DiffBlock, ScrollSegment } from './types';
import { highlightCode, computeWordDiff } from '../shared/syntaxHighlight';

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
      state.segments = [{
        leftY: 0,
        rightY: 0,
        hLeft: 0,
        hRight: R_total * LINE_HEIGHT,
        isDiff: true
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
      state.segments = [{
        leftY: 0,
        rightY: 0,
        hLeft: L_total * LINE_HEIGHT,
        hRight: 0,
        isDiff: true
      }];
    } else {
      state.blocks = [];
      state.segments = [{
        leftY: 0,
        rightY: 0,
        hLeft: L_total * LINE_HEIGHT,
        hRight: R_total * LINE_HEIGHT,
        isDiff: false
      }];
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
  state.segments = buildSegments(hunks, L_total, R_total);
}

export function buildSegments(hunks: any[], L_total: number, R_total: number): ScrollSegment[] {
  const segments: ScrollSegment[] = [];
  let curL = 1;
  let curR = 1;

  hunks.forEach((hunk) => {
    // 1. Common unchanged code before hunk
    const commonCount = Math.min(
      Math.max(0, hunk.oldStart - curL),
      Math.max(0, hunk.newStart - curR)
    );
    if (commonCount > 0) {
      segments.push({
        leftY: (curL - 1) * LINE_HEIGHT,
        rightY: (curR - 1) * LINE_HEIGHT,
        hLeft: commonCount * LINE_HEIGHT,
        hRight: commonCount * LINE_HEIGHT,
        isDiff: false
      });
      curL += commonCount;
      curR += commonCount;
    }

    if (curL < hunk.oldStart) {
      const diffL = hunk.oldStart - curL;
      segments.push({
        leftY: (curL - 1) * LINE_HEIGHT,
        rightY: (curR - 1) * LINE_HEIGHT,
        hLeft: diffL * LINE_HEIGHT,
        hRight: 0,
        isDiff: true
      });
      curL += diffL;
    }
    if (curR < hunk.newStart) {
      const diffR = hunk.newStart - curR;
      segments.push({
        leftY: (curL - 1) * LINE_HEIGHT,
        rightY: (curR - 1) * LINE_HEIGHT,
        hLeft: 0,
        hRight: diffR * LINE_HEIGHT,
        isDiff: true
      });
      curR += diffR;
    }

    // 2. Inside hunk: walk diff lines
    let dIdx = 0;
    while (dIdx < hunk.diffLines.length) {
      const d = hunk.diffLines[dIdx];
      if (d.startsWith(' ')) {
        let ctxCount = 0;
        while (dIdx < hunk.diffLines.length && hunk.diffLines[dIdx].startsWith(' ')) {
          ctxCount++;
          dIdx++;
        }
        segments.push({
          leftY: (curL - 1) * LINE_HEIGHT,
          rightY: (curR - 1) * LINE_HEIGHT,
          hLeft: ctxCount * LINE_HEIGHT,
          hRight: ctxCount * LINE_HEIGHT,
          isDiff: false
        });
        curL += ctxCount;
        curR += ctxCount;
      } else {
        let delCount = 0;
        let addCount = 0;
        while (dIdx < hunk.diffLines.length && (hunk.diffLines[dIdx].startsWith('-') || hunk.diffLines[dIdx].startsWith('+'))) {
          if (hunk.diffLines[dIdx].startsWith('-')) delCount++;
          else if (hunk.diffLines[dIdx].startsWith('+')) addCount++;
          dIdx++;
        }
        segments.push({
          leftY: (curL - 1) * LINE_HEIGHT,
          rightY: (curR - 1) * LINE_HEIGHT,
          hLeft: delCount * LINE_HEIGHT,
          hRight: addCount * LINE_HEIGHT,
          isDiff: true
        });
        curL += delCount;
        curR += addCount;
      }
    }
  });

  // 3. Trailing common lines after last hunk
  const remL = Math.max(0, L_total - curL + 1);
  const remR = Math.max(0, R_total - curR + 1);
  const trailingCommon = Math.max(remL, remR);
  if (trailingCommon > 0) {
    segments.push({
      leftY: (curL - 1) * LINE_HEIGHT,
      rightY: (curR - 1) * LINE_HEIGHT,
      hLeft: remL * LINE_HEIGHT,
      hRight: remR * LINE_HEIGHT,
      isDiff: false
    });
  }

  return segments;
}

export function mapLeftToRight(sLeft: number): number {
  if (sLeft <= 0 || state.segments.length === 0) return 0;
  for (let i = 0; i < state.segments.length; i++) {
    const seg = state.segments[i];
    if (sLeft >= seg.leftY && sLeft <= seg.leftY + seg.hLeft) {
      if (!seg.isDiff) {
        return seg.rightY + (sLeft - seg.leftY);
      } else {
        if (seg.hLeft === 0 || seg.hRight === 0) {
          return seg.rightY;
        }
        const ratio = (sLeft - seg.leftY) / seg.hLeft;
        return seg.rightY + ratio * seg.hRight;
      }
    }
  }
  const last = state.segments[state.segments.length - 1];
  return last ? (last.rightY + last.hRight) : sLeft;
}

export function mapRightToLeft(sRight: number): number {
  if (sRight <= 0 || state.segments.length === 0) return 0;
  for (let i = 0; i < state.segments.length; i++) {
    const seg = state.segments[i];
    if (sRight >= seg.rightY && sRight <= seg.rightY + seg.hRight) {
      if (!seg.isDiff) {
        return seg.leftY + (sRight - seg.rightY);
      } else {
        if (seg.hRight === 0 || seg.hLeft === 0) {
          return seg.leftY;
        }
        const ratio = (sRight - seg.rightY) / seg.hRight;
        return seg.leftY + ratio * seg.hLeft;
      }
    }
  }
  const last = state.segments[state.segments.length - 1];
  return last ? (last.leftY + last.hLeft) : sRight;
}

export interface RenderLineItem {
  id: string | number;
  isSpacer: boolean;
  lineNum?: number;
  rowClass: string;
  html: string;
  text: string;
  blockId?: number;
}

export interface AlignedRenderResult {
  leftLines: RenderLineItem[];
  rightLines: RenderLineItem[];
  alignedBlocks: DiffBlock[];
  totalAlignedLines: number;
}

export function computeAlignedRenderLines(
  baseLines: string[],
  currentLines: string[],
  blocks: DiffBlock[],
  highlightWords: boolean
): AlignedRenderResult {
  const leftLines: RenderLineItem[] = [];
  const rightLines: RenderLineItem[] = [];
  const alignedBlocks: DiffBlock[] = (blocks || []).map(b => ({ ...b }));

  let curL = 1;
  let curR = 1;
  let visualLine = 1;

  for (let bIdx = 0; bIdx < alignedBlocks.length; bIdx++) {
    const b = alignedBlocks[bIdx];

    // 1. Common unchanged lines before this block
    while (curL < b.leftStart && curL <= baseLines.length) {
      const lText = baseLines[curL - 1] ?? '';
      const rText = curR <= currentLines.length ? (currentLines[curR - 1] ?? '') : '';

      leftLines.push({
        id: `l-${curL}`,
        isSpacer: false,
        lineNum: curL,
        rowClass: 'editor-line',
        html: highlightCode(lText),
        text: lText,
      });

      rightLines.push({
        id: `r-${curR}`,
        isSpacer: false,
        lineNum: curR,
        rowClass: 'editor-line',
        html: highlightCode(rText),
        text: rText,
      });

      curL++;
      curR++;
      visualLine++;
    }

    // 2. Block diff lines
    b.visualStart = visualLine;

    const delCount = b.delCount ?? (b.isLeftEmpty ? 0 : (b.leftEnd - b.leftStart + 1));
    const addCount = b.addCount ?? (b.isRightEmpty ? 0 : (b.rightEnd - b.rightStart + 1));
    const maxCount = Math.max(delCount, addCount);

    for (let i = 0; i < maxCount; i++) {
      // Left side
      if (i < delCount) {
        const lNum = curL;
        const lText = baseLines[lNum - 1] ?? '';
        let rowClass = 'editor-line';
        let html = '';

        if (b.type === 'del') {
          rowClass += ' line-del';
          html = highlightCode(lText);
        } else if (b.type === 'mod') {
          rowClass += ' line-mod';
          if (highlightWords) {
            const rOffset = i;
            const rNum = b.rightStart + rOffset;
            const rText = (rNum <= b.rightEnd && currentLines[rNum - 1] !== undefined)
              ? currentLines[rNum - 1]
              : '';
            const wDiff = computeWordDiff(lText, rText);
            html = wDiff.leftHtml;
          } else {
            html = highlightCode(lText);
          }
        }

        leftLines.push({
          id: `l-${lNum}`,
          isSpacer: false,
          lineNum: lNum,
          rowClass,
          html,
          text: lText,
          blockId: b.id,
        });
        curL++;
      } else {
        // Spacer on left (for additions on right)
        leftLines.push({
          id: `l-sp-${visualLine}`,
          isSpacer: true,
          rowClass: 'editor-line line-spacer',
          html: '&nbsp;',
          text: '',
          blockId: b.id,
        });
      }

      // Right side
      if (i < addCount) {
        const rNum = curR;
        const rText = currentLines[rNum - 1] ?? '';
        let rowClass = 'editor-line';
        let html = '';

        if (b.type === 'add') {
          rowClass += ' line-add';
          html = highlightCode(rText);
        } else if (b.type === 'mod') {
          rowClass += ' line-mod';
          if (highlightWords) {
            const lOffset = i;
            const lNum = b.leftStart + lOffset;
            const lText = (lNum <= b.leftEnd && baseLines[lNum - 1] !== undefined)
              ? baseLines[lNum - 1]
              : '';
            const wDiff = computeWordDiff(lText, rText);
            html = wDiff.rightHtml;
          } else {
            html = highlightCode(rText);
          }
        }

        rightLines.push({
          id: `r-${rNum}`,
          isSpacer: false,
          lineNum: rNum,
          rowClass,
          html,
          text: rText,
          blockId: b.id,
        });
        curR++;
      } else {
        // Spacer on right (for deletions on left)
        rightLines.push({
          id: `r-sp-${visualLine}`,
          isSpacer: true,
          rowClass: 'editor-line line-spacer',
          html: '&nbsp;',
          text: '',
          blockId: b.id,
        });
      }

      visualLine++;
    }

    b.visualEnd = visualLine - 1;
  }

  // 3. Trailing common lines after all blocks
  while (curL <= baseLines.length || curR <= currentLines.length) {
    const hasL = curL <= baseLines.length;
    const hasR = curR <= currentLines.length;

    const lText = hasL ? (baseLines[curL - 1] ?? '') : '';
    const rText = hasR ? (currentLines[curR - 1] ?? '') : '';

    leftLines.push({
      id: hasL ? `l-${curL}` : `l-sp-${visualLine}`,
      isSpacer: !hasL,
      lineNum: hasL ? curL : undefined,
      rowClass: hasL ? 'editor-line' : 'editor-line line-spacer',
      html: hasL ? highlightCode(lText) : '&nbsp;',
      text: lText,
    });

    rightLines.push({
      id: hasR ? `r-${curR}` : `r-sp-${visualLine}`,
      isSpacer: !hasR,
      lineNum: hasR ? curR : undefined,
      rowClass: hasR ? 'editor-line' : 'editor-line line-spacer',
      html: hasR ? highlightCode(rText) : '&nbsp;',
      text: rText,
    });

    curL++;
    curR++;
    visualLine++;
  }

  return {
    leftLines,
    rightLines,
    alignedBlocks,
    totalAlignedLines: visualLine - 1,
  };
}
