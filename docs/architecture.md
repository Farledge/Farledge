# Farledge Architecture (V1)

Farledge is a lightweight desktop workbench built with **Tauri 2.0**, **React**, and **Cordis** (core microkernel, static plugin registration). It replaces heavy code-first editors (like VS Code) for AI-era workflows where browsing, reading, and lightly editing *diverse file types* alongside Git, Diff, and a terminal is the primary need.

No AI features are included in V1.

## Design Principles

1. **Heavy IO in Rust, orchestration in Cordis, rendering in React.**
   - Rust (Tauri 2.0) handles filesystem access, file watching (`notify`), Git CLI commands, and PTY sessions (`portable-pty`).
   - Cordis runs purely inside the WebView as the microkernel for lifecycle management, dependency injection (`Service` / `inject`), per-project isolation, and revertible effects (`ctx.effect`).
   - React renders UI shells and consumes registries/stores via thin subscription hooks. High-frequency UI state (editor text, cursor, scroll, terminal bytes) never flows through the Cordis event bus.
2. **Project as a first-class Context.**
   - Opening a project creates a scoped Cordis context for that project.
   - Closing a project disposes its context, automatically tearing down watchers, subscriptions, Git polling, and PTY sessions in LIFO order.
3. **Read-first & strictly lazy-loaded heavy modules.**
   - Startup loads only the shell, project switcher, directory listing, and lightweight status.
   - CodeMirror 6 (`@codemirror/merge`), Markdown renderer, image previewer, PDF/media viewers (future), and `xterm.js` are loaded via dynamic `import()` only when opened.
4. **Static plugins in V1 (no Loader / Node Sidecar).**
   - Tauri 2.0 has no bundled Node.js runtime. V1 avoids `@cordisjs/loader` / `@cordisjs/fs-node` and registers all plugins statically into the frontend bundle.

## Layering

```
┌──────────────────────────────────────────────────────────┐
│ React Shell (Layout, Slots, Tabs, Status Bar, Modals)    │
└───────────────────────────┬──────────────────────────────┘
                            │ thin subscription hooks
┌───────────────────────────▼──────────────────────────────┐
│ Cordis Microkernel (WebView, pure TS)                    │
│  Root Context (global services & registries)             │
│   - workspace   (recent projects, active project)        │
│   - fileHandlers (viewer/editor matcher + lazy loader)   │
│   - uiSlots     (sidebar views, bottom panels, status)   │
│   - commands    (action & shortcut registry)             │
│   - tabs        (open tabs per project, dirty state)     │
│  Project Sub-Context (per open project, disposable)      │
│   - projectFs   (scoped FS + watcher subscription)       │
│   - projectGit  (M2: git status/stage/commit/log)        │
│   - projectPty  (M3: keep-alive PTY sessions)            │
└───────────────────────────┬──────────────────────────────┘
                            │ typed Tauri IPC / Channel
┌───────────────────────────▼──────────────────────────────┐
│ Tauri 2.0 Rust Core (src-tauri/)                         │
│  - fs commands (list_dir, read_text, read_binary, write, │
│    create, rename, remove, metadata)                     │
│  - watcher (notify, debounced change events)             │
│  - git CLI wrapper (M2: porcelain v2, diff, log, stage)  │
│  - pty manager (M3: portable-pty + Tauri Channel)        │
└──────────────────────────────────────────────────────────┘
```

## Planned Directory Layout

