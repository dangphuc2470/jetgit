// Push, pull and fetch against a real HTTP git server that wants a login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { Repo, ext, ui, fakeWebview } from './helpers/jetgit.mts';

const BACKEND = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');

/**
 * `dev:good` may read and write, `guest:good` may only read.
 * Below /two/ another server answers, which only takes the token `second`.
 * Below /pub/ everybody may read, as in a public repository: only a push is asked for a login.
 */
async function serve(bare: Repo) {
  const server = http.createServer((req, res) => {
    const [user, secret] = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString().split(':');
    const two = req.url!.startsWith('/two/');
    const open = req.url!.startsWith('/pub/') && !req.url!.includes('receive-pack');
    if (!open && secret !== (two ? 'second' : 'good')) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    if (user === 'guest' && req.url!.includes('receive-pack')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Permission denied to guest.');
      return;
    }
    const url = new URL(req.url!, 'http://x');
    const cgi = spawn(BACKEND, {
      env: {
        ...process.env, GIT_PROJECT_ROOT: path.dirname(bare.dir), GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: user,
        PATH_INFO: url.pathname.replace(/^\/(two|pub)\//, '/'), QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
      },
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on('data', d => out.push(d));
    cgi.on('close', () => {
      const all = Buffer.concat(out);
      const end = all.indexOf('\r\n\r\n');
      const headers = Object.fromEntries(all.subarray(0, end).toString().split('\r\n').map(l => l.split(': ')));
      res.writeHead(Number.parseInt(headers.Status ?? '200'), headers).end(all.subarray(end + 4));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/${path.basename(bare.dir)}`, close: () => server.close() };
}

async function setup(t: any) {
  const bare = new Repo(undefined, true, ['--bare']);
  const me = new Repo();
  me.commit('base', { 'a.txt': 'a\n' });
  me.git('push', '-q', bare.dir, 'master');
  const server = await serve(bare);
  t.after(server.close);
  me.git('remote', 'add', 'origin', server.url);
  me.git('config', 'branch.master.remote', 'origin');
  me.git('config', 'branch.master.merge', 'refs/heads/master');
  const wv = fakeWebview();
  const host = { gitService: me.service, loadInitialData() {}, updateGraph() {}, view: wv.view, openPushDialog() {} };
  const run = (type: string, payload?: any) => ext.handleRemoteAction(type, payload, host);
  const dialog = () => wv.last('showAuthDialog');
  const logIn = (username: string, token: string, remember = false) =>
    run('saveGitCredentials', { remote: 'origin', url: dialog().url, authType: 'token', username, token, remember });
  const store = (user: string, secret: string) => {
    const file = path.join(path.dirname(me.dir), `${path.basename(me.dir)}-store`);
    fs.writeFileSync(file, `${server.url.replace('//', `//${user}:${secret}@`).replace(/(:\d+)\/.*/, '$1')}\n`);
    me.git('config', 'credential.helper', `store --file="${file}"`);
    return file;
  };
  ui.shown.length = 0;
  return { bare, me, wv, run, dialog, logIn, store, server, service: host.gitService };
}
const push = { branch: 'master', remote: 'origin' };
const opts = { timeout: 30_000 };

test('push without a login asks for one, then pushes', opts, async t => {
  const { bare, me, wv, run, dialog, logIn } = await setup(t);
  const tip = me.commit('new', { 'b.txt': 'b\n' });
  await run('executePush', push);
  assert.equal(dialog().problem, 'missing');
  assert.equal(dialog().remote, 'origin');

  await logIn('dev', 'bad');
  assert.match(wv.last('authError').error, /did not accept/);
  assert.notEqual(bare.head('master'), tip);

  await logIn('dev', 'good');
  assert.equal(wv.last('authSuccess').retrying, true);
  assert.equal(bare.head('master'), tip);

  // Not remembered, but it lasts for the session and is written nowhere
  const next = me.commit('next', { 'c.txt': 'c\n' });
  await run('executePush', push);
  assert.equal(bare.head('master'), next);
  assert.equal(wv.posted.filter(m => m.type === 'showAuthDialog').length, 1);
  assert.doesNotMatch(me.read('.git/config'), /good/);
});

test('pull without a login asks for one, then pulls', opts, async t => {
  const { bare, me, run, dialog, logIn } = await setup(t);
  const other = new Repo();
  other.git('pull', '-q', bare.dir, 'master');
  const tip = other.commit('theirs', { 'b.txt': 'b\n' });
  other.git('push', '-q', bare.dir, 'master');
  await run('pull', 'master');
  assert.equal(dialog().problem, 'missing');
  await logIn('dev', 'good');
  assert.equal(me.head(), tip);
});

test('a login that was refused or lacks access is said to be so', opts, async t => {
  const { me, run, dialog, store } = await setup(t);
  me.commit('new', { 'b.txt': 'b\n' });
  store('dev', 'expired');
  await run('executePush', push);
  assert.equal(dialog().problem, 'refused');
  store('guest', 'good');
  await run('executePush', push);
  assert.equal(dialog().problem, 'denied');
});

test('fetching asks too, and other failures do not', opts, async t => {
  const { me, run, wv, dialog } = await setup(t);
  await run('fetchRemote', { remote: 'origin' });
  assert.equal(dialog().problem, 'missing');
  await run('fetchAll');
  assert.equal(wv.posted.filter(m => m.type === 'showAuthDialog').length, 2);
  me.git('remote', 'set-url', 'origin', '/nowhere');
  await run('executePush', push);
  assert.equal(wv.posted.filter(m => m.type === 'showAuthDialog').length, 2);
});

test('a cancelled push does not run after a later login', opts, async t => {
  const { bare, me, wv, run, logIn } = await setup(t);
  const before = bare.head('master');
  me.commit('new', { 'b.txt': 'b\n' });
  await run('executePush', push);
  await run('openAuthDialog');
  await logIn('dev', 'good');
  assert.equal(wv.last('authSuccess').retrying, false);
  assert.equal(bare.head('master'), before);
});

test('the dialog says who is logged in and never carries the secret', opts, async t => {
  const { me, wv, run, dialog, logIn, store, server } = await setup(t);
  await run('openAuthDialog');
  assert.equal(dialog().saved, undefined);
  await logIn('dev', 'good');
  await run('openAuthDialog');
  assert.deepEqual(dialog().saved, { username: 'dev', keptIn: 'session' });

  const other = await setup(t);
  other.store('kept', 'good');
  await other.run('openAuthDialog');
  assert.deepEqual(other.dialog().saved, { username: 'kept', keptIn: 'git' });

  // A token in the address itself, from an earlier version
  me.git('remote', 'add', 'old', server.url.replace('//', '//dev:good@'));
  await run('openAuthDialog', { remote: 'old' });
  assert.equal(dialog().remote, 'old');
  assert.deepEqual(dialog().saved, { username: 'dev', keptIn: 'url' });
  assert.deepEqual(dialog().remotes.map((r: any) => r.remote).sort(), ['old', 'origin']);
  assert.doesNotMatch(JSON.stringify([...wv.posted, ...other.wv.posted]), /good/);
  void store;
});

test('SSH remotes are not asked for a token', async () => {
  const me = new Repo();
  me.commit('base', { 'a.txt': 'a\n' });
  me.git('remote', 'add', 'origin', 'git@example.com:a/b.git');
  const wv = fakeWebview();
  ui.shown.length = 0;
  await ext.handleRemoteAction('openAuthDialog', undefined, { gitService: me.service, loadInitialData() {}, view: wv.view });
  assert.equal(wv.last('showAuthDialog'), undefined);
  assert.match(ui.shown[0].text, /SSH/);
});

test('the push window asks in place, then pushes', opts, async t => {
  const { bare, me } = await setup(t);
  const tip = me.commit('new', { 'b.txt': 'b\n' });
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  await ext.PushDialogPanel.createOrShow({ path: '/ext' }, me.service);
  await wv.send({ type: 'executePush', payload: push });
  const d = wv.last('showAuthDialog');
  assert.equal(d.problem, 'missing');
  await wv.send({ type: 'saveGitCredentials', payload: { remote: 'origin', url: d.url, authType: 'token', username: 'dev', token: 'good', remember: false } });
  assert.equal(bare.head('master'), tip);
  assert.equal(ui.shown.filter(m => m.level === 'error').length, 0);
});

test('two servers on one host keep their own logins', opts, async t => {
  const { me, run, dialog, logIn, store, server } = await setup(t);
  const file = store('dev', 'good');
  const second = server.url.replace(/(:\d+)\//, '$1/two/');
  me.git('remote', 'add', 'second', second);
  me.git('config', 'branch.master.remote', 'second');

  await run('fetchRemote', { remote: 'second' });
  assert.equal(dialog().remote, 'second', 'asks for the remote that refused, not another on the same host');
  // Git itself drops the saved login of the host here: it was refused
  fs.writeFileSync(file, `${server.url.replace('//', '//dev:good@').replace(/(:\d+)\/.*/, '$1')}\n`);
  await run('saveGitCredentials', { remote: 'second', url: second, authType: 'token', username: 'me2', token: 'second', remember: true });

  for (const [remote, user] of [['origin', 'dev'], ['second', 'me2'], ['origin', 'dev']]) {
    await me.service.exec(['fetch', remote]);
    assert.equal((await me.service.savedLogin(remote)).username, user);
  }
  assert.doesNotMatch(me.read('.git/config'), /:good@|second@/);
  void logIn;
});

test('one login for a host stays shared when its remotes accept it', opts, async t => {
  const { me, bare, run, store, server } = await setup(t);
  store('dev', 'expired');
  const fork = new Repo(undefined, true, ['--bare']);
  me.git('push', '-q', fork.dir, 'master');
  me.git('remote', 'add', 'fork', server.url.replace(path.basename(bare.dir), path.basename(fork.dir)));
  await run('fetchRemote', { remote: 'origin' });
  await run('saveGitCredentials', { remote: 'origin', authType: 'token', username: 'dev', token: 'good', remember: true });
  assert.doesNotMatch(me.read('.git/config'), /useHttpPath/i);
  await me.service.exec(['fetch', 'fork']);
});

test('a wrong login for a public repository is not taken or saved', opts, async t => {
  const { bare, me, wv, run, logIn, store, server } = await setup(t);
  me.git('remote', 'set-url', 'origin', server.url.replace(/(:\d+)\//, '$1/pub/'));
  const file = store('dev', 'good');
  const before = fs.readFileSync(file, 'utf8');
  const tip = me.commit('new', { 'b.txt': 'b\n' });

  await run('openAuthDialog');
  await logIn('dev', 'account-password', true);
  assert.match(wv.last('authError').error, /did not accept/);
  assert.equal(wv.last('authSuccess'), undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the working login is kept');
  assert.equal(bare.git('for-each-ref', '--format=%(refname)').trim(), 'refs/heads/master', 'checking creates nothing');

  await run('executePush', push);
  assert.equal(bare.head('master'), tip);
});

test('a login that may only read is enough to pull', opts, async t => {
  const { bare, me, wv, run, logIn } = await setup(t);
  const other = new Repo();
  other.git('pull', '-q', bare.dir, 'master');
  const tip = other.commit('theirs', { 'b.txt': 'b\n' });
  other.git('push', '-q', bare.dir, 'master');
  await run('pull', 'master');
  await logIn('guest', 'good');
  assert.equal(wv.last('authError'), undefined);
  assert.equal(me.head(), tip);
});

test('logging in works before the first commit and runs no hook', opts, async t => {
  const { server } = await setup(t);
  const me = new Repo();
  me.git('remote', 'add', 'origin', server.url);
  const ran = path.join(me.dir, 'hook-ran');
  fs.mkdirSync(path.join(me.dir, '.git/hooks'), { recursive: true });
  fs.writeFileSync(path.join(me.dir, '.git/hooks/pre-push'), `#!/bin/sh\ntouch "${ran}"\nexit 1\n`, { mode: 0o755 });
  const wv = fakeWebview();
  const host = { gitService: me.service, loadInitialData() {}, view: wv.view };
  const logIn = (token: string) =>
    ext.handleRemoteAction('saveGitCredentials', { remote: 'origin', authType: 'token', username: 'dev', token, remember: false }, host);
  await logIn('bad');
  assert.match(wv.last('authError').error, /did not accept/);
  await logIn('good');
  assert.ok(wv.last('authSuccess'));
  me.commit('base', { 'a.txt': 'a\n' });
  await logIn('good');
  assert.equal(fs.existsSync(ran), false);
});

/** During `signIn` the remote says it is on github.com, while git still talks to the test server. */
async function github(t: any) {
  const s = await setup(t);
  const service = s.service as any;
  const remote = { url: 'https://github.com/team/repo.git' };
  const asked: any[] = [];
  const session = (accessToken: string) => ({ accessToken, account: { label: 'dev' } });
  const signIn = async (more = {}) => {
    const { getRemoteUrl, fetchWithCredentials } = service;
    service.getRemoteUrl = async () => remote.url;
    service.fetchWithCredentials = (name: string, _url: string, ...rest: any[]) =>
      fetchWithCredentials.call(service, name, s.server.url, ...rest);
    try {
      await s.run('saveGitCredentials', { remote: 'origin', url: remote.url, authType: 'github', remember: false, ...more });
    } finally {
      Object.assign(service, { getRemoteUrl, fetchWithCredentials });
    }
  };
  t.after(() => { ui.githubSession = undefined; });
  return { ...s, remote, asked, session, signIn };
}

test('signing in with GitHub in the browser, then the push goes on', opts, async t => {
  const { bare, me, wv, run, asked, session, signIn } = await github(t);
  const tip = me.commit('new', { 'b.txt': 'b\n' });
  ui.githubSession = async (scopes, options) => { asked.push({ scopes, ...options }); return session('good'); };
  await run('executePush', push);
  await run('saveGitCredentials', { remote: 'origin' }); // nothing entered: still possible to sign in after an error
  assert.match(wv.last('authError').error, /cannot be empty/);
  await signIn();
  assert.equal(asked.length, 1);
  assert.ok(asked[0].createIfNone && asked[0].scopes.includes('repo'));
  assert.ok(wv.last('authSuccess'));
  assert.equal(bare.head('master'), tip);
  assert.doesNotMatch(JSON.stringify(wv.posted), /"good"/);
});

test('a revoked GitHub sign-in is replaced by a new one', opts, async t => {
  const { wv, asked, session, signIn } = await github(t);
  ui.githubSession = async (_s, options) => { asked.push(options); return session(options.forceNewSession ? 'good' : 'revoked'); };
  await signIn();
  assert.equal(asked.length, 2);
  assert.ok(wv.last('authSuccess'));
});

test('closing the dialog while the browser is open saves and pushes nothing', opts, async t => {
  const { bare, me, wv, run, session, signIn } = await github(t);
  const before = bare.head('master');
  me.commit('new', { 'b.txt': 'b\n' });
  await run('executePush', push);
  let finish = (_: any) => {};
  const waiting = new Promise<void>(ready => {
    ui.githubSession = () => new Promise(done => { finish = done; ready(); });
  });
  const pending = signIn();
  await waiting;
  await run('cancelSignIn');
  finish(session('good'));
  await pending;
  assert.equal(wv.last('authSuccess'), undefined);
  assert.equal(wv.last('authError'), undefined);
  assert.equal(bare.head('master'), before);

  ui.githubSession = async () => { throw new Error('User did not consent to login.'); };
  await signIn();
  assert.match(wv.last('authError').error, /did not consent/);
});

test('the GitHub token goes to github.com only', opts, async t => {
  const { remote, wv, server, asked, session, signIn } = await github(t);
  ui.githubSession = async () => { asked.push(1); return session('good'); };
  await signIn({ url: server.url });
  assert.match(wv.last('authError').error, /not on github\.com/);
  for (const url of ['https://github.com.example.com/team/repo.git', 'http://github.com/team/repo.git', 'git@github.com:team/repo.git']) {
    remote.url = url;
    await signIn({ url: 'https://github.com/team/repo.git' });
    assert.match(wv.last('authError').error, /not on github\.com/);
  }
  assert.equal(asked.length, 0);
});
