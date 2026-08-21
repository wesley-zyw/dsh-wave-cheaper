import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSchedule,
  epochFromWallClock,
  formatLocalTime,
  isPeakTime,
  localParts,
  nextTransition,
  parseClock,
  periodLabel,
} from '../lib/schedule.js'

/** Default DeepSeek discount windows in Beijing time. */
const defaultSchedule = buildSchedule('Asia/Shanghai', [
  { start: '09:00', end: '12:00' },
  { start: '14:00', end: '18:00' },
])

test('parseClock accepts and rejects clock strings', () => {
  assert.equal(parseClock('09:00'), 540)
  assert.equal(parseClock('00:00'), 0)
  assert.equal(parseClock('23:59'), 1439)
  assert.throws(() => parseClock('24:00'))
  assert.throws(() => parseClock('9:00'))
  assert.throws(() => parseClock('09:60'))
  assert.throws(() => parseClock('abcd'))
})

test('buildSchedule validates timezone, windows, and emptiness', () => {
  assert.throws(() => buildSchedule('Not/AZone', []))
  assert.throws(() => buildSchedule('Asia/Shanghai', []))
  assert.throws(() => buildSchedule('Asia/Shanghai', [{ start: '09:00', end: '09:00' }]))
  assert.throws(() => buildSchedule('Asia/Shanghai', [{ start: '09:00', end: '12:00' }, { start: 'bad' }]))
})

test('isPeakTime with the default Beijing windows', () => {
  const at = (utcIso) => Date.parse(utcIso)
  // 08:30 CST — off-peak
  assert.equal(isPeakTime(at('2026-08-21T00:30:00Z'), defaultSchedule), false)
  // 09:00 CST — peak starts (inclusive)
  assert.equal(isPeakTime(at('2026-08-21T01:00:00Z'), defaultSchedule), true)
  // 11:59:59 CST — peak
  assert.equal(isPeakTime(at('2026-08-21T03:59:59Z'), defaultSchedule), true)
  // 12:00 CST — peak ends (exclusive)
  assert.equal(isPeakTime(at('2026-08-21T04:00:00Z'), defaultSchedule), false)
  // 13:59 CST — off-peak
  assert.equal(isPeakTime(at('2026-08-21T05:59:00Z'), defaultSchedule), false)
  // 14:00 CST — second window starts
  assert.equal(isPeakTime(at('2026-08-21T06:00:00Z'), defaultSchedule), true)
  // 17:59:59 CST — peak
  assert.equal(isPeakTime(at('2026-08-21T09:59:59Z'), defaultSchedule), true)
  // 18:00 CST — off-peak again
  assert.equal(isPeakTime(at('2026-08-21T10:00:00Z'), defaultSchedule), false)
  // 23:00 CST — off-peak
  assert.equal(isPeakTime(at('2026-08-21T15:00:00Z'), defaultSchedule), false)
})

test('nextTransition walks the default schedule', () => {
  const from = (utcIso) => Date.parse(utcIso)
  // 08:00 CST off-peak -> 09:00 CST (01:00Z)
  assert.equal(nextTransition(from('2026-08-21T00:00:00Z'), defaultSchedule), from('2026-08-21T01:00:00Z'))
  // 09:30 CST peak -> 12:00 CST (04:00Z)
  assert.equal(nextTransition(from('2026-08-21T01:30:00Z'), defaultSchedule), from('2026-08-21T04:00:00Z'))
  // 12:30 CST off-peak -> 14:00 CST (06:00Z)
  assert.equal(nextTransition(from('2026-08-21T04:30:00Z'), defaultSchedule), from('2026-08-21T06:00:00Z'))
  // 18:30 CST off-peak -> next day 09:00 CST
  assert.equal(nextTransition(from('2026-08-21T10:30:00Z'), defaultSchedule), from('2026-08-22T01:00:00Z'))
  // exactly at a boundary: the transition must be the NEXT one, strictly after
  assert.equal(nextTransition(from('2026-08-21T01:00:00Z'), defaultSchedule), from('2026-08-21T04:00:00Z'))
})

