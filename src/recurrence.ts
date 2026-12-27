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
/** The years a calendar names, with room for a time zone. Outside them a date cannot be written the way events write it. */
const FIRST = Date.UTC(1000, 0, 2)
const LAST = Date.UTC(9999, 11, 30)
/**
 * How many dates the library may try for one event. Its own limit, a million, takes half a minute on a short rule that
 * never matches. A rule with a COUNT is walked from its start, which the library also stops after 10,000 steps: a daily
 * event of 27 years.
 */
const TRIES = 20_000

/**
 * Each time the event happens within the range, in order. A time that began before the range and has not ended is
 * included. An event without a rule happens once. A rule that cannot be read, or that takes more work than any
 * calendar's, counts as no rule, so the event still shows at its start.
 */
export function occurrences(event: Timed, range: Range): Occurrence[] {
  const start = moment(event.start)
  if (start === undefined) return []
  const viewer = range.timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
  const zone = zoneOf(event, start, viewer)
  const within = { from: clamped(range.from), to: clamped(range.to) }
  return event.allDay === true ? wholeDays(event, zone, { from: wall(within.from, viewer), to: wall(within.to, viewer) }) : times(event, start, zone, within)
}

interface Span { from: number, to: number }

function times(event: Timed, start: number, zone: string, { from, to }: Span): Occurrence[] {
  const end = moment(event.end)
  const length = end !== undefined && end > start ? end - start : 0
  const skipped = new Set((event.exceptions ?? []).map(value => Date.parse(value)))
  return starts(event, rule => withUntil(rule, zone), start, zone, { from: from - length - DAY, to })
    .filter(at => at < to && (at + length > from || at >= from) && !skipped.has(at))
    .map(at => ({ start: written(at, zone), ...(end === undefined ? {} : { end: written(at + length, zone) }) }))
}

/**
 * An all-day event is counted on the calendar, where every day is as long as the next and none starts late. Only what
 * comes out is a moment: where the clocks change at midnight, a day starts at one o'clock.
 */
function wholeDays(event: Timed, zone: string, { from, to }: Span): Occurrence[] {
  const start = dayOf(event.start, zone)
  const end = moment(event.end)
  const days = end === undefined ? 1 : Math.max(1, Math.round((shownDay(event.end!, zone) - start) / DAY))
  const skipped = new Set((event.exceptions ?? []).filter(value => moment(value) !== undefined).map(value => dayOf(value, zone)))
  const found = starts(event, rule => withLastDay(rule, zone), start, 'UTC', { from: from - days * DAY - DAY, to })
  return [...new Set(found.map(floorDay))]
    .filter(day => day < to && day + days * DAY > from && !skipped.has(day))
    .map(day => ({ start: written(instant(day, zone), zone), ...(end === undefined ? {} : { end: written(instant(day + days * DAY, zone), zone) }) }))
}

/** The starts the rule gives, counted on the clocks of the time zone, once `adapted` wrote it as the library reads it. */
function starts(event: Timed, adapted: (rule: string) => string, start: number, zone: string, { from, to }: Span): number[] {
  const rule = event.recurrence?.trim().replace(/^RRULE:/iu, '')
  if (!rule || !isReadable(rule)) return [start]
  try {
    const rruleString = `DTSTART;TZID=${zone.replace(OFFSET, '$1$2$3')}:${compact(wall(start, zone))}\nRRULE:${adapted(rule)}`
    // The first start counts even when the rule names other days, as in most calendar apps; the library may list it twice.
    const found = new RRuleTemporal({ rruleString, includeDtstart: true, maxCandidateEvaluations: TRIES }).between(new Date(from), new Date(to), true)
    return [...new Set(found.map(at => at.epochMilliseconds))]
  }
  catch {
    return [start]
  }
}

/**
 * Rules come from files anyone can write, so what makes a small rule a lot of work is refused: many times a day,
 * calendars other than ours (RSCALE), and the parts RFC 5545 (3.3.10) does not allow with the rule's frequency.
 */
