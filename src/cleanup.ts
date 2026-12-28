// Pure decision logic: which agent tabs to close and which bot chats to reset.
// Kept free of I/O so tests can feed it `orca worktree ps --json` and `orca terminal list --json` rows.

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

export interface PsAgent {
  paneKey: string
  state: AgentState | string
  agentType?: string | null
  taskTitle?: string | null
  conversationName?: string | null
  stateStartedAt?: number | null
  updatedAt?: number | null
  children?: PsAgent[]
}

export interface PsWorktree {
  worktreeId: string
  displayName: string
  path: string
  bot?: string | null
  botHome?: boolean
  agents?: PsAgent[]
}

export interface TerminalRow {
  handle: string
  worktreeId: string
  tabId: string
  leafId: string
  lastOutputAt?: number | null
}

export interface Settings {
  tabIdleMinutes: number
  botChatsEnabled: boolean
  botIdleMinutes: number
  bots: string[] // empty = all bots
  chatIdleMinutes: number
  workspaceSleepMinutes: number
}

/** A row of `orca agent list --json`. */
export interface AgentRow {
  orcaSessionId?: string | null
  kind: 'chat' | 'terminal' | string
  agent?: string | null
  state: AgentState | string
  worktreeId: string
  workspace?: string
  title?: string | null
  updatedAt?: number | null
}

export interface ChatTarget {
  kind: 'chat'
  sessionId: string
  workspace: string
  agent: string
  title: string
  idleMinutes: number
  /** Last activity (ms), used to work out when it becomes due. */
  lastAt: number
}

export interface WorkspaceTarget {
  kind: 'workspace'
  worktreeId: string
  workspace: string
  idleMinutes: number
  /** Last activity (ms), used to work out when it becomes due. */
  lastAt: number
}

export interface TabTarget {
  kind: 'tab'
  handle: string
  tabId: string
  workspace: string
  agent: string
  title: string
  idleMinutes: number
  /** Last activity (ms), used to work out when it becomes due. */
  lastAt: number
}

export interface BotTarget {
  kind: 'bot'
  bot: string
  idleMinutes: number
  /** Last activity (ms), used to work out when it becomes due. */
  lastAt: number
}

/**
 * When the plugin first saw each tab (by tab id) or chat (by session id) open. A reopened chat or
 * tab still carries its old activity time; counting from when it appeared gives it a full timer.
 */
export type FirstSeen = Record<string, number>

/**
 * Updates the first-seen map from the ids open now: ids already known keep their time, new ids get
 * `now`, and ids no longer open are dropped (so reopening them later counts as new again).
 * `prev` null = the first look since start; ids open then get `since`, so the plugin start
 * itself does not reset every timer.
 */
export function updateSeen(prev: FirstSeen | null, open: string[], since: number, now: number): FirstSeen {
  const next: FirstSeen = {}
  for (const id of open) next[id] = prev === null ? since : (prev[id] ?? now)
  return next
}

/** Chats are structured sessions; they have no terminal. */
export const isChatPane = (paneKey: string): boolean => paneKey.startsWith('structured-agent-session-')

/** Last moment anything happened to this agent (status change or update). */
function lastActivity(agent: PsAgent): number {
  return Math.max(agent.stateStartedAt ?? 0, agent.updatedAt ?? 0)
}

/** The agent and all its subagents are done (never busy). */
function allDone(agent: PsAgent): boolean {
  if (agent.state !== 'done') return false
  return (agent.children ?? []).every(allDone)
}

/**
 * Tabs to close: terminal agents (any agent kind) in project workspaces (not bot homes)
 * whose agent is done and idle for `idleMinutes`. `idleMinutes` null = ignore the timer
 * (the palette command), but still only done agents. A tab with any busy agent is kept.
 */
