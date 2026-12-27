import { describe, expect, it } from 'vitest'
import { occurrences } from '../src/recurrence.js'
import type { Timed } from '../src/recurrence.js'

const NEW_YORK = 'America/New_York'
const BRUSSELS = 'Europe/Brussels'
const between = (from: string, to: string, timeZone = BRUSSELS) => ({ from: new Date(from), to: new Date(to), timeZone })
const startsOf = (event: Timed, from: string, to: string, timeZone?: string) => occurrences(event, between(from, to, timeZone)).map(at => at.start)
const daysOf = (event: Timed, from: string, to: string, timeZone?: string) => startsOf(event, from, to, timeZone).map(start => start.slice(0, 10))

describe('the examples of RFC 5545, section 3.8.5.3', () => {
  // Each starts at 9:00 in New York. The days are those the RFC lists.
  const examples: [string, string, string, string][] = [
    ['daily for 10 occurrences', '1997-09-02', 'FREQ=DAILY;COUNT=10', '09-02 09-03 09-04 09-05 09-06 09-07 09-08 09-09 09-10 09-11'],
    ['every 10 days, 5 occurrences', '1997-09-02', 'FREQ=DAILY;INTERVAL=10;COUNT=5', '09-02 09-12 09-22 10-02 10-12'],
    ['weekly until 24 December', '1997-09-02', 'FREQ=WEEKLY;UNTIL=19971224T000000Z', '09-02 09-09 09-16 09-23 09-30 10-07 10-14 10-21 10-28 11-04 11-11 11-18 11-25 12-02 12-09 12-16 12-23'],
    ['weekly on Tuesday and Thursday for five weeks', '1997-09-02', 'FREQ=WEEKLY;UNTIL=19971007T000000Z;WKST=SU;BYDAY=TU,TH', '09-02 09-04 09-09 09-11 09-16 09-18 09-23 09-25 09-30 10-02'],
    ['every other week on Tuesday and Thursday, 8 occurrences', '1997-09-02', 'FREQ=WEEKLY;INTERVAL=2;COUNT=8;WKST=SU;BYDAY=TU,TH', '09-02 09-04 09-16 09-18 09-30 10-02 10-14 10-16'],
    ['monthly on the first Friday until 24 December', '1997-09-05', 'FREQ=MONTHLY;UNTIL=19971224T000000Z;BYDAY=1FR', '09-05 10-03 11-07 12-05'],
    ['every other month on the first and last Sunday', '1997-09-07', 'FREQ=MONTHLY;INTERVAL=2;COUNT=4;BYDAY=1SU,-1SU', '09-07 09-28 11-02 11-30'],
    ['monthly on the second-to-last Monday', '1997-09-22', 'FREQ=MONTHLY;COUNT=4;BYDAY=-2MO', '09-22 10-20 11-17 12-22'],
    ['monthly on the third-to-last day', '1997-09-28', 'FREQ=MONTHLY;BYMONTHDAY=-3', '09-28 10-29 11-28 12-29'],
    ['monthly on the first and last day', '1997-09-30', 'FREQ=MONTHLY;COUNT=7;BYMONTHDAY=1,-1', '09-30 10-01 10-31 11-01 11-30 12-01 12-31'],
    ['the third instance of Tuesday, Wednesday or Thursday', '1997-09-04', 'FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3', '09-04 10-07 11-06'],
    ['the second-to-last weekday', '1997-09-29', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2', '09-29 10-30 11-27 12-30'],
    ['the difference WKST=MO makes', '1997-08-05', 'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO', '08-05 08-10 08-19 08-24'],
    ['the difference WKST=SU makes', '1997-08-05', 'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU', '08-05 08-17 08-19 08-31'],
  ]
  it.each(examples)('%s', (_name, day, recurrence, days) => {
    const event = { start: `${day}T09:00:00-04:00`, recurrence, timeZone: NEW_YORK }
    expect(daysOf(event, '1997-01-01T00:00:00Z', '1998-01-01T05:00:00Z', NEW_YORK)).toEqual(days.split(' ').map(d => `1997-${d}`))
  })

  it.each([
    ['the 20th Monday of the year', '1997-05-19', 'FREQ=YEARLY;BYDAY=20MO', '1997-05-19 1998-05-18 1999-05-17'],
    ['Monday of week 20', '1997-05-12', 'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO', '1997-05-12 1998-05-11 1999-05-17'],
    ['every third year on the 1st, 100th and 200th day', '1997-01-01', 'FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200', '1997-01-01 1997-04-10 1997-07-19'],
  ])('%s', (_name, day, recurrence, days) => {
    const event = { start: `${day}T14:00:00Z`, recurrence, timeZone: NEW_YORK }
    expect(daysOf(event, '1997-01-01T05:00:00Z', '2000-01-01T05:00:00Z', NEW_YORK)).toEqual(days.split(' '))
  })
})

describe('a weekly lesson', () => {
  const lesson = { start: '2027-01-12T17:00:00+01:00', end: '2027-01-12T17:45:00+01:00', recurrence: 'FREQ=WEEKLY;BYDAY=TU', timeZone: BRUSSELS }

  it('keeps its hour when the clocks change', () => {
    expect(occurrences(lesson, between('2027-03-22T00:00:00+01:00', '2027-04-05T00:00:00+02:00'))).toEqual([
      { start: '2027-03-23T17:00:00+01:00', end: '2027-03-23T17:45:00+01:00' },
      { start: '2027-03-30T17:00:00+02:00', end: '2027-03-30T17:45:00+02:00' },
    ])
  })

  it('leaves out the times it is skipped, however their offset is written', () => {
    const skipped = { ...lesson, exceptions: ['2027-01-19T17:00:00+01:00', '2027-02-02T16:00:00Z'] }
    expect(daysOf(skipped, '2027-01-01T00:00:00Z', '2027-02-12T00:00:00Z')).toEqual(['2027-01-12', '2027-01-26', '2027-02-09'])
    expect(startsOf({ ...lesson, exceptions: [lesson.start] }, '2027-01-12T00:00:00Z', '2027-01-13T00:00:00Z')).toEqual([])
  })

  it('happens on the days of its own time zone for someone far away', () => {
    expect(startsOf(lesson, '2027-01-13T00:00:00+09:00', '2027-01-14T00:00:00+09:00', 'Asia/Tokyo')).toEqual(['2027-01-12T17:00:00+01:00'])
  })

  it.each(['20270126T170000', '20270126T160000Z', '20270126'])('has its last time when the rule ends at %s', until => {
    expect(daysOf({ ...lesson, recurrence: `FREQ=WEEKLY;UNTIL=${until}` }, '2027-01-01T00:00:00Z', '2027-03-01T00:00:00Z')).toEqual(['2027-01-12', '2027-01-19', '2027-01-26'])
  })

  it('counts a skipped time as one of COUNT', () => {
    expect(daysOf({ ...lesson, recurrence: 'FREQ=WEEKLY;COUNT=3', exceptions: ['2027-01-19T17:00:00+01:00'] }, '2027-01-01T00:00:00Z', '2027-03-01T00:00:00Z')).toEqual(['2027-01-12', '2027-01-26'])
  })

  it('reads a rule that still carries its name', () => {
    expect(daysOf({ ...lesson, recurrence: 'RRULE:FREQ=WEEKLY;COUNT=2' }, '2027-01-01T00:00:00Z', '2027-03-01T00:00:00Z')).toEqual(['2027-01-12', '2027-01-19'])
  })

  it('shows its start also when the rule names other days', () => {
    expect(daysOf({ ...lesson, recurrence: 'FREQ=WEEKLY;BYDAY=TH' }, '2027-01-11T00:00:00Z', '2027-01-22T00:00:00Z')).toEqual(['2027-01-12', '2027-01-14', '2027-01-21'])
  })
})

describe('an event without a time zone', () => {
  it('keeps its hour for a person whose clocks agree with its offset', () => {
    const event = { start: '2027-01-12T17:00:00+01:00', recurrence: 'FREQ=WEEKLY' }
    expect(startsOf(event, '2027-06-01T00:00:00Z', '2027-06-02T00:00:00Z')).toEqual(['2027-06-01T17:00:00+02:00'])
  })

  it('keeps its offset for anyone else', () => {
    const event = { start: '2027-01-12T23:30:00Z', recurrence: 'FREQ=WEEKLY;BYDAY=TU' }
    expect(startsOf(event, '2027-06-01T00:00:00Z', '2027-06-03T00:00:00Z')).toEqual(['2027-06-01T23:30:00+00:00'])
    expect(startsOf({ ...event, start: '2027-01-12T09:00:00-05:30' }, '2027-06-01T00:00:00Z', '2027-06-03T00:00:00Z')).toEqual(['2027-06-01T09:00:00-05:30'])
  })

  it('reads a name no device knows, such as one of Outlook, as no time zone', () => {
    const event = { start: '2027-01-12T17:00:00+01:00', recurrence: 'FREQ=WEEKLY', timeZone: 'Romance Standard Time' }
    expect(startsOf(event, '2027-06-01T00:00:00Z', '2027-06-02T00:00:00Z')).toEqual(['2027-06-01T17:00:00+02:00'])
  })

  it('uses the time zone of the device when the range names none', () => {
    const event = { start: '2027-01-12T12:00:00Z', recurrence: 'FREQ=DAILY;COUNT=2' }
    expect(occurrences(event, { from: new Date('2027-01-01T00:00:00Z'), to: new Date('2027-02-01T00:00:00Z') }).map(at => Date.parse(at.start)))
      .toEqual([Date.parse('2027-01-12T12:00:00Z'), Date.parse('2027-01-13T12:00:00Z')])
  })
})

describe('an all-day event', () => {
  const birthday = { start: '2020-05-14T00:00:00+02:00', end: '2020-05-15T00:00:00+02:00', recurrence: 'FREQ=YEARLY', timeZone: BRUSSELS, allDay: true }

  it('falls on its own day in every time zone', () => {
    for (const [zone, offset] of [[BRUSSELS, '+02:00'], ['America/Los_Angeles', '-07:00'], ['Pacific/Auckland', '+12:00']] as const) {
      expect(daysOf(birthday, `2027-05-14T00:00:00${offset}`, `2027-05-15T00:00:00${offset}`, zone)).toEqual(['2027-05-14'])
      expect(daysOf(birthday, `2027-05-13T00:00:00${offset}`, `2027-05-14T00:00:00${offset}`, zone)).toEqual([])
      expect(daysOf(birthday, `2027-05-15T00:00:00${offset}`, `2027-05-16T00:00:00${offset}`, zone)).toEqual([])
    }
  })

  it('takes whole days over a change of the clocks', () => {
    const weekend = { start: '2027-03-20T00:00:00+01:00', end: '2027-03-22T00:00:00+01:00', recurrence: 'FREQ=WEEKLY;COUNT=2', timeZone: BRUSSELS, allDay: true }
    expect(occurrences(weekend, between('2027-03-28T12:00:00+02:00', '2027-04-30T00:00:00+02:00'))).toEqual([
      { start: '2027-03-27T00:00:00+01:00', end: '2027-03-29T00:00:00+02:00' },
    ])
  })

  it('has its last day when the rule ends at midnight UTC', () => {
    const event = { start: '2027-06-28T00:00:00-04:00', recurrence: 'FREQ=DAILY;UNTIL=20270630T000000Z', timeZone: NEW_YORK, allDay: true }
    expect(daysOf(event, '2027-06-01T00:00:00Z', '2027-08-01T00:00:00Z', NEW_YORK)).toEqual(['2027-06-28', '2027-06-29', '2027-06-30'])
  })

  it('is skipped on a day, whatever hour the exception names', () => {
    const event = { ...birthday, recurrence: 'FREQ=DAILY;COUNT=3', exceptions: ['2020-05-15T09:00:00+02:00'] }
    expect(daysOf(event, '2020-05-01T00:00:00Z', '2020-06-01T00:00:00Z')).toEqual(['2020-05-14', '2020-05-16'])
  })
})

describe('an all-day event where the clocks change at midnight', () => {
  // On 30 April 2027 the clocks of Cairo go from 00:00 to 01:00, and on 14 March those of Havana.
  it('happens on the day that starts at one o’clock', () => {
    const friday = { start: '2027-04-02T00:00:00+02:00', end: '2027-04-03T00:00:00+02:00', recurrence: 'FREQ=WEEKLY', timeZone: 'Africa/Cairo', allDay: true }
    expect(occurrences(friday, between('2027-04-23T00:00:00+02:00', '2027-05-08T00:00:00+03:00', 'Africa/Cairo'))).toEqual([
      { start: '2027-04-23T00:00:00+02:00', end: '2027-04-24T00:00:00+02:00' },
      { start: '2027-04-30T01:00:00+03:00', end: '2027-05-01T00:00:00+03:00' },
      { start: '2027-05-07T00:00:00+03:00', end: '2027-05-08T00:00:00+03:00' },
    ])
  })

  it('ends as the next day starts, also west of Greenwich', () => {
    const daily = { start: '2027-03-13T00:00:00-05:00', end: '2027-03-14T01:00:00-04:00', recurrence: 'FREQ=DAILY;COUNT=2', timeZone: 'America/Havana', allDay: true }
    expect(occurrences(daily, between('2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z', 'America/Havana'))).toEqual([
      { start: '2027-03-13T00:00:00-05:00', end: '2027-03-14T01:00:00-04:00' },
      { start: '2027-03-14T01:00:00-04:00', end: '2027-03-15T00:00:00-04:00' },
    ])
  })
})

describe('an all-day event as files write it', () => {
  const days = (event: Partial<Timed>, timeZone: string) => daysOf({ start: '', recurrence: 'FREQ=DAILY;COUNT=4', timeZone, allDay: true, ...event }, '2027-01-01T12:00:00Z', '2027-02-01T00:00:00Z', timeZone)

  it.each(['20270107', '20270107T000000Z', '20270107T235959Z', '20270107T225959Z', '20270107T235959'])('has 7 January as its last day when the rule ends at %s', until => {
    expect(days({ start: '2027-01-05T00:00:00+01:00', recurrence: `FREQ=DAILY;UNTIL=${until}` }, BRUSSELS)).toEqual(['2027-01-05', '2027-01-06', '2027-01-07'])
  })

  it.each(['2027-01-06T00:00:00Z', '2027-01-06T00:00:00.000Z', '2027-01-06', '2027-01-06T00:00:00-05:00'])('skips 6 January for the exception %s', exception => {
    expect(days({ start: '2027-01-05T00:00:00-05:00', exceptions: [exception, 'soon'] }, NEW_YORK)).toEqual(['2027-01-05', '2027-01-07', '2027-01-08'])
  })

  it('takes no hours from its rule', () => {
    expect(days({ start: '2027-01-05T00:00:00+01:00', recurrence: 'FREQ=DAILY;COUNT=2;BYHOUR=9,17' }, BRUSSELS)).toEqual(['2027-01-05', '2027-01-06'])
  })
})

it('leaves out a time the clocks skip, and has it once when they show it twice', () => {
  const night = { start: '2027-03-27T02:30:00+01:00', recurrence: 'FREQ=DAILY', timeZone: BRUSSELS }
  expect(startsOf(night, '2027-03-27T00:00:00Z', '2027-03-30T00:00:00Z')).toEqual(['2027-03-27T02:30:00+01:00', '2027-03-29T02:30:00+02:00'])
  expect(startsOf(night, '2027-10-31T00:00:00+02:00', '2027-11-01T00:00:00+01:00')).toEqual(['2027-10-31T02:30:00+02:00'])
})

describe('the range', () => {
  const night = { start: '2027-01-12T22:00:00+01:00', end: '2027-01-13T02:00:00+01:00', timeZone: BRUSSELS }

  it('holds what began before it and has not ended, and not what ends as it starts', () => {
    expect(startsOf(night, '2027-01-13T00:00:00+01:00', '2027-01-14T00:00:00+01:00')).toHaveLength(1)
    expect(startsOf({ ...night, recurrence: 'FREQ=DAILY' }, '2027-01-14T00:00:00+01:00', '2027-01-14T03:00:00+01:00')).toEqual(['2027-01-13T22:00:00+01:00'])
    expect(startsOf(night, '2027-01-13T02:00:00+01:00', '2027-01-14T00:00:00+01:00')).toEqual([])
    expect(startsOf(night, '2027-01-12T00:00:00+01:00', '2027-01-12T22:00:00+01:00')).toEqual([])
  })

  it('holds a moment without a length that falls on its first instant', () => {
    expect(startsOf({ start: '2027-01-12T00:00:00+01:00' }, '2027-01-12T00:00:00+01:00', '2027-01-13T00:00:00+01:00')).toHaveLength(1)
  })
})

const EVERY_SECOND = `FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYMINUTE=${Array.from({ length: 60 }, (_, i) => i).join(',')};BYSECOND=${Array.from({ length: 60 }, (_, i) => i).join(',')}`

describe('a rule from anywhere', () => {
  const start = '2020-01-01T09:00:00+01:00'

  it.each(['FREQ=NOPE', 'every tuesday', 'FREQ=DAILY;INTERVAL=0', 'FREQ=SECONDLY;COUNT=999999999', 'FREQ=DAILY\nEXDATE:20200101T090000', EVERY_SECOND])('shows the event at its start for %j, and quickly', recurrence => {
    const before = performance.now()
    expect(startsOf({ start, recurrence, timeZone: BRUSSELS }, '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z').slice(0, 1)).toEqual([start])
    expect(performance.now() - before).toBeLessThan(1000)
  })

  const HOURS = Array.from({ length: 24 }, (_, i) => i).join(',')
  const DAYS = Array.from({ length: 366 }, (_, i) => i + 1).join(',').slice(0, 900).replace(/,\d*$/u, '')

  it.each([
    `FREQ=MONTHLY;COUNT=100;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYHOUR=${HOURS};BYSETPOS=9999`,
    `FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYHOUR=${HOURS};BYSETPOS=9999`,
    `FREQ=MONTHLY;BYYEARDAY=${DAYS}`,
    `FREQ=YEARLY;BYYEARDAY=${DAYS};BYSETPOS=9999`,
    'FREQ=MONTHLY;BYWEEKNO=1,2,3,4,5,6,7,8,9,10;BYHOUR=1,2,3,4',
    'FREQ=WEEKLY;BYMONTHDAY=31;BYMONTH=2',
    'RSCALE=CHINESE;FREQ=WEEKLY;BYMONTH=5L;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYSETPOS=99',
    'FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30',
  ])('never holds the page up: %s', recurrence => {
    for (const allDay of [false, true]) {
      const before = performance.now()
      occurrences({ start: '1900-01-11T09:00:00+01:00', recurrence, timeZone: BRUSSELS, allDay }, between('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'))
      expect(performance.now() - before).toBeLessThan(2000)
    }
  })

  it('still counts a daily event of many years', () => {
    expect(startsOf({ start: '2005-01-01T09:00:00+01:00', recurrence: 'FREQ=DAILY;COUNT=9000', timeZone: BRUSSELS }, '2027-01-12T00:00:00Z', '2027-01-13T00:00:00Z')).toEqual(['2027-01-12T09:00:00+01:00'])
  })

  it('does not throw for a date no calendar shows', () => {
    const range = between('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z')
    const at = '2027-01-12T09:00:00+01:00'
    for (const allDay of [false, true]) {
      expect(occurrences({ start: at, end: '+275760-09-13T00:00:00Z', timeZone: BRUSSELS, allDay }, range)).toHaveLength(1)
      expect(occurrences({ start: '+275760-09-13T00:00:00Z', timeZone: BRUSSELS, allDay }, range)).toEqual([])
      expect(occurrences({ start: at, recurrence: 'FREQ=DAILY;UNTIL=20279999T999999', timeZone: BRUSSELS, allDay }, range).length).toBeGreaterThan(0)
      expect(occurrences({ start: at, timeZone: BRUSSELS, allDay }, { from: new Date(-8.64e15), to: new Date(8.64e15) })).toHaveLength(1)
    }
  })

  it('ends for a day that never comes', () => {
    expect(startsOf({ start, recurrence: 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30' }, '2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z')).toEqual([])
  })

  it('has no times without a readable start', () => {
    expect(startsOf({ start: 'soon', recurrence: 'FREQ=DAILY' }, '2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z')).toEqual([])
  })
})
