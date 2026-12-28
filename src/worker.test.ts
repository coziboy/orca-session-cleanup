import { assert, test } from 'orca/testing'
import { countBusy, dueJobs, pickIdleWorkers, stillIdle, nextWake, parseBots, splitDue, updateSeen, pickBots, pickChats, pickTabs, pickWorkspaces, type AgentRow, type PsWorktree, type TerminalRow } from './cleanup'
import { formatBytes, formatIdle, popupPage, type Answer, type Popup } from './popup'
import activate, { deactivate } from './worker'

const MIN = 60_000
const NOW = 1_000 * MIN

const term = (tab: string, leaf: string, lastOutputAt = 0): TerminalRow => ({
  handle: `term_${tab}`,
  worktreeId: 'w1',
  tabId: tab,
  leafId: leaf,
  lastOutputAt
})
const agent = (paneKey: string, state: string, at: number, agentType = 'claude') => ({
  paneKey,
  state,
  agentType,
  stateStartedAt: at,
  updatedAt: at
})

const worktrees: PsWorktree[] = [
  {
    worktreeId: 'w1',
    displayName: 'SG-1',
    path: '/p',
    agents: [
      agent('t1:l1', 'done', NOW - 40 * MIN), // idle 40: close
      agent('t2:l1', 'done', NOW - 10 * MIN, 'codex'), // idle 10: keep at 30
      agent('t3:l1', 'working', NOW - 90 * MIN), // working: never
      agent('t4:l1', 'done', NOW - 90 * MIN),
      agent('t4:l2', 'waiting', NOW - 90 * MIN), // same tab waiting: keep whole tab
      agent('structured-agent-session-x:y', 'done', NOW - 90 * MIN) // chat: no terminal, skip
    ]
  },
  { worktreeId: 'b1', displayName: 'Bot A', path: '/b', bot: 'Bot A', botHome: true, agents: [agent('t9:l1', 'done', NOW - 900 * MIN)] },
  { worktreeId: 'b2', displayName: 'Bot B', path: '/b2', bot: 'Bot B', botHome: true, agents: [agent('structured-agent-session-b:c', 'waiting', NOW - 900 * MIN)] },
  { worktreeId: 'b3', displayName: 'Bot C', path: '/b3', bot: 'Bot C', botHome: true, agents: [agent('structured-agent-session-c:d', 'done', NOW - 60 * MIN)] }
]
const terminals = [term('t1', 'l1'), term('t2', 'l1'), term('t3', 'l1'), term('t4', 'l1'), term('t4', 'l2'), term('t9', 'l1')]

test('closes only done agent tabs idle past the timer, never in bot homes', () => {
  const tabs = pickTabs(worktrees, terminals, NOW, 30)
  assert.deepEqual(
    tabs.map((t) => t.handle),
    ['term_t1']
  )
})

test('run-now ignores the timer but still keeps busy tabs and chats', () => {
  const tabs = pickTabs(worktrees, terminals, NOW, null)
  assert.deepEqual(
    tabs.map((t) => t.handle),
    ['term_t1', 'term_t2']
  )
  assert.equal(tabs[1].agent, 'codex')
})

test('recent terminal output counts as activity', () => {
  const tabs = pickTabs(worktrees, [term('t1', 'l1', NOW - 5 * MIN)], NOW, 30)
  assert.equal(tabs.length, 0)
})

test('resets only idle done bots, honouring the include list', () => {
  const settings = { tabIdleMinutes: 30, botChatsEnabled: true, botIdleMinutes: 120, bots: [], chatIdleMinutes: 60, workspaceSleepMinutes: 0 }
  assert.deepEqual(
    pickBots(worktrees, settings, NOW, 120).map((b) => b.bot),
    ['Bot A']
  )
  assert.deepEqual(
    pickBots(worktrees, settings, NOW, null).map((b) => b.bot),
    ['Bot A', 'Bot C']
  )
  assert.deepEqual(
    pickBots(worktrees, { ...settings, bots: ['bot c'] }, NOW, null).map((b) => b.bot),
    ['Bot C']
  )
  assert.deepEqual(
    pickBots(worktrees, settings, NOW, null, ['Bot A']).map((b) => b.bot),
    ['Bot C']
  )
})

