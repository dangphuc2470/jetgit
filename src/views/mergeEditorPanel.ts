import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { GitService } from '../git/gitService';
import { ConflictsDialogPanel } from './conflictsDialogPanel';
import { getThemeTokens, getNonce } from '../utils/themeTokens';
import { MergeToExtensionMessage, MergeBlame, MergeSide } from '../shared/protocol';
import { computeThreeWayHunks, lineOnDisk, parseConflictHunksFromText } from '../shared/mergeResolveUtil';
import { getJetGitSettings } from '../utils/settings';
import { conflictSource, conflictStages } from '../git/operations/conflictOperations';
import { getBlame, type BlameLine } from '../git/blameParser';
import { blameTable } from '../providers/blameColumn';
import { encodeText, encodingOf, type TextEncoding } from '../git/gitParsers';

export class MergeEditorPanel {
  public static currentPanel: MergeEditorPanel | undefined;
  public static readonly viewType = 'jetgit.mergeEditor';

  private panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private currentFilePath = '';
  /** How the file being merged is stored, to write the result back the same way. */
  private fileFormat: { encoding: TextEncoding; eol: string } = { encoding: 'utf8', eol: '\n' };

  /** The blame of the open file, kept so that git runs once for each side. */
  private blames = new Map<string, Promise<BlameLine[] | null>>();

  private constructor(
    panel: vscode.WebviewPanel,
    private extensionUri: vscode.Uri,
    private gitService: GitService,
    filePath: string,
  ) {
    this.panel = panel;
    this.currentFilePath = filePath;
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

  static async createOrShow(
    extensionUri: vscode.Uri,
    gitService: GitService,
    filePath: string,
  ): Promise<MergeEditorPanel> {
    const fileName = path.basename(filePath);
    if (MergeEditorPanel.currentPanel) {
      MergeEditorPanel.currentPanel.currentFilePath = filePath;
      MergeEditorPanel.currentPanel.panel.title = `Merge: ${fileName}`;
      MergeEditorPanel.currentPanel.panel.reveal(vscode.ViewColumn.Active, true);
      await MergeEditorPanel.currentPanel.loadConflictData(filePath);
      return MergeEditorPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      MergeEditorPanel.viewType,
      `Merge: ${fileName}`,
      vscode.ViewColumn.Active,
      { ...MergeEditorPanel.webviewOptions(extensionUri), retainContextWhenHidden: true },
    );

    MergeEditorPanel.currentPanel = new MergeEditorPanel(
      panel,
      extensionUri,
      gitService,
      filePath,
    );
    return MergeEditorPanel.currentPanel;
  }

  /**
   * Fills the editor that VS Code opens again after a reload, or closes it when
   * the file no longer has a conflict. `state` is what the webview saved.
   */
  static async restore(
    panel: vscode.WebviewPanel,
    state: { filePath?: string } | undefined,
    extensionUri: vscode.Uri,
    gitService: GitService,
  ): Promise<void> {
    const filePath = state?.filePath;
    const conflictInfo = await gitService.getConflictInfo().catch(() => undefined);
    if (
      MergeEditorPanel.currentPanel ||
      !filePath ||
      !conflictInfo?.conflicts.some(conflict => conflict.path === filePath)
    ) {
      panel.dispose();
      return;
    }
    panel.webview.options = MergeEditorPanel.webviewOptions(extensionUri);
    MergeEditorPanel.currentPanel = new MergeEditorPanel(panel, extensionUri, gitService, filePath);
  }

  private static webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
    return {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
    };
  }