```
src-tauri/
  Cargo.toml
  tauri.conf.json
  capabilities/default.json
  src/
    lib.rs              # Tauri app builder & command registration
    main.rs
    commands/
      fs.rs             # Filesystem commands & path validation
      watcher.rs        # Debounced notify watcher
      git.rs            # (M2) System git CLI wrapper
      pty.rs            # (M3) portable-pty + Channel streaming
src/
  main.tsx              # Creates Cordis Root Context, registers plugins, mounts React
  App.tsx               # Workbench shell consuming UI slots
  core/
    context.ts          # Root/project context bootstrap & types
    services/
      workspace.ts      # Project list, open/close/switch, project sub-context lifecycle
      fileHandlers.ts   # Viewer/Editor registry (match, priority, lazy load)
      uiSlots.ts        # Sidebar panels, bottom panels, status bar items
      commands.ts       # Command registry
      tabs.ts           # Tab manager (open, close, active, dirty, mode)
    ipc/
      fs.ts             # Typed Tauri IPC wrappers for fs & watcher
    hooks/
      useCordis.ts      # React context + snapshot subscription helpers
  plugins/
    explorer/           # Sidebar file tree plugin
    viewer-markdown/    # Lazy Markdown viewer + CodeMirror edit toggle
    viewer-image/       # Lazy image viewer (zoom / fit)
    viewer-code/        # Lazy CodeMirror 6 text/code viewer & editor
    viewer-fallback/    # Unknown/binary info card + reveal/open externally
    git/                # (M2) Source control sidebar & decorations
    diff/               # (M2) CodeMirror 6 merge/diff viewer
    terminal/           # (M3) Keep-alive xterm.js bottom panel
  styles/
    index.css           # Tailwind CSS v4 + design tokens
```

## Milestones

- **M1 — Foundation & Multi-format File Workbench**
  - Tauri 2.0 + React + TypeScript + Vite + Tailwind + Cordis core scaffold
  - Rust FS commands + debounced `notify` watcher + folder picker + external open
  - Cordis Root/Project Context lifecycle + `fileHandlers` / `uiSlots` / `commands` / `tabs` services
  - Explorer sidebar, tab bar, status bar, resizable layout
  - Lazy viewers: Markdown (preview + edit), Image (zoom/fit), Code/Text (CodeMirror 6 + save), Fallback
- **M2 — Git & Diff**
  - Rust `git` CLI wrapper (`status --porcelain=v2 -z`, `diff`, `log`, `stage/unstage`, `restore`, `commit`, branch info)
  - Auto-refresh via watcher on workspace & `.git/HEAD` / `.git/index`
  - Source Control sidebar plugin + Explorer Git status decorations
  - Lazy Diff viewer built on `@codemirror/merge` (side-by-side / unified toggle)
- **M3 — Integrated Terminal**
  - Rust `portable-pty` session manager + Tauri 2 `Channel` streaming + login shell env inheritance
  - Lazy `@xterm/xterm` + `@xterm/addon-fit` bottom panel plugin
  - Multi-tab keep-alive sessions (DOM hidden on panel collapse; killed only on explicit close or project close)
- **M4 — Broader File Types (ongoing)**
  - PDF, CSV/table, audio/video, HTML preview, Excalidraw/diagram, etc., added purely as new Cordis viewer plugins without touching the shell.


## Multi-Project & Multi-Window (M4)

- **Single window, many projects.** `WorkspaceService` keeps `openProjects` and one disposable Cordis project scope fiber per root. Switching projects only changes `activeRoot`; no watcher, tab, draft, Git bucket, explorer cache, or PTY is torn down. `onActiveChange`, `onProjectOpen`, `onProjectClose(root)` and `onChange(payload)` carry explicit project identity so services update only the right bucket.
- **Per-project service buckets.** `TabService`, `GitService` and `TerminalService` key state by project root. Closing a project removes only that bucket and kills only its tracked PTY ids. The Explorer keeps a per-root tree/scroll cache refreshed in the background by watcher payloads. The terminal keeps every project's xterm mounted (CSS hidden) while the header shows only the active project's sessions.
- **New native windows.** `create_window` validates the optional root via `canonical_root`, percent-encodes it into `index.html?project=<encoded>`, and builds a dark `win-*` window matching the main window defaults. Each window boots an independent Cordis + React runtime and opens the query project on startup.
- **Window-scoped Rust resources.** Watchers are reference-counted per `(canonical_root, window_label)`; PTY sessions carry `owner_window` and all PTY commands check ownership. `WindowEvent::Destroyed` cleans up only the destroyed window's watchers and shells.
