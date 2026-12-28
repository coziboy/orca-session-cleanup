import { assert, test } from 'orca/testing'
import { dueJobs, nextWake, parseBots, splitDue, updateSeen, pickBots, pickChats, pickTabs, pickWorkspaces, type AgentRow, type PsWorktree, type TerminalRow } from './cleanup'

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
