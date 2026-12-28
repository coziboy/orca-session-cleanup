// The "Sessions" popover: idle agents and bots, how long they have been idle, and one button to close them.
// Orca's plugin API has no popup (panels open only in the right sidebar), so the worker opens a small
// native macOS panel through `osascript` (JavaScript for Automation), styled like Orca's own
// Resources popover and placed above the status bar button, where the pointer is at the click.
import { spawn, type ChildProcess } from 'node:child_process'
import type { IdleWorker } from './cleanup'

export interface PopupData {
  workers: IdleWorker[]
  busyCount: number
  /** Null when Orca could not measure it: the popover then leaves memory out. */
  memory: { totalBytes: number; hostBytes: number } | null
}

/** `button`: dismissed by a click on the status bar button, whose command is still on its way. */
export type Answer = 'close' | 'cancel' | 'button'

export interface Popup {
  /** Draws the popover, still invisible, so that showing it is instant. */
  draw(data: PopupData): void
  /** Shows what was drawn last. */
  ask(): Promise<Answer>
  stop(): void
}

export function formatIdle(minutes: number): string {
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const h = Math.floor(minutes / 60)
  if (h < 24) return `${h}h ${minutes % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '-'
  const mb = bytes / 1024 ** 2
  return mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c])

/** Sum of the known sizes, undefined when none is known. */
function sumMemory(workers: IdleWorker[]): number | undefined {
  const known = workers.map((w) => w.memory).filter((m): m is number => m !== undefined)
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : undefined
}

const WIDTH = 456
const MAX_HEIGHT = 640
const ROW = 31

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#27272f;--muted:#74748a;--line:#dcdce4;--hover:#f1f1f5;--track:#e6e6ee;--orca:#3b82f6;--idle:#0fb797;--danger:#c93a4b}
@media(prefers-color-scheme:dark){:root{--bg:#2a2a3a;--fg:#d9daea;--muted:#9a9bb2;--line:#46475a;--hover:#34354a;--track:#38394b;--orca:#4c9aff;--idle:#14d0ab;--danger:#d64c5e}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font:13px/20px Geist,-apple-system,sans-serif;font-variant-numeric:tabular-nums;cursor:default;user-select:none;-webkit-user-select:none}
header{display:flex;align-items:center;justify-content:space-between;height:43px;padding:0 13px;border-bottom:1px solid var(--line);font-weight:500}
.x{width:24px;height:24px;border:0;border-radius:5px;background:none;color:var(--muted);font:18px/20px -apple-system}
.x:hover{background:var(--hover);color:var(--fg)}
.usage{padding:10px 13px;border-bottom:1px solid var(--line)}
.line{display:flex;justify-content:space-between}
.muted,.head{color:var(--muted)}
.usage .line+.line{margin-top:5px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.bar{display:flex;height:4px;margin-top:8px;border-radius:2px;overflow:hidden;background:var(--track)}
.row{display:grid;grid-template-columns:minmax(0,1fr) 72px 72px;align-items:center;height:${ROW}px;padding:0 13px}
.row>:not(:first-child){text-align:right}
.head{border-bottom:1px solid var(--line);flex:none}
main{flex:1;min-height:0;overflow-y:auto;padding:4px 0}
summary{list-style:none;font-weight:500}
summary::-webkit-details-marker{display:none}
summary:hover,.item:hover{background:var(--hover)}
.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
summary .name::before{content:"";display:inline-block;width:5px;height:5px;margin:0 10px 2px 3px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
details[open]>summary .name::before{transform:rotate(45deg)}
.item .name{padding-left:20px}
.icon{display:inline-block;width:20px;color:var(--muted);font-size:8px;vertical-align:1px}
.icon.claude{color:#e07a55;font-size:15px;vertical-align:0}
.empty{padding:28px 13px;text-align:center;color:var(--muted)}
footer{padding:10px 13px;border-top:1px solid var(--line)}
.close{width:100%;height:32px;border:0;border-radius:6px;background:var(--danger);color:#fff;font:500 13px Geist,-apple-system,sans-serif}
.note{margin-top:8px;text-align:center;font-size:12px;color:var(--muted)}
.close:hover{filter:brightness(1.1)}
button,summary{cursor:pointer}
button:focus-visible{outline:2px solid var(--orca);outline-offset:1px}
`

/**
 * The popover's page. It answers by setting its title to "close" or "cancel"; before that the title
 * is "hand" while the pointer is over something clickable.
 */
export function popupPage(data: PopupData): { html: string; width: number; height: number } {
  const { workers, busyCount, memory } = data
  const n = workers.length
  const hasBots = workers.some((w) => w.kind === 'botAgent')
  const groups = new Map<string, IdleWorker[]>()
  for (const w of workers) groups.set(w.workspace, [...(groups.get(w.workspace) ?? []), w])

  const row = (tag: string, cls: string, name: string, tip: string, idle: string, mem: string) =>
    `<${tag} class="row ${cls}"><span class="name" title="${esc(tip)}">${name}</span><span>${idle}</span><span>${mem}</span></${tag}>`
  const list = [...groups]
    .map(([workspace, members]) => {
      const items = members.map((w) => {
        const title = w.title.replace(/\s+/g, ' ').trim() || w.agent
        const icon = `<span class="icon ${w.agent === 'claude' ? 'claude">✳' : '">●'}</span>`
        return row('div', 'item', icon + esc(title), `${w.agent}: ${title}`, esc(formatIdle(w.idleMinutes)), `<span class="muted">${esc(formatBytes(w.memory))}</span>`)
      })
      return `<details open>${row('summary', '', esc(workspace), workspace, '', esc(formatBytes(sumMemory(members))))}${items.join('')}</details>`
    })
    .join('')

  const idleBytes = sumMemory(workers) ?? 0
  const count = `${n} idle <span class="muted">/ ${busyCount} busy</span>`
  let usage = `<div class="line"><b>Sessions</b><span>${count}</span></div>`
  if (memory) {
    const rest = Math.max(0, memory.totalBytes - idleBytes)
    const pct = (b: number) => `${Math.min(100, (b / memory.hostBytes) * 100).toFixed(2)}%`
    usage +=
      `<div class="line"><span class="muted"><i class="dot" style="background:var(--idle)"></i>Idle</span><span>${formatBytes(idleBytes)}</span></div>` +
      `<div class="line"><span class="muted"><i class="dot" style="background:var(--orca)"></i>Rest of Orca</span><span>${formatBytes(rest)}</span></div>` +
      `<div class="bar"><i style="background:var(--orca);width:${pct(rest)}"></i><i style="background:var(--idle);width:${pct(idleBytes)}"></i></div>`
  }

  // No Return shortcut on "Close all": the popover takes the keyboard, and a stray key must not close work.
  const html = `<!doctype html><meta charset="utf-8"><style>${STYLE}</style>
<header>Idle sessions<button class="x" aria-label="Cancel" onclick="document.title='cancel'">×</button></header>
<section class="usage">${usage}</section>
${n > 0 ? row('div', 'head', 'Name', 'Name', 'Idle for', 'Mem') : ''}
<main>${list || '<div class="empty">No session is idle.</div>'}</main>
<footer>${n > 0 ? `<button class="close" onclick="document.title='close'">Close ${n === 1 ? '1 idle session' : `all ${n} idle sessions`}</button>` : ''}${hasBots ? '<div class="note">Bots go to sleep and keep their conversation.</div>' : ''}<div class="note">Chats that are already stopped are not listed.</div></footer>
<script>addEventListener('keydown',e=>{if(e.key==='Escape')document.title='cancel'});addEventListener('contextmenu',e=>e.preventDefault())
const hand=on=>{if(!/^(close|cancel)$/.test(document.title))document.title=on?'hand':''}
addEventListener('mouseover',e=>hand(!!e.target.closest('button,summary')));document.documentElement.addEventListener('mouseleave',()=>hand(false))</script>`

  const usageHeight = memory ? 104 : 41
  const listHeight = n > 0 ? ROW + 8 + (n + groups.size) * ROW + 81 + (hasBots ? 28 : 0) : 133
  return { html, width: WIDTH, height: Math.min(MAX_HEIGHT, 43 + usageHeight + listHeight) }
}

// Starting a web view, or waking one macOS suspended because nobody sees it, takes 0.2 s or more. So
// one helper runs with the plugin and keeps the popover on screen, fully transparent and ignoring the
// mouse, with a page already drawn. Showing and hiding it only change its opacity.
//
// It reads lines: a page as JSON (draw it), or "show". "show" is answered with "shown" and
// then an Answer. In between it blocks on stdin, and it exits when stdin closes, so it cannot outlive
// the worker. A click elsewhere, another window taking the keyboard, or half an hour cancel.
//
// Clicks elsewhere come from a global event monitor, which sees them without taking them. Do not use
// CGEventSourceSecondsSinceLastEventType instead: it moves in steps of 0.5 s.
export const POPUP_SCRIPT = `
ObjC.import('Cocoa')
ObjC.import('WebKit')
ObjC.import('QuartzCore')
ObjC.bindFunction('getppid', ['int', []])
function place(o) {
  const screens = $.NSScreen.screens
  let area = $.NSScreen.mainScreen.visibleFrame
  for (let i = 0; i < screens.count; i++) {
    const s = screens.objectAtIndex(i)
    if ($.NSPointInRect($.NSMakePoint(o.x, o.y), s.frame)) area = s.visibleFrame
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi))
  const height = Math.min(o.height, area.size.height - 16)
  return $.NSMakeRect(
    clamp(o.x - o.width / 2, area.origin.x + 8, area.origin.x + area.size.width - o.width - 8),
    clamp(o.y + 20, area.origin.y + 8, area.origin.y + area.size.height - height - 8),
    o.width, height)
}
function hide(panel) {
  panel.alphaValue = 0
  panel.ignoresMouseEvents = true
}
function buildPanel() {
  const mask = $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskFullSizeContentView | $.NSWindowStyleMaskNonactivatingPanel
  const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, 400, 400), mask, $.NSBackingStoreBuffered, false)
  panel.titlebarAppearsTransparent = true
  panel.titleVisibility = $.NSWindowTitleHidden
  panel.movable = false
  panel.animationBehavior = $.NSWindowAnimationBehaviorNone
  panel.hidesOnDeactivate = false
  panel.level = $.NSPopUpMenuWindowLevel
  panel.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorStationary | $.NSWindowCollectionBehaviorIgnoresCycle | $.NSWindowCollectionBehaviorFullScreenAuxiliary
  for (const b of [0, 1, 2]) {
    const button = panel.standardWindowButton(b)
    if (!button.isNil()) button.hidden = true
  }
  const web = $.WKWebView.alloc.initWithFrameConfiguration($.NSMakeRect(0, 0, 400, 400), $.WKWebViewConfiguration.alloc.init)
  panel.contentView = web
  hide(panel)
  panel.orderFrontRegardless
  return { panel, web }
}
// Not $.NSEventMaskAny: it arrives as a string, which matches no event at all.
const ANY_EVENT = 0xffffffff
function pump(app, seconds) {
  const e = app.nextEventMatchingMaskUntilDateInModeDequeue(ANY_EVENT, $.NSDate.dateWithTimeIntervalSinceNow(seconds), $.NSDefaultRunLoopMode, true)
  if (!e.isNil()) app.sendEvent(e)
}
function draw(app, web, html) {
  web.loadHTMLStringBaseURL(html, $())
  const start = Date.now()
  while (web.loading && Date.now() - start < 2000) pump(app, 0.005)
  // Let the drawn page reach the window.
  const loaded = Date.now()
  while (Date.now() - loaded < 60) pump(app, 0.01)
}
function ask(app, panel, web, say) {
  const at = $.NSEvent.mouseLocation
  panel.setFrameDisplay(place({ x: at.x, y: at.y, width: panel.frame.size.width, height: panel.frame.size.height }), false)
  panel.ignoresMouseEvents = false
  panel.alphaValue = 1
  panel.makeKeyAndOrderFront(null)
  panel.makeFirstResponder(web)
  $.CATransaction.flush
  say('shown')
  const opened = Date.now()
  let clicked = null
  const mouseDown = $.NSEventMaskLeftMouseDown | $.NSEventMaskRightMouseDown | $.NSEventMaskOtherMouseDown
  const monitor = $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler(mouseDown, () => {
    if (!clicked) clicked = $.NSEvent.mouseLocation
  })
  try {
    const cursor = $.NSCursor
    let hand = false
    let wasKey = false
    while (Date.now() - opened < 30 * 60000) {
      pump(app, 0.02)
      const title = ObjC.unwrap(web.title)
      if (title === 'close' || title === 'cancel') return title
      // WebKit shows the hand but drops it 0.1 s later in a panel whose app is not active.
      if (title === 'hand' && $.NSPointInRect($.NSEvent.mouseLocation, panel.frame)) {
        hand = true
        if (!cursor.currentCursor.isEqual(cursor.pointingHandCursor)) cursor.pointingHandCursor.set
      } else if (hand) {
        hand = false
        cursor.arrowCursor.set
      }
      if (panel.isKeyWindow) wasKey = true
      else if (wasKey && !clicked) {
        // The click that took the keyboard away may arrive just after.
        const lost = Date.now()
        while (!clicked && Date.now() - lost < 40) pump(app, 0.005)
        if (!clicked) return 'cancel'
      }
      if (clicked) return Math.abs(clicked.x - at.x) < 50 && Math.abs(clicked.y - at.y) < 15 ? 'button' : 'cancel'
      // The worker is gone; nobody will read the answer.
      if ($.getppid() === 1) return 'cancel'
    }
    return 'cancel'
  } finally {
    $.NSEvent.removeMonitor(monitor)
  }
}
function run() {
  const app = $.NSApplication.sharedApplication
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  app.finishLaunching
  // Without this macOS slows a background process's timers and scheduling (App Nap).
  const awake = $.NSProcessInfo.processInfo.beginActivityWithOptionsReason($.NSActivityUserInitiatedAllowingIdleSystemSleep, 'popover')
  const { panel, web } = buildPanel()

  const input = $.NSFileHandle.fileHandleWithStandardInput
  const output = $.NSFileHandle.fileHandleWithStandardOutput
  const bytes = $.NSMutableData.data
  const newline = $('\\n').dataUsingEncoding($.NSUTF8StringEncoding)
  // Splits on bytes, so a chunk ending inside a character does no harm. Null at the end of input.
  const readLine = () => {
    for (;;) {
      const at = bytes.rangeOfDataOptionsRange(newline, 0, $.NSMakeRange(0, bytes.length))
      if (Number(at.length) > 0) {
        const line = $.NSString.alloc.initWithDataEncoding(bytes.subdataWithRange($.NSMakeRange(0, at.location)), $.NSUTF8StringEncoding).js
        bytes.replaceBytesInRangeWithBytesLength($.NSMakeRange(0, Number(at.location) + 1), null, 0)
        return line
      }
      const chunk = input.availableData
      if (Number(chunk.length) === 0) return null
      bytes.appendData(chunk)
    }
  }
  const say = (text) => output.writeData($(text + '\\n').dataUsingEncoding($.NSUTF8StringEncoding))
  let html = '<!doctype html>'
  for (let line = readLine(); line !== null; line = readLine()) {
    if (line !== 'show') {
      const o = JSON.parse(line)
      html = o.html
      panel.setContentSize($.NSMakeSize(o.width, o.height))
      draw(app, web, html)
      continue
    }
    const answer = ask(app, panel, web, say)
    hide(panel)
    // Hands the keyboard back.
    panel.orderOut(null)
    $.CATransaction.flush
    say(answer)
    // Clears the answer from the page's title, or the next "show" would repeat it.
    panel.orderFrontRegardless
    draw(app, web, html)
  }
}
`

let helper: ChildProcess | undefined
let onAnswer: { resolve: (answer: Answer) => void; reject: (e: Error) => void } | undefined
/** The last page, for a helper that has to start again. */
let page: string | undefined

/** Shows the popover in a native macOS panel. `logShown` gets the time from ask() to the popover. */
export function nativePopup(logShown: (ms: number) => void): Popup {
  let askedAt = 0
  const start = (): ChildProcess => {
    if (helper) return helper
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', POPUP_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] })
    helper = child
    let out = ''
    let errors = ''
    const ended = (e: Error) => {
      if (helper !== child) return
      helper = undefined // the next draw or click starts a new one
      onAnswer?.reject(e)
      onAnswer = undefined
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      out += chunk
      const lines = out.split('\n')
      out = lines.pop() ?? ''
      for (const line of lines) {
        if (line === 'shown') {
          logShown(Date.now() - askedAt)
          continue
        }
        onAnswer?.resolve(line as Answer)
        onAnswer = undefined
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => void (errors = (errors + chunk).slice(-500)))
    child.stdin.on('error', ended)
    child.on('error', ended)
    child.on('exit', () => ended(new Error(`the popover stopped: ${errors.trim() || 'no message'}`)))
    if (page) child.stdin.write(page)
    return child
  }
  return {
    draw(data) {
      const child = start()
      page = `${JSON.stringify(popupPage(data))}\n`
      child.stdin.write(page)
    },
    ask: () =>
      new Promise((resolve, reject) => {
        onAnswer = { resolve, reject }
        askedAt = Date.now()
        start().stdin.write('show\n')
      }),
    stop() {
      helper?.kill()
    }
  }
}
