import * as vscode from 'vscode';
import * as path from 'path';
import { GitService } from '../git/gitService';
import { MergeEditorPanel } from './mergeEditorPanel';
import { getNonce } from '../utils/themeTokens';
import { ConflictsToExtensionMessage, ExtensionToConflictsMessage } from '../shared/protocol';
import { getJetGitSettings } from '../utils/settings';

export class ConflictsDialogPanel {
  public static currentPanel: ConflictsDialogPanel | undefined;
  public static readonly viewType = 'jetgit.conflictsDialogWindow';

  private panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  private constructor(
    panel: vscode.WebviewPanel,
    private extensionUri: vscode.Uri,
    private gitService: GitService,
    private conflictInfo: any,
  ) {
    this.panel = panel;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.onDidChangeViewState(
      e => {
        if (e.webviewPanel.active) {
          this.refresh();
        }
      },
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
  ): Promise<ConflictsDialogPanel | undefined> {
    try {
      const conflictInfo = await gitService.getConflictInfo();
      if (!conflictInfo.hasConflicts || conflictInfo.conflicts.length === 0) {
        vscode.window.showInformationMessage('No unresolved conflicts found in the repository.');
        return undefined;
      }

      if (ConflictsDialogPanel.currentPanel) {
        ConflictsDialogPanel.currentPanel.panel.reveal();
        ConflictsDialogPanel.currentPanel.update(conflictInfo);
        return ConflictsDialogPanel.currentPanel;
      }

      // Open an empty floating auxiliary window first and create the panel
      // directly inside it. Moving an already-open editor out of the main
      // window makes the main window take focus back, which flickers.
      try {
        await vscode.commands.executeCommand('workbench.action.newEmptyEditorWindow');
      } catch {
        // Auxiliary windows unsupported: fall back to the active editor group
      }

      const panel = vscode.window.createWebviewPanel(
        ConflictsDialogPanel.viewType,
        'Resolve Conflicts',
        vscode.ViewColumn.Active,
        { ...ConflictsDialogPanel.webviewOptions(extensionUri), retainContextWhenHidden: true },
      );

      ConflictsDialogPanel.currentPanel = new ConflictsDialogPanel(
        panel,
        extensionUri,
        gitService,
        conflictInfo,
      );

      return ConflictsDialogPanel.currentPanel;
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to open Conflicts dialog: ${err?.message || err}`);
      return undefined;
    }
  }

  /** Fills the window that VS Code opens again after a reload, or closes it when nothing is left to resolve. */
  static async restore(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    gitService: GitService,
  ): Promise<void> {
    const conflictInfo = await gitService.getConflictInfo().catch(() => undefined);
    if (ConflictsDialogPanel.currentPanel || !conflictInfo?.conflicts.length) {
      panel.dispose();
      return;
    }
    panel.webview.options = ConflictsDialogPanel.webviewOptions(extensionUri);
    ConflictsDialogPanel.currentPanel = new ConflictsDialogPanel(panel, extensionUri, gitService, conflictInfo);
  }

  private static webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
    return {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(extensionUri, 'resources'),
      ],
    };
  }

  public async refresh(): Promise<void> {
    try {
      const conflictInfo = await this.gitService.getConflictInfo();
      this.update(conflictInfo);
    } catch {}
  }

  public update(conflictInfo: any): void {
    this.conflictInfo = conflictInfo;
    this.panel.webview.postMessage({
      type: 'updateConflictInfo',
      payload: conflictInfo,
    });
  }

  private sendSettings(): void {
    const settings = getJetGitSettings();
    this.panel.webview.postMessage({
      type: 'settingsUpdate',
      payload: { fontSize: settings.fontSize.merge },
    });
  }

  private async handleMessage(msg: any): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        this.sendSettings();
        this.panel.webview.postMessage({
          type: 'updateConflictInfo',
          payload: this.conflictInfo,
        });
        break;
      }
      case 'close': {
        this.dispose();
        break;
      }
      case 'continueOperation': {
        this.dispose();
        await vscode.commands.executeCommand('jetgit.continueOperation');
        break;
      }
      case 'acceptYours': {
        const filePath = msg.payload?.path;
        if (filePath) {
          try {
            await this.gitService.acceptYours(filePath);
            vscode.window.showInformationMessage(`Accepted Yours for '${filePath}'`);
            await this.refresh();
          } catch (err: any) {
            vscode.window.showErrorMessage(`Accept Yours failed: ${err?.message || err}`);
          }
        }
        break;
      }
      case 'acceptTheirs': {
        const filePath = msg.payload?.path;
        if (filePath) {
          try {
            await this.gitService.acceptTheirs(filePath);
            vscode.window.showInformationMessage(`Accepted Theirs for '${filePath}'`);
            await this.refresh();
          } catch (err: any) {
            vscode.window.showErrorMessage(`Accept Theirs failed: ${err?.message || err}`);
          }
        }
        break;
      }
      case 'openMergeEditor': {
        const filePath = msg.payload?.path;
        if (filePath) {
          try {
            await MergeEditorPanel.createOrShow(this.extensionUri, this.gitService, filePath);
          } catch (err: any) {
            vscode.window.showErrorMessage(`Failed to open merge editor: ${err?.message || err}`);
          }
        }
        break;
      }
    }
  }

  public dispose(): void {
    ConflictsDialogPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'conflicts', 'conflicts.js'),
    );
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Resolve Conflicts</title>
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
