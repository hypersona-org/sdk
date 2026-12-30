import { expect, it } from 'vitest'
import type { Todo } from '../src/generated/todo.js'
import { todoShape } from '../src/generated/todo.js'
import { openSync } from '../src/sync.js'
import type { Synced } from '../src/sync.js'
import type { World } from './histories/world.js'
import { Page, pause, play } from './histories/world.js'

// A device corrects a clock that ran ahead while changes wait to be sent (THU-1407). Runs on the clock of the random
// histories, which can be set back.

const todo = (name: string): Todo => ({ name, actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' })

const WHAT = {
  'two changes of one property': { change: { name: 'second' }, wanted: [{ name: 'second' }] },
  'changes of two properties': { change: { endTime: '2026-12-02T09:00:00.000Z' }, wanted: [{ name: 'first', endTime: '2026-12-02T09:00:00.000Z' }] },
  'a new row and a change of it': { isNew: true, change: { name: 'second' }, wanted: [{ name: 'start' }, { name: 'second' }] },
  'a change of a row and its removal': { change: undefined, wanted: [] },
}
/** Who sends the first change: the page that made it, the next page, or another tab after the one that made it closed. */
const WHO = ['the same page', 'the page after it', 'another tab'] as const
const cases = Object.keys(WHAT).flatMap(what => WHO.flatMap(who => ([undefined, 'mine'] as const).map(onConflict => ({ what: what as keyof typeof WHAT, who, onConflict }))))

/** A tab of the app in this world. Offline, it opens with what the device has. */
async function open(world: World, onConflict?: 'mine'): Promise<Synced<Todo>> {
  const page = new Page()
  const tab = openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos', ...(onConflict === undefined ? {} : { onConflict: () => onConflict }) })
  await tab.ready.catch(() => undefined)
  return tab
}

async function online(world: World, tab: Synced<Todo>): Promise<void> {
  world.fake.offline = false
  world.tellOnline()
  await tab.flush()
  await pause(100)
}

/** The tab that sends the first change, once it has it. */
async function sender(world: World, who: typeof WHO[number], first: Synced<Todo>, other?: Synced<Todo>, onConflict?: 'mine'): Promise<Synced<Todo>> {
  await pause(50)
  if (who === 'the same page') return first
  first.close()
  await pause(50)
  const tab = other ?? await open(world, onConflict)
  await pause(10_000)
  return tab
}

const stored = (world: World) => [...world.fake.resources.values()].filter(({ kind }) => kind === 'data').map(({ body }) => JSON.parse(body) as Todo)

it.each(cases)('stores $what in the order they were made when the clock is set back in between, sent by $who, onConflict: $onConflict', async ({ what, who, onConflict }) => {
  const { change, wanted, isNew } = { isNew: false, ...WHAT[what] }
  const { wrong } = await play(1, async (world) => {
    const first = await open(world, onConflict)
    const { key } = first.insert(todo('start'))
    await online(world, first)
    const other = who === 'another tab' ? await open(world, onConflict) : undefined

    world.fake.offline = true
    if (isNew) first.insert(todo('first'))
    else first.update(first.currentKey(key), { name: 'first' })
    const tab = await sender(world, who, first, other, onConflict)
    world.clock.setBack(60_000)
    const row = [...tab.rows.values()].find(({ data }) => data.name === 'first')!
    if (change === undefined) tab.remove(row.key)
    else tab.update(row.key, change)
    expect(tab.rows.get(row.key)?.data).toEqual(change === undefined ? undefined : expect.objectContaining(change))
    await pause(50)
    await online(world, tab)

    expect(stored(world)).toEqual(wanted.map(values => expect.objectContaining(values) as unknown))
    expect(tab.failures()).toEqual([])
    expect([...tab.rows.keys()].filter(one => tab.conflict(one) !== undefined)).toEqual([])
    expect(tab.pending()).toBe(0)
    tab.close()
  })
  expect(wrong).toEqual([])
})

it.each(WHO)('keeps the later of two refused changes when the clock is set back in between, sent by %s', async (who) => {
  const { wrong } = await play(1, async (world) => {
    const first = await open(world)
    const { key } = first.insert(todo('start'))
    await online(world, first)
    const other = who === 'another tab' ? await open(world) : undefined

    world.fake.offline = true
    first.update(first.currentKey(key), { name: 'first' })
    const tab = await sender(world, who, first, other)
    world.clock.setBack(60_000)
    const row = [...tab.rows.values()][0]!
    tab.update(row.key, { name: 'second' })
    await pause(50)
    world.fault = () => 'refuse'
    await online(world, tab)
    expect(tab.failures()).toEqual([expect.objectContaining({ key: row.key, wanted: expect.objectContaining({ data: expect.objectContaining({ name: 'second' }) as unknown }) as unknown })])

    world.fault = () => undefined
    tab.retry(row.key)
    await online(world, tab)
    expect(stored(world)).toEqual([expect.objectContaining({ name: 'second' })])
    expect(tab.failures()).toEqual([])
    tab.close()
  })
  expect(wrong).toEqual([])
})
