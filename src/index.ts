/**
 * dsh-wave-cheaper — the peak-hour gate for DeepSeek Harness.
 *
 * DeepSeek bills off-peak hours at half the peak price, so this host-plane
 * plugin parks every agent's LLM work while the wall clock is inside a
 * configured peak window, and releases it automatically when off-peak begins.
 *
 * How the gate works:
 * - It listens to the `agent/pre-step` waterfall, which the agent loop runs
 *   before EVERY step that would build a model request (root agents and
 *   runtime subagents alike). While the gate applies, the step is rejected
 *   before any LLM call: the claimed inbox messages are durably restored to
 *   the inbox (so no work is lost), the agent is recorded as parked, and a
 *   boundary timer is armed for the next off-peak start.
 * - At the boundary (or on a periodic heartbeat that heals clock jumps after
 *   sleep), every parked agent receives a `followup()` with a plugin-source
 *   wake message and resumes exactly where it stopped.
 * - The gate is intentionally permissive in one spot: steps that carry a
 *   `goal`-source round prompt are closed with an empty `enter` decision
 *   instead of a rejection, because `dsh-goal-round-driver` treats an
 *   observed rejection of a goal round as "the prompt was refused" and blocks
 *   the goal. Parking the goal message back in the next-turn inbox defers the
 *   round to off-peak without tripping that logic.
 *
 * Manual override (the `override` state, persisted to
 * `$DSH_HOME/wave-cheaper/state.json`):
 * - `auto` (default): gate follows the wall clock.
 * - `force-run`: the gate never applies; parked agents are released at once.
 * - `force-pause`: the gate always applies, even off-peak, and never
 *   auto-releases — only a manual `resume`/`auto` releases it.
 *
 * Surface: `/wave status|pause|resume|auto` command and the `wave_status`,
 * `wave_pause`, `wave_resume` tools (the latter two require a direct human
 * turn, so the model cannot pause its own work).
 *
 * @module dsh-wave-cheaper
 */

import type { Context } from '@deepseek-ai/cordis'
// Pulls the `webServer` Context augmentation into the program (types only;
// the service itself is read via ctx.get at runtime).
import type {} from '@deepseek-ai/dsh-host-webserver'
import Schema from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage, ContentBlock } from '@deepseek-ai/dsh-llm'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, type ObjectValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  buildSchedule,
  formatLocalTime,
  isPeakTime,
  nextTransition,
  periodLabel,
  type PeakWindow,
  type Schedule,
} from './schedule.js'

export const name = 'wave-cheaper'

/** Services this plugin waits for before activating. */
export const inject = ['agents', 'tools', 'commands']

export interface Config {
  /** Master switch; false disables the gate, the timers, and the manual controls. */
  enabled: boolean
  /** IANA time zone the peak windows are expressed in. */
  timezone: string
  /** Half-open peak windows ("HH:mm", end exclusive; end <= start wraps midnight). */
  peakWindows: PeakWindow[]
  /** Message injected to an agent when the gate releases it automatically. */
  wakeMessage: string
  /** Heartbeat interval in seconds; heals timers after sleep/clock jumps. */
  checkIntervalSeconds: number
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  timezone: Schema.string().default('Asia/Shanghai'),
  peakWindows: Schema.array(
    Schema.object({
      start: Schema.string().default('09:00'),
      end: Schema.string().default('12:00'),
    }),
  ).default([
    { start: '09:00', end: '12:00' },
    { start: '14:00', end: '18:00' },
  ]),
  wakeMessage: Schema.string().default(
    '【自动调度】已进入非高峰时段（DeepSeek 空闲时段价格为高峰时段的一半），请继续执行暂停前的工作。',
  ),
  checkIntervalSeconds: Schema.number().min(10).max(3600).default(60),
})

/** Manual control state. `auto` follows the clock; the other two override it. */
type Override = 'auto' | 'force-run' | 'force-pause'

