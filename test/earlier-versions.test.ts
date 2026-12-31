import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LeaderElection, OnlineDetector } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import { openSync } from '../src/sync.js'
import type { Synced, SyncOptions } from '../src/sync.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { todoShape as shippedShape } from '../src/generated/todo.js'
import { BASE, FakeHypersona, PERSONA } from './fake-hypersona.js'
import { webLocks } from './web-locks.js'

// An app that moves to a newer version of a kind, or to the other address of its package, and what it left on the
// device under the one before (THU-1239).

const EARLIER = 'https://hypersona.org/shapehub/todo@1.0.0#Todo'
const NEWER = 'https://hypersona.org/shapehub/todo@1.1.0#Todo'
const milk: Todo = { name: 'Buy milk', actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' }

class MemoryStore {
  readonly values = new Map<string, string>()
  get = async (key: string) => this.values.get(key) ?? null
  set = async (key: string, value: string) => void this.values.set(key, value)
  delete = async (key: string) => void this.values.delete(key)
  keys = async () => [...this.values.keys()]
  clear = async () => this.values.clear()
}

/** Node says nothing about the network, which TanStack takes for offline. */
function online(): OnlineDetector {
  const listeners = new Set<() => void>()
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notifyOnline: () => listeners.forEach(listener => listener()),
    isOnline: () => true,
    dispose: () => listeners.clear(),
  }
}

/** Where the app or the browser elects one tab, without Web Locks. */
const leader: LeaderElection = {
  requestLeadership: async () => true,
  releaseLeadership: () => undefined,
  isLeader: () => true,
  onLeadershipChange: () => () => undefined,
}

let fake: FakeHypersona
let client: Client
let device: MemoryStore
let outbox: MemoryStore
const open: Synced<Todo>[] = []

function sync(iri: string, options: SyncOptions<Todo> = {}, binding = todoShape): Synced<Todo> {
  const synced = openSync(client, { ...binding, iri }, { container: 'Todos', store: device, outbox, onlineDetector: online(), refreshEvery: 0, ...options })
  open.push(synced)
  // Opened offline, it cannot read the server; a test that needs that waits for it.
  synced.ready.catch(() => undefined)
  return synced
}
const names = (synced: Synced<Todo>) => [...synced.rows.values()].map(row => row.data.name).sort()
const stored = () => [...fake.resources.values()].filter(resource => resource.kind === 'data').map(resource => (JSON.parse(resource.body) as Todo).name).sort()
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await pause(10)
  }
  throw new Error(`Timed out waiting for ${what}`)
}
/** Lets the device copy, which is saved a moment after a change, reach the store. */
const saved = () => pause(300)
const left = (iri: string) => [...device.values.keys(), ...outbox.values.keys()].filter(key => key.includes(iri.replace('@', '/')))

beforeEach(() => {
  webLocks()
  fake = new FakeHypersona()
  client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
  device = new MemoryStore()
  outbox = new MemoryStore()
})
afterEach(() => {
  open.splice(0).forEach(synced => synced.close())
  Reflect.deleteProperty(navigator, 'locks')
})

