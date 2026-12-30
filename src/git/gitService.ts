import * as fs from 'fs';
import * as path from 'path';
import { LRUCache } from '../cache';
import { runGit, gitErrorText, findRepoRoot, gitDirOf, operationInProgress, type GitOperation, type RunGitOptions } from './gitProcess';
import { encodingOf, encodeText, parseNameStatus, type TextEncoding } from './gitParsers';
import { RebaseHandler } from './rebaseHandler';
import { authProblem, forgetSession, httpOrigin, keepForSession, loginUrl, sessionUser } from './remoteAuth';
import type { SavedLogin } from '../shared/protocol';

import {
  Commit,
  FileChange,
  BranchInfo,
  TagInfo,
  StatusEntry,
  ConflictInfo,
  PushInfo,
  SEP,
  LOG_FORMAT,
} from './gitTypes';

import * as conflictOps from './operations/conflictOperations';
import * as branchOps from './operations/branchOperations';
import * as stagingOps from './operations/stagingOperations';
import * as commitOps from './operations/commitOperations';

export {
  Commit,
  FileChange,
  BranchInfo,
  TagInfo,
  StatusEntry,
  ConflictInfo,
  PushInfo,
  SEP,
  LOG_FORMAT,
};

export class GitService {
  private commitCache = new LRUCache<string, Commit>(5000);
  private discoveredRemoteBranches = new Map<string, BranchInfo[]>();
  /** The folder that was opened; `cwd` is the top of the repository around it. */
  private openedDir: string;
  private cwd: string;

  constructor(workspaceRoot: string) {
    this.openedDir = workspaceRoot;
    this.cwd = findRepoRoot(workspaceRoot);
  }

  getCwd(): string {
    return this.cwd;
  }

  setCwd(newCwd: string): void {
    this.openedDir = newCwd;
    this.cwd = findRepoRoot(newCwd);
    this.commitCache.clear();
    this.discoveredRemoteBranches.clear();
  }

  async isGitRepo(): Promise<boolean> {
    try {
      await this.exec(['rev-parse', '--is-inside-work-tree']);
      return true;
    } catch {
      return false;
    }
  }

