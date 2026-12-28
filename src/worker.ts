// Session Cleanup worker: closes done/idle agent tabs and chats, sleeps idle workspaces and
// resets idle bot Home Chats. The plugin host API can only close terminals of the focused
// workspace or ones this plugin opened, and has no chat or bot API, so the worker runs the
// `orca` CLI (`terminal close --tab`, `bot new-chat --bot`, state from `worktree ps`,
// `terminal list`, `agent list`) and calls the local runtime RPC (`./runtime`) for
// `agentSession.close` and `worktree.sleep`, which the CLI does not offer yet.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  dueJobs,
  nextWake,
  parseBots,
  pickBots,
  pickChats,
  pickTabs,
  pickWorkspaces,
  splitDue,
  updateSeen,
  type AgentRow,
  type FirstSeen,
  type Job,
  type PsWorktree,
  type Schedule,
  type Settings,
  type TerminalRow
} from './cleanup'
import { callRuntime, type RpcCaller } from './runtime'

// Longest the scheduler sleeps, so settings changes are picked up. It reads settings only;
// the CLI runs only when a job is due.
const MAX_SLEEP_MS = 60_000
const CANDIDATES = [
  process.env.ORCA_CLI,
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  `${process.env.HOME}/Applications/Orca.app/Contents/Resources/bin/orca`
]

function orcaBin(): string {
  for (const c of CANDIDATES) if (c && existsSync(c)) return c
  return 'orca' // fall back to PATH
}

export type Runner = (args: string[]) => Promise<any>

export const runOrca: Runner = (args) =>
  new Promise((resolve, reject) => {
    execFile(orcaBin(), [...args, '--json'], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      let parsed: any
      try {
        parsed = JSON.parse(stdout)
      } catch {
        return reject(err ?? new Error(`orca ${args.join(' ')}: no JSON output`))
      }
      if (!parsed.ok) return reject(new Error(`orca ${args.join(' ')}: ${JSON.stringify(parsed.error ?? parsed)}`))
      resolve(parsed.result)
    })
  })

async function readSettings(orca: OrcaWorkerApi): Promise<Settings> {
  const s = ((await orca.settings.get()) ?? {}) as Record<string, unknown>
  const num = (v: unknown, d: number) => (typeof v === 'number' && v >= 0 ? v : d)
  return {
    tabIdleMinutes: num(s.tabIdleMinutes, 30),
    botChatsEnabled: s.botChatsEnabled === true,
    botIdleMinutes: num(s.botIdleMinutes, 120),
    bots: parseBots(s.bots),
    chatIdleMinutes: num(s.chatIdleMinutes, 60),
    workspaceSleepMinutes: num(s.workspaceSleepMinutes, 0)
  }
}

export interface RunResult {
  closedTabs: number
  closedChats: number
  sleptWorkspaces: number
  resetBots: number
  errors: number
  /** Per job: when the next known candidate reaches its idle timer. */
  nextAt: Partial<Record<Job, number>>
}

/** What the scheduler keeps between passes: when tabs and chats were first seen open. */
export interface SeenState {
  since: number
  tabs: FirstSeen | null
  chats: FirstSeen | null
}

/**
 * One cleanup pass. `force` (run now) ignores the idle timers (still only done agents).
 * Otherwise only the jobs in `jobs` run: the scheduler passes the ones whose N-minute check is due.
 */
