// Committing, staging and rolling back in awkward but real repositories.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { Repo, ext, web, ui, openCommitPanel, stageBlocks, reviewBlocks, rng } from './helpers/jetgit.mts';

const ODD_NAMES = ['tài liệu/hướng dẫn sử dụng.md', 'src/日本語 ファイル.ts', 'a "quoted" name.txt', 'tab\there.txt', 'x -> y.txt', '-rf.txt', '[id].tsx', '#notes#.md'];
const numbered = (n: number, edit: Record<number, string> = {}, eol = '\n') =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join(eol) + eol;

for (const name of ODD_NAMES) {
  test(`commit panel: lists, stages and commits ${JSON.stringify(name)}`, async () => {
    const r = new Repo();
    r.commit('base', { [name]: 'one\n', 'other.txt': 'x\n' });
    r.write(name, 'two\n').write('other.txt', 'y\n');
    const p = await openCommitPanel(r);
    assert.ok(p.status().files.some((f: any) => f.path === name), `listed as ${JSON.stringify(p.status().files.map((f: any) => f.path))}`);
    await p.send('stageFile', name);
    await p.refresh();
    assert.deepEqual(p.ticked(), [name]);
    await p.send('commit', { message: 'edit', files: p.ticked(), amend: false });
    assert.deepEqual(p.errors(), []);
    assert.deepEqual(r.filesIn(), [name]);
  });
}

test('commit: files added, changed, deleted, renamed, retyped in one commit', async () => {
  const r = new Repo();
  r.commit('base', { 'keep.txt': 'k\n', 'gone.txt': 'g\n', 'old/name.txt': numbered(30), 'swap': 'file\n', 'run.sh': '#!/bin/sh\n' });
  r.write('keep.txt', 'k2\n').write('new/deep/file.txt', 'n\n');
  fs.unlinkSync(path.join(r.dir, 'gone.txt'));
  fs.renameSync(path.join(r.dir, 'old/name.txt'), path.join(r.dir, 'new/name.txt'));
  fs.unlinkSync(path.join(r.dir, 'swap'));
  r.write('swap/inner.txt', 'now a folder\n');
  fs.chmodSync(path.join(r.dir, 'run.sh'), 0o755);
  const p = await openCommitPanel(r);
  await p.send('stageFiles', p.status().files.map((f: any) => f.path));
  await p.refresh();
  await p.send('commit', { message: 'big', files: p.ticked(), amend: false });
  assert.deepEqual(p.errors(), []);
  assert.deepEqual(r.porcelain(), []);
  assert.match(r.git('ls-tree', 'HEAD', 'run.sh'), /^100755/);
});

test('commit: a symlink whose target does not exist is committed, not deleted', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  fs.symlinkSync('/not/on/this/machine', path.join(r.dir, 'config'));
  await r.service.commitFiles('link', ['config', 'a.txt']);
  assert.equal(r.git('ls-files', 'config').trim(), 'config');
});

test('commit: 6000 files with long paths in one go', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  const dir = 'packages/' + 'very-long-generated-folder-name/'.repeat(6);
  const files = Array.from({ length: 6000 }, (_, i) => `${dir}component-${i}.generated.ts`);
  for (const f of files) r.write(f, `export const v = ${f.length};\n`);
  await r.service.commitFiles('generated', files);
  assert.equal(r.filesIn().length, 6000);
});

test('commit: message with # lines, quotes, leading dash and several paragraphs survives', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.write('a.txt', 'b\n');
  const msg = '-fix: "quotes" $HOME `cmd`\n\n#123 is the ticket\n\n- tiếng Việt\n- 🚀';
  await r.service.commitFiles(msg, ['a.txt']);
  assert.equal(r.git('log', '-1', '--format=%B').trim(), msg);
});

