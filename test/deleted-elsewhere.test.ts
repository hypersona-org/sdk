import { expect, it, vi } from 'vitest'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import type { Synced } from '../src/sync.js'
import { openSync } from '../src/sync.js'
import type { Client } from '../src/client.js'
import type { World } from './histories/world.js'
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
      // Nothing of the collection behind the rows, such as the address and the persona in its name.
      expect(Object.keys(change!.wanted!).filter(name => name.startsWith('$'))).toEqual([])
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

// HYP-466
it('tells what was wanted in the rest of a batch when its rows were deleted elsewhere and the person removed the first', async () => {
  const { wrong } = await play(1, async (world) => {
    const open = (page = new Page()) => openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos' })
    const page = new Page()
    const first = open(page)
    await first.ready
    const made = ['milk', 'eggs'].map(name => first.insert(todo(name)).key)
    await first.flush()
    await pause(300)
    const [milk, eggs] = made.map(key => first.currentKey(key)) as [string, string]
    for (const key of [milk, eggs]) world.fake.resources.delete(first.rows.get(key)!.resource!)
    world.fake.offline = true
    first.batch(() => {
      first.update(milk, { name: 'oat milk' })
      first.update(eggs, { name: 'six eggs' })
    })
    first.remove(milk)
    await first.flush()
    world.crash(page)

    // The next page reads that both rows are gone before it sends anything.
    world.fake.offline = false
    const next = open()
    await until(() => next.pending() === 0)
    await pause(300)
    const isListed = (synced: typeof first) =>
      expect(synced.failures()).toMatchObject([{ key: eggs, kind: 'update', status: 404, wanted: { key: eggs, data: { name: 'six eggs' } } }])
    isListed(next)
    next.close()

    const last = open()
    await last.ready
    await pause(300)
    isListed(last)
    last.close()
  })
  expect(wrong).toEqual([])
})

// HYP-466: the second change became a question about a row that is not there, and the first was listed nowhere.
it('tells what was wanted in two changes that were not sent, of a row that was deleted elsewhere', async () => {
  const { wrong } = await play(1, async (world) => {
    const open = (page = new Page()) => openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos' })
    const synced = open()
    await synced.ready
    const made = ['milk', 'eggs'].map(name => synced.insert({ ...todo(name), endTime: '2026-12-01T08:00:00.000Z' }).key)
    await synced.flush()
    await pause(300)
    const [milk, eggs] = made.map(key => synced.currentKey(key)) as [string, string]
    let isRefusing = true
    world.fault = sent => isRefusing && sent.body.includes('oat') ? 'refuse' : undefined
    world.fake.offline = true
    world.online = false
    synced.batch(() => {
      synced.update(milk, { name: 'oat milk' })
      synced.update(eggs, { name: 'six eggs' })
    })
    synced.batch(() => {
      synced.update(milk, { name: 'oat milk, two' })
      synced.update(eggs, { endTime: '2026-12-02T08:00:00.000Z' })
    })
    await pause(50)
    world.fake.offline = false
    world.online = true
    world.tellOnline()
    await until(() => synced.failure(milk)?.notSent?.length === 2)
    world.fake.resources.delete(synced.rows.get(eggs)!.resource!)
    await synced.refresh()
    await pause(300)
    isRefusing = false
    synced.retry(milk)
    await until(() => synced.failure(eggs) !== undefined)
    await pause(300)
    const isListed = (tab: typeof synced) => {
      expect(tab.failures()).toMatchObject([{ key: eggs, kind: 'update', status: 404, wanted: { key: eggs, data: { name: 'six eggs', endTime: '2026-12-02T08:00:00.000Z' } } }])
      expect(tab.conflict(eggs)).toBeUndefined()
    }
    isListed(synced)
    synced.close()

    const next = open()
    await next.ready
    await pause(300)
    isListed(next)
    next.close()
  })
  expect(wrong).toEqual([])
})

