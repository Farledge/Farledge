# Farledge

A lightweight, dark-first desktop workbench for browsing, reading and lightly editing any kind of project file. Built with **Tauri 2.0 + React + TypeScript + Vite + Tailwind CSS v4 + Cordis** (core microkernel, static plugin registration). Local files only — no AI features, no Node sidecar.

See [`docs/architecture.md`](docs/architecture.md) for the full design and milestone plan.

## Status — Milestone 4 (V1 complete)

M1–M4 deliver the foundation, the multi-format file workbench, Git & diff support, an integrated keep-alive terminal, and multi-project + multi-window workflows:

- **Rust core (`src-tauri/`)**:
  - M1: root-confined filesystem commands (`list_dir`, `read_text_file`, `read_binary_base64`, `write_text_file`, `create_entry`, `rename_entry`, `delete_entry`), a debounced `notify` watcher emitting `farledge://fs-changed`, native folder picker (`tauri-plugin-dialog`), and validated open/reveal helpers (`tauri-plugin-opener`).
  - M2: system-`git` CLI commands (`git_status` via porcelain v2, `git_diff_file`, `git_stage`, `git_unstage`, `git_discard`, `git_commit`, `git_log`) running on Tauri's blocking pool, with `--` path guards, `GIT_OPTIONAL_LOCKS=0` for read-only commands, traversal/symlink protection, and binary/5 MB guards.
  - M3: `portable-pty` terminal backend (`pty_spawn`, `pty_write`, `pty_ack`, `pty_resize`, `pty_kill`, `pty_kill_for_cwd`) streaming base64 output over a Tauri `Channel<PtyEvent>` (lossless split UTF-8), login-shell PATH inheritance, resize clamping, and cleanup on project close and app exit.
  - M4: multi-window safety — reference-counted watchers per `(canonical_root, window_label)`, window-owned PTY sessions (kill/write/resize are window-scoped), `create_window` with validated + percent-encoded `?project=` URLs, and `WindowEvent::Destroyed` cleanup of watchers and PTYs for the destroyed window only.
- **Cordis microkernel (`src/core/`)**: root context with `workspace`, `git`, `terminal`, `fileHandlers`, `uiSlots`, `commands` and `tabs` services. Multiple projects can be open at once in one window, each with its own disposable project scope fiber (watcher + event subscription owned by `ctx.effect`). Services keep per-project buckets so switching projects is instant and preserves tabs/drafts, Git status/log, explorer tree cache, and live terminal sessions; closing a project cleans up only that project. Multi-window mode gives each native window its own Cordis + React runtime. Plugins are registered statically; heavy modules are loaded via dynamic `import()`.
- **Shell (`src/App.tsx`)**: compact project bar (project pills with unsaved dots, per-project close, open-in-new-window, New Window), activity rail (Files, Source Control), resizable sidebar, tab bar (file and diff tabs), `Suspense` + error boundary viewer host, lazy-mounted keep-alive bottom panel (resizable, persisted height), status bar (branch item, save state, Terminal toggle), dynamic window title, and an empty state with recent projects (open here or in a new window).
- **Plugins (`src/plugins/`)**: Explorer tree with Git status badges and per-project tree/scroll cache, Source Control sidebar (staged/unstaged/untracked/conflict groups, commit box, recent commits), lazy `@codemirror/merge` diff viewer (Side by Side / Unified, collapse unchanged, binary/oversized notices, Open File), lazy `@xterm/xterm` terminal panel (kept-alive multi-tab sessions across projects, fit/resize, exit banner with Restart/Close), Markdown preview + CodeMirror edit, Image viewer, CodeMirror code viewer/editor, and a fallback metadata card.
- **Review annotations (`src/plugins/review/`)**: attach inline notes to a file, Markdown preview, or diff line range with `Cmd/Ctrl+Shift+M` (or the Annotate icon in Code, Markdown and Diff toolbars); notes persist per project in `localStorage`, highlight annotated lines subtly in the editor, show a quiet status-bar count, and live in the **Review** sidebar where they can be edited, deleted, or copied as an agent-ready Markdown prompt or structured JSON. `farledge context --json` also reports `annotationCount` for the active project.
- **Checkpoints (`src/plugins/checkpoints/`)**: save the state of any folder, with or without Git, see what changed since, compare versions (text, Markdown, tables and images), and restore one item or everything. Copies are kept outside the project, and limits can be changed in Settings. See [`docs/checkpoints.md`](docs/checkpoints.md).

V1 is feature-complete. AI features, WebGL terminal addon, split-pane terminals, cross-window tab drag-and-drop, and dynamic third-party plugins are intentionally out of scope.