test('commit: a failing pre-commit hook is reported and nothing is committed', async () => {
  const r = new Repo();
  const head = r.commit('base', { 'a.txt': 'a\n' });
  r.write('.git/hooks/pre-commit', '#!/bin/sh\necho "lint failed: a.txt" >&2\nexit 1\n');
  fs.chmodSync(path.join(r.dir, '.git/hooks/pre-commit'), 0o755);
  r.write('a.txt', 'b\n');
  const p = await openCommitPanel(r);
  await p.send('commit', { message: 'x', files: ['a.txt'], amend: false });
  assert.match(p.errors().join(), /lint failed: a\.txt/);
  assert.equal(r.head(), head);
});

test('commit: amend keeps parent and folds the new change', async () => {
  const r = new Repo();
  r.commit('one', { 'a.txt': '1\n' });
  r.commit('two', { 'a.txt': '2\n' });
  const parent = r.head('HEAD~1');
  r.write('b.txt', 'b\n');
  await r.service.commitFiles('two, amended', ['b.txt'], true);
  assert.equal(r.head('HEAD~1'), parent);
  assert.deepEqual(r.filesIn(), ['a.txt', 'b.txt']);
});

test('commit: the very first commit of a repository, with an unticked file left out', async () => {
  const r = new Repo();
  r.write('a.txt', 'a\n').write('secret.env', 's\n');
  r.git('add', '-A');
  const p = await openCommitPanel(r);
  await p.send('unstageFile', 'secret.env');
  assert.deepEqual(p.errors(), []);
  await p.refresh();
  await p.send('commit', { message: 'first', files: p.ticked(), amend: false });
  assert.deepEqual(r.filesIn(), ['a.txt']);
});

test('commit: lines staged inside one block (VS Code "Stage Selected Ranges") are not widened to the whole file', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': numbered(9) });
  r.write('a.txt', numbered(9, { 4: 'FOUR', 5: 'DEBUG', 6: 'SIX' }));
  await r.service.stageFileContent('a.txt', numbered(9, { 4: 'FOUR' }));
  const p = await openCommitPanel(r);
  await p.send('commit', { message: 'only line 4', files: p.ticked(), amend: false });
  assert.equal(r.git('show', 'HEAD:a.txt'), numbered(9, { 4: 'FOUR' }));
});

test('commit: a partly staged file stays partial when the total diff is over 10 MB', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': numbered(30), 'dump.sql': 'x\n' });
  r.write('a.txt', numbered(30, { 2: 'KEEP', 28: 'DEBUG' }));
  await stageBlocks(r, 'a.txt', i => i === 0);
  r.write('dump.sql', ('INSERT INTO t VALUES (1);'.repeat(20) + '\n').repeat(24000));
  const p = await openCommitPanel(r);
  await p.send('commit', { message: 'only KEEP', files: p.ticked(), amend: false });
  assert.equal(r.git('show', 'HEAD:a.txt'), numbered(30, { 2: 'KEEP' }));
});

test('commit panel: works with diff.noprefix, color.ui=always and an external diff tool configured', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': numbered(30) });
  r.git('config', 'diff.noprefix', 'true');
  r.write('a.txt', numbered(30, { 2: 'KEEP', 28: 'DEBUG' }));
  await stageBlocks(r, 'a.txt', i => i === 0);
  const p = await openCommitPanel(r);
  assert.equal(p.status().files[0].partiallyStaged, true, 'diff.noprefix');
  r.git('config', '--unset', 'diff.noprefix');
  r.git('config', 'color.ui', 'always');
  assert.equal((await p.refresh()).files[0].partiallyStaged, true, 'color.ui=always');
  r.git('config', '--unset', 'color.ui');
  r.git('config', 'diff.external', 'true');
  assert.equal((await p.refresh()).files[0].partiallyStaged, true, 'diff.external');
});

test('commit panel: opening it keeps the assume-unchanged flags the user set', async () => {
  const r = new Repo();
  r.commit('base', { 'local.properties': 'key=\n' });
  r.git('update-index', '--assume-unchanged', 'local.properties');
  r.write('local.properties', 'key=SECRET\n');
  await openCommitPanel(r);
  assert.match(r.git('ls-files', '-v', 'local.properties'), /^h /);
});