it('tells the newer text of a change that was not sent, when the row was changed since and then deleted elsewhere', async () => {
  const { wrong } = await play(1, async (world) => {
    const page = new Page()
    const synced = openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos' })
    await synced.ready
    const made = ['milk', 'eggs'].map(name => synced.insert({ ...todo(name), endTime: '2026-12-02T08:00:00.000Z' }).key)
    await synced.flush()
    await pause(300)
    const [milk, eggs] = made.map(key => synced.currentKey(key)) as [string, string]
    world.fault = sent => sent.body.includes('oat milk') ? 'refuse' : undefined
    synced.batch(() => {
      synced.update(milk, { name: 'oat milk' })
      synced.update(eggs, { name: 'six eggs', endTime: undefined })
    })
    await until(() => synced.failures().length > 0)
    synced.update(eggs, { name: 'ten eggs' })
    await synced.flush()

    const wanted = () => synced.failures()[0]!.notSent![0]!.wanted!
    expect(Object.keys(wanted()).sort()).toEqual(['data', 'key', 'resource'])
    world.fake.resources.delete(synced.rows.get(eggs)!.resource!)
    await synced.refresh()
    expect(synced.rows.has(eggs)).toBe(false)
    expect(wanted().data).toEqual(todo('ten eggs'))
    synced.close()
  })
  expect(wrong).toEqual([])
})

/** Two tabs on one list, and how often each of them read all of it. */
const twoTabs = async (world: World): Promise<{ reads: [number, number], tabs: [Synced<Todo>, Synced<Todo>] }> => {
  const reads: [number, number] = [0, 0]
  const open = async (tab: 0 | 1) => {
    const page = new Page(), client = world.client(page), contents = client.contents.bind(client)
    client.contents = ((...asked: Parameters<typeof contents>) => {
      reads[tab]++
      return contents(...asked)
    })
    const synced = openSync(client, todoShape, { ...world.options(page), container: 'Todos', broadcast: true })
    await synced.ready
    return synced
  }
  return { reads, tabs: await Promise.all([open(0), open(1)]) }
}

