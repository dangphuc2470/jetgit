import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { status, changeIndex, commit, groups } from '../src/git/workflow.ts';
import type { GitService } from '../src/git/gitService.ts';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function makeExecTarget(cwd: string) {
  return {
    exec: async (args: string[]) => runGit(cwd, args),
  };
}

function setupRepo(): { dir: string; gs: { exec: (args: string[]) => Promise<string> }; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jetgit-workflow-'));
  runGit(dir, ['init', '-b', 'master']);
  runGit(dir, ['config', 'user.name', 'Test Dev']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'initial a\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'initial b\n');
  runGit(dir, ['add', 'a.txt', 'b.txt']);
  runGit(dir, ['commit', '-m', 'Initial commit']);

  return {
    dir,
    gs: makeExecTarget(dir),
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

test('workflow.status: parses modified, untracked, staged, and renamed entries', async () => {
  const { dir, gs, cleanup } = setupRepo();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'modified a\n');
    fs.writeFileSync(path.join(dir, 'new file.txt'), 'hello\n');
    runGit(dir, ['mv', 'b.txt', 'b-renamed.txt']);

    const entries = await status(gs);
    const byPath = new Map(entries.map(e => [e.path, e]));

    assert.equal(byPath.get('a.txt')?.x, ' ');
    assert.equal(byPath.get('a.txt')?.y, 'M');

    assert.equal(byPath.get('new file.txt')?.x, '?');
    assert.equal(byPath.get('new file.txt')?.y, '?');

    assert.equal(byPath.get('b-renamed.txt')?.x, 'R');
    assert.equal(byPath.get('b-renamed.txt')?.origPath, 'b.txt');
  } finally {
    cleanup();
  }
});

test('workflow.changeIndex: stages and unstages files including untracked and renames', async () => {
  const { dir, gs, cleanup } = setupRepo();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed a\n');
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'fresh\n');

    await changeIndex(gs, ['a.txt', 'untracked.txt'], false);
    let entries = await status(gs);
    let byPath = new Map(entries.map(e => [e.path, e]));
    assert.equal(byPath.get('a.txt')?.x, 'M');
    assert.equal(byPath.get('a.txt')?.y, ' ');
    assert.equal(byPath.get('untracked.txt')?.x, 'A');
    assert.equal(byPath.get('untracked.txt')?.y, ' ');

    await changeIndex(gs, ['a.txt', 'untracked.txt'], true);
    entries = await status(gs);
    byPath = new Map(entries.map(e => [e.path, e]));
    assert.equal(byPath.get('a.txt')?.x, ' ');
    assert.equal(byPath.get('a.txt')?.y, 'M');
    assert.equal(byPath.get('untracked.txt')?.x, '?');
    assert.equal(byPath.get('untracked.txt')?.y, '?');

    // Staging and unstaging a rename resets both old and new paths
    runGit(dir, ['mv', 'b.txt', 'b-moved.txt']);
    await changeIndex(gs, ['b-moved.txt'], true);
    entries = await status(gs);
    byPath = new Map(entries.map(e => [e.path, e]));
    assert.equal(byPath.get('b.txt')?.y, 'D');
    assert.equal(byPath.get('b-moved.txt')?.x, '?');
  } finally {
    cleanup();
  }
});

test('workflow.changeIndex: rejects conflicted paths and stale paths', async () => {
  const { dir, gs, cleanup } = setupRepo();
  try {
    await assert.rejects(() => changeIndex(gs, ['does-not-exist.txt'], false), /File list changed/);

    runGit(dir, ['checkout', '-b', 'branch-1']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'branch-1\n');
    runGit(dir, ['commit', '-am', 'branch-1']);

    runGit(dir, ['checkout', 'master']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'master\n');
    runGit(dir, ['commit', '-am', 'master']);

    try {
      runGit(dir, ['merge', 'branch-1']);
    } catch {}

    await assert.rejects(() => changeIndex(gs, ['a.txt'], false), /Resolve conflicts/);
  } finally {
    cleanup();
  }
});

