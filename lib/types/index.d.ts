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
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { type PeakWindow } from './schedule.js';
export declare const name = "wave-cheaper";
/** Services this plugin waits for before activating. */
export declare const inject: string[];
export interface Config {
    /** Master switch; false disables the gate, the timers, and the manual controls. */
    enabled: boolean;
    /** IANA time zone the peak windows are expressed in. */
    timezone: string;
    /** Half-open peak windows ("HH:mm", end exclusive; end <= start wraps midnight). */
    peakWindows: PeakWindow[];
    /** Message injected to an agent when the gate releases it automatically. */
    wakeMessage: string;
    /** Heartbeat interval in seconds; heals timers after sleep/clock jumps. */
    checkIntervalSeconds: number;
}
export declare const Config: Schema<Config>;
export declare function apply(ctx: Context, rawConfig: Config): void;