test('commit panel: two repositories in one workspace commit independently', async () => {
  const root = new Repo(undefined, false);
  const api = new Repo(path.join(root.dir, 'api'));
  const app = new Repo(path.join(root.dir, 'app'));
  api.commit('api', { 'same.txt': '1\n' });
  app.commit('app', { 'same.txt': '1\n' });
  api.write('same.txt', '2\n');
  app.write('same.txt', '3\n');
  const p = await openCommitPanel(root);
  await p.send('stageFile', 'api/same.txt');
  await p.refresh();
  await p.send('commit', { message: 'api only', files: p.ticked(), amend: false });
  assert.deepEqual(p.errors(), []);
  assert.equal(api.git('log', '-1', '--format=%s').trim(), 'api only');
  assert.equal(app.git('log', '-1', '--format=%s').trim(), 'app');
});

// --- Block staging in the diff editor ---

test('partial staging: keeps the executable bit', async () => {
  const r = new Repo();
  r.commit('base', { 'deploy.sh': numbered(30) });
  fs.chmodSync(path.join(r.dir, 'deploy.sh'), 0o755);
  r.commit('exec');
  r.write('deploy.sh', numbered(30, { 2: 'A', 28: 'B' }));
  await stageBlocks(r, 'deploy.sh', i => i === 0);
  assert.match(r.git('ls-files', '-s', 'deploy.sh'), /^100755/);
});

test('partial staging: with core.autocrlf=true no CR reaches the repository', async () => {
  const r = new Repo();
  r.commit('base', { 'Program.cs': numbered(30) });
  r.git('config', 'core.autocrlf', 'true');
  r.write('Program.cs', numbered(30, { 2: 'A', 28: 'B' }, '\r\n'));
  await stageBlocks(r, 'Program.cs', i => i === 0);
  assert.equal(r.git('show', ':Program.cs'), numbered(30, { 2: 'A' }));
});

test('partial staging: runs the clean filter from .gitattributes', async () => {
  const r = new Repo();
  r.git('config', 'filter.strip.clean', 'sed s/PASSWORD=.*/PASSWORD=/');
  r.commit('base', { '.gitattributes': '*.env filter=strip\n', 'app.env': numbered(30) });
  r.write('app.env', numbered(30, { 2: 'PASSWORD=hunter2', 28: 'B' }));
  await stageBlocks(r, 'app.env', i => i === 0);
  assert.doesNotMatch(r.git('show', ':app.env'), /hunter2/);
});

test('partial staging: a file that is not UTF-8 keeps its bytes', async () => {
  const r = new Repo();
  const latin = (s: string) => Buffer.from(s, 'latin1');
  r.commit('base', { 'legacy.txt': latin(numbered(30, { 10: 'caf\xe9' })) });
  r.write('legacy.txt', latin(numbered(30, { 2: 'A', 10: 'caf\xe9', 28: 'B' })));
  await stageBlocks(r, 'legacy.txt', i => i === 0);
  const blob = await r.service.execBuffer(['show', ':legacy.txt']);
  assert.equal(blob.toString('latin1'), numbered(30, { 2: 'A', 10: 'caf\xe9' }));
});

test('partial staging: "intent to add" file can be staged block by block', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.write('new.txt', numbered(5));
  r.git('add', '-N', 'new.txt');
  await r.service.stageFileContent('new.txt', numbered(2));
  assert.equal(r.git('show', ':new.txt'), numbered(2));
});

test('partial staging: part of an untracked file can be staged', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.write('new.txt', numbered(5));
  await r.service.stageFileContent('new.txt', numbered(2));
  assert.equal(r.git('show', ':new.txt'), numbered(2));
});

test('partial staging: a staged added blank line does not tick other blocks', async () => {
  const r = new Repo();
  r.commit('base', { 'a.ts': numbered(40) });
  // Block 1 changes text, block 2 only adds an empty line
  r.write('a.ts', numbered(40, { 3: 'changed', 30: 'line 30\n' }));
  await stageBlocks(r, 'a.ts', i => i === 0);
  assert.deepEqual((await reviewBlocks(r, 'a.ts')).blocks.map((b: any) => b.staged), [true, false]);
});

