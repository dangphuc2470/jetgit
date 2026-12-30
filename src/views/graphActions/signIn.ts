import * as vscode from 'vscode';
import { GitService } from '../../git/gitService';
import { authProblem, forgetSession, httpOrigin, loginUrl, withoutPassword } from '../../git/remoteAuth';
import { gitErrorText } from '../../git/gitProcess';
import { taskManager } from '../../services/taskManager';
import type { AuthDialogInfo, AuthRemote } from '../../shared/protocol';

type Poster = { postMessage(message: any): unknown };
type Retry = () => unknown;

/** What to run again once the user has signed in, for each webview showing the dialog. */
const retries = new WeakMap<object, Retry>();

/** The sign-in each webview is waiting for; a cancelled or replaced one must not save or push anything. */
const attempts = new WeakMap<object, object>();

/** What VS Code's own GitHub extension asks for, so the user is not asked for a second approval. */
const GITHUB_SCOPES = ['repo', 'workflow', 'user:email', 'read:user'];

/** The user closed the dialog, maybe while the browser was still open. */
export function cancelSignIn(webview: Poster | undefined): void {
  if (!webview) return;
  retries.delete(webview);
  attempts.delete(webview);
}

async function show(gitService: GitService, webview: Poster, info: Omit<AuthDialogInfo, 'defaultUsername'>, retry?: Retry) {
  const defaultUsername = (await gitService.exec(['config', 'user.name']).catch(() => '')).trim();
  // Also forgets the action of an earlier dialog that was cancelled
  cancelSignIn(webview);
  if (retry) retries.set(webview, retry);
  webview.postMessage({ type: 'showAuthDialog', payload: { ...info, defaultUsername } });
}

/** The remote the current branch works with. */
async function currentRemote(gitService: GitService): Promise<string> {
  try {
    return (await gitService.getPushTarget(await gitService.getCurrentBranch())).remote;
  } catch {
    return '';
  }
}

async function describe(gitService: GitService, remote: string): Promise<AuthRemote> {
  const url = await gitService.getRemoteUrl(remote);
  return { remote, url: withoutPassword(url), host: httpOrigin(url) ? new URL(url).host : remote };
}

/**
 * Opens the sign-in dialog when `err` says a remote wants a (different) login, and runs `retry`
 * after signing in. Returns false for any other failure: the caller reports it.
 */
export async function askToSignIn(
  gitService: GitService, webview: Poster | undefined, err: any, retry?: Retry, remote?: string,
): Promise<boolean> {
  const text = gitErrorText(err);
  const problem = authProblem(text);
  if (!problem || !webview) return false;

  // Git names the address that turned it away, so the remote does not have to be guessed
  const address = text.match(/'(https?:\/\/[^']+)'/)?.[1] ?? '';
  const named = httpOrigin(address);
  const names = await gitService.getRemotes();
  const expected = remote || await currentRemote(gitService);
  const candidates = await Promise.all(names.map(async name => ({ name, url: await gitService.getRemoteUrl(name) })));
  const same = (url: string) => loginUrl(url)?.replace(/\/$/, '') === loginUrl(address)?.replace(/\/$/, '');
  const rank = (c: { name: string; url: string }) => (address && same(c.url) ? 0 : c.name === expected ? 1 : 2);
  candidates.sort((a, b) => rank(a) - rank(b));
  for (const { name, url } of candidates) {
    const origin = httpOrigin(url);
    if (!origin || (named && named !== origin)) continue;
    forgetSession(gitService.getCwd(), loginUrl(url)!);
    await show(gitService, webview, {
      ...await describe(gitService, name),
      problem,
      detail: problem === 'denied' ? text.match(/^remote: (.*\S)/m)?.[1] : undefined,
    }, retry);
    return true;
  }
  return false; // SSH and local remotes do not sign in with a token
}

/** Opens the dialog from the menu, starting at the remote of the current branch. */
export async function openSignIn(gitService: GitService, webview: Poster | undefined, remote?: string): Promise<void> {
  if (!webview) return;
  const names = await gitService.getRemotes();
  const wanted = remote || await currentRemote(gitService);
  const all = await Promise.all(names.map(async name => {
    const info = await describe(gitService, name);
    return { ...info, isHttp: Boolean(httpOrigin(info.url)), saved: await gitService.savedLogin(name) };
  }));
  const remotes = all.filter(r => r.isHttp).map(({ isHttp, ...r }) => r);
  if (remotes.length === 0) {
    vscode.window.showInformationMessage(
      names.length === 0 ? 'This repository has no remote to log in to.' : 'The remotes here use SSH keys, so there is no token to enter.',
    );
    return;
  }
  const first = remotes.find(r => r.remote === wanted) ?? remotes[0];
  await show(gitService, webview, { ...first, remotes });
}

/** Handles the dialog's Log In button. */
export async function signIn(gitService: GitService, webview: Poster | undefined, payload: any, onSuccess: () => unknown): Promise<void> {
  const { remote, url, authType, username, token, password, remember, switchAccount } = payload || {};
  const attempt = {};
  if (webview) attempts.set(webview, attempt);
  const cancelled = () => Boolean(webview) && attempts.get(webview!) !== attempt;
  try {
    const targetUrl = url || await gitService.getRemoteUrl(remote);
    if (!targetUrl) throw new Error(`Could not find URL for remote '${remote}'`);
    const logIn = (user: string, secret: string) =>
      gitService.fetchWithCredentials(remote, targetUrl, user, secret, Boolean(remember));
    let saved: boolean;
    if (authType === 'github') {
      const inBrowser = async (options: vscode.AuthenticationGetSessionOptions) => {
        // The token opens the whole account: it must not go to any other server
        for (const address of [targetUrl, await gitService.getRemoteUrl(remote)]) {
          if (httpOrigin(address) !== 'https://github.com') throw new Error('This remote is not on github.com.');
        }
        const session = await vscode.authentication.getSession('github', GITHUB_SCOPES, options);
        if (!session) throw new Error('GitHub sign-in did not finish.');
        return cancelled() ? undefined : logIn(session.account.label, session.accessToken);
      };
      const result = await inBrowser({ createIfNone: true, clearSessionPreference: Boolean(switchAccount) }).catch(err => {
        if (cancelled() || authProblem(gitErrorText(err)) !== 'refused') throw err;
        return inBrowser({ forceNewSession: true }); // the editor remembered a sign-in that was revoked
      });
      if (result === undefined) return;
      saved = result;
    } else {
      const secret = authType === 'token' ? token : password;
      if (!secret) throw new Error('Access token or password cannot be empty');
      saved = await logIn(username, secret);
    }
    if (remember && !saved) {
      vscode.window.showWarningMessage(
        'Signed in until this window closes. The token was not saved: git has no credential helper here. Set credential.helper to keep it.',
      );
    }
  } catch (err: any) {
    if (cancelled()) return;
    const error = authProblem(gitErrorText(err))
      ? 'The remote did not accept this login. Check the user name, the token and its permissions.'
      : err.message || 'Authentication failed';
    webview?.postMessage({ type: 'authError', payload: { remote, error } });
    return;
  }
  const retry = webview && retries.get(webview);
  if (webview) retries.delete(webview);
  webview?.postMessage({ type: 'authSuccess', payload: { remote, retrying: Boolean(retry) } });
  taskManager.notifyInfo(`Authenticated and fetched '${remote}' successfully.`);
  onSuccess();
  await retry?.();
}
