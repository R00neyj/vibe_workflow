import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import type { Progress } from '../types'

// omp progress display — read-only. Footer status line + /progress widget; injects nothing, blocks nothing.

const KEY = 'vibe-workflow'
const COMMAND = 'progress'
const CONFIG_FILE = join('.workflow', 'config.json')
const WFCTL = fileURLToPath(new URL('../scripts/wfctl.js', import.meta.url))
const REFRESH_DEBOUNCE_MS = 1500
const REFRESH_EVERY_MS = 30000
const RUN_TIMEOUT_MS = 15000
const PHASE_COLS = 12
const BAR_CELLS = 6
const REFRESH_ON: Record<string, true> = { bash: true, edit: true, write: true, eval: true, task: true, ast_edit: true }

const run = promisify(execFile)

function bar(done: number, total: number): string {
  const n = total ? Math.round((done / total) * BAR_CELLS) : 0
  return '█'.repeat(n) + '░'.repeat(BAR_CELLS - n)
}

function neighbours(p: Progress) {
  const list = p.phases.flatMap(ph => ph.stages)
  const i = list.findIndex(s => s.n === p.current)
  return { cur: i >= 0 ? list[i] : undefined, next: i >= 0 ? list[i + 1] : undefined }
}

function statusLine(p: Progress): string {
  const { cur, next } = neighbours(p)
  if (!cur) return `Progress ✓ ${p.total}/${p.total} all stages done`
  const phase = p.phases.find(ph => ph.stages.includes(cur))?.name ?? ''
  const parts = [`Progress ${p.done}/${p.total} ▶ [${phase}] ${cur.n}. ${cur.title} → /${cur.skill}`]
  if (next) parts.push(`Next ${next.n}. ${next.title}`)
  return parts.join(' · ')
}

// At most 10 lines: the widget truncates beyond that
function widgetLines(p: Progress, err: string | undefined): string[] {
  const lines = [`vibe-workflow · ${p.done}/${p.total}${p.mode === 'lite' ? ' · lite' : ''}`]
  for (const ph of p.phases) {
    const done = ph.stages.filter(s => s.complete).length
    const mark = ph.stages.some(s => s.n === p.current) ? '▶' : done === ph.stages.length ? '✓' : '·'
    lines.push(`${mark} ${ph.name.padEnd(PHASE_COLS)}${bar(done, ph.stages.length)} ${done}/${ph.stages.length}`)
  }
  const { cur, next } = neighbours(p)
  lines.push(cur ? `Now  ${cur.n}. ${cur.title} → /${cur.skill}` : 'All stages done — for a new feature: /wf-next')
  if (next) lines.push(`Next ${next.n}. ${next.title}`)
  lines.push(err ?? `Hub  ${p.hub}`)
  return lines
}

// One per factory call: child sessions reuse the module, so state never lives at module level
type Panel = {
  root?: string
  last?: Progress
  err?: string
  widget: boolean
  pending?: Timer
  inflight?: Promise<void>
  again: boolean
}

function render(s: Panel, ctx: ExtensionContext) {
  if (!ctx.hasUI) return
  ctx.ui.setStatus(KEY, s.last ? statusLine(s.last) : s.err)
  ctx.ui.setWidget(KEY, s.widget && s.last ? widgetLines(s.last, s.err) : undefined, { placement: 'aboveEditor' })
}

async function runOnce(s: Panel, ctx: ExtensionContext) {
  if (!s.root) return
  try {
    const { stdout } = await run('node', [WFCTL, 'status', '--json'], { cwd: s.root, timeout: RUN_TIMEOUT_MS, windowsHide: true })
    s.last = JSON.parse(stdout) as Progress
    s.err = undefined
  } catch (e) {
    s.err = `Refresh failed (showing last values): ${String(e).slice(0, 160)}`
  }
  render(s, ctx)
}

// A refresh requested mid-run is not dropped: run once more
function refresh(s: Panel, ctx: ExtensionContext): Promise<void> {
  if (s.inflight) {
    s.again = true
    return s.inflight
  }
  s.inflight = (async () => {
    do {
      s.again = false
      await runOnce(s, ctx)
    } while (s.again)
    s.inflight = undefined
  })()
  return s.inflight
}

function schedule(s: Panel, ctx: ExtensionContext) {
  if (s.pending) ctx.clearTimer(s.pending)
  s.pending = ctx.setTimeout(() => refresh(s, ctx), REFRESH_DEBOUNCE_MS)
}

// Turns the display on once .workflow/config.json exists (at session start, or after wf-init creates it)
async function activate(s: Panel, ctx: ExtensionContext) {
  if (s.root || !existsSync(join(ctx.cwd, CONFIG_FILE))) return
  s.root = ctx.cwd
  await refresh(s, ctx)
  ctx.setInterval(() => refresh(s, ctx), REFRESH_EVERY_MS)
}

export default function vibeProgress(pi: ExtensionAPI) {
  const s: Panel = { widget: false, again: false }
  pi.setLabel('vibe-workflow progress')

  pi.on('session_start', async (_event, ctx) => {
    await activate(s, ctx)
  })

  pi.on('tool_execution_end', async (event, ctx) => {
    if (!REFRESH_ON[event.toolName]) return
    if (s.root) schedule(s, ctx)
    else await activate(s, ctx)
  })

  pi.registerCommand(COMMAND, {
    description: 'Toggle the vibe-workflow progress widget (all phases, current and next stage)',
    handler: async (_args, ctx) => {
      await activate(s, ctx)
      if (!s.root) return ctx.ui.notify('No .workflow/config.json here — run /wf-init first', 'warning')
      s.widget = !s.widget
      await refresh(s, ctx)
    },
  })
}
