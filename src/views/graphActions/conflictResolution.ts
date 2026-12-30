import * as vscode from 'vscode';
import { GitService } from '../../git/gitService';
import { operationInProgress } from '../../git/gitProcess';
import { authProblem } from '../../git/remoteAuth';
import { taskManager } from '../../services/taskManager';

import {
  type SmartActionLabel,
  isDirtyTreeConflict,
  isThreeWayConflict,
  extractOverwrittenFiles,
  makeStashName,
  detectInProgressOperation,
  isIndexLockError,
  isBranchAlreadyExistsError,
} from '../../git/conflictUtils';

export {
  type SmartActionLabel,
  isDirtyTreeConflict,
  isThreeWayConflict,
  extractOverwrittenFiles,
  makeStashName,
  detectInProgressOperation,
  isIndexLockError,
  isBranchAlreadyExistsError,
};

/** Continues a stopped rebase, cherry-pick or revert and tells the user where it stands. */
export async function continueOperation(gitService: GitService): Promise<void> {
  try {
    const { operation, success, error } = await gitService.continueOperation();
    const name = operation === 'cherry-pick' ? 'Cherry-pick' : operation === 'revert' ? 'Revert' : 'Rebase';
    if (success) {
      vscode.window.showInformationMessage(`${name} completed successfully.`);
    } else if (error === 'conflict') {
      vscode.window.showWarningMessage(`${name} has conflicts to resolve before it can continue.`);
      await vscode.commands.executeCommand('jetgit.resolveConflicts');
    } else if (error === 'stopped') {
      showRebaseStopped(gitService);
    } else {
      vscode.window.showErrorMessage(`Continue failed: ${error}`);
    }
  } catch (err: any) {
    vscode.window.showErrorMessage(`Continue failed: ${err?.message || err}`);
  }
  vscode.commands.executeCommand('jetgit.refreshGraph');
}

export function showRebaseStopped(gitService: GitService): void {
  vscode.window.showInformationMessage(
    'Rebase stopped at a commit to edit. Change and stage what you need, then continue.',
    'Continue Rebase',
  ).then(choice => {
    if (choice === 'Continue Rebase') return continueOperation(gitService);
  });
}

class HandledTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandledTaskError';
  }
}