/** In-memory usage statistics surfaced by status. */
interface Stats {
  pauses: number
  autoResumes: number
  manualPauses: number
  manualResumes: number
  totalPausedMs: number
  lastPauseAt: number | null
}

interface State {
  schedule: Schedule
  override: Override
  /** Agents whose inbox work the gate parked; keyed by session/agent id. */
  paused: Map<string, Agent>
  timer: NodeJS.Timeout | null
  heartbeat: NodeJS.Timeout | null
  stats: Stats
  stateFile: string
  wakeMessage: string
  disposed: boolean
}

/** Node timers must stay below 2^31-1 ms; longer waits re-arm on fire. */
const MAX_TIMER_MS = 2_147_000_000

/** The command name and tool-name prefix this plugin owns. */
const COMMAND_NAME = 'wave'
const STATE_SUBDIR = 'wave-cheaper'

/** Validate config even when apply is called directly outside Loader normalization. */
function resolveConfig(config: Config): Required<Config> {
  const resolved = {
    enabled: config.enabled ?? true,
    timezone: config.timezone ?? 'Asia/Shanghai',
    peakWindows: config.peakWindows ?? [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }],
    wakeMessage: config.wakeMessage ?? '【自动调度】已进入非高峰时段，请继续执行暂停前的工作。',
    checkIntervalSeconds: config.checkIntervalSeconds ?? 60,
  }
  if (!Number.isSafeInteger(resolved.checkIntervalSeconds) || resolved.checkIntervalSeconds < 10 || resolved.checkIntervalSeconds > 3600) {
    throw new TypeError('checkIntervalSeconds must be an integer between 10 and 3600')
  }
  if (resolved.wakeMessage.length === 0) throw new TypeError('wakeMessage must not be empty')
  return resolved
}

function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stable label for one override value, in the user's language. */
function describeOverride(override: Override): string {
  switch (override) {
    case 'force-run': return '强制运行（忽略高峰时段，立即执行）'
    case 'force-pause': return '强制暂停（忽略时段，保持暂停直到手动恢复）'
    default: return '自动（跟随高峰/空闲时段）'
  }
}

/** Whether the gate should reject steps right now. */
function gateApplies(state: State, now: number): boolean {
  if (state.disposed || state.override === 'force-run') return false
  if (state.override === 'force-pause') return true
  return isPeakTime(now, state.schedule)
}

/** Merge-extensible source check: dsh-goal declares `kind: 'goal'`. */
function isGoalRoundMessage(message: UserMessage): boolean {
  return (message.source as { kind?: unknown }).kind === 'goal'
}

function isPending(agent: Agent, messageId: string): boolean {
  return (
    agent.inbox.nextStep.some((candidate) => candidate.id === messageId) ||
    agent.inbox.nextTurn.some((candidate) => candidate.id === messageId)
  )
}

/**
 * Durably restore claimed inbox messages so a gated step loses no work.
 * Non-goal messages return to the next-step queue; a goal-round message goes
 * back to next-turn so the goal-round driver can re-admit it later.
 * @returns true when the batch carried a goal-round message.
 */
function parkClaimed(ctx: Context, agent: Agent, messages: readonly UserMessage[]): boolean {
  const goalMessage = messages.find((message) => isGoalRoundMessage(message))
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    const target = goalMessage !== undefined && message.id === goalMessage.id ? 'next-turn' : 'next-step'
    if (isPending(agent, message.id)) continue
    try {
      agent.inbox.prepend(target, message)
    } catch (error) {
      ctx.logger.warn(`dsh-wave-cheaper: failed to park message "${message.id}" for agent "${agent.id}": ${renderThrown(error)}`)
    }
  }
  return goalMessage !== undefined
}

