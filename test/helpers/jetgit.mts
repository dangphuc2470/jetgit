/**
 * Loads the real extension sources (not copies) for the stress tests.
 * The sources use extensionless imports and `vscode`, so they are bundled in
 * memory with esbuild, and `vscode` is replaced by the small stub below.
 */
import { buildSync } from 'esbuild';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'jetgit-stress-'));
process.on('exit', () => fs.rmSync(WORK, { recursive: true, force: true }));

// Personal git settings must not change the results
process.env.GIT_CONFIG_GLOBAL = path.join(WORK, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.HOME = WORK;
for (const k of ['GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'VISUAL', 'EDITOR', 'LANGUAGE', 'LC_MESSAGES']) delete process.env[k];
process.env.LC_ALL = 'en_US.UTF-8';
process.env.TERM = 'dumb';
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, `[user]
	name = Test Dev
	email = dev@example.com
[init]
	defaultBranch = master
[commit]
	gpgsign = false
[protocol "file"]
	allow = always
[gc]
	auto = 0
`);

export interface VscodeStub {
  shown: { level: string; text: string }[];
  commands: { id: string; args: any[] }[];
  /** Picks the button in a dialog; returns undefined (dismiss) by default. */
  answer: (text: string, buttons: string[]) => string | undefined;
  folder: string;
  newPanel?: () => any;
  /** Answers a GitHub sign-in in the browser. */
  githubSession?: (scopes: string[], options: any) => Promise<any>;
  /** Text typed into the next input boxes. */
  input?: string;
}
export const ui: VscodeStub = { shown: [], commands: [], answer: () => undefined, folder: '' };
(globalThis as any).__jetgitUi = ui;

const VSCODE_STUB = `
const ui = globalThis.__jetgitUi;
const disposable = { dispose() {} };
const ask = level => async (text, ...rest) => {
  ui.shown.push({ level, text });
  return ui.answer(text, rest.filter(r => typeof r === 'string'));
};
class Uri {
  constructor(p, scheme = 'file') { this.path = p; this.fsPath = p; this.scheme = scheme; }
  static file(p) { return new Uri(p); }
  static from(o) { return new Uri(o.path, o.scheme); }
  static parse(p) { return new Uri(p); }
  static joinPath(u, ...s) { return new Uri([u.path, ...s].join('/')); }
}
class EventEmitter { constructor() { this.event = () => disposable; } fire() {} }
module.exports = {
  Uri, EventEmitter,
  ViewColumn: { One: 1, Active: -1 }, StatusBarAlignment: { Left: 1 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, ProgressLocation: {},
  ThemeColor: class {}, ThemeIcon: class {}, TreeItem: class {}, Position: class {}, Range: class {},
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  window: {
    activeColorTheme: { kind: 2 },
    showInformationMessage: ask('info'), showWarningMessage: ask('warn'), showErrorMessage: ask('error'),
    showQuickPick: async () => undefined, showInputBox: async () => ui.input,
    onDidChangeActiveColorTheme: () => disposable, setStatusBarMessage: () => disposable,
    withProgress: (_o, fn) => fn({ report() {} }, { onCancellationRequested: () => disposable }),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    createWebviewPanel: () => ui.newPanel(),
  },
  workspace: {
    get workspaceFolders() { return ui.folder ? [{ name: ui.folder.split('/').pop(), uri: Uri.file(ui.folder) }] : []; },
    getConfiguration: () => ({ get: (_k, d) => d, inspect: () => undefined }),
    onDidChangeConfiguration: () => disposable,
  },
  commands: { executeCommand: async (id, ...args) => { ui.commands.push({ id, args }); } },
  extensions: { getExtension: () => undefined },
  authentication: { getSession: async (_id, scopes, options) => ui.githubSession(scopes, options) },
};`;

/** A webview (panel or view) that records what the extension posts to it. */
export function fakeWebview() {
  const posted: any[] = [];
  let onMessage: (m: any) => any = () => {};
  const webview = {
    cspSource: '', html: '', options: {},
    asWebviewUri: (u: any) => u.path,
    postMessage: async (m: any) => { posted.push(m); return true; },
    onDidReceiveMessage: (fn: any) => { onMessage = fn; return { dispose() {} }; },
  };
  const view = {
    webview, visible: true, title: '', viewColumn: 1, badge: undefined as any,
    reveal() {}, show() {}, dispose() {},
    onDidDispose: () => ({ dispose() {} }), onDidChangeVisibility: () => ({ dispose() {} }),
    onDidChangeViewState: () => ({ dispose() {} }),
  };
  return {
    view, posted,
    send: async (m: any) => onMessage(m),
    last: (type: string) => posted.filter(m => m.type === type).at(-1)?.payload,
  };
}

function bundle(name: string, entry: string): any {
  const stub = path.join(WORK, 'vscode-stub.cjs');
  fs.writeFileSync(stub, VSCODE_STUB);
  const out = path.join(WORK, `${name}.cjs`);
  buildSync({
    stdin: { contents: entry, resolveDir: ROOT, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'error',
    alias: { vscode: stub },
  });
  return createRequire(import.meta.url)(out);
}

export const ext = bundle('ext', `
export { GitService } from './src/git/gitService';
export { RebaseHandler } from './src/git/rebaseHandler';
export * as stagingOps from './src/git/operations/stagingOperations';
export * as blame from './src/git/blameParser';
export { blameStyle, followEdits } from './src/providers/blameColumn';
export * as conflictUtils from './src/git/conflictUtils';
export { buildGraph } from './src/git/graphBuilder';
export { CommitViewProvider } from './src/views/commitPanel';
export { GraphViewProvider } from './src/views/graphPanel';
export { CommitReviewPanel } from './src/views/commitReviewPanel';
export { ChangelistTreeProvider } from './src/views/changelistTree';
export { MergeEditorPanel } from './src/views/mergeEditorPanel';
export { ConflictsDialogPanel } from './src/views/conflictsDialogPanel';
export * as conflictResolution from './src/views/graphActions/conflictResolution';
export { handleCommitAction } from './src/views/graphActions/commitActions';
export { handleRemoteAction } from './src/views/graphActions/remoteActions';
export { PushDialogPanel } from './src/views/pushDialogPanel';
`);

export const web = bundle('web', `
export * as review from './webview/review/diffParser';
export { state as reviewState } from './webview/review/state';
export * as inline from './webview/commit/diffParser';
export { followSuggestion } from './webview/commit/state';
export * as merge from './src/shared/mergeResolveUtil';
export * as scrollSync from './webview/shared/scrollSync';
export * as diffView from './webview/review/diffView';
export * as resultText from './webview/merge/resultText';
export { highlightCode } from './webview/shared/syntaxHighlight';
`);

let counter = 0;

/** A real git repository in a temp folder. */
export class Repo {
  dir: string;
  constructor(dir?: string, init = true, initArgs: string[] = []) {
    this.dir = dir ?? path.join(fs.realpathSync(WORK), `repo${++counter}`);
    fs.mkdirSync(this.dir, { recursive: true });
    if (init) this.git('init', '-q', ...initArgs);
  }
  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
  }
  try(...args: string[]) {
    const r = spawnSync('git', args, { cwd: this.dir, encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  }
  write(file: string, content: string | Buffer): this {
    const p = path.join(this.dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return this;
  }
  read(file: string): string { return fs.readFileSync(path.join(this.dir, file), 'utf8'); }
  exists(file: string): boolean { return fs.existsSync(path.join(this.dir, file)); }
  commit(message: string, files?: Record<string, string | Buffer>): string {
    for (const [f, c] of Object.entries(files ?? {})) this.write(f, c);
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', message);
    return this.head();
  }
  head(ref = 'HEAD'): string { return this.git('rev-parse', ref).trim(); }
  /** Paths changed by a commit, unquoted. */
  filesIn(ref = 'HEAD'): string[] {
    return this.git('show', '--format=', '--name-only', '--no-renames', '-z', ref).split('\0').filter(Boolean).sort();
  }
  porcelain(): string[] {
    return this.git('status', '--porcelain=v1', '-uall', '-z', '--no-renames').split('\0').filter(Boolean).sort();
  }
  get service(): any { return new ext.GitService(this.dir); }
  sub(name = `wt${++counter}`): string { return path.join(path.dirname(this.dir), name); }
}

/** The commit tool window running on a repo, driven by the messages the webview sends. */
export async function openCommitPanel(repo: Repo) {
  ui.folder = repo.dir;
  ui.shown.length = 0;
  ui.commands.length = 0;
  const service = repo.service;
  const provider = new ext.CommitViewProvider({ path: '/ext' }, service, { appendLine() {} });
  const wv = fakeWebview();
  provider.resolveWebviewView(wv.view, {}, {});
  const refresh = async () => {
    for (let i = 0; i < 500 && provider.isRefreshing; i++) await new Promise(r => setTimeout(r, 10));
    await provider.refresh();
    return wv.last('status');
  };
  await refresh();
  return {
    provider, service, refresh,
    send: (type: string, payload?: any) => wv.send({ type, payload }),
    /** The files the webview ticks after a refresh (webview/commit/App.svelte, 'status'). */
    ticked: () => wv.last('status').files.filter((f: any) => f.staged && !f.partiallyStaged).map((f: any) => f.path),
    status: () => wv.last('status'),
    errors: () => ui.shown.filter(s => s.level === 'error').map(s => s.text),
  };
}

/** The Jet Log on a repo. Like the real one, it is not ready until its webview says so. */
export function openLog(repo: Repo) {
  ui.folder = repo.dir;
  ui.shown.length = 0;
  const provider = new ext.GraphViewProvider({ path: '/ext' }, repo.service, { appendLine() {} });
  const wv = fakeWebview();
  return {
    provider, wv,
    open: () => { provider.resolveWebviewView(wv.view, {}, {}); return wv.send({ type: 'ready' }); },
    hashes: () => wv.last('commits').commits.map((c: any) => c.hash),
  };
}

/** Opens a file in the real diff editor panel and computes the blocks as its webview does. */
export async function openReview(repo: Repo, file: string) {
  ui.shown.length = 0;
  const wv = fakeWebview();
  ui.newPanel = () => wv.view;
  ext.CommitReviewPanel.currentPanel = undefined;
  ext.CommitReviewPanel.createOrShow({ path: '/ext' }, repo.service, file, [file]);
  for (let i = 0; i < 500 && !wv.last('fileDiff'); i++) await new Promise(r => setTimeout(r, 5));
  const s = web.reviewState;
  Object.assign(s, wv.last('fileDiff'), { filePath: file });
  web.review.parseDiffData(s.diff);
  return { s, wv };
}

export const reviewBlocks = async (repo: Repo, file: string) => (await openReview(repo, file)).s;

/** Ticks exactly the given blocks, as clicking their checkboxes in the diff editor does. */
export async function stageBlocks(repo: Repo, file: string, pick: (i: number) => boolean) {
  const { s, wv } = await openReview(repo, file);
  s.blocks.forEach((b: any, i: number) => { b.staged = pick(i); });
  await wv.send({
    type: 'updateBlockStage',
    payload: {
      filePath: file,
      stagedContent: web.review.buildStagedContent(s.baseContent, s.currentContent, s.blocks),
      stagedCount: s.blocks.filter((b: any) => b.staged).length,
      totalCount: s.blocks.length,
    },
  });
  const errors = ui.shown.filter(m => m.level === 'error').map(m => m.text);
  if (errors.length > 0) throw new Error(errors.join('\n'));
  return s;
}

/** Deterministic random numbers, so a failing seed can be replayed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), bool: (p = 0.5) => next() < p };
}