export async function withSmartStashOnConflict(
  gitService: GitService,
  actionLabel: SmartActionLabel,
  targetRef: string,
  runAction: () => Promise<void>,
  onSuccess: () => void
): Promise<boolean> {
  const wasInProgress = operationInProgress(gitService.getCwd()) !== null;
  try {
    await runAction();
    onSuccess();
    return true;
  } catch (err: any) {
    const rawError = `${err?.message || ''}\n${err?.stdout || ''}\n${err?.stderr || ''}`.trim() || String(err);
    // Nothing was changed yet: the caller asks the user to log in
    if (authProblem(rawError)) throw err;
    const conflictInfo = await gitService.getConflictInfo().catch(() => null);
    const hasActiveConflicts = Boolean(conflictInfo && conflictInfo.hasConflicts && conflictInfo.conflicts.length > 0);

    // Git gives the same hints when this action itself stops at a conflict
    const inProgress = wasInProgress ? detectInProgressOperation(rawError) : null;
    if (inProgress) {
      const choice = await vscode.window.showErrorMessage(
        `Cannot ${actionLabel.toLowerCase()}: A ${inProgress.title} operation is currently in progress.`,
        { modal: true },
        'Resolve Conflicts',
        `Abort ${inProgress.title}`
      );
      if (choice === 'Resolve Conflicts') {
        vscode.commands.executeCommand('jetgit.refreshCommit');
        await vscode.commands.executeCommand('jetgit.resolveConflicts');
      } else if (choice === `Abort ${inProgress.title}`) {
        try {
          await gitService.abortOperation(inProgress.type);
          taskManager.notifyInfo(`Aborted ${inProgress.title} successfully.`);
          onSuccess();
        } catch (abortErr: any) {
          vscode.window.showErrorMessage(`Failed to abort ${inProgress.title}: ${abortErr.message}`);
        }
      }
      return false;
    }

    if (isIndexLockError(rawError)) {
      const choice = await vscode.window.showErrorMessage(
        `Git index is locked by another process (.git/index.lock). Would you like to remove the lock and retry?`,
        'Unlock & Retry'
      );
      if (choice === 'Unlock & Retry') {
        const unlocked = await gitService.removeIndexLock();
        if (unlocked) {
          taskManager.notifyInfo('Removed .git/index.lock. Retrying action...');
          return withSmartStashOnConflict(gitService, actionLabel, targetRef, runAction, onSuccess);
        } else {
          vscode.window.showErrorMessage('Could not remove .git/index.lock. Please check if another Git process is still active.');
        }
      }
      return false;
    }

    const branchExists = isBranchAlreadyExistsError(rawError);
    if (branchExists) {
      const choice = await vscode.window.showErrorMessage(
        `A branch named '${branchExists}' already exists.`,
        `Switch to '${branchExists}'`
      );
      if (choice === `Switch to '${branchExists}'`) {
        await handleCheckoutWithConflictResolution(gitService, branchExists, onSuccess);
      }
      return false;
    }

    const isConflict = isDirtyTreeConflict(rawError);
    const is3WayConflict = isThreeWayConflict(rawError, hasActiveConflicts);

    let pastAction = `${actionLabel.toLowerCase()} '${targetRef}'`;
    if (actionLabel === 'Checkout') {
      pastAction = `switching to '${targetRef}'`;
    } else if (actionLabel === 'Update') {
      pastAction = `updating '${targetRef}'`;
    } else if (actionLabel === 'Merge') {
      pastAction = `merging '${targetRef}' into current branch`;
    } else if (actionLabel === 'Rebase') {
      pastAction = `rebasing onto '${targetRef}'`;
    } else if (actionLabel === 'Cherry-Pick') {
      pastAction = `cherry-picking commit '${(targetRef || '').slice(0, 8)}'`;
    } else if (actionLabel === 'Revert') {
      pastAction = `reverting commit '${(targetRef || '').slice(0, 8)}'`;
    }

    if (!isConflict) {
      if (is3WayConflict && (actionLabel === 'Merge' || actionLabel === 'Rebase' || actionLabel === 'Cherry-Pick' || actionLabel === 'Revert')) {
        vscode.commands.executeCommand('jetgit.refreshCommit');
        await vscode.commands.executeCommand('jetgit.resolveConflicts');
        onSuccess();
        return false;
      }
      const detailErr = (err?.stderr || err?.stdout || err?.message || rawError).trim();
      if (is3WayConflict) {
        const choice = await vscode.window.showErrorMessage(
          `${actionLabel} resulted in conflicts: ${detailErr}`,
          'Resolve Conflicts'
        );
        if (choice === 'Resolve Conflicts') {
          vscode.commands.executeCommand('jetgit.refreshCommit');
          await vscode.commands.executeCommand('jetgit.resolveConflicts');
        }
        return false;
      }
      vscode.window.showErrorMessage(`${actionLabel} failed: ${detailErr}`);
      return false;
    }

    const isUntracked = /The following untracked working tree files would be overwritten/i.test(rawError);
    const overwrittenFiles = extractOverwrittenFiles(rawError);
    let filesText = '';
    if (overwrittenFiles.length > 0) {
      filesText = '\n\nConflicting files:\n' + overwrittenFiles.map(f => `• ${f}`).join('\n');
    }

    const smartLabel = `Smart ${actionLabel}`;
    const stashLabel = `Stash & ${actionLabel}`;
    const message = `${actionLabel} Failed: Your local changes would be overwritten by ${pastAction}.${filesText}\n\nJetGit can stash your changes, perform the ${actionLabel.toLowerCase()}, and optionally re-apply them.`;

    const choice = await vscode.window.showWarningMessage(
      message,
      { modal: true },
      smartLabel,
      stashLabel
    );

    if (!choice) return false;

    const stashName = makeStashName(actionLabel, targetRef);
    const stashArgs = isUntracked
      ? ['stash', 'push', '-u', '-m', stashName]
      : ['stash', 'push', '-m', stashName];

    let stashed = false;
    try {
      const stashOut = await gitService.exec(stashArgs);
      if (!stashOut.includes('No local changes to save')) {
        stashed = true;
      }
    } catch (stashErr: any) {
      const stashDetails = `${stashErr?.stdout || ''}\n${stashErr?.stderr || ''}\n${stashErr?.message || ''}`;
      if (stashDetails.includes('Saved working directory and index state')) {
        stashed = true;
      } else {
        const cleanErr = stashDetails
          .split(/\r?\n/)
          .filter((line) => !line.includes('LF will be replaced by CRLF'))
          .join('\n')
          .trim() || stashErr.message;
        vscode.window.showErrorMessage(`Failed to stash changes: ${cleanErr}`);
        return false;
      }
    }

    try {
      await runAction();
    } catch (actionErr: any) {
      const actMsg = `${actionErr?.message || ''}\n${actionErr?.stdout || ''}\n${actionErr?.stderr || ''}`.trim() || String(actionErr);
      const conflictInfoPost = await gitService.getConflictInfo().catch(() => null);
      const is3Way =
        Boolean(conflictInfoPost && conflictInfoPost.hasConflicts && conflictInfoPost.conflicts.length > 0) ||
        actMsg.includes('CONFLICT') ||
        actMsg.includes('Automatic merge failed') ||
        actMsg.includes('fix conflicts') ||
        actMsg.includes('could not apply') ||
        actMsg.includes('could not revert') ||
        actMsg.includes('git rebase --continue');

      if (stashed && is3Way) {
        vscode.commands.executeCommand('jetgit.refreshCommit');
        await vscode.commands.executeCommand('jetgit.resolveConflicts');
        const warnChoice = await vscode.window.showWarningMessage(
          `${actionLabel} resulted in conflicts. Your local changes were safely saved to stash '${stashName}'. Resolve conflicts first, then apply your stash.`,
          'Resolve Conflicts'
        );
        if (warnChoice === 'Resolve Conflicts') {
          vscode.commands.executeCommand('jetgit.refreshCommit');
          await vscode.commands.executeCommand('jetgit.resolveConflicts');
        }
        onSuccess();
        return false;
      }

      if (stashed) {
        try {
          await gitService.exec(['stash', 'pop']);
        } catch {}
      }
      const detailErr = (actionErr?.stderr || actionErr?.stdout || actionErr?.message || actMsg).trim();
      vscode.window.showErrorMessage(`${actionLabel} failed: ${detailErr}`);
      return false;
    }

    if (choice === smartLabel && stashed) {
      try {
        await gitService.exec(['stash', 'pop']);
        taskManager.notifyInfo(`${smartLabel} completed: Restored your changes.`);
      } catch (popErr: any) {
        vscode.commands.executeCommand('jetgit.refreshCommit');
        await vscode.commands.executeCommand('jetgit.resolveConflicts');
        const warnChoice = await vscode.window.showWarningMessage(
          `${actionLabel} succeeded, but applying stashed changes resulted in merge conflicts. Please resolve them.`,
          'Resolve Conflicts',
          'Rollback Stash'
        );
        if (warnChoice === 'Resolve Conflicts') {
          vscode.commands.executeCommand('jetgit.refreshCommit');
          await vscode.commands.executeCommand('jetgit.resolveConflicts');
        } else if (warnChoice === 'Rollback Stash') {
          try {
            await gitService.exec(['reset', '--hard', 'HEAD']);
            taskManager.notifyInfo(`Rolled back working tree. Your changes remain safely stored in Stash.`);
            vscode.commands.executeCommand('jetgit.refreshCommit');
            onSuccess();
          } catch (rollbackErr: any) {
            vscode.window.showErrorMessage(`Rollback failed: ${rollbackErr.message}`);
          }
        }
      }
    } else if (choice === stashLabel && stashed) {
      taskManager.notifyInfo(`${actionLabel} succeeded. Your changes were safely saved to Stash.`);
    }

    onSuccess();
    return true;
  }
}