test('partial staging: two blocks adding the same line are ticked separately', async () => {
  const r = new Repo();
  r.commit('base', { 'a.ts': numbered(40) });
  r.write('a.ts', numbered(40, { 3: 'line 3\n  return null;', 30: 'line 30\n  return null;' }));
  await stageBlocks(r, 'a.ts', i => i === 0);
  assert.deepEqual((await reviewBlocks(r, 'a.ts')).blocks.map((b: any) => b.staged), [true, false]);
});

test('partial staging: a removed end-of-file newline can be staged with a block', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': numbered(30) });
  r.write('a.txt', numbered(30, { 2: 'A', 30: 'Z' }).trimEnd());
  await stageBlocks(r, 'a.txt', i => i === 1);
  assert.equal(r.git('show', ':a.txt'), numbered(30, { 30: 'Z' }).trimEnd());
});

/** Random unique-line edits; unique lines isolate the content logic from tick detection. */
function randomEdit(rand: ReturnType<typeof rng>, lines: string[]): string[] {
  const out: string[] = [];
  let n = 0;
  for (const l of lines) {
    const roll = rand.next();
    if (roll < 0.08) continue;
    if (roll < 0.16) out.push(`edit ${n++}`);
    else out.push(l);
    if (rand.bool(0.06)) out.push(`add ${n++}`, `add ${n++}`);
  }
  return out;
}

test('partial staging fuzz: 60 random files, staged content is exactly the ticked blocks', async () => {
  const r = new Repo();
  for (let seed = 1; seed <= 60; seed++) {
    const rand = rng(seed);
    const base = Array.from({ length: 5 + rand.int(60) }, (_, i) => `s${seed} l${i}`);
    const cur = randomEdit(rand, base);
    if (cur.length === 0 || cur.join() === base.join()) continue;
    r.commit(`s${seed}`, { 'f.txt': base.join('\n') + '\n' });
    r.write('f.txt', cur.join('\n') + '\n');
    const picks = Array.from({ length: 200 }, () => rand.bool());
    const s = await stageBlocks(r, 'f.txt', i => picks[i]);
    // Independent expectation: replay the ticked blocks from the bottom up
    const expected = [...base];
    for (const b of [...s.blocks].reverse()) {
      if (b.staged) expected.splice(b.leftStart - 1, b.delCount, ...cur.slice(b.rightStart - 1, b.rightStart - 1 + b.addCount));
    }
    assert.equal(r.git('show', ':f.txt'), expected.map(l => l + '\n').join(''), `seed ${seed}`);
  }
});

test('inline diff fuzz: staging blocks one by one through patches ends at the working copy', async () => {
  const r = new Repo();
  for (let seed = 1; seed <= 25; seed++) {
    const rand = rng(seed * 7);
    const base = Array.from({ length: 10 + rand.int(40) }, (_, i) => `s${seed} l${i}`);
    const cur = randomEdit(rand, base);
    if (cur.length === 0 || cur.join() === base.join()) continue;
    r.commit(`s${seed}`, { 'f.txt': base.join('\n') + '\n' });
    r.write('f.txt', cur.join('\n') + '\n');
    for (let guard = 0; guard < 100; guard++) {
      const diff = r.git('diff', '--', 'f.txt');
      if (!diff) break;
      const hunks = web.inline.parseDiff(diff);
      const h = hunks[rand.int(hunks.length)];
      await r.service.applyHunkPatch(web.inline.constructBlockPatch('f.txt', h, h.blocks[rand.int(h.blocks.length)]));
    }
    assert.equal(r.git('show', ':f.txt'), cur.join('\n') + '\n', `seed ${seed}`);
  }
});

// --- Diff, rollback, unstage ---

test('diff: a tracked file is not confused with an untracked file of the same name in a folder', async () => {
  const r = new Repo();
  r.commit('base', { 'index.ts': 'root\n' });
  r.write('index.ts', 'root changed\n').write('demo/index.ts', 'untracked demo\n');
  assert.match(await r.service.getFileDiff('index.ts'), /\+root changed/);
});