export function pickTabs(
  worktrees: PsWorktree[],
  terminals: TerminalRow[],
  now: number,
  idleMinutes: number | null,
  seen: FirstSeen = {}
): TabTarget[] {
  const byPane = new Map<string, TerminalRow>()
  for (const t of terminals) byPane.set(`${t.tabId}:${t.leafId}`, t)

  // Tabs holding a busy agent anywhere must never close.
  const busyTabs = new Set<string>()
  for (const w of worktrees) {
    for (const a of w.agents ?? []) {
      if (isChatPane(a.paneKey)) continue
      if (!allDone(a)) busyTabs.add(a.paneKey.split(':')[0])
    }
  }

  const out: TabTarget[] = []
  const seenTabs = new Set<string>()
  for (const w of worktrees) {
    if (w.botHome) continue
    for (const a of w.agents ?? []) {
      if (isChatPane(a.paneKey) || !allDone(a)) continue
      const term = byPane.get(a.paneKey)
      if (!term || busyTabs.has(term.tabId) || seenTabs.has(term.tabId)) continue
      const last = Math.max(lastActivity(a), term.lastOutputAt ?? 0, seen[term.tabId] ?? 0)
      const idle = (now - last) / 60000
      if (idleMinutes !== null && idle < idleMinutes) continue
      seenTabs.add(term.tabId)
      out.push({
        kind: 'tab',
        handle: term.handle,
        tabId: term.tabId,
        workspace: w.displayName,
        agent: a.agentType ?? 'agent',
        title: a.conversationName ?? a.taskTitle ?? '',
        idleMinutes: Math.floor(idle),
        lastAt: last
      })
    }
  }
  return out
}

/**
 * Bots whose Home Chat to reset: bot homes where every agent is done and idle for
 * `idleMinutes` (null = ignore the timer). A bot with any working, blocked or waiting
 * agent, or with no agent at all (nothing to reset), is kept. `exclude` names bots
 * that must never be reset.
 */
export function pickBots(
  worktrees: PsWorktree[],
  settings: Settings,
  now: number,
  idleMinutes: number | null,
  exclude: string[] = []
): BotTarget[] {
  const wanted = settings.bots.map((b) => b.trim().toLowerCase()).filter(Boolean)
  const never = exclude.map((b) => b.trim().toLowerCase())
  const out: BotTarget[] = []
  for (const w of worktrees) {
    if (!w.botHome || !w.bot) continue
    const name = w.bot.toLowerCase()
    if (never.includes(name)) continue
    if (wanted.length > 0 && !wanted.includes(name)) continue
    const agents = w.agents ?? []
    if (agents.length === 0) continue
    if (!agents.every(allDone)) continue
    const last = Math.max(...agents.map(lastActivity))
    const idle = (now - last) / 60000
    if (idleMinutes !== null && idle < idleMinutes) continue
    out.push({ kind: 'bot', bot: w.bot, idleMinutes: Math.floor(idle), lastAt: last })
  }
  return out
}

/**
 * Chats to close: done chats (any agent kind) in project workspaces, idle for `idleMinutes`
 * (null = ignore the timer). Bot homes are left to the bot reset. `keep` names session ids
 * never to close (this plugin's caller, for example).
 */
export function pickChats(
  rows: AgentRow[],
  worktrees: PsWorktree[],
  now: number,
  idleMinutes: number | null,
  keep: string[] = [],
  seen: FirstSeen = {}
): ChatTarget[] {
  const botHomes = new Set(worktrees.filter((w) => w.botHome).map((w) => w.worktreeId))
  const out: ChatTarget[] = []
  for (const r of rows) {
    if (r.kind !== 'chat' || r.state !== 'done' || !r.orcaSessionId) continue
    if (botHomes.has(r.worktreeId) || keep.includes(r.orcaSessionId)) continue
    const last = Math.max(r.updatedAt ?? now, seen[r.orcaSessionId] ?? 0)
    const idle = (now - last) / 60000
    if (idleMinutes !== null && idle < idleMinutes) continue
    out.push({
      kind: 'chat',
      sessionId: r.orcaSessionId,
      workspace: r.workspace ?? r.worktreeId,
      agent: r.agent ?? 'agent',
      title: r.title ?? '',
      idleMinutes: Math.floor(idle),
      lastAt: last
    })
  }
  return out
}

