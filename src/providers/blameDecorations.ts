import * as path from 'path';
import * as vscode from 'vscode';
import { getBlame, type BlameLine } from '../git/blameParser';
import { runGit } from '../git/gitProcess';
import { getJetGitSettings } from '../utils/settings';
import { blameStyle, followEdits, isUncommitted, type BlameCell } from './blameColumn';

/** How the lines of one commit look. New lines share the entry with the hash ''. */
interface Mark {
  type: vscode.TextEditorDecorationType;
  hover?: vscode.MarkdownString;
}

interface FileBlame {
  marks: Map<string, Mark>;
  /** Keeps the place of the column on a line that was just added, until its cell is drawn. */
  spacer: vscode.TextEditorDecorationType;
  /** The commit of each line, '' for a new line. Empty when the file is not committed. */
  rows: string[];
}

const EDIT_DELAY = 500;
const LINE_END = 1_000_000;
/** In place of a commit: the empty line after the final line break, which belongs to none. */
const LAST_LINE = 'last line';

/**
 * The editor moves decorations by itself on every edit, before we hear of it. A floating cell then stays
 * at the left edge, also when joining two lines leaves it in the middle of one; an extra one drops
 * below the line instead of pushing the code and the cursor aside.
 */
const FLOAT = 'none; float: left; clear: left';

/**
 * Shows who changed each line, in a column before the code.
 * The setting `jetgit.blame.enabled` turns it on for every file; the toggle command overrides it for one file.
 *
 * All lines are decorated at once, with one decoration type per commit. The editor then moves the
 * cells by itself on scrolling and typing, and an edit only resends the few commits it touched.
 */
export class BlameDecorationProvider implements vscode.Disposable {
  private disposables: vscode.Disposable[] = [];
  private toggled = new Map<string, boolean>();
  private files = new Map<string, FileBlame>();
  private loading = new Map<string, AbortController>();
  private timers = new Map<string, NodeJS.Timeout>();
  private decorated = new WeakMap<vscode.TextEditor, FileBlame>();
  private settings = getJetGitSettings().blame;
  private head = '';
  private shownPaths = '';

