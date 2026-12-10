// Session Cleanup worker: closes done/idle agent tabs and resets idle bot Home Chats.
// The plugin host API can only close terminals of the focused workspace or ones this plugin
// opened, and has no bot chat API, so the worker runs the `orca` CLI (`terminal close --tab`,
// `bot new-chat --bot`) and reads state from `orca worktree ps` and `orca terminal list`.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseBots, pickBots, pickTabs, type PsWorktree, type Settings, type TerminalRow } from './cleanup'

const TICK_MS = 60_000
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
    bots: parseBots(s.bots)
  }
}

export interface RunResult {
  closedTabs: number
  resetBots: number
  errors: number
}

/** One cleanup pass. `force` ignores the idle timers (still only done agents). */
export async function cleanup(orca: OrcaWorkerApi, run: Runner, force: boolean): Promise<RunResult> {
  const settings = await readSettings(orca)
  const result: RunResult = { closedTabs: 0, resetBots: 0, errors: 0 }
  const now = Date.now()
  const tabTimer = force ? null : settings.tabIdleMinutes
  const doTabs = force || settings.tabIdleMinutes > 0
  const botTimer = force ? null : settings.botIdleMinutes
  const doBots = settings.botChatsEnabled && (force || settings.botIdleMinutes > 0)
  if (!doTabs && !doBots) return result

  const ps = await run(['worktree', 'ps'])
  const worktrees = (ps?.worktrees ?? []) as PsWorktree[]

  if (doTabs) {
    const tl = await run(['terminal', 'list'])
    const terminals = (tl?.terminals ?? []) as TerminalRow[]
    for (const t of pickTabs(worktrees, terminals, now, tabTimer)) {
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

  if (doBots) {
    const resets = ((await orca.storage.get('botResets')) ?? {}) as Record<string, number>
    for (const b of pickBots(worktrees, settings, now, botTimer)) {
      // Skip a bot whose chat has not changed since we last reset it.
      const lastActivity = now - b.idleMinutes * 60000
      if (!force && resets[b.bot] && resets[b.bot] >= lastActivity) continue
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

export default function activate(orca: OrcaWorkerApi, run: Runner = runOrca): void {
  let busy = false
  const pass = async (force: boolean) => {
    if (busy) return null
    busy = true
    try {
      const r = await cleanup(orca, run, force)
      const text = `cleanup: ${r.closedTabs} tabs, ${r.resetBots} bot chats`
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
      ? `Closed ${r.closedTabs} finished tab(s), reset ${r.resetBots} bot chat(s)${r.errors ? `, ${r.errors} error(s): see plugin log` : ''}.`
      : 'Cleanup is already running or failed: see plugin log.'
    orca.log(`run now: ${msg}`)
    await orca.host.call('notifications.show', { title: 'Session Cleanup', body: msg }).catch(() => {})
    return msg
  }

  orca.commands.register('session-cleanup.runNow', runNow)
  // Same action for scripts: `orca plugin dev request <dir> runNow`.
  orca.panels.handle('runNow', runNow)

  timer = setInterval(() => void pass(false), TICK_MS)
}

let timer: ReturnType<typeof setInterval> | undefined

export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}
