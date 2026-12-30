<script module lang="ts">
  import type { MergeBlame } from "../shared/protocol";

  export interface Hovered {
    commit: MergeBlame["commits"][number];
    /** The cell under the mouse. */
    cell: DOMRect;
  }
</script>

<script lang="ts">
  interface Props {
    hovered: Hovered;
    onShowCommit: (hash: string) => void;
    onEnter: () => void;
    onLeave: () => void;
  }

  let { hovered, onShowCommit, onEnter, onLeave }: Props = $props();
  let width = $state(0);
  let height = $state(0);
  let details = $derived(hovered.commit.details.split("\n"));
  let left = $derived(Math.max(6, Math.min(hovered.cell.left, window.innerWidth - width - 6)));
  let top = $derived(
    hovered.cell.bottom + height + 6 > window.innerHeight ? hovered.cell.top - height : hovered.cell.bottom,
  );
</script>

<div
  class="blame-hover"
  role="tooltip"
  bind:offsetWidth={width}
  bind:offsetHeight={height}
  style={`left: ${left}px; top: ${top}px; visibility: ${height ? "visible" : "hidden"};`}
  onpointerenter={onEnter}
  onpointerleave={onLeave}
>
  {#each details as line}
    <p>{line}</p>
  {/each}
  <button type="button" onclick={() => onShowCommit(hovered.commit.hash)}>
    Show {hovered.commit.hash.slice(0, 8)} in Jet Log
  </button>
</div>

<style>
  .blame-hover {
    position: fixed;
    z-index: 90;
    max-width: min(520px, calc(100vw - 12px));
    padding: 6px 10px;
    border: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-widget-border, transparent));
    border-radius: 5px;
    background: var(--vscode-editorHoverWidget-background, var(--vscode-editorWidget-background));
    box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.36));
    color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
    font-size: 13px;
    line-height: 1.5;
    user-select: text;
    -webkit-user-select: text;
  }
  p {
    margin: 0 0 8px;
    overflow-wrap: anywhere;
  }
  button {
    padding: 0;
    border: 0;
    background: none;
    color: var(--vscode-textLink-foreground);
    font: inherit;
    cursor: pointer;
  }
  button:hover,
  button:focus-visible {
    color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground));
    text-decoration: underline;
    outline: none;
  }
</style>