describe('an app that moved to another version of its kind', () => {
  it.each([
    ['a newer version', NEWER, {}],
    ['a newer version, without Web Locks', NEWER, { leaderElection: leader }],
    ['the address of its package on ShapeHub', 'https://shapehub.org/hypersona/todo@1.0.0#Todo', {}],
    ['the binding the package ships now, from the one it shipped before', shippedShape.iri, {}, shippedShape],
  ] as [string, string, SyncOptions<Todo>, typeof todoShape?][])('sends the changes made offline before it moved to %s', async (_, moved, options, binding) => {
    const before = sync(EARLIER, options)
    await before.ready
    const bread = before.insert({ ...milk, name: 'Bread' })
    const eggs = before.insert({ ...milk, name: 'Eggs' })
    await until(() => stored().length === 2, 'the first rows')
    await saved()
    fake.offline = true
    before.insert(milk)
    before.update(bread.key, { name: 'Rye bread' })
    before.remove(eggs.key)
    await saved()
    before.close()

    const after = sync(moved, options, binding)
    await until(() => names(after).join() === 'Buy milk,Rye bread', 'the rows while still offline')
    expect(stored()).toEqual(['Bread', 'Eggs'])
    fake.offline = false
    after.retryNow()

    await until(() => stored().join() === 'Buy milk,Rye bread', 'the changes')
    await until(() => after.pending() === 0, 'an empty outbox')
    expect(left(EARLIER)).toEqual([])
  })

  it('reads every row of the earlier copy again, as the newer binding may know more of it', async () => {
    const before = sync(EARLIER)
    await before.ready
    before.insert(milk)
    await before.flush()
    await before.refresh()
    await saved()
    before.close()

    const [address] = [...fake.resources].find(([, resource]) => resource.kind === 'data')!
    fake.requests.length = 0
    const after = sync(NEWER)
    await after.ready
    expect(names(after)).toEqual(['Buy milk'])
    const reads = () => fake.requests.filter(request => request.method === 'GET' && request.url === address)
    await until(() => reads().length === 1, 'the row read again')
    expect(reads()[0]!.headers.has('If-None-Match')).toBe(false)
    await after.refresh()
    await after.refresh()
    expect(reads()).toHaveLength(1)
  })

  it('leaves a tab that still runs the earlier version alone, and takes over once it closed', async () => {
    const before = sync(EARLIER)
    await before.ready
    fake.offline = true
    before.insert(milk)
    await saved()

    const after = sync(NEWER)
    await saved()
    expect(left(EARLIER)).not.toEqual([])
    after.close()
    before.close()
    await saved()

    fake.offline = false
    const next = sync(NEWER)
    await next.ready
    await until(() => stored().join() === 'Buy milk', 'the change of the closed tab')
    await until(() => next.pending() === 0, 'an empty outbox')
    expect(left(EARLIER)).toEqual([])
  })

  it('removes the earlier copy and its changes on disconnect, also when a tab still runs that version', async () => {
    const before = sync(EARLIER)
    await before.ready
    fake.offline = true
    before.insert(milk)
    await saved()

    const after = sync(NEWER)
    await saved()
    await after.disconnect()
    await saved()
    expect([...device.values.keys(), ...outbox.values.keys()]).toEqual([])
  })

  it('leaves another major version, another list and another persona where they are', async () => {
    const others = [
      openSync(client, { ...todoShape, iri: EARLIER.replace('1.0.0', '2.0.0') }, { container: 'Todos', store: device, outbox, onlineDetector: online(), refreshEvery: 0 }),
      sync(EARLIER, { container: 'Todos, too' }),
      openSync(createClient({ base: BASE, persona: 'persona-2', fetch: fake.fetch }), todoShape, { container: 'Todos', store: device, outbox, onlineDetector: online(), refreshEvery: 0 }),
    ]
    fake.offline = true
    others.forEach((other) => {
      other.ready.catch(() => undefined)
      other.insert(milk)
    })
    await saved()
    others.forEach(other => other.close())
    const kept = [...outbox.values.entries()]
    expect(kept).toHaveLength(3)

    const after = sync(NEWER)
    await saved()
    await after.disconnect()
    expect([...outbox.values.entries()]).toEqual(kept)
  })

  it('goes on when what the earlier version left cannot be read', async () => {
    const before = sync(EARLIER)
    await before.ready
    fake.offline = true
    before.insert(milk)
    await saved()
    before.close()
    for (const key of device.values.keys()) device.values.set(key, '{')
    for (const key of outbox.values.keys()) outbox.values.set(key, '{')
    fake.offline = false

    const after = sync(NEWER)
    await after.ready
    after.insert({ ...milk, name: 'Bread' })
    await after.flush()
    await until(() => after.pending() === 0, 'an empty outbox')
    expect(stored()).toEqual(['Bread'])
  })

  /** A fetch that reaches the server, whose answers to a create get lost while `lost` says so. */
  const losing = (lost: () => boolean) => (async (input: string, init?: RequestInit) => {
    const response = await fake.fetch(input, init)
    if (init?.method === 'POST' && lost()) throw new TypeError('the answer is lost')
    return response
  }) as typeof fetch

  it('finds a row again that the earlier version stored without hearing so, and sends its later changes', async () => {
    let lost = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: losing(() => lost) })
    const before = sync(EARLIER)
    await before.ready
    lost = true
    const row = before.insert(milk)
    await until(() => stored().length === 1, 'the create to land')
    fake.offline = true
    before.update(row.key, { name: 'Oat milk' })
    await saved()
    before.close()
    lost = false
    fake.offline = false

    const after = sync(NEWER)
    await after.ready
    await until(() => stored().join() === 'Oat milk', 'the later change')
    await until(() => after.pending() === 0, 'an empty outbox')
    expect(after.failure(row.key)).toBeUndefined()
    expect(names(after)).toEqual(['Oat milk'])
  })

  it('makes such a row once more when what the server has was changed since', async () => {
    let lost = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: losing(() => lost) })
    const before = sync(EARLIER)
    await before.ready
    lost = true
    before.insert(milk)
    await until(() => stored().length === 1, 'the create to land')
    fake.offline = true
    await saved()
    before.close()
    lost = false
    fake.offline = false
    const there = [...fake.resources.values()].find(resource => resource.kind === 'data')!
    there.body = there.body.replace('Buy milk', 'Soy milk')

    const after = sync(NEWER)
    await after.ready
    await until(() => after.pending() === 0, 'an empty outbox')
    expect(stored()).toEqual(['Buy milk', 'Soy milk'])
  })

  /** A fetch whose creates of a row may never arrive, or lose their answer. */
  const unsteady = (what: (body: string) => 'cut' | 'lost' | 'fine') => (async (input: string, init?: RequestInit) => {
    const creates = init?.method === 'POST' && String(init.body).includes('actionStatus')
    const end = creates ? what(String(init.body)) : 'fine'
    if (end === 'cut') throw new TypeError('no network')
    const response = await fake.fetch(input, init)
    if (end === 'lost') throw new TypeError('the answer is lost')
    return response
  }) as typeof fetch

  it.each([
    ['its answer came', 'fine', 0],
    ['its answer was lost, and the change is tried twice', 'lost', 1],
  ] as const)('stores the first row of a batch once when the second did not arrive and %s', async (_, first, cutAfter) => {
    let cut = Infinity
    client = createClient({ base: BASE, persona: PERSONA, fetch: unsteady((body) => {
      if (body.includes('Eggs')) return cut-- > 0 ? 'cut' : 'fine'
      return cut === Infinity ? first : 'fine'
    }) })
    const before = sync(EARLIER)
    await before.ready
    before.batch(() => {
      before.insert(milk)
      before.insert({ ...milk, name: 'Eggs' })
    })
    await until(() => stored().length === 1, 'the first of the batch')
    await saved()
    before.close()
    cut = cutAfter

    const after = sync(NEWER)
    await after.ready
    await until(() => {
      after.retryNow()
      return after.pending() === 0
    }, 'an empty outbox')
    expect(stored()).toEqual(['Buy milk', 'Eggs'])
  })

  it('does not take another row with the same data for it when a waiting change names that one', async () => {
    let lost = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: losing(() => lost) })
    const elsewhere = sync(EARLIER, { store: new MemoryStore(), outbox: new MemoryStore() })
    await elsewhere.ready
    elsewhere.insert(milk)
    await elsewhere.flush()
    const before = sync(EARLIER)
    await before.ready
    const [old] = [...before.rows.keys()]
    lost = true
    const row = before.insert(milk)
    await until(() => stored().length === 2, 'the create to land')
    fake.offline = true
    await pause(5)
    before.update(row.key, { name: 'Oat milk' })
    await pause(5)
    before.remove(old!)
    await saved()
    before.close()
    lost = false
    fake.offline = false

    const after = sync(NEWER)
    await after.ready
    await until(() => after.pending() === 0, 'an empty outbox')
    expect(stored()).toEqual(['Oat milk'])
  })

  it('keeps such a row removed when another tab read it from the server and removed it', async () => {
    let lost = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: losing(() => lost) })
    const one = sync(EARLIER)
    await one.ready
    lost = true
    one.insert(milk)
    await until(() => stored().length === 1, 'the create to land')
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const two = sync(EARLIER, { store: new MemoryStore() })
    await two.ready
    await until(() => names(two).length === 1, 'the row in the other tab')
    fake.offline = true
    await pause(5)
    two.remove([...two.rows.keys()][0]!)
    await saved()
    one.close()
    two.close()
    fake.offline = false

    const after = sync(NEWER)
    await after.ready
    await until(() => after.pending() === 0, 'an empty outbox')
    await after.refresh()
    expect(stored()).toEqual([])
    expect(names(after)).toEqual([])
  })

  it('says so when the newer version refuses a row that waited', async () => {
    const before = sync(EARLIER)
    await before.ready
    fake.offline = true
    const row = before.insert(milk)
    await saved()
    before.close()
    fake.offline = false
    fake.refuse = () => ({ violations: [{ path: 'name', message: 'too short' }] })

    const after = sync(NEWER)
    await after.ready
    await until(() => after.failure(row.key) !== undefined, 'the failure')
    expect(stored()).toEqual([])
  })

  it('reads a property that the earlier binding did not know before it writes it', async () => {
    const { endTime: _endTime, ...known } = todoShape.properties
    const before = sync(EARLIER, {}, { ...todoShape, properties: known })
    await before.ready
    before.insert(milk)
    await before.flush()
    const there = [...fake.resources.values()].find(resource => resource.kind === 'data')!
    there.body = JSON.stringify({ ...JSON.parse(there.body) as object, endTime: '2026-11-18T10:00:00.000Z' })
    there.version++
    there.modified++
    await before.refresh()
    await saved()
    before.close()
    fake.offline = true

    const after = sync(NEWER)
    await until(() => names(after).length === 1, 'the row')
    const [row] = [...after.rows.values()]
    after.update(row!.key, { endTime: '2026-12-01T10:00:00.000Z' })
    await saved()
    fake.offline = false
    after.retryNow()
    await until(() => after.pending() === 0, 'an empty outbox')
    const [now] = [...fake.resources.values()].filter(resource => resource.kind === 'data')
    expect(now!.body.match(/2026-1[12]-\d\dT10/g)).toEqual(['2026-11-18T10'])
    // The person had not seen the stored value: it stays, and theirs is offered next to it.
    expect(after.conflict(row!.key)).toMatchObject({ mine: { endTime: '2026-12-01T10:00:00.000Z' } })
    after.useMine(row!.key)
    await after.flush()
    const [then] = [...fake.resources.values()].filter(resource => resource.kind === 'data')
    expect(then!.body.match(/2026-1[12]-\d\dT10/g)).toEqual(['2026-12-01T10'])
  })

  /** The store with each answer a moment late, one after the other, as IndexedDB gives them. */
  function slowly(store: MemoryStore, delay: () => number): MemoryStore {
    let last: Promise<unknown> = Promise.resolve()
    const queued = <R>(work: () => Promise<R>): Promise<R> => {
      const turn = last.then(() => pause(delay())).then(work)
      last = turn.catch(() => undefined)
      return turn
    }
    return {
      values: store.values,
      get: key => queued(() => store.get(key)),
      set: (key, value) => queued(() => store.set(key, value)),
      delete: key => queued(() => store.delete(key)),
      keys: () => queued(() => store.keys()),
      clear: () => queued(() => store.clear()),
    }
  }

  it.each([0, 10, 20, 30, 40, 50])('sends a row and its later change in order when a second tab opens %i ms after the first', async (after) => {
    const before = sync(EARLIER)
    await before.ready
    fake.offline = true
    const row = before.insert(milk)
    // The outbox orders changes by the millisecond they were made in.
    await pause(5)
    before.update(row.key, { name: 'Oat milk' })
    await pause(5)
    before.insert({ ...milk, name: 'Eggs' })
    await saved()
    before.close()
    // IndexedDB lists its keys in their own order, not in the order they were written.
    const sorted = [...outbox.values].sort(([one], [two]) => one < two ? -1 : 1)
    outbox.values.clear()
    sorted.forEach(([key, value]) => outbox.values.set(key, value))
    fake.offline = false

    const slow = slowly(outbox, () => 5)
    const one = sync(NEWER, { outbox: slow })
    await pause(after)
    const two = sync(NEWER, { outbox: slow })
    await Promise.all([one.ready, two.ready])
    await until(() => {
      one.retryNow()
      two.retryNow()
      return outbox.values.size === 0
    }, 'an empty outbox')
    expect(stored()).toEqual(['Eggs', 'Oat milk'])
  })

  it.each([0, 10, 20, 30])('leaves nothing on the device when a tab opens %i ms before another one disconnects', async (earlier) => {
    const before = sync(EARLIER)
    await before.ready
    before.insert({ ...milk, name: 'Eggs' })
    await before.flush()
    await saved()
    fake.offline = true
    before.insert(milk)
    await saved()
    const places = { store: slowly(device, () => 2), outbox: slowly(outbox, () => 2) }
    const one = sync(NEWER, places)
    await pause(60)
    before.close()
    await pause(5)
    sync(NEWER, places)
    await pause(earlier)
    await one.disconnect()
    await saved()
    expect([...device.values.keys(), ...outbox.values.keys()]).toEqual([])
  })
})