/** Record one parked agent and reconcile timers/state. */
function pauseAgent(ctx: Context, state: State, agent: Agent): void {
  if (state.paused.has(agent.id)) return
  state.paused.set(agent.id, agent)
  state.stats.pauses += 1
  if (state.stats.lastPauseAt === null) state.stats.lastPauseAt = Date.now()
  reconcile(ctx, state)
}
/** Release every parked agent with an off-peak wake message. */
function wakeAllPaused(ctx: Context, state: State): void {
  if (state.paused.size === 0) return
  const parked = [...state.paused.values()]
  state.paused.clear()
  if (state.stats.lastPauseAt !== null) {
    state.stats.totalPausedMs += Date.now() - state.stats.lastPauseAt
    state.stats.lastPauseAt = null
  }
  for (const agent of parked) {
    if (ctx.agents.get(agent.id) !== agent) continue
    if (!agent.inbox.hasPending) continue
    try {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: state.wakeMessage }],
          source: { kind: 'plugin', plugin: 'wave-cheaper' },
        }),
      )
      state.stats.autoResumes += 1
    } catch (error) {
      ctx.logger.warn(`dsh-wave-cheaper: failed to wake agent "${agent.id}": ${renderThrown(error)}`)
    }
  }
}

function clearTimer(state: State): void {
  if (state.timer !== null) {
    clearTimeout(state.timer)
    state.timer = null
  }
}

/** Arm a single boundary timer for the next period flip, if one is needed. */
function armBoundaryTimer(ctx: Context, state: State): void {
  const now = Date.now()
  const target = nextTransition(now, state.schedule)
  clearTimer(state)
  if (target === null) return
  const delay = Math.min(Math.max(target - now, 0), MAX_TIMER_MS)
  state.timer = setTimeout(() => {
    state.timer = null
    reconcile(ctx, state)
  }, delay)
}

/**
 * Central state reconciliation: release parked work whenever the gate is off,
 * and keep a boundary timer armed while parked work is being held.
 */
function reconcile(ctx: Context, state: State): void {
  if (state.disposed) return
  const now = Date.now()
  const gateOn = state.override !== 'force-run' && (state.override === 'force-pause' || isPeakTime(now, state.schedule))
  if (!gateOn) wakeAllPaused(ctx, state)
  if (state.paused.size > 0 && gateOn && state.override !== 'force-pause') armBoundaryTimer(ctx, state)
  else clearTimer(state)
}

/** Read the persisted override, tolerating a missing or corrupt file. */
function loadOverride(stateFile: string): Override {
  try {
    if (!existsSync(stateFile)) return 'auto'
    const parsed: unknown = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && (parsed as { override?: unknown }).override === 'force-run') return 'force-run'
    if (parsed !== null && typeof parsed === 'object' && (parsed as { override?: unknown }).override === 'force-pause') return 'force-pause'
    return 'auto'
  } catch {
    return 'auto'
  }
}

/** Atomically persist the override so a restart keeps the manual choice. */
function persistOverride(ctx: Context, state: State): void {
  try {
    mkdirSync(dirname(state.stateFile), { recursive: true })
    const temp = `${state.stateFile}.tmp`
    writeFileSync(temp, `${JSON.stringify({ override: state.override, updatedAt: new Date().toISOString() }, null, 2)}\n`)
    renameSync(temp, state.stateFile)
  } catch (error) {
    ctx.logger.warn(`dsh-wave-cheaper: failed to persist override state: ${renderThrown(error)}`)
  }
}

/** Apply one manual override change; returns the user-facing confirmation. */
function setOverride(ctx: Context, state: State, next: Override): string {
  const previous = state.override
  state.override = next
  persistOverride(ctx, state)
  if (next === 'force-pause') {
    if (previous !== 'force-pause') state.stats.manualPauses += 1
  } else {
    if (previous === 'force-pause') state.stats.manualResumes += 1
    reconcile(ctx, state)
  }
  return describeOverride(next)
}

