import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LeaderElection, OnlineDetector } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import { openSync } from '../src/sync.js'
import type { Synced, SyncOptions } from '../src/sync.js'
import type { Todo } from '../src/generated/todo.js'
import { todoShape } from '../src/generated/todo.js'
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

function sync(iri: string, options: SyncOptions<Todo> = {}): Synced<Todo> {
  const synced = openSync(client, { ...todoShape, iri }, { container: 'Todos', store: device, outbox, onlineDetector: online(), refreshEvery: 0, ...options })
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
  ])('sends the changes made offline before it moved to %s', async (_, moved, options) => {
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

    const after = sync(moved, options)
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
    await until(() => stored().join() === 'Bread', 'the new row')
  })
})
