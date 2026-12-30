<script lang="ts">
  import type { MergeBlame } from "../shared/protocol";
  import { LINE_HEIGHT } from "./state";

  interface Props {
    /** The lines near the screen: their row and commit. A line without a commit still hides the code under it. */
    cells: { row: number; commit?: MergeBlame["commits"][number]; kind: string }[];
    ellipsis: MergeBlame["ellipsis"];
    viewHeight: number;
    onShowCommit: (hash: string) => void;
    /** In pixels, or 0 to follow the settings. */
    onResize: (width: number, done: boolean) => void;
  }

  let { cells, ellipsis, viewHeight, onShowCommit, onResize }: Props = $props();
  let column: HTMLElement;
  let resizing = $state(false);

  function startResize(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const grip = e.currentTarget as HTMLElement;
    const from = column.getBoundingClientRect().width;
    // The date stays visible, with the space of one character on both sides
    const date = column.querySelector(".blame-date")?.getBoundingClientRect().width ?? 0;
    const min = Math.max(40, (date * 10) / 8);
    const max = Math.max(min, column.closest(".editor-pane")!.clientWidth - 140);
    const startX = e.clientX;
    let width = 0;
    grip.setPointerCapture(e.pointerId);
    resizing = true;
    const move = (ev: PointerEvent) => {
      if (ev.clientX === startX && !width) return;
      width = Math.round(Math.max(min, Math.min(from + ev.clientX - startX, max)));
      onResize(width, false);
    };
    const end = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("lostpointercapture", end);
      resizing = false;
      if (width) onResize(width, true);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("lostpointercapture", end);
  }
</script>

<div class="blame-column" bind:this={column}>
  {#each cells as { row, commit, kind } (row)}
    <div class={`blame-cell ${kind}`} style:top={`${row * LINE_HEIGHT}px`} style:--blame={commit?.background}>
      {#if commit}
        <button
          type="button"
          data-tooltip={`${commit.details}\n\nClick to show ${commit.hash.slice(0, 8)} in Jet Log`}
          onclick={() => onShowCommit(commit.hash)}
        >
          <span class="blame-date">{commit.date}</span>
          <span class="blame-name" class:cut-left={ellipsis === "left"}><bdi>{commit.author}</bdi></span>
        </button>
      {/if}
    </div>
  {/each}
</div>
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="blame-grip"
  class:resizing
  style:--height={`${viewHeight}px`}
  data-tooltip="Drag to resize, double-click to reset"
  onpointerdown={startResize}
  onmousedown={(e) => e.stopPropagation()}
  onmouseup={(e) => e.stopPropagation()}
  ondblclick={() => onResize(0, true)}
></div>