/** One snapshot of scheduler status, shared by the command and the status tool. */
interface StatusReport {
  enabled: boolean
  period: 'peak' | 'off-peak' | 'force-pause' | 'force-run'
  timezone: string
  localTime: string
  peakWindows: string[]
  override: Override
  parkedAgents: string[]
  /** Next period-flip instant in the zone's local wall clock, or null. */
  nextTransition: string | null
  stats: {
    pauses: number
    autoResumes: number
    manualPauses: number
    manualResumes: number
    totalPausedMinutes: number
  }
}

/** Render the full status report shared by the command and the status tool. */
function renderStatus(ctx: Context, state: State, config: Required<Config>): StatusReport {
  const now = Date.now()
  const period: StatusReport['period'] =
    state.override === 'force-pause' ? 'force-pause' : state.override === 'force-run' ? 'force-run' : periodLabel(now, state.schedule)
  const next = nextTransition(now, state.schedule)
  return {
    enabled: config.enabled,
    period,
    timezone: config.timezone,
    localTime: formatLocalTime(now, config.timezone),
    peakWindows: config.peakWindows.map((window) => `${window.start}-${window.end}`),
    override: state.override,
    parkedAgents: [...state.paused.keys()],
    nextTransition: next === null ? null : formatLocalTime(next, config.timezone),
    stats: {
      pauses: state.stats.pauses,
      autoResumes: state.stats.autoResumes,
      manualPauses: state.stats.manualPauses,
      manualResumes: state.stats.manualResumes,
      totalPausedMinutes: Math.round(state.stats.totalPausedMs / 60_000),
    },
  }
}

/** Compact JSON payload for the browser status pill (GET /wave/status). */
function renderBrief(state: State, config: Required<Config>): Record<string, unknown> {
  const now = Date.now()
  const period: StatusReport['period'] =
    state.override === 'force-pause' ? 'force-pause' : state.override === 'force-run' ? 'force-run' : periodLabel(now, state.schedule)
  const next = nextTransition(now, state.schedule)
  return {
    enabled: config.enabled,
    period,
    timezone: config.timezone,
    localTime: formatLocalTime(now, config.timezone),
    windows: config.peakWindows.map((window) => `${window.start}-${window.end}`),
    override: state.override,
    parked: state.paused.size,
    nextTransition: next === null ? null : formatLocalTime(next, config.timezone),
  }
}

function renderStatusText(ctx: Context, state: State, config: Required<Config>): string {
  const status = renderStatus(ctx, state, config)
  const periodText =
    status.period === 'peak' ? '高峰时段（将自动暂停，避免双倍价格调用）'
    : status.period === 'off-peak' ? '空闲时段（价格减半，正常执行）'
    : status.period === 'force-pause' ? '强制暂停（人工干预，忽略时段）'
    : '强制运行（人工干预，忽略时段）'
  const lines = [
    'dsh-wave-cheaper 高峰时段调度',
    `开关: ${status.enabled ? '启用' : '停用'}`,
    `当前: ${periodText}`,
    `时区: ${status.timezone}（本地时间 ${status.localTime}）`,
    `高峰窗口: ${status.peakWindows.join(', ') || '（无）'}`,
    `手动覆盖: ${describeOverride(status.override)}`,
    `下次时段切换: ${status.nextTransition ?? '（无）'}`,
    `手动覆盖: ${describeOverride(status.override)}`,
    `已暂停 agent: ${status.parkedAgents.length > 0 ? status.parkedAgents.join(', ') : '无'}`,
    `统计: 暂停 ${status.stats.pauses} 次 / 自动恢复 ${status.stats.autoResumes} 次 / 手动暂停 ${status.stats.manualPauses} 次 / 手动恢复 ${status.stats.manualResumes} 次 / 累计暂停约 ${status.stats.totalPausedMinutes} 分钟`,
    '提示: 空闲时段价格为高峰时段的一半（https://api-docs.deepseek.com/zh-cn/quick_start/pricing/）',
  ]
  return lines.join('\n')
}

