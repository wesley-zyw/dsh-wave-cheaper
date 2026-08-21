/**
 * Pure wall-clock schedule logic for the peak/off-peak gate.
 *
 * Everything here is deterministic and side-effect free so it can be unit
 * tested without a harness runtime. Windows are expressed in minutes of the
 * local day in an IANA time zone; wrap-around windows (end <= start, e.g.
 * 22:00 -> 02:00) are supported and mean "peak across midnight".
 *
 * @module dsh-wave-cheaper/schedule
 */

export interface PeakWindow {
  /** Inclusive start, "HH:mm" in the configured time zone. */
  start: string
  /** Exclusive end, "HH:mm" in the configured time zone. */
  end: string
}

/** One validated window normalized to minutes of day. */
export interface NormalizedWindow {
  /** 0..1439 inclusive start minute. */
  startMin: number
  /** 0..1439 exclusive end minute; when <= startMin the window wraps across midnight. */
  endMin: number
}

export interface Schedule {
  timezone: string
  windows: NormalizedWindow[]
}

/** Wall-clock parts of an instant in one IANA zone. */
export interface LocalParts {
  year: number
  month: number // 1..12
  day: number
  hour: number // 0..23
  minute: number // 0..59
  second: number // 0..59
}

const CLOCK = /^(\d{2}):(\d{2})$/

/** Parse "HH:mm" into minutes of day, throwing on malformed input. */
export function parseClock(value: string): number {
  const match = CLOCK.exec(value)
  if (match === null) throw new Error(`invalid clock time ${JSON.stringify(value)}: expected "HH:mm"`)
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) throw new Error(`invalid clock time ${JSON.stringify(value)}: out of range`)
  return hour * 60 + minute
}

/** Validate an IANA time zone name, throwing a RangeError for unknown zones. */
export function assertTimeZone(timezone: string): void {
  try {
    // Throws RangeError for invalid zone identifiers.
    new Intl.DateTimeFormat("en-US", { timeZone: timezone })
  } catch (error) {
    throw new Error(`invalid IANA time zone ${JSON.stringify(timezone)}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Parse and validate a list of peak windows into normalized minutes of day. */
export function normalizeWindows(peakWindows: PeakWindow[]): NormalizedWindow[] {
  if (!Array.isArray(peakWindows) || peakWindows.length === 0) {
    throw new Error("peakWindows must list at least one window")
  }
  return peakWindows.map((window, index) => {
    if (window === null || typeof window !== "object") throw new Error(`peakWindows[${index}] must be an object`)
    const startMin = parseClock(window.start)
    const endMin = parseClock(window.end)
    if (startMin === endMin) throw new Error(`peakWindows[${index}] start and end must differ`)
    return { startMin, endMin }
  })
}

/** Build a validated, ready-to-query schedule. */
export function buildSchedule(timezone: string, peakWindows: PeakWindow[]): Schedule {
  assertTimeZone(timezone)
  return { timezone, windows: normalizeWindows(peakWindows) }
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
    formatterCache.set(timeZone, formatter)
  }
  return formatter
}

/** Read the wall-clock parts of an instant in one IANA zone. */
export function localParts(epochMs: number, timeZone: string): LocalParts {
  const pieces = partsFormatter(timeZone).formatToParts(new Date(epochMs))
  const values: Record<string, number> = {}
  for (const piece of pieces) {
    if (piece.type !== "literal") values[piece.type] = Number(piece.value)
  }
  const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = values
  return { year, month, day, hour, minute, second }
}

/** Minutes of the local day for an instant. */
export function minutesOfDay(epochMs: number, timeZone: string): number {
  const parts = localParts(epochMs, timeZone)
  return parts.hour * 60 + parts.minute
}

/**
 * Convert wall-clock calendar fields in a zone to an epoch instant.
 * Uses the classic offset fixpoint so DST transitions resolve to the real
 * instant (the repeated hour picks the earlier occurrence, matching the
 * schedule package's convention).
 */
export function epochFromWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let candidate = naive
  for (let index = 0; index < 3; index += 1) {
    const probe = localParts(candidate, timeZone)
    const probeAsUtc = Date.UTC(probe.year, probe.month - 1, probe.day, probe.hour, probe.minute, probe.second, 0)
    const adjusted = naive - (probeAsUtc - candidate)
    if (adjusted === candidate) break
    candidate = adjusted
  }
  return candidate
}

/** Whether one instant falls inside any peak window. */
export function isPeakTime(epochMs: number, schedule: Schedule): boolean {
  const minute = minutesOfDay(epochMs, schedule.timezone)
  for (const window of schedule.windows) {
    if (window.endMin > window.startMin) {
      if (minute >= window.startMin && minute < window.endMin) return true
    } else {
      // Wrap window: peak from startMin to midnight and again from midnight to endMin.
      if (minute >= window.startMin || minute < window.endMin) return true
    }
  }
  return false
}

/** Calendar date (y/m/d) of an instant in the zone. */
function localDate(epochMs: number, timeZone: string): { year: number; month: number; day: number } {
  const parts = localParts(epochMs, timeZone)
  return { year: parts.year, month: parts.month, day: parts.day }
}

/** Advance a calendar date by `days` (UTC arithmetic on the wall calendar). */
function addDays(date: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days, 12, 0, 0, 0))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

/** One boundary instant of one window on one calendar day. */
function windowBoundary(date: { year: number; month: number; day: number }, minute: number, timeZone: string): number {
  return epochFromWallClock(date.year, date.month, date.day, Math.floor(minute / 60), minute % 60, timeZone)
}

/**
 * The next instant at which the peak/off-peak period flips, strictly after
 * `epochMs`, or `null` when the schedule defines no future boundary.
 *
 * For every window and every day in a short horizon we collect its two
 * boundary instants. For a wrap window the `end(day)` instant closes the
 * pre-midnight tail that started the previous day, so generating `end(day)`
 * (rather than `end(day+1)`) is what makes a boundary inside the current day
 * visible from a time that is already inside the wrap.
 */
export function nextTransition(epochMs: number, schedule: Schedule): number | null {
  const today = localDate(epochMs, schedule.timezone)
  const horizon: Array<{ year: number; month: number; day: number }> = [addDays(today, -1), today, addDays(today, 1), addDays(today, 2)]
  let best: number | null = null
  for (const window of schedule.windows) {
    for (const day of horizon) {
      const candidates = [
        windowBoundary(day, window.startMin, schedule.timezone),
        windowBoundary(day, window.endMin, schedule.timezone),
      ]
      for (const candidate of candidates) {
        if (candidate > epochMs && (best === null || candidate < best)) best = candidate
      }
    }
  }
  return best
}

/** Describe the current period as a stable machine-readable label. */
export function periodLabel(epochMs: number, schedule: Schedule): "peak" | "off-peak" {
  return isPeakTime(epochMs, schedule) ? "peak" : "off-peak"
}

/** Format an instant as "YYYY-MM-DD HH:mm" in the zone, for status display. */
export function formatLocalTime(epochMs: number, timeZone: string): string {
  const parts = localParts(epochMs, timeZone)
  const pad = (value: number): string => String(value).padStart(2, "0")
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`
}