export async function cleanup(
  orca: OrcaWorkerApi,
  run: Runner,
  rpc: RpcCaller,
  force: boolean,
  jobs?: Job[],
  loaded?: Settings,
  seen?: SeenState
): Promise<RunResult> {
  const settings = loaded ?? (await readSettings(orca))
  const result: RunResult = { closedTabs: 0, closedChats: 0, sleptWorkspaces: 0, resetBots: 0, errors: 0, nextAt: {} }
  const now = Date.now()
  const on = (job: Job) => force || !jobs || jobs.includes(job)
  const tabTimer = force ? null : settings.tabIdleMinutes
  const doTabs = on('tabs') && (force || settings.tabIdleMinutes > 0)
  const botTimer = force ? null : settings.botIdleMinutes
  const doBots = on('bots') && settings.botChatsEnabled && (force || settings.botIdleMinutes > 0)
  const doChats = on('chats') && settings.chatIdleMinutes > 0
  const chatTimer = force ? null : settings.chatIdleMinutes
  // Sleeping a workspace is heavier, so it runs only when its timer is on, even for run-now.
  const doSleep = on('sleep') && settings.workspaceSleepMinutes > 0
  const sleepTimer = force ? null : settings.workspaceSleepMinutes
  if (!doTabs && !doBots && !doChats && !doSleep) return result

  const ps = await run(['worktree', 'ps'])
  const worktrees = (ps?.worktrees ?? []) as PsWorktree[]

  if (doTabs) {
    const tl = await run(['terminal', 'list'])
    const terminals = (tl?.terminals ?? []) as TerminalRow[]
    if (seen) seen.tabs = updateSeen(seen.tabs, [...new Set(terminals.map((t) => t.tabId))], seen.since, now)
    let tabs = pickTabs(worktrees, terminals, now, null, seen?.tabs ?? {})
    if (tabTimer !== null) {
      const split = splitDue(tabs, now, tabTimer)
      tabs = split.ready
      result.nextAt.tabs = split.nextAt
    }
    for (const t of tabs) {
      try {
        await run(['terminal', 'close', '--terminal', t.handle, '--tab'])
        result.closedTabs++
        orca.log(`closed tab: ${t.agent} in "${t.workspace}" (${t.handle}, done, idle ${t.idleMinutes} min)`)
      } catch (e) {
        result.errors++
        orca.log(`failed to close tab ${t.handle} in "${t.workspace}": ${(e as Error).message}`)
      }
    }
  }

  if (doChats) {
    const listChats = async () => ((await run(['agent', 'list']))?.agents ?? []) as AgentRow[]
    const rows = await listChats()
    if (seen) {
      const ids = rows.filter((r) => r.kind === 'chat' && r.orcaSessionId).map((r) => r.orcaSessionId as string)
      seen.chats = updateSeen(seen.chats, ids, seen.since, now)
    }
    let targets = pickChats(rows, worktrees, now, null, [], seen?.chats ?? {})
    if (chatTimer !== null) {
      const split = splitDue(targets, now, chatTimer)
      targets = split.ready
      result.nextAt.chats = split.nextAt
    }
    for (const c of targets) {
      try {
        await rpc('agentSession.close', { sessionId: c.sessionId })
      } catch (e) {
        result.errors++
        orca.log(`failed to close chat ${c.sessionId} in "${c.workspace}": ${(e as Error).message}`)
      }
    }
    // agentSession.close answers ok even when nothing closed, so check the list again.
    if (targets.length > 0) {
      const open = new Set((await listChats()).map((r) => r.orcaSessionId))
      for (const c of targets) {
        if (open.has(c.sessionId)) {
          result.errors++
          orca.log(`chat ${c.sessionId} in "${c.workspace}" is still open after close`)
        } else {
          result.closedChats++
          orca.log(`closed chat: ${c.agent} "${c.title}" in "${c.workspace}" (${c.sessionId}, done, idle ${c.idleMinutes} min)`)
        }
      }
    }
  }

  if (doSleep) {
    let spaces = pickWorkspaces(worktrees, now, null)
    if (sleepTimer !== null) {
      const split = splitDue(spaces, now, sleepTimer)
      spaces = split.ready
      result.nextAt.sleep = split.nextAt
    }
    for (const w of spaces) {
      const selector = w.worktreeId.startsWith('folder:') ? w.worktreeId : `id:${w.worktreeId}`
      try {
        await rpc('worktree.sleep', { worktree: selector })
        result.sleptWorkspaces++
        orca.log(`slept workspace "${w.workspace}" (all agents done, idle ${w.idleMinutes} min)`)
      } catch (e) {
        result.errors++
        orca.log(`failed to sleep workspace "${w.workspace}": ${(e as Error).message}`)
      }
    }
  }

  if (doBots) {
    const resets = ((await orca.storage.get('botResets')) ?? {}) as Record<string, number>
    // Skip a bot whose chat has not changed since we last reset it.
    let bots = pickBots(worktrees, settings, now, null).filter((b) => force || !(resets[b.bot] && resets[b.bot] >= b.lastAt))
    if (botTimer !== null) {
      const split = splitDue(bots, now, botTimer)
      bots = split.ready
      result.nextAt.bots = split.nextAt
    }
    for (const b of bots) {
      try {
        await run(['bot', 'new-chat', '--bot', b.bot])
        resets[b.bot] = Date.now()
        result.resetBots++
        orca.log(`new Home Chat for bot "${b.bot}" (done, idle ${b.idleMinutes} min)`)
      } catch (e) {
        result.errors++
        orca.log(`failed to reset bot "${b.bot}": ${(e as Error).message}`)
      }
    }
    await orca.storage.set('botResets', resets)
  }
  return result
}