/**
 * Workspaces to sleep: project workspaces (not bot homes) with at least one agent, where every
 * agent is done and idle for `idleMinutes` (null = ignore the timer).
 */
export function pickWorkspaces(worktrees: PsWorktree[], now: number, idleMinutes: number | null): WorkspaceTarget[] {
  const out: WorkspaceTarget[] = []
  for (const w of worktrees) {
    if (w.botHome) continue
    const agents = w.agents ?? []
    if (agents.length === 0 || !agents.every(allDone)) continue
    const last = Math.max(...agents.map(lastActivity))
    const idle = (now - last) / 60000
    if (idleMinutes !== null && idle < idleMinutes) continue
    out.push({ kind: 'workspace', worktreeId: w.worktreeId, workspace: w.displayName, idleMinutes: Math.floor(idle), lastAt: last })
  }
  return out
}

/** An idle agent in a bot's home. It closes by sleeping the bot, which keeps its conversation. */
export interface BotAgentTarget {
  kind: 'botAgent'
  paneKey: string
  worktreeId: string
  workspace: string
  agent: string
  title: string
  idleMinutes: number
  lastAt: number
}

/** What the "Sessions" popover lists: any finished agent tab, chat or bot. `memory` is in bytes. */
export type IdleWorker = (TabTarget | ChatTarget | BotAgentTarget) & { memory?: number }

/** The part of `orca diagnostics memory --json` used here. */
export interface MemorySnapshot {
  totalMemory: number
  host: { totalMemory: number }
  worktrees?: {
    sessions?: { paneKey?: string | null; memory: number }[]
    chats?: { agentSessionId: string; memory: number }[]
  }[]
}

const chatIdOfPane = (paneKey: string): string => paneKey.slice('structured-agent-session-'.length).split(':')[0]

function workerKey(w: IdleWorker): string {
  if (w.kind === 'tab') return `tab:${w.tabId}`
  if (w.kind === 'chat') return `chat:${w.sessionId}`
  return isChatPane(w.paneKey) ? `chat:${chatIdOfPane(w.paneKey)}` : `tab:${w.paneKey.split(':')[0]}`
}

/** Bytes per worker key; a tab's is the sum of its panes. */
function memoryByKey(snapshot: MemorySnapshot): Map<string, number> {
  const bytes = new Map<string, number>()
  const add = (key: string, n: number) => bytes.set(key, (bytes.get(key) ?? 0) + n)
  for (const w of snapshot.worktrees ?? []) {
    for (const s of w.sessions ?? []) if (s.paneKey) add(`tab:${s.paneKey.split(':')[0]}`, s.memory)
    for (const c of w.chats ?? []) add(`chat:${c.agentSessionId}`, c.memory)
  }
  return bytes
}

/**
 * Agents of bots that can sleep. Sleeping stops everything in the bot's home, so a bot with a busy
 * agent, or with a terminal that is not an agent's, is left out.
 */
function pickBotAgents(worktrees: PsWorktree[], terminals: TerminalRow[], now: number): BotAgentTarget[] {
  const out: BotAgentTarget[] = []
  for (const w of worktrees) {
    const agents = w.agents ?? []
    if (!w.botHome || !agents.every(allDone)) continue
    const panes = new Set(agents.map((a) => a.paneKey))
    if (terminals.some((t) => t.worktreeId === w.worktreeId && !panes.has(`${t.tabId}:${t.leafId}`))) continue
    for (const a of agents) {
      const lastAt = lastActivity(a)
      out.push({
        kind: 'botAgent',
        paneKey: a.paneKey,
        worktreeId: w.worktreeId,
        workspace: w.displayName,
        agent: a.agentType ?? 'agent',
        title: a.conversationName ?? a.taskTitle ?? '',
        idleMinutes: Math.floor((now - lastAt) / 60000),
        lastAt
      })
    }
  }
  return out
}

