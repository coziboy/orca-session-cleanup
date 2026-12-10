import { assert, test } from 'orca/testing'
import { parseBots, pickBots, pickTabs, type PsWorktree, type TerminalRow } from './cleanup'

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
  const settings = { tabIdleMinutes: 30, botChatsEnabled: true, botIdleMinutes: 120, bots: [] }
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
