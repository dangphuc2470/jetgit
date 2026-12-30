<script lang="ts">
  import type { ViewOptions } from "./diffView";

  interface Props {
    options: ViewOptions;
    status: string;
    files: string[];
    currentFileIndex: number;
    imageMode?: "binary" | "svg" | null;
    svgViewMode?: "preview" | "code";
    onChange: (change: Partial<ViewOptions>) => void;
    onPrevDiff: () => void;
    onNextDiff: () => void;
    onOpenFile: () => void;
    onGoToFile: (index: number) => void;
    onToggleSvgViewMode: () => void;
  }

  let {
    options,
    status,
    files,
    currentFileIndex,
    imageMode = null,
    svgViewMode = "preview",
    onChange,
    onPrevDiff,
    onNextDiff,
    onOpenFile,
    onGoToFile,
    onToggleSvgViewMode,
  }: Props = $props();

  type Menu = "files" | "viewer" | "ignore" | "highlight" | "settings";

  const VIEWERS = [
    ["side", "Side-by-side viewer"],
    ["unified", "Unified viewer"],
  ] as const;
  const IGNORE = [
    ["none", "Do not ignore"],
    ["trim", "Trim whitespaces"],
    ["whitespace", "Ignore whitespaces"],
    ["whitespaceAndEmpty", "Ignore whitespaces and empty lines"],
  ] as const;
  const HIGHLIGHT = [
    ["lines", "Highlight lines"],
    ["words", "Highlight words"],
    ["chars", "Highlight characters"],
    ["none", "Do not highlight"],
  ] as const;
  const APPEARANCE = [
    ["whitespaces", "Show whitespaces"],
    ["lineNumbers", "Show line numbers"],
    ["indentGuides", "Show indent guides"],
  ] as const;
  const CONTEXT = [1, 2, 4, 8];

  let showsImage = $derived(imageMode === "binary" || (imageMode === "svg" && svgViewMode === "preview"));
  let open = $state<{ menu: Menu; left: number; top: number } | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let opener: HTMLElement | null = null;

  const label = (list: ReadonlyArray<readonly [string, string]>, value: string) => list.find(([v]) => v === value)?.[1] ?? "";

  function toggle(menu: Menu, e: MouseEvent) {
    if (open?.menu === menu) return close();
    opener = e.currentTarget as HTMLElement;
    const rect = opener.getBoundingClientRect();
    open = { menu, left: rect.left, top: rect.bottom + 3 };
  }

  function close(focusOpener = false) {
    open = null;
    if (focusOpener) opener?.focus();
  }

  function pick(change: Partial<ViewOptions>) {
    onChange(change);
    close();
  }

  // Keep the menu inside the window, and start at the selected item
  $effect(() => {
    if (!open || !menuEl) return;
    const overflow = open.left + menuEl.offsetWidth - window.innerWidth + 6;
    if (overflow > 0) menuEl.style.left = `${Math.max(6, open.left - overflow)}px`;
    const item = menuEl.querySelector<HTMLElement>("[aria-checked='true']") ?? menuEl.querySelector<HTMLElement>("button");
    item?.focus();
  });

  function onMenuKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const items = [...(menuEl?.querySelectorAll<HTMLElement>("button") ?? [])];
      const next = items.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1);
      items[(next + items.length) % items.length]?.focus();
    }
  }

  function onWindowPointerDown(e: PointerEvent) {
    const target = e.target as Node;
    if (open && !menuEl?.contains(target) && !opener?.contains(target)) close();
  }

  const splitPath = (path: string) => {
    const at = path.lastIndexOf("/");
    return { name: path.slice(at + 1), dir: at > 0 ? path.slice(0, at) : "" };
  };
</script>

<svelte:window onpointerdown={onWindowPointerDown} onblur={() => close()} onresize={() => close()} />

