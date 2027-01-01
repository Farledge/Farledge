# Changelog

All notable changes to Farledge will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-31

First public release of Farledge — a lightweight, dark-first desktop workbench for browsing, reading, and lightly editing project files.

### Added

- **Core Architecture & Multi-Project Workbench**
  - Built on Tauri 2.0, React 19, TypeScript, Vite, Tailwind CSS v4, and a static Cordis microkernel (`workspace`, `git`, `terminal`, `fileHandlers`, `uiSlots`, `commands`, `tabs`, `annotations`, and `settings` services).
  - Multi-project tabs in a single window with disposable per-project scopes, instant switching, and preserved editor drafts, Git state, explorer tree cache, and live terminal sessions.
  - Multi-window support (`Cmd/Ctrl+Shift+N`) with reference-counted filesystem watchers, window-owned PTY sessions, persisted multi-window sessions, workspace lists, pinned workspaces, and a switcher modal.
  - Split editor panes with tab drag-and-drop, tab context menu (close, split, copy, reload), live draft synchronization across panes, and mode isolation.
  - Settings modal for typography, workbench preferences, and configurable file-watcher ignore rules.
  - Redesigned Farledge logo and cross-platform app icons (persimmon railing mark).

- **Explorer & File Operations**
  - Virtualized file tree displaying only visible rows, with Git status decorations, persisted expanded projects, and expand/collapse all.
  - Context menu with New File, New Folder, Reload, Reveal, Open, Copy Path, Rename, and Move to Trash.
  - Multi-select, Explorer copy/paste, macOS Finder clipboard interop, and drag-and-drop import.
  - Root-confined Rust filesystem commands with symlink/traversal checks and conflict-safe saves preserving line endings.

- **Multi-Format Viewers & Editors**
  - Lazy-loaded viewers for Code/Text (CodeMirror 6), Markdown (preview with KaTeX math, Mermaid diagrams, and outline TOC + edit mode), Images (zoom/fit and SVG preview), PDF (`pdfjs-dist`), CSV/TSV Tables, HTML preview, Audio/Video media streaming (custom `farledge-media:` protocol with byte-range support), and fallback metadata cards.
  - CodeMirror 6 diff viewer (`@codemirror/merge`) with side-by-side and unified modes.

- **Source Control & Integrated Terminal**
  - System `git` CLI integration (`status --porcelain=v2`, diff, stage/unstage, discard, commit, log) with automatic watcher-driven refresh.
  - Keep-alive integrated terminal (`portable-pty` + `@xterm/xterm`) with multi-tab sessions across projects, resize/fit, flow control to pause programs that outrun the display, and clean teardown on close/exit.

- **AI-Friendly Context, CLI Control Plane & Review Annotations**
  - Copy file references (`@path:L…`) and Markdown snippets (`Cmd/Ctrl+Shift+C` / `Cmd/Ctrl+Shift+Alt+C`).
  - Inline review annotations (`Cmd/Ctrl+Shift+M`) persisted per project with editor line highlights, a Review sidebar, and Markdown/JSON export.
  - Local Unix socket CLI control plane (`farledge ping`, `context`, `open`, `diff`, `reveal`).

- **Quality & Reliability**
  - Vitest unit tests with v8 coverage for the frontend core (29 test files, 427 tests) and Rust unit tests across backend modules.
  - Safeguards for missing folders, stale workspace IDs, session write coalescing, watcher feedback loops, and CSP compatibility for dynamic CodeMirror styles.

### Notes

- Release binaries are currently unsigned (ad-hoc signed on macOS, not notarized). On macOS, you may need to allow the app under **System Settings → Privacy & Security** or run `xattr -cr /Applications/Farledge.app` on first launch.
