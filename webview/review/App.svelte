<script lang="ts">
  import { onMount, tick } from "svelte";
  import { highlightCode } from "../shared/syntaxHighlight";
  import { LineMap, anchorOffset } from "../shared/scrollSync";
  import type { ExtensionToReviewMessage, ImageDiffData, MergeBlame, MergeSide } from "../shared/protocol";
  import { getVsCodeApi } from "$shared/vscodeApi";
  import { LINE_HEIGHT, state as reviewState, runtime, undoStack, redoStack } from "./state";
  import type { DiffBlock } from "./types";
  import {
    DEFAULT_OPTIONS,
    Rows,
    computeFolds,
    decorate,
    followRows,
    indentOf,
    inlineMarks,
    lineChanges,
    scrollHunks,
    statusText,
    unifiedRows,
    visibleBlocks,
    type ViewOptions,
  } from "./diffView";
  import {
    parseDiffData,
    buildStagedContent,
    markStagedBlocks,
  } from "./diffParser";
  import {
    pushHistoryState,
    performUndo,
    performRedo,
    revertBlock,
    triggerSave,
    queueDebouncedSave,
    setCaretPosition,
    getCaretOffset,
    flushQueuedSave,
    hasUnsavedText,
    saveAnswered,
  } from "./editorHistory";
  import {
    jumpToBlock,
    jumpDiff,
    jumpFirstOrLastDiff,
    hideDiffNavigationHint,
    highlightActiveBlock,
  } from "./navigation";
  import ReviewToolbar from "./ReviewToolbar.svelte";
  import BlockControls from "./BlockControls.svelte";
  import BlameColumn from "./BlameColumn.svelte";
  import DiffRibbon from "./DiffRibbon.svelte";
  import OverviewRuler from "./OverviewRuler.svelte";

  const vscode = getVsCodeApi();

  let filePath = $state("");
  let fileName = $state("");
  let fileDir = $state("");
  let diff = $state("");
  let stagedDiff = $state("");
  let baseContent = $state("");
  let currentContent = $state("");
  let baseLines = $state<string[]>([]);
  let currentLines = $state<string[]>([]);
  let filesList = $state<string[]>([]);
  let currentFileIndex = $state(0);
  let readOnly = $state(false);
  let baseHash = $state("");
  let baseTitle = $state("");
  let targetTitle = $state("");
  let options = $state<ViewOptions>(loadOptions());
  /** Base lines whose fold was opened. */
  let expanded = $state<number[]>([]);
  let imageDiff = $state<ImageDiffData | null>(null);
  let svgViewMode = $state<'preview' | 'code'>('preview');
  let baseImageDim = $state<{ width: number; height: number } | null>(null);
  let currentImageDim = $state<{ width: number; height: number } | null>(null);
  let showImagePreview = $derived(Boolean(imageDiff && (imageDiff.kind === 'binary' || svgViewMode === 'preview')));

  const OPTIONS_KEY = "jetgit_review_options";

  function loadOptions(): ViewOptions {
    try {
      const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) || "{}");
      const known = Object.entries(DEFAULT_OPTIONS).map(([key, value]) => [key, typeof saved[key] === typeof value ? saved[key] : value]);
      return Object.fromEntries(known) as unknown as ViewOptions;
    } catch {
      return { ...DEFAULT_OPTIONS };
    }
  }

  function changeOptions(change: Partial<ViewOptions>) {
    // Keep the same line in view when the rows change
    deactivateCurrentEditable();
    const top = currentTopLine();
    options = { ...options, ...change };
    if (change.collapse !== undefined || change.context !== undefined) expanded = [];
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
    tick().then(() => scrollToLine(top));
  }

  function formatBytes(bytes?: number): string {
    if (bytes === undefined || bytes === null) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  let blocks = $state<DiffBlock[]>([]);
  let sLeft = $state(0);
  let sRight = $state(0);
  let viewH = $state(800);
  let activeBlockId = $state<number | null>(null);

  let leftPaneEl: HTMLDivElement | null = $state(null);
  let rightPaneEl: HTMLDivElement | null = $state(null);
  let unifiedPaneEl: HTMLDivElement | null = $state(null);
  let middleGutterEl: HTMLDivElement | null = $state(null);

  let activeEditableSpan: HTMLElement | null = null;
  /**
   * The line being edited keeps the markup it had at the start. Rendering it again on every key would
   * throw away the caret and break input methods.
   */
  let editing = $state.raw<{ line: number; html: string } | null>(null);
  let hasHistoryForTyping = false;
  let isMouseDragging = false;
  let mouseDownPos = { x: 0, y: 0 };
  let lastRenderedFilePath = "";

  // Master checkbox status
  let stagedBlocksCount = $derived(blocks.filter((b) => b.staged).length);
  let totalBlocksCount = $derived(blocks.length);
  let isMasterChecked = $derived(
    imageDiff?.kind === 'binary'
      ? Boolean(stagedDiff && stagedDiff.trim())
      : stagedBlocksCount === totalBlocksCount && totalBlocksCount > 0
  );
  let isMasterIndeterminate = $derived(
    imageDiff?.kind === 'binary'
      ? false
      : stagedBlocksCount > 0 && stagedBlocksCount < totalBlocksCount
  );

  let isUnified = $derived(options.viewer === "unified");
  let viewBlocks = $derived(options.highlight === "none" ? [] : visibleBlocks(blocks, baseLines, currentLines, options.ignore));
  let folds = $derived(
    options.collapse ? computeFolds(blocks, viewBlocks, baseLines.length, currentLines.length, options.context, expanded) : [],
  );
  let leftRows = $derived(new Rows(baseLines.length, folds.map((f) => f.left)));
  let rightRows = $derived(new Rows(currentLines.length, folds.map((f) => f.right)));
  let lineMap = $derived(new LineMap(scrollHunks(blocks, leftRows, rightRows)));
  let changes = $derived(lineChanges(viewBlocks));
  let unified = $derived(isUnified ? unifiedRows(blocks, viewBlocks, baseLines.length, currentLines.length, folds) : []);

  function renderLine(side: "left" | "right", lineNum: number) {
    const lines = side === "left" ? baseLines : currentLines;
    const line = lines[lineNum - 1] ?? "";
    const change = changes[side].get(lineNum);
    let marks: [number, number][] = [];
    if (change?.other !== undefined && (options.highlight === "words" || options.highlight === "chars")) {
      const other = (side === "left" ? currentLines : baseLines)[change.other - 1] ?? "";
      const [left, right] = side === "left" ? [line, other] : [other, line];
      marks = inlineMarks(left, right, options.highlight, options.ignore)[side];
    }
    const markClass = `diff-mark ${side === "left" ? "diff-word-delete" : "diff-word-insert"}`;
    return {
      lineNum,
      fold: -1,
      key: String(lineNum),
      rowClass: change ? `editor-line line-${change.kind}` : "editor-line",
      html: decorate(highlightCode(line), marks, markClass, options.whitespaces),
      indent: options.indentGuides ? indentOf(line) : 0,
    };
  }

  const foldRow = (fold: number) => ({ lineNum: 0, fold, key: `fold-${folds[fold].left[0]}`, rowClass: "fold-row", html: "", indent: 0 });

  let leftRenderLines = $derived(isUnified ? [] : leftRows.items.map((n) => (n < 0 ? foldRow(-1 - n) : renderLine("left", n))));
  let rightRenderLines = $derived(isUnified ? [] : rightRows.items.map((n) => (n < 0 ? foldRow(-1 - n) : renderLine("right", n))));
  let unifiedRenderLines = $derived(
    unified.map((row) => {
      if ("fold" in row) return { ...foldRow(row.fold), left: undefined, right: undefined, block: undefined };
      const line = row.kind === "del" ? renderLine("left", row.left!) : renderLine("right", row.right!);
      return {
        ...line,
        key: row.kind === "del" ? `l${row.left}` : `r${row.right}`,
        rowClass: row.kind === "same" ? "editor-line" : `editor-line line-${row.kind}`,
        left: row.left,
        right: row.right,
        block: row.isFirst ? viewBlocks.find((b) => b.id === row.blockId) : undefined,
      };
    }),
  );

  // Blame
  const SIDES = ["left", "right"] as const;
  const BLAME_WIDTHS_KEY = "jetgit_review_blame_widths";
  let blameOn = $state<Record<MergeSide, boolean>>({ left: false, right: false });
  /** With the lines that git read, to follow later edits. */
  let blames = $state.raw<Record<MergeSide, { data: MergeBlame; lines: string[] } | null>>({ left: null, right: null });
  let blameWidths = $state<Record<MergeSide, number>>(loadBlameWidths());
  let blameMenu = $state<{ sides: readonly MergeSide[]; x: number; y: number } | null>(null);
  let blameDefaultUsed = false;
  const blameRequests: Record<MergeSide, string[]> = { left: [], right: [] };
  let sUnified = $state(0);
  let windowHeight = $state(800);

  function loadBlameWidths(): Record<MergeSide, number> {
    try {
      const saved = JSON.parse(localStorage.getItem(BLAME_WIDTHS_KEY) || "{}");
      return { left: Number(saved.left) || 0, right: Number(saved.right) || 0 };
    } catch {
      return { left: 0, right: 0 };
    }
  }

  function resizeBlame(side: MergeSide, width: number, done: boolean) {
    blameWidths[side] = width;
    if (done) localStorage.setItem(BLAME_WIDTHS_KEY, JSON.stringify(blameWidths));
  }

  function requestBlame(side: MergeSide, asked = false) {
    if (!blameOn[side] || imageDiff?.kind === "binary") return;
    blameRequests[side] = [...(side === "left" ? baseLines : currentLines)];
    vscode.postMessage({ type: "showBlame", payload: { filePath, side, asked } });
  }

  function toggleBlame(sides: readonly MergeSide[]) {
    const on = !sides.some((side) => blameOn[side]);
    // One side of a new or deleted file has no lines, which is nothing to report
    const lines = { left: baseLines.length, right: currentLines.length };
    for (const side of sides) {
      blameOn[side] = on;
      if (on) requestBlame(side, sides.length === 1 || lines[side] > 0);
      else blames = { ...blames, [side]: null };
    }
    blameMenu = null;
  }

  function openBlameMenu(sides: readonly MergeSide[], e: MouseEvent) {
    e.preventDefault();
    if (hasNoLines) return;
    for (const side of sides) if (!blameOn[side]) vscode.postMessage({ type: "prepareBlame", payload: { filePath, side } });
    blameMenu = { sides, x: Math.min(e.clientX, window.innerWidth - 190), y: Math.min(e.clientY, window.innerHeight - 40) };
  }

  let blameRows = $derived({
    left: blames.left ? followRows(blames.left.data.rows, blames.left.lines, baseLines) : [],
    right: blames.right ? followRows(blames.right.data.rows, blames.right.lines, currentLines) : [],
  });

  /** The first row to draw. It moves in steps, so that most scrolling draws nothing new. */
  const STEP = 25;
  const firstRow = (top: number) => Math.max(0, Math.floor(top / LINE_HEIGHT / STEP) - 1) * STEP;
  let blameFrom = $derived(isUnified ? { left: 0, right: firstRow(sUnified) } : { left: firstRow(sLeft), right: firstRow(sRight) });
  let blameCount = $derived(Math.ceil(windowHeight / LINE_HEIGHT) + 3 * STEP);

  function blameCell(row: number, side: MergeSide, line: number, kind: string) {
    const commit = blames[side]?.data.commits[blameRows[side][line - 1] ?? -1];
    return { row, commit, kind };
  }

  function sideCells(side: MergeSide) {
    if (isUnified || !blames[side]) return [];
    const from = blameFrom[side];
    return (side === "left" ? leftRows : rightRows).items.slice(from, from + blameCount).flatMap((n, i) => {
      const kind = changes[side].get(n)?.kind;
      return n < 0 ? [] : [blameCell(from + i, side, n, kind ? `line-${kind}` : "")];
    });
  }
  let leftBlameCells = $derived(sideCells("left"));
  let rightBlameCells = $derived(sideCells("right"));
  let unifiedBlameCells = $derived.by(() => {
    if (!isUnified || (!blames.left && !blames.right)) return [];
    const from = blameFrom.right;
    return unified.slice(from, from + blameCount).flatMap((row, i) => {
      if ("fold" in row) return [];
      const kind = row.kind === "same" ? "" : `line-${row.kind}`;
      return [row.kind === "del" ? blameCell(from + i, "left", row.left!, kind) : blameCell(from + i, "right", row.right!, kind)];
    });
  });

  function blameWidth(...sides: MergeSide[]): string | undefined {
    const shown = sides.filter((side) => blames[side]);
    if (shown.length === 0) return undefined;
    const pixels = blameWidths[sides[0]];
    return pixels ? `${pixels}px` : `${Math.max(...shown.map((side) => blames[side]!.data.nameLength)) + 12}ch`;
  }

  let hasNoLines = $derived(baseLines.length === 0 && currentLines.length === 0);

  let leftInsertions = $derived(
    viewBlocks.filter((b) => b.isLeftEmpty).map((b) => ({ id: b.id, topY: leftRows.row(b.leftStart) * LINE_HEIGHT })),
  );
  let rightInsertions = $derived(
    viewBlocks.filter((b) => b.isRightEmpty).map((b) => ({ id: b.id, topY: rightRows.row(b.rightStart) * LINE_HEIGHT })),
  );

  /** Spaces per level, for the indent guides. */
  let indentUnit = $derived.by(() => {
    if (!options.indentGuides) return 2;
    const indents = [...baseLines, ...currentLines].map(indentOf).filter((n) => n >= 2);
    return indents.length > 0 ? Math.min(8, indents.reduce((a, b) => Math.min(a, b))) : 2;
  });

  function rowsOfBlock(b: DiffBlock): [number, number] {
    if (isUnified) {
      const first = unified.findIndex((row) => "kind" in row && row.blockId === b.id);
      const last = unified.map((row) => "kind" in row && row.blockId === b.id).lastIndexOf(true);
      return [Math.max(0, first), last - first + 1];
    }
    if (b.isRightEmpty) return [rightRows.row(b.rightStart), 1];
    return [rightRows.row(b.rightStart), b.rightEnd - b.rightStart + 1];
  }

  // Sync state singleton with Svelte component
  function syncToSingleton() {
    reviewState.filePath = filePath;
    reviewState.fileName = fileName;
    reviewState.fileDir = fileDir;
    reviewState.diff = diff;
    reviewState.stagedDiff = stagedDiff;
    reviewState.baseContent = baseContent;
    reviewState.currentContent = currentContent;
    reviewState.baseLines = baseLines;
    reviewState.currentLines = currentLines;
    reviewState.filesList = filesList;
    reviewState.currentFileIndex = currentFileIndex;
    reviewState.readOnly = readOnly;
    reviewState.baseTitle = baseTitle;
    reviewState.targetTitle = targetTitle;
    reviewState.blocks = blocks;
  }

  function syncFromSingleton() {
    filePath = reviewState.filePath;
    fileName = reviewState.fileName;
    fileDir = reviewState.fileDir;
    diff = reviewState.diff;
    stagedDiff = reviewState.stagedDiff || "";
    baseContent = reviewState.baseContent;
    currentContent = reviewState.currentContent;
    baseLines = [...reviewState.baseLines];
    currentLines = [...reviewState.currentLines];
    filesList = [...reviewState.filesList];
    currentFileIndex = reviewState.currentFileIndex;
    readOnly = reviewState.readOnly;
    baseTitle = reviewState.baseTitle || "";
    targetTitle = reviewState.targetTitle || "";
    blocks = [...reviewState.blocks];
  }

  /** Waits for the answer to the last save. */
  let afterSave: (() => void) | null = null;

  /** Runs an action on a block. While text is unsaved, the blocks do not match the lines yet. */
  function withBlock(shown: DiffBlock, action: (block: DiffBlock) => void) {
    deactivateCurrentEditable();
    flushQueuedSave(vscode);
    const run = () => {
      const block = blocks.find((b) => b.leftStart === shown.leftStart) ?? blocks.find((b) => b.id === shown.id);
      if (block) action(block);
    };
    if (hasUnsavedText()) afterSave = run;
    else action(blocks.find((b) => b.id === shown.id) ?? shown);
  }

  function handleRevertBlock(shown: DiffBlock) {
    withBlock(shown, (block) => {
      revertBlock(block, vscode, () => {
        syncFromSingleton();
        requestAnimationFrame(() => updateScrollPositions());
      });
    });
  }

  function handleToggleStageBlock(shown: DiffBlock, checked: boolean) {
    withBlock(shown, (block) => stageBlock(block, checked));
  }

  function stageBlock(block: DiffBlock, checked: boolean) {
    block.staged = checked;
    blocks = [...blocks];
    reviewState.blocks = blocks;

    const stagedCount = blocks.filter((b) => b.staged).length;
    const totalCount = blocks.length;
    const stagedCont = buildStagedContent(baseContent, currentContent, blocks);

    vscode.postMessage({
      type: "updateBlockStage",
      payload: {
        filePath,
        stagedContent: stagedCont,
        stagedCount,
        totalCount,
      },
    });
  }

  function handleToggleMasterStage() {
    const nextChecked = !isMasterChecked;
    deactivateCurrentEditable();
    flushQueuedSave(vscode);
    if (hasUnsavedText()) afterSave = () => stageAll(nextChecked);
    else stageAll(nextChecked);
  }

  function stageAll(nextChecked: boolean) {
    if (imageDiff?.kind === 'binary') {
      vscode.postMessage({
        type: "updateBlockStage",
        payload: {
          filePath,
          stagedContent: "",
          stagedCount: nextChecked ? 1 : 0,
          totalCount: 1,
        },
      });
      return;
    }

    for (const b of blocks) {
      b.staged = nextChecked;
    }
    blocks = [...blocks];
    reviewState.blocks = blocks;

    const stagedCount = nextChecked ? blocks.length : 0;
    const stagedCont = nextChecked ? currentContent : baseContent;

    vscode.postMessage({
      type: "updateBlockStage",
      payload: {
        filePath,
        stagedContent: stagedCont,
        stagedCount,
        totalCount: blocks.length,
      },
    });
  }

  // Scroll Synchronization
  const setScroller = (side: "left" | "right") => {
    if (runtime.scrollAnimId) {
      cancelAnimationFrame(runtime.scrollAnimId);
      runtime.scrollAnimId = null;
      runtime.isSyncing = false;
    }
    runtime.activeScroller = side;
    if (runtime.scrollerTimeout) clearTimeout(runtime.scrollerTimeout);
    runtime.scrollerTimeout = setTimeout(() => {
      runtime.activeScroller = null;
    }, 150);
  };

  /** The scroll position of the other pane that shows the same code at the same height. */
  function matchingTop(side: "left" | "right", top: number): number {
    const pane = side === "left" ? leftPaneEl : rightPaneEl;
    if (!pane) return top;
    const anchor = anchorOffset(top, pane.clientHeight, pane.scrollHeight);
    const row = (top + anchor) / LINE_HEIGHT;
    return Math.max(0, (side === "left" ? lineMap.toCenter(row) : lineMap.toSide(row)) * LINE_HEIGHT - anchor);
  }

  const onWheelPane = (pane: HTMLElement | null, side: "left" | "right", e: WheelEvent) => {
    if (!pane || e.ctrlKey || e.metaKey) return;
    setScroller(side);
    const unit = e.deltaMode === 1 ? LINE_HEIGHT : e.deltaMode === 2 ? pane.clientHeight : 1;
    // We scroll, not the browser: it would move this pane at least one frame before the other
    e.preventDefault();
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      pane.scrollLeft += (e.deltaX || e.deltaY) * unit;
      return;
    }
    pane.scrollTop += e.deltaY * unit;
    if (options.syncScroll) {
      const other = side === "left" ? rightPaneEl : leftPaneEl;
      if (other) other.scrollTop = matchingTop(side, pane.scrollTop);
    }
    if (rightPaneEl) runtime.savedScrollTop = rightPaneEl.scrollTop;
    updateScrollPositions();
  };

  /** The line of the current version at the top of the screen, and how far it is scrolled. */
  function currentTopLine(): { line: number; offset: number } {
    const top = (isUnified ? unifiedPaneEl : rightPaneEl)?.scrollTop ?? 0;
    let row = Math.floor(top / LINE_HEIGHT);
    const lineAt = (i: number) => {
      if (!isUnified) return rightRows.items[i] > 0 ? rightRows.items[i] : undefined;
      const item = unified[i];
      return item && "kind" in item ? item.right : undefined;
    };
    const count = isUnified ? unified.length : rightRows.items.length;
    while (row < count && lineAt(row) === undefined) row++;
    return { line: lineAt(row) ?? currentLines.length, offset: top - row * LINE_HEIGHT };
  }

  function scrollToLine({ line, offset }: { line: number; offset: number }) {
    const row = isUnified ? unified.findIndex((r) => "kind" in r && (r.right ?? 0) >= line) : rightRows.row(line);
    const top = Math.max(0, row * LINE_HEIGHT + offset);
    if (isUnified) {
      if (unifiedPaneEl) unifiedPaneEl.scrollTop = top;
    } else if (rightPaneEl && leftPaneEl) {
      runtime.isSyncing = true;
      rightPaneEl.scrollTop = top;
      leftPaneEl.scrollTop = matchingTop("right", rightPaneEl.scrollTop);
      runtime.savedScrollTop = rightPaneEl.scrollTop;
      requestAnimationFrame(() => {
        runtime.isSyncing = false;
      });
    }
    updateScrollPositions();
  }

  function expandFold(index: number) {
    deactivateCurrentEditable();
    const top = currentTopLine();
    expanded = [...expanded, folds[index].left[0]];
    tick().then(() => scrollToLine(top));
  }

  function scrollTargets(b: DiffBlock): { left: number; right: number } {
    const above = 60;
    if (isUnified) {
      const top = Math.max(0, rowsOfBlock(b)[0] * LINE_HEIGHT - above);
      return { left: top, right: top };
    }
    const right = Math.max(0, rightRows.row(b.rightStart) * LINE_HEIGHT - above);
    const left = options.syncScroll ? matchingTop("right", right) : Math.max(0, leftRows.row(b.leftStart) * LINE_HEIGHT - above);
    return { left, right };
  }

  function goToFile(index: number, direction = 1) {
    if (index < 0 || index >= filesList.length) return;
    reviewState.pendingJumpDirection = direction;
    reviewState.pendingFromFileList = true;
    vscode.postMessage({ type: "navigateFile", payload: index });
  }

  function updateScrollPositions() {
    if (leftPaneEl) sLeft = leftPaneEl.scrollTop;
    if (rightPaneEl) sRight = rightPaneEl.scrollTop;
    if (middleGutterEl) viewH = middleGutterEl.clientHeight || 800;
  }

  function onLeftScroll() {
    if (runtime.isRendering || runtime.isSyncing || runtime.activeScroller === "right") return;
    if (!leftPaneEl || !rightPaneEl) return;
    if (!options.syncScroll) return updateScrollPositions();
    runtime.isSyncing = true;
    rightPaneEl.scrollTop = matchingTop("left", leftPaneEl.scrollTop);
    runtime.savedScrollTop = rightPaneEl.scrollTop;
    updateScrollPositions();
    requestAnimationFrame(() => {
      runtime.isSyncing = false;
    });
  }

  function onRightScroll() {
    if (runtime.isRendering) return;
    if (!leftPaneEl || !rightPaneEl) return;
    runtime.savedScrollTop = rightPaneEl.scrollTop;
    if (runtime.isSyncing || (options.syncScroll && runtime.activeScroller === "left")) return;
    if (!options.syncScroll) return updateScrollPositions();
    runtime.isSyncing = true;
    leftPaneEl.scrollTop = matchingTop("right", rightPaneEl.scrollTop);
    updateScrollPositions();
    requestAnimationFrame(() => {
      runtime.isSyncing = false;
    });
  }

  // Inline Editing in Right Pane

  const lineOf = (span: HTMLElement) => parseInt(span.closest(".editor-line")?.getAttribute("data-line") || "1", 10);
  const textOf = (span: HTMLElement) => (span.textContent || "").replace(/\u00A0/g, " ");

  /** Gives the edited line back to the renderer. */
  function stopEditing(): void {
    const span = activeEditableSpan;
    if (!span) return;
    activeEditableSpan = null;
    // The renderer only writes changed markup, so it must find what it wrote last
    span.innerHTML = editing?.html || "&nbsp;";
    span.removeAttribute("contenteditable");
    span.classList.remove("active-editing");
    editing = null;
  }

  function deactivateCurrentEditable(): void {
    if (!activeEditableSpan || !rightPaneEl) return;
    const lineNum = lineOf(activeEditableSpan);
    const text = textOf(activeEditableSpan);
    const isEmpty = activeEditableSpan.textContent === "\u00A0" && currentLines[lineNum - 1] === "";
    stopEditing();
    if (!isEmpty && currentLines[lineNum - 1] !== text) {
      pushHistoryState(currentLines.join("\n"), rightPaneEl.scrollTop);
      currentLines[lineNum - 1] = text;
      reviewState.currentLines = currentLines;
      triggerSave(vscode);
    }
  }

  async function editLineAt(line: number, offset: number): Promise<void> {
    await tick();
    const span = rightPaneEl?.querySelector<HTMLElement>(`.editor-line[data-line="${line}"] .line-content`);
    if (span) activateLineEditing(span, undefined, undefined, offset);
  }

  /** Saves a change that moved the caret to another place. */
  function saveAndEdit(line: number, offset: number): void {
    stopEditing();
    triggerSave(vscode, line, offset);
    void editLineAt(line, offset);
  }

  function activateLineEditing(span: HTMLElement, clientX?: number, clientY?: number, explicitOffset?: number): void {
    if (readOnly) return;
    if (activeEditableSpan && activeEditableSpan !== span) {
      deactivateCurrentEditable();
    }
    if (activeEditableSpan === span) return placeCaret(span, clientX, clientY, explicitOffset);
    const lineNum = lineOf(span);
    editing = { line: lineNum, html: rightRenderLines.find((l) => l.lineNum === lineNum)?.html ?? "" };
    hasHistoryForTyping = false;
    if (currentLines[lineNum - 1] === "" && span.textContent === "\u00A0") {
      span.textContent = "";
    }
    activeEditableSpan = span;
    span.setAttribute("contenteditable", "plaintext-only");
    span.setAttribute("spellcheck", "false");
    span.classList.add("active-editing");
    span.focus();
    placeCaret(span, clientX, clientY, explicitOffset);
  }

  function placeCaret(span: HTMLElement, clientX?: number, clientY?: number, explicitOffset?: number): void {
    if (explicitOffset !== undefined) {
      setCaretPosition(span, explicitOffset);
    } else if (clientX !== undefined && clientY !== undefined) {
      const docAny = document as any;
      if (document.caretRangeFromPoint) {
        const range = document.caretRangeFromPoint(clientX, clientY);
        if (range) {
          const sel = window.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      } else if (docAny.caretPositionFromPoint) {
        const pos = docAny.caretPositionFromPoint(clientX, clientY);
        if (pos) {
          const range = document.createRange();
          range.setStart(pos.offsetNode, pos.offset);
          range.collapse(true);
          const sel = window.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      }
    }
  }

  function getOffsetInSpan(span: HTMLElement, targetNode: Node, targetOffset: number): number {
    if (targetNode === span) {
      if (targetOffset === 0) return 0;
      return (span.textContent || "").replace(/\u00A0/g, " ").length;
    }
    if (!span.contains(targetNode)) {
      const line = span.closest(".editor-line");
      if (line && line.contains(targetNode)) {
        const gutter = line.querySelector(".gutter-num");
        if (gutter && (gutter === targetNode || gutter.contains(targetNode))) {
          return 0;
        }
      }
      return 0;
    }
    let offset = 0;
    let found = false;

    function walk(node: Node): void {
      if (found) return;
      if (node === targetNode) {
        if (node.nodeType === Node.TEXT_NODE) {
          offset += Math.min(targetOffset, (node.nodeValue || "").length);
        }
        found = true;
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        offset += (node.nodeValue || "").length;
      } else {
        for (let i = 0; i < node.childNodes.length; i++) {
          walk(node.childNodes[i]);
          if (found) return;
        }
      }
    }

    walk(span);
    return offset;
  }

  interface SelectionInfo {
    isMultiLine: boolean;
    startLine: number;
    startOffset: number;
    endLine: number;
    endOffset: number;
    selectedText: string;
  }

  function getRightPaneSelection(): SelectionInfo | null {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);

    let startLineEl = (range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer as HTMLElement
      : range.startContainer.parentElement)?.closest(".editor-pane.right-pane .editor-line") as HTMLElement | null;

    let endLineEl = (range.endContainer.nodeType === Node.ELEMENT_NODE
      ? range.endContainer as HTMLElement
      : range.endContainer.parentElement)?.closest(".editor-pane.right-pane .editor-line") as HTMLElement | null;

    if (!startLineEl || !endLineEl) return null;

    let startLine = parseInt(startLineEl.getAttribute("data-line") || "1", 10);
    let endLine = parseInt(endLineEl.getAttribute("data-line") || "1", 10);

    const startSpan = startLineEl.querySelector(".line-content") as HTMLElement | null;
    const endSpan = endLineEl.querySelector(".line-content") as HTMLElement | null;
    if (!startSpan || !endSpan) return null;

    let startOffset = getOffsetInSpan(startSpan, range.startContainer, range.startOffset);
    let endOffset = getOffsetInSpan(endSpan, range.endContainer, range.endOffset);

    if (startLine > endLine || (startLine === endLine && startOffset > endOffset)) {
      const tmpL = startLine; startLine = endLine; endLine = tmpL;
      const tmpO = startOffset; startOffset = endOffset; endOffset = tmpO;
    }

    const selectedText = sel.toString();
    if (!selectedText) return null;

    return {
      isMultiLine: startLine !== endLine,
      startLine,
      startOffset,
      endLine,
      endOffset,
      selectedText,
    };
  }

  function deleteSelectionRange(selInfo: SelectionInfo): void {
    if (!rightPaneEl) return;
    pushHistoryState(currentLines.join("\n"), rightPaneEl.scrollTop);
    const startText = currentLines[selInfo.startLine - 1] || "";
    const endText = currentLines[selInfo.endLine - 1] || "";
    const before = startText.slice(0, Math.min(selInfo.startOffset, startText.length));
    const after = endText.slice(Math.min(selInfo.endOffset, endText.length));
    const combined = before + after;

    currentLines[selInfo.startLine - 1] = combined;
    const deleteCount = selInfo.endLine - selInfo.startLine;
    if (deleteCount > 0) {
      currentLines.splice(selInfo.startLine, deleteCount);
    }
    reviewState.currentLines = currentLines;
    saveAndEdit(selInfo.startLine, selInfo.startOffset);
  }

  function replaceSelectionWithText(selInfo: SelectionInfo, insertedText: string): void {
    if (!rightPaneEl) return;
    pushHistoryState(currentLines.join("\n"), rightPaneEl.scrollTop);
    const startText = currentLines[selInfo.startLine - 1] || "";
    const endText = currentLines[selInfo.endLine - 1] || "";
    const before = startText.slice(0, Math.min(selInfo.startOffset, startText.length));
    const after = endText.slice(Math.min(selInfo.endOffset, endText.length));

    const insertLines = insertedText.split(/\r?\n/);
    if (insertLines.length === 1) {
      currentLines[selInfo.startLine - 1] = before + insertLines[0] + after;
      const deleteCount = selInfo.endLine - selInfo.startLine;
      if (deleteCount > 0) {
        currentLines.splice(selInfo.startLine, deleteCount);
      }
      reviewState.currentLines = currentLines;
      saveAndEdit(selInfo.startLine, selInfo.startOffset + insertLines[0].length);
    } else {
      const firstLine = before + insertLines[0];
      const lastLine = insertLines[insertLines.length - 1] + after;
      const middleLines = insertLines.slice(1, -1);
      const newBlock = [firstLine, ...middleLines, lastLine];

      const deleteCount = selInfo.endLine - selInfo.startLine + 1;
      currentLines.splice(selInfo.startLine - 1, deleteCount, ...newBlock);
      reviewState.currentLines = currentLines;
      const targetLine = selInfo.startLine + insertLines.length - 1;
      const targetOffset = insertLines[insertLines.length - 1].length;
      saveAndEdit(targetLine, targetOffset);
    }
  }

  function indentLines(fromLine: number, toLine: number, unindent: boolean): void {
    if (!rightPaneEl) return;
    pushHistoryState(currentLines.join("\n"), rightPaneEl.scrollTop);
    for (let l = fromLine; l <= toLine; l++) {
      const idx = l - 1;
      if (idx < 0 || idx >= currentLines.length) continue;
      const line = currentLines[idx];
      if (unindent) {
        if (line.startsWith("  ")) {
          currentLines[idx] = line.slice(2);
        } else if (line.startsWith(" ")) {
          currentLines[idx] = line.slice(1);
        } else if (line.startsWith("\t")) {
          currentLines[idx] = line.slice(1);
        }
      } else {
        currentLines[idx] = "  " + line;
      }
    }
    reviewState.currentLines = currentLines;
    triggerSave(vscode, fromLine, 0);
  }

  function onRightMouseDown(e: MouseEvent) {
    if (readOnly) return;
    const target = e.target as HTMLElement;
    if (target.closest("button, input, .block-chk")) return;

    isMouseDragging = false;
    mouseDownPos = { x: e.clientX, y: e.clientY };

    const targetLine = target.closest(".editor-line");
    const targetSpan = targetLine?.querySelector(".line-content") as HTMLElement | null;

    if (activeEditableSpan && activeEditableSpan !== targetSpan) {
      deactivateCurrentEditable();
    }
  }

  function onRightMouseMove(e: MouseEvent) {
    if (readOnly) return;
    if (e.buttons === 1) {
      const dx = Math.abs(e.clientX - mouseDownPos.x);
      const dy = Math.abs(e.clientY - mouseDownPos.y);
      if (dx > 4 || dy > 4) {
        if (!isMouseDragging) {
          isMouseDragging = true;
          if (activeEditableSpan) {
            deactivateCurrentEditable();
          }
        }
      }
    }
  }

  function onRightMouseUp(e: MouseEvent) {
    if (readOnly || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button, input, .block-chk")) return;

    const sel = window.getSelection();
    const hasRange = sel && !sel.isCollapsed && sel.toString().length > 0;

    if (!hasRange) {
      const targetLine = target.closest(".editor-line");
      const targetSpan = targetLine?.querySelector(".line-content") as HTMLElement | null;
      if (targetSpan) {
        activateLineEditing(targetSpan, e.clientX, e.clientY);
      }
    }
    isMouseDragging = false;
  }

  function onRightPaste(e: ClipboardEvent) {
    if (readOnly) return;
    const selInfo = getRightPaneSelection();
    if (selInfo) {
      e.preventDefault();
      const text = e.clipboardData?.getData("text") || "";
      if (text) {
        replaceSelectionWithText(selInfo, text);
      }
    }
  }

  function onRightKeyDown(e: KeyboardEvent) {
    if (readOnly) return;
    const selInfo = getRightPaneSelection();
    if (selInfo) {
      const isUndo = (e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === "z" || e.key === "Z");
      const isRedo = ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "z" || e.key === "Z")) ||
                     ((e.ctrlKey || e.metaKey) && (e.key === "y" || e.key === "Y"));
      if (isUndo) {
        e.preventDefault();
        stopEditing();
        performUndo(vscode);
        syncFromSingleton();
        return;
      }
      if (isRedo) {
        e.preventDefault();
        stopEditing();
        performRedo(vscode);
        syncFromSingleton();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "x" || e.key === "X")) {
        e.preventDefault();
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(selInfo.selectedText).catch(() => {});
        }
        deleteSelectionRange(selInfo);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "c" || e.key === "C" || e.key === "a" || e.key === "A")) {
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        deleteSelectionRange(selInfo);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const startText = currentLines[selInfo.startLine - 1] || "";
        const matchIndent = startText.slice(0, selInfo.startOffset).match(/^(\s*)/);
        const indent = matchIndent ? matchIndent[1] : "";
        replaceSelectionWithText(selInfo, "\n" + indent);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        if (selInfo.isMultiLine) {
          indentLines(selInfo.startLine, selInfo.endLine, e.shiftKey);
        } else {
          replaceSelectionWithText(selInfo, "  ");
        }
        return;
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        replaceSelectionWithText(selInfo, e.key);
        return;
      }
    }

    if (activeEditableSpan) {
      const lineRow = activeEditableSpan.closest(".editor-line");
      const lineNum = parseInt(lineRow?.getAttribute("data-line") || "1", 10);

      if ((e.metaKey || e.ctrlKey) && (e.key === "s" || (e as any).keyCode === 83)) {
        e.preventDefault();
        const curText = (activeEditableSpan.textContent || "").replace(/\u00A0/g, " ");
        currentLines[lineNum - 1] = curText;
        reviewState.currentLines = currentLines;
        triggerSave(vscode, lineNum, getCaretOffset(activeEditableSpan));
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        pushHistoryState(currentLines.join("\n"), rightPaneEl?.scrollTop);
        const caret = getCaretOffset(activeEditableSpan);
        const fullText = currentLines[lineNum - 1] || "";
        const updated = fullText.slice(0, caret) + "  " + fullText.slice(caret);
        currentLines[lineNum - 1] = updated;
        reviewState.currentLines = currentLines;
        activeEditableSpan.textContent = updated;
        setCaretPosition(activeEditableSpan, caret + 2);
        queueDebouncedSave(vscode, lineNum, caret + 2);
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        pushHistoryState(currentLines.join("\n"), rightPaneEl?.scrollTop);
        const caret = getCaretOffset(activeEditableSpan);
        const fullText = currentLines[lineNum - 1] || "";
        const before = fullText.slice(0, caret);
        const after = fullText.slice(caret);

        const matchIndent = before.match(/^(\s*)/);
        const indent = matchIndent ? matchIndent[1] : "";
        const newLineText = indent + after;

        currentLines[lineNum - 1] = before;
        currentLines.splice(lineNum, 0, newLineText);
        reviewState.currentLines = currentLines;
        saveAndEdit(lineNum + 1, indent.length);
        return;
      }

      if (e.key === "Backspace") {
        const caret = getCaretOffset(activeEditableSpan);
        if (caret === 0 && lineNum > 1) {
          e.preventDefault();
          pushHistoryState(currentLines.join("\n"), rightPaneEl?.scrollTop);
          const prevText = currentLines[lineNum - 2] || "";
          const curText = currentLines[lineNum - 1] || "";
          const merged = prevText + curText;

          currentLines[lineNum - 2] = merged;
          currentLines.splice(lineNum - 1, 1);
          reviewState.currentLines = currentLines;
          saveAndEdit(lineNum - 1, prevText.length);
          return;
        }
      }
    }
  }

  function handleLineInput(span: HTMLElement) {
    // VS Code also runs the undo of the browser, on a line that is no longer edited
    if (span !== activeEditableSpan) return;
    const lineNum = lineOf(span);
    if (!hasHistoryForTyping) {
      // One undo step until the next pause, when the text is saved
      pushHistoryState(currentLines.join("\n"), rightPaneEl?.scrollTop);
      hasHistoryForTyping = true;
    }
    currentLines[lineNum - 1] = textOf(span);
    reviewState.currentLines = currentLines;
    queueDebouncedSave(vscode, lineNum, getCaretOffset(span), () => {
      hasHistoryForTyping = false;
    });
  }

  // Global Keydown Listeners
  function handleGlobalKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") blameMenu = null;
    if (!readOnly) {
      const isUndo = (e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === "z" || e.key === "Z");
      const isRedo = ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "z" || e.key === "Z")) ||
                     ((e.ctrlKey || e.metaKey) && (e.key === "y" || e.key === "Y"));
      if (isUndo) {
        e.preventDefault();
        stopEditing();
        performUndo(vscode);
        syncFromSingleton();
        return;
      }
      if (isRedo) {
        e.preventDefault();
        stopEditing();
        performRedo(vscode);
        syncFromSingleton();
        return;
      }
    }

    if (e.key === "F4" || (e as any).keyCode === 115) {
      e.preventDefault();
      if (filePath) {
        vscode.postMessage({ type: "openFile", payload: filePath });
      }
    } else if (e.key === "F7" || (e as any).keyCode === 118) {
      e.preventDefault();
      if (e.shiftKey) {
        jumpDiff(-1, vscode);
      } else {
        jumpDiff(1, vscode);
      }
    }
  }

  // IPC Message Listener
  function handleMessage(event: MessageEvent<ExtensionToReviewMessage>) {
    const msg = event.data;
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case "fileDiff": {
        hideDiffNavigationHint();
        const data = msg.payload;
        const isSameFile = (filePath && filePath === (data.path || ""));
        if (data.focusTarget) saveAnswered();
        // An answer to an earlier save must not undo what was typed since
        if (isSameFile && hasUnsavedText()) return;

        const waiting = isSameFile ? afterSave : null;
        afterSave = null;
        if (waiting) queueMicrotask(waiting);

        const isIdentical = isSameFile &&
          diff === (data.diff || "") &&
          stagedDiff === (data.stagedDiff || "") &&
          baseContent === (data.baseContent !== undefined ? data.baseContent : "") &&
          currentContent === (data.currentContent !== undefined ? data.currentContent : "") &&
          imageDiff?.baseDataUri === data.imageDiff?.baseDataUri &&
          imageDiff?.currentDataUri === data.imageDiff?.currentDataUri &&
          readOnly === (data.readOnly === true) &&
          baseHash === (data.baseHash || "") &&
          baseTitle === (data.baseTitle || "") &&
          targetTitle === (data.targetTitle || "") &&
          !data.focusTarget;

        if (isIdentical) return;

        if (!isSameFile) {
          flushQueuedSave(vscode);
          if (runtime.scrollAnimId) {
            cancelAnimationFrame(runtime.scrollAnimId);
            runtime.scrollAnimId = null;
          }
          runtime.isSyncing = false;
          runtime.isRendering = false;
          runtime.activeScroller = null;
          runtime.savedScrollTop = null;
          lastRenderedFilePath = "";
          undoStack.length = 0;
          redoStack.length = 0;
          svgViewMode = 'preview';
          expanded = [];
        }

        baseImageDim = null;
        currentImageDim = null;

        filePath = data.path || "";
        fileName = data.fileName || filePath.split("/").pop() || "";
        fileDir = data.fileDir || filePath.split("/").slice(0, -1).join("/");
        diff = data.diff || "";
        stagedDiff = data.stagedDiff || "";
        baseContent = data.baseContent !== undefined ? data.baseContent : "";
        currentContent = data.currentContent !== undefined ? data.currentContent : "";
        imageDiff = data.imageDiff || null;
        filesList = data.filesList || [];
        currentFileIndex = data.currentFileIndex || 0;
        readOnly = data.readOnly === true;
        baseHash = data.baseHash || "";
        baseTitle = data.baseTitle || "";
        targetTitle = data.targetTitle || "";

        if (!isSameFile) {
          blames = { left: null, right: null };
          blameMenu = null;
        }
        if (!blameDefaultUsed && data.showBlame) blameOn = { left: true, right: true };
        blameDefaultUsed = true;

        const edited = activeEditableSpan;
        const caret = edited ? { line: lineOf(edited), offset: getCaretOffset(edited), text: textOf(edited) } : null;
        if (!isSameFile || readOnly) stopEditing();

        syncToSingleton();
        parseDiffData(reviewState.diff);
        syncFromSingleton();
        for (const side of SIDES) requestBlame(side);

        if (activeEditableSpan && caret && currentLines[caret.line - 1] !== caret.text) {
          // The file changed on disk under the caret
          stopEditing();
          void editLineAt(caret.line, caret.offset);
        }

        vscode.postMessage({
          type: "webviewLog",
          payload: `fileDiff parsed for ${filePath}: baseLines=${baseLines.length}, currentLines=${currentLines.length}, blocks=${blocks.length}`,
        });

        requestAnimationFrame(() => {
          if (runtime.savedScrollTop !== null && rightPaneEl && leftPaneEl) {
            runtime.isSyncing = true;
            rightPaneEl.scrollTop = runtime.savedScrollTop;
            if (options.syncScroll) leftPaneEl.scrollTop = matchingTop("right", runtime.savedScrollTop);
            updateScrollPositions();
            requestAnimationFrame(() => {
              runtime.isSyncing = false;
            });
          } else {
            updateScrollPositions();
            if (viewBlocks.length > 0) {
              const targetDir = (reviewState.pendingJumpDirection !== null && reviewState.pendingJumpDirection !== undefined)
                ? reviewState.pendingJumpDirection
                : 1;
              reviewState.pendingJumpDirection = null;
              reviewState.pendingFromFileList = null;
              const targetIdx = targetDir > 0 ? 0 : viewBlocks.length - 1;
              jumpToBlock(targetIdx, false);
              highlightActiveBlock(viewBlocks[targetIdx].id);
              window.focus();
              (unifiedPaneEl ?? rightPaneEl)?.focus();
            }
          }
        });
        break;
      }
      case "settingsUpdate": {
        for (const side of SIDES) requestBlame(side);
        break;
      }
      case "sideBlame": {
        const { side, blame } = msg.payload;
        if (msg.payload.filePath !== filePath || !blameOn[side]) break;
        blames = { ...blames, [side]: blame && { data: blame, lines: blameRequests[side] } };
        break;
      }
      case "stagedDiffUpdated": {
        stagedDiff = msg.payload.stagedDiff || "";
        reviewState.stagedDiff = stagedDiff;
        markStagedBlocks(blocks, stagedDiff, baseContent);
        blocks = [...blocks];
        reviewState.blocks = blocks;
        break;
      }
      case "jumpDiff": {
        const direction = msg.payload?.direction || 1;
        const fromFileList = msg.payload?.fromFileList === true;
        if (blocks && blocks.length > 0) {
          if (fromFileList) {
            jumpFirstOrLastDiff(direction);
          } else {
            jumpDiff(direction, vscode);
          }
        } else {
          reviewState.pendingJumpDirection = direction;
          reviewState.pendingFromFileList = fromFileList;
        }
        window.focus();
        requestAnimationFrame(() => {
          rightPaneEl?.focus();
        });
        break;
      }
      case "themeTokens": {
        const tokens = msg.payload;
        if (!tokens) break;
        let styleEl = document.getElementById("dynamic-syntax-tokens");
        if (!styleEl) {
          styleEl = document.createElement("style");
          styleEl.id = "dynamic-syntax-tokens";
          document.head.appendChild(styleEl);
        }
        styleEl.textContent = `
          :root {
            --syn-kwd: ${tokens.kwd} !important;
            --syn-type: ${tokens.type} !important;
            --syn-fn: ${tokens.fn} !important;
            --syn-str: ${tokens.str} !important;
            --syn-num: ${tokens.num} !important;
            --syn-const: ${tokens.constVal} !important;
            --syn-var: ${tokens.varVal} !important;
            --syn-comment: ${tokens.comment} !important;
            --syn-anno: ${tokens.anno || tokens.type} !important;
            --syn-punct: ${tokens.punct || "#948a8b"} !important;
          }
        `;
        break;
      }
    }
  }

  // Floating tooltip initialization
  function initTooltips(): () => void {
    let tooltipEl = document.getElementById("studio-tooltip");
    if (!tooltipEl) {
      tooltipEl = document.createElement("div");
      tooltipEl.id = "studio-tooltip";
      tooltipEl.className = "studio-floating-tooltip";
      document.body.appendChild(tooltipEl);
    }

    let hoverTimer: any = null;
    let currentTarget: HTMLElement | null = null;

    const onMouseOver = (e: MouseEvent) => {
      const target = (e.target as HTMLElement | null)?.closest("[data-tooltip], [title]") as HTMLElement | null;
      if (!target) {
        hideTooltip();
        return;
      }

      if (target.hasAttribute("title") && !target.hasAttribute("data-tooltip")) {
        const titleText = target.getAttribute("title") || "";
        target.removeAttribute("title");
        target.setAttribute("data-tooltip", titleText);
      } else if (target.hasAttribute("title")) {
        target.removeAttribute("title");
      }

      if (currentTarget === target) return;
      currentTarget = target;

      if (hoverTimer) clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        showTooltip(target);
      }, 180);
    };

    const onMouseOut = (e: MouseEvent) => {
      const related = e.relatedTarget as HTMLElement | null;
      if (currentTarget && (!related || !currentTarget.contains(related))) {
        hideTooltip();
      }
    };

    const hideTooltip = () => {
      if (hoverTimer) {
        clearTimeout(hoverTimer);
        hoverTimer = null;
      }
      currentTarget = null;
      if (tooltipEl) {
        tooltipEl.classList.remove("visible");
        tooltipEl.style.display = "none";
      }
    };

    const showTooltip = (target: HTMLElement) => {
      const text = target.getAttribute("data-tooltip");
      if (!text || !tooltipEl) return;
      const shortcut = target.getAttribute("data-shortcut");

      const part = (name: string, value: string) => {
        const el = document.createElement("span");
        el.className = name;
        el.textContent = value;
        return el;
      };
      tooltipEl.replaceChildren(part("tooltip-text", text), ...(shortcut ? [part("tooltip-shortcut", shortcut)] : []));
      tooltipEl.style.display = "flex";
      tooltipEl.classList.remove("visible");

      const rect = target.getBoundingClientRect();
      const tipRect = tooltipEl.getBoundingClientRect();

      let top = rect.bottom + 6;
      let left = rect.left + (rect.width / 2) - (tipRect.width / 2);

      if (top + tipRect.height > window.innerHeight - 6) {
        top = rect.top - tipRect.height - 6;
      }
      if (left < 6) left = 6;
      if (left + tipRect.width > window.innerWidth - 6) {
        left = window.innerWidth - tipRect.width - 6;
      }

      tooltipEl.style.top = `${Math.round(top)}px`;
      tooltipEl.style.left = `${Math.round(left)}px`;
      requestAnimationFrame(() => {
        if (tooltipEl) tooltipEl.classList.add("visible");
      });
    };

    document.addEventListener("mouseover", onMouseOver, true);
    document.addEventListener("mouseout", onMouseOut, true);
    document.addEventListener("click", hideTooltip, true);
    window.addEventListener("scroll", hideTooltip, true);

    return () => {
      document.removeEventListener("mouseover", onMouseOver, true);
      document.removeEventListener("mouseout", onMouseOut, true);
      document.removeEventListener("click", hideTooltip, true);
      window.removeEventListener("scroll", hideTooltip, true);
      if (tooltipEl && tooltipEl.parentNode) {
        tooltipEl.parentNode.removeChild(tooltipEl);
      }
    };
  }

  onMount(() => {
    runtime.updateRibbonsFn = updateScrollPositions;
    runtime.getBlocks = () => viewBlocks;
    runtime.scrollTargets = scrollTargets;
    runtime.setActiveBlockId = (id: number | null) => {
      activeBlockId = id;
    };
    window.addEventListener("message", handleMessage);
    window.addEventListener("keydown", handleGlobalKeyDown);

    const onWindowError = (e: ErrorEvent) => {
      vscode.postMessage({
        type: "webviewError",
        payload: `${e.message} at ${e.filename}:${e.lineno}:${e.colno}`,
      });
    };
    const onUnhandledRejection = (e: PromiseRejectionEvent) => {
      vscode.postMessage({
        type: "webviewError",
        payload: `Unhandled rejection: ${e.reason?.stack || e.reason}`,
      });
    };
    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);

    const cleanupTooltips = initTooltips();

    // Handshake
    vscode.postMessage({ type: "ready" });

    return () => {
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("keydown", handleGlobalKeyDown);
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      runtime.setActiveBlockId = null;
      cleanupTooltips();
    };
  });