test('wrap windows (22:00 -> 02:00) cross midnight', () => {
  const schedule = buildSchedule('Asia/Shanghai', [{ start: '22:00', end: '02:00' }])
  const at = (utcIso) => Date.parse(utcIso)
  // 20:00 CST — off-peak
  assert.equal(isPeakTime(at('2026-08-21T12:00:00Z'), schedule), false)
  // 22:30 CST — peak
  assert.equal(isPeakTime(at('2026-08-21T14:30:00Z'), schedule), true)
  // 01:00 CST (Aug 22) — peak
  assert.equal(isPeakTime(at('2026-08-21T17:00:00Z'), schedule), true)
  // 02:00 CST (Aug 22) — off-peak (end exclusive)
  assert.equal(isPeakTime(at('2026-08-21T18:00:00Z'), schedule), false)
  // transitions
  assert.equal(nextTransition(at('2026-08-21T12:00:00Z'), schedule), at('2026-08-21T14:00:00Z'))
  assert.equal(nextTransition(at('2026-08-21T14:30:00Z'), schedule), at('2026-08-21T18:00:00Z'))
  assert.equal(nextTransition(at('2026-08-21T19:00:00Z'), schedule), at('2026-08-21T14:00:00Z') + 86400000)
})

test('every transition boundary actually flips the period', () => {
  const zones = ['Asia/Shanghai', 'America/New_York', 'Europe/Berlin', 'UTC']
  const windows = [
    [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }],
    [{ start: '22:00', end: '02:00' }],
    [{ start: '00:00', end: '08:30' }],
  ]
  for (const zone of zones) {
    for (const config of windows) {
      const schedule = buildSchedule(zone, config)
      // Sample one instant per hour across a week: boundary must flip the label.
      let previous = null
      let previousLabel = null
      for (let offset = 0; offset < 7 * 24; offset += 1) {
        const instant = Date.UTC(2026, 6, 20, offset % 24, 30, 0, 0) + Math.floor(offset / 24) * 86400000
        const label = periodLabel(instant, schedule)
        if (previousLabel !== null && label !== previousLabel) {
          const transition = nextTransition(previous, schedule)
          assert.ok(transition !== null)
          assert.ok(transition > previous && transition <= instant)
          assert.equal(periodLabel(transition - 1, schedule), previousLabel)
          assert.equal(periodLabel(transition, schedule), label)
        }
        previous = instant
        previousLabel = label
      }
    }
  }
})

test('wall-clock conversion round-trips through local parts', () => {
  const zones = ['Asia/Shanghai', 'America/New_York', 'Europe/Berlin', 'Pacific/Auckland']
  for (const zone of zones) {
    const epoch = epochFromWallClock(2026, 8, 21, 9, 30, zone)
    const parts = localParts(epoch, zone)
    assert.equal(parts.year, 2026)
    assert.equal(parts.month, 8)
    assert.equal(parts.day, 21)
    assert.equal(parts.hour, 9)
    assert.equal(parts.minute, 30)
  }
})

test('formatLocalTime renders the zone-local wall clock', () => {
  const epoch = Date.parse('2026-08-21T01:05:00Z')
  assert.equal(formatLocalTime(epoch, 'Asia/Shanghai'), '2026-08-21 09:05')
  assert.equal(formatLocalTime(epoch, 'UTC'), '2026-08-21 01:05')
})

test('DST transition day still yields a real boundary', () => {
  // US DST starts 2026-03-08 02:00 EST -> EDT. 09:00 exists both sides.
  const schedule = buildSchedule('America/New_York', [{ start: '09:00', end: '12:00' }])
  const before = Date.parse('2026-03-08T12:00:00Z') // 07:00 EST
  const transition = nextTransition(before, schedule)
  assert.ok(transition !== null)
  assert.equal(periodLabel(before, schedule), 'off-peak')
  assert.equal(periodLabel(transition, schedule), 'peak')
  // 09:00 EDT on Mar 8 == 13:00Z; 09:00 EST on Mar 7 == 14:00Z.
  assert.equal(transition, Date.parse('2026-03-08T13:00:00Z'))
})
