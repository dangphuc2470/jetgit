<script lang="ts">
  import { flushSync, onMount, tick, untrack } from "svelte";
  import { highlightCode, tokenize } from "$shared/syntaxHighlight";
  import { getVsCodeApi, postMessage } from "$shared/vscodeApi";
  import type { ConflictHunk, ExtensionToMergeMessage, MergeBlame, MergeSide } from "$shared/protocol";
  import {
    applyNonConflictingForSide,
    hasNonConflictingForSide,
    hasSimpleConflicts,
    resolveSimpleConflicts,
    type NonConflictingSide,
  } from "$mergeResolveUtil";
  import { changedPart, deleteTarget, isBefore, replaceText, textBetween, type DeleteUnit, type Point } from "./resultText";
  import BlameHover, { type Hovered } from "./BlameHover.svelte";
  import MergeToolbar from "./MergeToolbar.svelte";
  import { LineMap, anchorOffset, scrollTopFor } from "../shared/scrollSync";

  const LINE_HEIGHT = 20;
  const GUTTER_WIDTH = 44;
  /** The browser skips the chunks outside the screen, which keeps long files fast. */
  const CHUNK = 50;

  interface ComputedBlock {
    id: number;
    hunk: ConflictHunk;
    leftStart: number;
    leftEnd: number;
    leftCount: number;
    rightStart: number;
    rightEnd: number;
    rightCount: number;
    centerStart: number;
    centerEnd: number;
    centerCount: number;
    resolved: boolean;
    chosen: "yours" | "theirs" | "custom" | "ignored" | null;
    leftStatus: "pending" | "accepted" | "ignored";
    rightStatus: "pending" | "accepted" | "ignored";
    changeKind: "conflict" | "insert" | "modify";
    activeSide: "yours" | "theirs" | "both";
    /** Shown next to the result once it differs from the base. */
    marked: boolean;
  }

  interface RenderLine {
    id: number;
    /** Only for the sides. The result is numbered by the style sheet, so that a new line does not change all lines after it. */
    lineNo: number;
    text: string;
    html?: string;
    extraClass: string;
    hunkId?: number;
  }

  function buildInlineDiffPair(
    leftText: string,
    rightText: string,
    spanClass: string,
  ): { leftHtml: string; rightHtml: string } {
    if (leftText === rightText) {
      return { leftHtml: highlightCode(leftText), rightHtml: highlightCode(rightText) };
    }
    const leftTokens = tokenize(leftText);
    const rightTokens = tokenize(rightText);

    let start = 0;
    while (start < leftTokens.length && start < rightTokens.length && leftTokens[start] === rightTokens[start]) {
      start++;
    }
    let endLeft = leftTokens.length - 1;
    let endRight = rightTokens.length - 1;
    while (endLeft >= start && endRight >= start && leftTokens[endLeft] === rightTokens[endRight]) {
      endLeft--;
      endRight--;
    }

    const renderSide = (tokens: string[], endIdx: number): string => {
      if (start > endIdx) {
        return highlightCode(tokens.join(""));
      }
      const prefix = tokens.slice(0, start).join("");
      const changed = tokens.slice(start, endIdx + 1).join("");
      const suffix = tokens.slice(endIdx + 1).join("");
      return `${highlightCode(prefix)}<span class="${spanClass}">${highlightCode(changed)}</span>${highlightCode(suffix)}`;
    };

    return {
      leftHtml: renderSide(leftTokens, endLeft),
      rightHtml: renderSide(rightTokens, endRight),
    };
  }

  let lineIdCounter = 1;

  interface RibbonItem {
    id: number;
    leftD: string;
    leftTopD: string;
    leftBottomD: string;
    rightD: string;
    rightTopD: string;
    rightBottomD: string;
    leftRibbonClass: string;
    rightRibbonClass: string;
    showLeft: boolean;
    showRight: boolean;
    leftBtnY: number;
    rightBtnY: number;
    resolved: boolean;
    chosen: "yours" | "theirs" | "custom" | "ignored" | null;
    leftStatus: "pending" | "accepted" | "ignored";
    rightStatus: "pending" | "accepted" | "ignored";
    changeKind: "conflict" | "insert" | "modify";
  }

  let filePath = $state("");
  let fileName = $state("");
  let yoursBranch = $state("Current version");
  let theirsBranch = $state("Incoming version");
  /** Not reactive in depth: every change ends with new lines and blocks. */
  let hunks = $state.raw<ConflictHunk[]>([]);
  let currentConflictIndex = $state(0);

  let leftLines = $state.raw<RenderLine[]>([]);
  let centerLines = $state.raw<RenderLine[]>([]);
  let rightLines = $state.raw<RenderLine[]>([]);
  let conflictBlocks = $state.raw<ComputedBlock[]>([]);
  let isAppendMode = $state(false);

  let leftEditor: HTMLElement | null = $state(null);
  let centerEditor: HTMLElement | null = $state(null);
  let rightEditor: HTMLElement | null = $state(null);

  let sLeft = $state(0);
  let sCenter = $state(0);
  let sRight = $state(0);
  /** Scrolled sideways, so the line numbers must stay in place. */
  let isShifted = $state({ center: false, right: false });
  let viewportHeight = $state(0);
  let activeMarkerHunkId = $state<number | null>(null);

  let blameOn = $state<Record<MergeSide, boolean>>({ left: false, right: false });
  let blames = $state.raw<Record<MergeSide, MergeBlame | null>>({ left: null, right: null });
  let blameMenu = $state<{ side: MergeSide; x: number; y: number } | null>(null);
  let blameHover = $state.raw<Hovered | null>(null);
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let blameDefaultUsed = false;

  const WIDTHS_KEY = "jetgit_merge_blame_widths";
  /** In pixels. 0 follows the settings. */
  let blameWidths = $state<Record<MergeSide, number>>(savedWidths());
  let resizing = $state<MergeSide | null>(null);

  function savedWidths(): Record<MergeSide, number> {
    try {
      const saved = JSON.parse(localStorage.getItem(WIDTHS_KEY) || "{}");
      return { left: Number(saved.left) || 0, right: Number(saved.right) || 0 };
    } catch {
      return { left: 0, right: 0 };
    }
  }

  function setBlameWidth(side: MergeSide, width: number, save: boolean) {
    blameWidths[side] = width;
    if (!save) return;
    try {
      localStorage.setItem(WIDTHS_KEY, JSON.stringify(blameWidths));
    } catch {}
  }

  function blameWidth(side: MergeSide): string {
    const blame = blames[side];
    if (!blame) return "0px";
    return blameWidths[side] ? `${blameWidths[side]}px` : `${blame.nameLength + 12}ch`;
  }

  function startResize(side: MergeSide, e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const grip = e.currentTarget as HTMLElement;
    const pane = grip.closest<HTMLElement>(".editor-pane")!;
    const from = pane.querySelector(".blame-cell")?.getBoundingClientRect().width;
    if (!from) return;
    // The date stays visible, with the space of one character on both sides
    const date = pane.querySelector(".blame-date")?.getBoundingClientRect().width ?? 0;
    const min = Math.max(40, (date * 10) / 8);
    const max = pane.clientWidth - 44 - 80;
    // The left pane has the column at its right edge, so it grows the other way
    const direction = side === "left" ? -1 : 1;
    const startX = e.clientX;
    let width = 0;
    grip.setPointerCapture(e.pointerId);
    resizing = side;
    const move = (ev: PointerEvent) => {
      if (ev.clientX === startX && !width) return;
      width = Math.round(Math.max(min, Math.min(from + direction * (ev.clientX - startX), max)));
      setBlameWidth(side, width, false);
    };
    const end = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("lostpointercapture", end);
      resizing = null;
      if (width) setBlameWidth(side, width, true);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", end);
  }

  function setBlame(side: MergeSide, on: boolean) {
    blameOn[side] = on;
    if (on) postMessage({ type: "showBlame", payload: { filePath, side } });
    else blames = { ...blames, [side]: null };
  }

  /** Shows the commit after a short rest on its cell, like the editor. */
  function hoverBlame(commit: Hovered["commit"], e: PointerEvent) {
    const cell = e.currentTarget as HTMLElement;
    clearTimeout(hoverTimer);
    if (e.buttons || blameMenu) return;
    hoverTimer = setTimeout(() => {
      if (cell.isConnected) blameHover = { commit, cell: cell.getBoundingClientRect() };
    }, 300);
  }

  /** Leaves time to move the mouse onto the popup. */
  function leaveBlame() {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(hideBlameHover, 200);
  }

  function hideBlameHover() {
    clearTimeout(hoverTimer);
    blameHover = null;
  }

  function showCommit(hash: string) {
    hideBlameHover();
    postMessage({ type: "showCommit", payload: hash });
  }

  /** Opens the file at the line of the caret, or else at the middle of the screen. */
  function jumpToSource() {
    if (!filePath || !centerEditor) return;
    const middle = Math.floor((centerEditor.scrollTop + centerEditor.clientHeight / 2) / LINE_HEIGHT);
    const line = selectedRange()?.focus.line ?? Math.min(middle, centerLines.length - 1);
    const first = Math.max(0, line - 30);
    const lines = centerLines.slice(first, line + 31).map((l) => l.text);
    postMessage({ type: "jumpToSource", payload: { filePath, line, around: { first, lines } } });
  }

  function openBlameMenu(side: MergeSide, e: MouseEvent) {
    e.preventDefault();
    hideBlameHover();
    if (!blameOn[side]) postMessage({ type: "prepareBlame", payload: { filePath, side } });
    blameMenu = {
      side,
      x: Math.min(e.clientX, window.innerWidth - 170),
      y: Math.min(e.clientY, window.innerHeight - 40),
    };
  }

  let remainingConflicts = $derived(
    conflictBlocks.filter((b) => !b.resolved && b.changeKind === "conflict").length
  );

  let currentHunksList = $derived(conflictBlocks.map((b) => b.hunk));
  let canApplyLeft = $derived(hasNonConflictingForSide(currentHunksList, "left"));
  let canApplyAll = $derived(hasNonConflictingForSide(currentHunksList, "all"));
  let canApplyRight = $derived(hasNonConflictingForSide(currentHunksList, "right"));
  let canResolveSimple = $derived(hasSimpleConflicts(currentHunksList));

  let activeMarkerBlock = $derived(
    activeMarkerHunkId !== null
      ? conflictBlocks.find((b) => b.id === activeMarkerHunkId) || null
      : null
  );

  function getSideRibbonClass(
    changeKind: "conflict" | "insert" | "modify",
    status: "pending" | "accepted" | "ignored",
  ): string {
    if (status === "accepted") {
      return changeKind === "modify" ? "modify-ribbon resolved" : "insert-ribbon resolved";
    }
    if (status === "ignored") {
      return "conflict-ribbon ignored";
    }
    if (changeKind === "insert") return "insert-ribbon";
    if (changeKind === "modify") return "modify-ribbon";
    return "conflict-ribbon";
  }

  let ribbons = $derived.by(() => {
    const W = GUTTER_WIDTH;
    const items: RibbonItem[] = [];

    const onScreen = (y1: number, y2: number) => y2 > 0 && y1 < viewportHeight;

    for (const b of conflictBlocks) {
      // Left -> Center
      const ly1 = (b.leftStart - 1) * LINE_HEIGHT - sLeft;
      const ly2 = b.leftCount === 0 ? ly1 + 2 : b.leftEnd * LINE_HEIGHT - sLeft;
      const cy1 = (b.centerStart - 1) * LINE_HEIGHT - sCenter;
      const cy2 = b.centerCount === 0 ? cy1 + 2 : b.centerEnd * LINE_HEIGHT - sCenter;

      // Center <- Right
      const ry1 = (b.rightStart - 1) * LINE_HEIGHT - sRight;
      const ry2 = b.rightCount === 0 ? ry1 + 2 : b.rightEnd * LINE_HEIGHT - sRight;

      const centerOnScreen = onScreen(cy1, cy2);
      const showLeft = b.activeSide !== "theirs" && (centerOnScreen || onScreen(ly1, ly2));
      const showRight = b.activeSide !== "yours" && (centerOnScreen || onScreen(ry1, ry2));
      if (!showLeft && !showRight) continue;

      const leftD = `M 0,${ly1} L 6,${ly1} C 16,${ly1} ${W - 16},${cy1} ${W - 6},${cy1} L ${W},${cy1} L ${W},${cy2} L ${W - 6},${cy2} C ${W - 16},${cy2} 16,${ly2} 6,${ly2} L 0,${ly2} Z`;
      const leftTopD = `M 0,${ly1} L 6,${ly1} C 16,${ly1} ${W - 16},${cy1} ${W - 6},${cy1} L ${W},${cy1}`;
      const leftBottomD = `M 0,${ly2} L 6,${ly2} C 16,${ly2} ${W - 16},${cy2} ${W - 6},${cy2} L ${W},${cy2}`;

      const rightD = `M 0,${cy1} L 6,${cy1} C 16,${cy1} ${W - 16},${ry1} ${W - 6},${ry1} L ${W},${ry1} L ${W},${ry2} L ${W - 6},${ry2} C ${W - 16},${ry2} 16,${cy2} 6,${cy2} L 0,${cy2} Z`;
      const rightTopD = `M 0,${cy1} L 6,${cy1} C 16,${cy1} ${W - 16},${ry1} ${W - 6},${ry1} L ${W},${ry1}`;
      const rightBottomD = `M 0,${cy2} L 6,${cy2} C 16,${cy2} ${W - 16},${ry2} ${W - 6},${ry2} L ${W},${ry2}`;


      const leftRibbonClass = getSideRibbonClass(b.changeKind, b.leftStatus);
      const rightRibbonClass = getSideRibbonClass(b.changeKind, b.rightStatus);

      // The buttons stay in view while a part of their block does
      const buttonY = (y1: number, y2: number) => Math.max(Math.min(0, y2 - LINE_HEIGHT), y1) + 2;
      const leftBtnY = buttonY(ly1, ly2);
      const rightBtnY = buttonY(ry1, ry2);

      items.push({
        id: b.id,
        leftD,
        leftTopD,
        leftBottomD,
        rightD,
        rightTopD,
        rightBottomD,
        leftRibbonClass,
        rightRibbonClass,
        showLeft,
        showRight,
        leftBtnY,
        rightBtnY,
        resolved: b.resolved,
        chosen: b.chosen,
        leftStatus: b.leftStatus,
        rightStatus: b.rightStatus,
        changeKind: b.changeKind,
      });
    }

    return items;
  });

  /** Unchanged lines stay the same objects, so nothing is computed or drawn again for them. */
  function reuse(before: RenderLine[], after: RenderLine[]): RenderLine[] {
    const byId = new Map(before.map((l) => [l.id, l]));
    return after.map((l) => {
      const old = byId.get(l.id);
      const isSame =
        old &&
        old.text === l.text &&
        old.lineNo === l.lineNo &&
        old.html === l.html &&
        old.extraClass === l.extraClass &&
        old.hunkId === l.hunkId;
      return isSame ? old : l;
    });
  }

  function rebuildLines() {
    // Lines that stay keep their ids, and with them their elements
    const oldIds = new Map<number, number[]>();
    for (const l of centerLines) {
      const ids = oldIds.get(l.hunkId!);
      if (ids) ids.push(l.id);
      else oldIds.set(l.hunkId!, [l.id]);
    }
    const centerId = (hunkId: number, i: number) => oldIds.get(hunkId)?.[i] ?? lineIdCounter++;
    const nextLeft: RenderLine[] = [];
    const nextCenter: RenderLine[] = [];
    const nextRight: RenderLine[] = [];
    const nextBlocks: ComputedBlock[] = [];

    let leftNo = 1;
    let centerNo = 1;
    let rightNo = 1;

    for (const hunk of hunks) {
      if (hunk.type === "common") {
        for (const text of hunk.commonLines || []) {
          nextLeft.push({ id: leftNo, lineNo: leftNo++, text, extraClass: "" });
          nextRight.push({ id: rightNo, lineNo: rightNo++, text, extraClass: "" });
        }
        (hunk.resultLines ?? hunk.commonLines ?? []).forEach((text, i) => {
          nextCenter.push({ id: centerId(hunk.id, i), lineNo: 0, text, extraClass: "", hunkId: hunk.id });
          centerNo++;
        });
      } else if (hunk.type === "conflict") {
        const yLines = hunk.yoursLines || [];
        const tLines = hunk.theirsLines || [];
        const changeKind = hunk.changeKind || "conflict";
        const activeSide = hunk.activeSide || "both";

        const pendingLineClass =
          changeKind === "insert"
            ? "line-insert"
            : changeKind === "modify"
              ? "line-modify"
              : "line-conflict";
        const resolvedToneClass =
          changeKind === "insert"
            ? "resolved-insert"
            : changeKind === "modify"
              ? "resolved-modify"
              : "resolved-conflict";

        const getSideLineClass = (
          status: "pending" | "accepted" | "ignored" | undefined,
          idx: number,
          len: number,
        ): string => {
          if (status === "accepted") {
            const parts = [resolvedToneClass];
            if (idx === 0) parts.push("line-resolved-top");
            if (idx === len - 1) parts.push("line-resolved-bottom");
            return parts.join(" ");
          }
          if (status === "ignored") return "";
          return pendingLineClass;
        };

        const centerLinesToRender =
          hunk.resultLines !== undefined && hunk.resultLines !== null
            ? hunk.resultLines
            : hunk.baseLines || [];

        const leftHtmlList: (string | undefined)[] = new Array(yLines.length).fill(undefined);
        const rightHtmlList: (string | undefined)[] = new Array(tLines.length).fill(undefined);
        const centerHtmlList: (string | undefined)[] = new Array(centerLinesToRender.length).fill(undefined);

        if (changeKind === "modify") {
          if (activeSide === "yours" && hunk.leftStatus === "pending" && yLines.length === centerLinesToRender.length) {
            for (let i = 0; i < yLines.length; i++) {
              const pair = buildInlineDiffPair(yLines[i], centerLinesToRender[i], "diff-word-modify");
              leftHtmlList[i] = pair.leftHtml;
              centerHtmlList[i] = pair.rightHtml;
            }
          } else if (activeSide === "theirs" && hunk.rightStatus === "pending" && tLines.length === centerLinesToRender.length) {
            for (let i = 0; i < tLines.length; i++) {
              const pair = buildInlineDiffPair(centerLinesToRender[i], tLines[i], "diff-word-modify");
              centerHtmlList[i] = pair.leftHtml;
              rightHtmlList[i] = pair.rightHtml;
            }
          }
        } else if (changeKind === "conflict") {
          if (hunk.leftStatus === "pending" && yLines.length === centerLinesToRender.length) {
            for (let i = 0; i < yLines.length; i++) {
              const pair = buildInlineDiffPair(yLines[i], centerLinesToRender[i], "diff-word-conflict");
              leftHtmlList[i] = pair.leftHtml;
            }
          }
          if (hunk.rightStatus === "pending" && tLines.length === centerLinesToRender.length) {
            for (let i = 0; i < tLines.length; i++) {
              const pair = buildInlineDiffPair(centerLinesToRender[i], tLines[i], "diff-word-conflict");
              rightHtmlList[i] = pair.rightHtml;
            }
          }
        }

        const leftStart = leftNo;
        for (let i = 0; i < yLines.length; i++) {
          nextLeft.push({
            id: leftNo,
            lineNo: leftNo++,
            text: yLines[i],
            html: leftHtmlList[i],
            extraClass: getSideLineClass(hunk.leftStatus, i, yLines.length),
          });
        }
        const leftEnd = leftNo - 1;

        const rightStart = rightNo;
        for (let i = 0; i < tLines.length; i++) {
          nextRight.push({
            id: rightNo,
            lineNo: rightNo++,
            text: tLines[i],
            html: rightHtmlList[i],
            extraClass: getSideLineClass(hunk.rightStatus, i, tLines.length),
          });
        }
        const rightEnd = rightNo - 1;

        const centerStart = centerNo;
        const leftHandled = hunk.leftStatus !== "pending";
        const rightHandled = hunk.rightStatus !== "pending";
        const isResolved = Boolean(hunk.resolved || (leftHandled && rightHandled));
        const hasResultChange =
          hunk.leftStatus === "accepted" ||
          hunk.rightStatus === "accepted" ||
          hunk.chosen === "custom";
        for (let i = 0; i < centerLinesToRender.length; i++) {
          let centerClass = pendingLineClass;
          if (isResolved) {
            if (hunk.chosen === "ignored") {
              centerClass = "";
            } else {
              const parts = [resolvedToneClass];
              if (i === 0) parts.push("line-resolved-top");
              if (i === centerLinesToRender.length - 1) parts.push("line-resolved-bottom");
              centerClass = parts.join(" ");
            }
          }
          nextCenter.push({
            id: centerId(hunk.id, i),
            lineNo: 0,
            text: centerLinesToRender[i],
            html: centerHtmlList[i],
            extraClass: centerClass,
            hunkId: hunk.id,
          });
        }
        const centerCount = centerLinesToRender.length;
        centerNo += centerCount;
        const centerEnd = centerNo - 1;

        nextBlocks.push({
          id: hunk.id,
          hunk,
          leftStart,
          leftEnd: Math.max(leftStart, leftEnd),
          leftCount: yLines.length,
          rightStart,
          rightEnd: Math.max(rightStart, rightEnd),
          rightCount: tLines.length,
          centerStart,
          centerEnd: Math.max(centerStart, centerEnd),
          centerCount,
          resolved: isResolved,
          chosen: hunk.chosen || null,
          leftStatus: hunk.leftStatus || "pending",
          rightStatus: hunk.rightStatus || "pending",
          changeKind,
          activeSide,
          marked: hasResultChange,
        });
      }
    }

    leftLines = reuse(leftLines, nextLeft);
    centerLines = reuse(centerLines, nextCenter);
    rightLines = reuse(rightLines, nextRight);
    conflictBlocks = nextBlocks;
  }

  function updateHunkResolved(hunk: ConflictHunk) {
    const isBothHandled = hunk.leftStatus !== "pending" && hunk.rightStatus !== "pending";
    hunk.resolved = isBothHandled;
    if (isBothHandled) {
      if (hunk.leftStatus === "accepted" && hunk.rightStatus === "accepted") {
        hunk.chosen = "custom";
      } else if (hunk.leftStatus === "accepted") {
        hunk.chosen = "yours";
      } else if (hunk.rightStatus === "accepted") {
        hunk.chosen = "theirs";
      } else {
        hunk.chosen = "ignored";
      }
    } else {
      hunk.chosen = null;
    }
  }

  function acceptLeft(id: number) {
    const hunk = hunks.find((h) => h.id === id);
    if (!hunk) return;
    remember([hunk]);
    hunk.leftStatus = "accepted";
    if (hunk.rightStatus === "accepted") {
      hunk.resultLines = [...(hunk.yoursLines || []), ...(hunk.theirsLines || [])];
    } else {
      hunk.resultLines = [...(hunk.yoursLines || [])];
    }
    updateHunkResolved(hunk);
    rebuildLines();
  }

  function ignoreLeft(id: number) {
    const hunk = hunks.find((h) => h.id === id);
    if (!hunk) return;
    remember([hunk]);
    hunk.leftStatus = "ignored";
    if (hunk.rightStatus === "accepted") {
      hunk.resultLines = [...(hunk.theirsLines || [])];
    } else if (hunk.rightStatus === "ignored") {
      hunk.resultLines = hunk.activeSide && hunk.activeSide !== "both"
        ? [...(hunk.baseLines || [])]
        : [];
    }
    updateHunkResolved(hunk);
    rebuildLines();
  }

  function acceptRight(id: number) {
    const hunk = hunks.find((h) => h.id === id);
    if (!hunk) return;
    remember([hunk]);
    hunk.rightStatus = "accepted";
    if (hunk.leftStatus === "accepted") {
      hunk.resultLines = [...(hunk.yoursLines || []), ...(hunk.theirsLines || [])];
    } else {
      hunk.resultLines = [...(hunk.theirsLines || [])];
    }
    updateHunkResolved(hunk);
    rebuildLines();
  }

  function ignoreRight(id: number) {
    const hunk = hunks.find((h) => h.id === id);
    if (!hunk) return;
    remember([hunk]);
    hunk.rightStatus = "ignored";
    if (hunk.leftStatus === "accepted") {
      hunk.resultLines = [...(hunk.yoursLines || [])];
    } else if (hunk.leftStatus === "ignored") {
      hunk.resultLines = hunk.activeSide && hunk.activeSide !== "both"
        ? [...(hunk.baseLines || [])]
        : [];
    }
    updateHunkResolved(hunk);
    rebuildLines();
  }

  function revertHunk(id: number) {
    const hunk = hunks.find((h) => h.id === id);
    if (!hunk) return;
    remember([hunk]);
    if (hunk.activeSide === "yours") {
      hunk.leftStatus = "pending";
      hunk.rightStatus = "ignored";
    } else if (hunk.activeSide === "theirs") {
      hunk.leftStatus = "ignored";
      hunk.rightStatus = "pending";
    } else {
      hunk.leftStatus = "pending";
      hunk.rightStatus = "pending";
    }
    hunk.resolved = false;
    hunk.chosen = null;
    hunk.resultLines = [...(hunk.baseLines || [])];
    activeMarkerHunkId = null;
    rebuildLines();
  }

  function toggleMarkerPopup(hunkId: number, e: MouseEvent) {
    e.stopPropagation();
    activeMarkerHunkId = activeMarkerHunkId === hunkId ? null : hunkId;
  }

  function copyBaseText(hunkId: number) {
    const hunk = hunks.find((h) => h.id === hunkId);
    if (!hunk) return;
    const text = (hunk.baseLines || []).join("\n");
    navigator.clipboard?.writeText(text).catch(() => {});
    activeMarkerHunkId = null;
  }

  function scrollToFirstUnresolved() {
    const firstUnresolved = conflictBlocks.findIndex((b) => !b.resolved);
    if (firstUnresolved !== -1) {
      currentConflictIndex = firstUnresolved;
      const target = conflictBlocks[currentConflictIndex];
      if (target && centerEditor) {
        scrollToBlock(target);
      }
    }
  }

  function handleApplyNonConflicting(side: NonConflictingSide) {
    activeMarkerHunkId = null;
    remember(hunks.filter((h) => h.type === "conflict"));
    const { resolvedCount } = applyNonConflictingForSide(hunks, side);
    if (resolvedCount === 0) undoSteps.pop();
    rebuildLines();
    if (resolvedCount > 0) {
      scrollToFirstUnresolved();
    }
  }

  function handleResolveSimpleConflicts() {
    activeMarkerHunkId = null;
    remember(hunks.filter((h) => h.type === "conflict"));
    const { resolvedCount } = resolveSimpleConflicts(hunks);
    if (resolvedCount === 0) undoSteps.pop();
    rebuildLines();
    if (resolvedCount > 0) {
      scrollToFirstUnresolved();
    }
  }

  function jumpConflict(direction: number) {
    if (conflictBlocks.length === 0) return;
    currentConflictIndex = (currentConflictIndex + direction + conflictBlocks.length) % conflictBlocks.length;
    const target = conflictBlocks[currentConflictIndex];
    if (target && centerEditor) {
      scrollToBlock(target);
    }
  }

  function getMergedContent(): string {
    finishComposition();
    return centerLines.map((l) => l.text).join("\n");
  }

  function handleApply() {
    if (remainingConflicts > 0) {
      const confirmed = window.confirm(
        `There are ${remainingConflicts} unresolved conflict${remainingConflicts > 1 ? "s" : ""} remaining.\nDo you want to apply the merged content anyway?`
      );
      if (!confirmed) return;
    }
    const content = getMergedContent();
    postMessage({
      type: "applyMerge",
      payload: {
        filePath,
        content,
      },
    });
  }

  function handleCancel() {
    finishComposition();
    if (undoSteps.length > 0) {
      const confirmed = window.confirm("Discard all merge resolutions and close?");
      if (!confirmed) return;
    }
    postMessage({ type: "cancelMerge" });
  }

  // The result is one editable text. Only an input method changes the page itself; every other input is
  // applied to `centerLines`, which are then drawn.

  type HunkState = Pick<ConflictHunk, "resolved" | "chosen" | "leftStatus" | "rightStatus" | "resultLines">;
  interface Selected {
    anchor: Point;
    focus: Point;
  }
  interface Step {
    hunks: { hunk: ConflictHunk; state: HunkState }[];
    /** Missing when a side was taken: then the block is shown, not the caret. */
    selected: Selected | null;
    /** Typing goes on in the same step while it continues here. */
    typing?: { kind: "insert" | "delete"; at: Point; time: number };
  }

  const MAX_STEPS = 200;
  const TYPING_PAUSE = 1000;
  let undoSteps: Step[] = [];
  let redoSteps: Step[] = [];
  let resultText: HTMLElement | null = $state(null);
  let composing: { line: number } | null = null;

  const stateOf = ({ resolved, chosen, leftStatus, rightStatus, resultLines }: ConflictHunk): HunkState => ({
    resolved,
    chosen,
    leftStatus,
    rightStatus,
    resultLines,
  });

  /** Call before changing hunks. Their arrays of lines must be replaced, not changed. */
  function remember(changing: ConflictHunk[], selected: Selected | null = null) {
    undoSteps.push({ hunks: changing.map((hunk) => ({ hunk, state: stateOf(hunk) })), selected });
    if (undoSteps.length > MAX_STEPS) undoSteps.shift();
    redoSteps = [];
  }

  function travel(from: Step[], to: Step[]) {
    finishComposition();
    const step = from.pop();
    if (!step) return;
    const selected = step.selected && selectedRange();
    to.push({ hunks: step.hunks.map(({ hunk }) => ({ hunk, state: stateOf(hunk) })), selected });
    for (const { hunk, state } of step.hunks) Object.assign(hunk, state);
    activeMarkerHunkId = null;
    rebuildLines();
    flushSync();
    if (step.selected && resultText?.contains(document.activeElement)) {
      select(step.selected.anchor, step.selected.focus);
      return;
    }
    const ids = new Set(step.hunks.map(({ hunk }) => hunk.id));
    const changed = conflictBlocks.filter((b) => ids.has(b.id));
    const isInView = (b: ComputedBlock) =>
      b.centerEnd * LINE_HEIGHT > sCenter && (b.centerStart - 1) * LINE_HEIGHT < sCenter + viewportHeight;
    if (changed.length > 0 && !changed.some(isInView)) scrollToBlock(changed[0]);
  }

  const lineElement = (line: number) =>
    resultText?.children[Math.floor(line / CHUNK)]?.children[line % CHUNK] as HTMLElement | undefined;
  const indexIn = (element: Element) => [...element.parentElement!.children].indexOf(element);
  const lineOf = (row: Element) => indexIn(row.parentElement!) * CHUNK + indexIn(row);
  const contentElement = (line: number) => lineElement(line)?.firstElementChild as HTMLElement | null | undefined;

  function pointAt(node: Node, offset: number): Point | null {
    if (!resultText?.contains(node) || centerLines.length === 0) return null;
    const element = node instanceof Element ? node : node.parentElement!;
    const row = element.closest<HTMLElement>(".editor-line");
    if (row) {
      const line = lineOf(row);
      const content = row.firstElementChild!;
      if (!content.contains(node)) return { line, column: offset === 0 ? 0 : centerLines[line].text.length };
      const range = document.createRange();
      range.selectNodeContents(content);
      range.setEnd(node, offset);
      return { line, column: range.toString().length };
    }
    // Between lines: the start of the next one, or the end of the text
    const next = [...node.childNodes].slice(offset).find((n): n is Element => n instanceof Element);
    const nextRow = next?.matches(".editor-line") ? next : next?.querySelector(".editor-line");
    if (nextRow) return { line: lineOf(nextRow), column: 0 };
    const rows = element.querySelectorAll<HTMLElement>(".editor-line");
    const line = rows.length > 0 ? lineOf(rows[rows.length - 1]) : centerLines.length - 1;
    return { line, column: centerLines[line].text.length };
  }

  function selectedRange(): Selected | null {
    const selection = window.getSelection();
    if (!selection?.anchorNode || !selection.focusNode) return null;
    const anchor = pointAt(selection.anchorNode, selection.anchorOffset);
    const focus = pointAt(selection.focusNode, selection.focusOffset);
    return anchor && focus && { anchor, focus };
  }

  const inOrder = ({ anchor, focus }: Selected): [Point, Point] => (isBefore(focus, anchor) ? [focus, anchor] : [anchor, focus]);

  function placeOf({ line, column }: Point): [Node, number] | null {
    const content = contentElement(line);
    if (!content) return null;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    let left = column;
    let last: Text | null = null;
    while (walker.nextNode()) {
      last = walker.currentNode as Text;
      if (left <= last.length) return [last, left];
      left -= last.length;
    }
    return last ? [last, last.length] : [content, 0];
  }

  function select(anchor: Point, focus: Point) {
    const from = placeOf(anchor);
    const to = placeOf(focus);
    if (!from || !to || !centerEditor) return;
    window.getSelection()?.setBaseAndExtent(...from, ...to);
    // Bring the caret into view
    const top = focus.line * LINE_HEIGHT;
    if (top < centerEditor.scrollTop) centerEditor.scrollTop = top;
    else if (top + 2 * LINE_HEIGHT > centerEditor.scrollTop + centerEditor.clientHeight) {
      centerEditor.scrollTop = top + 2 * LINE_HEIGHT - centerEditor.clientHeight;
    }
    const range = document.createRange();
    range.setStart(...to);
    const caret = range.getClientRects()[0];
    if (!caret) {
      if (focus.column === 0) centerEditor.scrollLeft = 0;
      return;
    }
    const pane = centerEditor.getBoundingClientRect();
    if (caret.left < pane.left + 60) centerEditor.scrollLeft -= pane.left + 60 - caret.left;
    else if (caret.left > pane.right - 30) centerEditor.scrollLeft += caret.left - pane.right + 30;
  }

  /** Puts `text` in place of the range, and the caret behind it. */
  function edit(start: Point, end: Point, text: string, kind?: "insert" | "delete") {
    const removed = textBetween(centerLines, start, end);
    if (removed === text) return;
    const result = replaceText(centerLines, start, end, text, (line, newText, isNew) => ({
      ...line,
      id: isNew ? lineIdCounter++ : line.id,
      text: newText,
      html: undefined,
    }));
    const touched = hunks.filter((h) => result.hunkIds.has(h.id));

    const now = Date.now();
    const last = undoSteps[undoSteps.length - 1];
    const isAt = (p: Point) => last?.typing?.at.line === p.line && last.typing.at.column === p.column;
    const continues =
      last?.typing !== undefined &&
      last.typing.kind === kind &&
      now - last.typing.time < TYPING_PAUSE &&
      (isAt(start) || (kind === "delete" && isAt(end))) &&
      !removed.includes("\n") &&
      touched.every((h) => last.hunks.some((s) => s.hunk === h));
    if (!continues) remember(touched, selectedRange());
    undoSteps[undoSteps.length - 1].typing = kind && { kind, at: result.caret, time: now };
    redoSteps = [];

    const byHunk = new Map<number, string[]>(touched.map((h) => [h.id, []]));
    for (const l of result.lines) byHunk.get(l.hunkId!)?.push(l.text);
    for (const hunk of touched) {
      hunk.resultLines = byHunk.get(hunk.id)!;
      if (hunk.type === "common") continue;
      // Writing in a block settles it: taking a side afterwards would throw the text away
      hunk.resolved = true;
      hunk.chosen = "custom";
      if (hunk.leftStatus === "pending") hunk.leftStatus = "accepted";
      if (hunk.rightStatus === "pending") hunk.rightStatus = "accepted";
    }
    centerLines = result.lines;
    if (touched.some((h) => h.type === "conflict")) rebuildLines();
    else updateCenterRanges();
    flushSync();
    select(result.caret, result.caret);
  }

  const DELETES: Record<string, [DeleteUnit, boolean]> = {
    deleteContentBackward: ["character", false],
    deleteContentForward: ["character", true],
    deleteWordBackward: ["word", false],
    deleteWordForward: ["word", true],
    deleteSoftLineBackward: ["line", false],
    deleteSoftLineForward: ["line", true],
    deleteHardLineBackward: ["line", false],
    deleteHardLineForward: ["line", true],
  };

  function handleBeforeInput(e: InputEvent) {
    // The input method writes to the page; the text is read when it is done
    if (composing || e.isComposing || e.inputType === "insertCompositionText") return;
    e.preventDefault();
    const selected = selectedRange();
    if (!selected) return;
    let [start, end] = inOrder(selected);
    const isCollapsed = !isBefore(start, end);
    const deletion = DELETES[e.inputType];
    if (deletion) {
      if (isCollapsed) {
        const target = deleteTarget(centerLines, start, ...deletion);
        [start, end] = deletion[1] ? [start, target] : [target, end];
      }
      edit(start, end, "", isCollapsed ? "delete" : undefined);
    } else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
      const indent = centerLines[start.line].text.slice(0, start.column).match(/^\s*/)![0];
      edit(start, end, `\n${indent}`);
    } else if (e.inputType === "insertText" || e.inputType === "insertReplacementText") {
      const target = e.getTargetRanges()[0];
      const from = target && pointAt(target.startContainer, target.startOffset);
      const to = target && pointAt(target.endContainer, target.endOffset);
      if (from && to && isBefore(from, to)) [start, end] = [from, to];
      edit(start, end, e.data ?? e.dataTransfer?.getData("text/plain") ?? "", "insert");
    }
  }

  function handleResultKeyDown(e: KeyboardEvent) {
    // Tab writes spaces, as in the diff viewer
    if (e.key === "Tab" && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const selected = selectedRange();
      if (!selected || e.shiftKey) return;
      edit(...inOrder(selected), "  ", "insert");
    }
    // On a Mac the browser would scroll to the ends of the file
    if ((e.key === "Home" || e.key === "End") && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const selected = selectedRange();
      if (!selected) return;
      const { line, column } = selected.focus;
      const text = centerLines[line].text;
      const indent = text.length - text.trimStart().length;
      const to = { line, column: e.key === "End" ? text.length : column === indent ? 0 : indent };
      select(e.shiftKey ? selected.anchor : to, to);
    }
    // An input method would merge the elements of the selected lines, so they go first
    if (e.keyCode === 229 && !composing && !/^(Arrow|Shift|Home|End|Page)/.test(e.key)) {
      const selected = selectedRange();
      if (selected && selected.anchor.line !== selected.focus.line) edit(...inOrder(selected), "");
    }
  }

  function handleCompositionStart() {
    const selected = selectedRange();
    composing = selected && { line: selected.focus.line };
  }

  /** Takes over what an input method wrote. */
  function finishComposition() {
    if (!composing) return;
    const { line } = composing;
    composing = null;
    const content = contentElement(line);
    const before = centerLines[line];
    if (!content || !before) return;
    const caret = selectedRange()?.focus;
    const after = content.textContent ?? "";
    const { from, to, text } = changedPart(before.text, after);
    edit({ line, column: from }, { line, column: to }, text, "insert");
    // The page has the text already, but not as we draw it
    contentElement(line)!.innerHTML = htmlOf(centerLines[line]);
    const column = caret?.line === line ? caret.column : from + text.length;
    select({ line, column }, { line, column });
    const step = undoSteps[undoSteps.length - 1];
    if (step?.typing) step.typing.at = { line, column };
  }

  function handleCopy(e: ClipboardEvent) {
    const selected = selectedRange();
    if (!selected) return;
    const [start, end] = inOrder(selected);
    if (!isBefore(start, end)) return;
    e.preventDefault();
    e.clipboardData?.setData("text/plain", textBetween(centerLines, start, end));
    if (e.type === "cut") edit(start, end, "");
  }

  function handlePaste(e: ClipboardEvent) {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain");
    const selected = selectedRange();
    if (text && selected) edit(...inOrder(selected), text);
  }

  const htmlOf = (line: RenderLine) => (line.html ?? highlightCode(line.text)) || "<br>";

  /** Draws a line itself, as an input method may have replaced the nodes that Svelte would look for. */
  function drawn(node: HTMLElement, html: string) {
    node.innerHTML = html;
    return {
      update(next: string) {
        if (next !== html) node.innerHTML = html = next;
      },
    };
  }

  function countCenterLines(): Map<number, number> {
    const counts = new Map<number, number>();
    for (const l of centerLines) if (l.hunkId) counts.set(l.hunkId, (counts.get(l.hunkId) || 0) + 1);
    return counts;
  }

  function updateCenterRanges() {
    const counts = countCenterLines();
    const blocks = new Map(conflictBlocks.map((b) => [b.id, b]));
    let next = 1;
    for (const hunk of hunks) {
      const count = counts.get(hunk.id) || 0;
      const b = blocks.get(hunk.id);
      if (b) blocks.set(hunk.id, { ...b, centerStart: next, centerEnd: Math.max(next, next + count - 1), centerCount: count });
      next += count;
    }
    conflictBlocks = conflictBlocks.map((b) => blocks.get(b.id)!);
  }

  // Scrolling: the panes stay aligned at one point of the screen, whatever the lengths of the blocks above it

  let lineMaps = $derived.by(() => {
    const counts = countCenterLines();
    const lines = (side: "yoursLines" | "theirsLines") =>
      hunks.map((h) => ({
        center: counts.get(h.id) || 0,
        side: (h.type === "common" ? h.commonLines : h[side])?.length || 0,
      }));
    return { left: new LineMap(lines("yoursLines")), right: new LineMap(lines("theirsLines")) };
  });

  /** The positions we gave the panes. Their scroll events come later and must not be taken for the user's. */
  const placed = new WeakMap<HTMLElement, number>();
  let animation = 0;

  function place(pane: HTMLElement | null, top: number) {
    if (!pane) return;
    pane.scrollTop = top;
    placed.set(pane, pane.scrollTop);
  }

  function syncFrom(source: HTMLElement) {
    placed.set(source, source.scrollTop);
    const anchor = anchorOffset(source.scrollTop, source.clientHeight, source.scrollHeight);
    const line = (source.scrollTop + anchor) / LINE_HEIGHT;
    const { left, right } = lineMaps;
    const center = source === leftEditor ? left.toCenter(line) : source === rightEditor ? right.toCenter(line) : line;
    if (source !== centerEditor) place(centerEditor, center * LINE_HEIGHT - anchor);
    if (source !== leftEditor) place(leftEditor, left.toSide(center) * LINE_HEIGHT - anchor);
    if (source !== rightEditor) place(rightEditor, right.toSide(center) * LINE_HEIGHT - anchor);
    readPositions();
  }

  function readPositions() {
    if (blameHover || hoverTimer) hideBlameHover();
    sLeft = leftEditor?.scrollTop || 0;
    sCenter = centerEditor?.scrollTop || 0;
    sRight = rightEditor?.scrollTop || 0;
    viewportHeight = centerEditor?.clientHeight || 0;
  }

  function handleScroll(pane: HTMLElement) {
    if (pane === centerEditor) isShifted.center = pane.scrollLeft > 0;
    else if (pane === rightEditor) isShifted.right = pane.scrollLeft > 0;
    const expected = placed.get(pane);
    if (expected !== undefined && Math.abs(pane.scrollTop - expected) < 1) return;
    syncFrom(pane);
  }

  function handleWheel(pane: HTMLElement, e: WheelEvent) {
    if (e.ctrlKey || e.metaKey) return;
    // We scroll, not the browser: it would move this pane at least one frame before the others
    e.preventDefault();
    cancelAnimationFrame(animation);
    const unit = e.deltaMode === 1 ? LINE_HEIGHT : e.deltaMode === 2 ? pane.clientHeight : 1;
    const sideways = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (sideways) {
      pane.scrollLeft += (e.deltaX || e.deltaY) * unit;
    } else if (e.deltaY !== 0) {
      pane.scrollTop += e.deltaY * unit;
      syncFrom(pane);
    }
  }

  function scrollToBlock(block: ComputedBlock) {
    const pane = centerEditor;
    if (!pane) return;
    cancelAnimationFrame(animation);
    const from = pane.scrollTop;
    const to = scrollTopFor((block.centerStart - 1) * LINE_HEIGHT, pane.clientHeight, pane.scrollHeight);
    const start = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, Math.max(0, (now - start) / 200));
      pane.scrollTop = from + (to - from) * (1 - (1 - p) ** 3);
      syncFrom(pane);
      if (p < 1) animation = requestAnimationFrame(step);
    };
    animation = requestAnimationFrame(step);
  }

  // Taking or dropping a block changes the length of the result
  $effect(() => {
    lineMaps;
    untrack(() => centerEditor && syncFrom(centerEditor));
  });

  function chunksOf(lines: RenderLine[]): RenderLine[][] {
    const chunks: RenderLine[][] = [];
    for (let i = 0; i < lines.length; i += CHUNK) chunks.push(lines.slice(i, i + CHUNK));
    return chunks;
  }

  /**
   * Only the chunks near the screen have their blame cells and the width of them: with all, showing and resizing
   * would lag. Those off the screen are also hidden from the accessibility tree, which many Mac apps (window managers, input
   * methods) turn on: Chromium goes through all of it on each frame of scrolling.
   */
  const chunkAt = (y: number) => Math.floor(y / (CHUNK * LINE_HEIGHT));
  // Numbers, so that scrolling inside a chunk updates nothing
  let leftChunk = $derived(chunkAt(sLeft));
  let centerChunk = $derived(chunkAt(sCenter));
  let rightChunk = $derived(chunkAt(sRight));
  let chunksOnScreen = $derived(chunkAt(viewportHeight) + 1);
  const isOnScreen = (chunk: number, first: number) => chunk >= first && chunk <= first + chunksOnScreen;
  const isNear = (chunk: number, first: number) => chunk >= first - 1 && chunk <= first + chunksOnScreen + 1;
  let leftWidth = $derived(widthOf(leftLines));
  let centerWidth = $derived(widthOf(centerLines));
  let rightWidth = $derived(widthOf(rightLines));

  const columnsOf = new WeakMap<RenderLine, number>();

  /** Keeps the width of the pane while its longest line is not on the screen. */
  function widthOf(lines: RenderLine[]): string {
    let longest = 0;
    for (const l of lines) {
      let columns = columnsOf.get(l);
      if (columns === undefined) {
        columns = 0;
        for (const ch of l.text) columns += ch === "\t" ? 8 - (columns % 8) : ch.codePointAt(0)! >= 0x1100 ? 2 : 1;
        columnsOf.set(l, columns);
      }
      longest = Math.max(longest, columns);
    }
    return `calc(${longest}ch + 74px)`;
  }

  onMount(() => {
    const messageListener = (event: MessageEvent<ExtensionToMergeMessage>) => {
      const msg = event.data;
      if (msg.type === "loadMergeData") {
        const data = msg.payload;
        filePath = data.filePath;
        // Tells the extension which file to open again after a window reload
        getVsCodeApi()?.setState({ filePath });
        fileName = data.fileName;
        yoursBranch = data.yoursBranch || "Current version";
        theirsBranch = data.theirsBranch || "Incoming version";
        hunks = data.hunks || [];
        undoSteps = [];
        redoSteps = [];
        composing = null;
        centerLines = [];
        rebuildLines();
        blames = { left: null, right: null };
        blameMenu = null;
        if (!blameDefaultUsed && data.showBlame) blameOn = { left: true, right: true };
        blameDefaultUsed = true;
        for (const side of ["left", "right"] as const) if (blameOn[side]) setBlame(side, true);
        const firstUnresolved = conflictBlocks.findIndex((b) => !b.resolved);
        if (firstUnresolved !== -1) {
          currentConflictIndex = firstUnresolved;
          const target = conflictBlocks[currentConflictIndex];
          if (target && centerEditor) {
            tick().then(() => scrollToBlock(target));
          }
        }
      } else if (msg.type === "settingsUpdate") {
        for (const side of ["left", "right"] as const) if (blameOn[side]) setBlame(side, true);
      } else if (msg.type === "mergeBlame") {
        const { side, blame } = msg.payload;
        if (msg.payload.filePath !== filePath || !blameOn[side]) return;
        blames = { ...blames, [side]: blame };
        if (!blame) blameOn[side] = false;
      } else if (msg.type === "themeTokens") {
        const tokens = msg.payload;
        if (tokens) {
          let styleEl = document.getElementById("dynamic-syntax-tokens");
          if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.id = "dynamic-syntax-tokens";
            document.head.appendChild(styleEl);
          }
          const mapped: Record<string, string> = {
            ...tokens,
            const: tokens.const ?? tokens.constVal,
            var: tokens.var ?? tokens.varVal,
          };
          let css = ":root {\n";
          for (const [k, v] of Object.entries(mapped)) {
            if (v) {
              css += `  --syn-${k}: ${v};\n`;
            }
          }
          css += "}\n";
          styleEl.textContent = css;
        }
      }
    };

    const keyListener = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (key === "z" || key === "y")) {
        e.preventDefault();
        if (key === "y" || e.shiftKey) travel(redoSteps, undoSteps);
        else travel(undoSteps, redoSteps);
      } else if (e.key === "F4") {
        e.preventDefault();
        jumpToSource();
      } else if (e.key === "F7") {
        e.preventDefault();
        jumpConflict(e.shiftKey ? -1 : 1);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        handleApply();
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (blameHover) {
          hideBlameHover();
        } else if (blameMenu) {
          blameMenu = null;
        } else if (activeMarkerHunkId !== null) {
          activeMarkerHunkId = null;
        } else {
          handleCancel();
        }
      }
    };

    const updateModifierState = (e: KeyboardEvent | MouseEvent) => {
      isAppendMode = Boolean(e.ctrlKey || e.metaKey || e.altKey);
    };
    const handleWindowBlur = () => {
      hideBlameHover();
      blameMenu = null;
      isAppendMode = false;
    };

    window.addEventListener("message", messageListener);
    window.addEventListener("keydown", keyListener);
    window.addEventListener("keydown", updateModifierState);
    window.addEventListener("keyup", updateModifierState);
    window.addEventListener("blur", handleWindowBlur);

    const resize = new ResizeObserver(() => centerEditor && syncFrom(centerEditor));
    if (centerEditor) resize.observe(centerEditor);

    postMessage({ type: "ready" });

    return () => {
      window.removeEventListener("message", messageListener);
      window.removeEventListener("keydown", keyListener);
      window.removeEventListener("keydown", updateModifierState);
      window.removeEventListener("keyup", updateModifierState);
      window.removeEventListener("blur", handleWindowBlur);
      cancelAnimationFrame(animation);
      clearTimeout(hoverTimer);
      resize.disconnect();
    };
  });
