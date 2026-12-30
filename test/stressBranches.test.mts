// Conflicts, rebase, push/pull and history in the shapes production repositories take.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { Repo, ext, ui, web, fakeWebview, openCommitPanel, openReview, stageBlocks, rng } from './helpers/jetgit.mts';

const lines = (n: number, edit: Record<number, string> = {}, eol = '\n') =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join(eol) + eol;

/** master and feature both change f.txt line 2, so joining them conflicts. */
function diverged(file = 'f.txt'): Repo {
  const r = new Repo();
  r.commit('base', { [file]: lines(9) });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('feature edit', { [file]: lines(9, { 2: 'FEATURE' }) });
  r.git('checkout', '-q', 'master');
  r.commit('master edit', { [file]: lines(9, { 2: 'MASTER' }) });
  return r;
}

/** A clone with an upstream, plus a colleague's clone of the same remote. */
function team() {
  const remote = new Repo(undefined, true, ['--bare']);
  const me = new Repo();
  me.commit('base', { 'f.txt': lines(9) });
  me.git('remote', 'add', 'origin', remote.dir);
  me.git('push', '-q', '-u', 'origin', 'master');
  const mate = new Repo(me.sub(), false);
  mate.git('clone', '-q', remote.dir, '.');
  return { remote, me, mate };
}

const host = (r: Repo, service = r.service) => ({ gitService: service, loadInitialData() {}, updateGraph() {}, view: fakeWebview().view, openPushDialog() {} });

// --- Conflicts ---

test('conflict: accept yours / theirs on a file with a non-ASCII name', async () => {
  const r = diverged('tài liệu.txt');
  assert.equal(r.try('merge', 'feature').ok, false);
  const info = await r.service.getConflictInfo();
  assert.deepEqual(info.conflicts.map((c: any) => c.path), ['tài liệu.txt']);
  await r.service.acceptTheirs(info.conflicts[0].path);
  assert.equal(r.read('tài liệu.txt'), lines(9, { 2: 'FEATURE' }));
});

for (const side of ['Yours', 'Theirs']) {
  test(`conflict: changed here, deleted there: accept ${side}`, async () => {
    const r = new Repo();
    r.commit('base', { 'f.txt': 'a\n' });
    r.git('checkout', '-q', '-b', 'feature');
    r.git('rm', '-q', 'f.txt');
    r.commit('delete');
    r.git('checkout', '-q', 'master');
    r.commit('change', { 'f.txt': 'b\n' });
    r.try('merge', 'feature');
    await r.service[`accept${side}`]('f.txt');
    assert.equal((await r.service.getConflictInfo()).hasConflicts, false);
    assert.equal(r.exists('f.txt'), side === 'Yours');
  });

  test(`conflict: both sides rename the same file differently: accept ${side} everywhere`, async () => {
    const r = new Repo();
    r.commit('base', { 'old.txt': lines(20) });
    r.git('checkout', '-q', '-b', 'feature');
    r.git('mv', 'old.txt', 'theirs.txt');
    r.commit('rename theirs');
    r.git('checkout', '-q', 'master');
    r.git('mv', 'old.txt', 'yours.txt');
    r.commit('rename yours');
    r.try('merge', 'feature');
    for (const c of (await r.service.getConflictInfo()).conflicts) await r.service[`accept${side}`](c.path);
    assert.equal((await r.service.getConflictInfo()).hasConflicts, false);
    assert.deepEqual(r.git('ls-files').trim().split('\n'), [side === 'Yours' ? 'yours.txt' : 'theirs.txt']);
  });
}

test('conflict: binary file added on both sides', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('theirs', { 'logo.png': Buffer.from([0x89, 0x50, 0, 1, 0xff]) });
  r.git('checkout', '-q', 'master');
  r.commit('yours', { 'logo.png': Buffer.from([0x89, 0x50, 0, 2, 0xfe]) });
  r.try('merge', 'feature');
  await r.service.acceptTheirs('logo.png');
  assert.deepEqual([...fs.readFileSync(path.join(r.dir, 'logo.png'))], [0x89, 0x50, 0, 1, 0xff]);
});

test('conflict: during a rebase "yours" is the branch being rebased', async () => {
  const r = diverged();
  r.git('checkout', '-q', 'feature');
  r.try('rebase', 'master');
  await r.service.acceptYours('f.txt');
  assert.equal(r.read('f.txt'), lines(9, { 2: 'FEATURE' }));
});

test('conflict: a merge in a linked worktree is recognised', async () => {
  const r = diverged();
  const wt = new Repo(r.sub(), false);
  r.git('worktree', 'add', '-q', '-b', 'wt', wt.dir, 'master');
  assert.equal(wt.try('merge', 'feature').ok, false);
  const info = await wt.service.getConflictInfo();
  assert.equal(info.isMerging, true);
  assert.equal(info.theirsBranch, 'feature');
});