test('parses the bot list setting', () => {
  assert.deepEqual(parseBots(' SG PR Review, SG Sprint To-Do ,,'), ['SG PR Review', 'SG Sprint To-Do'])
  assert.deepEqual(parseBots(''), [])
})

const chat = (id: string, state: string, at: number, worktreeId = 'w1', agent = 'claude'): AgentRow => ({
  orcaSessionId: id,
  kind: 'chat',
  agent,
  state,
  worktreeId,
  workspace: worktreeId,
  updatedAt: at
})

test('closes done chats idle past the timer, any agent, never in bot homes', () => {
  const rows: AgentRow[] = [
    chat('c1', 'done', NOW - 90 * MIN),
    chat('c2', 'done', NOW - 10 * MIN, 'w1', 'codex'),
    chat('c3', 'working', NOW - 90 * MIN),
    chat('c4', 'done', NOW - 900 * MIN, 'b1'), // bot home
    { ...chat('t', 'done', NOW - 90 * MIN), kind: 'terminal' }
  ]
  assert.deepEqual(pickChats(rows, worktrees, NOW, 60).map((c) => c.sessionId), ['c1'])
  assert.deepEqual(pickChats(rows, worktrees, NOW, null).map((c) => c.sessionId), ['c1', 'c2'])
  assert.deepEqual(pickChats(rows, worktrees, NOW, null, ['c1']).map((c) => c.sessionId), ['c2'])
})

test('sleeps only project workspaces whose agents are all done and idle', () => {
  const ws: PsWorktree[] = [
    { worktreeId: 'a', displayName: 'A', path: '/a', agents: [agent('t1:l1', 'done', NOW - 200 * MIN)] },
    { worktreeId: 'b', displayName: 'B', path: '/b', agents: [agent('t1:l1', 'done', NOW - 10 * MIN)] },
    { worktreeId: 'c', displayName: 'C', path: '/c', agents: [] },
    worktrees[0] // has busy agents
  ]
  assert.deepEqual(pickWorkspaces([...ws, worktrees[1]], NOW, 120).map((w) => w.worktreeId), ['a'])
  assert.deepEqual(pickWorkspaces(ws, NOW, null).map((w) => w.worktreeId), ['a', 'b'])
})

test('each job checks once every N minutes, N being its idle timer', () => {
  const settings = { tabIdleMinutes: 30, botChatsEnabled: false, botIdleMinutes: 120, bots: [], chatIdleMinutes: 60, workspaceSleepMinutes: 0 }
  const start = NOW
  const sched = (lastRuns = {}, nextAt = {}) => ({ since: start, lastRuns, nextAt })
  assert.deepEqual(dueJobs(settings, sched(), start + 29 * MIN), [])
  assert.deepEqual(dueJobs(settings, sched(), start + 30 * MIN), ['tabs'])
  assert.deepEqual(dueJobs(settings, sched({ tabs: start + 30 * MIN }), start + 45 * MIN), [])
  assert.deepEqual(dueJobs(settings, sched({ tabs: start + 30 * MIN }), start + 60 * MIN), ['tabs', 'chats'])
  // Off timers (0) and disabled bots never run.
  assert.deepEqual(dueJobs({ ...settings, botChatsEnabled: true }, sched(), start + 120 * MIN), ['tabs', 'chats', 'bots'])
  // A known candidate due before the next regular check wakes the job early.
  const early = sched({ tabs: start + 30 * MIN }, { tabs: start + 41 * MIN })
  assert.deepEqual(dueJobs(settings, early, start + 41 * MIN), ['tabs'])
  assert.equal(nextWake(settings, early), start + 41 * MIN)
  assert.equal(nextWake({ ...settings, tabIdleMinutes: 0, chatIdleMinutes: 0 }, sched()), Infinity)
})

