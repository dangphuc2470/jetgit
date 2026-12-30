<script lang="ts">
  import type { DiffBlock } from "./types";

  interface Props {
    block: DiffBlock;
    onRevert: (block: DiffBlock) => void;
    onToggleStage: (block: DiffBlock, checked: boolean) => void;
  }

  let { block, onRevert, onToggleStage }: Props = $props();
</script>

<button type="button" class="block-revert-btn" data-tooltip="Revert change (Accept base revision)" onclick={() => onRevert(block)}>
  <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
    <path d="M7.5 11.5L12 7L7.5 2.5M2.5 11.5L7 7L2.5 2.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.3" />
  </svg>
</button>
<label class="studio-chk-wrap" data-tooltip="Stage / Unstage change">
  <input type="checkbox" class="block-chk" checked={block.staged} onchange={(e) => onToggleStage(block, e.currentTarget.checked)} />
  <span class="chk-custom">
    <svg class="chk-mark" width="10" height="10" viewBox="0 0 10 10" fill="none">
      <path d="M1.8 5.2L4 7.4L8.2 2.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </span>
</label>