test('conflict: a rebase in a linked worktree can be aborted', async () => {
  const r = diverged();
  const wt = new Repo(r.sub(), false);
  r.git('worktree', 'add', '-q', wt.dir, 'feature');
  assert.equal(wt.try('rebase', 'master').ok, false);
  await wt.service.abortMerge();
  assert.equal(wt.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feature');
});

test('conflict: a revert can be aborted', async () => {
  const r = new Repo();
  r.commit('base', { 'f.txt': lines(9) });
  const bad = r.commit('bad', { 'f.txt': lines(9, { 2: 'BAD' }) });
  r.commit('later', { 'f.txt': lines(9, { 2: 'LATER' }) });
  assert.equal(r.try('revert', '--no-edit', bad).ok, false);
  await r.service.abortMerge();
  assert.deepEqual(r.porcelain(), []);
  assert.equal(fs.existsSync(path.join(r.dir, '.git/REVERT_HEAD')), false);
});

test('conflict: a cherry-pick can be aborted', async () => {
  const r = diverged();
  assert.equal(r.try('cherry-pick', 'feature').ok, false);
  await r.service.abortMerge();
  assert.deepEqual(r.porcelain(), []);
});

test('conflict: working from a sub-folder of the repository', async () => {
  const r = diverged('apps/web/f.txt');
  r.try('merge', 'feature');
  const svc = new ext.GitService(path.join(r.dir, 'apps/web'));
  const info = await svc.getConflictInfo();
  assert.equal(info.isMerging, true);
  await svc.acceptTheirs(info.conflicts[0].path);
  assert.equal(r.read('apps/web/f.txt'), lines(9, { 2: 'FEATURE' }));
});

test('conflict: resolving in the merge editor keeps CRLF line endings', async () => {
  const r = new Repo();
  r.git('config', 'core.autocrlf', 'false');
  r.commit('base', { 'f.txt': lines(9, {}, '\r\n') });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('theirs', { 'f.txt': lines(9, { 2: 'FEATURE' }, '\r\n') });
  r.git('checkout', '-q', 'master');
  r.commit('yours', { 'f.txt': lines(9, { 2: 'MASTER' }, '\r\n') });
  r.try('merge', 'feature');
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  await ext.MergeEditorPanel.createOrShow({ path: '/ext' }, r.service, 'f.txt');
  await wv.send({ type: 'ready' });
  // What the webview sends back: one text line per editor row, joined with \n (getMergedContent)
  const rows = wv.last('loadMergeData').hunks.flatMap((h: any) => h.commonLines ?? h.theirsLines);
  await wv.send({ type: 'applyMerge', payload: { filePath: 'f.txt', content: rows.join('\n'), remainingConflicts: 0 } });
  ext.MergeEditorPanel.currentPanel = undefined;
  assert.equal(r.read('f.txt'), lines(9, { 2: 'FEATURE' }, '\r\n'));
});

/** The blame of one side in the merge editor: the summary of the commit of each line. */
async function sideBlame(r: Repo, file: string, side: string) {
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  ext.MergeEditorPanel.currentPanel = undefined;
  await ext.MergeEditorPanel.createOrShow({ path: '/ext' }, r.service, file);
  await wv.send({ type: 'showBlame', payload: { filePath: file, side } });
  ext.MergeEditorPanel.currentPanel = undefined;
  const { blame } = wv.last('mergeBlame');
  return blame && blame.rows.map((i: number) => blame.commits[i].details.split('\n')[0]);
}
const blamed = (n: number, base: string, changed: Record<number, string>) =>
  Array.from({ length: n }, (_, i) => changed[i + 1] ?? base);

/** master and feature both change line 2; feature also changes line 8. */
function twoSides() {
  const r = new Repo();
  r.commit('base', { 'f.txt': lines(9) });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('theirs', { 'f.txt': lines(9, { 2: 'FEATURE' }) });
  r.commit('theirs again', { 'f.txt': lines(9, { 2: 'FEATURE', 8: 'EIGHT' }) });
  r.git('checkout', '-q', 'master');
  r.commit('yours', { 'f.txt': lines(9, { 2: 'MASTER' }) });
  return r;
}

test('conflict: the blame of a side is read once for each time the file is opened', async () => {
  const r = twoSides();
  r.try('merge', 'feature');
  const service = r.service;
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  ext.MergeEditorPanel.currentPanel = undefined;
  await ext.MergeEditorPanel.createOrShow({ path: '/ext' }, service, 'f.txt');
  await wv.send({ type: 'ready' });
  let runs = 0;
  const exec = service.exec;
  service.exec = function (args: string[], ...rest: any[]) {
    if (args[2] === '-q' && args[3] === ':2:f.txt') runs++;
    return exec.call(this, args, ...rest);
  };
  const payload = { filePath: 'f.txt', side: 'left' };
  await wv.send({ type: 'prepareBlame', payload });
  assert.equal(wv.last('mergeBlame'), undefined, 'preparing shows nothing');
  for (let i = 0; i < 3; i++) await wv.send({ type: 'showBlame', payload });
  assert.equal(wv.last('mergeBlame').blame.rows.length, 9);
  assert.equal(runs, 1);
  await wv.send({ type: 'ready' });
  await wv.send({ type: 'showBlame', payload });
  assert.equal(runs, 2, 'the file may have other sides when it is opened again');
  service.exec = exec;
  ext.MergeEditorPanel.currentPanel = undefined;
});

test('conflict: the merge editor asks before it closes with changes or applies with conflicts', async () => {
  const r = twoSides();
  r.try('merge', 'feature');
  const wv = fakeWebview();
  let closed = 0;
  wv.view.dispose = () => { closed++; };
  ui.newPanel = () => wv.view;
  ext.MergeEditorPanel.currentPanel = undefined;
  await ext.MergeEditorPanel.createOrShow({ path: '/ext' }, r.service, 'f.txt');
  await wv.send({ type: 'ready' });
  const before = r.read('f.txt');
  const answer = ui.answer;
  const cancel = (hasChanges: boolean) => wv.send({ type: 'cancelMerge', payload: { hasChanges } });
  const apply = () => wv.send({ type: 'applyMerge', payload: { filePath: 'f.txt', content: 'merged\n', remainingConflicts: 1 } });

  ui.shown.length = 0;
  ui.answer = () => undefined;
  await cancel(true);
  await apply();
  assert.equal(closed, 0);
  assert.equal(r.read('f.txt'), before);
  assert.deepEqual(ui.shown.map(s => s.level), ['warn', 'warn']);

  await cancel(false);
  assert.equal(closed, 1, 'nothing to lose, nothing to ask');
  assert.equal(ui.shown.length, 2);
  ui.answer = (_text, buttons) => buttons[0];
  await cancel(true);
  assert.equal(closed, 2);
  assert.equal(r.read('f.txt'), before);
  await apply();
  assert.equal(closed, 3);
  assert.equal(r.read('f.txt'), 'merged\n');
  ui.answer = answer;
  ext.MergeEditorPanel.currentPanel = undefined;
});

test('conflict: jumping to the source finds the line between the conflict markers', async () => {
  const r = twoSides();
  r.try('merge', 'feature');
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  ext.MergeEditorPanel.currentPanel = undefined;
  await ext.MergeEditorPanel.createOrShow({ path: '/ext' }, r.service, 'f.txt');
  ui.commands.length = 0;
  const around = { first: 0, lines: lines(9).split('\n') };
  await wv.send({ type: 'jumpToSource', payload: { filePath: 'f.txt', line: 2, around } });
  const [open] = ui.commands;
  assert.equal(open.id, 'vscode.open');
  assert.ok(open.args[0].path.endsWith('/f.txt'));

  const at = web.merge.lineOnDisk;
  const onDisk = r.read('f.txt').split('\n');
  const third = onDisk.indexOf(around.lines[2]);
  assert.ok(third > 2, 'the markers move the lines');
  assert.equal(at(onDisk, 2, around), third);
  const near = (first: number, ...lines: string[]) => ({ first, lines });
  assert.equal(at(['name', '},', 'code', '},'], 3, near(2, 'code', '},')), 3, 'the closest of equal lines');
  assert.equal(at(['new', 'new', 'above', 'changed', '},'], 1, near(0, 'above', 'before', '},')), 3, 'beside a line both have');
  assert.equal(at(['a', 'b'], 9, near(9, 'typed, not saved')), 1);
  ext.MergeEditorPanel.currentPanel = undefined;
});

test('conflict: the merge windows come back after a reload only while there is a conflict', async () => {
  const r = twoSides();
  r.try('merge', 'feature');
  const uri = { path: '/ext' };
  const reopen = async (state?: any) => {
    ext.MergeEditorPanel.currentPanel = ext.ConflictsDialogPanel.currentPanel = undefined;
    const [list, editor] = [fakeWebview(), fakeWebview()];
    const closed: string[] = [];
    list.view.dispose = () => { closed.push('list'); };
    editor.view.dispose = () => { closed.push('editor'); };
    await ext.ConflictsDialogPanel.restore(list.view, uri, r.service);
    await ext.MergeEditorPanel.restore(editor.view, state, uri, r.service);
    await list.send({ type: 'ready' });
    await editor.send({ type: 'ready' });
    return { list, editor, closed };
  };
  const open = await reopen({ filePath: 'f.txt' });
  assert.deepEqual(open.closed, []);
  assert.equal(open.list.last('updateConflictInfo').conflicts[0].path, 'f.txt');
  assert.equal(open.editor.last('loadMergeData').filePath, 'f.txt');
  // Another one is open already, or the webview had saved nothing
  const second = fakeWebview();
  let closed = false;
  second.view.dispose = () => { closed = true; };
  await ext.MergeEditorPanel.restore(second.view, { filePath: 'f.txt' }, uri, r.service);
  assert.equal(closed, true);
  assert.deepEqual((await reopen()).closed, ['editor']);

  r.write('f.txt', lines(9));
  r.git('add', 'f.txt');
  assert.deepEqual((await reopen({ filePath: 'f.txt' })).closed, ['list', 'editor']);
  ext.MergeEditorPanel.currentPanel = ext.ConflictsDialogPanel.currentPanel = undefined;
});

test('conflict: each side of a merge has its own blame', async () => {
  const r = twoSides();
  r.try('merge', 'feature');
  assert.deepEqual(await sideBlame(r, 'f.txt', 'left'), blamed(9, 'base', { 2: 'yours' }));
  assert.deepEqual(await sideBlame(r, 'f.txt', 'right'), blamed(9, 'base', { 2: 'theirs', 8: 'theirs again' }));
});

test('conflict: the blame follows the sides of a rebase, a cherry-pick and a stash', async () => {
  const rebase = twoSides();
  rebase.git('checkout', '-q', 'feature');
  rebase.try('rebase', 'master');
  assert.deepEqual(await sideBlame(rebase, 'f.txt', 'left'), blamed(9, 'base', { 2: 'theirs' }), 'the commit being replayed');
  assert.deepEqual(await sideBlame(rebase, 'f.txt', 'right'), blamed(9, 'base', { 2: 'yours' }));

  const pick = twoSides();
  pick.try('cherry-pick', 'feature~1');
  assert.deepEqual(await sideBlame(pick, 'f.txt', 'right'), blamed(9, 'base', { 2: 'theirs' }));

  const stash = new Repo();
  stash.commit('base', { 'f.txt': lines(9) });
  stash.write('f.txt', lines(9, { 2: 'STASHED' }));
  stash.git('stash', 'push', '-m', 'my work');
  stash.commit('other', { 'f.txt': lines(9, { 2: 'OTHER' }) });
  stash.try('stash', 'pop');
  assert.deepEqual(await sideBlame(stash, 'f.txt', 'left'), blamed(9, 'base', { 2: 'other' }));
  assert.match((await sideBlame(stash, 'f.txt', 'right'))[1], /my work/);
});

test('conflict: blame finds a renamed side, and says when there is none', async () => {
  const r = twoSides();
  r.git('mv', 'f.txt', 'moved.txt');
  r.commit('rename');
  r.try('merge', 'feature');
  assert.deepEqual(await sideBlame(r, 'moved.txt', 'right'), blamed(9, 'base', { 2: 'theirs', 8: 'theirs again' }));

  const squash = twoSides();
  squash.try('merge', '--squash', 'feature');
  ui.shown.length = 0;
  assert.equal(await sideBlame(squash, 'f.txt', 'right'), null);
  assert.match(ui.shown.map(s => s.text).join(), /no blame/);
});

test('conflict: popping a stash that conflicts offers to resolve it', async () => {
  const r = new Repo();
  r.commit('base', { 'f.txt': lines(9) });
  r.write('f.txt', lines(9, { 2: 'STASHED' }));
  r.git('stash');
  r.commit('other', { 'f.txt': lines(9, { 2: 'OTHER' }) });
  const p = await openCommitPanel(r);
  await p.send('stashPop', 'stash@{0}');
  assert.deepEqual(p.errors(), []);
  assert.match(ui.shown.map(s => s.text).join(), /merge conflicts/);
  assert.match(r.git('stash', 'list'), /stash@\{0\}/);
});

test('smart merge: local edits are stashed, merged and restored', async () => {
  const r = new Repo();
  r.commit('base', { 'f.txt': lines(30) });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('theirs', { 'f.txt': lines(30, { 2: 'THEIRS' }) });
  r.git('checkout', '-q', 'master');
  r.write('f.txt', lines(30, { 28: 'LOCAL' }));
  ui.answer = (_t, buttons) => buttons.find(b => b === 'Smart Merge');
  await ext.conflictResolution.handleMergeWithConflictResolution(r.service, 'feature', () => {});
  ui.answer = () => undefined;
  assert.equal(r.read('f.txt'), lines(30, { 2: 'THEIRS', 28: 'LOCAL' }));
  assert.equal(r.git('stash', 'list'), '');
});

test('smart checkout: an untracked file in the way is stashed, not lost', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('adds', { 'notes.md': 'theirs\n' });
  r.git('checkout', '-q', 'master');
  r.write('notes.md', 'my notes\n');
  ui.answer = (_t, buttons) => buttons.find(b => b === 'Stash & Checkout');
  await ext.conflictResolution.handleCheckoutWithConflictResolution(r.service, 'feature', () => {});
  ui.answer = () => undefined;
  assert.equal(r.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feature');
  assert.equal(r.git('show', 'stash@{0}^3:notes.md'), 'my notes\n');
});

test('dirty tree is recognised when git speaks another language', async t => {
  const r = diverged();
  r.write('f.txt', 'dirty\n');
  process.env.LC_ALL = 'fr_FR.UTF-8';
  try {
    const raw = r.try('checkout', 'feature').out;
    if (/Your local changes/.test(raw)) return t.skip('git was built without translations');
    const err = await r.service.checkout('feature').then(() => null, (e: any) => e);
    assert.equal(ext.conflictUtils.isDirtyTreeConflict(err.message), true, err.message);
  } finally {
    process.env.LC_ALL = 'en_US.UTF-8';
  }
});

// --- Interactive rebase ---

const rebaseItems = async (r: Repo, base: string) => r.git('log', '--reverse', '--format=%H %s', `${base}..HEAD`).trim().split('\n')
  .map(l => ({ action: 'pick', hash: l.slice(0, 40), message: l.slice(41) }));

test('interactive rebase: the panel lists only the commits after the base, not other branches', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n' });
  r.git('checkout', '-q', '-b', 'someone-else');
  r.commit('not mine', { 'x.txt': 'x\n' });
  r.git('checkout', '-q', 'master');
  r.commit('one', { 'b.txt': 'b\n' });
  r.commit('two', { 'c.txt': 'c\n' });
  assert.deepEqual((await r.service.getLogRange(base)).map((c: any) => c.subject), ['two', 'one']);
});