export async function handleCheckoutWithConflictResolution(
  gitService: GitService,
  ref: string,
  onSuccess: () => void,
  options?: {
    name?: string;
    force?: boolean;
    openCheckoutDialog?: (remoteRef: string, defaultName: string) => void;
  }
): Promise<void> {
  let isRemote = false;
  let remoteName = '';
  let localBranchName = options?.name || '';
  try {
    const remotes = await gitService.getRemotes();
    for (const r of remotes) {
      if (ref.startsWith(r + '/')) {
        isRemote = true;
        remoteName = r;
        if (!localBranchName) {
          localBranchName = ref.slice(r.length + 1);
        }
        break;
      }
    }
  } catch {}

  if (isRemote) {
    const verifyTarget = ref.startsWith('refs/') ? ref : `refs/remotes/${ref}`;
    const hasLocalRef = await gitService
      .exec(['rev-parse', '--verify', verifyTarget])
      .then(() => true)
      .catch(() => false);

    if (!hasLocalRef) {
      const remoteBranchPart = ref.slice(remoteName.length + 1);
      const action = await vscode.window.showWarningMessage(
        `Remote branch '${ref}' has not been fetched to your local repository yet.`,
        'Fetch & Checkout'
      );
      if (action === 'Fetch & Checkout') {
        let fetchSuccess = false;
        try {
          await taskManager.runTask(
            `Fetching '${ref}'...`,
            async (signal) => {
              await gitService.fetchSingleBranch(remoteName, remoteBranchPart, undefined, signal);
              fetchSuccess = true;
              return `Fetched '${ref}' successfully.`;
            },
            { cancellable: true }
          );
        } catch (err: any) {
          if (err?.name !== 'AbortError') {
            taskManager.notifyError(`Failed to fetch '${ref}'`, err.message);
          }
        }
        if (!fetchSuccess) {
          return;
        }
      } else {
        return;
      }
    }
  }

  const targetName = options?.name || localBranchName;
  const isForce = options?.force === true;

  if (isForce) {
    await withSmartStashOnConflict(
      gitService,
      'Checkout',
      ref,
      async () => {
        await gitService.checkout(ref, { name: targetName, force: true });
        taskManager.notifyInfo(`Checked out and overwritten '${targetName || ref}' to '${ref}'.`);
      },
      async () => {
        onSuccess();
        vscode.commands.executeCommand('jetgit.refreshBranches');
      }
    );
    return;
  }

  if (isRemote && localBranchName) {

    const branchCheck = (await gitService.exec(['branch', '--list', localBranchName]).catch(() => '')).trim();
    if (branchCheck) {
      if (options?.openCheckoutDialog) {
        options.openCheckoutDialog(ref, localBranchName);
        return;
      }

      const choice = await vscode.window.showWarningMessage(
        `Branch '${localBranchName}' already exists at local. Do you want to overwrite it with '${ref}'?`,
        { modal: true },
        'Overwrite Branch',
        'Checkout Existing'
      );
      if (choice === 'Overwrite Branch') {
        await withSmartStashOnConflict(
          gitService,
          'Checkout',
          ref,
          async () => {
            await gitService.checkout(ref, { name: localBranchName, force: true });
            taskManager.notifyInfo(`Checked out and overwritten '${localBranchName}' to '${ref}'.`);
          },
          async () => {
            onSuccess();
            vscode.commands.executeCommand('jetgit.refreshBranches');
          }
        );
        return;
      }
      if (choice === 'Checkout Existing') {
        await withSmartStashOnConflict(
          gitService,
          'Checkout',
          localBranchName,
          async () => {
            await gitService.checkout(localBranchName);
            taskManager.notifyInfo(`Checked out '${localBranchName}'.`);
          },
          async () => {
            onSuccess();
            vscode.commands.executeCommand('jetgit.refreshBranches');
          }
        );
        return;
      }
      return;
    }
  }

  await withSmartStashOnConflict(
    gitService,
    'Checkout',
    ref,
    async () => {
      await gitService.checkout(ref, { name: targetName, force: false });
      taskManager.notifyInfo(`Checked out ${targetName || ref}`);
    },
    async () => {
      onSuccess();
      vscode.commands.executeCommand('jetgit.refreshBranches');
    }
  );
}

