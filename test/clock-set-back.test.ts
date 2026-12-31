import { expect, it } from 'vitest'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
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

it.each([1_000 * 60, 1_000 * 60 * 60])('sends a change at once when an earlier one failed and the clock is then set back %i ms', async (ms) => {
  const { wrong } = await play(1, async (world) => {
    const tab = await open(world)
    const keys = ['one', 'two'].map(name => tab.insert(todo(name)).key)
    await online(world, tab)
    let isFirst = true
    world.fault = () => {
      const fault = isFirst ? 'busy' : undefined
      isFirst = false
      return fault
    }
    tab.update(tab.currentKey(keys[0]!), { name: 'ONE' })
    await pause(100)
    world.clock.setBack(ms)
    tab.update(tab.currentKey(keys[1]!), { name: 'TWO' })
    await pause(1_000)
    expect(stored(world).map(({ name }) => name).sort()).toEqual(['ONE', 'TWO'])
    expect(tab.pending()).toBe(0)
    tab.close()
  })
  expect(wrong).toEqual([])
})

it.each(['this tab', 'the other tab', 'both tabs'])('stores the later change of two tabs when the clock was set back before both, and %s closes', async (closes) => {
  const { wrong } = await play(1, async (world) => {
    const first = await open(world, 'mine')
    const { key } = first.insert(todo('start'))
    await online(world, first)
    const second = await open(world, 'mine')
    await pause(100)
    world.clock.setBack(3_600_000)
    await pause(60_000)
    world.fake.offline = true
    first.update(first.currentKey(key), { name: 'older' })
    await pause(5_000)
    second.update([...second.rows.keys()][0]!, { name: 'newer' })
    await pause(5_000)
    if (closes !== 'the other tab') first.close()
    if (closes !== 'this tab') second.close()
    const last = closes === 'both tabs' ? await open(world, 'mine') : closes === 'this tab' ? second : first
    await pause(20_000)
    await online(world, last)
    await pause(5_000)
    expect(stored(world)).toEqual([expect.objectContaining({ name: 'newer' })])
    last.close()
  })
  expect(wrong).toEqual([])
})

it('keeps the later change when the earlier one was not sent after a refused one, and the clock is set back before the next page', async () => {
  const { wrong } = await play(1, async (world) => {
    const first = await open(world)
    const keys = ['milk', 'tea'].map(name => first.insert(todo(name)).key)
    await online(world, first)
    const [milk, tea] = keys.map(key => first.currentKey(key)) as [string, string]
    world.fault = () => 'refuse'
    first.batch(() => {
      first.update(milk, { name: 'oat milk' })
      first.update(tea, { name: 'green tea' })
    })
    await online(world, first)
    first.close()
    await pause(50)
    world.clock.setBack(3_600_000)
    const page = await open(world)
    await pause(100)
    page.update(tea, { name: 'black tea' })
    await online(world, page)
    world.fault = () => undefined
    for (const key of [tea, milk]) {
      page.retry(key)
      await online(world, page)
    }
    expect(stored(world).map(({ name }) => name).sort()).toEqual(['black tea', 'oat milk'])
    expect(page.failures()).toEqual([])
    page.close()
  })
  expect(wrong).toEqual([])
})

it('stores the later change when the clock is set back while the earlier one is written to the outbox, and the first try of that fails', async () => {
  const { wrong } = await play(1, async (world) => {
    const page = new Page()
    const options = world.options(page)
    let writing = 0
    const outbox = {
      ...options.outbox,
      set: async (key: string, value: string) => {
        await pause(key.includes('tx:') ? writing : 0)
        await options.outbox.set(key, value)
      },
    }
    const tab = openSync(world.client(page), todoShape, { ...options, outbox, container: 'Todos', onConflict: () => 'mine' })
    await tab.ready
    const { key } = tab.insert(todo('start'))
    await online(world, tab)

    writing = 60
    let isBusy = true
    world.fault = ({ body }) => {
      if (!isBusy || !body.includes('"older"')) return undefined
      isBusy = false
      return 'busy'
    }
    tab.update(tab.currentKey(key), { name: 'older' })
    await pause(20)
    world.clock.setBack(3_600_000)
    tab.update(tab.currentKey(key), { name: 'newer' })
    await pause(10_000)
    expect(stored(world)).toEqual([expect.objectContaining({ name: 'newer' })])
    tab.close()
  })
  expect(wrong).toEqual([])
})