test('compare branches: shows only the commits missing from the other branch', async () => {
  const r = diverged();
  assert.deepEqual((await r.service.getLog({ branch: 'master..feature', all: false })).map((c: any) => c.subject), ['feature edit']);
});

test('interactive rebase: reorder, drop and fixup over ten commits', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n' });
  for (let i = 1; i <= 10; i++) r.commit(`c${i}`, { [`f${i}.txt`]: `${i}\n` });
  const items = await rebaseItems(r, base);
  items[3].action = 'drop';
  items[5].action = 'fixup';
  [items[8], items[9]] = [items[9], items[8]];
  assert.deepEqual(await new ext.RebaseHandler(r.dir).executeRebase(base, items), { success: true });
  assert.equal(r.git('log', '--reverse', '--format=%s').trim().split('\n').join(), 'base,c1,c2,c3,c5,c7,c8,c10,c9');
  assert.equal(r.exists('f4.txt'), false);
  assert.equal(r.exists('f6.txt'), true);
});

test('interactive rebase: reword uses the message typed in the panel', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n' });
  r.commit('typo', { 'b.txt': 'b\n' });
  const items = await rebaseItems(r, base);
  Object.assign(items[0], { action: 'reword', message: 'Fixed message' });
  const res = await new ext.RebaseHandler(r.dir).executeRebase(base, items);
  assert.equal(res.success, true, res.error);
  assert.equal(r.git('log', '-1', '--format=%s').trim(), 'Fixed message');
});