/** Whether the calling turn contains a direct human user message on a root agent. */
function hasDirectHumanInput(ctx: Context, agent: Agent): boolean {
  if (!ctx.agents.roots().includes(agent)) return false
  const events = agent.session.events
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const boundary = events[index]
    if (boundary !== undefined && boundary.type === 'turn/end') return false
    if (boundary !== undefined && boundary.type === 'turn/start') {
      for (const event of events.slice(index + 1)) {
        if (event.type === 'user/message' && event.data.source.kind === 'user') return true
      }
      return false
    }
  }
  return false
}

/** Manual controls require a direct human turn; the model cannot self-pause. */
function requireDirectHuman(ctx: Context, agent: Agent): void {
  if (hasDirectHumanInput(ctx, agent)) return
  throw new HarnessError('wave pause/resume requires a direct human turn on a top-level agent', 'WAVE_TOOL_AUTHORITY_REQUIRED')
}

/** Canonical tool value for the three wave tools. */
interface WaveToolValue {
  ok: boolean
  message: string
}

/** One canonical tool output declaration for the three wave tools. */
const WAVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    message: { type: 'string', required: true },
  },
} as const satisfies ObjectValueSchemaSpec

const WAVE_OUTPUT = {
  schema: WAVE_SCHEMA,
  render: (_args: unknown, value: WaveToolValue): ContentBlock[] => [{ type: 'text', text: JSON.stringify(value) }],
}

function waveToolResult(ctx: Context, state: State, config: Required<Config>): WaveToolValue {
  return { ok: true, message: renderStatusText(ctx, state, config) }
}