  constructor(private workspaceRoot: string) {
    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.showAll()),
      vscode.workspace.onDidChangeTextDocument(e => {
        if (e.contentChanges.length > 0) this.onEdit(e);
      }),
      vscode.workspace.onDidSaveTextDocument(doc => this.reloadSoon(doc)),
      vscode.workspace.onDidCloseTextDocument(doc => {
        const uri = doc.uri.toString();
        this.forget(uri);
        this.toggled.delete(uri);
      }),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('jetgit.blame')) return;
        const before = this.settings;
        this.settings = getJetGitSettings().blame;
        // Turning the setting on or off applies to every file, also the ones toggled before
        if (before.enabled !== this.settings.enabled) this.toggled.clear();
        this.forgetAll();
        this.showAll();
      }),
      // A click on the column shows the commit. Only where blame was turned on for this file:
      // the click cannot be told apart from one at the start of the code.
      vscode.window.onDidChangeTextEditorSelection(e => {
        if (e.kind !== vscode.TextEditorSelectionChangeKind.Mouse) return;
        const uri = e.textEditor.document.uri.toString();
        const sel = e.selections[0];
        if (this.toggled.get(uri) !== true || !sel?.isEmpty || sel.active.character > 0) return;
        const hash = this.files.get(uri)?.rows[sel.active.line];
        if (hash) vscode.commands.executeCommand('jetgit.showCommitInLog', hash);
      }),
    );
    void this.readHead().then(head => { this.head ||= head; });
    this.showAll();
  }

  isEnabled(editor: vscode.TextEditor): boolean {
    if (editor.document.uri.scheme !== 'file') return false;
    const toggled = this.toggled.get(editor.document.uri.toString());
    // Editors inside a diff have no column of their own; blame there would shift one side only
    return toggled ?? (this.settings.enabled && editor.viewColumn !== undefined);
  }

  private isShown(editor: vscode.TextEditor): boolean {
    return this.isEnabled(editor) && !!this.files.get(editor.document.uri.toString())?.rows.length;
  }

  async toggle(editor: vscode.TextEditor, on = !this.isShown(editor)): Promise<void> {
    const doc = editor.document;
    const uri = doc.uri.toString();
    this.toggled.set(uri, on);
    this.forget(uri);
    if (on && await this.load(doc) && this.files.get(uri)?.rows.length === 0 && doc.getText() !== '') {
      this.toggled.delete(uri);
      vscode.window.showWarningMessage('No blame for this file: it is not committed yet.');
    }
    this.showAll();
  }

  /** Reloads the blame when the checked out commit has changed. */
  async onRepoChange(): Promise<void> {
    const head = await this.readHead();
    if (head === this.head) return;
    this.head = head;
    const visible = new Set(vscode.window.visibleTextEditors.filter(e => this.isEnabled(e)).map(e => e.document));
    const uris = new Set([...visible].map(doc => doc.uri.toString()));
    for (const uri of [...this.files.keys()]) {
      if (!uris.has(uri)) this.forget(uri);
    }
    // The old column stays until the new one is ready
    await Promise.all([...visible].map(doc => this.load(doc, true)));
    this.showAll();
  }

  private readHead(): Promise<string> {
    return runGit(this.workspaceRoot, ['rev-parse', 'HEAD']).then(out => out.toString().trim(), () => '');
  }

  private editorsOf(doc: vscode.TextDocument): vscode.TextEditor[] {
    return vscode.window.visibleTextEditors.filter(e => e.document === doc && this.isEnabled(e));
  }

  /** Tells the menus which files show blame, so they offer to show or to hide it. */
  private updateMenus(): void {
    const paths = [...new Set(vscode.window.visibleTextEditors.filter(e => this.isShown(e)).map(e => e.document.uri.fsPath))];
    const key = JSON.stringify(paths);
    if (key === this.shownPaths) return;
    this.shownPaths = key;
    void vscode.commands.executeCommand('setContext', 'jetgit.blamePaths', paths);
  }

  private stopLoading(uri: string): void {
    clearTimeout(this.timers.get(uri));
    this.timers.delete(uri);
    this.loading.get(uri)?.abort();
    this.loading.delete(uri);
  }

  private forget(uri: string): void {
    this.stopLoading(uri);
    // Disposing a type also removes its cells from the editors
    this.removeTypes(this.files.get(uri));
    this.files.delete(uri);
  }

  private removeTypes(file: FileBlame | undefined): void {
    for (const mark of file?.marks.values() ?? []) mark.type.dispose();
    file?.spacer.dispose();
  }

  private forgetAll(): void {
    for (const uri of new Set([...this.files.keys(), ...this.loading.keys(), ...this.timers.keys()])) this.forget(uri);
  }

  private onEdit({ document, contentChanges }: vscode.TextDocumentChangeEvent): void {
    const file = this.files.get(document.uri.toString());
    if (file && file.rows.length > 0) {
      const touched = followEdits(file.rows, contentChanges);
      if (touched) {
        for (const editor of this.editorsOf(document)) this.decorate(editor, file, touched);
      }
    }
    this.reloadSoon(document);
  }

  private reloadSoon(doc: vscode.TextDocument): void {
    const uri = doc.uri.toString();
    this.stopLoading(uri); // a blame of the text before this edit would not match the lines
    if (this.editorsOf(doc).length === 0) {
      this.forget(uri);
      return;
    }
    this.timers.set(uri, setTimeout(async () => {
      this.timers.delete(uri);
      if (await this.load(doc)) this.showAll();
    }, EDIT_DELAY));
  }

  /** Returns false when an edit or a newer load made this one useless. */
  private async load(doc: vscode.TextDocument, newStyle = false): Promise<boolean> {
    const uri = doc.uri.toString();
    this.stopLoading(uri);
    const abort = new AbortController();
    this.loading.set(uri, abort);
    // From the folder of the file, so nested repositories work too
    const lines = await getBlame(path.dirname(doc.uri.fsPath), path.basename(doc.uri.fsPath), {
      contents: doc.isDirty ? doc.getText() : undefined,
      signal: abort.signal,
    }).then(result => result.lines, () => []);
    if (this.loading.get(uri) !== abort) return false;
    this.loading.delete(uri);

    const rows = lines.map(l => isUncommitted(l) ? '' : l.hash);
    // Git does not count the empty line after the final line break
    while (rows.length > 0 && rows.length < doc.lineCount) rows.push(rows[rows.length - 1] === '' ? '' : LAST_LINE);

    // While typing, colors and width stay as they are, so only the lines that changed are redrawn
    const old = this.files.get(uri);
    if (old && !newStyle && rows.length > 0 && rows.every(hash => old.marks.has(hash))) {
      const touched = new Set<string>();
      for (let i = 0; i < Math.max(rows.length, old.rows.length); i++) {
        if (rows[i] === old.rows[i]) continue;
        for (const hash of [rows[i], old.rows[i]]) if (hash !== undefined) touched.add(hash);
      }
      old.rows = rows;
      if (touched.size > 0) for (const editor of this.editorsOf(doc)) this.decorate(editor, old, touched);
      return true;
    }

    const style = blameStyle(lines, this.settings.colors);
    const marks = new Map<string, Mark>([
      ['', { type: this.createType(style.uncommitted), hover: new vscode.MarkdownString('Not committed yet') }],
      [LAST_LINE, { type: this.createType(style.blank) }],
    ]);
    for (const l of lines) {
      const cell = style.cells.get(l.hash);
      if (cell && !marks.has(l.hash)) marks.set(l.hash, { type: this.createType(cell), hover: this.hover(l) });
    }
    // The end of a line moves to the new line on Enter. On a wrapped line it would indent the last part only,
    // so there it has no width. It must still exist: before a cell with nothing after it, VS Code 1.107
    // (Antigravity) puts the cursor of an empty line at the wrong side of the cell.
    const wraps = vscode.workspace.getConfiguration('editor', doc).get<string>('wordWrap', 'off') !== 'off';
    const spacer = vscode.window.createTextEditorDecorationType({
      after: wraps
        ? { contentText: '' }
        : { ...this.cellOptions(style.blank), textDecoration: `${FLOAT}; pointer-events: none` },
    });
    const file = { marks, rows, spacer };
    this.files.set(uri, file);
    this.removeTypes(old);
    for (const editor of this.editorsOf(doc)) this.decorate(editor, file);
    return true;
  }

  private showAll(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const uri = editor.document.uri.toString();
      const file = this.files.get(uri);
      if (!this.isEnabled(editor)) continue;
      if (file) {
        if (this.decorated.get(editor) !== file) this.decorate(editor, file);
      } else if (!this.loading.has(uri) && !this.timers.has(uri)) {
        void this.load(editor.document).then(done => { if (done) this.updateMenus(); });
      }
    }
    this.updateMenus();
  }

  /** Draws the cells of a file, or only those of some commits. */
  private decorate(editor: vscode.TextEditor, file: FileBlame, only: Iterable<string> = file.marks.keys()): void {
    if (this.decorated.get(editor) !== file) only = file.marks.keys();
    this.decorated.set(editor, file);
    const lines = new Map<string, number[]>([...only].map(hash => [hash, []]));
    file.rows.forEach((hash, line) => lines.get(hash)?.push(line));
    for (const [hash, at] of lines) {
      const mark = file.marks.get(hash);
      if (!mark) continue;
      editor.setDecorations(mark.type, at.map(line => ({
        range: new vscode.Range(line, 0, line, 0),
        hoverMessage: mark.hover,
      })));
    }
    editor.setDecorations(file.spacer, file.rows.map((_, line) => new vscode.Range(line, LINE_END, line, LINE_END)));
  }

  private createType(cell: BlameCell): vscode.TextEditorDecorationType {
    return vscode.window.createTextEditorDecorationType({ before: this.cellOptions(cell) });
  }

  private cellOptions(cell: BlameCell): vscode.ThemableDecorationAttachmentRenderOptions {
    return {
      contentText: cell.text,
      backgroundColor: cell.background,
      color: new vscode.ThemeColor(cell.background ? 'editorLineNumber.activeForeground' : 'editorLineNumber.foreground'),
      fontStyle: 'normal',
      fontWeight: 'normal',
      margin: '0 1.5ch 0 0',
      height: '100%', // no gaps between the colored cells
      textDecoration: FLOAT,
    };
  }

  private hover(line: BlameLine): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    // Only our own link may run a command: the other text comes from the repository
    md.isTrusted = { enabledCommands: ['jetgit.showCommitInLog'] };
    md.appendText(line.summary);
    md.appendMarkdown('\n\n');
    md.appendText(`${line.author} <${line.authorEmail}>, ${new Date(line.authorDate).toLocaleString()}`);
    const args = encodeURIComponent(JSON.stringify([line.hash]));
    md.appendMarkdown(`\n\n[Show ${line.hash.slice(0, 8)} in Jet Log](command:jetgit.showCommitInLog?${args})`);
    return md;
  }

  dispose(): void {
    this.forgetAll();
    for (const d of this.disposables) d.dispose();
  }
}