test('interactive rebase: squash works without a terminal editor', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n' });
  r.commit('one', { 'b.txt': 'b\n' });
  r.commit('two', { 'c.txt': 'c\n' });
  const items = await rebaseItems(r, base);
  Object.assign(items[1], { action: 'squash', message: 'one and two' });
  const res = await new ext.RebaseHandler(r.dir).executeRebase(base, items);
  assert.equal(res.success, true, res.error);
  assert.deepEqual(r.filesIn(), ['b.txt', 'c.txt']);
});

test('interactive rebase: stopping at an "edit" commit is not reported as completed', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n' });
  r.commit('one', { 'b.txt': 'b\n' });
  r.commit('two', { 'c.txt': 'c\n' });
  const items = await rebaseItems(r, base);
  items[0].action = 'edit';
  const h = new ext.RebaseHandler(r.dir);
  const res = await h.executeRebase(base, items);
  assert.equal(await h.isRebaseInProgress(), true);
  assert.notDeepEqual(res, { success: true });
});

test('interactive rebase from a commit includes that commit, so it can be dropped or reworded', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  const target = r.commit('drop me', { 'b.txt': 'b\n' });
  r.commit('tip', { 'c.txt': 'c\n' });
  ui.commands.length = 0;
  await ext.handleCommitAction('dropCommit', { hash: target }, host(r));
  const base = ui.commands.find(c => c.id === 'jetgit.interactiveRebase')!.args[0];
  // The panel rebases `base..HEAD`
  assert.match(r.git('log', '--format=%s', `${base}..HEAD`), /drop me/);
});

test('interactive rebase: a two-stop conflict can be resolved and continued', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'f.txt': 'a\n' });
  r.commit('one', { 'f.txt': 'b\n' });
  r.commit('two', { 'f.txt': 'c\n' });
  const items = (await rebaseItems(r, base)).reverse();
  const h = new ext.RebaseHandler(r.dir);
  assert.equal((await h.executeRebase(base, items)).error, 'conflict');
  r.write('f.txt', 'c\n').git('add', 'f.txt');
  assert.equal((await h.continueRebase()).success, false);
  r.write('f.txt', 'b\n').git('add', 'f.txt');
  assert.equal((await h.continueRebase()).success, true);
  assert.equal(await h.isRebaseInProgress(), false);
});

// --- Remotes ---

test('push: a branch tracking a differently named remote branch pushes to it', async () => {
  const { me, remote } = team();
  me.git('checkout', '-q', '-b', 'dev-local');
  me.git('push', '-q', '-u', 'origin', 'dev-local:team/dev');
  me.commit('more', { 'x.txt': 'x\n' });
  const info = await me.service.getPushInfo();
  assert.equal(info.remoteBranch, 'team/dev');
  // The push dialog sends back the values it was given
  await me.service.push(info.currentBranch, false, info.isNew, info.remote, false, info.remoteBranch);
  assert.equal(remote.head('team/dev'), me.head());
});

test('push: the dialog lists files with spaces and renamed files by their real path', async () => {
  const { me } = team();
  me.commit('docs', { 'my docs/read me.txt': 'x\n' });
  const info = await me.service.getPushInfo();
  assert.deepEqual(info.totalFiles.map((f: any) => f.path), ['my docs/read me.txt']);
});

test('push: a colleague pushed first: rejected, recognised, and force-with-lease does not overwrite', async () => {
  const { me, mate, remote } = team();
  mate.commit('mate', { 'm.txt': 'm\n' });
  mate.git('push', '-q');
  me.commit('mine', { 'n.txt': 'n\n' });
  const err = await me.service.push('master').then(() => null, (e: any) => e);
  assert.equal(ext.conflictUtils.isPushRejectedError(err.message), true);
  await assert.rejects(me.service.push('master', true));
  assert.equal(remote.head('master'), mate.head());
});

test('push: detached HEAD gives a usable answer instead of a broken refspec', async () => {
  const { me } = team();
  me.git('checkout', '-q', '--detach');
  me.commit('detached work', { 'd.txt': 'd\n' });
  const info = await me.service.getPushInfo();
  assert.equal(me.try('check-ref-format', '--branch', info.remoteBranch).ok, true, `target: ${info.remoteBranch}`);
});

test('pull: diverged branch without pull.rebase / pull.ff configured', async () => {
  const { me, mate } = team();
  mate.commit('mate', { 'm.txt': 'm\n' });
  mate.git('push', '-q');
  me.commit('mine', { 'n.txt': 'n\n' });
  await me.service.pull();
  assert.ok(me.exists('m.txt') && me.exists('n.txt'));
});

test('pull: updating a branch that is not checked out', async () => {
  const { me, mate } = team();
  me.git('checkout', '-q', '-b', 'work');
  mate.commit('mate', { 'm.txt': 'm\n' });
  mate.git('push', '-q');
  await me.service.pull('master');
  assert.equal(me.head('master'), mate.head());
  assert.equal(me.git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'work');
});

