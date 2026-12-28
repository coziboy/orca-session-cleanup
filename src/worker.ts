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
  countBusy,
  dueJobs,
  nextWake,
  parseBots,
  pickBots,
  pickChats,
  pickIdleWorkers,
  pickTabs,
  pickWorkspaces,
  splitDue,
  stillIdle,
  updateSeen,
  type AgentRow,
  type BotAgentTarget,
  type ChatTarget,
  type FirstSeen,
  type IdleWorker,
  type Job,
  type MemorySnapshot,
  type PsWorktree,
  type Schedule,
  type Settings,
  type TabTarget,
  type TerminalRow
} from './cleanup'
import { nativePopup, type Popup, type PopupData } from './popup'
import { callRuntime, type RpcCaller } from './runtime'

// Longest the scheduler sleeps, so settings changes are picked up. It reads settings only;
// the CLI runs only when a job is due.
const MAX_SLEEP_MS = 60_000
// How often the hidden popover is drawn again.
const DRAW_MS = 10_000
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

type CloseCounts = Pick<RunResult, 'closedTabs' | 'closedChats' | 'errors'> & { sleptBots: number }

const listAgents = async (run: Runner) => ((await run(['agent', 'list']))?.agents ?? []) as AgentRow[]

async function closeTabs(orca: OrcaWorkerApi, run: Runner, tabs: TabTarget[], result: Omit<CloseCounts, 'sleptBots'>): Promise<void> {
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

async function closeChats(orca: OrcaWorkerApi, run: Runner, rpc: RpcCaller, chats: ChatTarget[], result: Omit<CloseCounts, 'sleptBots'>): Promise<void> {
  if (chats.length === 0) return
  for (const c of chats) {
    try {
      await rpc('agentSession.close', { sessionId: c.sessionId })
    } catch (e) {
      result.errors++
      orca.log(`failed to close chat ${c.sessionId} in "${c.workspace}": ${(e as Error).message}`)
    }
  }
  // agentSession.close answers ok even when nothing closed, so check the list again.
  const open = new Set((await listAgents(run)).map((r) => r.orcaSessionId))
  for (const c of chats) {
    if (open.has(c.sessionId)) {
      result.errors++
      orca.log(`chat ${c.sessionId} in "${c.workspace}" is still open after close`)
    } else {
      result.closedChats++
      orca.log(`closed chat: ${c.agent} "${c.title}" in "${c.workspace}" (${c.sessionId}, done, idle ${c.idleMinutes} min)`)
    }
  }
}

/** Sleeps each listed bot once: its processes stop, its conversation stays and resumes on wake. */
async function sleepBots(orca: OrcaWorkerApi, rpc: RpcCaller, agents: BotAgentTarget[], result: CloseCounts): Promise<void> {
  for (const id of new Set(agents.map((a) => a.worktreeId))) {
    const members = agents.filter((a) => a.worktreeId === id)
    const name = members[0].workspace
    try {
      const r = await rpc('worktree.sleep', { worktree: id.startsWith('folder:') ? id : `id:${id}` })
      if (r?.chatFailed) throw new Error('a chat did not stop')
      result.sleptBots++
      orca.log(`slept bot "${name}" (${members.length} agent(s), done)`)
    } catch (e) {
      result.errors++
      orca.log(`failed to sleep bot "${name}": ${(e as Error).message}`)
    }
  }
}

/** All idle workers now, whatever the timers and settings say, and how many agents are busy. */
async function listIdleWorkers(orca: OrcaWorkerApi, run: Runner): Promise<PopupData> {
  const [ps, tl, rows, snapshot] = await Promise.all([run(['worktree', 'ps']), run(['terminal', 'list']), listAgents(run), readMemory(orca, run)])
  const worktrees = (ps?.worktrees ?? []) as PsWorktree[]
  const terminals = (tl?.terminals ?? []) as TerminalRow[]
  return {
    workers: pickIdleWorkers(worktrees, terminals, rows, Date.now(), snapshot),
    busyCount: countBusy(rows),
    memory: snapshot && { totalBytes: snapshot.totalMemory, hostBytes: snapshot.host.totalMemory }
  }
}

// The read-only CLI calls the popover needs, as runtime RPC methods with the same reply.
const RPC_READS: Record<string, string> = {
  'worktree ps': 'worktree.ps',
  'terminal list': 'terminal.list',
  'agent list': 'agent.list',
  'diagnostics memory': 'diagnostics.memory'
}

/** Reads over RPC, which skips starting a CLI process per call (15 ms against 110). */
const rpcReads = (rpc: RpcCaller): Runner => (args) => rpc(RPC_READS[args.join(' ')], {})

/** Memory is only shown, so a failure leaves it out instead of blocking the popover. */
async function readMemory(orca: OrcaWorkerApi, run: Runner): Promise<MemorySnapshot | null> {
  try {
    const m = (await run(['diagnostics', 'memory'])) as MemorySnapshot | undefined
    return m?.host?.totalMemory ? m : null
  } catch (e) {
    orca.log(`cannot read memory use: ${(e as Error).message}`)
    return null
  }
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
    await closeTabs(orca, run, tabs, result)
  }

  if (doChats) {
    const rows = await listAgents(run)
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
    await closeChats(orca, run, rpc, targets, result)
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

export default function activate(orca: OrcaWorkerApi, run: Runner = runOrca, rpc: RpcCaller = callRuntime, popup: Popup = nativePopup((ms) => orca.log(`popover shown ${ms} ms after the plugin got the click`))): void {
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
      await orca.host.call('statusBar.update', { id: 'cleanup', tooltip: `Show idle sessions. Last run ${new Date().toLocaleTimeString()}: ${text}` }).catch(() => {})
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

  const notify = async (body: string) => {
    orca.log(`close idle: ${body}`)
    await orca.host.call('notifications.show', { title: 'Session Cleanup', body }).catch(() => {})
  }

  // The popover is drawn ahead of the click, from data at most DRAW_MS old. "Close all" checks again.
  let popupOpen = false
  let drawn: IdleWorker[] = []
  let drawnAt = 0
  const draw = async (read: Runner) => {
    const data = await listIdleWorkers(orca, read)
    // Never change the page under an open popover: `drawn` must be what the person sees.
    if (popupOpen || stopped) return
    drawn = data.workers
    drawnAt = Date.now()
    popup.draw(data)
  }
  const drawAhead = async () => {
    // Over RPC only: without it, a click loads the data through the CLI instead.
    if (!popupOpen && !busy) await draw(rpcReads(rpc)).catch(() => {})
    if (!stopped) drawTimer = setTimeout(() => void drawAhead(), DRAW_MS)
  }

  let ignoreClickUntil = 0
  const closeIdle = async (): Promise<void> => {
    if (popupOpen) return
    // The click on the button that dismissed the popover also sends its command: do not reopen.
    const ignored = Date.now() < ignoreClickUntil
    ignoreClickUntil = 0
    if (ignored) return
    try {
      if (Date.now() - drawnAt > 2 * DRAW_MS) await draw(rpcReads(rpc)).catch(() => draw(run))
      if (popupOpen) return
      popupOpen = true
      const workers = drawn
      const answer = await popup.ask()
      if (answer === 'button') ignoreClickUntil = Date.now() + 1000
      if (answer !== 'close' || workers.length === 0) return
      drawnAt = 0
      // A scheduled pass may be closing things right now; let it finish first.
      while (busy) await new Promise<void>((resolve) => setTimeout(resolve, 200))
      if (stopped) return
      busy = true
      try {
        // The popover may have been open for a while: skip workers that got busy or closed meanwhile.
        const targets = stillIdle(workers, (await listIdleWorkers(orca, run)).workers)
        const r: CloseCounts = { closedTabs: 0, closedChats: 0, sleptBots: 0, errors: 0 }
        await closeTabs(orca, run, targets.filter((t): t is TabTarget => t.kind === 'tab'), r)
        await closeChats(orca, run, rpc, targets.filter((t): t is ChatTarget => t.kind === 'chat'), r)
        await sleepBots(orca, rpc, targets.filter((t): t is BotAgentTarget => t.kind === 'botAgent'), r)
        const skipped = workers.length - targets.length
        await notify(
          `Closed ${r.closedTabs + r.closedChats} agent(s), put ${r.sleptBots} bot(s) to sleep${skipped ? `, skipped ${skipped} no longer idle` : ''}${r.errors ? `, ${r.errors} error(s): see plugin log` : ''}.`
        )
      } finally {
        busy = false
      }
    } catch (e) {
      if (!stopped) await notify(`Failed: ${(e as Error).message}`)
    } finally {
      popupOpen = false
      // After closing, the drawn list is out of date: the next click must not show it.
      if (drawnAt === 0) await draw(rpcReads(rpc)).catch(() => {})
    }
  }

  orca.commands.register('session-cleanup.runNow', runNow)
  // Not awaited: the popover can stay open longer than Orca waits for a command.
  orca.commands.register('session-cleanup.closeIdle', () => void closeIdle())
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
  stopPopup = () => popup.stop()
  void drawAhead()
  timer = setTimeout(() => void loop(), MAX_SLEEP_MS)
}

let timer: ReturnType<typeof setTimeout> | undefined
let stopped = false
let drawTimer: ReturnType<typeof setTimeout> | undefined
let stopPopup = () => {}

export function deactivate(): void {
  stopped = true
  stopPopup()
  clearTimeout(drawTimer)
  if (timer) clearTimeout(timer)
  timer = undefined
}
