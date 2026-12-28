# orca-session-cleanup

Orca plugin that frees memory. It closes finished, idle agent tabs and resets idle bot chats.
It works for every agent kind (Claude, Codex, Gemini, ...).

## What it does

- **Agent tabs in project workspaces.** Closes a terminal-agent tab when its agent is `done` and
  nothing has happened for `tabIdleMinutes`. "Nothing has happened" means no status change and no
  terminal output. Closing is the same as `orca terminal close --terminal <handle> --tab`. It
  skips bot homes. It keeps a tab if any agent in it is `working`, `blocked` or `waiting`.
- **Chats in project workspaces.** Closes a chat (any agent kind) when it is `done` and has not
  changed for `chatIdleMinutes`. This is the same as clicking the chat tab's close button: the
  agent process stops and the chat stays in Session History. It skips bot homes.
- **Idle workspaces** (off by default). Sleeps a project workspace when all its agents are `done`
  and idle for `workspaceSleepMinutes`.
- **Bot Home Chats** (off by default). Starts a new Home Chat for a bot when all its agents are
  `done` and idle for `botIdleMinutes`. This is the same as `orca bot new-chat --bot <name>`. The
  old chat stays in history. It never resets a bot whose chat is working, blocked or waiting.
  After a reset, it waits for new activity before it resets that bot again.
- **Command palette: "Close finished sessions now".** It does both steps (bots only when they are on) and ignores the timers. It still touches only `done`
  agents.
- **Status bar: "Sessions".** Opens a popover above the button that lists every idle agent and bot, with
  how long it has been idle and its memory, and one button to close them all. It ignores every
  timer and the `bots` setting, and lists chats even when `chatIdleMinutes` is 0. Agent tabs and
  chats close; bots go to sleep, which stops their processes and keeps the conversation. A bot is
  listed only when it has a live process, no busy agent, and no terminal that is not an agent's.
  Chats that are already stopped are not listed, though Orca's sidebar can still show them as done.
  Before closing it checks again, and skips whatever became busy meanwhile. Esc or a click elsewhere
  cancels. The palette command "Close idle sessions..." opens it too.
- It writes every close and reset to the plugin log: `orca plugin logs coziboy.session-cleanup`.

Each step runs on its own schedule: it checks once every N minutes, where N is that step's timer
(for example every 30 minutes for `tabIdleMinutes = 30`), and closes what has been idle for at
least N minutes. When a check sees a done tab or chat that is not idle long enough yet, it wakes
again right when that one reaches N, so nothing waits for the next regular check. The first check
comes N minutes after the plugin starts.

A reopened chat or tab gets a full timer. Its own activity time is still old, so the plugin also
counts from when it first saw it open: reopen an old chat to resume it, and it stays at least N
minutes. Tabs and chats open when the plugin starts count from the start.

## Settings (Settings → Plugins → Session Cleanup)

| Key | Default | Meaning |
| --- | --- | --- |
| `tabIdleMinutes` | 30 | Idle minutes before it closes a finished agent tab. `0` turns this off. |
| `chatIdleMinutes` | 60 | Idle minutes before it closes a finished chat. `0` turns this off. |
| `workspaceSleepMinutes` | 0 | Idle minutes before it sleeps a workspace whose agents are all done. `0` turns this off. |
| `botChatsEnabled` | false | Turns on bot Home Chat resets. |
| `botIdleMinutes` | 120 | Idle minutes before it resets a bot's Home Chat. `0` turns this off. |
| `bots` | empty | Bot names, separated by commas, that may be reset. Empty means all bots. |

When you turn on bot resets, use `bots` to leave out any bot that supervises other work.

## How it works

The plugin host API cannot close terminals outside the focused workspace and has no bot-chat
API. So the worker runs the Orca CLI through `child_process.execFile`:

- `orca worktree ps --json` gives workspaces, bot homes and agent states.
- `orca terminal list --json` maps an agent pane (`tabId:leafId`) to a terminal handle.
- `orca terminal close --terminal <handle> --tab` closes a tab.
- `orca bot new-chat --bot <name>` resets a bot's Home Chat.

The plugin API has no popup either (panels open only in the right sidebar), so `src/popup.ts`
opens a native macOS panel with a web view through `osascript`, styled like Orca's Resources
popover. It works on macOS only. Memory comes from `orca diagnostics memory --json`.
Starting a web view, or waking one that macOS suspended while hidden, is slow. So one helper runs
with the plugin and keeps the popover drawn but fully transparent, and a click only makes it
visible. The plugin redraws it every 10 s from the runtime RPC (the CLI is the fallback on a click),
so the list can be 10 s old; "Close all" checks again first. The helper uses about 60 MB and stops
with the plugin. The plugin log records how long the popover
took to show once the plugin got the click.

Chats and workspace sleep have no CLI verb yet (`orca chat close` is PR stablyai/orca#49409), so
`src/runtime.ts` calls the local runtime RPC the way the CLI does: one JSON line with the token
from `~/Library/Application Support/orca/orca-runtime.json` over its unix socket, for
`agentSession.close { sessionId }` and `worktree.sleep { worktree }`. This is an internal API
and can change with any Orca update. `agentSession.close` replies ok even when nothing closed,
so the worker lists the chats again and logs any that are still open.

It looks for the CLI at `$ORCA_CLI`, then in `/Applications/Orca.app/Contents/Resources/bin/orca`,
then in `~/Applications/...`, then on `PATH`.

## Install

```sh
orca plugin install coziboy/orca-session-cleanup                          # prints an approval fingerprint
orca plugin install coziboy/orca-session-cleanup --approve <fingerprint>
orca plugin update coziboy.session-cleanup                                # after new commits are pushed
```

It installs as `coziboy.session-cleanup`. Orca takes the `coziboy.` prefix from the GitHub owner.

To work on it locally, load the folder instead. A development folder overrides the installed
copy, and Orca names it `local.session-cleanup`:

```sh
orca plugin dev load /path/to/orca-session-cleanup --approve <fingerprint>
orca plugin dev unload /path/to/orca-session-cleanup                     # back to the installed copy
```

For scripts, `orca plugin dev request <dir> runNow` does the same as the palette command.

## Develop

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

`src/cleanup.ts` holds the decision logic, which has no side effects and is unit tested.
`src/worker.ts` holds the CLI calls, the timer and the command.