test('fetch: a single branch that was force-pushed', async () => {
  const { me, mate } = team();
  mate.git('commit', '-q', '--amend', '-m', 'rewritten');
  mate.git('push', '-q', '--force');
  await me.service.fetchSingleBranch('origin', 'master');
  assert.equal(me.head('origin/master'), mate.head());
});

test('fetch all: one dead remote does not stop the others', async () => {
  const { me, mate } = team();
  me.git('remote', 'add', 'dead', '/no/such/repo.git');
  mate.commit('mate', { 'm.txt': 'm\n' });
  mate.git('push', '-q');
  const res = await me.service.smartFetchAll();
  assert.deepEqual(res.successful, ['origin']);
  assert.equal(me.head('origin/master'), mate.head());
});

test('branches: ahead/behind, deleted upstream, slashes and emoji', async () => {
  const { me, mate } = team();
  mate.commit('m1', { 'm.txt': '1\n' });
  mate.commit('m2', { 'm.txt': '2\n' });
  mate.git('push', '-q');
  me.commit('mine', { 'n.txt': 'n\n' });
  me.git('push', '-q', 'origin', 'HEAD:refs/heads/feature/deep/tính-năng-🚀');
  me.git('branch', '-q', '--track', 'gone', 'origin/feature/deep/tính-năng-🚀');
  mate.git('push', '-q', 'origin', '--delete', 'feature/deep/tính-năng-🚀');
  me.git('fetch', '-q', '--prune');
  const all = await me.service.getBranches();
  const master = all.find((b: any) => b.name === 'master');
  assert.deepEqual([master.ahead, master.behind, master.current], [1, 2, true]);
  assert.equal(all.find((b: any) => b.name === 'gone').ahead, undefined);
});

test('merge: a branch that shares its name with a tag', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.git('tag', 'release');
  r.git('checkout', '-q', '-b', 'release');
  r.commit('hotfix', { 'fix.txt': 'x\n' });
  r.git('checkout', '-q', 'master');
  await r.service.merge('release');
  assert.equal(r.exists('fix.txt'), true);
});

test('credentials: "remember" does not write the token into .git/config', async () => {
  const { me } = team();
  me.git('remote', 'set-url', 'origin', 'https://127.0.0.1:1/x.git');
  await ext.handleRemoteAction('saveGitCredentials', { remote: 'origin', authType: 'token', username: 'dev', token: 'tok-1234', remember: true }, host(me));
  assert.doesNotMatch(me.read('.git/config'), /tok-1234/);
});

// --- History ---

test('log: a merge commit lists the files it brought in', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('feat', { 'feat.txt': 'f\n' });
  r.git('checkout', '-q', 'master');
  r.commit('m', { 'm.txt': 'm\n' });
  r.git('merge', '-q', '--no-edit', 'feature');
  assert.deepEqual((await r.service.getCommitFiles(r.head())).map((f: any) => f.path), ['feat.txt']);
});

test('log: the first commit of a repository lists its files', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  assert.deepEqual((await r.service.getCommitFiles(r.head())).map((f: any) => f.path), ['a.txt']);
});

test('log: files of a commit keep non-ASCII names and rename sources', async () => {
  const r = new Repo();
  r.commit('base', { 'cũ.txt': lines(20) });
  r.git('mv', 'cũ.txt', 'mới.txt');
  r.commit('rename');
  assert.deepEqual(await r.service.getCommitFiles(r.head()), [{ status: 'R', path: 'mới.txt', oldPath: 'cũ.txt' }]);
});

test('log: a repository without commits is empty, not an error', async () => {
  assert.deepEqual(await new Repo().service.getLog({ maxCount: 10 }), []);
});

test('log: log.showSignature=true does not corrupt the list', async () => {
  const r = new Repo();
  r.commit('one', { 'a.txt': '1\n' });
  r.commit('two', { 'a.txt': '2\n' });
  r.git('config', 'log.showSignature', 'true');
  assert.deepEqual((await r.service.getLog()).map((c: any) => c.subject), ['two', 'one']);
});

test('log: octopus merge, tags, multi-line bodies and stash refs', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  for (const b of ['x', 'y', 'z']) {
    r.git('checkout', '-q', '-b', b, 'master');
    r.commit(b, { [`${b}.txt`]: b });
  }
  r.git('checkout', '-q', 'master');
  r.git('merge', '-q', '-m', 'octopus\n\nbody | with \\ odd\n\nchars', 'x', 'y', 'z');
  r.git('tag', '-a', 'v1.0', '-m', 'release');
  r.write('a.txt', 'dirty\n').git('stash');
  const log = await r.service.getLog();
  assert.equal(log.length, 5);
  assert.equal(log[0].parents.length, 3); // master itself is an ancestor, so git drops it
  assert.match(log[0].body, /body \| with \\ odd/);
  assert.ok(log[0].refs.includes('tag: v1.0'));
});

test('blame: works in a SHA-256 repository', async t => {
  const r = new Repo(undefined, true, ['--object-format=sha256']);
  r.commit('base', { 'a.txt': 'one\ntwo\n' });
  assert.equal((await ext.blame.getBlame(r.dir, 'a.txt')).lines.length, 2);
});

test('blame: uncommitted lines, CRLF and lines that look like blame headers', async () => {
  const r = new Repo();
  r.commit('base', { 'b.txt': `one\r\n${'a'.repeat(40)} 1 1 1\nauthor Mallory\n` });
  r.write('b.txt', r.read('b.txt') + 'new\n');
  const { lines: out } = await ext.blame.getBlame(r.dir, 'b.txt');
  assert.deepEqual(out.map((l: any) => l.author), ['Test Dev', 'Test Dev', 'Test Dev', 'Not Committed Yet']);
});

test('blame: unsaved text is matched with the committed lines', async () => {
  const r = new Repo();
  r.commit('base', { 'src/a.txt': 'one\ntwo\n' });
  const { lines } = await ext.blame.getBlame(path.join(r.dir, 'src'), 'a.txt', { contents: 'one\nnew\ntwo\n' });
  assert.deepEqual(lines.map((l: any) => /^0+$/.test(l.hash)), [false, true, false]);
  assert.equal(r.read('src/a.txt'), 'one\ntwo\n');
});

const look = (colors: string, rest = {}) => ({ colors, nameWidth: 'fit', nameLength: 12, ellipsis: 'right', ...rest });

