// Behaviour around the fixes for the stress tests: continuing, dropping, credentials, encodings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { Repo, ext, ui, fakeWebview, openCommitPanel, openLog, openReview, stageBlocks } from './helpers/jetgit.mts';

const host = (r: Repo) => ({ gitService: r.service, loadInitialData() {}, updateGraph() {}, view: fakeWebview().view, openPushDialog() {} });
const errors = () => ui.shown.filter(m => m.level === 'error').map(m => m.text);

/** Serves a bare repository over HTTP to one user. */
async function serve(bare: Repo, user: string, secret: string) {
  bare.git('update-server-info');
  const expected = 'Basic ' + Buffer.from(`${user}:${secret}`).toString('base64');
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const file = path.join(bare.dir, decodeURIComponent(new URL(req.url!, 'http://x').pathname));
    if (fs.existsSync(file) && fs.statSync(file).isFile()) res.end(fs.readFileSync(file));
    else res.writeHead(404).end();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/`, close: () => server.close() };
}

test('credentials: a good token fetches, a bad one is refused, and neither reaches the config', { timeout: 30_000 }, async t => {
  const bare = new Repo(undefined, true, ['--bare']);
  const me = new Repo();
  me.commit('base', { 'a.txt': 'a\n' });
  me.git('push', '-q', bare.dir, 'master');
  const server = await serve(bare, 'dev', 'tok-1234');
  t.after(server.close);
  me.git('remote', 'add', 'origin', server.url);
  const save = (token: string, remember = false) => {
    ui.shown.length = 0;
    return ext.handleRemoteAction('saveGitCredentials', { remote: 'origin', authType: 'token', username: 'dev', token, remember }, host(me));
  };

  await save('wrong');
  assert.equal(me.try('rev-parse', 'origin/master').ok, false);

  // A token stored in the URL by an earlier version is replaced
  me.git('remote', 'set-url', 'origin', server.url.replace('//', '//dev:old-token@'));
  await save('tok-1234', true);
  assert.equal(me.head('origin/master'), me.head());
  assert.doesNotMatch(me.read('.git/config'), /tok-1234|old-token/);
  assert.ok(ui.shown.some(m => m.level === 'warn' && /not saved/.test(m.text)));

  // With a helper the token is kept there
  const store = path.join(me.dir, '..', 'credentials-store');
  me.git('config', 'credential.helper', `store --file="${store}"`);
  await save('tok-1234', true);
  assert.match(fs.readFileSync(store, 'utf8'), /dev:tok-1234@/);
  await me.service.exec(['fetch', '-q', 'origin']); // not me.git: it would block the server in this process
});

test('drop commit: removes HEAD of this branch even when another branch is newer', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n', 'local.txt': 'a\n' });
  r.git('branch', 'other');
  const tip = r.commit('drop me', { 'b.txt': 'b\n' });
  r.git('checkout', '-q', 'other');
  r.commit('newer elsewhere', { 'c.txt': 'c\n' });
  r.git('checkout', '-q', 'master');
  r.write('local.txt', 'my edit\n');
  await ext.handleCommitAction('dropCommit', { hash: tip }, host(r));
  assert.equal(r.head(), base);
  assert.equal(r.read('local.txt'), 'my edit\n');
});

test('undo commit: only undoes HEAD of this branch, even when another branch is newer', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'a.txt': 'a\n' });
  r.git('branch', 'other');
  const tip = r.commit('mine', { 'b.txt': 'b\n' });
  r.git('checkout', '-q', 'other');
  const newer = r.commit('newer elsewhere', { 'c.txt': 'c\n' });
  r.git('checkout', '-q', 'master');

  const heads = async (options: any = {}) =>
    (await r.service.getLog(options)).filter((c: any) => c.isHead).map((c: any) => c.hash);
  assert.deepEqual(await heads(), [tip]);
  assert.deepEqual(await heads({ query: 'newer' }), [], 'a filter that hides HEAD');
  assert.deepEqual(await heads({ query: newer.slice(0, 8) }), [], 'a search by hash');

  ui.shown.length = 0;
  await ext.handleCommitAction('undoCommit', { hash: newer }, host(r));
  assert.equal(r.head(), tip);
  assert.equal(r.git('status', '--porcelain'), '');
  assert.ok(ui.shown.some(m => m.level === 'warn' && m.text.includes(newer.slice(0, 8))));

  await ext.handleCommitAction('undoCommit', { hash: tip }, host(r));
  assert.equal(r.head(), base);
  assert.match(r.git('status', '--porcelain'), /^A  b\.txt/);

  r.git('reset', '-q', '--hard');
  r.git('checkout', '-q', '--detach', 'other');
  assert.deepEqual(await heads(), [newer], 'detached HEAD');
});

test('drop commit: a commit of another branch does not open a rebase of this one', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.git('checkout', '-q', '-b', 'other');
  const foreign = r.commit('foreign', { 'c.txt': 'c\n' });
  r.git('checkout', '-q', 'master');
  ui.commands.length = 0;
  await ext.handleCommitAction('dropCommit', { hash: foreign }, host(r));
  assert.deepEqual(ui.commands.filter(c => c.id === 'jetgit.interactiveRebase'), []);
});

for (const [op, start] of [
  ['rebase', (r: Repo) => { r.git('checkout', '-q', 'feature'); r.try('rebase', 'master'); }],
  ['cherry-pick', (r: Repo) => r.try('cherry-pick', 'feature')],
  ['revert', (r: Repo) => r.try('revert', '--no-edit', 'HEAD~1')],
] as const) {
  for (const keep of ['a resolution', 'the current version'] as const) {
    test(`continue: ${op} from the commit panel after choosing ${keep}`, async () => {
      const r = new Repo();
      r.commit('base', { 'f.txt': 'base\n' });
      r.git('checkout', '-q', '-b', 'feature');
      r.commit('feature', { 'f.txt': 'feature\n' });
      r.git('checkout', '-q', 'master');
      r.commit('one', { 'f.txt': 'one\n' });
      r.commit('two', { 'f.txt': 'two\n' });
      start(r);
      const p = await openCommitPanel(r);
      assert.deepEqual(p.ticked(), [], 'a conflicted file is not ticked');
      assert.equal((await p.service.getConflictInfo()).operation, op);

      await p.send('continueOperation');
      assert.equal((await p.service.getConflictInfo()).operation, op, 'still conflicted');

      const ours = r.git('show', 'HEAD:f.txt');
      r.write('f.txt', keep === 'a resolution' ? 'resolved\n' : ours).git('add', 'f.txt');
      await p.send('continueOperation');
      assert.deepEqual(p.errors(), []);
      assert.equal((await p.service.getConflictInfo()).operation, null);
      assert.equal(r.git('show', 'HEAD:f.txt'), keep === 'a resolution' ? 'resolved\n' : ours);
      assert.deepEqual(r.porcelain(), []);
    });
  }
}

test('interactive rebase: --root can reword the first commit and keeps its body', async () => {
  const r = new Repo();
  r.commit('first\n\nWhy: #42', { 'a.txt': 'a\n' });
  r.commit('second', { 'b.txt': 'b\n' });
  const base = await r.service.getRebaseBase(r.head('HEAD~1'));
  assert.equal(base, '--root');
  const items = (await r.service.getLogRange(base)).reverse().map((c: any) => ({ action: 'pick', hash: c.hash, message: c.subject }));
  assert.equal(items.length, 2);
  items[0] = { ...items[0], action: 'reword', message: '#42 first, reworded' };
  assert.deepEqual(await new ext.RebaseHandler(r.dir).executeRebase(base, items), { success: true });
  assert.equal(r.git('log', '-1', '--format=%B', 'HEAD~1').trim(), '#42 first, reworded\n\nWhy: #42');
});

test('interactive rebase: messages typed before a conflict are still used after it', async () => {
  const r = new Repo();
  const base = r.commit('base', { 'f.txt': 'a\n' });
  const one = r.commit('one', { 'f.txt': 'b\n' });
  const two = r.commit('two', { 'f.txt': 'c\n' });
  const three = r.commit('three', { 'g.txt': 'g\n' });
  const h = new ext.RebaseHandler(r.dir);
  const res = await h.executeRebase(base, [
    { action: 'drop', hash: one, message: 'one' },
    { action: 'pick', hash: two, message: 'two' },
    { action: 'reword', hash: three, message: 'three, reworded' },
  ]);
  assert.equal(res.error, 'conflict');
  r.write('f.txt', 'c\n').git('add', 'f.txt');
  assert.deepEqual(await h.continueRebase(), { success: true });
  assert.equal(r.git('log', '--format=%s').trim(), 'three, reworded\ntwo\nbase');
});

test('encoding: staging and saving a latin1 file keeps the bytes of untouched lines', async () => {
  const r = new Repo();
  const latin1 = (s: string) => Buffer.from(s, 'latin1');
  const text = 'café\n' + 'x\n'.repeat(10) + 'naïve\n';
  r.commit('base', { 'f.txt': latin1(text) });
  r.write('f.txt', latin1('top\n' + text + 'end é\n'));
  await stageBlocks(r, 'f.txt', i => i === 1);
  const staged = r.git('cat-file', '-s', ':f.txt').trim();
  assert.equal(Number(staged), latin1(text + 'end é\n').length);

  const { s, wv } = await openReview(r, 'f.txt');
  const edited = s.currentContent.replace('top', 'TOP');
  await wv.send({ type: 'saveFileContent', payload: { filePath: 'f.txt', content: edited } });
  assert.deepEqual(errors(), []);
  assert.deepEqual(fs.readFileSync(path.join(r.dir, 'f.txt')), latin1('TOP\n' + text + 'end é\n'));
});

test('stage: a file replaced by a folder, and a link without a target', async () => {
  const r = new Repo();
  r.commit('base', { thing: 'a\n' });
  fs.rmSync(path.join(r.dir, 'thing'));
  r.write('thing/inner.txt', 'b\n');
  fs.symlinkSync('nowhere', path.join(r.dir, 'link'));
  await r.service.stageFiles((await r.service.getStatus()).map((s: any) => s.path));
  assert.deepEqual(r.git('diff', '--cached', '--name-only').trim().split('\n'), ['link', 'thing', 'thing/inner.txt']);
});

test('3-way merge: a 20 000 line file with separate edits merges without conflicts', () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `line ${i}`);
  const edit = (n: number, s: string) => lines.map((l, i) => (i === n ? s : l)).join('\n') + '\n';
  return import('./helpers/jetgit.mts').then(({ web }) => {
    const hunks = web.merge.computeThreeWayHunks(lines.join('\n') + '\n', edit(10, 'Y'), edit(19990, 'T'));
    assert.deepEqual(hunks.filter((h: any) => h.changeKind === 'conflict'), []);
    assert.equal(hunks.filter((h: any) => h.type === 'conflict').length, 2);
  });
});

/** master and feature both change f.txt; the feature branch is checked out. */
function conflicting(): Repo {
  const r = new Repo();
  r.commit('base', { 'f.txt': 'a\n' });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit('Feature port', { 'f.txt': 'feature\n' });
  r.git('checkout', '-q', 'master');
  r.commit('Main port', { 'f.txt': 'master\n' });
  r.git('checkout', '-q', 'feature');
  return r;
}

test('rebase: stopping at a conflict opens the dialog; only a second rebase is refused', async () => {
  const r = conflicting();
  const rebase = () => ext.conflictResolution.handleRebaseWithConflictResolution(r.service, 'master', () => {});
  ui.shown.length = ui.commands.length = 0;
  await rebase();
  assert.deepEqual(errors(), []);
  assert.ok(ui.commands.some(c => c.id === 'jetgit.resolveConflicts'));

  await rebase();
  assert.match(errors().join(), /Cannot rebase: A Rebase operation is currently in progress/);
});

test('commit message: the suggestion of a rebase has no comments and goes away with it', async () => {
  const r = conflicting();
  r.try('rebase', 'master');
  assert.match(r.read('.git/MERGE_MSG'), /# Conflicts:/);
  const p = await openCommitPanel(r);
  const suggested = p.status().defaultCommitMessage;
  assert.equal(suggested, 'Feature port');

  const { followSuggestion } = (await import('./helpers/jetgit.mts')).web;
  assert.equal(followSuggestion('', '', suggested), suggested);
  r.write('f.txt', 'both\n').git('add', 'f.txt');
  r.git('-c', 'core.editor=true', 'rebase', '--continue');
  const after = (await p.refresh()).defaultCommitMessage;
  assert.equal(followSuggestion(suggested, suggested, after), '');
  assert.equal(followSuggestion('my own words', suggested, after), 'my own words');
});

test('commit message: a line of the user that starts with # is kept', async () => {
  const r = new Repo();
  r.commit('base', { 'f.txt': 'a\n' });
  r.write('.git/MERGE_MSG', 'Title\n\n#42 is fixed\n\n# Conflicts:\n#\ta.txt\n#\tb.txt\n');
  assert.equal(await r.service.getMergeMessage(), 'Title\n\n#42 is fixed');
});

test('changelist: the default list commits files changed while its view was hidden', async () => {
  const r = new Repo();
  r.commit('base', { 'a.txt': 'a\n' });
  r.write('a.txt', 'b\n');
  const tree = new ext.ChangelistTreeProvider(r.service, r.dir);
  ui.input = 'from the list';
  await tree.commitChangelist();
  ui.input = undefined;
  assert.deepEqual(r.filesIn(), ['a.txt']);
  assert.deepEqual(r.porcelain(), []); // no .vscode/changelists.json while there is only the default list
});

test('commands: everything the extension runs is registered, and its views can appear', () => {
  const root = path.join(import.meta.dirname, '..');
  const source = fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts')).map(f => fs.readFileSync(path.join(root, 'src', f), 'utf8')).join('\n');
  const ids = (re: RegExp) => new Set([...source.matchAll(re)].map(m => m[1]));
  const registered = ids(/registerCommand\(\s*'(jetgit\.[\w.]+)'/g);
  const run = [...ids(/executeCommand\(\s*'(jetgit\.[\w.]+)'/g)].filter(id => !id.endsWith('.focus'));
  assert.deepEqual(run.filter(id => !registered.has(id)), []);

  const views = Object.values(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).contributes.views).flat() as any[];
  for (const v of views) assert.ok(!v.when || v.when === 'workspaceFolderCount > 0', `${v.id}: ${v.when}`);
});

test('show in log: finds commits that are not loaded yet or hidden by a filter', async () => {
  const r = new Repo();
  const all = Array.from({ length: 700 }, (_, i) =>
    `commit refs/heads/master\ncommitter Ann <ann@example.com> ${1700000000 + i * 60} +0000\ndata 3\nc${String(i).padStart(2, '0').slice(-2)}\n`);
  execFileSync('git', ['fast-import', '--quiet'], { cwd: r.dir, input: all.join('') });
  r.git('reset', '-q', '--hard');
  const old = r.head('HEAD~650');
  const log = openLog(r);
  const shown = () => log.wv.last('scrollToCommit');

  await log.provider.selectCommit(old);
  assert.equal(shown(), undefined, 'the log is not open yet');
  await log.open();
  for (let i = 0; i < 500 && !shown(); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(shown(), old);
  assert.ok(log.hashes().includes(old));
  const types = log.wv.posted.map(m => m.type);
  assert.ok(types.lastIndexOf('commits') < types.indexOf('scrollToCommit'), 'the list comes first');

  await log.provider.refresh();
  assert.ok(log.hashes().includes(old), 'a refresh keeps it');

  const older = r.head('HEAD~699');
  await log.wv.send({ type: 'filter', payload: { branch: 'HEAD' } });
  assert.ok(!log.hashes().includes(older));
  const revealing = log.provider.selectCommit(older);
  await Promise.all([revealing, log.provider.refresh()]);
  for (let i = 0; i < 500 && log.provider.isRefreshing; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(log.hashes().includes(older), 'a refresh at the same time keeps it');

  await log.wv.send({ type: 'filter', payload: { branch: 'HEAD', author: 'nobody else' } });
  assert.equal(log.hashes().length, 0);
  await log.provider.selectCommit(old);
  assert.ok(log.hashes().includes(old), 'from an empty list');
  await log.wv.send({ type: 'filter', payload: { branch: 'HEAD', after: '2023-11-15T05:00:00Z' } });
  assert.ok(!log.hashes().includes(old));
  await log.provider.selectCommit(old);
  assert.ok(log.hashes().includes(old));
  assert.deepEqual(log.wv.last('filtersReset'), { branch: 'HEAD' });

  r.git('checkout', '-q', '--orphan', 'other');
  const elsewhere = r.commit('elsewhere');
  r.git('checkout', '-q', '-f', 'master');
  const before = log.hashes();
  const scrolls = () => log.wv.posted.filter(m => m.type === 'scrollToCommit').length;
  const count = scrolls();
  r.git('branch', '-q', '-D', 'other');
  await log.provider.selectCommit(elsewhere);
  assert.equal(scrolls(), count);
  assert.deepEqual(log.hashes(), before);
  assert.ok(ui.shown.some(m => m.level === 'warn' && m.text.includes(elsewhere.slice(0, 8))));

  r.git('branch', 'other', elsewhere);
  await log.provider.selectCommit(elsewhere);
  assert.equal(shown(), elsewhere);
  assert.deepEqual(log.wv.last('filtersReset'), { branch: '' }, 'on another branch: all branches');
});
