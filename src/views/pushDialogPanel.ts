import * as vscode from 'vscode';
import * as path from 'path';
import { GitService } from '../git/gitService';
import { CommitReviewPanel } from './commitReviewPanel';
import { getNonce } from '../utils/themeTokens';
import { PushToExtensionMessage, ExtensionToPushMessage } from '../shared/protocol';
import { getJetGitSettings } from '../utils/settings';
import { askToSignIn, cancelSignIn, signIn } from './graphActions/signIn';

export class PushDialogPanel {
  public static currentPanel: PushDialogPanel | undefined;
  public static readonly viewType = 'jetgit.pushDialogWindow';

  private panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  private constructor(
    panel: vscode.WebviewPanel,
    private extensionUri: vscode.Uri,
    private gitService: GitService,
    private pushInfo: any,
  ) {
    this.panel = panel;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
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
    targetBranch?: string,
  ): Promise<PushDialogPanel | undefined> {
    try {
      const pushInfo = await gitService.getPushInfo(targetBranch);
      if (!pushInfo) {
        vscode.window.showInformationMessage('No branch or commits found to push.');
        return undefined;
      }

      if (PushDialogPanel.currentPanel) {
        PushDialogPanel.currentPanel.panel.reveal();
        PushDialogPanel.currentPanel.update(pushInfo);
        return PushDialogPanel.currentPanel;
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
        PushDialogPanel.viewType,
        `Push Commits - ${pushInfo.currentBranch}`,
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [
            vscode.Uri.joinPath(extensionUri, 'dist', 'webview'),
            vscode.Uri.joinPath(extensionUri, 'resources'),
          ],
        },
      );

      PushDialogPanel.currentPanel = new PushDialogPanel(
        panel,
        extensionUri,
        gitService,
        pushInfo,
      );

      return PushDialogPanel.currentPanel;
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to open Push dialog: ${err?.message || err}`);
      return undefined;
    }
  }

  public update(pushInfo: any): void {
    this.pushInfo = pushInfo;
    this.panel.title = `Push Commits - ${pushInfo.currentBranch}`;
    this.panel.webview.postMessage({
      type: 'updatePushInfo',
      payload: pushInfo,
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
          type: 'updatePushInfo',
          payload: this.pushInfo,
        });
        break;
      }
      case 'close': {
        this.dispose();
        break;
      }
      case 'openReviewInCenter': {
        const { filePath, commitHash, filesList } = msg.payload || {};
        if (filePath) {
          let revisions: any = undefined;
          if (commitHash && commitHash !== 'ALL') {
            revisions = {
              baseRef: `${commitHash}~1`,
              targetRef: commitHash,
              baseTitle: `Parent (${commitHash.slice(0, 7)}~1)`,
              targetTitle: `Commit (${commitHash.slice(0, 7)})`,
            };
          } else {
            const commits = this.pushInfo.commits || [];
            if (commits.length > 0) {
              const oldestHash = commits[commits.length - 1].hash;
              revisions = {
                baseRef: `${oldestHash}~1`,
                targetRef: 'HEAD',
                baseTitle: `${this.pushInfo.remote}/${this.pushInfo.remoteBranch || this.pushInfo.currentBranch}`,
                targetTitle: `${this.pushInfo.currentBranch} (HEAD)`,
              };
            }
          }

          CommitReviewPanel.createOrShow(
            this.extensionUri,
            this.gitService,
            filePath,
            filesList || [],
            undefined,
            true, // readOnly
            revisions,
          );
        }
        break;
      }
      case 'cancelSignIn': {
        cancelSignIn(this.panel.webview);
        break;
      }
      case 'saveGitCredentials': {
        await signIn(this.gitService, this.panel.webview, msg.payload, () => {});
        break;
      }
      case 'executePush': {
        const payload = msg.payload;
        try {
          await this.gitService.push(
            payload.branch,
            payload.force,
            payload.setUpstream,
            payload.remote,
            payload.tags,
            payload.targetBranch,
          );
          vscode.window.showInformationMessage(
            `Pushed branch '${payload.branch}' to ${payload.remote}/${payload.targetBranch || payload.branch} successfully!`,
          );
          this.dispose();
        } catch (err: any) {
          this.panel.webview.postMessage({
            type: 'pushFailed',
            error: err?.message || String(err),
          });
          if (await askToSignIn(this.gitService, this.panel.webview, err, () => this.handleMessage(msg), payload.remote)) break;
          vscode.window.showErrorMessage(`Push failed: ${err?.message || err}`);
        }
        break;
      }
    }
  }

  public dispose(): void {
    PushDialogPanel.currentPanel = undefined;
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
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'push', 'push.js'),
    );
    const nonce = getNonce();
    // Embed the push info so the first Svelte render already has data,
    // instead of waiting for the ready -> updatePushInfo round trip.
    const initialPushInfo = JSON.stringify(this.pushInfo ?? null).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Push Commits</title>
  <style>
    /* Static skeleton painted before the bundle loads; removed after mount. */
    #boot-skeleton {
      position: fixed;
      inset: 0;
      z-index: 1;
      display: flex;
      flex-direction: column;
      background: var(--vscode-editor-background);
    }
    #boot-skeleton .sk-body { flex: 1; display: flex; min-height: 0; }
    #boot-skeleton .sk-left {
      width: 340px;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      border-right: 1px solid var(--vscode-panel-border);
    }
    #boot-skeleton .sk-right { flex: 1; }
    #boot-skeleton .sk-head {
      height: 32px;
      background: var(--vscode-list-inactiveSelectionBackground);
    }
    #boot-skeleton .sk-right .sk-head {
      height: 31px;
      background: var(--vscode-sideBarSectionHeader-background, var(--vscode-sideBar-background));
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    #boot-skeleton .sk-line {
      height: 10px;
      margin: 12px 12px 0 26px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--vscode-foreground) 9%, transparent);
    }
    #boot-skeleton .sk-line.short { width: 45%; }
    #boot-skeleton .sk-line.mid { width: 65%; }
    #boot-skeleton .sk-footer {
      height: 48px;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      padding: 0 16px;
      box-sizing: border-box;
      background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background));
      border-top: 1px solid var(--vscode-panel-border);
    }
    #boot-skeleton .sk-btn {
      width: 72px;
      height: 26px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
    }
    #boot-skeleton .sk-btn.primary { background: var(--vscode-button-background); opacity: 0.6; }
  </style>
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
  <div id="boot-skeleton" aria-hidden="true">
    <div class="sk-body">
      <div class="sk-left">
        <div class="sk-head"></div>
        <div class="sk-line mid"></div>
        <div class="sk-line"></div>
        <div class="sk-line short"></div>
      </div>
      <div class="sk-right">
        <div class="sk-head"></div>
        <div class="sk-line short"></div>
        <div class="sk-line mid"></div>
        <div class="sk-line"></div>
        <div class="sk-line mid"></div>
      </div>
    </div>
    <div class="sk-footer"><div class="sk-btn"></div><div class="sk-btn primary"></div></div>
  </div>
  <script type="application/json" id="initial-push-info">${initialPushInfo}</script>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