test('blame column: aligned cells, full dates, colors by age or author', () => {
  const line = (hash: string, author: string, authorDate: string) => ({ hash: hash.repeat(40), author, authorDate });
  const lines = [
    line('a', 'An', '2022-07-07T05:00:00Z'), line('b', 'VIETNAM\\somebody-long-name', '2024-11-17T05:00:00Z'),
    line('c', 'An', '2026-12-30T05:00:00Z'), line('0', 'Not Committed Yet', '2026-12-31T05:00:00Z'),
  ];
  const { cells, blank, uncommitted } = ext.blameStyle(lines, look('age'));
  const age = [...cells.values()] as any[];
  assert.equal(age.length, 3);
  assert.equal(new Set([...age, blank, uncommitted].map(c => c.text.length)).size, 1);
  assert.match(age[0].text, /^.07\/07\/22..An/);
  assert.equal(blank.text.trim(), '');
  assert.equal(blank.background, undefined);
  assert.equal(uncommitted.text.trim(), '');
  assert.equal(new Set([...age, uncommitted].map(c => c.background)).size, 4);
  assert.equal(ext.blameStyle(lines, look('none')).uncommitted.background, undefined);

  const author = [...ext.blameStyle(lines, look('author')).cells.values()] as any[];
  assert.equal(author[0].background, author[2].background);
  assert.notEqual(author[0].background, author[1].background);
  assert.ok([...ext.blameStyle(lines, look('none')).cells.values()].every((c: any) => c.background === undefined));
  assert.equal(ext.blameStyle([], look('age')).cells.size, 0);
});

test('blame column: names fit, or are cut on either side of a fixed width', () => {
  const lines = ['Nguyen Van An', 'An', 'Lê 👩‍💻 Thị Hồng'].map((author, i) =>
    ({ hash: String(i + 1).repeat(40), author, authorDate: '2026-12-30T05:00:00Z' }));
  const names = (rest: object) => {
    const { cells, blank, nameLength } = ext.blameStyle(lines, look('age', rest));
    const texts = [...cells.values(), blank].map((c: any) => [...c.text]);
    assert.ok(texts.every(t => t.length === nameLength + 12), 'every cell is as wide');
    return texts.slice(0, 2).map(t => t.slice(11, -1).join('').replace(/\u00a0/g, ' ').trim());
  };
  assert.deepEqual(names({}), ['Nguyen Van An', 'An']);
  assert.deepEqual(names({ nameWidth: 'fixed', nameLength: 8 }), ['Nguyen …', 'An']);
  assert.deepEqual(names({ nameWidth: 'fixed', nameLength: 8, ellipsis: 'left' }), ['… Van An', 'An']);
  assert.deepEqual(names({ nameWidth: 'fixed', nameLength: 20, ellipsis: 'left' }), ['Nguyen Van An', 'An']);
  const end = (ellipsis: string) =>
    [...ext.blameStyle(lines, look('age', { nameWidth: 'fixed', nameLength: 8, ellipsis })).cells.values()]
      .slice(0, 2).map((c: any) => c.text.slice(-9).replace(/\u00a0/g, ' '));
  assert.deepEqual(end('left'), ['… Van An ', '      An '], 'the ends of the names line up');
  assert.deepEqual(end('right'), ['Nguyen … ', 'An       '], 'the starts of the names line up');
});

test('blame column: follows edits without git', () => {
  const edit = (l1: number, c1: number, l2: number, c2: number, text: string) =>
    ({ range: { start: { line: l1, character: c1 }, end: { line: l2, character: c2 } }, text });
  const after = (...edits: any[]) => {
    const rows = ['a', 'b', 'c', 'd'];
    const touched = ext.followEdits(rows, edits);
    return [rows.join(','), touched && [...touched].sort().join(',')];
  };
  assert.deepEqual(after(edit(1, 3, 1, 3, 'x')), ['a,b,c,d', undefined], 'typing in a line');
  assert.deepEqual(after(edit(1, 5, 1, 5, '\n  ')), ['a,b,,c,d', ',b'], 'Enter at the end of a line');
  assert.deepEqual(after(edit(1, 0, 1, 0, '\n')), ['a,,b,c,d', ',b'], 'Enter at the start of a line');
  assert.deepEqual(after(edit(1, 0, 2, 0, '')), ['a,c,d', 'b,c'], 'a line cut out');
  assert.deepEqual(after(edit(1, 5, 2, 0, '')), ['a,b,d', 'b,c'], 'Backspace joins two lines');
  assert.deepEqual(after(edit(0, 2, 0, 2, '\r\n'), edit(2, 2, 2, 2, '\r\n')), ['a,,b,c,,d', ',a,c'], 'two cursors');

  // Any edits: one row per line, and a line that was not touched keeps its commit
  const { int } = rng(7);
  for (let round = 0; round < 400; round++) {
    const text = Array.from({ length: 1 + int(12) }, (_, i) => String.fromCharCode(65 + i).repeat(5));
    const rows = text.map(t => t);
    let now = text;
    for (let k = 0; k < 6; k++) {
      const l1 = int(now.length), l2 = Math.min(now.length - 1, l1 + int(3));
      const c1 = int(now[l1].length + 1), c2 = l1 === l2 ? c1 + int(now[l2].length - c1 + 1) : int(now[l2].length + 1);
      const insert = ['', 'x', '\n', '\nyy\n', 'z\n'][int(5)];
      const head = [...now.slice(0, l1), now[l1].slice(0, c1)].join('\n');
      const tail = [now[l2].slice(c2), ...now.slice(l2 + 1)].join('\n');
      now = (head + insert + tail).split('\n');
      ext.followEdits(rows, [edit(l1, c1, l2, c2, insert)]);
      assert.equal(rows.length, now.length);
      now.forEach((t, i) => {
        if (text.includes(t) && now.filter(o => o === t).length === 1) assert.equal(rows[i], t);
      });
    }
  }
});

test('merge editor: the panes line up at every change', () => {
  const { LineMap, anchorOffset, scrollTopFor } = web.scrollSync;
  const { int } = rng(11);
  for (let round = 0; round < 300; round++) {
    // A change is always followed by lines that are the same on both sides
    const hunks = Array.from({ length: 1 + int(30) }, (_, i) => {
      if (i % 2 === 0) { const n = 1 + int(40); return { center: n, side: n }; }
      return { center: int(4) ? int(6) : 0, side: int(8) ? int(30) : 1000 };
    });
    const map = new LineMap(hunks);
    let center = 0, side = 0;
    for (const [i, h] of hunks.entries()) {
      // Lines after a longer block catch up gradually; an insertion at the very end shares its place with the end
      const isChange = i % 2 === 1;
      const atEnd = i === hunks.length - 1 && h.center === 0;
      if (isChange && !atEnd) assert.ok(Math.abs(map.toSide(center) - side) < 1e-6, 'a change starts at its start');
      center += h.center;
      side += h.side;
    }
    assert.ok(Math.abs(map.toSide(center) - side) < 1e-6, 'both end together');
    let before = -1;
    for (let c = 0; c <= center; c += 0.5) {
      const at = map.toSide(c);
      assert.ok(at >= before, 'never backwards');
      assert.ok(Math.abs(map.toSide(map.toCenter(at)) - at) < 1e-6);
      before = at;
    }
  }

  for (const [viewport, content] of [[800, 60000], [800, 1200], [800, 810], [800, 400]]) {
    const max = Math.max(0, content - viewport);
    let before = -1;
    for (let top = 0; top <= max; top += max / 200 || 1) {
      const y = top + anchorOffset(top, viewport, content);
      assert.ok(y >= before);
      before = y;
      if (max > 0) assert.ok(Math.abs(scrollTopFor(y, viewport, content) - top) < 0.01);
    }
    assert.equal(anchorOffset(0, viewport, content), 0);
    if (max > 0) assert.equal(anchorOffset(max, viewport, content), viewport);
  }
});

