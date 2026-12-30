<script lang="ts">
  interface Props {
    filePath: string;
    remainingConflicts: number;
    canApplyLeft: boolean;
    canApplyAll: boolean;
    canApplyRight: boolean;
    canResolveSimple: boolean;
    onPrev: () => void;
    onNext: () => void;
    onApplyNonConflictingLeft: () => void;
    onApplyNonConflictingAll: () => void;
    onApplyNonConflictingRight: () => void;
    onResolveSimpleConflicts: () => void;
    onJumpToSource: () => void;
    onApply: () => void;
    onCancel: () => void;
  }

  let {
    filePath = "",
    remainingConflicts = 0,
    canApplyLeft = false,
    canApplyAll = false,
    canApplyRight = false,
    canResolveSimple = false,
    onPrev,
    onNext,
    onApplyNonConflictingLeft,
    onApplyNonConflictingAll,
    onApplyNonConflictingRight,
    onResolveSimpleConflicts,
    onJumpToSource,
    onApply,
    onCancel,
  }: Props = $props();
</script>

<div class="merge-toolbar">
  <div class="tool-group">
    <button class="tool-btn icon-only" onclick={onPrev} title="Previous Difference (Shift+F7)">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <path d="M8 13V3M8 3L4 7M8 3L12 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>
    <button class="tool-btn icon-only" onclick={onNext} title="Next Difference (F7)">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <path d="M8 3V13M8 13L4 9M8 13L12 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>
    <button class="tool-btn icon-only" onclick={onJumpToSource} title="Jump to Source (F4)">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <path d="M10.5 3L13 5.5L5.5 13H3V10.5L10.5 3ZM8.75 4.75L11.25 7.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>
    <div class="divider"></div>
    <span class="toolbar-label">Apply non-conflicting changes:</span>
    <button
      class="tool-btn icon-only"
      disabled={!canApplyLeft}
      onclick={onApplyNonConflictingLeft}
      title="Apply Non-Conflicting Changes from the Left Side"
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <g fill="currentColor" fill-rule="evenodd" transform="translate(2 3)">
          <polygon points="1.675 0 .5 1.175 4.317 5 .5 8.825 1.675 10 6.675 5"/>
          <polygon points="6.175 0 5 1.175 8.817 5 5 8.825 6.175 10 11.175 5"/>
        </g>
      </svg>
    </button>
    <button
      class="tool-btn icon-only"
      disabled={!canApplyAll}
      onclick={onApplyNonConflictingAll}
      title="Apply All Non-Conflicting Changes"
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <g fill="currentColor" fill-rule="evenodd">
          <polygon points="1.868 2 1 2.868 3.818 5.692 1 8.517 1.868 9.385 5.56 5.692"/>
          <polygon points="4.945 2 4.077 2.868 6.895 5.692 4.077 8.517 4.945 9.385 8.637 5.692"/>
          <polygon points="11.308 6.62 10.44 7.488 13.258 10.312 10.44 13.137 11.308 14.005 15 10.312" transform="matrix(-1 0 0 1 25.44 0)"/>
          <polygon points="8.231 6.62 7.363 7.488 10.182 10.312 7.363 13.137 8.231 14.005 11.923 10.312" transform="matrix(-1 0 0 1 19.286 0)"/>
        </g>
      </svg>
    </button>
    <button
      class="tool-btn icon-only"
      disabled={!canApplyRight}
      onclick={onApplyNonConflictingRight}
      title="Apply Non-Conflicting Changes from the Right Side"
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <g fill="currentColor" fill-rule="evenodd" transform="matrix(-1 0 0 1 14 3)">
          <polygon points="1.675 0 .5 1.175 4.317 5 .5 8.825 1.675 10 6.675 5"/>
          <polygon points="6.175 0 5 1.175 8.817 5 5 8.825 6.175 10 11.175 5"/>
        </g>
      </svg>
    </button>
    <button
      class="tool-btn icon-only"
      disabled={!canResolveSimple}
      onclick={onResolveSimpleConflicts}
      title="Resolve Simple Conflicts"
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
        <g fill="currentColor" fill-rule="evenodd">
          <polygon points="13.51 10.318 12.79 11.037 11.352 9.598 12.071 8.879"/>
          <polygon points="13 6 15 6 15 5 13 5"/>
          <polygon points="10 3 11 3 11 1 10 1"/>
          <polygon points="4.877 3.123 5.596 2.403 7.035 3.842 6.315 4.561"/>
          <path d="M1,13 L3,15 L12,6 L10,4 L1,13 Z M8,7 L10,5 L11,6 L9,8 L8,7 Z"/>
        </g>
      </svg>
    </button>
    <div class="divider"></div>
    <span class="status-counter" class:all-resolved={remainingConflicts === 0}>
      {remainingConflicts === 0
        ? "All conflicts resolved"
        : `${remainingConflicts} conflict${remainingConflicts > 1 ? "s" : ""} remaining`}
    </span>
  </div>

  <div class="file-path-title" title={filePath}>{filePath || "Resolving Conflicts"}</div>

  <div class="tool-group">
    <button
      class="action-btn btn-apply"
      onclick={onApply}
      title="Apply merge and stage file (Cmd+Enter / Ctrl+Enter)"
    >
      Apply
    </button>
    <button class="action-btn btn-cancel" onclick={onCancel}>Cancel</button>
  </div>
