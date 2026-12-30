import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { GitService } from './git/gitService';
import { GraphViewProvider } from './views/graphPanel';
import { CommitViewProvider } from './views/commitPanel';
import { CommitReviewPanel } from './views/commitReviewPanel';
import { RebasePanel } from './views/rebasePanel';
import { PushDialogPanel } from './views/pushDialogPanel';
import { ConflictsDialogPanel } from './views/conflictsDialogPanel';
import { MergeEditorPanel } from './views/mergeEditorPanel';
import { SettingsPanel } from './views/settingsPanel';
import { BranchTreeProvider } from './views/branchTree';
import { ChangelistTreeProvider } from './views/changelistTree';
import { BlameDecorationProvider } from './providers/blameDecorations';
import { MergeProvider } from './providers/mergeProvider';
import { GitContentProvider } from './providers/gitContentProvider';
import {
  continueOperation,
  handleCheckoutWithConflictResolution,
  handleMergeWithConflictResolution,
  handleRebaseWithConflictResolution,
} from './views/graphActionHandlers';

let log: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext): void {
  log = vscode.window.createOutputChannel('JetGit');
  context.subscriptions.push(log);
  log.appendLine('JetGit extension activating...');

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    log.appendLine('No workspace folder found — aborting activation.');
    return;
  }

  const workspaceRoot = workspaceFolder.uri.fsPath;
  log.appendLine(`Workspace root: ${workspaceRoot}`);

  const gitService = new GitService(workspaceRoot);

  // --- Git Content Provider (for diff views) ---
  const gitContentProvider = new GitContentProvider(gitService);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      GitContentProvider.scheme,
      gitContentProvider,
    ),
  );

  // Verify git works
  gitService.getRepoRoot().then(
    root => log.appendLine(`Git repo root: ${root}`),
    err => log.appendLine(`Git repo not found: ${err.message}`),
  );

  // --- Git Log (bottom panel) ---
  const graphViewProvider = new GraphViewProvider(context.extensionUri, gitService, log);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      GraphViewProvider.viewType,
      graphViewProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // --- Commit Tool Window (activitybar) ---
  const commitViewProvider = new CommitViewProvider(context.extensionUri, gitService, log);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CommitViewProvider.viewType,
      commitViewProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // --- Branch Tree Sidebar (left) ---
  const branchTree = new BranchTreeProvider(gitService, context.extensionUri);
  const branchTreeView = vscode.window.createTreeView('jetgit.branches', {
    treeDataProvider: branchTree,
    showCollapseAll: true,
  });
  context.subscriptions.push(branchTreeView);

  // --- Changelist Tree Sidebar ---
  const changelistTree = new ChangelistTreeProvider(gitService, workspaceRoot, context.extensionUri);
  const changelistTreeView = vscode.window.createTreeView('jetgit.changelists', {
    treeDataProvider: changelistTree,
    showCollapseAll: true,
  });
  changelistTree.setTreeView(changelistTreeView);
  commitViewProvider.setChangelistTree(changelistTree);
  commitViewProvider.setGraphViewProvider(graphViewProvider);
  context.subscriptions.push(changelistTreeView);

  // --- Blame Decorations ---
  const blameProvider = new BlameDecorationProvider(workspaceRoot);
  context.subscriptions.push(blameProvider);

  // --- Merge Provider ---
  const mergeProvider = new MergeProvider(gitService);
  context.subscriptions.push(mergeProvider);

  // --- Commands ---

  // Commit Tool Window — reveal / focus (Cmd+K)
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.openCommit', () => {
      vscode.commands.executeCommand('jetgit.commitView.focus');
    }),
  );

  // Git Log — focus/reveal the bottom panel
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.openLog', () => {
      vscode.commands.executeCommand('jetgit.logView.focus');
    }),
  );

  // Show specific commit in git log (triggered by blame click)
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.showCommitInLog', (hash: string) => {
      vscode.commands.executeCommand('jetgit.logView.focus');
      graphViewProvider.selectCommit(hash);
    }),
  );

  // Blame: the menus pass the file (`uri`, or `{ uri }` from the line numbers), the command palette passes nothing
  const setBlame = (on?: boolean) => (target?: vscode.Uri | { uri?: vscode.Uri }) => {
    const uri = target instanceof vscode.Uri ? target : target?.uri;
    const active = vscode.window.activeTextEditor;
    const editor = !uri || active?.document.uri.toString() === uri.toString()
      ? active
      : vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
    if (editor) {
      blameProvider.toggle(editor, on);
    } else {
      vscode.window.showWarningMessage('No active text editor for blame.');
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.toggleBlame', setBlame()),
    vscode.commands.registerCommand('jetgit.showBlame', setBlame(true)),
    vscode.commands.registerCommand('jetgit.hideBlame', setBlame(false)),
  );

  // Interactive Rebase
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.interactiveRebase', async (baseHash?: string) => {
      if (!baseHash) {
        baseHash = await vscode.window.showInputBox({
          prompt: 'Base commit hash (rebase from this point)',
          placeHolder: 'e.g. HEAD~5 or a commit hash',
        });
      }
      if (!baseHash) return;
      RebasePanel.createOrShow(context.extensionUri, gitService, baseHash);
    }),
  );

  // Branch actions (kept for branch tree if re-added later)
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.refreshBranches', async () => {
      try {
        await gitService.refreshRemoteBranchNames();
      } catch {}
      branchTree.refresh();
      graphViewProvider.refresh();
      vscode.window.showInformationMessage('Branches refreshed.');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.checkoutBranch', async (node: any) => {
      const ref = node?.ref;
      if (!ref) return;
      await handleCheckoutWithConflictResolution(gitService, ref, () => graphViewProvider.refresh());
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.createBranch', async (node: any) => {
      const opened = graphViewProvider.openCreateBranchDialog(node?.ref);
      if (opened) return;

      const name = await vscode.window.showInputBox({
        prompt: `New branch name (from '${node?.ref || 'HEAD'}')`,
        placeHolder: 'feature/...',
      });
      if (!name) return;
      try {
        await gitService.createBranch(name, node?.ref);
        graphViewProvider.refresh();
        vscode.window.showInformationMessage(`Created and checked out ${name}`);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Create branch failed: ${err.message}`);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.deleteBranch', async (node: any) => {
      const ref = node?.ref;
      if (!ref) return;
      const confirm = await vscode.window.showWarningMessage(
        `Delete branch "${ref}"?`,
        { modal: true },
        'Delete',
      );
      if (confirm !== 'Delete') return;
      try {
        await gitService.deleteBranch(ref);
        graphViewProvider.refresh();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Delete failed: ${err.message}`);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.mergeBranch', async (node: any) => {
      const ref = node?.ref;
      if (!ref) return;
      await handleMergeWithConflictResolution(gitService, ref, () => graphViewProvider.refresh());
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.rebaseBranch', async (node: any) => {
      const ref = node?.ref;
      if (!ref) return;
      await handleRebaseWithConflictResolution(gitService, ref, () => graphViewProvider.refresh());
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.compareBranch', async (node: any) => {
      const ref = node?.ref;
      if (!ref) return;
      try {
        const current = await gitService.getCurrentBranch();
        await vscode.commands.executeCommand('git.branchCompare', ref, current);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Compare failed: ${err.message}`);
      }
    }),
  );

  // Without these, VS Code keeps the floating windows after a reload but leaves them empty
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(ConflictsDialogPanel.viewType, {
      deserializeWebviewPanel: panel => ConflictsDialogPanel.restore(panel, context.extensionUri, gitService),
    }),
    vscode.window.registerWebviewPanelSerializer(MergeEditorPanel.viewType, {
      deserializeWebviewPanel: (panel, state) =>
        MergeEditorPanel.restore(panel, state, context.extensionUri, gitService),
    }),
    // The commits to push may have changed since: the dialog is opened again when needed
    vscode.window.registerWebviewPanelSerializer(PushDialogPanel.viewType, {
      deserializeWebviewPanel: async panel => panel.dispose(),
    }),
  );

  // Merge conflict resolution (Floating Window)
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.resolveConflicts', async () => {
      await ConflictsDialogPanel.createOrShow(context.extensionUri, gitService);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.continueOperation', async () => {
      await continueOperation(gitService);
      commitViewProvider.refresh();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.openMergeEditor', async (filePath: string) => {
      if (filePath) {
        await MergeEditorPanel.createOrShow(context.extensionUri, gitService, filePath);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.acceptAllNonConflicting', () => {
      mergeProvider.acceptAllNonConflicting();
    }),
  );

  // Push Commits dialog (Floating Window)
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.pushDialog', async (branch?: string) => {
      await PushDialogPanel.createOrShow(context.extensionUri, gitService, branch);
    }),
  );

  // Changelist commands
  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.newChangelist', () => {
      changelistTree.createChangelist();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.deleteChangelist', (node: any) => {
      if (node?.name) {
        changelistTree.deleteChangelist(node.name);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.setActiveChangelist', (node: any) => {
      if (node?.name) {
        changelistTree.setActive(node.name);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.commitChangelist', (node: any) => {
      changelistTree.commitChangelist(node?.name);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.refreshGraph', () => {
      graphViewProvider.refresh();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.refreshCommit', () => commitViewProvider.refresh()),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.refreshChangelists', () => {
      changelistTree.refresh();
    }),
  );

  // Helper for debouncing frequent events
  function debounce(fn: (...args: any[]) => void, delay = 300): (...args: any[]) => void {
    let timer: NodeJS.Timeout | undefined;
    return (...args: any[]) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delay);
    };
  }

  // 1. Watch for git changes (commits, branches, index, tags, logs, conflicts) in real-time
  const onGitChange = debounce(() => {
    log.appendLine('Git change detected — refreshing views...');
    branchTree.refresh();
    changelistTree.syncChangelists();
    graphViewProvider.refresh();
    commitViewProvider.refresh();
    mergeProvider.refresh();
    void blameProvider.onRepoChange();
    if (CommitReviewPanel.currentPanel) {
      CommitReviewPanel.currentPanel.refresh();
    }
  }, 300);

  // VS Code workspace watcher
  const gitWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(workspaceRoot, '.git/{HEAD,refs/**,packed-refs}'),
  );

  const handleGitFsEvent = (uri: vscode.Uri) => {
    const fsPath = uri?.fsPath || uri?.path || '';
    if (
      fsPath.endsWith('.lock') ||
      fsPath.includes('/objects/') ||
      fsPath.includes('\\objects\\') ||
      fsPath.endsWith('COMMIT_EDITMSG')
    ) {
      return;
    }
    onGitChange();
  };

  gitWatcher.onDidChange(handleGitFsEvent);
  gitWatcher.onDidCreate(handleGitFsEvent);
  gitWatcher.onDidDelete(handleGitFsEvent);
  context.subscriptions.push(gitWatcher);

  // Reliable native Node.js fs.watch directly on .git folder (bypasses VS Code files.watcherExclude)
  gitService.getGitDir().then(gitDir => {
    if (!fs.existsSync(gitDir)) return;
    try {
      const isRecursiveSupported = process.platform === 'darwin' || process.platform === 'win32';
      if (isRecursiveSupported) {
        const nativeWatcher = fs.watch(gitDir, { recursive: true }, (_eventType, filename) => {
          if (!filename) {
            onGitChange();
            return;
          }
          const fn = filename.toString();
          if (fn.endsWith('.lock') || fn.includes('objects') || fn.endsWith('COMMIT_EDITMSG')) {
            return;
          }
          if (
            fn === 'HEAD' ||
            fn.startsWith('refs') ||
            fn === 'index' ||
            fn === 'packed-refs' ||
            fn.startsWith('logs')
          ) {
            onGitChange();
          }
        });
        context.subscriptions.push({ dispose: () => nativeWatcher.close() });
      } else {
        const headPath = path.join(gitDir, 'HEAD');
        if (fs.existsSync(headPath)) {
          const w = fs.watch(headPath, () => onGitChange());
          context.subscriptions.push({ dispose: () => w.close() });
        }
        const packedPath = path.join(gitDir, 'packed-refs');
        if (fs.existsSync(packedPath)) {
          const w = fs.watch(packedPath, () => onGitChange());
          context.subscriptions.push({ dispose: () => w.close() });
        }
        const refsPath = path.join(gitDir, 'refs');
        if (fs.existsSync(refsPath)) {
          const w = fs.watch(refsPath, () => onGitChange());
          context.subscriptions.push({ dispose: () => w.close() });
        }
      }
    } catch (err: any) {
      log.appendLine(`Native git fs.watch notice: ${err.message}`);
    }
  }).catch(() => {});

  // Hook into built-in vscode.git extension for guaranteed instant git state changes
  try {
    const gitExt = vscode.extensions.getExtension('vscode.git');
    if (gitExt) {
      const hookRepoEvents = (ext: vscode.Extension<any>) => {
        const gitApi = ext.exports?.getAPI?.(1);
        if (gitApi) {
          gitApi.repositories.forEach((repo: any) => {
            repo.state.onDidChange(onGitChange);
          });
          gitApi.onDidOpenRepository((repo: any) => {
            repo.state.onDidChange(onGitChange);
          });
        }
      };
      if (!gitExt.isActive) {
        Promise.resolve(gitExt.activate()).then(() => hookRepoEvents(gitExt)).catch(() => {});
      } else {
        hookRepoEvents(gitExt);
      }
    }
  } catch (err: any) {
    log.appendLine(`Failed to hook into vscode.git: ${err.message}`);
  }

  // 2. Unified debounced handler for all workspace file events (save, create, delete, rename)
  // Prevents the previous pattern where onDidSaveTextDocument fired commitViewProvider.refresh()
  // (6 git commands) AND changelistTree.syncWithGitStatus() (1 more git status) simultaneously.
  const onWorkspaceFileChange = debounce((doc?: vscode.TextDocument) => {
    commitViewProvider.refresh();
    changelistTree.syncChangelists();
    if (
      doc &&
      CommitReviewPanel.currentPanel &&
      doc.uri.fsPath.endsWith(CommitReviewPanel.currentPanel.getCurrentFilePath())
    ) {
      CommitReviewPanel.currentPanel.refresh();
    }
  }, 400);

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(doc => {
      if (doc.uri.scheme === 'file') {
        onWorkspaceFileChange(doc);
      }
    }),
  );

  // 3. Watch for file create / delete / rename within editor workspace (respects editor boundaries)
  context.subscriptions.push(
    vscode.workspace.onDidCreateFiles(() => onWorkspaceFileChange()),
    vscode.workspace.onDidDeleteFiles(() => onWorkspaceFileChange()),
    vscode.workspace.onDidRenameFiles(() => onWorkspaceFileChange()),
  );

  // 4. Auto-sync on window focus (IntelliJ frame activation sync - local state only, no network fetch)
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(e => {
      if (e.focused) {
        commitViewProvider.refresh();
        branchTree.refresh();
        graphViewProvider.refresh();
        mergeProvider.refresh();
      } else {
        graphViewProvider.closeAllMenus();
        commitViewProvider.closeAllMenus();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      graphViewProvider.closeAllMenus();
      commitViewProvider.closeAllMenus();
    }),
    vscode.window.onDidChangeTextEditorSelection(() => {
      graphViewProvider.closeAllMenus();
      commitViewProvider.closeAllMenus();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('jetgit.openSettings', () => {
      SettingsPanel.createOrShow(context.extensionUri);
    }),
  );

  log.appendLine('JetGit extension activated.');
}

export function deactivate(): void {
  // Cleanup handled by disposables
}