## Development

Requires Node 20+, pnpm, Rust stable, and the Tauri prerequisites for your OS (on macOS: Xcode Command Line Tools).

```sh
pnpm install
pnpm tauri dev       # run the desktop app in development
```

Other useful commands:

```sh
pnpm dev             # Vite dev server only (http://localhost:1420)
pnpm typecheck       # tsc --noEmit
pnpm build           # TypeScript check + production web build
pnpm tauri build     # bundle the desktop app
cargo test --manifest-path src-tauri/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml
```

## CLI & Agent Integration

A running Farledge instance exposes a local Unix control socket (mode `0600` inside an owner-only `0700` directory) for read-only context inspection and UI navigation. The same `farledge` binary doubles as the CLI:

```sh
farledge open src/main.tsx:42 --json       # open a file, jump to line 42 (or :10-25)
farledge open README.md --line 10 --end-line 20 --project .
farledge diff src/core/services/tabs.ts --staged
farledge reveal src/lib/path.ts            # expand ancestors + select in Explorer
farledge reveal src/lib/path.ts --os       # reveal in the OS file manager
farledge context --with-text --json        # active project, tabs, active tab selection
farledge ping --json
```

- **Socket path**: `FARLEDGE_SOCKET` if set, otherwise `$XDG_RUNTIME_DIR/farledge/control.sock`, otherwise `/tmp/farledge-<uid>/control.sock`. Terminals opened inside Farledge inherit `FARLEDGE_SOCKET`, so agents launched there automatically target the right instance.
- **Surface**: only `ping`, `context`, `open`, `diff`, and `reveal` (no shell execution, no file writes/deletes). Paths are canonicalized and must stay inside the project root.
- **Output & exit codes**: pass `--json` for machine-readable output (errors print `{"ok":false,"error":"..."}` on stdout). Exit `0` = success, `1` = runtime error (not running / timeout / rejected path), `2` = CLI usage error. Run `farledge help` for all options and examples.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Cmd/Ctrl+O` | Open folder |
| `Cmd/Ctrl+S` | Save active file |
| `Cmd/Ctrl+W` | Close active tab |
| `Cmd/Ctrl+E` | Toggle Read / Edit mode |
| `Cmd/Ctrl+Enter` | Commit staged changes (inside commit message box) |
| `Cmd/Ctrl+Shift+C` | Copy reference (`@path:L…`) for the active file/selection |
| `Cmd/Ctrl+Shift+Alt+C` | Copy selection with path as a Markdown snippet |
| `Cmd/Ctrl+Shift+M` | Add a review note at the current selection / line |
| ``Cmd/Ctrl+` `` | Toggle integrated terminal (keeps sessions alive) |
| `Cmd/Ctrl+Shift+N` | Open a new native window |

Standard terminal keys (`Ctrl+C`, `Ctrl+W`, `Ctrl+E`, `Ctrl+S`, `Ctrl+L`, `Ctrl+R`, `Ctrl+A`, `Ctrl+D`, …) are never hijacked while focus is inside the terminal.

## Project layout

```
src/                 React shell, Cordis core services, static plugins
  core/              context, services, IPC wrappers, React hooks
  plugins/           explorer, git, diff, terminal, viewer-markdown, viewer-image, viewer-code, viewer-fallback
  components/        shell UI pieces
  styles/            Tailwind CSS v4 + design tokens + Markdown/CodeMirror styling
src-tauri/           Rust backend (commands, watcher, capabilities, icons)
```

## Security notes

- Every filesystem command validates paths against the canonical project root (symlink-aware); the webview cannot reach files outside the open project.
- Git commands invoke the system `git` binary directly — no `git2`/libgit2 and no new capabilities are added; repository paths are validated and passed after `--`. Untracked deletions never follow symlinks outside the repository.
- The capability file grants only `core:default`, `dialog:allow-open` and `dialog:allow-message`. Open/reveal actions are validated in Rust before calling `tauri-plugin-opener`; images are sent as base64 data URLs, so no asset protocol or broad filesystem scope is enabled.
- Terminal sessions start only inside the canonical project root, stream bytes over a per-session Tauri channel (pausing the program while too much output is still waiting to be displayed), and are killed (in bounded time, without waiting for processes that detached from the shell) on explicit close, project close, and app exit. In multi-window mode every PTY is owned by its window, and filesystem watchers are reference-counted per window so closing one window never disturbs another.
- Dynamically created windows use labels `win-*` and share the same minimal capability set; the only added permission is `core:window:allow-set-title` for keeping the native title in sync with the active project.
