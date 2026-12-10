// Pure decision logic: which agent tabs to close and which bot chats to reset.
// Kept free of I/O so tests can feed it `orca worktree ps --json` and `orca terminal list --json` rows.

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

export interface PsAgent {
  paneKey: string
  state: AgentState | string
  agentType?: string | null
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
}

export interface TabTarget {
  kind: 'tab'
  handle: string
  tabId: string
  workspace: string
  agent: string
  idleMinutes: number
}

export interface BotTarget {
  kind: 'bot'
  bot: string
  idleMinutes: number
}

const BUSY = new Set(['working', 'blocked', 'waiting'])

/** Chats are structured sessions; they have no terminal and no API to close them. */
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
  idleMinutes: number | null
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
      const last = Math.max(lastActivity(a), term.lastOutputAt ?? 0)
      const idle = (now - last) / 60000
      if (idleMinutes !== null && idle < idleMinutes) continue
      seenTabs.add(term.tabId)
      out.push({
        kind: 'tab',
        handle: term.handle,
        tabId: term.tabId,
        workspace: w.displayName,
        agent: a.agentType ?? 'agent',
        idleMinutes: Math.floor(idle)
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
    out.push({ kind: 'bot', bot: w.bot, idleMinutes: Math.floor(idle) })
  }
  return out
}

export function parseBots(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}