export default function activate(orca: OrcaWorkerApi, run: Runner = runOrca, rpc: RpcCaller = callRuntime): void {
  let busy = false
  // Schedule: each job checks once every N minutes (N = its idle timer), counted from activation,
  // and also right when a candidate seen at the last check reaches N.
  const since = Date.now()
  const schedule: Schedule = { since, lastRuns: {}, nextAt: {} }
  const seen: SeenState = { since, tabs: null, chats: null }
  const pass = async (force: boolean) => {
    if (busy) return null
    busy = true
    try {
      let jobs: Job[] | undefined
      let settings: Settings | undefined
      if (!force) {
        settings = await readSettings(orca)
        jobs = dueJobs(settings, schedule, Date.now())
        if (jobs.length === 0) return null
        for (const j of jobs) {
          schedule.lastRuns[j] = Date.now()
          delete schedule.nextAt[j]
        }
      }
      const r = await cleanup(orca, run, rpc, force, jobs, settings, force ? undefined : seen)
      for (const j of jobs ?? []) if (r.nextAt[j] !== undefined) schedule.nextAt[j] = r.nextAt[j]
      const text = `cleanup: ${r.closedTabs} tabs, ${r.closedChats} chats, ${r.sleptWorkspaces} workspaces, ${r.resetBots} bot chats`
      await orca.host.call('statusBar.update', { id: 'status', tooltip: `Session Cleanup — last run ${new Date().toLocaleTimeString()}: ${text}` }).catch(() => {})
      return r
    } catch (e) {
      orca.log(`cleanup failed: ${(e as Error).message}`)
      return null
    } finally {
      busy = false
    }
  }

  const runNow = async (): Promise<string> => {
    const r = await pass(true)
    const msg = r
      ? `Closed ${r.closedTabs} finished tab(s) and ${r.closedChats} chat(s), slept ${r.sleptWorkspaces} workspace(s), reset ${r.resetBots} bot chat(s)${r.errors ? `, ${r.errors} error(s): see plugin log` : ''}.`
      : 'Cleanup is already running or failed: see plugin log.'
    orca.log(`run now: ${msg}`)
    await orca.host.call('notifications.show', { title: 'Session Cleanup', body: msg }).catch(() => {})
    return msg
  }

  orca.commands.register('session-cleanup.runNow', runNow)
  // Same action for scripts: `orca plugin dev request <dir> runNow`.
  orca.panels.handle('runNow', runNow)

  // Sleep until the next job is due (at most MAX_SLEEP_MS), run what is due, repeat.
  const loop = async () => {
    await pass(false)
    if (stopped) return
    let wait = MAX_SLEEP_MS
    try {
      wait = Math.min(MAX_SLEEP_MS, Math.max(1000, nextWake(await readSettings(orca), schedule) - Date.now()))
    } catch {}
    timer = setTimeout(() => void loop(), wait)
  }
  stopped = false
  timer = setTimeout(() => void loop(), MAX_SLEEP_MS)
}

let timer: ReturnType<typeof setTimeout> | undefined
let stopped = false

export function deactivate(): void {
  stopped = true
  if (timer) clearTimeout(timer)
  timer = undefined
}