export function apply(ctx: Context, rawConfig: Config): void {
  const config = resolveConfig(rawConfig)
  const schedule = buildSchedule(config.timezone, config.peakWindows)
  const state: State = {
    schedule,
    override: loadOverride(join(dshHomePath(), STATE_SUBDIR, 'state.json')),
    paused: new Map(),
    timer: null,
    heartbeat: null,
    stats: {
      pauses: 0,
      autoResumes: 0,
      manualPauses: 0,
      manualResumes: 0,
      totalPausedMs: 0,
      lastPauseAt: null,
    },
    stateFile: join(dshHomePath(), STATE_SUBDIR, 'state.json'),
    wakeMessage: config.wakeMessage,
    disposed: false,
  }

  ctx.logger.info(
    `dsh-wave-cheaper: loaded (enabled=${config.enabled}, timezone=${config.timezone}, windows=${config.peakWindows.map((w) => `${w.start}-${w.end}`).join(', ')}), override=${state.override}`,
  )

  // ── the gate ──────────────────────────────────────────────────────────────
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (signal.aborted || decision.kind !== 'enter') return decision
    if (!config.enabled || !gateApplies(state, Date.now())) return decision
    const carriedGoal = parkClaimed(ctx, agent, messages)
    // Track the agent either way so the off-peak boundary wakes it.
    pauseAgent(ctx, state, agent)
    if (carriedGoal) {
      // Park the goal round's own message back in next-turn and close the step
      // as an empty enter: dsh-goal-round-driver blocks the goal when it
      // observes a rejection of a goal-round step, but defers cleanly when the
      // message simply stays queued.
      return { kind: 'enter', messages: [] }
    }
    return { kind: 'reject' }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    state.paused.delete(agent.id)
  })

  // ── timers: boundary wake + slow heartbeat ────────────────────────────────
  ctx.effect(() => {
    const heartbeat = setInterval(() => {
      if (config.enabled) reconcile(ctx, state)
    }, config.checkIntervalSeconds * 1000)
    state.heartbeat = heartbeat
    return () => {
      state.disposed = true
      clearTimer(state)
      clearInterval(heartbeat)
      state.heartbeat = null
      state.paused.clear()
    }
  }, 'dsh-wave-cheaper: timers and gate lifetime')

  // ── browser status endpoint (web profile only) ────────────────────────────
  // Same-origin JSON readout for the client-side pill: compact, live
  // wall-clock state with no session-log pollution. Absent in headless.
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    ctx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: '/wave/status',
          handler: (_req, res) => {
            const body = JSON.stringify(renderBrief(state, config))
            res.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            })
            res.end(body)
          },
        }),
      'dsh-wave-cheaper: /wave/status route',
    )
  }

  // ── human command: /wave [status|pause|resume|auto] ───────────────────────
  ctx.commands.register({
    name: COMMAND_NAME,
    description: '高峰时段成本门控：查看状态 / 强制暂停 / 强制运行 / 恢复自动',
    input: { hint: '[status|pause|resume|auto]' },
    handler: (invocation): CommandResult => {
      const action = invocation.rawInput.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
      if (!config.enabled && action !== '' && action !== 'status') {
        return { kind: 'error', text: 'dsh-wave-cheaper 已停用（enabled: false），手动控制不可用。' }
      }
      switch (action) {
        case '':
        case 'status':
          return { kind: 'success', text: renderStatusText(ctx, state, config) }
        case 'pause':
          return { kind: 'success', text: setOverride(ctx, state, 'force-pause') }
        case 'resume':
          return { kind: 'success', text: setOverride(ctx, state, 'force-run') }
        case 'auto':
          return { kind: 'success', text: setOverride(ctx, state, 'auto') }
        default:
          return { kind: 'error', text: `未知 /wave 子命令 "${action}"；用法：/wave [status|pause|resume|auto]` }
      }
    },
  })

  // ── model tools (pause/resume require a direct human turn) ────────────────
  ctx.tools.register(
    defineTool({
      name: 'wave_status',
      description: '查看高峰时段调度器状态：当前时段、高峰窗口、时区、手动覆盖与统计。',
      parameters: {},
      output: WAVE_OUTPUT,
      execute(_args, exec) {
        const agent = exec.agent
        if (agent === undefined) return Promise.resolve({ ok: false, message: 'wave_status requires a calling agent' })
        return Promise.resolve(waveToolResult(ctx, state, config))
      },
      presentCall: () => ({ card: 'generic', title: '查看高峰时段调度状态', kind: 'read' }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'wave_pause',
      description:
        '强制暂停所有 agent 的 LLM 调用（忽略高峰/空闲时段），直到用户手动恢复。仅当用户在当前轮次直接提出要求时可用。',
      parameters: {},
      output: WAVE_OUTPUT,
      execute(_args, exec) {
        const agent = exec.agent
        if (agent === undefined) return Promise.resolve({ ok: false, message: 'wave_pause requires a calling agent' })
        requireDirectHuman(ctx, agent)
        if (!config.enabled) return Promise.resolve({ ok: false, message: 'dsh-wave-cheaper 已停用（enabled: false）。' })
        return Promise.resolve({ ok: true, message: setOverride(ctx, state, 'force-pause') })
      },
      presentCall: () => ({ card: 'generic', title: '强制暂停（人工干预）', kind: 'other' }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'wave_resume',
      description:
        '强制恢复所有 agent 的 LLM 调用（忽略高峰时段），或退出强制暂停回到自动/空闲执行。仅当用户在当前轮次直接提出要求时可用。',
      parameters: {},
      output: WAVE_OUTPUT,
      execute(_args, exec) {
        const agent = exec.agent
        if (agent === undefined) return Promise.resolve({ ok: false, message: 'wave_resume requires a calling agent' })
        requireDirectHuman(ctx, agent)
        if (!config.enabled) return Promise.resolve({ ok: false, message: 'dsh-wave-cheaper 已停用（enabled: false）。' })
        return Promise.resolve({ ok: true, message: setOverride(ctx, state, 'force-run') })
      },
      presentCall: () => ({ card: 'generic', title: '强制恢复（人工干预）', kind: 'other' }),
    }),
  )
}
