/** Edits of the result in the merge editor, without the page. */

export interface Point {
  /** Index of the line. */
  line: number;
  column: number;
}

export interface TextLine {
  id: number;
  text: string;
  hunkId?: number;
}

export const isBefore = (a: Point, b: Point) => a.line < b.line || (a.line === b.line && a.column < b.column);

export interface Replacement<L> {
  lines: L[];
  /** The hunks that gained, lost or changed lines. */
  hunkIds: Set<number>;
  /** Behind the new text. */
  caret: Point;
}

/**
 * Replaces the text between two points. The new lines belong to the hunk of the first one. A line that is
 * left whole stays the same object and keeps its hunk.
 */
export function replaceText<L extends TextLine>(
  lines: readonly L[],
  start: Point,
  end: Point,
  text: string,
  /** A new line, or a changed one that keeps its place. */
  withText: (line: L, text: string, isNew: boolean) => L,
): Replacement<L> {
  const first = lines[start.line];
  const last = lines[end.line];
  const parts = text.split(/\r\n|\r|\n/);
  const caret: Point = {
    line: start.line + parts.length - 1,
    column: parts.length === 1 ? start.column + text.length : parts[parts.length - 1].length,
  };
  parts[0] = first.text.slice(0, start.column) + parts[0];
  parts[parts.length - 1] += last.text.slice(end.column);

  let removed = lines.slice(start.line, end.line + 1);
  const keepsLast = removed.length !== parts.length && end.column === 0 && parts[parts.length - 1] === last.text;
  if (keepsLast) {
    removed = removed.slice(0, -1);
    parts.pop();
  }
  const added = parts.map((part, i) => {
    if (i > 0 || removed.length === 0) return withText(first, part, true);
    return part === first.text ? first : withText(first, part, false);
  });
  const hunkIds = new Set([...removed, ...added].flatMap((l) => (l.hunkId === undefined ? [] : [l.hunkId])));
  return {
    lines: [...lines.slice(0, start.line), ...added, ...lines.slice(start.line + removed.length)],
    hunkIds,
    caret,
  };
}

export type DeleteUnit = "character" | "word" | "line";

/** Where a deletion that starts at the caret ends. */
export function deleteTarget(lines: readonly TextLine[], at: Point, unit: DeleteUnit, forward: boolean): Point {
  const text = lines[at.line].text;
  if (forward) {
    if (at.column >= text.length) return at.line + 1 < lines.length ? { line: at.line + 1, column: 0 } : at;
    const rest = text.slice(at.column);
    const length = unit === "line" ? rest.length
      : unit === "word" ? rest.match(/^\s*(?:[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]+)?/u)![0].length
      : [...rest][0].length;
    return { line: at.line, column: at.column + length };
  }
  if (at.column === 0) return at.line > 0 ? { line: at.line - 1, column: lines[at.line - 1].text.length } : at;
  const before = text.slice(0, at.column);
  const length = unit === "line" ? before.length
    : unit === "word" ? before.match(/(?:[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]+)?\s*$/u)![0].length
    : [...before].pop()!.length;
  return { line: at.line, column: at.column - length };
}

export function textBetween(lines: readonly TextLine[], start: Point, end: Point): string {
  if (start.line === end.line) return lines[start.line].text.slice(start.column, end.column);
  return [
    lines[start.line].text.slice(start.column),
    ...lines.slice(start.line + 1, end.line).map((l) => l.text),
    lines[end.line].text.slice(0, end.column),
  ].join("\n");
}

/** What two versions of a line do not share: `from` to `to` in the old one became `text`. */
export function changedPart(before: string, after: string): { from: number; to: number; text: string } {
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from++;
  let end = 0;
  while (end < shorter - from && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { from, to: before.length - end, text: after.slice(from, after.length - end) };
}
