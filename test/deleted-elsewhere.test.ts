import { expect, it } from 'vitest'
import type { Todo } from '../src/generated/todo.js'
import { todoShape } from '../src/generated/todo.js'
import { openSync } from '../src/sync.js'
import { Page, pause, play } from './histories/world.js'

// On the clock of the random histories: which change is lost depends on when the first answer comes in.

const todo = (name: string): Todo => ({ name, actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' })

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
