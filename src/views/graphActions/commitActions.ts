import * as vscode from 'vscode';
import * as path from 'path';
import { GitContentProvider } from '../../providers/gitContentProvider';
import { GraphActionHost } from './types';
import type { GitService } from '../../git/gitService';
import { taskManager } from '../../services/taskManager';
import {
  handleMergeWithConflictResolution,
  handleRebaseWithConflictResolution,
  handleCherryPickWithConflictResolution,
  handleRevertWithConflictResolution,
} from './conflictResolution';

/** Opens the rebase panel with the given commit as the first one in the list. */
async function rebaseIncluding(gitService: GitService, hash: string): Promise<void> {
  if (!(await gitService.isInCurrentBranch(hash))) {
    vscode.window.showWarningMessage(`Commit ${hash.slice(0, 8)} is not in the current branch. Check out its branch first.`);
    return;
  }
  await vscode.commands.executeCommand('jetgit.interactiveRebase', await gitService.getRebaseBase(hash));
}

const headOf = async (gitService: GitService) => (await gitService.exec(['rev-parse', 'HEAD'])).trim();

export async function handleCommitAction(
  type: string,
  payload: any,
  host: GraphActionHost
): Promise<boolean> {
  const { gitService } = host;

  switch (type) {
    case 'rebase': {
      const branch = payload as string;
      await handleRebaseWithConflictResolution(gitService, branch, () => host.loadInitialData());
      return true;
    }

    case 'showDiff': {
      const { branch } = payload || {};
      try {
        const files = await gitService.getDiffFiles(branch);
        if (files.length === 0) {
          vscode.window.showInformationMessage(`No differences between ${branch} and working tree.`);
          return true;
        }
        const items = files.map(f => ({
          label: `${f.status} ${f.path}`,
          description: f.oldPath ? `from ${f.oldPath}` : '',
          file: f,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: `Select a file changed against ${branch} to view diff`,
        });
        if (picked) {
          const filePath = picked.file.path;
          const leftUri = picked.file.status === 'A'
            ? GitContentProvider.emptyUri()
            : GitContentProvider.makeUri(branch, picked.file.oldPath || filePath);
          const rightUri = picked.file.status === 'D'
            ? GitContentProvider.emptyUri()
            : vscode.Uri.file(path.join(gitService.getCwd(), filePath));
          const fileName = filePath.split('/').pop() || filePath;
          await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${fileName} (${branch} ↔ Working Tree)`);
        }
      } catch (err: any) {
        vscode.window.showErrorMessage(`Show diff failed: ${err.message}`);
      }
      return true;
    }

    case 'mergeBranch': {
      let ref = '';
      let noFastForward: boolean | undefined;
      if (typeof payload === 'string') {
        ref = payload;
      } else if (payload && typeof payload === 'object') {
        ref = payload.branch || payload.ref || '';
        noFastForward = payload.noFastForward;
      }
      await handleMergeWithConflictResolution(gitService, ref, () => host.loadInitialData(), { noFastForward });
      return true;
    }

    case 'rebaseFromHere': {
      const hash = payload as string;
      await rebaseIncluding(gitService, hash);
      return true;
    }

    case 'fixupCommit': {
      const { hash } = payload || {};
      if (!hash) return true;
      try {
        const status = await gitService.getStatus();
        if (!status || status.length === 0) {
          vscode.window.showInformationMessage(
            `No local changes to fixup into commit ${hash.slice(0, 8)}. Opening Interactive Rebase...`
          );
          await rebaseIncluding(gitService, hash);
          return true;
        }

        const hasStaged = status.some(s => s.x !== ' ' && s.x !== '?');
        if (!hasStaged) {
          await gitService.exec(['add', '-A']);
        }

        await gitService.exec(['commit', `--fixup=${hash}`]);
        taskManager.notifyInfo(`Created fixup commit for ${hash.slice(0, 8)}`);
        host.loadInitialData();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Fixup failed: ${err.message}`);
      }
      return true;
    }

    case 'cherryPick': {
      const { hash } = payload || {};
      if (hash) {
        await handleCherryPickWithConflictResolution(gitService, hash, () => host.loadInitialData());
      }
      return true;
    }

    case 'revertCommit': {
      const { hash } = payload || {};
      if (hash) {
        await handleRevertWithConflictResolution(gitService, hash, () => host.loadInitialData());
      }
      return true;
    }

    case 'resetToCommit': {
      const { hash } = payload || {};
      const mode = await vscode.window.showQuickPick([
        { label: 'Soft', description: 'Keep all local changes in index (staged)', mode: 'soft' },
        { label: 'Mixed', description: 'Keep all local changes in working tree (unstaged)', mode: 'mixed' },
        { label: 'Hard', description: 'Discard all local changes', mode: 'hard' },
      ], { placeHolder: `Reset current branch to ${hash.slice(0, 8)}` });
      if (mode) {
        if (mode.mode === 'hard') {
          const confirm = await vscode.window.showWarningMessage(
            `Are you sure you want to perform a HARD reset to ${hash.slice(0, 8)}? All uncommitted local changes will be lost!`,
            { modal: true },
            'Reset',
          );
          if (confirm !== 'Reset') return true;
        }
        try {
          await gitService.reset(hash, mode.mode as any);
          taskManager.notifyInfo(`Reset branch to ${hash.slice(0, 8)} (${mode.label})`);
          host.loadInitialData();
        } catch (err: any) {
          vscode.window.showErrorMessage(`Reset failed: ${err.message}`);
        }
      }
      return true;
    }

    case 'undoCommit': {
      const { hash } = payload || {};
      try {
        // Undo always moves HEAD, so the chosen commit must be HEAD
        if (hash && hash !== await headOf(gitService)) {
          vscode.window.showWarningMessage(
            `Commit ${hash.slice(0, 8)} is not the last commit of the current branch, so it was not undone.`
          );
          host.loadInitialData();
          return true;
        }
        await gitService.reset('HEAD~1', 'soft');
        taskManager.notifyInfo('Undid last commit (changes kept staged)');
        host.loadInitialData();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Undo commit failed: ${err.message}`);
      }
      return true;
    }

    case 'createTag': {
      let { name, hash } = (payload || {}) as { name?: string; hash?: string };
      if (!name) {
        name = await vscode.window.showInputBox({
          prompt: `New tag name at ${hash?.slice(0, 8) || 'commit'}:`,
          placeHolder: 'v1.0.0',
        });
        if (!name) return true;
      }
      try {
        await gitService.createTag(name, hash);
        taskManager.notifyInfo(`Created tag ${name} at ${hash ? hash.slice(0, 8) : ''}`);
        host.loadInitialData();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Create tag failed: ${err.message}`);
      }
      return true;
    }

    case 'deleteTag': {
      const tag = (typeof payload === 'string' ? payload : payload?.name) as string;
      if (!tag) return true;
      const confirm = await vscode.window.showWarningMessage(
        `Are you sure you want to delete tag '${tag}'?`,
        { modal: true },
        'Delete'
      );
      if (confirm === 'Delete') {
        try {
          await gitService.deleteTag(tag);
          taskManager.notifyInfo(`Deleted tag '${tag}'`);
          host.loadInitialData();
        } catch (err: any) {
          vscode.window.showErrorMessage(`Delete tag failed: ${err.message}`);
        }
      }
      return true;
    }

    case 'pushTag': {
      const tag = (typeof payload === 'string' ? payload : payload?.name) as string;
      if (!tag) return true;
      try {
        await taskManager.runTask(
          `Pushing tag '${tag}' to origin...`,
          async (signal) => {
            await gitService.exec(['push', 'origin', `refs/tags/${tag}`], undefined, undefined, undefined, signal);
            return `Pushed tag '${tag}' successfully.`;
          },
          { cancellable: true }
        );
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          taskManager.notifyError(`Push tag failed`, err.message);
        }
      }
      return true;
    }

    case 'createPatch': {
      const { hash } = payload || {};
      try {
        const patch = await gitService.createPatch(hash);
        const doc = await vscode.workspace.openTextDocument({
          content: patch,
          language: 'diff',
        });
        await vscode.window.showTextDocument(doc);
        taskManager.notifyInfo(`Created patch for ${hash.slice(0, 8)}`);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Create patch failed: ${err.message}`);
      }
      return true;
    }

    case 'compareWithLocal': {
      const { hash } = payload || {};
      try {
        const files = await gitService.getDiffFiles(hash);
        if (files.length === 0) {
          vscode.window.showInformationMessage(`No differences between ${hash.slice(0, 8)} and working tree.`);
          return true;
        }
        const items = files.map(f => ({
          label: `${f.status} ${f.path}`,
          description: f.oldPath ? `from ${f.oldPath}` : '',
          file: f,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: `Select a file changed against ${hash.slice(0, 8)} to view diff`,
        });
        if (picked) {
          const filePath = picked.file.path;
          const leftUri = picked.file.status === 'A'
            ? GitContentProvider.emptyUri()
            : GitContentProvider.makeUri(hash, picked.file.oldPath || filePath);
          const rightUri = picked.file.status === 'D'
            ? GitContentProvider.emptyUri()
            : vscode.Uri.file(path.join(gitService.getCwd(), filePath));
          const fileName = filePath.split('/').pop() || filePath;
          await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${fileName} (${hash.slice(0, 8)} ↔ Working Tree)`);
        }
      } catch (err: any) {
        vscode.window.showErrorMessage(`Compare with local failed: ${err.message}`);
      }
      return true;
    }

    case 'editCommitMessage': {
      const { hash, subject, message } = payload || {};
      let newMsg = message;
      if (!newMsg) {
        newMsg = await vscode.window.showInputBox({
          prompt: 'Edit Commit Message',
          value: subject || '',
        });
      }
      if (newMsg && newMsg.trim()) {
        try {
          const headHash = await headOf(gitService);
          if (headHash === hash) {
            await gitService.exec(['commit', '--amend', '-m', newMsg.trim()]);
            taskManager.notifyInfo('Commit message updated');
            host.loadInitialData();
          } else {
            vscode.window.showWarningMessage('Editing commit message of older commits requires interactive rebase.');
            await rebaseIncluding(gitService, hash);
          }
        } catch (err: any) {
          vscode.window.showErrorMessage(`Edit message failed: ${err.message}`);
        }
      }
      return true;
    }

    case 'dropCommit': {
      const { hash } = payload || {};
      try {
        const headHash = await headOf(gitService);
        if (headHash === hash) {
          // --keep: like --hard, but refuses to throw away local changes
          await gitService.exec(['reset', '--keep', 'HEAD~1']);
          taskManager.notifyInfo(`Dropped commit ${hash.slice(0, 8)}`);
          host.loadInitialData();
        } else {
          vscode.window.showInformationMessage(`Use Interactive Rebase to drop older commit ${hash.slice(0, 8)}`);
          await rebaseIncluding(gitService, hash);
        }
      } catch (err: any) {
        vscode.window.showErrorMessage(`Drop commit failed: ${err.message}`);
      }
      return true;
    }

    case 'showRepoAtRevision': {
      const { hash } = payload || {};
      try {
        const files = await gitService.getCommitFiles(hash);
        if (files.length === 0) {
          vscode.window.showInformationMessage(`No files changed in ${hash.slice(0, 8)}.`);
          return true;
        }
        const items = files.map(f => ({
          label: `${f.status} ${f.path}`,
          description: f.oldPath ? `from ${f.oldPath}` : '',
          path: f.path,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: `Files changed in commit ${hash.slice(0, 8)}`,
        });
        if (picked) {
          const uri = GitContentProvider.makeUri(hash, picked.path);
          await vscode.commands.executeCommand('vscode.open', uri);
        }
      } catch (err: any) {
        vscode.window.showErrorMessage(`Show revision failed: ${err.message}`);
      }
      return true;
    }

    case 'openInBrowser': {
      const { hash } = payload || {};
      try {
        const remoteUrl = await gitService.getRemoteUrl();
        if (!remoteUrl) {
          vscode.window.showWarningMessage('No remote URL found for this repository.');
          return true;
        }
        let httpUrl = remoteUrl
          .replace(/^ssh:\/\/git@([^/:]+)(?::\d+)?\//, 'https://$1/')
          .replace(/^git@([^:]+):/, 'https://$1/')
          .replace(/^https?:\/\/[^@]+@/, 'https://')
          .replace(/\.git$/, '');
        if (httpUrl.includes('gitlab.com') || httpUrl.includes('gitlab')) {
          httpUrl = `${httpUrl}/-/commit/${hash}`;
        } else {
          httpUrl = `${httpUrl}/commit/${hash}`;
        }
        await vscode.env.openExternal(vscode.Uri.parse(httpUrl));
      } catch (err: any) {
        vscode.window.showErrorMessage(`Open in browser failed: ${err.message}`);
      }
      return true;
    }

    default:
      return false;
  }
}
