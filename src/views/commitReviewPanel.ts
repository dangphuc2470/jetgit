import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { GitService } from '../git/gitService';
import type { TextEncoding } from '../git/gitParsers';
import { getThemeTokens, getNonce } from '../utils/themeTokens';
import { ReviewToExtensionMessage, ExtensionToReviewMessage, ImageDiffData, MergeSide } from '../shared/protocol';
import { getBlame, type BlameLine } from '../git/blameParser';
import { blameTable } from '../providers/blameColumn';
import { getJetGitSettings } from '../utils/settings';

export interface ReviewRevisions {
  baseRef?: string;
  targetRef?: string;
  baseTitle?: string;
  targetTitle?: string;
  oldPaths?: Record<string, string>;
}

const IMAGE_MIME_MAP: Record<string, { kind: 'binary' | 'svg'; mime: string }> = {
  '.png': { kind: 'binary', mime: 'image/png' },
  '.jpg': { kind: 'binary', mime: 'image/jpeg' },
  '.jpeg': { kind: 'binary', mime: 'image/jpeg' },
  '.gif': { kind: 'binary', mime: 'image/gif' },
  '.webp': { kind: 'binary', mime: 'image/webp' },
  '.bmp': { kind: 'binary', mime: 'image/bmp' },
  '.ico': { kind: 'binary', mime: 'image/x-icon' },
  '.avif': { kind: 'binary', mime: 'image/avif' },
  '.svg': { kind: 'svg', mime: 'image/svg+xml' },
};

export class CommitReviewPanel {
  public static currentPanel: CommitReviewPanel | undefined;
  public static readonly viewType = 'jetgit.commitReview';
  public static onFileNavigateListener?: (filePath: string) => void;

  private panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private currentFilePath = '';
  private filesList: string[] = [];
  private isReadOnly = false;
  private revisions?: ReviewRevisions;
  /** The blame of the open file, kept so that git runs once for each side of each version. */
  private blames = new Map<MergeSide, { lines: Promise<BlameLine[]>; stop: AbortController }>();
  private lastLoadedState?: {
    filePath: string;
    diff: string;
    stagedDiff: string;
    baseContent: string;
    currentContent: string;
    baseHash?: string;
    imageDiff?: ImageDiffData;
    readOnly: boolean;
  };

  private constructor(
    panel: vscode.WebviewPanel,
    private extensionUri: vscode.Uri,
    public gitService: GitService,
    private onStageChange?: () => void,
    readOnly = false,
    revisions?: ReviewRevisions,
    private log?: vscode.OutputChannel,
  ) {
    this.panel = panel;
    this.isReadOnly = readOnly;
    this.revisions = revisions;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    vscode.window.onDidChangeActiveColorTheme(
      () => this.sendThemeTokens(),
      null,
      this.disposables,
    );
    vscode.workspace.onDidChangeConfiguration(
      e => {
        if (e.affectsConfiguration('jetgit')) {
          this.sendSettings();
        }
      },
      null,
      this.disposables,
    );
    this.panel.webview.html = this.getHtml();
    this.panel.webview.onDidReceiveMessage(
      msg => this.handleMessage(msg),
      null,
      this.disposables,
    );
  }