  private async loadConflictData(filePath: string): Promise<void> {
    this.blames.clear();
    try {
      const fullPath = path.join(this.gitService.getCwd(), filePath);
      const diskBytes = fs.existsSync(fullPath) ? fs.readFileSync(fullPath) : Buffer.alloc(0);
      const stages = conflictStages(this.gitService.getCwd());
      const [baseBytes, yoursBytes, theirsBytes] = await Promise.all(
        [1, stages.yours, stages.theirs].map(stage =>
          this.gitService.execBuffer(['show', `:${stage}:${filePath}`]).catch(() => Buffer.alloc(0)),
        ),
      );

      const encoding = encodingOf(diskBytes, baseBytes, yoursBytes, theirsBytes);
      const [fileOnDisk, baseContent, yoursContent, theirsContent] =
        [diskBytes, baseBytes, yoursBytes, theirsBytes].map(b => b.toString(encoding));
      const sample = fileOnDisk || yoursContent || theirsContent;
      const crlfCount = sample.split('\r\n').length - 1;
      const usesCrlf = crlfCount > (sample.split('\n').length - 1) / 2;
      this.fileFormat = { encoding, eol: usesCrlf ? '\r\n' : '\n' };

      const conflictInfo = await this.gitService.getConflictInfo().catch(() => ({
        yoursBranch: 'HEAD',
        theirsBranch: 'Incoming',
      }));

      const hunks = yoursContent || theirsContent
        ? computeThreeWayHunks(baseContent, yoursContent, theirsContent)
        : parseConflictHunksFromText(fileOnDisk, yoursContent, theirsContent, baseContent);

      this.panel.webview.postMessage({
        type: 'loadMergeData',
        payload: {
          filePath,
          fileName: path.basename(filePath),
          yoursBranch: conflictInfo.yoursBranch || 'Current version',
          theirsBranch: conflictInfo.theirsBranch || 'Incoming version',
          hunks,
          baseContent,
          yoursContent,
          theirsContent,
          showBlame: getJetGitSettings().blame.enabled,
        },
      });
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to load merge conflict data: ${err.message || err}`);
    }
  }

  private blameLines(filePath: string, side: MergeSide): Promise<BlameLine[] | null> {
    const key = `${side}:${filePath}`;
    let lines = this.blames.get(key);
    if (!lines) {
      const cwd = this.gitService.getCwd();
      lines = conflictSource(this.gitService, filePath, conflictStages(cwd)[side === 'left' ? 'yours' : 'theirs'])
        .then(source => source ? getBlame(cwd, source.path, { rev: source.rev }).then(b => b.lines) : null);
      this.blames.set(key, lines);
      lines.catch(() => this.blames.delete(key));
    }
    return lines;
  }

  private async loadBlame(filePath: string, side: MergeSide): Promise<MergeBlame | null> {
    const lines = await this.blameLines(filePath, side);
    if (!lines) return null;
    return blameTable(lines, getJetGitSettings().blame);
  }

  private sendSettings(): void {
    const settings = getJetGitSettings();
    this.panel.webview.postMessage({
      type: 'settingsUpdate',
      payload: { fontSize: settings.fontSize.merge },
    });
  }

  private async handleMessage(msg: MergeToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        this.sendThemeTokens();
        this.sendSettings();
        if (this.currentFilePath) {
          await this.loadConflictData(this.currentFilePath);
        }
        break;
      }
      case 'applyMerge': {
        const { filePath, content, remainingConflicts } = msg.payload;
        if (remainingConflicts > 0) {
          const answer = await vscode.window.showWarningMessage(
            `${remainingConflicts} conflict${remainingConflicts > 1 ? 's are' : ' is'} not resolved yet. Apply the result anyway?`,
            { modal: true },
            'Apply Anyway',
          );
          if (answer !== 'Apply Anyway') break;
        }
        try {
          const fullPath = path.join(this.gitService.getCwd(), filePath);
          const { encoding, eol } = this.fileFormat;
          fs.writeFileSync(fullPath, encodeText(content.replace(/\r?\n/g, eol), encoding));
          await this.gitService.stageFile(filePath);

          if (ConflictsDialogPanel.currentPanel) {
            await ConflictsDialogPanel.currentPanel.refresh();
          }

          vscode.window.showInformationMessage(`Successfully resolved and staged '${path.basename(filePath)}'`);
          this.panel.dispose();
        } catch (err: any) {
          vscode.window.showErrorMessage(`Failed to apply merge: ${err?.message || err}`);
        }
        break;
      }
      case 'showBlame': {
        const { filePath, side } = msg.payload;
        const blame = await this.loadBlame(filePath, side).catch(() => null);
        if (!blame) vscode.window.showInformationMessage(`Git has no blame for this side of '${path.basename(filePath)}'.`);
        this.panel.webview.postMessage({ type: 'mergeBlame', payload: { filePath, side, blame } });
        break;
      }
      case 'prepareBlame': {
        this.blameLines(msg.payload.filePath, msg.payload.side).catch(() => {});
        break;
      }
      case 'showCommit': {
        await vscode.commands.executeCommand('jetgit.showCommitInLog', msg.payload);
        break;
      }
      case 'jumpToSource': {
        const { filePath, line, around } = msg.payload;
        const fullPath = path.join(this.gitService.getCwd(), filePath);
        if (!fs.existsSync(fullPath)) {
          vscode.window.showInformationMessage(`'${filePath}' is not in the working tree.`);
          break;
        }
        const fileLines = fs.readFileSync(fullPath).toString(this.fileFormat.encoding).split(/\r?\n/);
        const at = new vscode.Position(lineOnDisk(fileLines, line, around), 0);
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(fullPath), { selection: new vscode.Range(at, at) });
        break;
      }
      case 'cancelMerge': {
        if (msg.payload.hasChanges) {
          const answer = await vscode.window.showWarningMessage(
            `Discard your changes to '${path.basename(this.currentFilePath)}'?`,
            { modal: true, detail: 'The file keeps its conflicts, so you can merge it again later.' },
            'Discard',
          );
          if (answer !== 'Discard') break;
        }
        this.panel.dispose();
        break;
      }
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
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'merge', 'merge.js'),
    );
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>3-Way Merge Editor</title>
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    MergeEditorPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const d = this.disposables.pop();
      if (d) d.dispose();
    }
  }
}