</script>

{#snippet blameCell(blame: MergeBlame, lineNo: number)}
  {@const commit = blame.commits[blame.rows[lineNo - 1]]}
  <div class="blame-cell" aria-hidden="true" style:--blame={commit?.background}>
    {#if commit}
      <button
        type="button"
        tabindex="-1"
        onpointerenter={(e) => hoverBlame(commit, e)}
        onpointerleave={leaveBlame}
        onclick={() => showCommit(commit.hash)}
      >
        <span class="blame-date">{commit.date}</span>
        <span class="blame-name" class:cut-left={blame.ellipsis === "left"}><bdi>{commit.author}</bdi></span>
      </button>
    {/if}
  </div>
{/snippet}

{#snippet blameGrip(side: MergeSide)}
  {#if blames[side]}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="blame-grip"
      style:--height={`${viewportHeight}px`}
      style:--blame-width={blameWidth(side)}
      title="Drag to resize, double-click to reset"
      onpointerdown={(e) => startResize(side, e)}
      ondblclick={() => setBlameWidth(side, 0, true)}
    ></div>
  {/if}
{/snippet}

<div class="merge-editor-container" onclick={() => { activeMarkerHunkId = null; blameMenu = null; }}>
  <!-- Top Toolbar -->
  <MergeToolbar
    {filePath}
    {remainingConflicts}
    {canApplyLeft}
    {canApplyAll}
    {canApplyRight}
    {canResolveSimple}
    onPrev={() => jumpConflict(-1)}
    onNext={() => jumpConflict(1)}
    onApplyNonConflictingLeft={() => handleApplyNonConflicting("left")}
    onApplyNonConflictingAll={() => handleApplyNonConflicting("all")}
    onApplyNonConflictingRight={() => handleApplyNonConflicting("right")}
    onResolveSimpleConflicts={handleResolveSimpleConflicts}
    onJumpToSource={jumpToSource}
    onApply={handleApply}
    onCancel={handleCancel}
  />

  <!-- Column Headers -->
  <div class="columns-header">
    <div class="header-col">{`Your version (${yoursBranch})`}</div>
    <div class="header-col-gutter"></div>
    <div class="header-col center-col">
      <span>Result</span>
      <span class="editable-badge">Editable</span>
    </div>
    <div class="header-col-gutter"></div>
    <div class="header-col">{`Their version (${theirsBranch})`}</div>
  </div>

  <!-- 3-Way Viewport -->
  <div class="viewport-wrapper">
    <!-- Left Editor (Yours) -->
    <div
      class="editor-pane left-editor"
      class:resizing={resizing === "left"}
      bind:this={leftEditor}
      onscroll={() => leftEditor && handleScroll(leftEditor)}
      onwheel={(e) => leftEditor && handleWheel(leftEditor, e)}
      oncontextmenu={(e) => openBlameMenu("left", e)}
    >
      <div class="lines-container" style:min-width={`max(100%, calc(${leftWidth} + ${blameWidth("left")}))`}>
        {@render blameGrip("left")}
        {#each chunksOf(leftLines) as chunk, i (i)}
          {@const blame = isNear(i, leftChunk) ? blames.left : null}
          <div class="chunk" aria-hidden={isOnScreen(i, leftChunk) ? undefined : "true"} style:--lines={chunk.length} style:--blame-width={blame ? blameWidth("left") : undefined}>
            {#each chunk as line (line.id)}
              <div class={`editor-line ${line.extraClass}`.trim()}>
                <div class="line-content">{@html line.html ?? highlightCode(line.text)}</div>
                <div class="left-side">
                  <div class="gutter-num" aria-hidden="true">{line.lineNo}</div>
                  {#if blame}{@render blameCell(blame, line.lineNo)}{/if}
                </div>
              </div>
            {/each}
          </div>
        {/each}
      </div>
    </div>

    <!-- Left Gutter (Yours -> Center) -->
    <div class="merge-gutter">
      <svg class="gutter-svg" aria-hidden="true">
        {#each ribbons as ribbon (ribbon.id)}
          {#if ribbon.showLeft}
            {#if ribbon.leftStatus === "pending"}
              <path d={ribbon.leftD} class={ribbon.leftRibbonClass} data-id={ribbon.id} />
            {:else if ribbon.leftStatus === "accepted"}
              <path d={ribbon.leftTopD} class={`resolved-edge ${ribbon.changeKind}`} />
              <path d={ribbon.leftBottomD} class={`resolved-edge ${ribbon.changeKind}`} />
            {/if}
          {/if}
        {/each}
      </svg>
      <div class="gutter-controls">
        {#each ribbons as ribbon (ribbon.id)}
          {#if ribbon.showLeft && ribbon.leftStatus === "pending"}
            <button
              class="block-btn accept-left-btn"
              style={`top: ${ribbon.leftBtnY}px; left: 4px;`}
              title="Accept Yours (Left)"
              onclick={() => acceptLeft(ribbon.id)}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path d="M1.5 2L5 5L1.5 8M5 2L8.5 5L5 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button
              class="block-btn btn-ignore ignore-left-btn"
              style={`top: ${ribbon.leftBtnY}px; left: 24px;`}
              title="Ignore Yours (Left)"
              onclick={() => ignoreLeft(ribbon.id)}
            >
              <svg width="8" height="8" viewBox="0 0 8 8" fill="none">
                <path d="M1.5 1.5L6.5 6.5M6.5 1.5L1.5 6.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
              </svg>
            </button>
          {/if}
        {/each}
      </div>
    </div>

    <!-- Center Editor (Merged Result) -->
    <div
      class="editor-pane center-editor"
      class:shifted={isShifted.center}
      bind:this={centerEditor}
      onscroll={() => centerEditor && handleScroll(centerEditor)}
      onwheel={(e) => centerEditor && handleWheel(centerEditor, e)}
    >
      <div class="lines-container" style:--longest={centerWidth}>
        <div class="marker-column">
          {#each conflictBlocks as b (b.id)}
            {#if b.marked && b.centerCount > 0}
              <button
                type="button"
                class={`vcs-marker marker-${b.changeKind}`}
                class:marker-active={activeMarkerHunkId === b.id}
                style:top={`${(b.centerStart - 1) * LINE_HEIGHT}px`}
                style:height={`${b.centerCount * LINE_HEIGHT}px`}
                title="Click to inspect or revert change"
                onclick={(e) => toggleMarkerPopup(b.id, e)}
              ></button>
            {/if}
          {/each}
        </div>
        <div
          class="result-text"
          contenteditable="plaintext-only"
          spellcheck="false"
          role="textbox"
          aria-multiline="true"
          aria-label="Result"
          tabindex="0"
          bind:this={resultText}
          onbeforeinput={handleBeforeInput}
          onkeydown={handleResultKeyDown}
          oncompositionstart={handleCompositionStart}
          oncompositionend={finishComposition}
          oncopy={handleCopy}
          oncut={handleCopy}
          onpaste={handlePaste}
          ondragstart={(e) => e.preventDefault()}
          ondrop={(e) => e.preventDefault()}
        >
          {#each chunksOf(centerLines) as chunk, i (i)}
            <div class="chunk" aria-hidden={isOnScreen(i, centerChunk) ? undefined : "true"} style:--lines={chunk.length}>
              {#each chunk as line, j (line.id)}
                <!-- Counters do not cross into a chunk (content-visibility), so its first line sets the number -->
                <div
                  class={`editor-line ${line.extraClass}`.trim()}
                  style:counter-set={j === 0 ? `line ${i * CHUNK + 1}` : null}
                >
                  <div class="line-content" use:drawn={htmlOf(line)}></div>
                </div>
              {/each}
            </div>
          {/each}
        </div>

        {#if activeMarkerBlock}
          <div
            class="marker-popup"
            style={`top: ${activeMarkerBlock.centerEnd * LINE_HEIGHT + 2}px; left: 48px;`}
            onclick={(e) => e.stopPropagation()}
            role="toolbar"
            tabindex="-1"
          >
            <button
              type="button"
              class="popup-btn"
              title="Previous Change"
              onclick={() => { activeMarkerHunkId = null; jumpConflict(-1); }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path d="M8 13V3M8 3L4 7M8 3L12 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button
              type="button"
              class="popup-btn"
              title="Next Change"
              onclick={() => { activeMarkerHunkId = null; jumpConflict(1); }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path d="M8 3V13M8 13L4 9M8 13L12 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button
              type="button"
              class="popup-btn"
              title="Rollback Change (Revert to Base)"
              onclick={() => activeMarkerBlock && revertHunk(activeMarkerBlock.id)}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <path fill-rule="evenodd" clip-rule="evenodd" d="M4.24264 0.667106L3.53553 -0.0400009L0 3.49553L0.000786424 3.49632L0 3.49711L3.53553 7.03264L4.24264 6.32553L1.41343 3.49632L4.24264 0.667106Z" fill="currentColor"/>
                <path fill-rule="evenodd" clip-rule="evenodd" d="M1 3H8C10.2091 3 12 4.79086 12 7C12 9.20914 10.2091 11 8 11H5V10H8C9.65685 10 11 8.65685 11 7C11 5.34315 9.65685 4 8 4H1V3Z" fill="currentColor"/>
              </svg>
            </button>
            <button
              type="button"
              class="popup-btn"
              title="Copy Original Base Text"
              onclick={() => activeMarkerBlock && copyBaseText(activeMarkerBlock.id)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <rect x="5" y="5" width="8" height="9" rx="1.2" stroke="currentColor" stroke-width="1.3"/>
                <path d="M3 11V3.2C3 2.537 3.537 2 4.2 2H11" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
        {/if}
      </div>
    </div>

    <!-- Right Gutter (Center <- Theirs) -->
    <div class="merge-gutter">
      <svg class="gutter-svg" aria-hidden="true">
        {#each ribbons as ribbon (ribbon.id)}
          {#if ribbon.showRight}
            {#if ribbon.rightStatus === "pending"}
              <path d={ribbon.rightD} class={ribbon.rightRibbonClass} data-id={ribbon.id} />
            {:else if ribbon.rightStatus === "accepted"}
              <path d={ribbon.rightTopD} class={`resolved-edge ${ribbon.changeKind}`} />
              <path d={ribbon.rightBottomD} class={`resolved-edge ${ribbon.changeKind}`} />
            {/if}
          {/if}
        {/each}
      </svg>
      <div class="gutter-controls">
        {#each ribbons as ribbon (ribbon.id)}
          {#if ribbon.showRight && ribbon.rightStatus === "pending"}
            <button
              class="block-btn btn-ignore ignore-right-btn"
              style={`top: ${ribbon.rightBtnY}px; left: 4px;`}
              title="Ignore Theirs (Right)"
              onclick={() => ignoreRight(ribbon.id)}
            >
              <svg width="8" height="8" viewBox="0 0 8 8" fill="none">
                <path d="M1.5 1.5L6.5 6.5M6.5 1.5L1.5 6.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
              </svg>
            </button>
            <button
              class="block-btn accept-right-btn"
              style={`top: ${ribbon.rightBtnY}px; left: 24px;`}
              title="Accept Theirs (Right)"
              onclick={() => acceptRight(ribbon.id)}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path d="M8.5 2L5 5L8.5 8M5 2L1.5 5L5 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          {/if}
        {/each}
      </div>
    </div>

    <!-- Right Editor (Theirs) -->
    <div
      class="editor-pane right-editor"
      class:shifted={isShifted.right}
      class:resizing={resizing === "right"}
      bind:this={rightEditor}
      onscroll={() => rightEditor && handleScroll(rightEditor)}
      onwheel={(e) => rightEditor && handleWheel(rightEditor, e)}
      oncontextmenu={(e) => openBlameMenu("right", e)}
    >
      <div class="lines-container" style:min-width={`max(100%, calc(${rightWidth} + ${blameWidth("right")}))`}>
        {@render blameGrip("right")}
        {#each chunksOf(rightLines) as chunk, i (i)}
          {@const blame = isNear(i, rightChunk) ? blames.right : null}
          <div class="chunk" aria-hidden={isOnScreen(i, rightChunk) ? undefined : "true"} style:--lines={chunk.length} style:--blame-width={blame ? blameWidth("right") : undefined}>
            {#each chunk as line (line.id)}
              <div class={`editor-line ${line.extraClass}`.trim()}>
                <div class="gutter-num" aria-hidden="true">{line.lineNo}</div>
                {#if blame}{@render blameCell(blame, line.lineNo)}{/if}
                <div class="line-content">{@html line.html ?? highlightCode(line.text)}</div>
              </div>
            {/each}
          </div>
        {/each}
      </div>
    </div>
  </div>
  {#if blameHover}
    <BlameHover
      hovered={blameHover}
      onShowCommit={showCommit}
      onEnter={() => clearTimeout(hoverTimer)}
      onLeave={leaveBlame}
    />
  {/if}
  {#if blameMenu}
    <div class="blame-menu" role="menu" style={`left: ${blameMenu.x}px; top: ${blameMenu.y}px;`}>
      <button
        type="button"
        role="menuitem"
        onclick={() => blameMenu && setBlame(blameMenu.side, !blameOn[blameMenu.side])}
      >{blameOn[blameMenu.side] ? "Hide Git Blame" : "Show Git Blame"}</button>
    </div>
  {/if}
</div>

<style>
  :global(*) {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  :global(body),
  :global(html),
  :global(#app) {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background-color: var(--vscode-editor-background, #1e1f22);
    color: var(--vscode-editor-foreground, #bcbec4);
    font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    font-size: 12px;
  }
  .merge-editor-container {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .columns-header {
    display: flex;
    height: 26px;
    background: var(--vscode-editorGroupHeader-tabsBackground, #232528);
    border-bottom: 1px solid var(--vscode-panel-border, #2f3136);
    font-size: 11px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground, #7f848e);
    user-select: none;
  }
  .header-col {
    flex: 1;
    padding: 4px 16px;
    display: flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .header-col.center-col {
    color: var(--vscode-foreground);
  }
  .header-col-gutter {
    width: 44px;
    min-width: 44px;
    max-width: 44px;
    background: var(--vscode-editorGutter-background, var(--vscode-editor-background, #1e1f22));
    border-left: 1px solid var(--vscode-panel-border, #2b2d30);
    border-right: 1px solid var(--vscode-panel-border, #2b2d30);
  }
  .editable-badge {
    font-size: 10px;
    font-weight: 500;
    padding: 1px 6px;
    border-radius: 3px;
    background: rgba(53, 116, 240, 0.18);
    color: var(--vscode-textLink-foreground, #58a6ff);
    border: 1px solid rgba(53, 116, 240, 0.35);
  }

  .viewport-wrapper {
    flex: 1;
    min-height: 0;
    display: flex;
    position: relative;
    overflow: hidden;
    background: var(--vscode-editor-background, #1e1f22);
  }
  .editor-pane {
    flex: 1;
    overflow-x: auto;
    overflow-y: auto;
    background: var(--vscode-editor-background, #1e1f22);
    min-width: 0;
    position: relative;
    user-select: text !important;
    -webkit-user-select: text !important;
  }
  .editor-pane::-webkit-scrollbar {
    width: 10px;
    height: 10px;
  }
  .editor-pane::-webkit-scrollbar-thumb {
    background: var(--vscode-scrollbarSlider-background);
    border-radius: 4px;
  }
  .editor-pane::-webkit-scrollbar-corner {
    background: transparent;
  }
  .lines-container {
    display: flex;
    flex-direction: column;
    min-width: max(100%, var(--longest));
    min-height: 100%;
    font-family: "JetBrains Mono", "JetBrains Mono NL", JetBrainsMono, Consolas, Menlo, Monaco, monospace;
    font-size: var(--vscode-editor-font-size, 12px);
    width: max-content;
    position: relative;
    user-select: text !important;
    -webkit-user-select: text !important;
  }
  .chunk {
    min-width: 100%;
    width: max-content;
    content-visibility: auto;
    contain-intrinsic-size: 0 calc(var(--lines) * 20px);
  }
  .editor-line {
    height: 20px;
    min-height: 20px;
    max-height: 20px;
    line-height: 20px;
    display: flex;
    align-items: stretch;
    min-width: 100%;
    width: max-content;
    font-family: "JetBrains Mono", "JetBrains Mono NL", JetBrainsMono, Consolas, Menlo, Monaco, monospace;
    font-size: var(--vscode-editor-font-size, 12px);
    color: var(--vscode-editor-foreground, #bcbec4);
    white-space: pre;
    user-select: text !important;
    -webkit-user-select: text !important;
    cursor: text;
  }
  .gutter-num,
  .result-text .editor-line::before {
    width: 44px;
    min-width: 44px;
    height: 20px;
    line-height: 20px;
    text-align: right;
    padding-right: 12px;
    color: var(--vscode-editorLineNumber-foreground, #5a5d63);
    user-select: none !important;
    -webkit-user-select: none !important;
    font-size: 11px;
    font-family: "JetBrains Mono", "JetBrains Mono NL", monospace;
    position: sticky;
    left: 0;
    /* The code scrolls under the numbers */
    background: linear-gradient(var(--tint, transparent), var(--tint, transparent)),
      var(--vscode-editor-background, #1e1f22);
    z-index: 2;
    cursor: default;
  }
  /* Each sticky element is a layer of its own, which makes scrolling slower */
  .center-editor:not(.shifted) .editor-line::before,
  .right-editor:not(.shifted) .gutter-num,
  .right-editor:not(.shifted) .blame-cell {
    position: static;
  }
  /* A length, so that `ch` means the same to the smaller line numbers as to the column */
  @property --blame-width {
    syntax: "<length>";
    inherits: true;
    initial-value: 0px;
  }
  /* The left pane is mirrored, like in IntelliJ: code, line numbers, blame */
  .left-side {
    display: flex;
    position: sticky;
    right: 0;
    z-index: 2;
  }
  .left-editor .gutter-num {
    position: static;
  }
  .blame-cell {
    flex: none;
    width: var(--blame-width);
    height: 20px;
    margin-right: 1ch;
    color: var(--vscode-editorLineNumber-activeForeground, var(--vscode-editor-foreground));
    /* The code scrolls under the column */
    background: linear-gradient(var(--blame, transparent), var(--blame, transparent)),
      var(--vscode-editor-background, #1e1f22);
    position: sticky;
    left: 44px;
    z-index: 2;
    cursor: default;
    user-select: none !important;
    -webkit-user-select: none !important;
  }
  .left-editor .blame-cell {
    position: static;
    margin-right: 0;
  }
  .blame-cell button {
    display: flex;
    gap: 2ch;
    width: 100%;
    height: 100%;
    padding: 0 1ch;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    line-height: 20px;
    white-space: pre;
    text-align: left;
    overflow: hidden;
    cursor: pointer;
  }
  .blame-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .blame-name.cut-left {
    direction: rtl; /* also lines the names up on the right */
    text-align: right;
  }
  .blame-grip {
    position: sticky;
    top: 0;
    left: calc(40px + var(--blame-width));
    z-index: 3;
    flex: none;
    width: 8px;
    height: var(--height);
    /* Takes no room, so the lines stay where they are */
    margin-bottom: calc(-1 * var(--height));
    cursor: col-resize;
    touch-action: none;
  }
  .left-editor .blame-grip {
    left: auto;
    right: calc(var(--blame-width) - 4px);
    align-self: flex-end;
  }
  .blame-grip:hover,
  .editor-pane.resizing .blame-grip {
    background: linear-gradient(var(--vscode-sash-hoverBorder, #3574f0), var(--vscode-sash-hoverBorder, #3574f0))
      center / 2px 100% no-repeat;
  }
  .blame-menu {
    position: fixed;
    z-index: 100;
    padding: 4px;
    border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border, transparent));
    border-radius: 6px;
    background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
    box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.36));
  }
  .blame-menu button {
    display: block;
    width: 150px;
    padding: 4px 10px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--vscode-menu-foreground, var(--vscode-foreground));
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .blame-menu button:hover,
  .blame-menu button:focus-visible {
    background: var(--vscode-menu-selectionBackground);
    color: var(--vscode-menu-selectionForeground);
    outline: none;
  }
  .line-content {
    flex: 1;
    height: 20px;
    line-height: 20px;
    padding-left: 6px;
    padding-right: 24px;
    white-space: pre;
    overflow: visible;
    user-select: text !important;
    -webkit-user-select: text !important;
    cursor: text !important;
  }
  .editor-line ::selection,
  .editor-line::selection {
    background: var(--vscode-editor-selectionBackground, #264f78) !important;
    color: inherit !important;
  }

  .merge-gutter {
    width: 44px;
    min-width: 44px;
    max-width: 44px;
    align-self: stretch;
    height: 100%;
    overflow: hidden;
    position: relative;
    background: var(--vscode-editorGutter-background, var(--vscode-editor-background, #1e1f22));
    border-left: 1px solid var(--vscode-panel-border, #2b2d30);
    border-right: 1px solid var(--vscode-panel-border, #2b2d30);
    user-select: none !important;
    -webkit-user-select: none !important;
  }
  .gutter-svg {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .gutter-controls {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .conflict-ribbon {
    fill: rgba(186, 68, 68, 0.35);
    transition: fill 0.15s ease;
  }
  .insert-ribbon {
    fill: rgba(46, 160, 67, 0.32);
    transition: fill 0.15s ease;
  }
  .modify-ribbon {
    fill: rgba(53, 116, 240, 0.32);
    transition: fill 0.15s ease;
  }
  .resolved-edge {
    fill: none;
    stroke-width: 1;
    stroke-dasharray: 2 2;
  }
  .resolved-edge.insert {
    stroke: rgba(84, 145, 89, 0.72);
  }
  .resolved-edge.modify {
    stroke: rgba(79, 124, 186, 0.78);
  }
  .resolved-edge.conflict {
    stroke: rgba(186, 118, 68, 0.72);
  }

  .vcs-marker {
    position: absolute;
    right: 2px;
    width: 4px;
    border: none;
    border-radius: 2px;
    padding: 0;
    cursor: pointer;
    opacity: 0.9;
    transition: width 0.1s ease, opacity 0.1s ease;
  }
  .vcs-marker:hover,
  .vcs-marker.marker-active {
    width: 6px;
    right: 1px;
    opacity: 1;
  }
  .vcs-marker.marker-insert {
    background: #6aab73;
  }
  .vcs-marker.marker-modify {
    background: #589df6;
  }
  .vcs-marker.marker-conflict {
    background: #d98a4a;
  }

  .marker-popup {
    position: absolute;
    z-index: 25;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px 4px;
    background: var(--vscode-editorHoverWidget-background, #2b2d30);
    border: 1px solid var(--vscode-editorHoverWidget-border, #43454a);
    border-radius: 5px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
    user-select: none;
  }
  .popup-btn {
    width: 24px;
    height: 22px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 3px;
    color: var(--vscode-foreground, #bcbec4);
    cursor: pointer;
    padding: 0;
  }
  .popup-btn:hover {
    background: var(--vscode-toolbar-hoverBackground, rgba(255, 255, 255, 0.1));
    color: var(--vscode-foreground, #ffffff);
  }

  .block-btn {
    position: absolute;
    width: 18px;
    height: 18px;
    pointer-events: auto;
    z-index: 6;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--vscode-editor-background, #1e1f22);
    border: 1px solid color-mix(in srgb, var(--vscode-foreground) 28%, transparent);
    border-radius: 3px;
    color: var(--vscode-foreground, #bcbec4);
    cursor: pointer;
    padding: 0;
    box-sizing: border-box;
    transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, transform 0.12s ease;
  }
  .block-btn:hover {
    background: var(--vscode-button-background, #3574f0);
    border-color: var(--vscode-button-background, #3574f0);
    color: var(--vscode-button-foreground, #ffffff);
    transform: scale(1.12);
  }
  .block-btn.btn-ignore {
    width: 16px;
    height: 16px;
    opacity: 0.65;
  }
  .block-btn.btn-ignore:hover {
    background: #ba4444;
    border-color: #ba4444;
    color: #ffffff;
    opacity: 1;
  }
  .block-btn.append-mode {
    border-color: var(--vscode-button-background, #3574f0);
    color: var(--vscode-textLink-foreground, #58a6ff);
  }
  .block-btn.append-mode:hover {
    background: var(--vscode-button-background, #3574f0);
    color: var(--vscode-button-foreground, #ffffff);
  }

  .line-conflict {
    --tint: rgba(186, 68, 68, 0.20);
    background: var(--tint) !important;
  }
  .line-insert {
    --tint: rgba(46, 160, 67, 0.20);
    background: var(--tint) !important;
  }
  .line-modify {
    --tint: rgba(53, 116, 240, 0.20);
    background: var(--tint) !important;
  }
  .line-resolved-top.resolved-insert {
    border-top: 1px dashed rgba(84, 145, 89, 0.72);
  }
  .line-resolved-bottom.resolved-insert {
    border-bottom: 1px dashed rgba(84, 145, 89, 0.72);
  }
  .line-resolved-top.resolved-modify {
    border-top: 1px dashed rgba(79, 124, 186, 0.78);
  }
  .line-resolved-bottom.resolved-modify {
    border-bottom: 1px dashed rgba(79, 124, 186, 0.78);
  }
  .line-resolved-top.resolved-conflict {
    border-top: 1px dashed rgba(186, 118, 68, 0.72);
  }
  .line-resolved-bottom.resolved-conflict {
    border-bottom: 1px dashed rgba(186, 118, 68, 0.72);
  }
  :global(.diff-word-modify) {
    background: rgba(53, 116, 240, 0.55);
    padding: 1px 2px;
    border-radius: 2px;
  }
  :global(.diff-word-conflict) {
    background: rgba(218, 70, 70, 0.52);
    padding: 1px 2px;
    border-radius: 2px;
  }
  .result-text {
    flex: 1;
    outline: none;
    cursor: text;
  }
  .result-text .editor-line {
    counter-increment: line;
  }
  /* Not an element, so that the caret skips the numbers */
  .result-text .editor-line::before {
    content: counter(line);
    box-sizing: border-box;
    flex: none;
  }
  .marker-column {
    position: sticky;
    left: 0;
    z-index: 3;
    flex: none;
    width: 44px;
    height: 0;
  }

  /* Syntax Highlighting */
  :global(.syn-kwd) { color: var(--syn-kwd, #fd6883) !important; }
  :global(.syn-type) { color: var(--syn-type, #85dacc) !important; }
  :global(.syn-fn) { color: var(--syn-fn, #adda78) !important; }
  :global(.syn-str) { color: var(--syn-str, #f9cc6c) !important; }
  :global(.syn-num) { color: var(--syn-num, #a8a9eb) !important; }
  :global(.syn-const) { color: var(--syn-const, #a8a9eb) !important; }
  :global(.syn-var) { color: var(--syn-var, #fff1f3) !important; }
  :global(.syn-comment) { color: var(--syn-comment, #72696a) !important; font-style: italic; }
  :global(.syn-anno) { color: var(--syn-anno, #85dacc) !important; }
  :global(.syn-punct) { color: var(--syn-punct, #948a8b) !important; }
</style>
