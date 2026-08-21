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
    start: string;
    /** Exclusive end, "HH:mm" in the configured time zone. */
    end: string;
}
/** One validated window normalized to minutes of day. */
export interface NormalizedWindow {
    /** 0..1439 inclusive start minute. */
    startMin: number;
    /** 0..1439 exclusive end minute; when <= startMin the window wraps across midnight. */
    endMin: number;
}
export interface Schedule {
    timezone: string;
    windows: NormalizedWindow[];
}
/** Wall-clock parts of an instant in one IANA zone. */
export interface LocalParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}
/** Parse "HH:mm" into minutes of day, throwing on malformed input. */
export declare function parseClock(value: string): number;
/** Validate an IANA time zone name, throwing a RangeError for unknown zones. */
export declare function assertTimeZone(timezone: string): void;
/** Parse and validate a list of peak windows into normalized minutes of day. */
export declare function normalizeWindows(peakWindows: PeakWindow[]): NormalizedWindow[];
/** Build a validated, ready-to-query schedule. */
export declare function buildSchedule(timezone: string, peakWindows: PeakWindow[]): Schedule;
/** Read the wall-clock parts of an instant in one IANA zone. */
export declare function localParts(epochMs: number, timeZone: string): LocalParts;
/** Minutes of the local day for an instant. */
export declare function minutesOfDay(epochMs: number, timeZone: string): number;
/**
 * Convert wall-clock calendar fields in a zone to an epoch instant.
 * Uses the classic offset fixpoint so DST transitions resolve to the real
 * instant (the repeated hour picks the earlier occurrence, matching the
 * schedule package's convention).
 */
export declare function epochFromWallClock(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number;
/** Whether one instant falls inside any peak window. */
export declare function isPeakTime(epochMs: number, schedule: Schedule): boolean;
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
export declare function nextTransition(epochMs: number, schedule: Schedule): number | null;
/** Describe the current period as a stable machine-readable label. */
export declare function periodLabel(epochMs: number, schedule: Schedule): "peak" | "off-peak";
/** Format an instant as "YYYY-MM-DD HH:mm" in the zone, for status display. */
export declare function formatLocalTime(epochMs: number, timeZone: string): string;
