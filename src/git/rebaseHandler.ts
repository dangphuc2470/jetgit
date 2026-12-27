import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { gitDirOf, runGit } from './gitProcess';

export type RebaseAction = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';

export interface RebaseTodoItem {
  action: RebaseAction;
  hash: string;
  /** The subject, or for reword and squash the message typed by the user. */
  message: string;
}

export interface RebaseResult {
  success: boolean;
  /** 'conflict', 'stopped' (at an "edit" commit), or what git said. */
  error?: string;
}

/** Folder inside git's own rebase state, so git removes it when the rebase ends or is aborted. */
const STATE = 'rebase-merge/jetgit';

/**
 * Git calls this for every message it wants edited. `done` ends with the commit being replayed;
 * without a message for it, git's own proposal is kept.
 */
const MESSAGE_EDITOR = `#!/bin/sh
state="$(git rev-parse --git-path ${STATE})"
hash="$(tail -n 1 "$state/../done" | cut -d ' ' -f 2)"
[ -n "$hash" ] || exit 0
for message in "$state/$hash"*; do
  [ -f "$message" ] && cat "$message" > "$1"
done
exit 0
`;

const shellPath = (p: string) => `'${p.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;

export class RebaseHandler {
  constructor(private cwd: string) {}

  /** Runs `git rebase -i` with the todo list we provide. `base` may be `--root`. */
  async executeRebase(base: string, todoItems: RebaseTodoItem[]): Promise<RebaseResult> {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ijgit-rebase-'));
    try {
      const messages = await this.collectMessages(todoItems);
      const stateDir = path.join(tmpDir, 'state');
      await fs.promises.mkdir(stateDir);
      await fs.promises.writeFile(path.join(stateDir, 'editor.sh'), MESSAGE_EDITOR);
      if ([...messages.values()].some(m => /^#/m.test(m))) {
        // Git would drop lines such as "#123 fix login" as comments
        await fs.promises.writeFile(path.join(stateDir, 'keep-hash-lines'), '');
      }
      for (const [hash, message] of messages) {
        await fs.promises.writeFile(path.join(stateDir, hash), message.trimEnd() + '\n');
      }

      const todoPath = path.join(tmpDir, 'todo');
      await fs.promises.writeFile(
        todoPath,
        todoItems.map(item => `${item.action} ${item.hash} ${item.message.split('\n')[0]}\n`).join(''),
      );
      const scriptPath = path.join(tmpDir, 'sequence-editor.sh');
      await fs.promises.writeFile(
        scriptPath,
        `#!/bin/sh\ncp ${shellPath(todoPath)} "$1" && cp -R ${shellPath(stateDir)} "$(dirname "$1")/jetgit"\n`,
      );

      return await this.runRebase(['rebase', '-i', base], stateDir, {
        GIT_SEQUENCE_EDITOR: `sh ${shellPath(scriptPath)}`,
      });
    } catch (err: any) {
      return { success: false, error: err.stderr || err.message || String(err) };
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async abortRebase(): Promise<void> {
    await runGit(this.cwd, ['rebase', '--abort']);
  }

  async continueRebase(): Promise<RebaseResult> {
    return this.runRebase(['rebase', '--continue'], path.join(gitDirOf(this.cwd), STATE));
  }

  async isRebaseInProgress(): Promise<boolean> {
    const gitDir = gitDirOf(this.cwd);
    return ['rebase-merge', 'rebase-apply'].some(d => fs.existsSync(path.join(gitDir, d)));
  }

  private async runRebase(args: string[], stateDir: string, env: NodeJS.ProcessEnv = {}): Promise<RebaseResult> {
    const editor = path.join(stateDir, 'editor.sh');
    const config = fs.existsSync(path.join(stateDir, 'keep-hash-lines')) ? ['-c', 'core.commentChar=\x01'] : [];
    try {
      await runGit(this.cwd, [...config, ...args], {
        env: { GIT_EDITOR: fs.existsSync(editor) ? `sh ${shellPath(editor)}` : 'true', ...env },
      });
    } catch (err: any) {
      const unmerged = await runGit(this.cwd, ['ls-files', '--unmerged']).catch(() => Buffer.alloc(0));
      if (unmerged.length > 0) return { success: false, error: 'conflict' };
      return { success: false, error: err.stderr || err.message || String(err) };
    }
    return await this.isRebaseInProgress() ? { success: false, error: 'stopped' } : { success: true };
  }

  /** The full messages to use, by the hash of the commit at which git asks for them. */
  private async collectMessages(items: RebaseTodoItem[]): Promise<Map<string, string>> {
    const messages = new Map<string, string>();
    const originalOf = async (hash: string) =>
      (await runGit(this.cwd, ['show', '-s', '--no-show-signature', '--format=%B', hash])).toString('utf8').trim();

    let combined: string | undefined; // message typed for the squash group being read
    const kept = items.filter(i => i.action !== 'drop');
    for (let i = 0; i < kept.length; i++) {
      const { action, hash, message } = kept[i];
      const typed = message.trim();
      if (action === 'reword' && typed) {
        // The panel edits the subject in one line; keep the rest of the message
        const original = await originalOf(hash);
        const [subject] = original.split('\n');
        const body = typed.includes('\n') ? '' : original.slice(subject.length).trim();
        if (typed !== subject) messages.set(hash, body ? `${typed}\n\n${body}` : typed);
      } else if (action === 'squash' && typed && typed !== (await originalOf(hash)).split('\n')[0]) {
        combined = typed;
      }
      // Git asks once, at the last commit of the group
      const next = kept[i + 1]?.action;
      if (next !== 'squash' && next !== 'fixup') {
        if (combined) messages.set(hash, combined);
        combined = undefined;
      }
    }
    return messages;
  }
}
