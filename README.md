<div align="center">
  <img src="icon.png" alt="JetGit Icon" width="96" />
  <h1>JetGit</h1>
  <p>
    IntelliJ &amp; JetBrains style Git client for VS Code, Cursor, Windsurf, and Antigravity.<br />
    Powered by <strong>Svelte 5</strong> and the <strong>LinearBek DAG graph engine</strong>.
  </p>
  <p>
    <a href="https://marketplace.visualstudio.com/items?itemName=phucdnh.jetgit-scm">
      <img src="https://img.shields.io/badge/VS_Code-Marketplace-007ACC?style=for-the-badge" alt="VS Code Marketplace" />
    </a>
    <a href="https://open-vsx.org/extension/phucdnh/jetgit-scm">
      <img src="https://img.shields.io/open-vsx/v/phucdnh/jetgit-scm?style=for-the-badge&logo=eclipseide&label=Open%20VSX&color=a60ee5" alt="Open VSX" />
    </a>
  </p>
</div>

![JetGit Workspace Overview](resources/screenshots/All_features.png)

---

## Features

### Visual Commit Graph
Smooth Bezier commit graph with **LinearBek** layout, instant filtering (text, hash, branch, author, date, path), and a commit details inspector.

![JetGit Commit Graph](resources/screenshots/Graph.png)

### Side-by-Side Diff Review
2-way diff viewer with an editable working copy, hunk revert (`>>`), and partial block staging.

- Switch between the side-by-side and the **unified** view.
- Highlight changes by line, word, or character, and ignore whitespace.
- Collapse unchanged lines, or show whitespace and indent guides.
- Right-click a side for its git blame, and press `F4` to open the file.

![JetGit 2-Way Diff Review](resources/screenshots/2_way_review.png)

### 3-Way Merge Tool
IntelliJ-style **Yours / Result / Theirs** merge editor with synchronized scrolling and color-coded conflict/change gutters.

- Take or ignore each change with one click, or apply all non-conflicting changes at once.
- Let the **magic wand** resolve everything that needs no decision, even when both sides changed different words of the same line.
- Edit the result like any other text, with undo for both typing and picked changes.
- See who wrote each side with git blame, and press `F4` to jump to the source.
- Reload the window in the middle of a merge, and the merge editor opens again.

![JetGit 3-Way Merge](resources/screenshots/3_way_merge.png)

### Git Blame
Author and date of every line in a column beside the code, like **Annotate with Git Blame** in IntelliJ. It works in the editor, the diff viewer, and the merge editor.

- Right-click in the editor or on the line numbers and choose **Show Git Blame**, or turn it on for every file in the settings.
- Color the column by age or by author, or use no colors.
- Hover over a line to see its commit, and open that commit in Jet Log.

![JetGit Git Blame](resources/screenshots/Blame.png)

### Commit Window, Changelists, Stash & AI Commit
Group changes into custom changelists, switch tree/flat views, manage Git Stashes (`Pop`, `Apply`, `Drop`), amend commits, and generate commit messages with AI.

![JetGit Commit Tool Window](resources/screenshots/Changes.png)

| AI Commit Message | Stash Manager |
| :---: | :---: |
| ![AI Commit Message](resources/screenshots/AI_Generated_Commit_Message.png) | ![Stash Manager](resources/screenshots/Stash.png) |

### Branch Manager & Context Menus
Organized `HEAD`, Local, Remote, and Tags tree with full actions (Checkout, Compare, Merge, Rebase, Worktrees, Push, Pull, Rename, Delete), plus standalone Push and Conflicts dialogs.

![JetGit Branch Manager](resources/screenshots/Branch.png)

### Interactive Rebase
Drag-and-drop commit reordering with `pick`, `reword`, `edit`, `squash`, `fixup`, and `drop` directly from Git Log.

### Sign In When Git Needs It
If a push or pull is refused because Git has no login, JetGit asks for one: with the browser for GitHub, or with an access token.

### Settings
Tune per-panel font sizes, the blame column, advanced remote fetch menu density, and `--no-ff` merge behaviour.

![JetGit Settings](resources/screenshots/Setting.png)

---

## Keyboard Shortcuts

| Action | macOS | Windows / Linux |
| :--- | :--- | :--- |
| **Push** | `Cmd+Shift+K` | `Ctrl+Shift+K` (Windows) |
| **Next / Previous Difference** (diff, merge) | `F7` / `Shift+F7` | `F7` / `Shift+F7` |
| **Jump to Source** (diff, merge) | `F4` | `F4` |
| **Undo / Redo** (diff, merge) | `Cmd+Z` / `Cmd+Shift+Z` | `Ctrl+Z` / `Ctrl+Shift+Z` |
| **Apply the merge** | `Cmd+Enter` | `Ctrl+Enter` |

To open the other windows from the keyboard, assign your own keys to **Open Git Log**, **Open Commit Tool Window**, and **Toggle Git Blame** in the Keyboard Shortcuts of your editor.

---

## Requirements

- VS Code `^1.85.0` or compatible editors (Cursor, Windsurf, Antigravity, Void, VSCodium).
- Git `2.0+` in your system `PATH`.

---

## Acknowledgements & Credits

Originally based on `intellij-git-ext` by **Murat Böck** ([muratbock.com](https://muratbock.com)).  
Rewritten with Svelte 5, modernized with the LinearBek DAG engine, and maintained by **Dang Phuc** ([github.com/dangphuc2470](https://github.com/dangphuc2470)).

---

## Disclaimer & License

JetGit is an independent open-source extension and is not affiliated with or endorsed by JetBrains s.r.o.  
[MIT License](LICENSE) — Copyright (c) 2024 Murat Böck, Copyright (c) 2026 Dang Phuc.