test('splits candidates into ready now and when the next one is due', () => {
  const all = [{ lastAt: NOW - 40 * MIN }, { lastAt: NOW - 10 * MIN }, { lastAt: NOW - 25 * MIN }]
  const { ready, nextAt } = splitDue(all, NOW, 30)
  assert.deepEqual(ready, [all[0]])
  assert.equal(nextAt, NOW + 5 * MIN)
  assert.equal(splitDue([all[0]], NOW, 30).nextAt, undefined)
})

test('a reopened chat or tab gets a full timer from when it was first seen', () => {
  const start = NOW - 100 * MIN
  // First look: everything open counts from plugin start, not from now.
  let seen = updateSeen(null, ['c1'], start, NOW - 50 * MIN)
  assert.deepEqual(seen, { c1: start })
  // c1 closed, then reopened later: it is new again.
  seen = updateSeen(seen, [], start, NOW - 20 * MIN)
  seen = updateSeen(seen, ['c1'], start, NOW - 5 * MIN)
  assert.deepEqual(seen, { c1: NOW - 5 * MIN })
  const rows: AgentRow[] = [chat('c1', 'done', NOW - 900 * MIN)]
  assert.deepEqual(pickChats(rows, worktrees, NOW, 60, [], seen), [])
  const late = pickChats(rows, worktrees, NOW + 55 * MIN, 60, [], seen)
  assert.equal(late.length, 1)
  // Same for tabs, keyed by tab id.
  assert.deepEqual(pickTabs(worktrees, terminals, NOW, 30, { t1: NOW - 5 * MIN }), [])
})

test('lists every idle worker, longest idle first, and counts the busy ones', () => {
  const rows = [chat('c1', 'done', NOW - 20 * MIN), chat('c2', 'working', NOW), chat('c3', 'done', NOW - 900 * MIN, 'b1'), chat('c4', 'waiting', NOW, 'b1')]
  const idle = pickIdleWorkers([worktrees[0]], terminals, rows.filter((r) => r.worktreeId === 'w1'), NOW)
  assert.deepEqual(idle.map((w) => [w.kind === 'tab' ? w.tabId : w.kind === 'chat' ? w.sessionId : '', w.idleMinutes]), [['t1', 40], ['c1', 20], ['t2', 10]])
  assert.equal(countBusy(rows), 2)
  assert.deepEqual(stillIdle(idle.slice(0, 2), idle.slice(1)), [idle[1]])
})

test('adds memory: chats by session, tabs as the sum of their panes', () => {
  const snapshot = {
    totalMemory: 9,
    host: { totalMemory: 10 },
    worktrees: [{ sessions: [{ paneKey: 't1:l1', memory: 2 }, { paneKey: 't1:l2', memory: 3 }, { paneKey: null, memory: 9 }], chats: [{ agentSessionId: 'c1', memory: 4 }] }]
  }
  assert.deepEqual(pickIdleWorkers([worktrees[0]], terminals, [chat('c1', 'done', NOW)], NOW, snapshot).map((w) => w.memory), [5, undefined, 4])
})

test('lists idle bots with a live process, never busy, sleeping or terminal-holding ones', () => {
  const names = (terms: TerminalRow[], live?: string[]) =>
    pickIdleWorkers(worktrees.slice(1), terms, [], NOW, live ? { totalMemory: 9, host: { totalMemory: 10 }, worktrees: [{ chats: live.map((id) => ({ agentSessionId: id, memory: 7 })) }] } : null).map((w) => w.workspace)
  assert.deepEqual(names([]), ['Bot A', 'Bot C']) // Bot B waits for an answer
  assert.deepEqual(names([], ['c']), ['Bot C']) // Bot A has no process
  assert.deepEqual(names([{ ...term('shell', 'l1'), worktreeId: 'b3' }]), ['Bot A']) // sleeping would kill the shell
})