  static createOrShow(
    extensionUri: vscode.Uri,
    gitService: GitService,
    filePath: string,
    filesList: string[] = [],
    onStageChange?: () => void,
    readOnly = false,
    revisions?: ReviewRevisions,
    log?: vscode.OutputChannel,
  ): CommitReviewPanel {
    const fileName = path.basename(filePath);
    if (log) {
      log.appendLine(`[CommitReviewPanel] createOrShow: ${filePath}, hasCurrentPanel=${Boolean(CommitReviewPanel.currentPanel)}`);
    }
    if (CommitReviewPanel.currentPanel) {
      CommitReviewPanel.currentPanel.gitService = gitService;
      if (onStageChange) {
        CommitReviewPanel.currentPanel.onStageChange = onStageChange;
      }
      CommitReviewPanel.currentPanel.isReadOnly = readOnly;
      CommitReviewPanel.currentPanel.revisions = revisions;
      CommitReviewPanel.currentPanel.log = log || CommitReviewPanel.currentPanel.log;
      CommitReviewPanel.currentPanel.panel.title = `Diff: ${fileName}`;
      const targetCol = CommitReviewPanel.currentPanel.panel.viewColumn || vscode.ViewColumn.One;
      CommitReviewPanel.currentPanel.panel.reveal(targetCol, false);
      CommitReviewPanel.currentPanel.loadFile(filePath, filesList, readOnly, undefined, true);
      return CommitReviewPanel.currentPanel;
    }

    const targetCol = vscode.window.activeTextEditor?.viewColumn || vscode.ViewColumn.One;
    const panel = vscode.window.createWebviewPanel(
      CommitReviewPanel.viewType,
      `Diff: ${fileName}`,
      targetCol,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'dist', 'webview'),
        ],
      },
    );

    CommitReviewPanel.currentPanel = new CommitReviewPanel(
      panel,
      extensionUri,
      gitService,
      onStageChange,
      readOnly,
      revisions,
      log,
    );
    CommitReviewPanel.currentPanel.loadFile(filePath, filesList, readOnly, undefined, true);
    return CommitReviewPanel.currentPanel;
  }

  public focusAndJumpDiff(direction = 1, fromFileList = false): void {
    this.panel.reveal(this.panel.viewColumn || vscode.ViewColumn.One, false);
    this.panel.webview.postMessage({
      type: 'jumpDiff',
      payload: { direction, fromFileList },
    });
  }

  private async resolveFileDiskPath(filePath: string): Promise<string> {
    if (path.isAbsolute(filePath) && fs.existsSync(filePath)) {
      return filePath;
    }
    const cwd = this.gitService.getCwd();
    const directPath = path.join(cwd, filePath);
    if (fs.existsSync(directPath)) {
      return directPath;
    }

    try {
      const repoRoot = await this.gitService.getRepoRoot();
      if (repoRoot && repoRoot !== cwd) {
        const rootPath = path.join(repoRoot, filePath);
        if (fs.existsSync(rootPath)) return rootPath;
      }
    } catch {}

    const cwdBasename = path.basename(cwd);
    const parts = filePath.split(/[/\\]/);
    if (parts[0] === cwdBasename) {
      const stripped = path.join(cwd, ...parts.slice(1));
      if (fs.existsSync(stripped)) return stripped;
    }

    const wsFolders = vscode.workspace.workspaceFolders || [];
    for (const ws of wsFolders) {
      const candidate = path.join(ws.uri.fsPath, filePath);
      if (fs.existsSync(candidate)) return candidate;
    }

    return directPath;
  }

  private async fetchBaseContent(filePath: string, ref = 'HEAD', encoding: TextEncoding = 'utf8'): Promise<string> {
    return (await this.fetchBaseBuffer(filePath, ref))?.toString(encoding) ?? '';
  }

  private getImageInfo(filePath: string): { kind: 'binary' | 'svg'; mime: string } | null {
    const ext = path.extname(filePath).toLowerCase();
    return IMAGE_MIME_MAP[ext] || null;
  }

  private async fetchBaseBuffer(filePath: string, ref = 'HEAD'): Promise<Buffer | null> {
    try {
      const out = await this.gitService.execBuffer(['show', `${ref}:./${filePath}`]);
      if (out && out.length > 0) return out;
    } catch {}

    try {
      const out = await this.gitService.execBuffer(['show', `${ref}:${filePath}`]);
      if (out && out.length > 0) return out;
    } catch {}

    try {
      const repoRoot = await this.gitService.getRepoRoot();
      const diskPath = await this.resolveFileDiskPath(filePath);
      const relToRoot = path.relative(repoRoot, diskPath).replace(/\\/g, '/');
      if (relToRoot && !relToRoot.startsWith('..')) {
        const out = await this.gitService.execBuffer(['show', `${ref}:${relToRoot}`]);
        if (out && out.length > 0) return out;
      }
    } catch {}

    return null;
  }

  async loadFile(
    filePath: string,
    filesList?: string[],
    readOnly?: boolean,
    focusTarget?: { focusLine: number; focusOffset: number },
    force = false,
  ): Promise<void> {
    this.currentFilePath = filePath;
    if (filesList) this.filesList = filesList;
    if (readOnly !== undefined) this.isReadOnly = readOnly;
    const fileName = path.basename(filePath);
    this.panel.title = `Diff: ${fileName}`;
    if (CommitReviewPanel.onFileNavigateListener) {
      CommitReviewPanel.onFileNavigateListener(filePath);
    }

    try {
      let diff = '';
      let baseContent = '';
      let currentContent = '';
      let stagedDiff = '';
      let imageDiff: ImageDiffData | undefined;
      const baseHashTask = this.revisions?.baseRef
        ? undefined
        : this.gitService.exec(['rev-parse', '--short=8', '--verify', '-q', 'HEAD']).then(out => out.trim(), () => '');
      const imageInfo = this.getImageInfo(filePath);

      if (imageInfo?.kind === 'binary') {
        let baseBuf: Buffer | null = null;
        let currentBuf: Buffer | null = null;

        if (this.revisions?.baseRef) {
          const baseRef = this.revisions.baseRef;
          const targetRef = this.revisions.targetRef || 'HEAD';
          const oldPath = this.revisions.oldPaths?.[filePath] || filePath;
          [baseBuf, currentBuf] = await Promise.all([
            this.fetchBaseBuffer(oldPath, baseRef),
            this.fetchBaseBuffer(filePath, targetRef),
          ]);
        } else {
          const fullPath = await this.resolveFileDiskPath(filePath);
          [baseBuf, currentBuf, stagedDiff] = await Promise.all([
            this.fetchBaseBuffer(filePath, 'HEAD'),
            (async () => {
              try {
                if (fs.existsSync(fullPath) && !fs.statSync(fullPath).isDirectory()) {
                  return fs.readFileSync(fullPath);
                }
              } catch {}
              return null;
            })(),
            this.gitService.getStagedFileDiff(filePath),
          ]);
        }

        imageDiff = {
          kind: 'binary',
          baseDataUri: baseBuf && baseBuf.length > 0 ? `data:${imageInfo.mime};base64,${baseBuf.toString('base64')}` : undefined,
          currentDataUri: currentBuf && currentBuf.length > 0 ? `data:${imageInfo.mime};base64,${currentBuf.toString('base64')}` : undefined,
          baseSize: baseBuf?.length,
          currentSize: currentBuf?.length,
        };
      } else if (this.revisions?.baseRef) {
        const baseRef = this.revisions.baseRef;
        const targetRef = this.revisions.targetRef || 'HEAD';
        const oldPath = this.revisions.oldPaths?.[filePath] || filePath;
        const diffArgs = oldPath !== filePath
          ? ['--literal-pathspecs', 'diff', '-M', baseRef, targetRef, '--', oldPath, filePath]
          : ['--literal-pathspecs', 'diff', baseRef, targetRef, '--', filePath];
        [diff, baseContent, currentContent] = await Promise.all([
          this.gitService.exec(diffArgs).catch(() => ''),
          this.fetchBaseContent(oldPath, baseRef),
          this.fetchBaseContent(filePath, targetRef),
        ]);
      } else {
        const fullPath = await this.resolveFileDiskPath(filePath);
        const encoding = await this.gitService.getTextEncoding(filePath);
        [diff, baseContent, currentContent, stagedDiff] = await Promise.all([
          this.gitService.getFileDiff(filePath, encoding).catch(() => ''),
          this.fetchBaseContent(filePath, 'HEAD', encoding),
          (async () => {
            try {
              if (fs.existsSync(fullPath) && !fs.statSync(fullPath).isDirectory()) {
                return fs.readFileSync(fullPath, encoding);
              }
            } catch {}
            return '';
          })(),
          this.gitService.getStagedFileDiff(filePath, encoding),
        ]);

        // Synthesize diff for untracked / new files if git diff was empty but current content exists
        if ((!diff || !diff.trim()) && currentContent && !baseContent) {
          const lines = currentContent.split('\n');
          const header = `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n`;
          diff = header + lines.map(l => `+${l}`).join('\n');
        } else if ((!diff || !diff.trim()) && baseContent && !currentContent) {
          // Synthesize diff for deleted file
          const lines = baseContent.split('\n');
          const header = `--- a/${filePath}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n`;
          diff = header + lines.map(l => `-${l}`).join('\n');
        }
      }

      if (imageInfo?.kind === 'svg') {
        const baseBuf = baseContent ? Buffer.from(baseContent, 'utf8') : null;
        const currentBuf = currentContent ? Buffer.from(currentContent, 'utf8') : null;
        imageDiff = {
          kind: 'svg',
          baseDataUri: baseBuf && baseBuf.length > 0 ? `data:${imageInfo.mime};base64,${baseBuf.toString('base64')}` : undefined,
          currentDataUri: currentBuf && currentBuf.length > 0 ? `data:${imageInfo.mime};base64,${currentBuf.toString('base64')}` : undefined,
          baseSize: baseBuf?.length,
          currentSize: currentBuf?.length,
        };
      }

      const baseHash = await baseHashTask;
      const isSameFile = this.lastLoadedState && this.lastLoadedState.filePath === filePath;
      const isUnchanged = isSameFile &&
        this.lastLoadedState!.diff === diff &&
        this.lastLoadedState!.stagedDiff === stagedDiff &&
        this.lastLoadedState!.baseContent === baseContent &&
        this.lastLoadedState!.currentContent === currentContent &&
        this.lastLoadedState!.baseHash === baseHash &&
        this.lastLoadedState!.imageDiff?.baseDataUri === imageDiff?.baseDataUri &&
        this.lastLoadedState!.imageDiff?.currentDataUri === imageDiff?.currentDataUri &&
        this.lastLoadedState!.readOnly === this.isReadOnly &&
        !focusTarget;

      if (!force && isUnchanged) {
        return;
      }

      this.forgetBlames();
      this.lastLoadedState = {
        filePath,
        diff,
        stagedDiff,
        baseContent,
        currentContent,
        baseHash,
        imageDiff,
        readOnly: this.isReadOnly,
      };

      const currentFileIndex = this.filesList.indexOf(filePath);
      this.panel.webview.postMessage({
        type: 'fileDiff',
        payload: {
          path: filePath,
          fileName,
          fileDir: path.dirname(filePath) === '.' ? '' : path.dirname(filePath),
          diff,
          stagedDiff,
          baseContent,
          currentContent,
          imageDiff,
          baseHash,
          showBlame: getJetGitSettings().blame.enabled,
          baseTitle: this.revisions?.baseTitle,
          targetTitle: this.revisions?.targetTitle,
          filesList: this.filesList,
          currentFileIndex: currentFileIndex !== -1 ? currentFileIndex : 0,
          readOnly: this.isReadOnly,
          focusTarget,
        },
      });
      if (this.log) {
        this.log.appendLine(`[CommitReviewPanel] postMessage fileDiff sent for ${filePath}`);
      }
    } catch (err: any) {
      if (this.log) {
        this.log.appendLine(`[CommitReviewPanel] Failed to load diff: ${err.message}`);
      }
      vscode.window.showErrorMessage(`Failed to load diff: ${err.message}`);
    }
  }

  private forgetBlames(): void {
    for (const { stop } of this.blames.values()) stop.abort();
    this.blames.clear();
  }

  private blameOf(side: MergeSide): Promise<BlameLine[]> {
    const known = this.blames.get(side);
    if (known) return known.lines;
    const stop = new AbortController();
    const lines = this.runBlame(side, stop.signal);
    this.blames.set(side, { lines, stop });
    lines.catch(() => {});
    return lines;
  }

  private async runBlame(side: MergeSide, signal: AbortSignal): Promise<BlameLine[]> {
    const cwd = this.gitService.getCwd();
    const file = this.currentFilePath;
    const { baseRef, targetRef, oldPaths } = this.revisions ?? {};
    if (side === 'right' && !baseRef) {
      const onDisk = path.relative(cwd, await this.resolveFileDiskPath(file));
      return (await getBlame(cwd, onDisk, { signal })).lines;
    }
    const rev = side === 'left' ? baseRef || 'HEAD' : targetRef || 'HEAD';
    const name = (side === 'left' && oldPaths?.[file]) || file;
    return (await getBlame(cwd, name, { rev, signal })).lines;
  }

  private async sendBlame(filePath: string, side: MergeSide, asked: boolean): Promise<void> {
    if (filePath !== this.currentFilePath) return;
    const lines = this.blameOf(side);
    const found = await lines.catch(() => null);
    // The file has changed since: the webview asks again for the new text
    if (this.blames.get(side)?.lines !== lines) return;
    const blame = found?.length ? blameTable(found, getJetGitSettings().blame) : null;
    if (!blame && asked) vscode.window.showInformationMessage(`Git has no blame for this side of '${path.basename(filePath)}'.`);
    this.panel.webview.postMessage({ type: 'sideBlame', payload: { filePath, side, blame } });
  }

  private sendSettings(): void {
    const settings = getJetGitSettings();
    this.panel.webview.postMessage({
      type: 'settingsUpdate',
      payload: { fontSize: settings.fontSize.merge },
    });
  }

  private async handleMessage(msg: ReviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        this.sendThemeTokens();
        this.sendSettings();
        if (this.currentFilePath) {
          this.loadFile(this.currentFilePath, this.filesList, this.isReadOnly, undefined, true);
        }
        break;
      }
      case 'refreshDiff': {
        const filePath = msg.payload || this.currentFilePath;
        this.loadFile(filePath, this.filesList, this.isReadOnly, undefined, true);
        break;
      }
      case 'navigateFile': {
        const newIndex = msg.payload as number;
        if (newIndex >= 0 && newIndex < this.filesList.length) {
          const newPath = this.filesList[newIndex];
          this.loadFile(newPath, this.filesList, this.isReadOnly, undefined, true);
        }
        break;
      }
      case 'showBlame': {
        await this.sendBlame(msg.payload.filePath, msg.payload.side, msg.payload.asked);
        break;
      }
      case 'prepareBlame': {
        if (msg.payload.filePath === this.currentFilePath) this.blameOf(msg.payload.side);
        break;
      }
      case 'showCommit': {
        await vscode.commands.executeCommand('jetgit.showCommitInLog', msg.payload);
        break;
      }
      case 'updateBlockStage': {
        const { filePath, stagedContent, stagedCount, totalCount } = msg.payload;
        try {
          if (stagedCount === 0) {
            await this.gitService.unstageFile(filePath);
          } else if (stagedCount === totalCount) {
            await this.gitService.stageFile(filePath);
          } else {
            await this.gitService.stageFileContent(filePath, stagedContent);
          }
          if (this.onStageChange) this.onStageChange();
          const encoding = await this.gitService.getTextEncoding(filePath);
          const stagedDiff = await this.gitService.getStagedFileDiff(filePath, encoding);
          this.panel.webview.postMessage({
            type: 'stagedDiffUpdated',
            payload: { stagedDiff },
          });
        } catch (err: any) {
          vscode.window.showErrorMessage(`Update stage failed: ${err.message}`);
        }
        break;
      }
      case 'revertBlockContent': {
        const { filePath, newContent } = msg.payload;
        try {
          await this.gitService.writeWorkingFile(filePath, newContent);
          if (this.onStageChange) this.onStageChange();
          await this.loadFile(this.currentFilePath, this.filesList, this.isReadOnly);
        } catch (err: any) {
          vscode.window.showErrorMessage(`Revert failed: ${err.message}`);
        }
        break;
      }
      case 'saveFileContent': {
        const { filePath, content, focusLine, focusOffset } = msg.payload;
        try {
          await this.gitService.writeWorkingFile(filePath, content);
          if (this.onStageChange) this.onStageChange();
          await this.loadFile(this.currentFilePath, this.filesList, this.isReadOnly, { focusLine, focusOffset });
        } catch (err: any) {
          vscode.window.showErrorMessage(`Save failed: ${err.message}`);
        }
        break;
      }
      case 'applyHunkPatch': {
        const { patch, reverse } = msg.payload;
        try {
          await this.gitService.applyHunkPatch(patch, reverse);
          if (this.onStageChange) this.onStageChange();
          this.loadFile(this.currentFilePath, this.filesList);
        } catch (err: any) {
          vscode.window.showErrorMessage(`Apply patch failed: ${err.message}`);
        }
        break;
      }
      case 'openFile': {
        const filePath = msg.payload as string;
        if (filePath) {
          const fullPath = path.join(this.gitService.getCwd(), filePath);
          vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fullPath));
        }
        break;
      }
      case 'rollbackHunk': {
        const { patch } = msg.payload;
        try {
          await this.gitService.applyHunkPatch(patch, true);
          if (this.onStageChange) this.onStageChange();
          this.loadFile(this.currentFilePath, this.filesList);
          vscode.window.showInformationMessage('Hunk rolled back.');
        } catch (err: any) {
          vscode.window.showErrorMessage(`Rollback hunk failed: ${err.message}`);
        }
        break;
      }
      case 'webviewLog': {
        if (this.log) {
          this.log.appendLine(`[CommitReviewPanel] [Webview] ${msg.payload}`);
        }
        break;
      }
      case 'webviewError': {
        if (this.log) {
          this.log.appendLine(`[CommitReviewPanel] [Webview ERROR] ${msg.payload}`);
        }
        break;
      }
    }
  }

  public getCurrentFilePath(): string {
    return this.currentFilePath;
  }

  public refresh(): void {
    if (this.currentFilePath) {
      this.loadFile(this.currentFilePath, this.filesList);
    }
  }

  private sendThemeTokens(): void {
    const tokens = getThemeTokens();
    this.panel.webview.postMessage({
      type: 'themeTokens',
      payload: tokens,
    });
  }

  private getHtml(): string {
    const scriptUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'commit', 'review.js'),
    );
    const styleUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'commit', 'commit.css'),
    );
    const nonce = getNonce();
    const tokens = getThemeTokens();
    const editorConfig = vscode.workspace.getConfiguration('editor');
    const rawFontFamily = editorConfig.get<string>('fontFamily') || '"JetBrains Mono", Consolas, monospace';
    const safeFontFamily = rawFontFamily
      .split(',')
      .map(f => {
        const trimmed = f.trim();
        if (!trimmed) return '';
        if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
          return trimmed;
        }
        return `"${trimmed}"`;
      })
      .filter(Boolean)
      .join(', ');
    const fontSize = editorConfig.get<number>('fontSize') || 13;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline' ${this.panel.webview.cspSource}; script-src 'nonce-${nonce}'; img-src 'self' data: https:;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <style id="dynamic-syntax-tokens">
    :root {
      --vscode-editor-font-family: ${safeFontFamily} !important;
      --vscode-editor-font-size: ${fontSize}px !important;
      --syn-kwd: ${tokens.kwd} !important;
      --syn-type: ${tokens.type} !important;
      --syn-fn: ${tokens.fn} !important;
      --syn-str: ${tokens.str} !important;
      --syn-num: ${tokens.num} !important;
      --syn-const: ${tokens.constVal} !important;
      --syn-var: ${tokens.varVal} !important;
      --syn-comment: ${tokens.comment} !important;
      --syn-anno: ${tokens.anno} !important;
      --syn-punct: ${tokens.punct} !important;
    }
  </style>
  <title>Code Review</title>
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    CommitReviewPanel.currentPanel = undefined;
    this.forgetBlames();
    for (const d of this.disposables) d.dispose();
  }
}