  async findSubRepos(): Promise<{ name: string; path: string }[]> {
    const results: { name: string; path: string }[] = [];
    const scanDir = (dir: string, depth: number) => {
      if (depth > 2) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
            const subPath = path.join(dir, entry.name);
            const subGit = path.join(subPath, '.git');
            if (fs.existsSync(subGit)) {
              const relName = path.relative(this.openedDir, subPath);
              results.push({ name: relName, path: subPath });
            } else {
              scanDir(subPath, depth + 1);
            }
          }
        }
      } catch {}
    };
    scanDir(this.openedDir, 1);
    return results;
  }

  async initRepo(): Promise<void> {
    await runGit(this.openedDir, ['init']);
    this.cwd = findRepoRoot(this.openedDir);
  }

  async exec(
    args: string[],
    maxBuffer?: number,
    retries = 5,
    timeout = 0,
    signal?: AbortSignal
  ): Promise<string> {
    return this.run(args, { maxBuffer, timeout, signal }, retries);
  }

  /** Like `exec`, with stdin and environment. Waits a little for another git command to finish. */
  async run(args: string[], options: RunGitOptions = {}, retries = 5): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      if (options.signal?.aborted) {
        const err = new Error('Git operation cancelled');
        err.name = 'AbortError';
        throw err;
      }
      try {
        return (await runGit(this.cwd, args, options)).toString('utf8');
      } catch (err: any) {
        if (err?.name === 'AbortError' || options.signal?.aborted) throw err;
        // The lock belongs to a running git command (a commit with a slow hook can hold it for
        // minutes). Never delete it here: that corrupts the commit being made.
        const isLocked = /Unable to create .*\.lock/.test(err?.stderr || '');
        if (!isLocked || attempt >= retries - 1) throw err;
        await new Promise(res => setTimeout(res, 200 * (attempt + 1)));
      }
    }
  }

  async execBuffer(args: string[], maxBuffer?: number): Promise<Buffer> {
    return runGit(this.cwd, args, { maxBuffer });
  }

  /** How to decode a file so that writing it back keeps every untouched byte. */
  async getTextEncoding(filePath: string): Promise<TextEncoding> {
    const blob = (rev: string) => this.execBuffer(['show', `${rev}:${filePath}`]).catch(() => null);
    const onDisk = fs.promises.readFile(path.resolve(this.cwd, filePath)).catch(() => null);
    return encodingOf(...await Promise.all([onDisk, blob('HEAD'), blob('')]));
  }

  /** Writes edited text to the working tree in the file's own encoding. */
  async writeWorkingFile(filePath: string, content: string): Promise<void> {
    const bytes = encodeText(content, await this.getTextEncoding(filePath));
    await fs.promises.writeFile(path.resolve(this.cwd, filePath), bytes);
  }

  async getRepoRoot(): Promise<string> {
    const out = await this.exec(['rev-parse', '--show-toplevel']);
    return out.trim();
  }

  async getGitDir(): Promise<string> {
    return gitDirOf(this.cwd);
  }

  async removeIndexLock(): Promise<boolean> {
    try {
      const gitDir = await this.getGitDir();
      const lockPath = path.join(gitDir, 'index.lock');
      if (fs.existsSync(lockPath)) {
        await fs.promises.unlink(lockPath);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async abortOperation(op: GitOperation): Promise<void> {
    await this.exec([op, '--abort']);
  }

  /**
   * Continues a rebase, cherry-pick or revert after its conflicts were resolved.
   * A merge is finished by committing instead.
   */
  async continueOperation(): Promise<{ operation: GitOperation | null; success: boolean; error?: string }> {
    const operation = operationInProgress(this.cwd);
    if (operation === 'rebase') {
      return { operation, ...await new RebaseHandler(this.cwd).continueRebase() };
    }
    if (operation !== 'cherry-pick' && operation !== 'revert') {
      return { operation, success: false, error: 'There is no rebase, cherry-pick or revert to continue.' };
    }
    const env = { GIT_EDITOR: 'true' };
    try {
      await this.run([operation, '--continue'], { env });
      return { operation, success: true };
    } catch (err: any) {
      // The resolution equals what is already there, so this commit has nothing left to add
      if (/is now empty|nothing to commit/i.test(`${err.stdout}${err.stderr}`)) {
        await this.run([operation, '--skip'], { env });
        return { operation, success: true };
      }
      const hasConflicts = (await this.getUnmergedFiles()).length > 0;
      return { operation, success: false, error: hasConflicts ? 'conflict' : err.stderr || err.message };
    }
  }

  async getCurrentUser(): Promise<{ name: string; email: string }> {
    let name = '';
    let email = '';
    try {
      name = (await this.exec(['config', 'user.name'])).trim();
    } catch {}
    try {
      email = (await this.exec(['config', 'user.email'])).trim();
    } catch {}
    return { name, email };
  }

  // --- Log & Commit Operations ---

  async getLog(options: {
    maxCount?: number;
    skip?: number;
    branch?: string;
    author?: string;
    after?: string;
    before?: string;
    path?: string;
    all?: boolean;
    query?: string;
    order?: 'date' | 'topo';
    firstParent?: boolean;
    noMerges?: boolean;
  } = {}): Promise<Commit[]> {
    return commitOps.getLog(this.asCommitContext(), options);
  }

  async getCommitFiles(hash: string): Promise<FileChange[]> {
    return commitOps.getCommitFiles(this.asCommitContext(), hash);
  }

  async getCommitBranches(hash: string): Promise<string[]> {
    return commitOps.getCommitBranches(this.asCommitContext(), hash);
  }

  async getAuthorRecentCommitMessages(count = 10): Promise<string[]> {
    return commitOps.getAuthorRecentCommitMessages(this.asCommitContext(), count);
  }

  async getRecentCommitMessages(count = 10): Promise<string[]> {
    try {
      const out = await this.exec(['log', `-n${count}`, '--pretty=%s']);
      return out.split('\n').map(s => s.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async commitFiles(message: string, filesToStage?: string[], amend = false): Promise<void> {
    return commitOps.commitFiles(this.asCommitContext(), message, filesToStage, amend);
  }

  /** Commits only these files and leaves everything else that is staged as it is. */
  async commitOnly(message: string, paths: string[]): Promise<void> {
    await this.stageFiles(paths);
    if (operationInProgress(this.cwd)) {
      // Git refuses to commit a selection of files in the middle of a merge
      await this.exec(['commit', '-m', message]);
      return;
    }
    const status = await this.getStatus();
    const renamedFrom = status.filter(s => s.x === 'R' && s.origPath && paths.includes(s.path)).map(s => s.origPath!);
    await this.run(
      ['--literal-pathspecs', 'commit', '-m', message, '--only', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { input: [...paths, ...renamedFrom].join('\0') },
    );
  }

  async showFileAtCommit(hash: string, filePath: string): Promise<string> {
    return this.exec(['show', `${hash}:${filePath}`]);
  }

  async diff(ref1: string, ref2: string): Promise<string> {
    return this.exec(['diff', ref1, ref2]);
  }

  async getLogRange(base: string, head = 'HEAD'): Promise<Commit[]> {
    // The order and selection `git rebase` itself uses
    const branch = base === '--root' ? head : `${base}..${head}`;
    return this.getLog({ all: false, branch, order: 'topo', noMerges: true });
  }

  // --- Branch & Remote Operations ---

  async getBranches(): Promise<BranchInfo[]> {
    const localAndRemote = await branchOps.getBranches(this.asBranchContext());
    const existingNames = new Set(localAndRemote.map(b => b.name));

    const merged = [...localAndRemote];
    for (const [_, branches] of this.discoveredRemoteBranches) {
      for (const b of branches) {
        if (!existingNames.has(b.name)) {
          existingNames.add(b.name);
          merged.push(b);
        }
      }
    }
    return merged;
  }

  async refreshRemoteBranchNames(): Promise<{ remote: string; count: number }[]> {
    const remotes = await this.getRemotes();
    if (!remotes || remotes.length === 0) return [];

    const results: { remote: string; count: number }[] = [];

    await Promise.allSettled(
      remotes.map(async (r) => {
        try {
          const check = await this.isRemoteReachable(r, 2500);
          if (!check.reachable) return;

          // ls-remote --heads is ultra-fast (1-2s) and only fetches ref names
          const out = await this.exec(['ls-remote', '--heads', r], 2 * 1024 * 1024, 1, 10000);
          const list: BranchInfo[] = [];
          for (const line of out.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const [hash, ref] = trimmed.split(/\s+/);
            if (!ref || !ref.startsWith('refs/heads/')) continue;
            const branchName = ref.replace(/^refs\/heads\//, '');
            list.push({
              name: `${r}/${branchName}`,
              current: false,
              remote: r,
              hash: hash || '',
            });
          }
          this.discoveredRemoteBranches.set(r, list);
          results.push({ remote: r, count: list.length });
        } catch {}
      })
    );

    return results;
  }

  async fetchSingleBranch(remote: string, branchName: string, depth?: number, signal?: AbortSignal): Promise<string> {
    const args = ['fetch'];
    if (depth && depth > 0) {
      args.push(`--depth=${depth}`);
    }
    args.push(remote, `+refs/heads/${branchName}:refs/remotes/${remote}/${branchName}`);
    return this.exec(args, 100 * 1024 * 1024, 1, 900000, signal);
  }

  /**
   * Fetches with a user name and token, and optionally hands them to git's credential helper
   * (keychain, credential manager). They never go into the config or a command line.
   * Returns whether they were saved; if not, they work until the window closes.
   */
  async fetchWithCredentials(
    remote: string, remoteUrl: string, username: string | undefined, secret: string, remember: boolean,
  ): Promise<boolean> {
    if (!/^https?:\/\//.test(remoteUrl)) {
      await this.run(['fetch', remote, '--prune']);
      return false;
    }
    const url = new URL(remoteUrl);
    const user = username || decodeURIComponent(url.username) || 'oauth2';
    // Earlier versions stored the token in the URL, where it would win over the new one
    const storedUrl = await this.getRemoteUrl(remote);
    const hadSecret = /^https?:\/\/[^/@]*:[^/@]*@/.test(storedUrl);
    if (hadSecret) {
      const clean = new URL(storedUrl);
      clean.username = '';
      clean.password = '';
      await this.exec(['remote', 'set-url', remote, clean.toString()]);
    }
    const env = { JETGIT_USER: user, JETGIT_SECRET: secret };
    const useThisLogin = [
      '-c', 'http.timeout=15',
      '-c', 'credential.helper=', // ignore saved ones, they are what failed
      '-c', 'credential.helper=!f() { test "$1" = get && echo "username=$JETGIT_USER" && echo "password=$JETGIT_SECRET"; }; f',
    ];
    // Anybody can read a public repository, so fetching from it does not check the login: a wrong one
    // would replace the one that works. A push is always checked. This only asks, it sends nothing.
    const check = (address: string) => this.run([
      ...useThisLogin, 'push', '--dry-run', '--no-verify', '--no-signed', '--no-follow-tags', '--recurse-submodules=no',
      address, 'HEAD:refs/heads/jetgit-login-check',
    ], { env, timeout: 20000 });
    try {
      await check(loginUrl(remoteUrl)!).catch(err => {
        const text = gitErrorText(err);
        const problem = authProblem(text);
        // Only allowed to read, no commit here yet, or a server without push: the fetch decides
        if (problem === 'denied') return;
        if (problem || err?.killed || /unable to access/i.test(text)) throw err;
      });
      await this.run([...useThisLogin, 'fetch', remote, '--prune'], { env });
    } catch (err) {
      if (hadSecret) await this.exec(['remote', 'set-url', remote, storedUrl]);
      throw err;
    }
    const clean = loginUrl(remoteUrl)!;
    const helper = remember
      ? await this.exec(['config', '--get-urlmatch', 'credential.helper', clean]).catch(() => '')
      : '';
    if (!helper.trim()) {
      // Otherwise the push or pull that asked for the login could still not use it
      keepForSession(this.cwd, clean, user, secret);
      return false;
    }
    forgetSession(this.cwd, clean);

    // Git keeps one login per host. When another remote on this host refuses this one, they are
    // separate servers (example.com/gitlab and example.com/gitlab-os): give each its own login.
    const refusing = (await Promise.all((await this.getRemotes()).map(async name => {
      const other = loginUrl(await this.getRemoteUrl(name));
      if (!other || other === clean || httpOrigin(other) !== url.origin) return null;
      const refused = await check(other)
        .then(() => false, err => authProblem(gitErrorText(err)) === 'refused');
      return refused ? other : null;
    }))).filter((other): other is string => other !== null);
    if (refusing.length > 0) {
      const separate = (address: string) => this.exec(['config', '--local', `credential.${address}.useHttpPath`, 'true']);
      for (const other of new Set(refusing)) {
        const login = await this.lookUpLogin(other); // before git starts looking elsewhere for it
        await separate(other);
        if (login) await this.saveLogin(other, login.user, login.secret);
      }
      await separate(clean);
    }
    await this.saveLogin(clean, user, secret);
    return true;
  }

  private async saveLogin(url: string, user: string, secret: string): Promise<void> {
    await this.run(['credential', 'approve'], { input: `url=${url}\nusername=${user}\npassword=${secret}\n\n` });
  }

  /** What git would log in with, without ever asking. */
  private async lookUpLogin(url: string): Promise<{ user: string; secret: string } | undefined> {
    const answer = await this.run(['-c', 'core.askPass=', 'credential', 'fill'], {
      input: `url=${url}\n\n`,
      timeout: 5000,
      env: { GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never' },
    }).catch(() => '');
    const secret = answer.match(/^password=(.+)$/m)?.[1];
    return secret ? { user: answer.match(/^username=(.*)$/m)?.[1] ?? '', secret } : undefined;
  }

  /** The user git would log in to a remote as without asking. The secret is never returned. */
  async savedLogin(remote: string): Promise<SavedLogin | undefined> {
    const url = await this.getRemoteUrl(remote);
    const clean = loginUrl(url);
    if (!clean) return undefined;
    const current = sessionUser(this.cwd, clean);
    if (new URL(url).password) return { username: decodeURIComponent(new URL(url).username), keptIn: 'url' }; // git tries this first
    if (current) return { username: current, keptIn: 'session' };
    const login = await this.lookUpLogin(url);
    return login && { username: login.user, keptIn: 'git' };
  }

  async getTags(): Promise<TagInfo[]> {
    return branchOps.getTags(this.asBranchContext());
  }

  async getCurrentBranch(): Promise<string> {
    return branchOps.getCurrentBranch(this.asBranchContext());
  }

  async checkout(ref: string, options?: branchOps.CheckoutOptions): Promise<void> {
    return branchOps.checkout(this.asBranchContext(), ref, options);
  }

  async createBranch(name: string, startPoint?: string, checkout = true, force = false): Promise<void> {
    return branchOps.createBranch(this.asBranchContext(), name, startPoint, checkout, force);
  }

  async deleteBranch(name: string, force = false): Promise<void> {
    await this.exec(['branch', force ? '-D' : '-d', name]);
  }

  async deleteRemoteBranch(remote: string, branchName: string): Promise<void> {
    try {
      await this.exec(['push', remote, '--delete', branchName]);
    } catch (err: any) {
      if (err?.message && err.message.includes('remote ref does not exist')) {
        await this.exec(['branch', '-rd', `${remote}/${branchName}`]);
        return;
      }
      throw err;
    }
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.exec(['branch', '-m', oldName, newName]);
  }

  async getRemotes(): Promise<string[]> {
    return branchOps.getRemotes(this.asBranchContext());
  }

  async getDefaultRemote(branch?: string): Promise<string> {
    return branchOps.getDefaultRemote(this.asBranchContext(), branch);
  }

  async getRemoteUrl(remoteName?: string): Promise<string> {
    if (remoteName) {
      try {
        const url = await this.exec(['remote', 'get-url', remoteName]);
        return url.trim();
      } catch {
        return '';
      }
    }
    return branchOps.getRemoteUrl(this.asBranchContext());
  }

  async pull(branch?: string, signal?: AbortSignal): Promise<string> {
    return branchOps.pull(this.asBranchContext(), branch, signal);
  }

  async getPushInfo(targetBranch?: string): Promise<PushInfo> {
    return branchOps.getPushInfo(this.asBranchContext(), targetBranch);
  }

  async getPushTarget(branch: string): Promise<{ remote: string; branch: string }> {
    return branchOps.getPushTarget(this.asBranchContext(), branch);
  }

  async push(
    branch?: string,
    force = false,
    setUpstream = false,
    remoteName?: string,
    tags = false,
    targetBranch?: string,
    signal?: AbortSignal
  ): Promise<string> {
    return branchOps.push(this.asBranchContext(), branch, force, setUpstream, remoteName, tags, targetBranch, signal);
  }

  async isRemoteReachable(remoteName: string, timeoutMs = 3500): Promise<{ reachable: boolean; latency: number }> {
    const start = Date.now();
    try {
      const remoteUrl = await this.getRemoteUrl(remoteName);
      if (!remoteUrl) return { reachable: false, latency: 999999 };

      if (remoteUrl.startsWith('http://') || remoteUrl.startsWith('https://')) {
        try {
          const parsed = new URL(remoteUrl);
          const targetOrigin = `${parsed.protocol}//${parsed.host}`;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            await fetch(targetOrigin, { method: 'HEAD', signal: controller.signal });
            clearTimeout(timer);
            return { reachable: true, latency: Date.now() - start };
          } catch {
            clearTimeout(timer);
            try {
              const c2 = new AbortController();
              const t2 = setTimeout(() => c2.abort(), 1500);
              await fetch(targetOrigin, { method: 'GET', signal: c2.signal });
              clearTimeout(t2);
              return { reachable: true, latency: Date.now() - start };
            } catch {
              return { reachable: false, latency: 999999 };
            }
          }
        } catch {
          return { reachable: false, latency: 999999 };
        }
      }

      await runGit(this.cwd, [
        '-c', 'http.timeout=3',
        '-c', 'ssh.connectTimeout=3',
        'ls-remote', '--heads', remoteName, 'HEAD'
      ], { timeout: timeoutMs });
      return { reachable: true, latency: Date.now() - start };
    } catch {
      return { reachable: false, latency: 999999 };
    }
  }

  async smartFetchAll(
    onRemoteSuccess?: (remote: string) => void,
    onProgress?: (status: string) => void,
    signal?: AbortSignal
  ): Promise<{
    successful: string[];
    failed: string[];
    skipped: string[];
    needsAuth: { remote: string; error: any }[];
  }> {
    const remotes = await this.getRemotes();
    if (!remotes || remotes.length === 0) {
      return { successful: [], failed: [], skipped: [], needsAuth: [] };
    }

    const needsAuth: { remote: string; error: any }[] = [];

    if (remotes.length === 1) {
      const r = remotes[0];
      try {
        if (signal?.aborted) {
          throw Object.assign(new Error('Git operation cancelled'), { name: 'AbortError' });
        }
        onProgress?.(`Fetching '${r}'...`);
        await this.exec(['fetch', r, '--prune'], 10 * 1024 * 1024, 1, 90000, signal);
        onRemoteSuccess?.(r);
        return { successful: [r], failed: [], skipped: [], needsAuth: [] };
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        const msg = err?.message || '';
        if (authProblem(msg)) {
          needsAuth.push({ remote: r, error: err });
        }
        return { successful: [], failed: [r], skipped: [], needsAuth };
      }
    }

    if (signal?.aborted) {
      throw Object.assign(new Error('Git operation cancelled'), { name: 'AbortError' });
    }
    onProgress?.('Checking remotes connectivity...');
    const checks = await Promise.allSettled(
      remotes.map(async r => {
        const res = await this.isRemoteReachable(r, 2500);
        return { remote: r, reachable: res.reachable, latency: res.latency };
      })
    );

    const probeResults: { remote: string; reachable: boolean; latency: number }[] = [];
    for (let i = 0; i < remotes.length; i++) {
      const c = checks[i];
      if (c.status === 'fulfilled') {
        probeResults.push(c.value);
      } else {
        probeResults.push({ remote: remotes[i], reachable: false, latency: 999999 });
      }
    }

    // Sort: reachable first, then lowest latency first
    probeResults.sort((a, b) => {
      if (a.reachable && !b.reachable) return -1;
      if (!a.reachable && b.reachable) return 1;
      return a.latency - b.latency;
    });

    const successful: string[] = [];
    const failed: string[] = [];
    const skipped: string[] = [];

    for (const item of probeResults) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Git operation cancelled'), { name: 'AbortError' });
      }
      if (!item.reachable) {
        skipped.push(item.remote);
        continue;
      }
      try {
        onProgress?.(`Fetching '${item.remote}'...`);
        await this.exec(['fetch', item.remote, '--prune'], 10 * 1024 * 1024, 1, 90000, signal);
        successful.push(item.remote);
        // Notify immediately so UI reloads right after each remote succeeds
        onRemoteSuccess?.(item.remote);
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        const msg = err?.message || '';
        if (authProblem(msg)) {
          needsAuth.push({ remote: item.remote, error: err });
        }
        failed.push(item.remote);
      }
    }

    return { successful, failed, skipped, needsAuth };
  }

  async fetchAll(
    onRemoteSuccess?: (remote: string) => void,
    signal?: AbortSignal
  ): Promise<{
    successful: string[];
    failed: string[];
    skipped: string[];
    needsAuth: { remote: string; error: any }[];
  }> {
    return this.smartFetchAll(onRemoteSuccess, undefined, signal);
  }

  async checkoutAndRebase(branch: string, onto: string): Promise<string> {
    await this.checkout(branch);
    return this.rebase(onto);
  }

  async merge(branch: string, options?: { noFastForward?: boolean }): Promise<string> {
    const args = ['merge'];
    if (options?.noFastForward) {
      args.push('--no-ff');
    }
    const ref = await this.branchNotTag(branch);
    if (ref !== branch) {
      args.push('-m', `Merge branch '${branch}'`);
    }
    args.push(ref);
    return this.exec(args);
  }

  async rebase(onto: string): Promise<string> {
    return this.exec(['rebase', await this.branchNotTag(onto)]);
  }

  /** Git prefers the tag when a tag and a branch have the same name; the user picked the branch. */
  private async branchNotTag(name: string): Promise<string> {
    const exists = (ref: string) => this.exec(['show-ref', '--verify', '--quiet', ref]).then(() => true, () => false);
    if (!(await exists(`refs/tags/${name}`))) return name;
    for (const ref of [`refs/heads/${name}`, `refs/remotes/${name}`]) {
      if (await exists(ref)) return ref;
    }
    return name;
  }

  /** The base for an interactive rebase that includes the given commit. */
  async getRebaseBase(hash: string): Promise<string> {
    return this.exec(['rev-parse', '--verify', '--quiet', `${hash}^`]).then(out => out.trim(), () => '--root');
  }

  async isInCurrentBranch(hash: string): Promise<boolean> {
    return this.exec(['merge-base', '--is-ancestor', hash, 'HEAD']).then(() => true, () => false);
  }

  async getDiffFiles(branch: string): Promise<FileChange[]> {
    return parseNameStatus(await this.exec(['diff', '--name-status', '-M', '-z', branch]));
  }

  async cherryPick(hash: string): Promise<string> {
    return this.exec(['cherry-pick', hash]);
  }

  async revertCommit(hash: string): Promise<string> {
    return this.exec(['revert', '--no-edit', hash]);
  }

  async reset(hash: string, mode: 'soft' | 'mixed' | 'hard' = 'mixed'): Promise<string> {
    return this.exec(['reset', `--${mode}`, hash]);
  }

  async createTag(name: string, hash?: string): Promise<void> {
    const args = ['tag', name];
    if (hash) args.push(hash);
    await this.exec(args);
  }

  async deleteTag(name: string): Promise<void> {
    await this.exec(['tag', '-d', name]);
  }

  async createPatch(hash: string): Promise<string> {
    return this.exec(['format-patch', '-1', hash, '--stdout']);
  }

  // --- Staging & Worktree Operations ---

  async getStatus(): Promise<StatusEntry[]> {
    return stagingOps.getStatus(this.asStagingContext());
  }

  async getSkippedFiles(repoName?: string, repoPath?: string): Promise<stagingOps.SkippedFileEntry[]> {
    return stagingOps.getSkippedFiles(this.asStagingContext(), repoName, repoPath);
  }

  async unskipFile(filePath: string): Promise<void> {
    return stagingOps.unskipFile(this.asStagingContext(), filePath);
  }

  async skipFile(filePath: string): Promise<void> {
    return stagingOps.skipFile(this.asStagingContext(), filePath);
  }

  async stageFile(filePath: string): Promise<void> {
    await this.stageFiles([filePath]);
  }

  async stageFiles(paths: string[]): Promise<void> {
    return stagingOps.stageFiles(this.asStagingContext(), paths);
  }

  async stageFileContent(filePath: string, content: string): Promise<void> {
    const bytes = encodeText(content, await this.getTextEncoding(filePath));
    return stagingOps.stageFileContent(this.asStagingContext(), filePath, bytes);
  }

  async unstageFile(filePath: string): Promise<void> {
    await this.unstageFiles([filePath]);
  }

  async unstageFiles(paths: string[]): Promise<void> {
    return stagingOps.unstageFiles(this.asStagingContext(), paths);
  }

  async rollbackFiles(paths: string[]): Promise<void> {
    return stagingOps.rollbackFiles(this.asStagingContext(), paths);
  }

  async getFileDiff(filePath: string, encoding: TextEncoding = 'utf8'): Promise<string> {
    return stagingOps.getFileDiff(this.asStagingContext(), filePath, encoding);
  }

  async getStagedFileDiff(filePath: string, encoding: TextEncoding = 'utf8'): Promise<string> {
    const out = await this.execBuffer(['--literal-pathspecs', 'diff', '--cached', '--', filePath]).catch(() => null);
    return out?.toString(encoding) ?? '';
  }

  async applyHunkPatch(patchContent: string, reverse = false): Promise<string> {
    return stagingOps.applyHunkPatch(this.asStagingContext(), patchContent, reverse);
  }

  async getStagedDiff(): Promise<string> {
    try {
      return await this.exec(['diff', '--cached']);
    } catch {
      return '';
    }
  }

  // --- Conflict Operations ---

  async getUnmergedFiles(): Promise<string[]> {
    return conflictOps.getUnmergedFiles(this.asConflictContext());
  }

  async getConflictInfo(): Promise<ConflictInfo> {
    return conflictOps.getConflictInfo(this.asConflictContext());
  }

  async acceptYours(filePath: string): Promise<void> {
    return conflictOps.acceptYours(this.asConflictContext(), filePath);
  }

  async acceptTheirs(filePath: string): Promise<void> {
    return conflictOps.acceptTheirs(this.asConflictContext(), filePath);
  }

  async abortMerge(): Promise<void> {
    return conflictOps.abortMerge(this.asConflictContext());
  }

  async getMergeMessage(): Promise<string> {
    return conflictOps.getMergeMessage(this.cwd);
  }

  // --- Stash Operations ---

  async getStashes(): Promise<{ index: string; message: string; date: string }[]> {
    return commitOps.getStashes(this.asCommitContext());
  }

  async stashSave(message?: string): Promise<string> {
    const args = ['stash', 'push'];
    if (message) args.push('-m', message);
    return this.exec(args);
  }

  async stashPop(index = 'stash@{0}'): Promise<string> {
    return this.exec(['stash', 'pop', index]);
  }

  async stashApply(index = 'stash@{0}'): Promise<string> {
    return this.exec(['stash', 'apply', index]);
  }

  async stashDrop(index = 'stash@{0}'): Promise<string> {
    return this.exec(['stash', 'drop', index]);
  }

  clearCache(): void {
    this.commitCache.clear();
  }

  // --- Private Execution Contexts ---

  private asBranchContext(): branchOps.BranchExecContext {
    return {
      cwd: this.cwd,
      exec: (args, mb, retries, timeout, signal) => this.exec(args, mb, retries, timeout, signal),
      getCurrentBranch: () => this.getCurrentBranch(),
      getRepoRoot: () => this.getRepoRoot(),
      getRemotes: () => this.getRemotes(),
      getDefaultRemote: (b) => this.getDefaultRemote(b),
    };
  }

  private asStagingContext(): stagingOps.StagingExecContext {
    return {
      cwd: this.cwd,
      exec: (args, mb, retries) => this.exec(args, mb, retries),
      run: (args, options) => this.run(args, options),
      execBuffer: (args) => this.execBuffer(args),
      getStatus: () => this.getStatus(),
    };
  }

  private asCommitContext(): commitOps.CommitExecContext {
    return {
      cwd: this.cwd,
      commitCache: this.commitCache,
      exec: (args, mb, retries) => this.exec(args, mb, retries),
      stageFiles: (paths) => this.stageFiles(paths),
      push: () => this.push(),
    };
  }

  private asConflictContext(): conflictOps.GitExecContext {
    return {
      cwd: this.cwd,
      exec: (args, mb, retries) => this.exec(args, mb, retries),
      getStatus: () => this.getStatus(),
      getCurrentBranch: () => this.getCurrentBranch(),
      stageFiles: (paths) => this.stageFiles(paths),
      getMergeMessage: () => this.getMergeMessage(),
    };
  }
}
