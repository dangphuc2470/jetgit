<script lang="ts">
  import { postMessage } from '$shared/vscodeApi';

  interface CommitInfo {
    hash: string;
    abbreviatedHash?: string;
    subject: string;
    body?: string;
    author: string;
    authorEmail: string;
    authorDate: string;
    parents: string[];
    refs?: Array<{ name: string; type: string; isHead?: boolean }>;
  }

  interface FileChange {
    path: string;
    status: string;
    oldPath?: string;
  }

  interface Props {
    commit: CommitInfo | null;
    files: FileChange[];
    branches?: string[];
  }

  let { commit = null, files = [], branches = [] }: Props = $props();
  let showBranches = $state(false);
  let lastCommitHash = $state('');
  let detailEl = $state<HTMLDivElement>();
  let filesPercent = $state(55);
  let isDraggingSplit = $state(false);

  try {
    const saved = localStorage.getItem('jetgit_detail_split_pct');
    if (saved) {
      const n = Number(saved);
      if (Number.isFinite(n) && n >= 20 && n <= 80) {
        filesPercent = n;
      }
    }
  } catch {}

  function onSplitterMouseDown(e: MouseEvent) {
    if (!detailEl) return;
    e.preventDefault();
    isDraggingSplit = true;
    const rect = detailEl.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      if (rect.height <= 0) return;
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      filesPercent = Math.max(20, Math.min(80, pct));
    };

    const onUp = () => {
      isDraggingSplit = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      try {
        localStorage.setItem('jetgit_detail_split_pct', String(Math.round(filesPercent)));
      } catch {}
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  $effect(() => {
    const h = commit?.hash || '';
    if (h !== lastCommitHash) {
      lastCommitHash = h;
      showBranches = false;
    }
  });

  const tagAndRefNames = $derived.by(() => {
    if (!commit?.refs || commit.refs.length === 0) return [];
    return commit.refs
      .filter((r) => r.name && r.name !== 'HEAD')
      .map((r) => r.name);
  });

  function handleFileClick(file: FileChange): void {
    if (!commit) return;
    postMessage('openDiff', {
      hash: commit.hash,
      file: { path: file.path, status: file.status, oldPath: file.oldPath }
    });
  }

  function statusLabel(status: string): string {
    switch (status) {
      case 'A': return 'Added';
      case 'M': return 'Modified';
      case 'D': return 'Deleted';
      case 'R': return 'Renamed';
      case 'C': return 'Copied';
      default: return status;
    }
  }

  function statusClass(status: string): string {
    switch (status) {
      case 'A': return 'status-added';
      case 'M': return 'status-modified';
      case 'D': return 'status-deleted';
      case 'R': return 'status-renamed';
      default: return '';
    }
  }

  function fileName(path: string): string {
    return path.split('/').pop() || path;
  }

  function dirName(path: string): string {
    const parts = path.split('/');
    if (parts.length <= 1) return '';
    return parts.slice(0, -1).join('/') + '/';
  }

  function formatIntelliJDate(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const day = d.getDate();
    const month = d.getMonth() + 1;
    const year = String(d.getFullYear()).slice(-2);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${day}/${month}/${year} at ${hh}:${mm}`;
  }

  let copiedBranch = $state('');
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  function isRemoteBranch(name: string): boolean {
    if (commit?.refs?.some((r) => r.name === name && r.type === 'remote')) {
      return true;
    }
    return name.startsWith('origin/') || name.startsWith('upstream/');
  }

  async function copyBranch(name: string): Promise<void> {
    const selected = window.getSelection()?.toString() || '';
    if (selected.length > 0) return;
    try {
      await navigator.clipboard.writeText(name);
      copiedBranch = name;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedBranch = '';
      }, 1200);
    } catch {}
  }
</script>

{#if commit}
  <div class="detail" bind:this={detailEl}>
    <div class="files-section" style:height={`${filesPercent}%`}>
      <div class="files-header">Changed Files ({files.length})</div>
      {#if files.length === 0}
        <div class="loading-files">Loading...</div>
      {:else}
        <div class="files-list">
          {#each files as file}
            <button class="file-row" type="button" onclick={() => handleFileClick(file)}>
              <span class={`file-status ${statusClass(file.status)}`} title={statusLabel(file.status)}>
                {file.status}
              </span>
              <span class="file-path" title={file.path}>
                <span class="file-dir">{dirName(file.path)}</span>
                <span class="file-name">{fileName(file.path)}</span>
              </span>
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <div
      class="detail-section-splitter"
      class:active={isDraggingSplit}
      onmousedown={onSplitterMouseDown}
      role="separator"
      aria-orientation="horizontal"
    ></div>

    <div class="commit-info-section">
      <div class="subject">{commit.subject}</div>
      {#if commit.body}
        <div class="body">{commit.body}</div>
      {/if}

      <div class="author-line">
        <span class="short-hash">{commit.abbreviatedHash || commit.hash.slice(0, 8)}</span>
        <span class="author-name">{commit.author}</span>
        {#if commit.authorEmail}
          <span class="email">&lt;{commit.authorEmail}&gt;</span>
        {/if}
        <span class="on-date">on {formatIntelliJDate(commit.authorDate)}</span>
      </div>

      {#if tagAndRefNames.length > 0}
        <div class="refs-line">
          <svg class="refs-icon" width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M2.5 2.5H7.2L13.5 8.8L8.8 13.5L2.5 7.2V2.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
            <circle cx="5.5" cy="5.5" r="1" fill="currentColor"/>
          </svg>
          <span class="refs-text">{tagAndRefNames.join(', ')}</span>
        </div>
      {/if}

      {#if branches.length > 0}
        <div class="branches-section">
          <div class="branches-summary">
            <span>In {branches.length} {branches.length === 1 ? 'branch' : 'branches'}:</span>
            {#if branches.length > 4}
              <button
                type="button"
                class="branches-toggle"
                onclick={() => { showBranches = !showBranches; }}
              >
                {showBranches ? 'Hide' : 'Show'}
              </button>
            {/if}
          </div>
          {#if branches.length <= 4 || showBranches}
            <div class="branches-list">
              {#each branches as b}
                {@const remote = isRemoteBranch(b)}
                <span
                  class="branch-badge"
                  class:remote
                  class:branch={!remote}
                  class:copied={copiedBranch === b}
                  title={copiedBranch === b ? 'Copied!' : `Click to copy "${b}"`}
                  role="button"
                  tabindex="0"
                  onclick={() => copyBranch(b)}
                  onkeydown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      copyBranch(b);
                    }
                  }}
                >
                  <span class="branch-badge-icon">
                    {#if remote}
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                        <circle cx="4.5" cy="4.5" r="1.8" stroke="currentColor" stroke-width="1.3" fill="none"/>
                        <circle cx="11.5" cy="11.5" r="1.8" stroke="currentColor" stroke-width="1.3" fill="none"/>
                        <line x1="4.5" y1="6.3" x2="4.5" y2="11.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
                        <path d="M4.5 9H9.5C10.5 9 11.5 9.8 11.5 10.7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>
                        <path d="M8 4.5H13M10.5 2L13 4.5L10.5 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
                      </svg>
                    {:else}
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                        <circle cx="4.5" cy="4.5" r="1.8" stroke="currentColor" stroke-width="1.3" fill="none"/>
                        <circle cx="11.5" cy="6.5" r="1.8" stroke="currentColor" stroke-width="1.3" fill="none"/>
                        <line x1="4.5" y1="6.3" x2="4.5" y2="14" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
                        <path d="M4.5 9.8H9.7C10.6 9.8 11.5 9.0 11.5 8.1V8.0" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
                      </svg>
                    {/if}
                  </span>
                  <span class="branch-badge-text">{b}</span>
                  <span class="branch-badge-copy" aria-hidden="true">
                    {#if copiedBranch === b}
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                        <path d="M3.2 8.5L6.5 11.8L12.8 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
                      </svg>
                    {:else}
                      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                        <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" stroke="currentColor" stroke-width="1.3"/>
                        <path d="M3.5 11H3C2.17 11 1.5 10.33 1.5 9.5V3C1.5 2.17 2.17 1.5 3 1.5H9.5C10.33 1.5 11 2.17 11 3V3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
                      </svg>
                    {/if}
                  </span>
                </span>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .detail {
    height: 100%;
    position: relative;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .files-section {
    display: flex;
    flex-direction: column;
    min-height: 70px;
    overflow: hidden;
    flex-shrink: 0;
  }
  .files-header {
    flex-shrink: 0;
    padding: 10px 32px 6px 12px;
    font-weight: 600;
    font-size: 0.9em;
    color: var(--vscode-descriptionForeground);
  }
  .loading-files {
    padding: 4px 12px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
  }
  .files-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0 8px 6px 12px;
    display: flex;
    flex-direction: column;
  }
  .detail-section-splitter {
    height: 5px;
    flex-shrink: 0;
    cursor: row-resize;
    position: relative;
    user-select: none;
  }
  .detail-section-splitter::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 2px;
    height: 1px;
    background: var(--vscode-panel-border, #393b40);
    transition: background 0.15s ease;
  }
  .detail-section-splitter:hover::after,
  .detail-section-splitter.active::after {
    background: var(--vscode-focusBorder, #3574f0);
    height: 2px;
    top: 1.5px;
  }
  .file-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 4px;
    cursor: pointer;
    border-radius: 3px;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    text-align: left;
    width: 100%;
  }
  .file-row:hover {
    background: var(--vscode-list-hoverBackground);
  }
  .file-status {
    flex-shrink: 0;
    width: 16px;
    text-align: center;
    font-weight: 600;
    font-size: 0.85em;
  }
  .status-added { color: #73c991; }
  .status-modified { color: #e2c08d; }
  .status-deleted { color: #c74e39; }
  .status-renamed { color: #569cd6; }
  .file-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.9em;
  }
  .file-dir { color: var(--vscode-descriptionForeground); }
  .file-name { color: var(--vscode-foreground); }

  .commit-info-section {
    flex: 1;
    min-height: 70px;
    overflow-y: auto;
    padding: 8px 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 0.9em;
  }
  .files-list::-webkit-scrollbar,
  .commit-info-section::-webkit-scrollbar {
    width: 6px;
    height: 6px;
  }
  .files-list::-webkit-scrollbar-track,
  .commit-info-section::-webkit-scrollbar-track {
    background: transparent;
  }
  .files-list::-webkit-scrollbar-thumb,
  .commit-info-section::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.18);
    border-radius: 3px;
  }
  .files-list::-webkit-scrollbar-thumb:hover,
  .commit-info-section::-webkit-scrollbar-thumb:hover {
    background: rgba(255, 255, 255, 0.35);
  }
  .subject {
    font-weight: 600;
    font-family: var(--vscode-editor-font-family, inherit);
    line-height: 1.4;
    word-break: break-word;
  }
  .body {
    white-space: pre-wrap;
    color: var(--vscode-descriptionForeground);
    font-size: 0.92em;
    line-height: 1.4;
  }
  .author-line {
    line-height: 1.45;
    word-break: break-word;
    user-select: text;
    color: var(--vscode-foreground);
  }
  .author-name {
    margin-right: 2px;
  }
  .short-hash {
    font-family: var(--vscode-editor-font-family, monospace);
    color: var(--vscode-descriptionForeground);
    margin-right: 3px;
  }
  .email {
    color: var(--vscode-textLink-foreground, #589df6);
  }
  .on-date {
    color: var(--vscode-foreground);
  }
  .refs-line {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    color: var(--vscode-foreground);
    line-height: 1.4;
  }
  .refs-icon {
    flex-shrink: 0;
    margin-top: 2px;
    color: #b47fe8;
  }
  .refs-text {
    word-break: break-word;
  }
  .branches-section {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .branches-summary {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--vscode-foreground);
  }
  .branches-toggle {
    background: none;
    border: none;
    padding: 0;
    margin: 0;
    font: inherit;
    color: var(--vscode-textLink-foreground, #589df6);
    cursor: pointer;
  }
  .branches-toggle:hover {
    text-decoration: underline;
  }
  .branches-list {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    padding-top: 3px;
  }
  .branch-badge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px 2px 5px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 500;
    line-height: 14px;
    max-width: 100%;
    box-sizing: border-box;
    cursor: pointer;
    user-select: text;
    transition: filter 0.12s ease;
  }
  .branch-badge:hover {
    filter: brightness(1.18);
  }
  .branch-badge.branch {
    color: #57ab5a;
    background: rgba(87, 171, 90, 0.12);
    border: 1px solid rgba(87, 171, 90, 0.45);
  }
  .branch-badge.remote {
    color: #b392f0;
    background: rgba(179, 146, 240, 0.12);
    border: 1px solid rgba(179, 146, 240, 0.45);
  }
  .branch-badge-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    line-height: 0;
    flex-shrink: 0;
    user-select: none;
  }
  .branch-badge-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .branch-badge-copy {
    display: none;
    align-items: center;
    justify-content: center;
    line-height: 0;
    flex-shrink: 0;
    user-select: none;
    opacity: 0.85;
  }
  .branch-badge:hover .branch-badge-copy,
  .branch-badge.copied .branch-badge-copy {
    display: inline-flex;
  }
</style>
