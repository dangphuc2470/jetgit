<script lang="ts">
  import { postMessage } from '$shared/vscodeApi';
  import { getFileIcon } from '$shared/fileIcons';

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
    commitHash?: string;
  }

  interface Props {
    commit: CommitInfo | null;
    files: FileChange[];
    branches?: string[];
    selectedCount?: number;
    filesTruncated?: boolean;
    loadedFilesCommits?: number;
    onLoadAllFiles?: () => void;
    compactFolders?: boolean;
  }

  let {
    commit = null,
    files = [],
    branches = [],
    selectedCount = 1,
    filesTruncated = false,
    loadedFilesCommits = 0,
    onLoadAllFiles,
    compactFolders = true,
  }: Props = $props();
  let loadingAllFiles = $state(false);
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
      collapsedFolders = {};
    }
  });

  $effect(() => {
    void filesTruncated;
    void selectedCount;
    loadingAllFiles = false;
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
      hash: file.commitHash || commit.hash,
      file: { path: file.path, status: file.status, oldPath: file.oldPath },
      files: files.map((f) => f.path),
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

  interface FileTreeNode {
    name: string;
    fullPath: string;
    folders: Record<string, FileTreeNode>;
    files: Array<FileChange & { leafName: string }>;
  }

  let collapsedFolders = $state<Record<string, boolean>>({});

  function createFileTreeNode(name = '', fullPath = ''): FileTreeNode {
    return { name, fullPath, folders: {}, files: [] };
  }

  function insertFileIntoTree(root: FileTreeNode, file: FileChange) {
    const parts = file.path.split('/').filter(Boolean);
    if (parts.length === 0) {
      root.files.push({ ...file, leafName: file.path });
      return;
    }
    let current = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!current.folders[part]) {
        const nextPath = current.fullPath ? current.fullPath + '/' + part : part;
        current.folders[part] = createFileTreeNode(part, nextPath);
      }
      current = current.folders[part];
    }
    const leafName = parts[parts.length - 1];
    current.files.push({ ...file, leafName });
  }

  function compactFileTreeNode(node: FileTreeNode): void {
    const keys = Object.keys(node.folders);
    for (const key of keys) {
      const child = node.folders[key];
      compactFileTreeNode(child);
      while (child.files.length === 0) {
        const childKeys = Object.keys(child.folders);
        if (childKeys.length !== 1) break;
        const onlyChild = child.folders[childKeys[0]];
        child.name = `${child.name}/${onlyChild.name}`;
        child.fullPath = onlyChild.fullPath;
        child.folders = onlyChild.folders;
        child.files = onlyChild.files;
      }
    }
  }

  const fileTreeRoot = $derived.by(() => {
    const root = createFileTreeNode();
    for (const f of files) {
      insertFileIntoTree(root, f);
    }
    if (compactFolders) {
      compactFileTreeNode(root);
    }
    return root;
  });

  function toggleFolder(fullPath: string) {
    collapsedFolders = {
      ...collapsedFolders,
      [fullPath]: !(collapsedFolders[fullPath] ?? false),
    };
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
      <div class="files-header">
        Changed Files ({files.length}){#if selectedCount > 1} · {selectedCount} commits{/if}
      </div>
      {#if filesTruncated}
        <div class="files-limit-banner">
          <span>Showing {loadedFilesCommits} of {selectedCount} commits</span>
          <button
            type="button"
            class="files-load-all-btn"
            disabled={loadingAllFiles}
            onclick={() => {
              loadingAllFiles = true;
              onLoadAllFiles?.();
            }}
          >
            {loadingAllFiles ? 'Loading...' : 'Load all'}
          </button>
        </div>
      {/if}
      {#if files.length === 0}
        <div class="loading-files">Loading...</div>
      {:else}
        <div class="files-list">
          <div class="files-tree-inner">
            {@render renderFileTreeLevel(fileTreeRoot)}
          </div>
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

{#snippet renderFileTreeLevel(node: FileTreeNode)}
  {@const allFolderKeys = Object.keys(node.folders).sort((a, b) => a.localeCompare(b))}
  {@const hasSiblingFolders = allFolderKeys.length > 0}
  {@const sortedFiles = [...node.files].sort((a, b) => a.leafName.localeCompare(b.leafName))}

  {#each allFolderKeys as fk}
    {@render renderFileFolderItem(node.folders[fk], node.folders[fk].name)}
  {/each}

  {#each sortedFiles as file}
    {@render renderFileItem(file, hasSiblingFolders)}
  {/each}
{/snippet}

{#snippet renderFileItem(file: FileChange & { leafName: string }, hasSiblingFolders: boolean)}
  <button
    type="button"
    class="tree-item file-tree-item"
    title={`${statusLabel(file.status)}: ${file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}`}
    onclick={() => handleFileClick(file)}
  >
    {#if hasSiblingFolders}
      <span class="arrow spacer" style="visibility:hidden;pointer-events:none;width:16px;height:16px;min-width:16px;display:inline-flex;flex-shrink:0;"></span>
    {/if}
    <span class="file-icon">{@html getFileIcon(file.leafName)}</span>
    <span class={`file-tree-name ${statusClass(file.status)}`}>{file.leafName}</span>
  </button>
{/snippet}

{#snippet renderFileFolderItem(subNode: FileTreeNode, fk: string)}
  {@const isCollapsed = collapsedFolders[subNode.fullPath] ?? false}
  <div class="tree-folder">
    <div
      class="tree-folder-header"
      role="button"
      tabindex="0"
      onclick={() => toggleFolder(subNode.fullPath)}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleFolder(subNode.fullPath);
        }
      }}
    >
      <span class="arrow">
        {#if isCollapsed}
          <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
            <path d="M6 3.5L10.5 8L6 12.5"/>
          </svg>
        {:else}
          <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
            <path d="M3.5 6L8 10.5L12.5 6"/>
          </svg>
        {/if}
      </span>

      <span class="tree-item-icon">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="display:block;">
          <path d="M8.10584 4.34613L8.25344 4.5H8.46667H13C13.8284 4.5 14.5 5.17157 14.5 6V12.1333C14.5 12.9529 13.932 13.5 13.3667 13.5H2.63333C2.06804 13.5 1.5 12.9529 1.5 12.1333V3.86667C1.5 3.04707 2.06804 2.5 2.63333 2.5H6.1217C6.25792 2.5 6.38824 2.55557 6.48253 2.65387L8.10584 4.34613Z" style="fill:color-mix(in srgb, var(--vscode-foreground) 18%, transparent);stroke:var(--vscode-foreground);" stroke-width="1.1"/>
        </svg>
      </span>

      <span class="file-folder-name" title={subNode.fullPath}>{fk}</span>
    </div>

    {#if !isCollapsed}
      <div class="tree-folder-body">
        {@render renderFileTreeLevel(subNode)}
      </div>
    {/if}
  </div>
{/snippet}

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
  .files-limit-banner {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 0 12px 6px 12px;
    padding: 4px 8px;
    border-radius: 4px;
    background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.12));
    border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.25));
    font-size: 0.82em;
    color: var(--vscode-descriptionForeground);
  }
  .files-load-all-btn {
    background: none;
    border: none;
    padding: 1px 4px;
    font-size: inherit;
    font-weight: 600;
    color: var(--vscode-textLink-foreground, #3794ff);
    cursor: pointer;
    border-radius: 3px;
    flex-shrink: 0;
  }
  .files-load-all-btn:hover:not(:disabled) {
    text-decoration: underline;
    background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.15));
  }
  .files-load-all-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .loading-files {
    padding: 4px 12px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
  }
  .files-list {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 2px 4px 6px 4px;
    font-size: 0.9em;
  }
  .files-tree-inner {
    min-width: 100%;
    width: max-content;
  }
  .files-list :global(.tree-folder-header),
  .files-list :global(.tree-item) {
    overflow: visible;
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
  .file-tree-item {
    background: none;
    border: none;
    font: inherit;
    text-align: left;
    min-width: calc(100% - 8px);
    width: max-content;
  }
  .file-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 16px;
    height: 16px;
  }
  .status-added { color: #73c991; }
  .status-modified { color: #589df6; }
  .status-deleted { color: #e06c75; }
  .status-renamed { color: #569cd6; }
  :global(body.vscode-light) .status-added { color: #2e7d32; }
  :global(body.vscode-light) .status-modified { color: #2058c4; }
  :global(body.vscode-light) .status-deleted { color: #b3261e; }
  :global(body.vscode-light) .status-renamed { color: #2058c4; }
  .file-tree-name,
  .file-folder-name {
    white-space: nowrap;
  }
  .file-folder-name {
    color: var(--vscode-foreground);
  }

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
    background: color-mix(in srgb, var(--vscode-foreground) 18%, transparent);
    border-radius: 3px;
  }
  .files-list::-webkit-scrollbar-thumb:hover,
  .commit-info-section::-webkit-scrollbar-thumb:hover {
    background: color-mix(in srgb, var(--vscode-foreground) 35%, transparent);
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
  :global(body.vscode-light) .branch-badge.branch { color: #2e7d32; }
  :global(body.vscode-light) .branch-badge.remote { color: #6f42c1; }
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
