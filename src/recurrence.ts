// When a repeating event happens. An event keeps its repeat rule as text, the value of an RRULE in an .ics file
// (RFC 5545), and every app that shows it turns the rule into dates here, so they all show it on the same days.
import { RRuleTemporal } from 'rrule-temporal'

/** What says when an event happens: the fields of the `calendar` package's `Event` that `occurrences` reads. */
export interface Timed {
  start: string
  end?: string
  /** The value of an RRULE, such as `FREQ=WEEKLY;BYDAY=TU`. */
  recurrence?: string
  /** The IANA name of the time zone the event is planned in. A repeating event keeps its hour there. */
  timeZone?: string
  allDay?: boolean
  /** The start of each time that is skipped. */
  exceptions?: string[]
}

export interface Range {
  from: Date
  /** The end of the range, which is not in it. */
  to: Date
  /**
   * The time zone of the person who looks, by its IANA name. The device's, when left out; a server names it. An
   * all-day event falls on the same day in every time zone, so this says which days the range holds.
   */
  timeZone?: string
}

/** One time an event happens. Both ends are written with the offset of the event's time zone on that day. */
export interface Occurrence {
  start: string
  end?: string
}

const DAY = 24 * 60 * 60 * 1000
const OFFSET = /([+-])(\d{2}):(\d{2})$/u

/**
 * Each time the event happens within the range, in order. A time that began before the range and has not ended is
 * included. An event without a rule happens once. A rule that cannot be read, or that names more times than any
 * calendar shows, counts as no rule, so the event still shows at its start.
 */
export function occurrences(event: Timed, range: Range): Occurrence[] {
  const start = Date.parse(event.start)
  if (Number.isNaN(start)) return []
  const viewer = range.timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
  const zone = zoneOf(event, start, viewer)
  const allDay = event.allDay === true
  // An all-day event takes days, not hours: the range is read as the same days in the event's time zone.
  const edge = (at: Date) => allDay ? instant(wall(at.getTime(), viewer), zone) : at.getTime()
  const from = edge(range.from)
  const to = edge(range.to)
  const ends = event.end === undefined ? Number.NaN : Date.parse(event.end)
  const length = ends > start ? ends - start : allDay ? DAY : 0
  const days = Math.max(1, Math.round((wall(start + length, zone) - wall(start, zone)) / DAY))
  // A day is 23 or 25 hours long when the clocks change, so whole days are counted on the calendar.
  const endOf = (at: number) => allDay ? instant(wall(at, zone) + days * DAY, zone) : at + length
  const same = (at: number) => allDay ? Math.floor(wall(at, zone) / DAY) : at
  const skipped = new Set((event.exceptions ?? []).map(value => same(Date.parse(value))))

  return starts(event, start, zone, from - length - DAY, to)
    .filter(at => at < to && (endOf(at) > from || at >= from) && !skipped.has(same(at)))
    .map(at => ({ start: written(at, zone), ...(event.end === undefined ? {} : { end: written(endOf(at), zone) }) }))
}

function starts(event: Timed, start: number, zone: string, from: number, to: number): number[] {
  const rule = event.recurrence?.trim().replace(/^RRULE:/iu, '')
  if (!rule || !isReadable(rule)) return [start]
  try {
    const rruleString = `DTSTART;TZID=${zone.replace(OFFSET, '$1$2$3')}:${compact(wall(start, zone))}\nRRULE:${withUntil(rule, event.allDay === true, zone)}`
    // The first start counts even when the rule names other days, as in most calendar apps; the library may list it twice.
    const found = new RRuleTemporal({ rruleString, includeDtstart: true }).between(new Date(from), new Date(to), true)
    return [...new Set(found.map(at => at.epochMilliseconds))]
  }
  catch {
    return [start]
  }
}

/** Rules come from files anyone can write. The library limits its steps; one line and 24 times a day keep each step small. */
function isReadable(rule: string): boolean {
  const perDay = [...rule.matchAll(/BY(?:HOUR|MINUTE|SECOND)=([^;]*)/giu)].reduce((times, [, list]) => times * list!.split(',').length, 1)
  return !/[\r\n]/u.test(rule) && rule.length <= 1000 && perDay <= 24
}

/**
 * The rule with its last moment written the one way the library reads it. Files also hold a local time, without the Z,
 * and end an all-day rule at midnight UTC, by which they mean that day in any time zone.
 */
function withUntil(rule: string, allDay: boolean, zone: string): string {
  return rule.replace(/UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)/iu, (found, y: string, m: string, d: string, h: string, min: string, s: string, utc: string) => {
    if (allDay && `${h}${min}${s}` === '000000') return `UNTIL=${y}${m}${d}`
    return utc ? found : `UNTIL=${compact(instant(Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}Z`), zone))}Z`
  })
}

/** A moment as an .ics file writes it, `20270112T170000`. */
function compact(at: number): string {
  return new Date(at).toISOString().replace(/[-:]|(?:\.\d+Z$)/gu, '')
}

/**
 * The time zone the event's rule counts in. An event that names none was written with an offset only: it is taken to be
 * in the time zone of the person who looks when that has the same offset at its start, and to keep the offset otherwise.
 */
function zoneOf(event: Timed, start: number, viewer: string): string {
  if (event.timeZone !== undefined && isZone(event.timeZone)) return event.timeZone
  const offset = event.start.endsWith('Z') ? '+00:00' : OFFSET.exec(event.start)?.[0]
  return offset === undefined || offsetAt(start, offset) === offsetAt(start, viewer) ? viewer : offset
}

function isZone(name: string): boolean {
  try {
    formatOf(name)
    return true
  }
  catch {
    return false
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()

function formatOf(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', era: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formats.set(zone, format)
  }
  return format
}

/** How far the clocks of a time zone are ahead of UTC at a moment, in milliseconds. */
function offsetAt(at: number, zone: string): number {
  const fixed = OFFSET.exec(zone)
  if (fixed) return (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3])) * 60_000
  const part = Object.fromEntries(formatOf(zone).formatToParts(at).map(({ type, value }) => [type, Number(value)]))
  const seconds = Math.floor(at / 1000) * 1000
  return Date.UTC(part['year']!, part['month']! - 1, part['day'], part['hour'], part['minute'], part['second']) - seconds
}

/** What the clocks of a time zone show at a moment, as the moment UTC shows the same. */
function wall(at: number, zone: string): number {
  return at + offsetAt(at, zone)
}

/** The moment the clocks of a time zone show this. */
function instant(shown: number, zone: string): number {
  const near = shown - offsetAt(shown, zone)
  return shown - offsetAt(near, zone)
}

function written(at: number, zone: string): string {
  const offset = Math.round(offsetAt(at, zone) / 60_000)
  const two = (n: number) => String(n).padStart(2, '0')
  const ahead = Math.abs(offset)
  return `${new Date(wall(at, zone)).toISOString().replace(/(?:\.000)?Z$/u, '')}${offset < 0 ? '-' : '+'}${two(Math.floor(ahead / 60))}:${two(ahead % 60)}`
}
