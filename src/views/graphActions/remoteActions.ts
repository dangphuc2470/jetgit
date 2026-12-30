import * as vscode from 'vscode';
import { GraphActionHost } from './types';
import {
  handlePullWithConflictResolution,
  handlePullIntoWithMode,
  withSmartStashOnConflict,
} from './conflictResolution';
import { isPushRejectedError } from '../../git/conflictUtils';
import { taskManager } from '../../services/taskManager';
import { askToSignIn, cancelSignIn, openSignIn, signIn } from './signIn';

export async function handleRemoteAction(
  type: string,
  payload: any,
  host: GraphActionHost
): Promise<boolean> {
  const { gitService } = host;
  /** Lets the user log in and does the same action again; false when the login was not the problem. */
  const needsSignIn = (err: any, remote?: string) =>
    askToSignIn(gitService, host.view?.webview, err, () => handleRemoteAction(type, payload, host), remote);

  switch (type) {
    case 'pull': {
      const branch = payload as string;
      await handlePullWithConflictResolution(gitService, branch, () => host.loadInitialData(), needsSignIn);
      return true;
    }

    case 'pullIntoUsingRebase': {
      const { branch } = (payload || {}) as { branch?: string };
      if (!branch) return true;
      await handlePullIntoWithMode(gitService, branch, 'rebase', () => host.loadInitialData(), needsSignIn);
      return true;
    }

    case 'pullIntoUsingMerge': {
      const { branch } = (payload || {}) as { branch?: string };
      if (!branch) return true;
      await handlePullIntoWithMode(gitService, branch, 'merge', () => host.loadInitialData(), needsSignIn);
      return true;
    }

    case 'fetchAll': {
      try {
        await taskManager.runTask(
          'Fetching remotes...',
          async (signal, updateDetail) => {
            updateDetail('Checking connectivity...');
            const result = await gitService.smartFetchAll(
              (remote) => {
                updateDetail(`Fetched '${remote}' successfully.`);
                host.loadInitialData();
              },
              (status) => {
                updateDetail(status);
              },
              signal
            );

            if (result.needsAuth && result.needsAuth.length > 0) {
              const { remote, error } = result.needsAuth[0];
              await askToSignIn(gitService, host.view?.webview, error, undefined, remote);
            }

            if (result.successful.length > 0) {
              if (result.failed.length > 0 || result.skipped.length > 0) {
                const missed = [...result.failed, ...result.skipped];
                return `Finished fetching. (Skipped offline: ${missed.join(', ')})`;
              }
              return `Fetched all remotes successfully: ${result.successful.join(', ')}.`;
            } else if (result.failed.length > 0 || result.skipped.length > 0) {
              return `Could not reach remotes: ${[...result.failed, ...result.skipped].join(', ')}.`;
            }
            return 'No remotes configured.';
          },
          { cancellable: true }
        );
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          taskManager.notifyError('Fetch all failed', err.message);
        }
      } finally {
        host.loadInitialData();
      }
      return true;
    }

    case 'fetchRemote': {
      const { remote, depth } = (payload || {}) as { remote?: string; depth?: number };
      if (!remote) return true;
      try {
        await taskManager.runTask(
          `Fetching '${remote}'${depth ? ` (--depth=${depth})` : ''}...`,
          async (signal) => {
            const args = ['fetch'];
            if (depth && depth > 0) {
              args.push(`--depth=${depth}`);
            }
            args.push(remote, '--prune');
            await gitService.exec(args, 10 * 1024 * 1024, 1, 90000, signal);
            return `Fetched remote '${remote}'${depth ? ` (depth ${depth})` : ''} successfully.`;
          },
          { cancellable: true }
        );
      } catch (err: any) {
        if (err?.name !== 'AbortError' && !(await needsSignIn(err, remote))) {
          taskManager.notifyError(`Failed to fetch '${remote}'`, err.message);
        }
      } finally {
        host.loadInitialData();
      }
      return true;
    }

    case 'fetchSingleBranch': {
      const { branch, depth } = (payload || {}) as { branch?: string; depth?: number };
      if (!branch) return true;
      const slashIdx = branch.indexOf('/');
      if (slashIdx === -1) return true;
      const remoteName = branch.slice(0, slashIdx);
      const branchName = branch.slice(slashIdx + 1);
      try {
        await taskManager.runTask(
          `Fetching '${branch}'${depth ? ` (--depth=${depth})` : ''}...`,
          async (signal) => {
            await gitService.fetchSingleBranch(remoteName, branchName, depth, signal);
            return `Fetched branch '${branch}'${depth ? ` (depth ${depth})` : ''} successfully.`;
          },
          { cancellable: true }
        );
      } catch (err: any) {
        if (err?.name !== 'AbortError' && !(await needsSignIn(err, remoteName))) {
          taskManager.notifyError(`Failed to fetch branch '${branch}'`, err.message);
        }
      } finally {
        host.loadInitialData();
      }
      return true;
    }

    case 'openAuthDialog': {
      const { remote } = (payload || {}) as { remote?: string };
      await openSignIn(gitService, host.view?.webview, remote);
      return true;
    }

    case 'cancelSignIn': {
      cancelSignIn(host.view?.webview);
      return true;
    }

    case 'saveGitCredentials': {
      await signIn(gitService, host.view?.webview, payload, () => host.loadInitialData());
      return true;
    }

    case 'push':
    case 'openPushDialog': {
      const branch = payload as string;
      await host.openPushDialog(branch);
      return true;
    }

    case 'executePush': {
      const { branch, targetBranch, force, setUpstream, remote, tags } = payload || {};
      try {
        await taskManager.runTask(
          `Pushing '${branch || 'branch'}' to '${remote || 'remote'}'...`,
          async (signal) => {
            await gitService.push(branch, force, setUpstream, remote, tags, targetBranch, signal);
            host.loadInitialData();
            vscode.commands.executeCommand('jetgit.refreshBranches');
            host.view?.webview.postMessage({ type: 'pushSuccess' });
            return `Pushed ${branch || 'branch'} successfully to ${remote || 'remote'}.`;
          },
          { cancellable: true }
        );
      } catch (err: any) {
        if (err?.name === 'AbortError') return true;
        if (await needsSignIn(err, remote)) return true;
        const rawErr = String(err?.message || err);
        if (isPushRejectedError(rawErr)) {
          host.view?.webview.postMessage({ type: 'pushError', payload: { error: err.message } });
          const currentBranch = branch || await gitService.getCurrentBranch().catch(() => '');
          const choice = await vscode.window.showErrorMessage(
            `Push rejected: Remote repository has newer changes that you do not have locally. Update your branch first.`,
            'Pull (Rebase)',
            'Pull (Merge)'
          );
          if (choice === 'Pull (Rebase)') {
            await taskManager.runTask(
              `Pulling changes with rebase...`,
              async (signal) => {
                const succeeded = await withSmartStashOnConflict(
                  gitService,
                  'Rebase',
                  currentBranch,
                  async () => {
                    await gitService.exec(['pull', '--rebase'], undefined, undefined, undefined, signal);
                  },
                  () => host.loadInitialData()
                );
                if (!succeeded) {
                  throw new Error(`Pull with rebase failed.`);
                }
                return `Pulled remote changes with rebase. You can now push your commits.`;
              },
              { cancellable: true }
            ).catch(() => {});
          } else if (choice === 'Pull (Merge)') {
            await taskManager.runTask(
              `Pulling changes with merge...`,
              async (signal) => {
                const succeeded = await withSmartStashOnConflict(
                  gitService,
                  'Merge',
                  currentBranch,
                  async () => {
                    await gitService.exec(['pull', '--no-rebase'], undefined, undefined, undefined, signal);
                  },
                  () => host.loadInitialData()
                );
                if (!succeeded) {
                  throw new Error(`Pull with merge failed.`);
                }
                return `Merged remote changes into local branch. You can now push your commits.`;
              },
              { cancellable: true }
            ).catch(() => {});
          }
          return true;
        }
        taskManager.notifyError('Push failed', err.message);
        host.view?.webview.postMessage({ type: 'pushError', payload: { error: err.message } });
      }
      return true;
    }

    case 'pushUpToHere': {
      const { hash } = payload || {};
      const shortHash = (hash || '').slice(0, 8);
      try {
        await taskManager.runTask(
          `Pushing up to ${shortHash}...`,
          async (signal) => {
            const currentBranch = await gitService.getCurrentBranch();
            const target = await gitService.getPushTarget(currentBranch);
            await gitService.exec(['push', target.remote, `${hash}:refs/heads/${target.branch}`], undefined, undefined, undefined, signal);
            host.loadInitialData();
            return `Pushed up to ${shortHash} on ${target.remote}/${target.branch}.`;
          },
          { cancellable: true }
        );
      } catch (err: any) {
        if (err?.name !== 'AbortError' && !(await needsSignIn(err))) {
          taskManager.notifyError('Push failed', err.message);
        }
      }
      return true;
    }

    case 'editRemote': {
      const { remote } = (payload || {}) as { remote?: string };
      if (!remote) return true;
      try {
        const currentUrl = await gitService.getRemoteUrl(remote);
        const newName = await vscode.window.showInputBox({
          title: `Edit Remote '${remote}' (1/2: Name)`,
          prompt: 'Enter remote name',
          value: remote,
          validateInput: (val) => {
            if (!val.trim()) return 'Remote name cannot be empty';
            if (/\s/.test(val.trim())) return 'Remote name cannot contain spaces';
            return undefined;
          },
        });
        if (newName === undefined) return true;
        const trimmedName = newName.trim();

        const newUrl = await vscode.window.showInputBox({
          title: `Edit Remote '${trimmedName}' (2/2: URL)`,
          prompt: 'Enter remote URL',
          value: currentUrl || '',
          validateInput: (val) => (!val.trim() ? 'Remote URL cannot be empty' : undefined),
        });
        if (newUrl === undefined) return true;
        const trimmedUrl = newUrl.trim();

        let activeName = remote;
        if (trimmedName !== remote) {
          await gitService.exec(['remote', 'rename', remote, trimmedName]);
          activeName = trimmedName;
        }
        if (trimmedUrl !== (currentUrl || '').trim()) {
          await gitService.exec(['remote', 'set-url', activeName, trimmedUrl]);
        }
        vscode.window.showInformationMessage(`Updated remote '${activeName}'.`);
        host.loadInitialData();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Failed to edit remote '${remote}': ${err?.message || err}`);
      }
      return true;
    }

    case 'removeRemote': {
      const { remote } = (payload || {}) as { remote?: string };
      if (!remote) return true;
      const choice = await vscode.window.showWarningMessage(
        `Remove remote '${remote}'?`,
        { modal: true, detail: `This will remove '${remote}' and its remote-tracking branches from your local repository.` },
        'Remove'
      );
      if (choice !== 'Remove') return true;
      try {
        await gitService.exec(['remote', 'remove', remote]);
        vscode.window.showInformationMessage(`Removed remote '${remote}'.`);
        host.loadInitialData();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Failed to remove remote '${remote}': ${err?.message || err}`);
      }
      return true;
    }

    default:
      return false;
  }
}