export async function handleMergeWithConflictResolution(
  gitService: GitService,
  ref: string,
  onSuccess: () => void,
  options?: { noFastForward?: boolean }
): Promise<void> {
  const config = vscode.workspace.getConfiguration('jetgit');
  const fallbackConfig = vscode.workspace.getConfiguration('intellijGit');
  const alwaysNoFf = config.get<boolean>('merge.noFastForward') ?? fallbackConfig.get<boolean>('merge.noFastForward', false);
  const noFf = options?.noFastForward ?? alwaysNoFf;

  const currentBranch = await gitService.getCurrentBranch().catch(() => '');
  const targetLabel = currentBranch || 'current branch';

  await withSmartStashOnConflict(
    gitService,
    'Merge',
    ref,
    async () => {
      await gitService.merge(ref, { noFastForward: noFf });
      taskManager.notifyInfo(`Merged '${ref}' into ${targetLabel}.`);

      const branches = await gitService.getBranches().catch(() => []);
      const localBranch = branches.find(b => !b.remote && b.name === ref);
      if (localBranch && localBranch.name !== currentBranch) {
        const deleteAction = `Delete ${ref}`;
        vscode.window.showInformationMessage(
          `Merged ${ref} to ${targetLabel}`,
          deleteAction
        ).then(async (choice) => {
          if (choice === deleteAction) {
            try {
              await gitService.deleteBranch(ref);
              taskManager.notifyInfo(`Deleted branch '${ref}'`);
              vscode.window.showInformationMessage(`Deleted branch '${ref}'`);
              onSuccess();
              vscode.commands.executeCommand('jetgit.refreshBranches');
            } catch (err: any) {
              if (err.message && (err.message.includes('not fully merged') || err.message.includes('not merged'))) {
                const forceChoice = await vscode.window.showWarningMessage(
                  `Branch '${ref}' is not fully merged. Do you want to force delete it?`,
                  { modal: true },
                  'Force Delete'
                );
                if (forceChoice === 'Force Delete') {
                  await gitService.deleteBranch(ref, true);
                  taskManager.notifyInfo(`Force deleted branch '${ref}'`);
                  vscode.window.showInformationMessage(`Force deleted branch '${ref}'`);
                  onSuccess();
                  vscode.commands.executeCommand('jetgit.refreshBranches');
                }
              } else {
                vscode.window.showErrorMessage(`Delete failed: ${err.message}`);
              }
            }
          }
        });
      } else {
        vscode.window.showInformationMessage(`Merged ${ref} to ${targetLabel}`);
      }
    },
    onSuccess
  );
}