test('diff: a staged file is shown before the first commit exists', async () => {
  const r = new Repo();
  r.write('a.txt', 'hello\n');
  r.git('add', 'a.txt');
  assert.match(await r.service.getFileDiff('a.txt'), /\+hello/);
});

test('rollback: a newly added file together with a modified one', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.write('a.txt', 'broken\n').write('new.txt', 'n\n');
  r.git('add', 'new.txt');
  await r.service.rollbackFiles(['a.txt', 'new.txt']);
  assert.equal(r.read('a.txt'), 'a\n');
  assert.equal(r.git('ls-files', 'new.txt'), '');
});

test('rollback: a renamed file goes back to its old name', async () => {
  const r = new Repo();
  r.commit('base', { 'old.txt': numbered(20) });
  r.git('mv', 'old.txt', 'new.txt');
  const paths = (await r.service.getStatus()).map((s: any) => s.path);
  await r.service.rollbackFiles(paths);
  assert.deepEqual(r.porcelain(), []);
});

test('unstage: unticking a renamed file unstages both halves', async () => {
  const r = new Repo();
  r.commit('base', { 'old.txt': numbered(20), 'b.txt': 'b\n' });
  r.git('mv', 'old.txt', 'new.txt');
  await r.service.unstageFiles(['new.txt']);
  assert.equal(r.git('diff', '--cached', '--name-only'), '');
});

test('skipped files: listed with their real, non-ASCII name', async () => {
  const r = new Repo();
  r.commit('base', { 'cấu hình.env': 'a\n' });
  await r.service.skipFile('cấu hình.env');
  assert.deepEqual((await r.service.getSkippedFiles()).map((f: any) => f.path), ['cấu hình.env']);
});

test('index.lock: a lock held by a running git command is never deleted', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const lock = path.join(r.dir, '.git/index.lock');
  // `git commit -a` holds the lock while a slow pre-commit hook (lint, tests) runs
  fs.writeFileSync(lock, '');
  const old = Date.now() / 1000 - 8;
  fs.utimesSync(lock, old, old);
  r.write('b.txt', 'b2\n');
  await r.service.stageFile('b.txt').catch(() => {});
  assert.ok(fs.existsSync(lock));
});

test('opened in a sub-folder of the repository: status paths can be staged', async () => {
  const r = new Repo();
  r.commit('base', { 'apps/web/a.txt': 'a\n' });
  r.write('apps/web/a.txt', 'b\n');
  const svc = new ext.GitService(path.join(r.dir, 'apps/web'));
  await svc.stageFiles((await svc.getStatus()).map((s: any) => s.path));
  assert.equal(r.git('diff', '--cached', '--name-only').trim(), 'apps/web/a.txt');
});

test('changelists: committing one list leaves files staged for another list alone', async () => {
  const r = new Repo();
  r.commit('base', { 'feature.txt': 'a\n', 'hotfix.txt': 'a\n', '.gitignore': '.vscode\n' });
  r.write('feature.txt', 'b\n').write('hotfix.txt', 'b\n');
  r.git('add', 'feature.txt');
  const tree = new ext.ChangelistTreeProvider(r.service, r.dir);
  await tree.createChangelist('Hotfix');
  tree.moveFiles(['hotfix.txt'], 'Hotfix');
  ui.input = 'hotfix';
  await tree.commitChangelist('Hotfix');
  ui.input = undefined;
  assert.deepEqual(r.filesIn(), ['hotfix.txt']);
});

test('commit panel: 5000 changed files refresh in under 5 seconds', async () => {
  const r = new Repo();
  const all = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`d${i % 50}/f${i}.txt`, 'a\n']));
  r.commit('base', all);
  for (const f of Object.keys(all)) r.write(f, 'b\n');
  const t = Date.now();
  const p = await openCommitPanel(r);
  assert.equal(p.status().files.length, 5000);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});