function isReadable(rule: string): boolean {
  if (/[\r\n]/u.test(rule) || rule.length > 1000 || /(?:^|;)(?:RSCALE|SKIP)=/iu.test(rule)) return false
  const perDay = [...rule.matchAll(/BY(?:HOUR|MINUTE|SECOND)=([^;]*)/giu)].reduce((times, [, list]) => times * list!.split(',').length, 1)
  const every = /(?:^|;)FREQ=([A-Z]+)/iu.exec(rule)?.[1]?.toUpperCase() ?? ''
  const has = (part: string) => new RegExp(`(?:^|;)${part}=`, 'iu').test(rule)
  const forbidden = (has('BYWEEKNO') && every !== 'YEARLY')
    || (has('BYYEARDAY') && ['DAILY', 'WEEKLY', 'MONTHLY'].includes(every))
    || (has('BYMONTHDAY') && every === 'WEEKLY')
  return perDay <= 24 && !forbidden
}

const UNTIL = /UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)/iu

/** The rule with its last moment in UTC, as the library reads it. Files also hold a local time, without the Z. */
function withUntil(rule: string, zone: string): string {
  return rule.replace(UNTIL, (found, y: string, m: string, d: string, h: string, min: string, s: string, utc: string) =>
    utc ? found : `UNTIL=${compact(instant(Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}Z`), zone))}Z`)
}

/**
 * The rule of an all-day event, with a day as its last moment and without hours, which mean nothing there. Files end
 * such a rule at the first or last second of a day in UTC, by which they mean that day in any time zone.
 */
function withLastDay(rule: string, zone: string): string {
  return rule
    .replace(/(?:^|;)BY(?:HOUR|MINUTE|SECOND)=[^;]*/giu, '')
    .replace(UNTIL, (_, y: string, m: string, d: string, h: string, min: string, s: string, utc: string) => {
      const at = Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}Z`)
      const day = utc && !['000000', '235959'].includes(h + min + s) ? wall(at, zone) : at
      return `UNTIL=${compact(day).slice(0, 8)}`
    })
}

/** A moment as an .ics file writes it, `20270112T170000`. */
function compact(at: number): string {
  return new Date(at).toISOString().replace(/[-:]|(?:\.\d+Z$)/gu, '')
}

/** The moment a text names, unless it names none or one outside the years a calendar shows. */
function moment(value: string | undefined): number | undefined {
  const at = Date.parse(value ?? '')
  return at >= FIRST && at <= LAST ? at : undefined
}

function clamped(at: Date): number {
  return Math.min(LAST, Math.max(FIRST, at.getTime()))
}

function floorDay(shown: number): number {
  return Math.floor(shown / DAY) * DAY
}

/** What the clocks show at a moment of an all-day event. Midnight in UTC is the day it names, as in many files. */
function shownDay(value: string, zone: string): number {
  const at = Date.parse(value)
  return /(?:T00:00(?::00(?:\.0+)?)?Z|^\d{4}-\d{2}-\d{2})$/u.test(value) ? at : wall(at, zone)
}

function dayOf(value: string, zone: string): number {
  return floorDay(shownDay(value, zone))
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

/**
 * The moment the clocks of a time zone show this: the first of the two when they are set back, and as much later as
 * they skip when they are set forward over it.
 */
function instant(shown: number, zone: string): number {
  const before = shown - offsetAt(shown - DAY, zone)
  const after = shown - offsetAt(shown + DAY, zone)
  return wall(before, zone) !== shown && wall(after, zone) === shown ? after : before
}

function written(at: number, zone: string): string {
  const offset = Math.round(offsetAt(at, zone) / 60_000)
  const two = (n: number) => String(n).padStart(2, '0')
  const ahead = Math.abs(offset)
  return `${new Date(wall(at, zone)).toISOString().replace(/(?:\.000)?Z$/u, '')}${offset < 0 ? '-' : '+'}${two(Math.floor(ahead / 60))}:${two(ahead % 60)}`
}
