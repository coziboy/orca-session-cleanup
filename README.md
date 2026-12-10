# orca-session-cleanup

Orca plugin that frees memory. It closes finished, idle agent tabs and resets idle bot chats.
It works for every agent kind (Claude, Codex, Gemini, ...).

## What it does

- **Agent tabs in project workspaces.** Closes a terminal-agent tab when its agent is `done` and
  nothing has happened for `tabIdleMinutes`. "Nothing has happened" means no status change and no
  terminal output. Closing is the same as `orca terminal close --terminal <handle> --tab`. It
  skips bot homes. It keeps a tab if any agent in it is `working`, `blocked` or `waiting`.
- **Bot Home Chats** (off by default). Starts a new Home Chat for a bot when all its agents are
  `done` and idle for `botIdleMinutes`. This is the same as `orca bot new-chat --bot <name>`. The
  old chat stays in history. It never resets a bot whose chat is working, blocked or waiting.
  After a reset, it waits for new activity before it resets that bot again.
- **Command palette: "Close finished sessions now".** The status bar ⚡ item runs it too. It does
  both steps (bots only when they are on) and ignores the timers. It still touches only `done`
  agents.
- It writes every close and reset to the plugin log: `orca plugin logs coziboy.session-cleanup`.

It checks once a minute.

## Settings (Settings → Plugins → Session Cleanup)

| Key | Default | Meaning |
| --- | --- | --- |
| `tabIdleMinutes` | 30 | Idle minutes before it closes a finished agent tab. `0` turns this off. |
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