</div>

<style>
  .merge-toolbar {
    height: 38px;
    background: var(--vscode-sideBarSectionHeader-background, var(--vscode-editorGroupHeader-tabsBackground, #2b2d30));
    border-bottom: 1px solid var(--vscode-panel-border, #393b40);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 12px;
    flex-shrink: 0;
    gap: 12px;
    user-select: none;
  }
  .tool-group {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .toolbar-label {
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
    margin-right: 2px;
    white-space: nowrap;
  }
  .tool-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--vscode-foreground);
    padding: 4px 8px;
    border-radius: 4px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    font-size: 12px;
    transition: background 0.12s, opacity 0.12s;
  }
  .tool-btn.icon-only {
    width: 26px;
    height: 26px;
    padding: 0;
  }
  .tool-btn:hover:not(:disabled) {
    background: var(--vscode-toolbar-hoverBackground);
    color: var(--vscode-foreground);
  }
  .tool-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .tool-btn svg {
    pointer-events: none;
  }
  .divider {
    width: 1px;
    height: 18px;
    background: var(--vscode-panel-border);
    margin: 0 4px;
  }
  .status-counter {
    font-size: 12px;
    font-weight: 500;
    padding: 2px 8px;
    border-radius: 10px;
    background: rgba(229, 165, 10, 0.18);
    color: #e5a50a;
    border: 1px solid rgba(229, 165, 10, 0.35);
  }
  .status-counter.all-resolved {
    background: rgba(46, 160, 67, 0.18);
    color: var(--vscode-testing-iconPassed, #3fb950);
    border: 1px solid rgba(46, 160, 67, 0.35);
  }
  .file-path-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--vscode-foreground, #bcbec4);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 400px;
  }
  .action-btn {
    padding: 5px 14px;
    font-size: 12px;
    font-weight: 500;
    border-radius: 4px;
    cursor: pointer;
    transition: all 0.15s ease;
    outline: none;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex-shrink: 0;
  }
  .action-btn.btn-apply {
    background: var(--vscode-button-background, #3574f0);
    color: var(--vscode-button-foreground, #ffffff);
    border: 1px solid var(--vscode-button-background, #3574f0);
  }
  .action-btn.btn-apply:hover {
    background: var(--vscode-button-hoverBackground, #3068d9);
  }
  .action-btn.btn-cancel {
    background: transparent;
    color: var(--vscode-foreground);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
  }
  .action-btn.btn-cancel:hover {
    background: var(--vscode-toolbar-hoverBackground);
    color: var(--vscode-foreground);
  }
</style>