/**
 * Every idle worker, however short its idle time, longest idle first. A sleeping bot's chats still
 * read as done, so with a `snapshot` only bot agents that have a live process are listed.
 */
export function pickIdleWorkers(
  worktrees: PsWorktree[],
  terminals: TerminalRow[],
  rows: AgentRow[],
  now: number,
  snapshot: MemorySnapshot | null = null
): IdleWorker[] {
  const bytes = snapshot && memoryByKey(snapshot)
  const all: IdleWorker[] = [
    ...pickTabs(worktrees, terminals, now, null),
    ...pickChats(rows, worktrees, now, null),
    ...pickBotAgents(worktrees, terminals, now)
  ]
  return all
    .map((w) => ({ ...w, memory: bytes?.get(workerKey(w)) }))
    .filter((w) => w.kind !== 'botAgent' || !bytes || w.memory !== undefined)
    .sort((a, b) => a.lastAt - b.lastAt)
}

/** Agents that are not done, so are kept. */
export const countBusy = (rows: AgentRow[]): number => rows.filter((r) => r.state !== 'done').length

/** The workers idle now that the person also saw in the popover: nothing new, nothing busy again. */
export function stillIdle(shown: IdleWorker[], idleNow: IdleWorker[]): IdleWorker[] {
  const keys = new Set(shown.map(workerKey))
  return idleNow.filter((w) => keys.has(workerKey(w)))
}

export function parseBots(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export type Job = 'tabs' | 'chats' | 'sleep' | 'bots'

/** Each job's interval in minutes: the job checks once every N minutes, with N its idle timer (0 = off). */
export function jobIntervals(settings: Settings): Record<Job, number> {
  return {
    tabs: settings.tabIdleMinutes,
    chats: settings.chatIdleMinutes,
    sleep: settings.workspaceSleepMinutes,
    bots: settings.botChatsEnabled ? settings.botIdleMinutes : 0
  }
}

export interface Schedule {
  since: number
  lastRuns: Partial<Record<Job, number>>
  /** Earliest time a known candidate reaches its idle timer, per job. */
  nextAt: Partial<Record<Job, number>>
}

/** When each job is next due: N minutes after its last check, or earlier when a known candidate gets there first. */
function dueAt(settings: Settings, schedule: Schedule): Partial<Record<Job, number>> {
  const intervals = jobIntervals(settings)
  const out: Partial<Record<Job, number>> = {}
  for (const job of Object.keys(intervals) as Job[]) {
    const n = intervals[job]
    if (n <= 0) continue
    out[job] = Math.min((schedule.lastRuns[job] ?? schedule.since) + n * 60000, schedule.nextAt[job] ?? Infinity)
  }
  return out
}

/** Jobs that are due at `now`. */
export function dueJobs(settings: Settings, schedule: Schedule, now: number): Job[] {
  const at = dueAt(settings, schedule)
  return (Object.keys(at) as Job[]).filter((job) => now >= at[job]!)
}

/** The next moment any job is due (Infinity when every job is off). */
export function nextWake(settings: Settings, schedule: Schedule): number {
  return Math.min(Infinity, ...Object.values(dueAt(settings, schedule)))
}

/**
 * Splits candidates (picked with the timer off) into those idle for `minutes` now and the
 * time the next of the rest gets there (undefined when there is none).
 */
export function splitDue<T extends { lastAt: number }>(all: T[], now: number, minutes: number): { ready: T[]; nextAt?: number } {
  const ready: T[] = []
  let nextAt: number | undefined
  for (const t of all) {
    const at = t.lastAt + minutes * 60000
    if (at <= now) ready.push(t)
    else nextAt = Math.min(nextAt ?? Infinity, at)
  }
  return { ready, nextAt }
}