{#snippet icon(d: string)}
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path {d} stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
{/snippet}

{#snippet selector(menu: Menu, text: string)}
  <button
    type="button"
    class="dropdown-pill"
    class:open={open?.menu === menu}
    id={`select-${menu}`}
    aria-haspopup="menu"
    aria-expanded={open?.menu === menu}
    onclick={(e) => toggle(menu, e)}
  >
    <span class="pill-text">{text}</span>
    <span class="pill-arrow">
      <svg width="8" height="8" viewBox="0 0 8 8" fill="none">
        <path d="M1.5 2.75L4 5.25L6.5 2.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </span>
  </button>
{/snippet}

{#snippet item(text: string, checked: boolean, run: () => void, role: "menuitemradio" | "menuitemcheckbox" = "menuitemradio")}
  <button type="button" class="toolbar-menu-item" {role} aria-checked={checked} onclick={run}>
    <span class="toolbar-menu-check">{#if checked}{@render icon("M3.5 8.5L6.5 11.5L12.5 5")}{/if}</span>
    <span>{text}</span>
  </button>
{/snippet}

<div class="studio-toolbar">
  <div class="toolbar-left-group">
    {#if !showsImage}
      <button type="button" class="icon-tool-btn" id="btn-prev-diff" data-tooltip="Previous Difference" data-shortcut="Shift+F7" onclick={onPrevDiff}>
        {@render icon("M8 13V3M4 7L8 3L12 7")}
      </button>
      <button type="button" class="icon-tool-btn" id="btn-next-diff" data-tooltip="Next Difference" data-shortcut="F7" onclick={onNextDiff}>
        {@render icon("M8 3V13M4 9L8 13L12 9")}
      </button>
    {/if}
    <button type="button" class="icon-tool-btn" id="btn-open-file" data-tooltip="Jump to Source" data-shortcut="F4" onclick={onOpenFile}>
      {@render icon("M10.5 3L13 5.5L5.5 13H3V10.5L10.5 3ZM8.75 4.75L11.25 7.25")}
    </button>

    <div class="toolbar-divider"></div>

    <button
      type="button"
      class="icon-tool-btn"
      class:disabled={currentFileIndex <= 0}
      id="btn-prev-file"
      data-tooltip="Previous File"
      disabled={currentFileIndex <= 0}
      onclick={() => onGoToFile(currentFileIndex - 1)}
    >
      {@render icon("M13 8H3M7 4L3 8L7 12")}
    </button>
    <button
      type="button"
      class="icon-tool-btn"
      class:disabled={currentFileIndex >= files.length - 1}
      id="btn-next-file"
      data-tooltip="Next File"
      disabled={currentFileIndex >= files.length - 1}
      onclick={() => onGoToFile(currentFileIndex + 1)}
    >
      {@render icon("M3 8H13M9 4L13 8L9 12")}
    </button>
    <button
      type="button"
      class="icon-tool-btn"
      class:active={open?.menu === "files"}
      class:disabled={files.length === 0}
      id="btn-files"
      data-tooltip="Go to Changed File"
      aria-haspopup="menu"
      disabled={files.length === 0}
      onclick={(e) => toggle("files", e)}
    >
      {@render icon("M3 2.5H12V10M3 2.5V13.5H9M5.5 5.5H9.5M5.5 8H9.5M5.5 10.5H7.5M11 12.5L12.75 14.25L14.5 12.5")}
    </button>

    <div class="toolbar-divider"></div>

    {#if imageMode === "svg"}
      <button type="button" class="dropdown-pill" id="pill-svg-view-mode" onclick={onToggleSvgViewMode}>
        <span class="pill-text">{svgViewMode === "preview" ? "Show code" : "Show image"}</span>
      </button>
    {/if}

    {#if !showsImage}
      {@render selector("viewer", label(VIEWERS, options.viewer))}
      {@render selector("ignore", label(IGNORE, options.ignore))}
      {@render selector("highlight", label(HIGHLIGHT, options.highlight))}

      <button
        type="button"
        class="icon-tool-btn"
        class:active={options.collapse}
        id="btn-collapse"
        data-tooltip="Collapse Unchanged Fragments"
        aria-pressed={options.collapse}
        onclick={() => onChange({ collapse: !options.collapse })}
      >
        {@render icon("M4.5 2.5L8 6L11.5 2.5M4.5 13.5L8 10L11.5 13.5")}
      </button>
      {#if options.viewer === "side"}
        <button
          type="button"
          class="icon-tool-btn"
          class:active={options.syncScroll}
          id="btn-sync-scroll"
          data-tooltip="Synchronize Scrolling"
          aria-pressed={options.syncScroll}
          onclick={() => onChange({ syncScroll: !options.syncScroll })}
        >
          {@render icon("M5 13V3M2.5 5.5L5 3L7.5 5.5M11 3V13M8.5 10.5L11 13L13.5 10.5")}
        </button>
      {/if}
      <button
        type="button"
        class="icon-tool-btn"
        class:active={open?.menu === "settings"}
        id="btn-view-settings"
        data-tooltip="View Settings"
        aria-haspopup="menu"
        onclick={(e) => toggle("settings", e)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="2" stroke="currentColor" stroke-width="1.1" />
          <path
            d="M6.9 1.8H9.1L9.5 3.6L10.9 4.4L12.65 3.85L13.75 5.75L12.4 7V9L13.75 10.25L12.65 12.15L10.9 11.6L9.5 12.4L9.1 14.2H6.9L6.5 12.4L5.1 11.6L3.35 12.15L2.25 10.25L3.6 9V7L2.25 5.75L3.35 3.85L5.1 4.4L6.5 3.6L6.9 1.8Z"
            stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"
          />
        </svg>
      </button>
    {/if}
  </div>

  <span class="toolbar-status">{showsImage ? "Image diff" : status}</span>
</div>

{#if open}
  <!-- svelte-ignore a11y_interactive_supports_focus -->
  <div class="toolbar-menu" role="menu" bind:this={menuEl} style={`left: ${open.left}px; top: ${open.top}px;`} onkeydown={onMenuKey}>
    {#if open.menu === "files"}
      {#each files as file, i (file)}
        {@const { name, dir } = splitPath(file)}
        <button
          type="button"
          class="toolbar-menu-item"
          role="menuitemradio"
          aria-checked={i === currentFileIndex}
          onclick={() => { close(); if (i !== currentFileIndex) onGoToFile(i); }}
        >
          <span>{name}</span>
          <span class="toolbar-menu-dir">{dir}</span>
        </button>
      {/each}
    {:else if open.menu === "viewer"}
      {#each VIEWERS as [value, text] (value)}{@render item(text, options.viewer === value, () => pick({ viewer: value }))}{/each}
    {:else if open.menu === "ignore"}
      {#each IGNORE as [value, text] (value)}{@render item(text, options.ignore === value, () => pick({ ignore: value }))}{/each}
    {:else if open.menu === "highlight"}
      {#each HIGHLIGHT as [value, text] (value)}{@render item(text, options.highlight === value, () => pick({ highlight: value }))}{/each}
    {:else}
      {#each APPEARANCE as [key, text] (key)}
        {@render item(text, options[key], () => onChange({ [key]: !options[key] }), "menuitemcheckbox")}
      {/each}
      <div class="toolbar-menu-title">Unchanged lines kept when collapsed</div>
      {#each CONTEXT as lines (lines)}
        {@render item(String(lines), options.context === lines, () => pick({ context: lines }))}
      {/each}
    {/if}
  </div>
{/if}