it('reads the server once for a row deleted elsewhere, however long another tab keeps saving', async () => {
  const { wrong } = await play(1, async (world) => {
    const { reads, tabs: [watching, saving] } = await twoTabs(world)
    const made = ['milk', 'eggs'].map(name => saving.insert(todo(name)).key)
    await saving.flush()
    await pause(1000)
    const [milk, eggs] = made.map(key => saving.currentKey(key)) as [string, string]
    // An answer takes longer than the pause between two changes, so the saving tab takes no copy of the other one.
    world.slow = () => 200
    reads.fill(0)

    world.fake.resources.delete(watching.rows.get(eggs)!.resource!)
    await watching.refresh()
    for (let i = 0; i < 40; i++) {
      saving.update(milk, { name: `milk ${i}` })
      await pause(150)
    }
    await saving.flush()
    await pause(3000)
    expect(reads).toEqual([1, 0])
    for (const synced of [watching, saving]) {
      expect([...synced.rows.values()].map(row => row.data.name)).toEqual(['milk 39'])
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})

it('keeps a row on both screens that one tab makes while another reads the server, however long the first keeps saving', async () => {
  const { wrong } = await play(1, async (world) => {
    const [reading, saving] = await Promise.all([0, 1].map(async () => {
      const page = new Page()
      const synced = openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos', broadcast: true })
      await synced.ready
      return synced
    })) as [Synced<Todo>, Synced<Todo>]
    const others = [...'abcdefghij']
    const made = ['milk', 'eggs', ...others].map(name => saving.insert(todo(name)).key)
    await saving.flush()
    await pause(1000)
    const [milk, eggs] = made.map(key => saving.currentKey(key)) as [string, string]
    // The row changed elsewhere is read after the list, and the new one is stored in between.
    const changed = saving.rows.get(eggs)!.resource!
    world.fake.update(changed, world.fake.resources.get(changed)!.body.replace('eggs', 'six eggs'))
    world.slow = () => 150

    const read = reading.refresh()
    await pause(160)
    const { key: bread } = saving.insert(todo('bread'))
    for (let i = 0; i < 30; i++) {
      await pause(150)
      saving.update(milk, { name: `milk ${i}` })
    }
    await read
    await saving.flush()
    await pause(3000)
    const names = (synced: Synced<Todo>) => [...synced.rows.values()].map(row => row.data.name).sort()
    for (const synced of [reading, saving]) expect(names(synced)).toContain('bread')
    saving.update(saving.currentKey(bread), { name: 'rye bread' })
    await saving.flush()
    await reading.refresh()
    await pause(300)
    for (const synced of [reading, saving]) {
      expect(names(synced)).toEqual([...others, 'milk 29', 'rye bread', 'six eggs'])
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})

it.each([
  { name: 'changed a row', milliseconds: 100, first: (tab: Synced<Todo>, eggs: string) => tab.update(eggs, { name: 'six eggs' }), names: ['milk 133', 'six eggs'] },
  { name: 'made a row', milliseconds: 100, first: (tab: Synced<Todo>) => void tab.insert(todo('bread')), names: ['bread', 'eggs', 'milk 133'] },
  { name: 'changed a row, on a slow line', milliseconds: 200, first: (tab: Synced<Todo>, eggs: string) => tab.update(eggs, { name: 'six eggs' }), names: ['milk 133', 'six eggs'] },
])('reads the server a few times, not for every save, when one tab $name just before another keeps saving', async ({ milliseconds, first, names }) => {
  const { wrong } = await play(1, async (world) => {
    const { reads, tabs: [quiet, saving] } = await twoTabs(world)
    const [milk, eggs] = ['milk', 'eggs'].map(name => saving.insert(todo(name)).key) as [string, string]
    await saving.flush()
    await pause(1000)
    world.slow = () => milliseconds
    reads.fill(0)

    first(quiet, saving.currentKey(eggs))
    for (let i = 0; i < 134; i++) {
      saving.update(saving.currentKey(milk), { name: `milk ${i}` })
      await pause(150)
    }
    await saving.flush()
    await pause(10_000)
    // Both tabs read all the time for these 20 seconds before, 130 times together.
    expect(reads[0] + reads[1]).toBeLessThanOrEqual(14)
    for (const synced of [quiet, saving]) {
      expect([...synced.rows.values()].map(row => row.data.name).sort()).toEqual(names)
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})

it('shows what another tab keeps saving at once, also just after a change of its own', async () => {
  const { wrong } = await play(1, async (world) => {
    const { tabs: [quiet, saving] } = await twoTabs(world)
    const [milk, eggs] = ['milk', 'eggs'].map(name => saving.insert(todo(name)).key) as [string, string]
    await saving.flush()
    await pause(1000)
    world.slow = () => 50

    quiet.update(saving.currentKey(eggs), { name: 'six eggs' })
    let behind = 0
    for (let i = 0; i < 60; i++) {
      saving.update(saving.currentKey(milk), { name: `milk ${i}` })
      await pause(300)
      const shown = quiet.rows.get(saving.currentKey(milk))!.data.name
      if (i > 5) behind = Math.max(behind, i - Number(shown.replace('milk ', '')))
      expect(quiet.rows.get(saving.currentKey(eggs))!.data.name).toBe('six eggs')
    }
    expect(behind).toBeLessThanOrEqual(3)
    for (const synced of [quiet, saving]) synced.close()
  })
  expect(wrong).toEqual([])
})

it('shows what someone else changes within a few seconds while a person types in the only tab', async () => {
  const { wrong } = await play(1, async (world) => {
    world.fake.options.notifications = true
    const page = new Page()
    const typing = openSync(world.client(page), todoShape, { ...world.options(page), live: true, container: 'Todos', broadcast: true })
    await typing.ready
    const [milk, eggs] = ['milk', 'eggs'].map(name => typing.insert(todo(name)).key) as [string, string]
    await typing.flush()
    await pause(4000)
    world.slow = () => 50 + 100 * world.random()

    const elsewhere = typing.rows.get(typing.currentKey(eggs))!.resource!
    const late: number[] = []
    for (let i = 0; i < 8; i++) {
      const name = `${i} eggs`
      world.fake.update(elsewhere, world.fake.resources.get(elsewhere)!.body.replace(/"name":"[^"]*"/, `"name":"${name}"`))
      world.fake.emit('Update', elsewhere)
      const since = Date.now()
      let shown: number | undefined
      for (let j = 0; j < 30; j++) {
        typing.update(typing.currentKey(milk), { name: `milk ${i} ${j}` })
        await pause(700 * (0.8 + 0.4 * world.random()))
        if (typing.rows.get(typing.currentKey(eggs))!.data.name === name) shown ??= Date.now() - since
      }
      late.push(shown ?? Infinity)
    }
    expect(Math.max(...late)).toBeLessThanOrEqual(7000)
    typing.close()
  })
  expect(wrong).toEqual([])
})

/**
 * Two tabs as a browser has them: the first hears live what happens, for both. Each has the SDK of its own, and its
 * client from that same SDK: the sync knows a refusal by the class of the error.
 */
const twoLiveTabs = async (world: World): Promise<{ hearing: Synced<Todo>, typing: Synced<Todo> }> => {
  world.fake.options.notifications = true
  const open = async (opened: typeof openSync, client: (page: Page) => Client) => {
    const page = new Page()
    const synced = opened(client(page), todoShape, { ...world.options(page), live: true, container: 'Todos', broadcast: true })
    await synced.ready
    return synced
  }
  const hearing = await open(openSync, page => world.client(page))
  vi.resetModules()
  const { openSync: another } = await import('../src/sync.js')
  const { World: AnotherWorld } = await import('./histories/world.js')
  return { hearing, typing: await open(another, page => AnotherWorld.prototype.client.call(world, page)) }
}

const namesIn = (synced: Synced<Todo>) => [...synced.rows.values()].map(row => row.data.name).sort()

const changeElsewhere = (world: World, resource: string, name: string) => {
  world.fake.update(resource, world.fake.resources.get(resource)!.body.replace(/"name":"[^"]*"/, `"name":"${name}"`))
  world.fake.emit('Update', resource)
}

it('keeps what someone else changed and made in both tabs, while a person types in the one that does not hear it', async () => {
  const { wrong } = await play(6, async (world) => {
    const { hearing, typing } = await twoLiveTabs(world)
    const [milk, eggs] = ['milk', 'eggs'].map(name => typing.insert(todo(name)).key) as [string, string]
    await typing.flush()
    await pause(4000)
    world.slow = () => 50 + 100 * world.random()

    const type = async (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        typing.update(typing.currentKey(milk), { name: `milk ${i}` })
        await pause(700)
      }
    }
    await type(0, 5)
    const elsewhere = typing.rows.get(typing.currentKey(eggs))!.resource!
    changeElsewhere(world, elsewhere, 'six eggs')
    await type(5, 15)
    for (const synced of [hearing, typing]) expect(namesIn(synced)).toContain('six eggs')

    const made = world.fake.add({ ...world.fake.resources.get(elsewhere)!, body: world.fake.resources.get(elsewhere)!.body.replace('six eggs', 'bread') })
    world.fake.emit('Create', made)
    await type(15, 25)
    for (const synced of [hearing, typing]) expect(namesIn(synced)).toContain('bread')

    await typing.flush()
    await pause(3000)
    for (const synced of [hearing, typing]) {
      expect(namesIn(synced)).toEqual(['bread', 'milk 24', 'six eggs'])
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})

it('shows in both tabs what someone else made of a row just after one of them saved it', async () => {
  const { wrong } = await play(1, async (world) => {
    const { hearing, typing } = await twoLiveTabs(world)
    const { key } = typing.insert(todo('eggs'))
    await typing.flush()
    await pause(4000)
    const resource = typing.rows.get(typing.currentKey(key))!.resource!
    world.slow = () => 20

    typing.update(typing.currentKey(key), { name: 'six eggs' })
    await typing.flush()
    changeElsewhere(world, resource, 'ten eggs')
    await pause(3000)
    for (const synced of [hearing, typing]) {
      expect(namesIn(synced)).toEqual(['ten eggs'])
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})

/** What an assistant does with one row of the world, while the person goes on typing. */
const stories: { name: string, act: (world: World, resource: string, late: number) => Promise<void> }[] = [
  {
    name: 'adds and changes a moment later',
    act: async (world, resource, late) => {
      const { body, ...row } = world.fake.resources.get(resource)!
      const made = world.fake.add({ ...row, body: body.replace(/"name":"[^"]*"/, '"name":"new"') })
      world.fake.emit('Create', made)
      await pause(late)
      changeElsewhere(world, made, 'new and changed')
    },
  },
  {
    name: 'changes, deletes and puts back',
    act: async (world, resource, late) => {
      changeElsewhere(world, resource, 'changed')
      await pause(1000)
      const kept = [...world.fake.resources].filter(([address]) => address === resource || address === `${resource}/meta`)
      kept.forEach(([address]) => world.fake.resources.delete(address))
      world.fake.emit('Delete', resource)
      await pause(3000)
      kept.forEach(([address, row]) => world.fake.resources.set(address, row))
      world.fake.emit('Create', resource)
      await pause(late)
    },
  },
]

// On these days the first version of HYP-479's repair lost a row in each of the two stories.
it.each(stories)('keeps in both tabs each row that someone else $name, while a person types in one', async ({ act }) => {
  const { wrong } = await play(6, async (world) => {
    const { hearing, typing } = await twoLiveTabs(world)
    const milk = typing.insert(todo('milk')).key
    const made = Array.from({ length: 24 }, (_, i) => typing.insert(todo(`row ${i}`)).key)
    await typing.flush()
    await pause(4000)
    world.slow = () => 50 + 100 * world.random()

    let done = false
    const type = async () => {
      for (let i = 0; !done; i++) {
        typing.update(typing.currentKey(milk), { name: `milk ${i}` })
        await pause(560 + 280 * world.random())
      }
    }
    const typed = type()
    for (const key of made) {
      await act(world, typing.rows.get(typing.currentKey(key))!.resource!, 200 + 600 * world.random())
      await pause(2000 + 500 * world.random())
    }
    done = true
    await typed
    await typing.flush()
    await pause(20_000)
    const stored = [...world.fake.resources].filter(([, row]) => row.kind === 'data').map(([address]) => address).sort()
    for (const synced of [hearing, typing]) {
      expect([...synced.rows.values()].map(row => row.resource).sort()).toEqual(stored)
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})

// HYP-478: in each of these orders the other tab took the row out again before HYP-479's repair.
it.each([2, 5, 6, 9])('keeps in both tabs a row that was put back from the bin, when one of them reads the server, order %i', async (seed) => {
  const { wrong } = await play(seed, async (world) => {
    const open = async () => {
      const page = new Page()
      const synced = openSync(world.client(page), todoShape, { ...world.options(page), container: 'Todos', broadcast: true })
      await synced.ready
      return synced
    }
    const first = await open()
    const [, eggs] = ['milk', 'eggs'].map(name => first.insert(todo(name)).key) as [string, string]
    await first.flush()
    const second = await open()
    await pause(300)
    const resource = first.rows.get(first.currentKey(eggs))!.resource!
    const row = world.fake.resources.get(resource)!

    world.fake.resources.delete(resource)
    await Promise.all([first.refresh(), second.refresh()])
    await pause(300)
    for (const synced of [first, second]) expect(namesIn(synced)).toEqual(['milk'])

    world.fake.resources.set(resource, row)
    await second.refresh()
    await pause(400)
    const next = await open()
    for (const synced of [first, second, next]) {
      expect(namesIn(synced)).toEqual(['eggs', 'milk'])
      synced.close()
    }
  })
  expect(wrong).toEqual([])
})
