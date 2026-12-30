/** How many lines one hunk takes in the result and in one of the sides. */
export interface HunkLines {
  center: number;
  side: number;
}

/** Part of the pane above the point where the three panes are aligned. */
const ANCHOR = 0.4;
/** Lines of the result over which a side catches up after a block that is longer there. */
const CATCH_UP = 20;

/**
 * Maps positions in the result to the matching positions in one side, in lines, and back.
 * Every change starts at the same point on both sides. A block that is longer in the side passes by while the
 * lines after it scroll in the result, so nothing jumps.
 */
export class LineMap {
  private center = [0];
  private side = [0];

  constructor(hunks: HunkLines[]) {
    let center = 0;
    let side = 0;
    hunks.forEach((h, i) => {
      const extra = h.side - h.center;
      if (extra !== 0) {
        this.add(center, side);
        const next = hunks[i + 1];
        const room = next && next.side === next.center ? next.center : 0;
        const catchUp = extra > 0 ? Math.min(room, Math.max(0, Math.min(extra, CATCH_UP) - h.center)) : 0;
        this.add(center + h.center + catchUp, side + h.side + catchUp);
      }
      center += h.center;
      side += h.side;
    });
    this.add(center, side);
  }

  private add(center: number, side: number): void {
    this.center.push(center);
    this.side.push(side);
  }

  toSide(line: number): number {
    return interpolate(this.center, this.side, line);
  }

  toCenter(line: number): number {
    return interpolate(this.side, this.center, line);
  }
}

/** `xs` never decreases. Where several points have the same x, the last one counts. */
function interpolate(xs: number[], ys: number[], x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  if (hi === xs.length) return ys[lo] + (x - xs[lo]);
  return ys[lo] + ((x - xs[lo]) * (ys[hi] - ys[lo])) / (xs[hi] - xs[lo]);
}

/**
 * Where in a pane, in pixels from its top, the panes are aligned. It moves to the top and the bottom edge
 * at the ends, so that all panes reach their ends together.
 */
export function anchorOffset(scrollTop: number, viewport: number, content: number): number {
  const max = content - viewport;
  if (max <= 0) return 0;
  const top = Math.min(Math.max(scrollTop, 0), max);
  if (max < viewport) return (viewport * top) / max;
  const anchor = viewport * ANCHOR;
  return Math.max(Math.min(anchor, top), viewport - (max - top));
}

/** The scroll position that puts a point of the content at the anchor. */
export function scrollTopFor(y: number, viewport: number, content: number): number {
  let lo = 0;
  let hi = Math.max(0, content - viewport);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (mid + anchorOffset(mid, viewport, content) < y) lo = mid;
    else hi = mid;
  }
  return hi;
}
