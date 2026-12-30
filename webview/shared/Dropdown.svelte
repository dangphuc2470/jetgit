<script lang="ts">
  import { openOptions } from "./vscodeApi";

  interface Props {
    /** What the choice is about, for screen readers. */
    label: string;
    options: readonly { value: string; label: string }[];
    value: string;
    disabled?: boolean;
    color?: string;
    onChange: (value: string) => void;
  }

  let { label, options, value, disabled = false, color, onChange }: Props = $props();

  const shown = $derived(options.find((o) => o.value === value)?.label ?? value);

  function open(e: Event) {
    e.preventDefault();
    e.stopPropagation();
    openOptions(e.currentTarget as HTMLElement, options, value, (picked) => {
      if (picked !== value) onChange(picked);
    });
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") open(e);
    else if (e.key === "Enter" || e.key === " ") e.stopPropagation();
  }
</script>

<!-- The browser draws the list of a <select> itself, without the colors of the theme -->
<button
  type="button"
  class="dropdown"
  aria-haspopup="listbox"
  aria-label={`${label}: ${shown}`}
  {disabled}
  style:color
  onclick={open}
  onkeydown={onKeyDown}
>
  <span>{shown}</span>
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
    <path d="M4 6l4 4 4-4" />
  </svg>
</button>

<style>
  .dropdown {
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-shrink: 0;
    height: 26px;
    padding: 0 6px 0 8px;
    background: var(--vscode-dropdown-background, var(--vscode-input-background));
    color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
    border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, rgba(128, 128, 128, 0.35)));
    border-radius: 4px;
    font: inherit;
    font-size: 12px;
    white-space: nowrap;
    cursor: pointer;
  }

  .dropdown:focus-visible {
    outline: none;
    border-color: var(--vscode-focusBorder);
  }

  .dropdown:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
