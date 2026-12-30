// Conflicts, rebase, push/pull and history in the shapes production repositories take.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { Repo, ext, ui, fakeWebview, openCommitPanel, rng } from './helpers/jetgit.mts';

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
  await wv.send({ type: 'applyMerge', payload: { filePath: 'f.txt', content: rows.join('\n') } });
  ext.MergeEditorPanel.currentPanel = undefined;
  assert.equal(r.read('f.txt'), lines(9, { 2: 'FEATURE' }, '\r\n'));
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