export async function handleRebaseWithConflictResolution(
  gitService: GitService,
  ref: string,
  onSuccess: () => void
): Promise<void> {
  await withSmartStashOnConflict(
    gitService,
    'Rebase',
    ref,
    async () => {
      await gitService.rebase(ref);
      taskManager.notifyInfo(`Rebased current branch onto ${ref}.`);
    },
    onSuccess
  );
}

export async function handleCheckoutAndRebaseWithConflictResolution(
  gitService: GitService,
  branch: string,
  onto: string,
  onSuccess: () => void
): Promise<void> {
  await withSmartStashOnConflict(
    gitService,
    'Rebase',
    onto,
    async () => {
      await gitService.checkoutAndRebase(branch, onto);
      taskManager.notifyInfo(`Rebased ${branch} onto ${onto}`);
    },
    onSuccess
  );
}

export async function handleCherryPickWithConflictResolution(
  gitService: GitService,
  hash: string,
  onSuccess: () => void
): Promise<void> {
  await withSmartStashOnConflict(
    gitService,
    'Cherry-Pick',
    hash,
    async () => {
      await gitService.cherryPick(hash);
      taskManager.notifyInfo(`Cherry-picked ${hash.slice(0, 8)} successfully.`);
    },
    onSuccess
  );
}