test('diff viewer: ignored whitespace is hidden but never lost when staging', async () => {
  const repo = new Repo();
  const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1};`);
  repo.write('a.ts', base.join('\n') + '\n');
  repo.git('add', '-A');
  repo.commit('base');
  const now = [...base];
  now[4] = '  line 5;';                              // only indentation
  now[14] = '  line 15;'; now[15] = '  line 16 new;'; // indentation next to a real change
  now.splice(30, 0, '', 'added;');
  repo.write('a.ts', now.join('\n') + '\n');

  const { s } = await openReview(repo, 'a.ts');
  const V = web.diffView;
  const show = (ignore: string) => V.visibleBlocks(s.blocks, s.baseLines, s.currentLines, ignore);
  assert.equal(show('none').length, 3);
  for (const ignore of ['trim', 'whitespace']) {
    const shown = show(ignore);
    assert.deepEqual(shown.map((b: any) => b.id), [1, 2]);
    assert.deepEqual([shown[0].leftStart, shown[0].leftEnd, shown[0].rightStart, shown[0].rightEnd], [16, 16, 16, 16]);
    assert.deepEqual([shown[1].rightStart, shown[1].rightEnd, shown[1].type], [31, 32, 'add']);
  }
  const noEmpty = show('whitespaceAndEmpty');
  assert.deepEqual([noEmpty[1].rightStart, noEmpty[1].rightEnd], [32, 32]);
  assert.equal(V.statusText(show('trim'), 3, { ...V.DEFAULT_OPTIONS, ignore: 'trim' }, false), '2 differences, 0 included');

  // Ticking a block that is drawn smaller still stages the whole block, and the hidden one stays out
  await stageBlocks(repo, 'a.ts', i => i === 1);
  const staged = [...base];
  staged[14] = now[14]; staged[15] = now[15];
  assert.equal(repo.git('show', ':a.ts'), staged.join('\n') + '\n');
});

test('diff viewer: folds, rows and the unified view agree for random files', () => {
  const V = web.diffView;
  const { LineMap } = web.scrollSync;
  const { int } = rng(23);
  for (let round = 0; round < 400; round++) {
    const base: string[] = [], current: string[] = [], blocks: any[] = [];
    const line = () => ' '.repeat(int(5)) + ['a', 'b', 'c', '', 'x y', 'x  y'][int(6)];
    const parts = int(8);
    for (let p = 0; p <= parts; p++) {
      for (let n = 1 + int(25); n > 0; n--) { const l = `same ${base.length}`; base.push(l); current.push(l); }
      if (p === parts) break;
      const del = int(5), add = del ? int(5) : 1 + int(4);
      const leftStart = base.length + 1, rightStart = current.length + 1;
      for (let i = 0; i < del; i++) base.push(line());
      for (let i = 0; i < add; i++) current.push(line());
      blocks.push({
        id: p, type: !del ? 'add' : !add ? 'del' : 'mod', staged: false,
        leftStart, leftEnd: leftStart + Math.max(del, 1) - 1, isLeftEmpty: !del,
        rightStart, rightEnd: rightStart + Math.max(add, 1) - 1, isRightEmpty: !add,
      });
    }
    for (const ignore of ['none', 'trim', 'whitespace', 'whitespaceAndEmpty']) {
      const shown = V.visibleBlocks(blocks, base, current, ignore);
      const folds = V.computeFolds(blocks, shown, base.length, current.length, 1 + int(5), []);
      const { left: dl, right: dr } = V.lineChanges(shown);
      const hidden = { left: new Set<number>(), right: new Set<number>() };
      for (const f of folds) {
        for (let n = f.left[0]; n <= f.left[1]; n++) { hidden.left.add(n); assert.ok(!dl.has(n)); }
        for (let n = f.right[0]; n <= f.right[1]; n++) { hidden.right.add(n); assert.ok(!dr.has(n)); }
      }
      const left = new V.Rows(base.length, folds.map((f: any) => f.left));
      const right = new V.Rows(current.length, folds.map((f: any) => f.right));
      assert.equal(left.items.length, base.length - hidden.left.size + folds.length);
      assert.equal(right.items.length, current.length - hidden.right.size + folds.length);

      // Both sides are level at every fold and at every block
      const map = new LineMap(V.scrollHunks(blocks, left, right));
      for (const f of folds.slice(1)) assert.ok(map.toSide(right.row(f.right[0])) >= 0);
      for (const b of blocks) {
        if (hidden.right.has(b.rightStart) || b === blocks.at(-1)) continue;
        if (!b.isRightEmpty) assert.ok(Math.abs(map.toSide(right.row(b.rightStart)) - left.row(b.leftStart)) < 1e-6);
      }

      const unified = V.unifiedRows(blocks, shown, base.length, current.length, folds);
      const rights = unified.filter((u: any) => u.right).map((u: any) => u.right);
      assert.deepEqual(rights, current.map((_, i) => i + 1).filter(n => !hidden.right.has(n)));
      assert.deepEqual(unified.filter((u: any) => u.kind === 'del').map((u: any) => u.left), [...dl.keys()]);
      assert.equal(unified.filter((u: any) => 'fold' in u).length, folds.length);
      assert.equal(unified.filter((u: any) => u.isFirst).length, shown.length);
    }
  }
});

test('diff viewer: marks and visible spaces never change the text', () => {
  const V = web.diffView;
  const textOf = (html: string) => html.replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const marked = (html: string) => [...html.matchAll(/<span class="m">(.*?)<\/span>/g)].map(m => textOf(m[1]));
  const { int, } = rng(5);
  const pieces = ['children', ': ', '<', 'Widget', '>', '[', '"a & b"', '  ', '\t', 'đẹp', '😀', '// x', '&amp;', '=='];
  const random = () => Array.from({ length: int(9) }, () => pieces[int(pieces.length)]).join('');
  for (let i = 0; i < 2000; i++) {
    const [a, b] = [random(), random()];
    for (const by of ['words', 'chars']) for (const ignore of ['none', 'trim', 'whitespace']) {
      const m = V.inlineMarks(a, b, by, ignore);
      for (const [text, marks] of [[a, m.left], [b, m.right]]) {
        assert.equal(textOf(V.decorate(web.highlightCode(text), marks, 'm', i % 2 === 0)), text);
      }
      if (ignore === 'none' && a === b) assert.deepEqual(m, { left: [], right: [] });
    }
  }
  const m = V.inlineMarks('children: [', 'children: <Widget>[', 'words', 'none');
  assert.deepEqual(marked(V.decorate('children: &lt;Widget&gt;[', m.right, 'm', false)), ['<Widget>']);
  assert.deepEqual(m.left, []);
});

test('diff viewer: blame follows edits until git has read the new text', () => {
  const { followRows } = web.diffView;
  const before = ['a', 'b', 'c', 'd', ''];
  const rows = [0, 1, 0, 2]; // git has no row for the end of the file
  assert.deepEqual(followRows(rows, before, before), [0, 1, 0, 2, -1]);
  assert.deepEqual(followRows(rows, before, ['a', 'new', 'b', 'c', 'd', '']), [0, -1, 1, 0, 2, -1]);
  assert.deepEqual(followRows(rows, before, ['a', 'c', 'd', '']), [0, 0, 2, -1]);
  assert.deepEqual(followRows(rows, before, ['a', 'B', 'c', 'd', '']), [0, -1, 0, 2, -1]);
  assert.deepEqual(followRows(rows, before, []), []);
  assert.deepEqual(followRows([0, 0], ['x', 'x'], ['x', 'x', 'x']), [0, 0, -1], 'a repeated line is not counted twice');
});

/** The summary of the commit of each line on one side of the diff viewer, null for a line without one. */
async function diffBlame(r: Repo, file: string, side: string, revisions?: any, asked = true) {
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  ext.CommitReviewPanel.currentPanel = undefined;
  ext.CommitReviewPanel.createOrShow({ path: '/ext' }, r.service, file, [file], undefined, Boolean(revisions), revisions);
  while (!wv.last('fileDiff')) await new Promise(resolve => setTimeout(resolve, 5));
  await wv.send({ type: 'prepareBlame', payload: { filePath: file, side } });
  await wv.send({ type: 'showBlame', payload: { filePath: file, side, asked } });
  ext.CommitReviewPanel.currentPanel = undefined;
  const { blame } = wv.last('sideBlame');
  return blame && blame.rows.map((i: number) => blame.commits[i]?.details.split('\n')[0] ?? null);
}

test('diff viewer: each side has its own blame', async () => {
  const r = new Repo();
  r.commit('base', { 'src/f.txt': lines(4) });
  r.commit('second', { 'src/f.txt': lines(4, { 2: 'TWO' }) });
  r.write('src/f.txt', lines(4, { 2: 'TWO', 3: 'not committed' }));
  assert.deepEqual(await diffBlame(r, 'src/f.txt', 'left'), ['base', 'second', 'base', 'base']);
  assert.deepEqual(await diffBlame(r, 'src/f.txt', 'right'), ['base', 'second', null, 'base']);

  r.git('mv', 'src/f.txt', 'src/g.txt');
  r.commit('rename', { 'src/g.txt': lines(4, { 2: 'TWO', 4: 'FOUR' }) });
  const revisions = { baseRef: 'HEAD~1', targetRef: 'HEAD', oldPaths: { 'src/g.txt': 'src/f.txt' } };
  assert.deepEqual(await diffBlame(r, 'src/g.txt', 'left', revisions), ['base', 'second', 'base', 'base']);
  assert.deepEqual(await diffBlame(r, 'src/g.txt', 'right', revisions), ['base', 'second', 'base', 'rename']);
});

test('diff viewer: a new file has no blame, which is told only when it was asked for', async () => {
  const r = new Repo();
  r.commit('base', { 'f.txt': lines(2) });
  r.write('new.txt', 'x\n');
  ui.shown.length = 0;
  assert.equal(await diffBlame(r, 'new.txt', 'right', undefined, false), null);
  assert.equal(ui.shown.length, 0);
  assert.equal(await diffBlame(r, 'new.txt', 'right'), null);
  assert.match(ui.shown.map(s => s.text).join(), /no blame/);
});

test('merge result: edits give the same text as in one string, and whole lines keep their hunk', () => {
  const { replaceText, deleteTarget, textBetween, changedPart } = web.resultText;
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let id = 100;
  const withText = (l: any, text: string, isNew: boolean) => ({ ...l, id: isNew ? id++ : l.id, text });
  const textOf = (ls: any[]) => ls.map(l => l.text).join('\n');
  for (let run = 0; run < 3000; run++) {
    const ls = Array.from({ length: 1 + random(6) }, (_, i) => ({ id: i, hunkId: i >> 1, text: ['', 'ab', 'x y', 'đẹp'][random(4)] }));
    const point = () => { const line = random(ls.length); return { line, column: random(ls[line].text.length + 1) }; };
    const at = (p: any) => ls.slice(0, p.line).reduce((n, l) => n + l.text.length + 1, 0) + p.column;
    let [a, b] = [point(), point()];
    if (at(a) > at(b)) [a, b] = [b, a];
    const text = ['', 'q', '\n', 'q\nr', '\n\n', 'q\n'][random(6)];
    const old = textOf(ls);
    const { lines: out, caret, hunkIds } = replaceText(ls, a, b, text, withText);
    assert.equal(textOf(out), old.slice(0, at(a)) + text + old.slice(at(b)));
    assert.equal(out.slice(0, caret.line).reduce((n: number, l: any) => n + l.text.length + 1, 0) + caret.column, at(a) + text.length);
    assert.equal(new Set(out.map((l: any) => l.id)).size, out.length);
    for (const l of ls) if (!hunkIds.has(l.hunkId)) assert.ok(out.includes(l), 'lines of other hunks are not touched');
    assert.equal(textBetween(ls, a, b), old.slice(at(a), at(b)));
  }
  const l = (...texts: string[]) => texts.map((text, i) => ({ id: i, text }));
  const target = (t: string, column: number, unit: string, forward = false) => deleteTarget(l(t), { line: 0, column }, unit, forward).column;
  assert.equal(target('final đẹp quá  ', 15, 'word'), 10);
  assert.equal(target('foo(bar)', 7, 'word'), 4);
  assert.equal(target('foo(bar)', 0, 'word', true), 3);
  assert.equal(target('a😀', 3, 'character'), 1);
  assert.equal(target('abc', 2, 'line'), 0);
  assert.deepEqual(deleteTarget(l('ab', 'c'), { line: 1, column: 0 }, 'character', false), { line: 0, column: 2 });
  assert.deepEqual(deleteTarget(l('ab', 'c'), { line: 0, column: 2 }, 'character', true), { line: 1, column: 0 });
  assert.deepEqual(changedPart('dep qua', 'đẹp qua'), { from: 0, to: 2, text: 'đẹ' });
  assert.deepEqual(changedPart('aa', 'aaa'), { from: 2, to: 2, text: 'a' });
});
