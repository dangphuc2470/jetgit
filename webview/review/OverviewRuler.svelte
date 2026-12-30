<script lang="ts">
  import type { DiffBlock } from "./types";

  interface Props {
    blocks: DiffBlock[];
    /** First row and number of rows of a block. */
    rowsOf: (block: DiffBlock) => [number, number];
    totalRows: number;
    onJumpToBlock: (index: number) => void;
  }

  let { blocks, rowsOf, totalRows, onJumpToBlock }: Props = $props();

  let safeTotal = $derived(Math.max(totalRows, 1));
</script>

<div class="studio-overview-ruler">
  {#each blocks as b, idx (b.id)}
    {@const lineStart = b.isRightEmpty ? b.leftStart : b.rightStart}
    {@const [row, rowCount] = rowsOf(b)}
    {@const topPct = (row / safeTotal) * 100}
    {@const heightPct = Math.max((rowCount / safeTotal) * 100, 1.2)}
    <div
      class={`ruler-stripe stripe-${b.type}`}
      style={`top: ${topPct}%; height: ${heightPct}%;`}
      title={`${b.type.toUpperCase()}: Line ${lineStart}`}
      role="button"
      tabindex="0"
      onclick={() => onJumpToBlock(idx)}
      onkeydown={(e) => { if (e.key === 'Enter') onJumpToBlock(idx); }}
    ></div>
  {/each}
</div>
