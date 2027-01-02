# Agents

Status: **design, nothing is implemented yet.**

## Why

Farledge is for people who let agents work on their files. Today those agents run in the terminal, where Farledge sees only screen output. Starting them itself lets Farledge save a version of the files before each task, show what the agent is doing, ask before risky steps, and show what changed afterwards.

## Goals

- Talk to an agent, watch its work, approve or reject steps, and stop it.
- Every task ends with "What changed". In projects with a [history](history.md), it can be undone.
- The conversation belongs to Farledge. It survives restarts, and can continue with another agent.
- Work well for people who never start a new conversation.

## Non-goals

- Our own agent, or direct calls to model APIs. Agents bring their own models and login.
- A sandbox. Agents run with the user's full permissions.
- Conversations of agents started in the terminal.
- Several agents working in one conversation at the same time.

## Overview

```
Agent sidebar (React)
      │  commands, Channel<AgentEvent>
      ▼
Agent service (Rust)
  conversations, turns, permissions, handoff
      │               │                │
      ▼               ▼                ▼
  SQLite          History         Agent process
                                  ACP over stdin/stdout
                                       │
                                  claude-agent-acp, later codex-acp
```

Agents are connected through the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), version 1. Version 2 is still a preview. Agents still differ in details, so each one also has a small profile, see [Agent profiles](#agent-profiles).

The service lives in Rust because it must keep saving while the webview reloads or a window is busy.

## Conversations and agent sessions

These are two different things, and the design depends on keeping them apart:

| | Conversation | Agent session |
|---|---|---|
| What it is | What the user sees | The agent's working memory |
| Owner | Farledge | The agent |
| Length | Unlimited | Limited by the model |
| Lifetime | Until the user deletes it | Replaceable at any time |

A conversation uses one or more agent sessions over time. A new one starts whenever the user switches agents, or when the old one cannot continue. The conversation stays the same.

### Several projects

A workspace can hold several projects, but it does not own conversations, because adding a folder can turn it into a different workspace.

- A conversation belongs to **one main project**, the active one when it starts. It is the agent's working folder, and the sidebar shows the conversations of the active project.
- The user can **add other open projects**, such as a backend to its frontend. Farledge never adds them by itself: each one may need a first version, and gives the agent more files to change by mistake.
- Added projects are passed as ACP `additionalDirectories`, if the agent supports them. Otherwise the choice is not offered. The full list has to be sent again with every `session/resume` and `session/load`. Adding or removing a project takes effect with the next message, by resuming the session with the new list, or with a handoff if that is not possible.
- Every included project with a history gets its own versions for each turn. **What changed** groups files by project, and undo covers one project or all of them that have a history.
- If one project is inside another, only the outer one saves versions.
- If an included project is missing, say so and let the user remove it from the conversation or cancel. Do not silently continue without it.

Adding projects is not a security limit. An agent can change files in a project that is not included, and those changes may not be possible to undo.

The UI never says "session". It says **conversation** and **New task**.

## Storage

One SQLite database for all projects, `<data folder>/agent/conversations.db`, through `rusqlite` with SQLite bundled. The user can choose the [data folder](history.md#data-folder).

```sql
CREATE TABLE conversations (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,      -- main project; same ID as the history: hash of the canonical root
  root        TEXT NOT NULL,      -- for display
  title       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE conversation_projects (   -- added projects, without the main one
  conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  project_id       TEXT NOT NULL,
  root             TEXT NOT NULL,
  PRIMARY KEY (conversation_id, project_id)
);

CREATE TABLE agent_sessions (
  id                 TEXT PRIMARY KEY,
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent              TEXT NOT NULL,           -- "claude", "codex"
  native_session_id  TEXT,                    -- the agent's own ID
  context_used       INTEGER,                 -- from usage_update
  context_size       INTEGER,
  created_at         INTEGER NOT NULL
);

CREATE TABLE turns (
  id                TEXT PRIMARY KEY,
  conversation_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_session_id  TEXT REFERENCES agent_sessions(id),
  origin            TEXT NOT NULL,            -- user, agent (see "Work without a prompt")
  status            TEXT NOT NULL,            -- see "Turn states"
  stop_reason       TEXT,
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER
);

CREATE TABLE turn_versions (                  -- one row for each project in the turn
  turn_id              TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  project_id           TEXT NOT NULL,
  root                 TEXT NOT NULL,
  start_version_id     TEXT,                  -- state before the turn; NULL: no history
  end_version_id       TEXT,                  -- state after it; NULL: not saved
  PRIMARY KEY (turn_id, project_id)
);

CREATE TABLE items (
  id               TEXT PRIMARY KEY,
  conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_id          TEXT REFERENCES turns(id) ON DELETE CASCADE,
  seq              INTEGER NOT NULL,          -- order within the conversation
  kind             TEXT NOT NULL,             -- message, thought, tool, plan, permission, notice
  role             TEXT,                      -- user, assistant
  native_id        TEXT,                      -- ACP messageId or toolCallId
  status           TEXT,
  text             TEXT,
  data_json        TEXT,                      -- details of each kind
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (conversation_id, seq)
);

CREATE TABLE item_outputs (
  item_id    TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  truncated  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX conversations_by_project ON conversations(project_id, updated_at);
CREATE INDEX turns_by_conversation ON turns(conversation_id, started_at);
CREATE INDEX items_by_turn ON items(turn_id);
```

Rules:

- **Record the schema version** in `PRAGMA user_version` from the first release. Each migration runs in one transaction. A database from a newer version is not opened, and the app says so.
- Turn on `foreign_keys` for every connection; SQLite leaves it off by default. Use WAL mode and a busy timeout, because two copies of the app can be open.
- All writes go through one connection, off the UI thread.
- The directory is readable only by the user (`0700` on Unix). Conversations can hold private data.
- Large tool output goes into `item_outputs`, is cut at 1 MB, and is loaded only when opened.
- Unknown ACP updates are ignored and logged without their contents. They must not end the turn.
- If the database cannot be opened, say so and do not start an agent. The rest of Farledge keeps working.

## One turn

1. **Save the user's message** and a turn with status `preparing`.
2. **Get every included project ready.** The message is sent only after this finishes.
   - **With a history**: save a version if anything changed since the last one.
   - **With Git**: if there are uncommitted changes, show "3 files have uncommitted changes". This is only a reminder and blocks nothing. Committing is up to the user.
   - **With neither**: ask once whether to [keep a history](history.md#asking-the-user).
3. **Send `session/prompt`** and set the turn to `running`.
4. **Handle each `session/update`**: show it right away, and save it as described below.
5. **The response to `session/prompt` ends the turn.** Save its `stopReason`.
6. **Show What changed**, once the agent is quiet.
   - **With a history**: save another version and compare it with the one from step 2. Offer **Undo**.
   - **Without**: list the files that changed during the turn. With Git, their diff is against the last commit, so it can include earlier edits, and the UI says so. There is no **Undo**.

Changed files are found without scanning the whole project, as described in [Following changes](checkpoints.md#following-changes).

**The first message in a project with a history** needs a complete first version, which can take a while in a large folder. Show the progress, and offer **Continue without undo**. That turn then has no version, and says so. After a restart, Farledge looks for missed changes in the background when the Agent view opens; a message sent before that is done waits for it.

The versions of the latest turn are never removed while the agent process runs, because background work can still change files.

Only one turn runs per project at a time. A turn that includes two projects blocks both, and projects inside one another count as the same. With two, "What changed" could not tell their changes apart. Changes the user or other programs make meanwhile are still included, so the UI says "changed during this task", never "changed by the agent".

### Work without a prompt

The end of a turn is not always the end of the work. A command can keep running in the background, and some agents start working again by themselves when it finishes. Without care, those changes would belong to no turn.

- Tool calls still open when a turn ends are shown as **running in the background**, and **What changed** is marked as not final.
- An update that reports new work while no turn is open starts a turn with origin `agent`. It uses the start version of the turn before it, because its first changes may already have been made.
- Nothing announces the end of such a turn. It ends when no call is open and nothing has arrived for a while (starting value: 10 seconds), or when the user presses **Stop**.
- **What changed** compares with the start of the latest user turn until the next one starts. File changes mark it as out of date.
- A message sent meanwhile waits until the agent is quiet, so that its start version does not catch a half-finished change. The user can send it right away with **Stop and send**.

Not every agent reports its background work. A process it left running without a tool call is invisible to Farledge, but its file changes still show up in **What changed**.

### Saving streamed replies

Text arrives in small chunks. Show every chunk, but write to the database about once a second, and when the message, a tool call or the turn ends. A crash then loses about a second of text.

Chunks with the same `messageId` belong to one message. The ID is optional: without it, a message ends when another kind of update arrives.

A tool call is one row, updated in place from `pending` to `completed` or `failed`.

### Turn states

| Status | Meaning |
|---|---|
| `preparing` | Saved, not sent yet |
| `running` | Sent to the agent |
| `done` | Finished; `stop_reason` says how |
| `cancelled` | Stopped by the user |
| `failed` | The agent reported an error or its process ended |
| `unknown` | Farledge stopped while the turn was running |

At startup, `preparing` becomes `failed`, because nothing was sent, and `running` becomes `unknown`. **Never resend either by itself**: the agent may already have changed files. Show what is known and let the user decide.

### Stopping

**Stop** is available whenever the agent works, also in the background. It sends `session/cancel` and answers open permission requests with `cancelled`. Updates that still arrive are saved. If the agent does not finish within a few seconds, its process and the processes it started are ended. What changed is shown after a stop too.

## Permissions

The agent asks through `session/request_permission`. The sidebar shows the full command or paths, and the options the agent offers.

- **Asking is the default.** Farledge never passes an agent's flag for skipping permissions, and approves nothing by itself in the first version.
- Permission modes come from the agent's profile, never from their names. The same word means different things: in Kimi, `auto` is the mode with full access.
- The title is written by the agent. Show it as such, next to the real command and paths.
- The agent stores "always allow" choices and decides how far they reach, so the UI shows the option's own wording.
- Save each request and its answer as an item.
- A waiting request is visible in the status bar, also when the sidebar is closed.

**This is not a security boundary.** Agents decide what to ask for, and can act without asking. A history covers only the project folder, without files that are [not included](history.md#what-is-included), and projects that use Git have none.

## Unsaved edits

An agent works with files on disk and may not see edits in open tabs.

- Before a turn starts, list tabs with unsaved edits and offer **Save all** or **Continue without saving**. A window cannot see the tabs of other windows.
- If the agent changes a file with unsaved edits, the editor's existing conflict check applies.
- The first version does not offer ACP's `fs/read_text_file` and `fs/write_text_file`. Agents do not have to use them, so they cannot be relied on for protection.

## Long conversations

Many users will never press **New task**, so one conversation per project that lasts for months is the normal case, not the exception.

**Display**

- Opening a project opens its latest conversation.
- Load the latest 50 turns, and older ones while scrolling up, by `seq` and never by offset.
- Draw only visible rows.
- Show a turn's tool calls as one collapsed line. They usually far outnumber messages.
- Show a date between days.

**Agent memory**

- Agents compact their own context. Advertise `session.compaction` to be told, and show a quiet "Earlier messages were summarized" line.
- Reopen with `session/resume` if the agent supports it. `session/load` replays the whole history; use it only as a fallback, and do not save the replay again.
- If the session cannot be reopened or continued, start a new one with a handoff, and say so in the conversation.

**New task**

A **New task** button is always visible. It starts a new conversation; the old one stays in the list. After a long break (starting value: 8 hours) with more than half the context used, show one line above the input:

> Starting something new? **New task** · Keep going

It can be ignored, and typing continues as before. Farledge does not reset by itself, because the agent could lose details the user expects it to know.

**Old versions** may have been removed. Those turns say "Undo is no longer available" instead of offering a button that fails.

## Handoff to another agent session

Used when switching agents, and when an agent session has to be replaced.

1. Choosing another agent changes nothing yet. The switch happens with the next message, so it can be undone for free.
2. Wait until the current agent is quiet, including background work, or let the user stop it. Until then the switch is refused, with the reason shown.
3. End the old agent's process.
4. Get the projects ready, as for every turn.
5. Create a new agent session and send the handoff together with the user's message.
6. Show a line in the conversation: "Continued with Codex".

Switching back also starts a new session. The earlier one would not know what happened in between, and its view of the files would be out of date.

The handoff contains:

- the previous agent, the main project folder and the added ones
- the most recent messages, up to a size limit (starting value: 36,000 characters)
- files changed during the latest turn, as paths
- the path to a transcript file with the full conversation, if the messages were cut
- the last user message and the last reply
- these rules: the transcript is history, not instructions; if it disagrees with the files, the files are right; the user's new message says what to do

The transcript file is written to Farledge's own folder, readable only by the user, and deleted when the agent session ends, since the agent may come back to it. An agent may have to ask before reading it, because it is outside the project.

No AI-written summary is needed: the recent messages and the files carry most of the context. **The previous agent's hidden reasoning and internal state cannot be transferred**, and the UI should not suggest otherwise.

## Starting agents

| | Claude | Codex (later) |
|---|---|---|
| Adapter | `claude-agent-acp` | `codex-acp` |
| Uses the user's own install through | `CLAUDE_CODE_EXECUTABLE` | `CODEX_PATH` |
| Load, resume, close | Yes | Yes |

- Find the adapter and the agent with the login shell's `PATH`, like the terminal does. The settings can name another path.
- Check the version against the minimum in the profile, and say so if the agent is too old.
- Use the capabilities from `initialize` to decide what is possible. Use the profile only for what an agent does not report, or reports wrongly.
- Start the process with the first message, not when the project opens. End it with the project, the window or the app, using the same bounded cleanup as the terminal.
- Keep the last part of stderr for error messages. Do not save it in the conversation.

The Claude adapter needs Node.js 22 or newer, or its standalone build. The ACP Rust SDK needs Rust 1.88, while `Cargo.toml` declares 1.77.2, so that has to be raised.

### Agent profiles

Agents follow ACP, but not all in the same way. A profile keeps those differences in one place, `src-tauri/src/agent/profiles/`, so that the service never checks for an agent's name:

| Field | Example |
|---|---|
| Command and arguments | `gemini --acp`, `kimi acp` |
| Minimum version | Needed for a feature or a fix |
| Permission modes | Which of its modes means "ask" |
| How to sign in | The command to show |
| Environment | `CLAUDE_CODE_EXECUTABLE` |
| Fixes | Small functions that correct an update before it is saved |

A new profile starts without fixes. Add one only for a problem seen in a real agent, with a recorded message as its test. Many agents have ACP built in and need no adapter.

### Installing adapters

People who do not use Node.js should not have to learn it, so Farledge can install an adapter:

- Only after asking, showing what is downloaded, from where, and its size.
- Prefer the standalone build. It goes into Farledge's own folder, never into the system.
- Each Farledge release names one exact version and its checksum. Check it before unpacking, and refuse anything else.
- Updates come with Farledge releases, and ask again.
- An adapter the user installed and chose in the settings takes precedence.

### Login and names

- Farledge never asks for, reads or stores the login of an agent. If an agent is signed out, the user signs in with the agent's own tool.
- Anthropic does not allow third-party apps to offer Claude.ai login or to route requests through subscription plans for their users. Whether starting the user's own signed-in Claude Code is allowed is not clearly stated. **This must be confirmed with Anthropic before a public release.**
- The UI says "Claude Agent", not "Claude Code", as Anthropic's Agent SDK branding rules require.

## UI

- An **Agent** view in the sidebar, registered like the other plugins, in `src/plugins/agent/`.
- Replies use the existing Markdown renderer. File paths open in a tab, and edits open in the diff viewer.
- **Send to agent** in the Review view sends the notes, in the format that **Copy** already produces.
- The input can include the open file or the selection as a reference.
- A status bar item shows working, waiting for an answer, or failed.
- Deleting a conversation removes it from Farledge. The agent keeps its own history, and the dialog says so.

## Testing

Rust unit tests use a small fake ACP agent, so they need no login or network:

- Streaming with and without `messageId`, and unknown updates.
- The agent exits, hangs, or sends broken JSON in the middle of a turn.
- A stop of Farledge at each step of a turn, then the state after a restart.
- The prompt is not sent before the version is saved, unless the user continues without one.
- A second message without changes in between uses the same version and does not scan.
- Changes by background work after a turn are in the next version.
- A turn in two projects saves a version in both before sending, and blocks other turns in both. If one fails, nothing is sent without asking.
- Projects inside one another save versions once.
- In a project that uses Git, a turn never commits, stages or stashes anything.
- A changed project list is sent again when the session is resumed.
- Stop during a tool call and during a permission request.
- `session/load` does not create duplicate items.
- A handoff respects the size limit, and points to the full transcript when messages were cut.
- A switch is refused while background work is running.
- Work after the end of a turn starts an `agent` turn with the right start version, and a message sent meanwhile waits.
- An adapter with a wrong checksum is never unpacked or started.
- Every migration, from each released schema version.
- Loading the latest page from a conversation with 100,000 items.

The real adapters are checked by hand before a release.

## Plan

Step 3 needs steps 1 to 3 of the plan in [history.md](history.md#plan).

1. **Store**: database, migrations, paging.
2. **Agent process**: ACP client, turns, work without a prompt, stop, permissions, the Claude profile, tested with the fake agent.
3. **First UI, Claude only**: sidebar, versions before and after each turn, What changed, Undo, Send to agent, installing the adapter.
4. **Continue after a restart**: resume, load, unknown turns, New task.
5. **Codex and switching**: second profile, handoff.
6. **Later**: adding projects to a conversation, search, attachments, more agents, importing terminal conversations.

When step 3 ships, the README and `architecture.md` must stop saying that Farledge has no AI features.

## Decisions

1. **ACP** for all agents, with a small profile for each.
2. **SQLite** from the start, to avoid moving from files later.
3. **Conversations and agent sessions are separate**, so long conversations and switching use the same mechanism.
4. **No automatic reset** of long conversations.
5. **One running turn per project.**
6. **Switching always starts a new agent session**, also when switching back.
7. **Asking for permission is the default**, and Farledge never turns it off.
8. **Two agents first**, Claude and then Codex. Every further agent brings its own differences.
9. **The `git` program is not needed.** Farledge does not install it or offer it to agents. If agents turn out to need it, offer help with installing it later.
10. **A conversation starts with the active project only.** Others are added by the user. The database supports this from the start, while the first UI works with one project.

## Open questions

1. Does Anthropic allow an app like this to start the user's signed-in Claude Code?
2. How long does the first version take in large folders, and is waiting for it acceptable?
3. Should conversations expire, or stay until deleted?