test('draws the popover page, with titles escaped', () => {
  assert.deepEqual([0, 59, 60, 1439, 1500].map(formatIdle), ['<1m', '59m', '1h 0m', '23h 59m', '1d 1h'])
  assert.deepEqual([undefined, 103 * 1024 ** 2, 1.7 * 1024 ** 3].map(formatBytes), ['-', '103 MB', '1.7 GB'])
  const workers = pickIdleWorkers([], [], [{ ...chat('c1', 'done', NOW - 5 * MIN), title: '<img src=x>' }], NOW)
  const { html } = popupPage({ workers, busyCount: 0, memory: null })
  assert.ok(html.includes('&lt;img src=x&gt;') && !html.includes('<img'))
  assert.ok(html.includes('Close 1 idle session<') && html.includes('5m'))
  const empty = popupPage({ workers: [], busyCount: 2, memory: null }).html
  assert.ok(!empty.includes('class="close"'))
  for (const page of [html, empty]) assert.ok(page.includes('Chats that are already stopped are not listed.'))
})

/** Runs the closeIdle command against a fake Orca; `whileOpen` acts while the popover is open. */
async function clickIdleWorkers(answer: Answer, whileOpen: (agents: AgentRow[]) => void = () => {}) {
  const bot = { ...worktrees[3], agents: [agent('structured-agent-session-c:d', 'done', NOW), agent('structured-agent-session-e:f', 'done', NOW)] }
  let agents = [chat('c1', 'done', Date.now() - 5 * MIN), chat('c2', 'done', Date.now())]
  const closed: string[] = []
  const notes: string[] = []
  const commands: Record<string, () => unknown> = {}
  let shown = 0
  let asked = 0
  const orca = {
    log: () => {},
    settings: { get: async () => ({}) },
    storage: { get: async () => null, set: async () => {} },
    commands: { register: (id: string, fn: () => unknown) => void (commands[id] = fn) },
    panels: { handle: () => {} },
    host: { call: async (_: string, p: { body: string }) => void notes.push(p.body) }
  }
  const run = async (args: string[]) => {
    if (args[0] === 'agent') return { agents }
    if (args[0] === 'diagnostics') throw new Error('no memory')
    if (args[0] === 'worktree') return { worktrees: [worktrees[0], bot] }
    if (args[1] === 'list') return { terminals: [term('t1', 'l1')] }
    closed.push(args[3])
  }
  const rpc = async (method: string, p: Record<string, unknown>) => {
    if (method !== 'worktree.sleep' && method !== 'agentSession.close') throw new Error('use the CLI')
    if (method === 'worktree.sleep') return void closed.push(`sleep ${p.worktree}`)
    closed.push(p.sessionId as string)
    agents = agents.filter((a) => a.orcaSessionId !== p.sessionId)
  }
  const popup: Popup = {
    draw: (data) => void (shown = data.workers.length),
    ask: async () => {
      asked++
      whileOpen(agents)
      return answer
    },
    stop: () => {}
  }
  activate(orca as never, run, rpc, popup)
  assert.equal(commands['session-cleanup.closeIdle'](), undefined)
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  if (answer !== 'close') commands['session-cleanup.closeIdle']()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  await deactivate()
  return { closed, notes, shown, asked }
}

test('"Close all" closes every listed worker', async () => {
  const r = await clickIdleWorkers('close')
  assert.equal(r.shown, 5)
  assert.deepEqual(r.closed.sort(), ['c1', 'c2', 'sleep id:b3', 'term_t1'])
  assert.deepEqual(r.notes, ['Closed 3 agent(s), put 1 bot(s) to sleep.'])
})

test('a click on the button that dismissed the popover does not reopen it', async () => {
  assert.equal((await clickIdleWorkers('button')).asked, 1)
  assert.equal((await clickIdleWorkers('cancel')).asked, 2)
})

test('Cancel closes nothing', async () => {
  assert.deepEqual((await clickIdleWorkers('cancel')).closed, [])
})

test('skips a worker that got busy, and one that appeared, while the popover was open', async () => {
  const r = await clickIdleWorkers('close', (agents) => {
    agents[0].state = 'working'
    agents.push(chat('new', 'done', Date.now()))
  })
  assert.deepEqual(r.closed.sort(), ['c2', 'sleep id:b3', 'term_t1'])
  assert.deepEqual(r.notes, ['Closed 2 agent(s), put 1 bot(s) to sleep, skipped 1 no longer idle.'])
})