test('workflow.commit (staging): commits exact staged set and rejects drift', async () => {
  const { dir, gs, cleanup } = setupRepo();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'staged a\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'unstaged b\n');
    await changeIndex(gs, ['a.txt'], false);

    await assert.rejects(() => commit(gs, ['a.txt'], 'staging', '   ', false), /Enter a commit message/);
    await assert.rejects(() => commit(gs, ['b.txt'], 'staging', 'msg', false), /Staged files changed/);

    await commit(gs, ['a.txt'], 'staging', 'Commit staged a', false);
    const lastMsg = runGit(dir, ['log', '-1', '--pretty=%s']).trim();
    assert.equal(lastMsg, 'Commit staged a');

    const remaining = await status(gs);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].path, 'b.txt');
  } finally {
    cleanup();
  }
});

test('workflow.commit (changelists): commits only selected files and preserves unrelated staged changes', async () => {
  const { dir, gs, cleanup } = setupRepo();
  try {
    // Stage a.txt independently
    fs.writeFileSync(path.join(dir, 'a.txt'), 'staged a\n');
    await changeIndex(gs, ['a.txt'], false);

    // Modify b.txt and add an untracked file c.txt, then commit only b.txt + c.txt
    fs.writeFileSync(path.join(dir, 'b.txt'), 'updated b\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'new c\n');

    await commit(gs, ['b.txt', 'c.txt'], 'changelists', 'Commit b and c only', false);

    const committedFiles = runGit(dir, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .trim()
      .split('\n')
      .filter(Boolean)
      .sort();
    assert.deepEqual(committedFiles, ['b.txt', 'c.txt']);

    // a.txt should still be staged in the index
    const remaining = await status(gs);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].path, 'a.txt');
    assert.equal(remaining[0].x, 'M');
  } finally {
    cleanup();
  }
});

test('workflow.commit (changelists): rolls back intent-to-add for untracked files on failure', async () => {
  const { dir, gs, cleanup } = setupRepo();
  try {
    fs.writeFileSync(path.join(dir, 'fresh.txt'), 'content\n');

    // Simulate a failing git commit by wrapping exec
    const failingGs = {
      exec: async (args: string[]) => {
        if (args.includes('commit')) {
          throw new Error('simulated pre-commit hook failure');
        }
        return gs.exec(args);
      },
    };

    await assert.rejects(
      () => commit(failingGs, ['fresh.txt'], 'changelists', 'Should fail', false),
      /simulated pre-commit hook failure/,
    );

    // fresh.txt should be back to untracked (??), not left as intent-to-add ( A)
    const entries = await status(gs);
    const fresh = entries.find(e => e.path === 'fresh.txt');
    assert.ok(fresh);
    assert.equal(fresh.x, '?');
    assert.equal(fresh.y, '?');
  } finally {
    cleanup();
  }
});

test('workflow.groups: groups file keys by repository and deduplicates', () => {
  const repoA = { name: 'A' } as unknown as GitService;
  const repoB = { name: 'B' } as unknown as GitService;
  const map = new Map([
    ['repoA::a.ts', { relativePath: 'a.ts', gitService: repoA }],
    ['repoA::b.ts', { relativePath: 'b.ts', gitService: repoA }],
    ['repoB::c.ts', { relativePath: 'c.ts', gitService: repoB }],
  ]);

  const grouped = groups(map, ['repoA::a.ts', 'repoB::c.ts', 'repoA::a.ts', 'repoA::b.ts']);
  assert.deepEqual(grouped.get(repoA), ['a.ts', 'b.ts']);
  assert.deepEqual(grouped.get(repoB), ['c.ts']);

  assert.throws(() => groups(map, []), /Select files/);
  assert.throws(() => groups(map, ['missing']), /File list changed/);
});