</script>

<svelte:window
  bind:innerHeight={windowHeight}
  onpointerdown={(e) => { if (!(e.target as Element).closest?.(".blame-menu")) blameMenu = null; }}
  onwheel={() => (blameMenu = null)}
  onblur={() => (blameMenu = null)}
/>

{#snippet blameColumn(cells: typeof leftBlameCells, side: MergeSide)}
  {#if cells.length > 0}
    <BlameColumn
      {cells}
      ellipsis={(blames[side] ?? blames.left)!.data.ellipsis}
      viewHeight={viewH}
      onShowCommit={(hash) => vscode.postMessage({ type: "showCommit", payload: hash })}
      onResize={(width, done) => resizeBlame(side, width, done)}
    />
  {/if}
{/snippet}

<div class="studio-diff-container">
  <ReviewToolbar
    {options}
    status={statusText(viewBlocks, blocks.length, options, readOnly)}
    files={filesList}
    {currentFileIndex}
    imageMode={imageDiff?.kind ?? null}
    {svgViewMode}
    onChange={changeOptions}
    onPrevDiff={() => jumpDiff(-1, vscode)}
    onNextDiff={() => jumpDiff(1, vscode)}
    onOpenFile={() => { if (filePath) vscode.postMessage({ type: 'openFile', payload: filePath }); }}
    onGoToFile={(index) => goToFile(index, index < currentFileIndex ? -1 : 1)}
    onToggleSvgViewMode={() => { svgViewMode = svgViewMode === 'preview' ? 'code' : 'preview'; }}
  />

  {#snippet lock()}
    <svg class="header-lock" width="12" height="12" viewBox="0 0 12 12" fill="none" role="img" aria-label="Read-only">
      <rect x="2" y="5.5" width="8" height="5" rx="1" stroke="currentColor" />
      <path d="M4 5.5V3.5a2 2 0 0 1 4 0v2" stroke="currentColor" />
    </svg>
  {/snippet}

  <!-- Column Headers -->
  <div class="studio-diff-columns-header">
    <div class="col-header-pane left-header">
      {@render lock()}
      <span class="pane-revision">{baseTitle || baseHash || "HEAD"}</span>
      <span class="pane-title" title={filePath}>{filePath}</span>
    </div>
    <div class="col-header-gutter"></div>
    <div class="col-header-pane right-header">
      {#if readOnly}
        {@render lock()}
        <span class="pane-revision">{targetTitle || "Current version"}</span>
      {:else}
        <label class="current-version-label" data-tooltip="Stage / Unstage entire file">
          <span class="studio-chk-wrap">
            <input
              type="checkbox"
              id="chk-master-version"
              checked={isMasterChecked}
              indeterminate={isMasterIndeterminate}
              onchange={handleToggleMasterStage}
            />
            <span class="chk-custom">
              <svg class="chk-mark" width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path d="M1.8 5.2L4 7.4L8.2 2.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <svg class="chk-indet" width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path d="M2 5H8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
              </svg>
            </span>
          </span>
          <span>{targetTitle || "Current version"}</span>
        </label>
      {/if}
    </div>
    {#if !showImagePreview}
      <div class="col-header-ruler-spacer"></div>
    {/if}
  </div>

  <!-- Diff Viewport Wrapper -->
  {#snippet emptyHint()}
    <div style="height: 100%; display: flex; align-items: center; justify-content: center; color: var(--vscode-descriptionForeground, #7f848e); font-size: 13px; pointer-events: none;">
      <span>{filePath ? 'No differences or empty file' : 'Loading diff...'}</span>
    </div>
  {/snippet}

  {#snippet foldLine(fold: number)}
    <button type="button" class="fold-row" title="Show unchanged lines" onclick={() => expandFold(fold)}>
      <span>{folds[fold].right[1] - folds[fold].right[0] + 1} unchanged lines</span>
    </button>
  {/snippet}

  <div
    class="studio-diff-viewport-wrapper"
    class:hide-line-numbers={!options.lineNumbers}
    class:show-indent-guides={options.indentGuides}
    style:--indent-unit={`${indentUnit}ch`}
  >
    {#if showImagePreview && imageDiff}
      <!-- Left Image Pane (Base) -->
      <div class="image-diff-pane left-pane">
        {#if imageDiff.baseDataUri}
          <div class="image-diff-stage">
            <div class="image-checkerboard">
              <img
                src={imageDiff.baseDataUri}
                alt={`Base ${fileName}`}
                class="image-diff-img"
                onload={(e) => {
                  const img = e.currentTarget as HTMLImageElement;
                  baseImageDim = { width: img.naturalWidth, height: img.naturalHeight };
                }}
              />
            </div>
            <div class="image-diff-meta">
              {#if baseImageDim}
                <span>{baseImageDim.width} × {baseImageDim.height} px</span>
              {/if}
              {#if imageDiff.baseSize !== undefined}
                <span>{formatBytes(imageDiff.baseSize)}</span>
              {/if}
            </div>
          </div>
        {:else}
          <div class="image-diff-empty">No previous image</div>
        {/if}
      </div>

      <div class="image-diff-divider"></div>

      <!-- Right Image Pane (Current) -->
      <div class="image-diff-pane right-pane">
        {#if imageDiff.currentDataUri}
          <div class="image-diff-stage">
            <div class="image-checkerboard">
              <img
                src={imageDiff.currentDataUri}
                alt={`Current ${fileName}`}
                class="image-diff-img"
                onload={(e) => {
                  const img = e.currentTarget as HTMLImageElement;
                  currentImageDim = { width: img.naturalWidth, height: img.naturalHeight };
                }}
              />
            </div>
            <div class="image-diff-meta">
              {#if currentImageDim}
                <span>{currentImageDim.width} × {currentImageDim.height} px</span>
              {/if}
              {#if imageDiff.currentSize !== undefined}
                <span>{formatBytes(imageDiff.currentSize)}</span>
              {/if}
            </div>
          </div>
        {:else}
          <div class="image-diff-empty">No current image (Deleted)</div>
        {/if}
      </div>
    {:else if isUnified}
      <div class="editor-pane unified-pane" tabindex="0" role="region" aria-label="Unified diff" bind:this={unifiedPaneEl}
        onscroll={() => (sUnified = unifiedPaneEl?.scrollTop ?? 0)}
        oncontextmenu={(e) => openBlameMenu(SIDES, e)}
      >
        {#if hasNoLines}
          {@render emptyHint()}
        {:else}
          <div class="editor-lines-container" class:read-only={readOnly} style:--blame-width={blameWidth("right", "left")}>
            {@render blameColumn(unifiedBlameCells, "right")}
            {#each unifiedRenderLines as line (line.key)}
              {#if line.fold >= 0}
                {@render foldLine(line.fold)}
              {:else}
                <div class={line.rowClass}>
                  <span class="gutter-num">{line.left ?? ""}</span>
                  <span class="gutter-num gutter-num-right">{line.right ?? ""}</span>
                  {#if !readOnly}
                    <span class="unified-controls">
                      {#if line.block}
                        <BlockControls block={line.block} onRevert={handleRevertBlock} onToggleStage={handleToggleStageBlock} />
                      {/if}
                    </span>
                  {/if}
                  <span class="line-content" style:--indent={line.indent}>{@html line.html || "&nbsp;"}</span>
                </div>
              {/if}
            {/each}
          </div>
        {/if}
      </div>

      <OverviewRuler blocks={viewBlocks} rowsOf={rowsOfBlock} totalRows={unified.length} onJumpToBlock={(idx) => jumpToBlock(idx, true)} />
    {:else}
      <!-- Left Pane (Base) -->
      <div
        class="editor-pane left-pane"
        bind:this={leftPaneEl}
        onscroll={onLeftScroll}
        onwheel={(e) => onWheelPane(leftPaneEl, "left", e)}
        onpointerdown={() => setScroller("left")}
        oncontextmenu={(e) => openBlameMenu(["left"], e)}
      >
        {#if hasNoLines}
          {@render emptyHint()}
        {:else}
          <div class="editor-lines-container" style:--blame-width={blameWidth("left")}>
            {@render blameColumn(leftBlameCells, "left")}
            {#each leftRenderLines as line (line.key)}
              {#if line.fold >= 0}
                {@render foldLine(line.fold)}
              {:else}
                <div class={line.rowClass} data-line={line.lineNum}>
                  <span class="gutter-num">{line.lineNum}</span>
                  <span class="line-content" style:--indent={line.indent}>{@html line.html || "&nbsp;"}</span>
                </div>
              {/if}
            {/each}
            {#each leftInsertions as ins (ins.id)}
              <div class="diff-insertion-line insertion-add" style={`top: ${ins.topY}px;`}></div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Middle Gutter (SVG Ribbons & Actions) -->
      <DiffRibbon
        bind:gutterEl={middleGutterEl}
        blocks={viewBlocks}
        leftRow={(line) => leftRows.row(line)}
        rightRow={(line) => rightRows.row(line)}
        {sLeft}
        {sRight}
        {viewH}
        {readOnly}
        {activeBlockId}
        onRevertBlock={handleRevertBlock}
        onToggleStageBlock={handleToggleStageBlock}
      />

      <!-- Right Pane (Current Working Copy) -->
      <div
        class="editor-pane right-pane"
        tabindex="0"
        bind:this={rightPaneEl}
        onscroll={onRightScroll}
        onwheel={(e) => onWheelPane(rightPaneEl, "right", e)}
        onpointerdown={() => setScroller("right")}
        oncontextmenu={(e) => openBlameMenu(["right"], e)}
        onmousedown={onRightMouseDown}
        onmousemove={onRightMouseMove}
        onmouseup={onRightMouseUp}
        onkeydown={onRightKeyDown}
        onpaste={onRightPaste}
      >
        {#if hasNoLines}
          {@render emptyHint()}
        {:else}
          <div class="editor-lines-container" style:--blame-width={blameWidth("right")}>
            {@render blameColumn(rightBlameCells, "right")}
            {#each rightRenderLines as line (line.key)}
              {#if line.fold >= 0}
                {@render foldLine(line.fold)}
              {:else}
                <div class={`${line.rowClass} in-right`} data-line={line.lineNum}>
                  <span class="gutter-num">{line.lineNum}</span>
                  <span
                    class="line-content"
                    style:--indent={line.indent}
                    data-line={line.lineNum}
                    oninput={(e) => handleLineInput(e.currentTarget as HTMLElement)}
                  >
                    {@html (editing?.line === line.lineNum ? editing.html : line.html) || "&nbsp;"}
                  </span>
                </div>
              {/if}
            {/each}
            {#each rightInsertions as ins (ins.id)}
              <div class="diff-insertion-line insertion-del" style={`top: ${ins.topY}px;`}></div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Overview Ruler -->
      <OverviewRuler
        blocks={viewBlocks}
        rowsOf={rowsOfBlock}
        totalRows={rightRows.items.length}
        onJumpToBlock={(idx) => jumpToBlock(idx, true)}
      />
    {/if}
  </div>
</div>

{#if blameMenu}
  <div class="toolbar-menu blame-menu" role="menu" style={`left: ${blameMenu.x}px; top: ${blameMenu.y}px;`}>
    <button type="button" class="toolbar-menu-item" role="menuitem" onclick={() => blameMenu && toggleBlame(blameMenu.sides)}>
      {blameMenu.sides.some((side) => blameOn[side]) ? "Hide Git Blame" : "Show Git Blame"}
    </button>
  </div>
{/if}