export async function handleRevertWithConflictResolution(
  gitService: GitService,
  hash: string,
  onSuccess: () => void
): Promise<void> {
  await withSmartStashOnConflict(
    gitService,
    'Revert',
    hash,
    async () => {
      await gitService.revertCommit(hash);
      taskManager.notifyInfo(`Reverted commit ${hash.slice(0, 8)}.`);
    },
    onSuccess
  );
}

export async function handlePullWithConflictResolution(
  gitService: GitService,
  branch: string,
  onSuccess: () => void,
  needsSignIn: (err: any) => Promise<boolean> = async () => false
): Promise<void> {
  try {
    await taskManager.runTask(
      `Updating '${branch}'...`,
      async (signal) => {
        let resultMsg = '';
        const succeeded = await withSmartStashOnConflict(
          gitService,
          'Update',
          branch,
          async () => {
            const out = await gitService.pull(branch, signal);
            resultMsg = out ? `Updated ${branch}: ${out}` : `Updated ${branch}: Already up to date.`;
          },
          onSuccess
        );
        if (!succeeded) {
          throw new HandledTaskError(`Failed to update '${branch}'.`);
        }
        return resultMsg || `Updated '${branch}' successfully.`;
      },
      { cancellable: true }
    );
  } catch (err: any) {
    if (err?.name !== 'AbortError' && err?.name !== 'HandledTaskError' && !(await needsSignIn(err))) {
      taskManager.notifyError(`Failed to update '${branch}'`, err.message);
    }
  }
}

export async function handlePullIntoWithMode(
  gitService: GitService,
  sourceBranch: string,
  mode: 'rebase' | 'merge',
  onSuccess: () => void,
  needsSignIn: (err: any) => Promise<boolean> = async () => false
): Promise<void> {
  const modeLabel = mode === 'rebase' ? 'Rebase' : 'Merge';
  try {
    await taskManager.runTask(
      `Pulling '${sourceBranch}' using ${modeLabel}...`,
      async (signal) => {
        const currentBranch = await gitService.getCurrentBranch();
        const remotes = await gitService.getRemotes();
        let matchedRemote: string | undefined;
        let remoteBranchName = sourceBranch;
        for (const r of remotes) {
          if (sourceBranch.startsWith(`${r}/`)) {
            matchedRemote = r;
            remoteBranchName = sourceBranch.slice(r.length + 1);
            break;
          }
        }

        let resultMsg = '';
        const succeeded = await withSmartStashOnConflict(
          gitService,
          mode === 'rebase' ? 'Rebase' : 'Merge',
          sourceBranch,
          async () => {
            if (matchedRemote) {
              const args = ['pull', mode === 'rebase' ? '--rebase' : '--no-rebase', matchedRemote, remoteBranchName];
              const out = await gitService.exec(args, 10 * 1024 * 1024, 1, 90000, signal);
              resultMsg = out?.trim()
                ? `Pulled '${sourceBranch}' into '${currentBranch}' using ${modeLabel}: ${out.trim()}`
                : `Pulled '${sourceBranch}' into '${currentBranch}' using ${modeLabel}.`;
            } else if (mode === 'rebase') {
              await gitService.exec(['rebase', sourceBranch], 10 * 1024 * 1024, 1, 90000, signal);
              resultMsg = `Rebased '${currentBranch}' onto '${sourceBranch}'.`;
            } else {
              await gitService.merge(sourceBranch);
              resultMsg = `Merged '${sourceBranch}' into '${currentBranch}'.`;
            }
          },
          onSuccess
        );
        if (!succeeded) {
          throw new HandledTaskError(`Pull using ${modeLabel} failed.`);
        }
        return resultMsg || `Pulled '${sourceBranch}' using ${modeLabel} successfully.`;
      },
      { cancellable: true }
    );
  } catch (err: any) {
    if (err?.name !== 'AbortError' && err?.name !== 'HandledTaskError' && !(await needsSignIn(err))) {
      taskManager.notifyError(`Pull using ${modeLabel} failed`, err.message);
    }
  }
}
