import { expect, it } from 'vitest'
import type { Todo } from '../src/generated/todo.js'
import { todoShape } from '../src/generated/todo.js'
import { openSync } from '../src/sync.js'
import { Page, pause, play } from './histories/world.js'

// On the clock of the random histories: which change is lost depends on when the first answer comes in.

const todo = (name: string): Todo => ({ name, actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' })

const until = async (isSo: () => boolean) => {
  for (let i = 0; i < 1000 && !isSo(); i++) await pause(5)
  expect(isSo()).toBe(true)
}

it.each([0, 4, 8, 12, 16, 20, 24])('still tells of a second change of a row that was deleted elsewhere when the page ends, made %i ms after the first', async (delay) => {
  const { wrong } = await play(1, async (world) => {
    const open = (page: Page) => openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos' })
    const page = new Page()
    const first = open(page)
    await first.ready
    const { key: made } = first.insert(todo('milk'))
    await pause(300)
    const key = first.currentKey(made)
    world.fake.resources.delete(first.rows.get(key)!.resource!)

    first.update(key, { name: 'oat milk' })
    await pause(delay)
    const isThere = first.rows.has(key)
    if (isThere) first.update(key, { name: 'goat milk' })
    world.fake.offline = true
    world.online = false
    await first.flush()
    const [device, outbox] = [new Map(world.device), new Map(world.outbox)]
    world.crash(page)
    world.device = device
    world.outbox = outbox

    const next = open(new Page())
    world.fake.offline = false
    world.online = true
    world.tellOnline()
    await pause(6_000)
    expect(next.failures()).toMatchObject([{ kind: 'update', wanted: { data: { name: isThere ? 'goat milk' : 'oat milk' } } }])
    next.close()
  })
  expect(wrong).toEqual([])
})

// HYP-439: the row of a change that was not sent can be gone too, and then nothing said what was typed.
it('tells what was wanted in every change of a batch when its rows were deleted elsewhere, also on the next page', async () => {
  const { wrong } = await play(1, async (world) => {
    const open = () => openSync(world.client(new Page()), todoShape, { ...world.options(new Page()), container: 'Todos' })
    const first = open()
    await first.ready
    const made = ['milk', 'eggs', 'bread'].map(name => first.insert({ ...todo(name), endTime: '2026-12-02T08:00:00.000Z' }).key)
    await first.flush()
    await pause(300)
    const [milk, eggs, bread] = made.map(key => first.currentKey(key)) as [string, string, string]
    for (const key of [milk, eggs, bread]) world.fake.resources.delete(first.rows.get(key)!.resource!)

    first.batch(() => {
      first.update(milk, { name: 'oat milk' })
      first.update(eggs, { name: 'six eggs', endTime: undefined })
      first.remove(bread)
    })
    await until(() => first.failures().length > 0)
    await first.refresh()
    expect(first.rows.size).toBe(0)
    const isListed = (synced: typeof first) => {
      expect(synced.failures()).toMatchObject([{ kind: 'update', status: 404, wanted: { data: { name: 'oat milk' } }, notSent: [{ key: eggs, kind: 'update', wanted: { key: eggs, data: { name: 'six eggs' } } }, { key: bread, kind: 'delete' }] }])
      const [change, removal] = synced.failures()[0]!.notSent!
      expect(change!.wanted!.data).not.toHaveProperty('endTime')
      expect(removal).not.toHaveProperty('wanted')
    }
    isListed(first)
    await pause(300)
    first.close()

    const next = open()
    await next.ready
    await pause(300)
    isListed(next)
    next.close()
  })
  expect(wrong).toEqual([])
})
