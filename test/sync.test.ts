import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OfflineExecutor } from '@tanstack/offline-transactions'
import type { LeaderElection, OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import { openSync } from '../src/sync.js'
import type { DeviceStore, Synced, SyncOptions } from '../src/sync.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { BASE, FakeHypersona, NOTIFICATIONS, PERSONA, SHAPE } from './fake-hypersona.js'
import { webLocks } from './web-locks.js'

// Every test here runs against test/fake-hypersona.ts: a fixture with no authentication, OAuth, tokens or consent.
// Nothing below is evidence about real authorization.

const now = '2026-11-17T16:00:00.000Z'
const milk: Todo = { name: 'Buy milk', actionStatus: 'PotentialActionStatus', dateCreated: now }

class MemoryStore implements StorageAdapter {
  readonly values = new Map<string, string>()
  async get(key: string) {
    return this.values.get(key) ?? null
  }

  async set(key: string, value: string) {
    this.values.set(key, value)
  }

  async delete(key: string) {
    this.values.delete(key)
  }

  async keys() {
    return [...this.values.keys()]
  }

  async clear() {
    this.values.clear()
  }
}

const leader: LeaderElection = {
  requestLeadership: async () => true,
  releaseLeadership: () => undefined,
  isLeader: () => true,
  onLeadershipChange: () => () => undefined,
}

/** Another tab leads: this one never does. */
const follower: LeaderElection = {
  requestLeadership: async () => false,
  releaseLeadership: () => undefined,
  isLeader: () => false,
  onLeadershipChange: () => () => undefined,
}

/** Takes Web Locks out of the page (Node 24 has them natively, on the prototype), until restore() puts them back. */
function withoutWebLocks(): { restore: () => void } {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true })
  return {
    restore: () => {
      if (own === undefined) Reflect.deleteProperty(globalThis, 'navigator')
      else Object.defineProperty(globalThis, 'navigator', own)
    },
  }
}

class Online implements OnlineDetector {
  private readonly listeners = new Set<() => void>()
  subscribe(callback: () => void) {
    this.listeners.add(callback)
    return () => this.listeners.delete(callback)
  }

  notifyOnline() {
    this.listeners.forEach(listener => listener())
  }

  isOnline() {
    return true
  }

  dispose() {
    this.listeners.clear()
  }
}

let fake: FakeHypersona
let client: Client
let device: MemoryStore
let outbox: MemoryStore
const open: Synced<Todo>[] = []

function sync(options: SyncOptions<Todo> = {}): Synced<Todo> {
  const synced = openSync(client, todoShape, {
    container: 'Todos',
    store: device,
    outbox,
    leaderElection: leader,
    onlineDetector: new Online(),
    refreshEvery: 0,
    broadcast: false,
    ...options,
  })
  open.push(synced)
  return synced
}

const rows = (synced: Synced<Todo>) => [...synced.rows.values()]
const names = (synced: Synced<Todo>) => rows(synced).map(row => row.data.name).sort()
const stored = () => [...fake.resources.entries()].filter(([, r]) => r.kind === 'data')
const outboxed = () => outbox.values.size

/** The same device copy, read 100 ms late. */
function slowly(store: MemoryStore): DeviceStore {
  return {
    get: async (key: string) => {
      await new Promise(resolve => setTimeout(resolve, 100))
      return store.get(key)
    },
    set: (key: string, value: string) => store.set(key, value),
    delete: (key: string) => store.delete(key),
  }
}

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

beforeEach(() => {
  fake = new FakeHypersona()
  client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
  device = new MemoryStore()
  outbox = new MemoryStore()
})

afterEach(() => {
  open.splice(0).forEach(synced => synced.close())
})

describe('offline-first sync (fixture server)', () => {
  it('shows a new row at once and stores it once, with an Idempotency-Key', async () => {
    const synced = sync()
    await synced.ready

    const row = synced.insert(milk)

    expect(names(synced)).toEqual(['Buy milk'])
    expect(synced.status(row.key)).toBe('saving')
    await synced.flush()
    expect(synced.status(row.key)).toBe('synced')
    expect(stored()).toHaveLength(1)
    const post = fake.requests.find(request => request.method === 'POST' && request.body?.includes('Buy milk'))
    expect(post?.headers.get('Idempotency-Key')).toMatch(/^".+"$/u)
    expect(synced.rows.get(synced.currentKey(row.key))?.resource).toBe(stored()[0]![0])
  })

  // A package made with the skill, the web editor or Hypersona Build names its choices under the version's address.
  it('keeps showing an item whose choice was saved with an earlier version of the kind, and saves it with the new one', async () => {
    const GARDEN = 'https://shapehub.org/noor/garden'
    const statuses = { ...todoShape.properties.actionStatus, values: { PotentialActionStatus: `${GARDEN}/1.1.0#Sun-sun`, CompletedActionStatus: `${GARDEN}/1.1.0#Sun-shade` } }
    const first = sync()
    await first.ready
    first.insert(milk)
    await first.flush()
    const [resource, saved] = stored()[0]!
    fake.update(resource, JSON.stringify({ ...JSON.parse(saved.body), actionStatus: `${GARDEN}/1.0.0#Sun-shade` }))

    const next = openSync(client, { ...todoShape, properties: { ...todoShape.properties, actionStatus: statuses } } as typeof todoShape, { container: 'Todos', store: new MemoryStore(), outbox: new MemoryStore(), leaderElection: leader, onlineDetector: new Online(), refreshEvery: 0, broadcast: false })
    open.push(next)
    await next.ready
    await next.refresh()
    expect(rows(next).map(row => row.data)).toEqual([{ ...milk, actionStatus: 'CompletedActionStatus' }])

    next.update(rows(next)[0]!.key, { name: 'Buy oat milk' })
    await next.flush()
    expect(JSON.parse(fake.resources.get(resource)!.body)).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
  })

  it('keeps showing an item with a choice it does not know, and saves that choice back unchanged', async () => {
    const waiting = 'https://shapehub.org/noor/todo/1.9.0#Waiting'
    const synced = sync()
    await synced.ready
    synced.insert(milk)
    await synced.flush()
    const [resource, saved] = stored()[0]!
    fake.update(resource, JSON.stringify({ ...JSON.parse(saved.body), actionStatus: waiting }))
    await synced.refresh()
    expect(rows(synced).map(row => row.data)).toEqual([{ ...milk, actionStatus: waiting }])

    synced.update(rows(synced)[0]!.key, { name: 'Buy oat milk' })
    await synced.flush()
    expect(JSON.parse(fake.resources.get(resource)!.body)).toMatchObject({ name: 'Buy oat milk', actionStatus: waiting })
  })

  it('keeps its device copy in memory when the page has no IndexedDB or localStorage', async () => {
    const synced = sync({ store: undefined })
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    expect(synced.status(row.key)).toBe('synced')
    expect(stored()).toHaveLength(1)
    // The copy is saved a moment after a change, and a disconnect removes it.
    await new Promise(resolve => setTimeout(resolve, 300))
    await synced.disconnect()
  })

  // THU-802: a row is keyed alike on every device, and the key it had before it was stored keeps naming it here.
  it('keys a row made here by its resource once stored, as another device does, and the old key keeps naming it', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    expect(row.key).toMatch(/^urn:uuid:/u)
    await synced.flush()
    const resource = stored()[0]![0]
    await until(() => synced.currentKey(row.key) === resource, 'the new key')

    expect(rows(synced).map(one => one.key)).toEqual([resource])
    synced.update(row.key, { name: 'Buy oat milk' })
    expect(synced.rows.get(resource)?.data.name).toBe('Buy oat milk')
    await synced.flush()
    expect(synced.status(row.key)).toBe('synced')
    expect(JSON.parse(fake.resources.get(resource)!.body)).toMatchObject({ '@id': '', name: 'Buy oat milk' })

    const other = openSync(client, todoShape, { container: 'Todos', store: new MemoryStore(), outbox: new MemoryStore(), leaderElection: leader, onlineDetector: new Online(), refreshEvery: 0, broadcast: false })
    open.push(other)
    await other.ready
    await other.refresh()
    expect(rows(other).map(one => one.key)).toEqual([resource])

    await new Promise(resolve => setTimeout(resolve, 250))
    synced.close()
    fake.offline = true
    const again = sync()
    await again.ready
    expect(again.currentKey(row.key)).toBe(resource)
    expect(again.rows.get(again.currentKey(row.key))?.data.name).toBe('Buy oat milk')
  })

  it('keeps the @id of a document, and its key, when the copy was saved before rows kept their id', async () => {
    const synced = sync()
    await synced.ready
    synced.insert(milk)
    await until(() => stored().length === 1 && synced.pending() === 0, 'the first row')
    const { parent, body } = stored()[0]![1]
    const id = 'urn:uuid:11111111-1111-4111-8111-111111111111'
    const address = fake.add({ kind: 'data', parent, body: JSON.stringify({ ...JSON.parse(body), '@id': id, 'name': 'Theirs' }), mediaType: 'application/ld+json', conformsTo: [todoShape.iri] })
    await synced.refresh()
    await until(() => [...device.values.values()].some(text => text.includes('Theirs')), 'the copy saved')
    synced.close()
    for (const [name, text] of device.values) {
      const copy = JSON.parse(text) as { rows?: { id?: string }[] }
      copy.rows?.forEach(row => delete row.id)
      device.values.set(name, JSON.stringify(copy))
    }

    const again = sync()
    await again.ready
    await again.refresh()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(again.rows.get(id)?.data.name).toBe('Theirs')
    again.update(again.currentKey(id), { name: 'Theirs, changed' })
    await until(() => fake.resources.get(address)!.body.includes('Theirs, changed'), 'the change to be sent')
    expect(JSON.parse(fake.resources.get(address)!.body)).toMatchObject({ '@id': id, 'name': 'Theirs, changed' })
  })

  // TanStack DB holds synced rows back while any write is sent, so a row's new key is not on screen until then.
  describe('a row that was just stored, while another write is sent', () => {
    let release: () => void
    beforeEach(() => {
      const held = new Promise<void>(resolve => { release = resolve })
      const slow: typeof fetch = async (input, init) => {
        const answer = await fake.fetch(input, init)
        // The second insert is stored at once, but its answer takes until it is released.
        if (init?.method === 'POST' && String(init.body).includes('Second')) await held
        return answer
      }
      client = createClient({ base: BASE, persona: PERSONA, fetch: slow })
    })

    /** Two rows made at once: the first is stored, and the second is being sent. */
    const two = async (options: SyncOptions<Todo> = {}) => {
      const synced = sync(options)
      await synced.ready
      const first = synced.insert({ ...milk, name: 'First' })
      const second = synced.insert({ ...milk, name: 'Second' })
      await until(() => stored().length === 2 && synced.status(first.key) === 'synced', 'the second one at the server')
      await new Promise(resolve => setTimeout(resolve, 50))
      return { synced, first, second }
    }

    it('can be changed, and gets its new key once nothing is sent', async () => {
      const { synced, first, second } = await two()
      synced.update(first.key, { name: 'First, changed' })
      expect(names(synced)).toEqual(['First, changed', 'Second'])
      expect(synced.rows.get(synced.currentKey(first.key))?.data.name).toBe('First, changed')

      release()
      await synced.flush()
      expect(stored().map(([, r]) => (JSON.parse(r.body) as Todo).name).sort()).toEqual(['First, changed', 'Second'])
      await until(() => rows(synced).every(row => row.key === row.resource), 'the new keys')
      expect(names(synced)).toEqual(['First, changed', 'Second'])
      expect(synced.rows.get(synced.currentKey(second.key))?.data.name).toBe('Second')
    })

    // The server is asked again when the write is done, not over and over until then (THU-1449).
    it('is read again once nothing is sent, and not before', async () => {
      const { synced } = await two()
      const [address, first] = stored().find(([, r]) => r.body.includes('First'))!
      fake.update(address, first.body.replace('First', 'First, by someone else'))
      const before = fake.requests.length
      await synced.refresh()
      const once = fake.requests.length - before
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(fake.requests.length - before).toBe(once)
      await synced.refresh()
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(fake.requests.length - before).toBeLessThanOrEqual(2 * once)

      release()
      await until(() => names(synced).includes('First, by someone else'), 'what changed meanwhile')
      expect(names(synced)).toEqual(['First, by someone else', 'Second'])
      const done = fake.requests.length
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(fake.requests).toHaveLength(done)
    })

    it('is read again once nothing is sent, when the server tells of a change meanwhile', async () => {
      fake = new FakeHypersona({ notifications: true })
      const synced = sync()
      await synced.ready
      await until(() => synced.live, 'the stream to open')
      synced.insert({ ...milk, name: 'First' })
      synced.insert({ ...milk, name: 'Second' })
      await until(() => stored().length === 2, 'the second one at the server')
      await new Promise(resolve => setTimeout(resolve, 50))
      const [address, first] = stored().find(([, r]) => r.body.includes('First'))!
      const before = fake.requests.length
      fake.update(address, first.body.replace('First', 'First, by someone else'))
      fake.emit('Update', address)
      await until(() => fake.requests.length > before, 'a read')
      await new Promise(resolve => setTimeout(resolve, 200))
      const asked = fake.requests.length
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(fake.requests).toHaveLength(asked)

      release()
      await until(() => names(synced).includes('First, by someone else'), 'what changed meanwhile')
    })

    it('can be removed', async () => {
      const { synced, first } = await two()
      synced.remove(first.key)
      expect(names(synced)).toEqual(['Second'])
      release()
      await synced.flush()
      expect(stored()).toHaveLength(1)
      expect(names(synced)).toEqual(['Second'])
    })

    it('has its new key in the device copy already, for a page that opens later', async () => {
      const { synced, first } = await two()
      const resource = stored().find(([, r]) => r.body.includes('First'))![0]
      await until(() => [...device.values.values()].some(text => text.includes(resource)), 'the copy saved')
      synced.close()
      release()

      fake.offline = true
      const again = sync({ outbox: new MemoryStore() })
      await again.ready
      expect(again.currentKey(first.key)).toBe(resource)
      expect(again.rows.get(resource)?.data.name).toBe('First')
    })

    it('keeps its folder in the device copy, by the new key of the folder', async () => {
      const synced = sync({ folders: true })
      await synced.ready
      const folder = synced.addFolder('Groceries')
      synced.insert({ ...milk, name: 'First' }, { folder: folder.key })
      synced.insert({ ...milk, name: 'Second' })
      await until(() => stored().length === 2, 'the second one at the server')
      const container = [...synced.folders.values()][0]!.container!
      await until(() => [...device.values.values()].some(text => text.includes('First')), 'the copy saved')
      synced.close()
      release()

      fake.offline = true
      const again = sync({ folders: true, outbox: new MemoryStore() })
      await again.ready
      expect(again.currentKey(folder.key)).toBe(container)
      expect([...again.folders.values()].map(one => one.key)).toEqual([container])
      expect(rows(again).map(row => row.folder)).toEqual([container])
    })

    // THU-1233: what this tab wrote is put into the copy of another tab, which names the new key of the same row already.
    it('can be changed by the key it shows under, when a copy names a newer one', async () => {
      const synced = sync()
      await synced.ready
      release()
      const first = synced.insert({ ...milk, name: 'First' })
      await until(() => synced.currentKey(first.key) !== first.key, 'the new key')
      const resource = synced.currentKey(first.key)
      await until(() => [...device.values.values()].some(text => text.includes('"aliases":[[')), 'the copy saved')
      synced.close()
      const id = [...device.values.keys()].find(key => device.values.get(key)!.includes('First'))!
      const copy = JSON.parse(device.values.get(id)!) as { rows: { key: string }[] }
      expect(copy.rows.map(row => row.key)).toEqual([resource])
      copy.rows[0]!.key = first.key
      device.values.set(id, JSON.stringify(copy))

      fake.offline = true
      const again = sync({ outbox: new MemoryStore() })
      await again.ready
      expect(again.currentKey(first.key)).toBe(first.key)
      again.update(first.key, { name: 'First, changed' })
      expect(names(again)).toEqual(['First, changed'])
    })

    it('takes its new key after the next read, when the copy still has it under the first one', async () => {
      const synced = sync()
      await synced.ready
      release()
      const first = synced.insert({ ...milk, name: 'First' })
      await until(() => synced.currentKey(first.key) !== first.key, 'the new key')
      const resource = synced.currentKey(first.key)
      await until(() => [...device.values.values()].some(text => text.includes('"aliases":[[')), 'the copy saved')
      synced.close()
      // As a page saved it that closed before the row had its new key.
      const id = [...device.values.keys()].find(key => device.values.get(key)!.includes('First'))!
      const copy = JSON.parse(device.values.get(id)!) as { rows: { key: string }[], aliases: [string, string][] }
      copy.rows[0]!.key = first.key
      copy.aliases = []
      device.values.set(id, JSON.stringify(copy))

      const again = sync({ outbox: new MemoryStore() })
      await until(() => rows(again).some(row => row.key === resource), 'the new key')
      expect(rows(again).map(row => row.key)).toEqual([resource])
      expect(again.currentKey(first.key)).toBe(resource)
    })

    it('can be changed while the other write waits for a new try, after another tab saved the copy again', async () => {
      let busy = true
      client = createClient({
        base: BASE,
        persona: PERSONA,
        fetch: async (input, init) => busy && init?.method === 'POST' && String(init.body).includes('Second')
          ? new Response('{}', { status: 503, headers: { 'Content-Type': 'application/problem+json' } })
          : fake.fetch(input, init),
      })
      const synced = sync({ broadcast: true })
      await synced.ready
      const first = synced.insert({ ...milk, name: 'First' })
      const second = synced.insert({ ...milk, name: 'Second' })
      await until(() => synced.status(first.key) === 'synced' && synced.status(second.key) === 'waiting', 'the second one waiting')

      const other = sync({ broadcast: true, outbox: new MemoryStore() })
      await other.ready
      // The first tab's copy is out and taken over by then.
      await new Promise(resolve => setTimeout(resolve, 400))
      other.insert({ ...milk, name: 'From the other tab' })
      const theirs = () => [...device.values.values()].some(text => text.includes('From the other tab') && text.includes('First'))
      await until(theirs, 'the copy the other tab saved')
      await new Promise(resolve => setTimeout(resolve, 50))
      synced.update(first.key, { name: 'First, changed' })
      expect(names(synced)).toContain('First, changed')

      busy = false
      await synced.flush()
      await until(() => rows(synced).length === 3 && rows(synced).every(row => row.key === row.resource), 'every row by its new key')
      expect(names(synced)).toEqual(['First, changed', 'From the other tab', 'Second'])
      expect(stored()).toHaveLength(3)
    }, 15_000)
  })

  // THU-1222: a tab that is busy misses the copy another tab saves, and then saves an older one over it.
  describe('an older copy that another tab saved', () => {
    const settle = () => new Promise(resolve => setTimeout(resolve, 400))
    /** How often the server was read. */
    const gets = () => fake.requests.filter(request => request.method === 'GET').length
    /** Every copy the device holds. */
    const copies = () => [...device.values.values()].join('')

    /** Two tabs with the row 'Shared', and a way to have the first save the copy it had before the second one wrote. */
    const tabs = async () => {
      const synced = sync({ broadcast: true })
      await synced.ready
      synced.insert({ ...milk, name: 'Shared' })
      await synced.flush()
      await settle()
      const here = sync({ broadcast: true, outbox: new MemoryStore() })
      await here.ready
      expect(names(here)).toEqual(['Shared'])
      const older = new Map(device.values)
      const olderCopy = async () => {
        older.forEach((value, key) => device.values.set(key, value))
        // As the other tab does once it saved.
        const id = [...older.keys()].find(key => key.startsWith('hypersona ') && older.get(key)!.includes('Shared'))!
        const channel = new BroadcastChannel(id)
        channel.postMessage('changed')
        await settle()
        channel.close()
      }
      return { other: synced, here, olderCopy }
    }

    it('takes no new row away, which can be changed, and the copy gets it back', async () => {
      const { other, here, olderCopy } = await tabs()
      const row = here.insert({ ...milk, name: 'New here' })
      await here.flush()
      await settle()
      await olderCopy()
      expect(names(here)).toEqual(['New here', 'Shared'])
      here.update(row.key, { name: 'New here, changed' })
      await here.flush()
      await settle()
      expect(names(other)).toEqual(['New here, changed', 'Shared'])
      expect(copies()).toContain('New here, changed')
    })

    // HYP-439
    it('brings no row back that a read found gone', async () => {
      const { here, olderCopy } = await tabs()
      fake.resources.delete(rows(here)[0]!.resource!)
      await here.refresh()
      expect(names(here)).toEqual([])
      await olderCopy()
      expect(names(here)).toEqual([])
      expect(copies()).not.toContain('Shared')
    })

    it('undoes no change and no removal', async () => {
      const { other, here, olderCopy } = await tabs()
      const row = rows(here)[0]!
      here.update(row.key, { name: 'Changed here' })
      await here.flush()
      await olderCopy()
      expect(names(here)).toEqual(['Changed here'])
      expect(names(other)).toEqual(['Changed here'])

      here.remove(row.key)
      await here.flush()
      await olderCopy()
      expect(names(here)).toEqual([])
      expect(names(other)).toEqual([])
    })

    it('keeps the folder made here', async () => {
      const here = sync({ broadcast: true, folders: true })
      await here.ready
      here.insert({ ...milk, name: 'Shared' })
      await here.flush()
      await settle()
      const [key, before] = [...device.values.entries()].find(([, value]) => value.includes('Shared'))!
      const folder = here.addFolder('Groceries')
      here.insert({ ...milk, name: 'In it' }, { folder: folder.key })
      await here.flush()
      await settle()
      device.values.set(key, before)
      const channel = new BroadcastChannel(key)
      channel.postMessage('changed')
      await settle()
      channel.close()
      expect([...here.folders.values()].map(one => one.title)).toEqual(['Groceries'])
      expect(rows(here).find(row => row.data.name === 'In it')?.folder).toBe(here.currentKey(folder.key))
    })

    it('comes back after a read that began before the row was stored', async () => {
      const { other } = await tabs()
      let answer: () => void = () => undefined
      let hold: Promise<void> | undefined
      client = createClient({
        base: BASE,
        persona: PERSONA,
        fetch: async (input, init) => {
          const response = await fake.fetch(input, init)
          if ((init?.method ?? 'GET') === 'GET') await hold
          return response
        },
      })
      const third = sync({ broadcast: true, outbox: new MemoryStore() })
      await third.ready
      await third.refresh()
      await settle()
      hold = new Promise<void>(resolve => { answer = resolve })
      const read = third.refresh()
      await new Promise(resolve => setTimeout(resolve, 50))

      other.insert({ ...milk, name: 'Stored meanwhile' })
      await other.flush()
      await until(() => names(third).includes('Stored meanwhile'), 'the row in the third tab')
      hold = undefined
      answer()
      await read
      await settle()
      await settle()
      expect(names(other)).toEqual(['Shared', 'Stored meanwhile'])
      expect(names(third)).toEqual(['Shared', 'Stored meanwhile'])
    })

    // The slower tab's write gets 412 and is merged over the first one's, so its copy holds the newest row and still does
    // not name the first tab's write. Neither copy is newer; the server knows.
    it('shows both changes when two tabs change one row at the same moment', async () => {
      const { other } = await tabs()
      client = createClient({
        base: BASE,
        persona: PERSONA,
        fetch: async (input, init) => {
          await new Promise(resolve => setTimeout(resolve, 150))
          return fake.fetch(input, init)
        },
      })
      const slower = sync({ broadcast: true, outbox: new MemoryStore() })
      await slower.ready
      await settle()
      other.update(rows(other)[0]!.key, { name: 'Changed first' })
      slower.update(rows(slower)[0]!.key, { actionStatus: 'CompletedActionStatus' })
      await Promise.all([other.flush(), slower.flush()])
      await settle()
      await settle()
      await settle()
      const both = { name: 'Changed first', actionStatus: 'CompletedActionStatus' }
      expect(JSON.parse(stored()[0]![1].body)).toMatchObject(both)
      expect(rows(other)[0]!.data).toMatchObject(both)
      expect(rows(slower)[0]!.data).toMatchObject(both)
    })

    // The other tab read the first change from the server before it wrote its own, and this tab is reading the server when
    // that copy arrives. What this tab saves meanwhile must not say that it includes the other tab's change.
    it('keeps the newer change when the other tab changed a row this tab had just changed', async () => {
      const { other } = await tabs()
      client = createClient({
        base: BASE,
        persona: PERSONA,
        fetch: async (input, init) => {
          const answer = await fake.fetch(input, init)
          await new Promise(resolve => setTimeout(resolve, 150))
          return answer
        },
      })
      const slower = sync({ broadcast: true, outbox: new MemoryStore() })
      await slower.refresh()
      await settle()
      slower.update(rows(slower)[0]!.key, { name: 'Changed first' })
      const sent = slower.flush()
      await new Promise(resolve => setTimeout(resolve, 20))
      await other.refresh()
      other.update(rows(other)[0]!.key, { actionStatus: 'CompletedActionStatus' })
      await other.flush()
      await sent
      await slower.refresh()
      for (let i = 0; i < 5; i++) await settle()
      const both = { name: 'Changed first', actionStatus: 'CompletedActionStatus' }
      expect(JSON.parse(stored()[0]![1].body)).toMatchObject(both)
      expect(rows(other)[0]!.data).toMatchObject(both)
      expect(rows(slower)[0]!.data).toMatchObject(both)
    })

    it('reads again after a read that began too early, also when the other tab is gone', async () => {
      const { other } = await tabs()
      let answer: () => void = () => undefined
      let hold: Promise<void> | undefined
      client = createClient({
        base: BASE,
        persona: PERSONA,
        fetch: async (input, init) => {
          const response = await fake.fetch(input, init)
          if ((init?.method ?? 'GET') === 'GET') await hold
          return response
        },
      })
      const reader = sync({ broadcast: true, outbox: new MemoryStore() })
      await reader.ready
      await reader.refresh()
      await settle()
      // A row of its own that no copy of the other tab names yet, as when that tab is busy.
      const key = [...device.values.keys()].find(one => device.values.get(one)!.includes('"writes"'))!
      const before = JSON.parse(device.values.get(key)!.replace('Shared', 'Changed there')) as { writes: [string, number][] }
      const gone = JSON.stringify({ ...before, writes: [['a tab that is gone', 1]] })
      reader.insert({ ...milk, name: 'Read here' })
      await reader.flush()
      await settle()
      other.close()

      hold = new Promise<void>(resolve => { answer = resolve })
      const read = reader.refresh()
      await new Promise(resolve => setTimeout(resolve, 50))
      // The tab that is gone stored a row and saved its copy last, without the row of this tab.
      const [resource, first] = stored()[0]!
      fake.update(resource, first.body.replace('Shared', 'Changed there'))
      device.values.set(key, gone)
      const channel = new BroadcastChannel(key)
      channel.postMessage('changed')
      await settle()
      channel.close()
      hold = undefined
      answer()
      await read
      await settle()
      expect(names(reader)).toEqual(['Changed there', 'Read here'])

      // That read included the other tab's write, so the same copy asks for no other one.
      device.values.set(key, gone)
      const reads = gets()
      const again = new BroadcastChannel(key)
      again.postMessage('changed')
      await settle()
      again.close()
      expect(gets()).toBe(reads)
      expect(names(reader)).toEqual(['Changed there', 'Read here'])
    })

    it('still lets a row go that the other tab removed after it took it over', async () => {
      const { other, here } = await tabs()
      here.insert({ ...milk, name: 'New here' })
      await here.flush()
      await until(() => names(other).includes('New here'), 'the row in the other tab')
      const reads = gets()
      other.remove(rows(other).find(row => row.data.name === 'New here')!.key)
      await other.flush()
      await until(() => !names(here).includes('New here'), 'the row to go here')
      await settle()
      expect(names(here)).toEqual(['Shared'])
      expect(names(other)).toEqual(['Shared'])
      // The copy names the write of this tab, so it is the newer one and the server is not asked.
      expect(gets()).toBe(reads)
    })
  })

  it('opens from the device copy before the server answers', async () => {
    const first = sync()
    await first.ready
    first.insert(milk)
    await first.flush()
    await new Promise(resolve => setTimeout(resolve, 250))
    first.close()

    fake.offline = true
    const second = sync()
    await second.ready

    expect(names(second)).toEqual(['Buy milk'])
  })

  it('keeps a write made offline and stores it once the server answers again', async () => {
    const synced = sync()
    await synced.ready
    fake.offline = true

    const row = synced.insert(milk)
    await until(() => synced.status(row.key) === 'waiting', 'waiting')
    expect(names(synced)).toEqual(['Buy milk'])

    fake.offline = false
    synced.retryNow()
    await until(() => synced.status(row.key) === 'synced', 'synced')
    expect(stored()).toHaveLength(1)
  })

  /** Whether `flush()` answers within half a second. */
  const flushes = (synced: Synced<Todo>) => Promise.race([
    synced.flush().then(() => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500)),
  ])

  // The outbox sends one change at a time, so the second is never tried while the first waits (THU-1346).
  it('says that a change behind one that waits is waiting too, and flush() answers', async () => {
    const synced = sync()
    await synced.ready
    fake.offline = true
    const first = synced.insert(milk)
    const second = synced.insert({ ...milk, name: 'Buy bread' })
    const heard: string[] = []
    synced.onStatus(() => heard.push(synced.status(second.key)))

    expect(await flushes(synced)).toBe(true)
    expect([synced.status(first.key), synced.status(second.key)]).toEqual(['waiting', 'waiting'])
    expect(heard.at(-1)).toBe('waiting')
    // One made while the others wait: flush() answers once the outbox holds it, so a page may close then.
    const third = synced.insert({ ...milk, name: 'Buy tea' })
    expect(synced.status(third.key)).toBe('waiting')
    expect(await flushes(synced)).toBe(true)
    expect(outboxed()).toBe(3)

    fake.offline = false
    synced.retryNow()
    await until(() => synced.pending() === 0, 'all three stored')
    await synced.flush()
    expect([first, second, third].map(row => synced.status(row.key))).toEqual(['synced', 'synced', 'synced'])
    expect(heard.at(-1)).toBe('synced')
    expect(stored()).toHaveLength(3)
  })

  it('says so too after the page is opened again, until each change is sent (THU-1363)', async () => {
    const first = sync()
    await first.ready
    // Until the device copy is saved.
    await new Promise(resolve => setTimeout(resolve, 250))
    fake.offline = true
    first.insert(milk)
    first.insert({ ...milk, name: 'Buy bread' })
    first.insert({ ...milk, name: 'Buy tea' })
    await first.flush()
    first.close()

    const second = sync()
    const heard: string[][] = []
    const statuses = () => rows(second).map(row => second.status(row.key))
    second.onStatus(() => heard.push(statuses()))
    await second.ready
    await until(() => second.pending() === 3 && rows(second).length === 3, 'the changes to be taken over')
    expect(await flushes(second)).toBe(true)
    expect(statuses()).toEqual(['waiting', 'waiting', 'waiting'])
    expect(heard.at(-1)).toEqual(['waiting', 'waiting', 'waiting'])

    fake.offline = false
    second.retryNow()
    await until(() => heard.at(-1)!.every(status => status === 'synced'), 'the app to hear that all are stored')
    await second.flush()
    expect(statuses()).toEqual(['synced', 'synced', 'synced'])
    expect(stored()).toHaveLength(3)
  })

  it('tells the app so when the browser knows, as the page opens, that the device is offline', async () => {
    const online = new Online()
    online.isOnline = () => false
    const first = sync({ onlineDetector: online })
    await first.ready
    await new Promise(resolve => setTimeout(resolve, 250))
    first.insert(milk)
    await first.flush()
    first.close()

    const second = sync({ onlineDetector: online })
    let heard: string[] = []
    second.onStatus(() => heard = rows(second).map(row => second.status(row.key)))
    await until(() => heard.length > 0, 'the app to hear of the change')
    expect(heard).toEqual(['waiting'])
  })

  it('answers flush() only when the outbox holds a change made while others wait', async () => {
    let isSlow = false
    const slow = {
      get: (key: string) => outbox.get(key),
      set: async (key: string, value: string) => {
        if (isSlow) await new Promise(resolve => setTimeout(resolve, 100))
        await outbox.set(key, value)
      },
      delete: (key: string) => outbox.delete(key),
      keys: () => outbox.keys(),
      clear: () => outbox.clear(),
    }
    const synced = sync({ outbox: slow })
    await synced.ready
    fake.offline = true
    synced.insert(milk)
    await synced.flush()
    isSlow = true
    synced.insert({ ...milk, name: 'Buy bread' })
    await synced.flush()
    expect(outboxed()).toBe(2)
  })

  it('says saving again for a change that is sent after one that waited', async () => {
    const synced = sync()
    await synced.ready
    fake.offline = true
    synced.insert(milk)
    await synced.flush()
    fake.offline = false
    synced.retryNow()
    await until(() => synced.pending() === 0, 'the first stored')

    const later = synced.insert({ ...milk, name: 'Buy bread' })
    expect(synced.status(later.key)).toBe('saving')
    await synced.flush()
    expect(synced.status(later.key)).toBe('synced')
  })

  it('says saving, not waiting, in a tab without an outbox', async () => {
    const online = new Online()
    online.isOnline = () => false
    const synced = sync({ onlineDetector: online, leaderElection: follower })
    await synced.ready
    fake.stall = request => request.method === 'POST'
    const row = synced.insert(milk)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(synced.status(row.key)).toBe('saving')
  })

  it('says that a change is waiting when the browser knows that the device is offline', async () => {
    const online = new Online()
    let isOnline = false
    online.isOnline = () => isOnline
    const synced = sync({ onlineDetector: online })
    const row = synced.insert(milk)
    let heard = synced.status(row.key)
    synced.onStatus(() => heard = synced.status(row.key))

    expect(await flushes(synced)).toBe(true)
    expect(heard).toBe('waiting')
    expect(synced.status(row.key)).toBe('waiting')
    expect(outboxed()).toBe(1)
    expect(stored()).toHaveLength(0)

    isOnline = true
    online.notifyOnline()
    await until(() => synced.status(row.key) === 'synced', 'synced')
    expect(stored()).toHaveLength(1)
  })

  it('sends the change behind one that is refused for good after it waited', async () => {
    const synced = sync()
    await synced.ready
    fake.offline = true
    const first = synced.insert(milk)
    const second = synced.insert({ ...milk, name: 'Buy bread' })
    await synced.flush()

    fake.refuse = request => request.body?.includes('Buy milk') ? { status: 422 } : undefined
    fake.offline = false
    synced.retryNow()
    await until(() => synced.pending() === 0, 'both decided')
    await synced.flush()
    expect([synced.status(first.key), synced.status(second.key)]).toEqual(['failed', 'synced'])
  })

  // A reload while a write is under way: the outbox keeps it, and the next page sends it as soon as the executor
  // starts, before the device copy is read. It must still reach the server (seen in the app scenarios, 21 Nov 2026).
  it('sends a delete that was under way when the page closed, once the page opens again', async () => {
    const first = sync()
    await first.ready
    const row = first.insert(milk)
    await first.flush()
    await new Promise(resolve => setTimeout(resolve, 250))
    fake.stall = request => request.method === 'DELETE'
    first.remove(row.key)
    await until(() => outboxed() > 0, 'the delete in the outbox')
    await new Promise(resolve => setTimeout(resolve, 50))
    first.close()
    fake.stall = undefined

    // A device copy that takes a moment to read, as IndexedDB does when a page opens.
    const second = sync({ store: slowly(device) })
    await second.ready
    await until(() => stored().length === 0, 'the delete stored')
    await second.flush()
    expect(names(second)).toEqual([])
  })

  it('sends a change that was under way when the page closed, once the page opens again', async () => {
    const first = sync()
    await first.ready
    const row = first.insert(milk)
    await first.flush()
    await new Promise(resolve => setTimeout(resolve, 250))
    fake.stall = request => request.method === 'PUT'
    first.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() > 0, 'the change in the outbox')
    await new Promise(resolve => setTimeout(resolve, 50))
    first.close()
    fake.stall = undefined

    const second = sync({ store: slowly(device) })
    await second.ready
    await until(() => stored().some(([, r]) => r.body.includes('Buy oat milk')), 'the change stored')
    await second.flush()
    expect(names(second)).toEqual(['Buy oat milk'])
  })

  // Two quick edits to one row: the second is made while the first is still being stored (THU-547, Docs stuck on Saving).
  it('stores a change made while an earlier change to the same row is still being stored', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    let held = 0
    const slowFetch: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (method === 'PUT' && String(init?.body ?? '').includes('Buy oat milk') && held++ === 0) await gate
      return fake.fetch(input, init)
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch: slowFetch })
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()

    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => held === 1, 'the first change under way')
    synced.update(row.key, { name: 'Buy soy milk' })
    expect(synced.status(row.key)).toBe('saving')
    release()

    await until(() => synced.status(row.key) === 'synced', 'synced')
    const [, resource] = stored()[0]!
    expect(JSON.parse(resource.body)).toMatchObject({ name: 'Buy soy milk' })
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy soy milk')
  })

  // An update made while the row's insert is still being stored (THU-547): the insert's answer must not undo it.
  // A tab that does not lead gets no outbox, and its writes are plain transactions that TanStack runs at once: that is
  // how a browser lost the change, where these tests had always led.
  it.each([
    ['a single insert', false, true, leader],
    ['an insert inside batch()', true, true, leader],
    ['a single insert, at once', false, false, leader],
    ['a single insert, in a tab that does not lead', false, true, follower],
    ['an insert inside batch(), in a tab that does not lead', true, true, follower],
    ['an insert inside batch(), at once, in a tab that does not lead', true, false, follower],
  ])('keeps a change made while %s is still being stored', async (_, inBatch, wait, election) => {
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    let held = 0
    const slowFetch: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (method === 'POST' && String(init?.body ?? '').includes('Buy milk') && held++ === 0) {
        const answer = await fake.fetch(input, init)
        await gate
        return answer
      }
      return fake.fetch(input, init)
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch: slowFetch })
    const synced = sync({ leaderElection: election })
    await synced.ready
    let key = ''
    if (inBatch) {
      synced.batch(() => {
        key = synced.insert(milk).key
        synced.insert({ ...milk, name: 'Buy bread' })
      })
    }
    else {
      key = synced.insert(milk).key
    }
    if (wait) await until(() => held === 1, 'the insert under way')
    synced.update(key, { name: 'Buy oat milk' })
    expect(synced.rows.get(synced.currentKey(key))?.data.name).toBe('Buy oat milk')
    release()

    await synced.flush()
    await until(() => synced.status(key) === 'synced', 'synced')
    const resource = stored().map(([, r]) => JSON.parse(r.body) as Record<string, unknown>).find(body => body['@id'] === '' && String(body.name).includes('milk'))
    expect(resource).toMatchObject({ name: 'Buy oat milk' })
    expect(synced.rows.get(synced.currentKey(key))?.data.name).toBe('Buy oat milk')
  })

  // TanStack's default lock is one per origin, so the second sync of a page never led (THU-547).
  it('elects a leading tab per sync, not one per page', async () => {
    const names: string[] = []
    const locks = {
      request: async (name: string, ...rest: unknown[]) => {
        names.push(name)
        const callback = rest.at(-1) as (lock: unknown) => unknown
        return callback({ name })
      },
    }
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
    try {
      const tasks = sync({ leaderElection: undefined })
      const lists = sync({ leaderElection: undefined, container: 'Lists' })
      await Promise.all([tasks.ready, lists.ready])
      // Besides the page's one lock for the event stream.
      const distinct = [...new Set(names)].filter(name => name !== 'hypersona event stream')
      expect(distinct).toHaveLength(2)
      expect(distinct.every(name => name.startsWith('hypersona-leader '))).toBe(true)
    }
    finally {
      delete (navigator as { locks?: unknown }).locks
    }
  })

  // Where Web Locks are missing, tabs elect over a BroadcastChannel, again one channel per sync.
  it('elects over a channel per sync where Web Locks are missing', async () => {
    const names: string[] = []
    class Channel {
      constructor(name: string) { names.push(name) }
      addEventListener() { /* no other tab speaks */ }
      removeEventListener() { /* nothing to remove */ }
      postMessage() { /* no other tab listens */ }
      close() { /* nothing to close */ }
    }
    const original = globalThis.BroadcastChannel
    const page = withoutWebLocks()
    globalThis.BroadcastChannel = Channel as unknown as typeof BroadcastChannel
    try {
      const tasks = sync({ leaderElection: undefined })
      const lists = sync({ leaderElection: undefined, container: 'Lists' })
      await Promise.all([tasks.ready, lists.ready])
      const distinct = [...new Set(names)]
      expect(distinct).toHaveLength(2)
      expect(distinct.every(name => name.startsWith('hypersona-leader '))).toBe(true)
    }
    finally {
      globalThis.BroadcastChannel = original
      page.restore()
    }
  })

  // With neither, TanStack picks for itself, and the sync still stores what it is given.
  it('still syncs where a page has neither Web Locks nor BroadcastChannel', async () => {
    const original = globalThis.BroadcastChannel
    const page = withoutWebLocks()
    Reflect.deleteProperty(globalThis, 'BroadcastChannel')
    try {
      const synced = sync({ leaderElection: undefined })
      await synced.ready
      const key = synced.insert(milk).key
      await synced.flush()
      await until(() => synced.status(key) === 'synced', 'synced')
      expect(stored().some(([, r]) => (JSON.parse(r.body) as Record<string, unknown>)['@id'] === '')).toBe(true)
    }
    finally {
      globalThis.BroadcastChannel = original
      page.restore()
    }
  })

  it('shows a row as saving until the last of its quick changes is stored', async () => {
    const gates: (() => void)[] = []
    let reached = 0
    const slowFetch: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (method === 'PUT' && /Buy (oat|soy) milk/u.test(String(init?.body ?? ''))) {
        reached++
        await new Promise<void>(resolve => gates.push(resolve))
      }
      return fake.fetch(input, init)
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch: slowFetch })
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()

    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => reached === 1, 'the first change under way')
    synced.update(row.key, { name: 'Buy soy milk' })
    gates[0]!()
    await until(() => stored().some(([, r]) => r.body.includes('Buy oat milk')), 'the first change stored')
    await until(() => reached === 2, 'the second change under way')
    // The first one is stored; the row is not, as the second is still on its way.
    expect(synced.status(row.key)).toBe('saving')
    gates[1]!()
    await until(() => synced.status(row.key) === 'synced', 'synced')
    expect(stored().some(([, r]) => r.body.includes('Buy soy milk'))).toBe(true)
  })

  it('stores changes of one row in the order they were made', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()

    for (const name of ['Buy oat milk', 'Buy soy milk', 'Buy rice milk']) synced.update(row.key, { name })
    await until(() => synced.status(row.key) === 'synced', 'synced')

    const bodies = fake.requests.filter(request => request.method === 'PUT' && request.body?.includes('milk')).map(request => /Buy \w+ milk/u.exec(request.body!)?.[0])
    expect(bodies).toEqual([...bodies].sort((a, b) => ['Buy oat milk', 'Buy soy milk', 'Buy rice milk'].indexOf(a!) - ['Buy oat milk', 'Buy soy milk', 'Buy rice milk'].indexOf(b!)))
    expect(bodies.at(-1)).toBe('Buy rice milk')
    expect(JSON.parse(stored()[0]![1].body)).toMatchObject({ name: 'Buy rice milk' })
  })

  it('puts a change back when the outbox could not keep it, instead of staying on saving', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const set = outbox.set.bind(outbox)
    let refused = 0
    outbox.set = async (key: string, value: string) => {
      if (refused++ === 0) throw new Error('The transaction was aborted')
      return set(key, value)
    }

    synced.update(row.key, { name: 'Buy oat milk' })

    await until(() => synced.status(row.key) === 'synced' && stored().some(([, r]) => r.body.includes('Buy oat milk')), 'the change stored')
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy oat milk')
  })

  it('does not put a refused change back over a newer one', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const set = outbox.set.bind(outbox)
    let refused = 0
    outbox.set = async (key: string, value: string) => {
      if (refused++ === 0) {
        // The newer change is made while the older one is being refused.
        synced.update(row.key, { name: 'Buy oat milk, and soy' })
        throw new Error('The transaction was aborted')
      }
      return set(key, value)
    }

    synced.update(row.key, { name: 'Buy oat milk' })

    await until(() => synced.status(row.key) === 'synced', 'synced')
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(synced.status(row.key)).toBe('synced')
    expect(JSON.parse(stored()[0]![1].body)).toMatchObject({ name: 'Buy oat milk, and soy' })
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy oat milk, and soy')
  })

  it('keeps a refused change to one property when a newer change to another was made on top of it', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const set = outbox.set.bind(outbox)
    let refused = 0
    outbox.set = async (key: string, value: string) => {
      if (refused++ === 0) {
        synced.update(row.key, { actionStatus: 'CompletedActionStatus' })
        throw new Error('The transaction was aborted')
      }
      return set(key, value)
    }

    synced.update(row.key, { name: 'Buy oat milk' })

    await until(() => synced.status(row.key) === 'synced', 'synced')
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(JSON.parse(stored()[0]![1].body)).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
    expect(synced.rows.get(synced.currentKey(row.key))?.data).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
  })

  it('does not replay a refused batch over a row changed since', async () => {
    const synced = sync()
    await synced.ready
    const x = synced.insert(milk)
    const y = synced.insert({ ...milk, name: 'Buy bread' })
    await synced.flush()
    const set = outbox.set.bind(outbox)
    let refused = 0
    outbox.set = async (key: string, value: string) => {
      if (refused++ === 0) {
        synced.update(y.key, { name: 'Buy rye bread' })
        throw new Error('The transaction was aborted')
      }
      return set(key, value)
    }

    synced.batch(() => {
      synced.update(x.key, { name: 'Buy oat milk' })
      synced.update(y.key, { name: 'Buy white bread' })
    })

    await until(() => synced.status(y.key) === 'synced', 'the newer change stored')
    await new Promise(resolve => setTimeout(resolve, 600))
    const bodies = stored().map(([, r]) => r.body)
    expect(bodies.some(body => body.includes('Buy rye bread'))).toBe(true)
    expect(bodies.some(body => body.includes('Buy white bread'))).toBe(false)
    expect(synced.rows.get(synced.currentKey(y.key))?.data.name).toBe('Buy rye bread')
    // The refused change to the other row is reported, not replayed with the batch.
    expect(synced.status(x.key)).toBe('failed')
  })

  it('says a change was not saved when the outbox keeps refusing it, and sends it on retry', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const set = outbox.set.bind(outbox)
    let refusing = true
    outbox.set = async (key: string, value: string) => {
      if (refusing) throw new Error('The transaction was aborted')
      return set(key, value)
    }

    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => synced.status(row.key) === 'failed', 'failed')
    expect(synced.failure(row.key)?.detail).toContain('aborted')

    refusing = false
    synced.retry(row.key)
    await until(() => synced.status(row.key) === 'synced', 'synced')
    expect(stored().some(([, r]) => r.body.includes('Buy oat milk'))).toBe(true)
  })

  it('does not store a second row when the answer to a create was lost', async () => {
    const synced = sync()
    await synced.ready
    fake.loseAnswers = true

    const row = synced.insert(milk)
    await until(() => synced.status(row.key) === 'waiting', 'waiting')
    fake.loseAnswers = false
    synced.retryNow()
    await until(() => synced.status(row.key) === 'synced', 'synced')

    expect(stored()).toHaveLength(1)
  })

  // The answer to a repeated create has the ETag of the row as it is now, whoever changed it (THU-1244).
  describe('when the answer to a create was lost and someone else came by before the next try', () => {
    /** A row that is stored here without this sync hearing so. */
    const unheard = async () => {
      const synced = sync()
      await synced.ready
      fake.loseAnswers = true
      const row = synced.insert(milk)
      await until(() => synced.status(row.key) === 'waiting', 'waiting')
      fake.loseAnswers = false
      return { synced, resource: stored()[0]![0] }
    }
    const sentAgain = async (synced: Synced<Todo>) => {
      synced.retryNow()
      await until(() => synced.pending() === 0, 'the create to be answered')
    }

    it('shows what they changed, and does not write over it', async () => {
      const { synced, resource } = await unheard()
      const there = fake.resources.get(resource)!
      await fake.fetch(resource, {
        method: 'PUT', headers: { 'Content-Type': there.mediaType, 'If-Match': `"${there.version}"` }, body: there.body.replace('Buy milk', 'Buy oat milk'),
      })
      await sentAgain(synced)
      expect(names(synced)).toEqual(['Buy oat milk'])

      synced.update(rows(synced)[0]!.key, { actionStatus: 'CompletedActionStatus' })
      await synced.flush()
      expect(stored()).toHaveLength(1)
      expect(JSON.parse(stored()[0]![1].body)).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
    })

    it('drops the row when they removed it', async () => {
      const { synced, resource } = await unheard()
      fake.resources.delete(resource)
      await sentAgain(synced)
      await synced.refresh()
      expect(names(synced)).toEqual([])
      expect(stored()).toEqual([])
    })
  })

  // TanStack DB holds back what is read while a write waits for its next try, for as long as that takes (THU-1221).
  describe('while a write waits for a new try', () => {
    const add = (name: string) => fake.add({
      kind: 'data', parent: fake.folder('Todos'), mediaType: 'application/ld+json', conformsTo: [SHAPE],
      body: JSON.stringify({ '@context': `${BASE}/shapes/todo/1.0.0/Todo.context.jsonld`, '@id': '', '@type': 'Todo', ...milk, name }),
    })
    const busy = () => {
      fake.refuse = request => request.method === 'GET' || request.url.includes('search') ? undefined : { status: 503, detail: 'Busy' }
    }

    it('shows what another app stored, and keeps the change made here', async () => {
      add('Call the vet')
      const synced = sync()
      await synced.ready
      busy()
      synced.update(rows(synced)[0]!.key, { name: 'Call the vet today' })
      await until(() => synced.status(rows(synced)[0]!.key) === 'waiting', 'waiting')

      add('Water the plants')
      await synced.refresh()
      expect(names(synced)).toEqual(['Call the vet today', 'Water the plants'])

      fake.refuse = undefined
      synced.retryNow()
      await synced.flush()
      await until(() => synced.pending() === 0, 'the change stored')
      expect(names(synced)).toEqual(['Call the vet today', 'Water the plants'])
      expect(stored()).toHaveLength(2)
    })

    it('takes away what another app removed', async () => {
      const gone = add('Call the vet')
      const synced = sync()
      await synced.ready
      busy()
      const mine = synced.insert(milk)
      await until(() => synced.status(mine.key) === 'waiting', 'waiting')

      fake.resources.delete(gone)
      await synced.refresh()
      expect(names(synced)).toEqual(['Buy milk'])
    })

    it('has every row when a first load is ready', async () => {
      for (let i = 0; i < 5; i++) add(`Number ${i}`)
      busy()
      let read: () => void = () => undefined
      const waited = new Promise<void>(resolve => { read = resolve })
      client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'GET') await waited
        return fake.fetch(input, init)
      } })
      const synced = sync()
      await new Promise(resolve => setTimeout(resolve, 50))
      const mine = synced.insert(milk)
      read()
      await synced.ready
      await until(() => synced.status(mine.key) === 'waiting', 'waiting')
      expect(synced.status(mine.key)).toBe('waiting')
      expect(names(synced)).toEqual(['Buy milk', 'Number 0', 'Number 1', 'Number 2', 'Number 3', 'Number 4'])
    })

    it('shows the rows and the change of an earlier visit when the page opens offline', async () => {
      add('Call the vet')
      const first = sync()
      await first.ready
      busy()
      const mine = first.insert(milk)
      await until(() => first.status(mine.key) === 'waiting', 'waiting')
      await new Promise(resolve => setTimeout(resolve, 250))
      first.close()

      fake.offline = true
      const second = sync()
      await second.ready
      expect(names(second)).toEqual(['Buy milk', 'Call the vet'])
    })

    it('shows a new row once when it was stored and the answer was lost', async () => {
      const synced = sync()
      await synced.ready
      fake.loseAnswers = true
      const mine = synced.insert(milk)
      await until(() => synced.status(mine.key) === 'waiting', 'waiting')
      fake.loseAnswers = false
      busy()

      await synced.refresh()
      expect(names(synced)).toEqual(['Buy milk'])

      fake.refuse = undefined
      synced.retryNow()
      await until(() => synced.status(mine.key) === 'synced', 'synced')
      await until(() => synced.currentKey(mine.key) !== mine.key, 'the new key')
      expect(names(synced)).toEqual(['Buy milk'])
      expect(stored()).toHaveLength(1)
    })

    it('shows a like row of another app once the write is stored', async () => {
      const synced = sync()
      await synced.ready
      busy()
      const mine = synced.insert(milk)
      await until(() => synced.status(mine.key) === 'waiting', 'waiting')
      add('Buy milk')
      await synced.refresh()

      fake.refuse = undefined
      synced.retryNow()
      await until(() => rows(synced).length === 2, 'both rows')
      expect(names(synced)).toEqual(['Buy milk', 'Buy milk'])
      expect(stored()).toHaveLength(2)
    })

    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

    // The difference between the two reads decides which copy each tab sees first (HYP-479).
    it.each([0, 2, 4, 13])('keeps a row in the other tab when this one leaves it out and reads %i ms later', async (later) => {
      const here = sync({ broadcast: true, outbox: new MemoryStore() })
      const other = sync({ broadcast: true, outbox: new MemoryStore() })
      await Promise.all([here.ready, other.ready])
      await wait(300)
      busy()
      const mine = here.insert(milk)
      await until(() => here.status(mine.key) === 'waiting', 'waiting')
      add('Buy milk')
      await Promise.all([other.refresh(), wait(later).then(() => here.refresh())])
      expect(names(other)).toEqual(['Buy milk'])
      await wait(700)
      expect(names(here)).toEqual(['Buy milk'])
      expect(names(other)).toEqual(['Buy milk'])
    })

    it('shows a like row of another app when the waiting one is refused for good', async () => {
      const synced = sync()
      await synced.ready
      busy()
      const mine = synced.insert(milk)
      await until(() => synced.status(mine.key) === 'waiting', 'waiting')
      add('Buy milk')
      await synced.refresh()
      fake.refuse = request => request.method === 'POST' && !request.url.includes('search') ? { status: 403, detail: 'No' } : undefined
      synced.retryNow()
      await until(() => synced.status(mine.key) === 'failed', 'failed')
      await wait(500)
      expect(names(synced)).toEqual(['Buy milk'])
    })

    it('lets a row be changed after the person changed both it and its stored copy', async () => {
      const synced = sync()
      await synced.ready
      fake.loseAnswers = true
      const mine = synced.insert(milk)
      await until(() => synced.status(mine.key) === 'waiting', 'waiting')
      fake.loseAnswers = false
      busy()
      synced.update(mine.key, { name: 'Buy oat milk' })
      await synced.refresh()
      const copy = rows(synced).find(row => row.data.name === 'Buy milk')!
      synced.update(copy.key, { actionStatus: 'CompletedActionStatus' })
      await wait(50)
      fake.refuse = undefined
      synced.retryNow()
      await until(() => synced.pending() === 0, 'all stored')
      await wait(500)
      expect(names(synced)).toEqual(['Buy oat milk'])
      expect(synced.currentKey(copy.key)).toBe(rows(synced)[0]!.key)
      synced.update(rows(synced)[0]!.key, { name: 'Buy oat milk today' })
      await synced.flush()
      expect(names(synced)).toEqual(['Buy oat milk today'])
    })
  })

  // THU-481: a to-do another app stored with a property this shape does not name keeps it when it is ticked, renamed
  // or moved, also when the other app changes it again while this device's change is on its way.
  // A kind of thousands of documents is read one request each, so the rows show while the rest comes in (THU-1209).
  describe('a first load that takes a while', () => {
    let home: string
    /** Addresses of the documents, in the order they were stored. */
    let documents: string[]
    /** Addresses read so far, in order. */
    let asked: string[]
    /** Lets this many documents be read; the others wait. */
    let allow: (count: number) => void
    /** What the answer to an insert waits for. */
    let inserted: Promise<void> | undefined
    /** What listing the folder waits for. */
    let listing: Promise<void> | undefined

    const store = (count: number, body: (index: number) => object, parent = home) => {
      for (let i = 0; i < count; i++) {
        documents.push(fake.add({ kind: 'data', parent, body: JSON.stringify({ '@context': `${BASE}/shapes/todo/1.0.0/Todo.context.jsonld`, '@id': '', '@type': 'Todo', ...milk, ...body(i) }), mediaType: 'application/ld+json', conformsTo: [SHAPE] }))
      }
    }

    beforeEach(() => {
      home = fake.folder('Todos')
      documents = []
      asked = []
      inserted = undefined
      listing = undefined
      let allowed = 0
      const waiting: (() => void)[] = []
      allow = (count) => {
        allowed += count
        waiting.splice(0, count).forEach(go => go())
      }
      const gated: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET' && documents.includes(url)) {
          asked.push(url)
          // The first rows show 200 ms after the first load began, so each document takes a while here.
          if (allowed-- <= 0) await new Promise<void>(resolve => waiting.push(resolve))
          await new Promise(resolve => setTimeout(resolve, 250))
        }
        if (method === 'GET' && url === home) await listing
        const answer = await fake.fetch(input, init)
        if (method === 'POST' && !url.includes('search')) await inserted
        return answer
      }
      client = createClient({ base: BASE, persona: PERSONA, fetch: gated })
    })

    /** Whether `ready` has resolved, without waiting for it. */
    const settled = (synced: Synced<Todo>) => {
      let done = false
      void synced.ready.then(() => { done = true }, () => undefined)
      return () => done
    }

    it('shows the last changed first, before the rest is in, and is ready when all are', async () => {
      store(20, i => ({ name: `Number ${String(i).padStart(2, '0')}` }))
      const synced = sync()
      const ready = settled(synced)
      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      expect(names(synced)).toEqual(['Number 14', 'Number 15', 'Number 16', 'Number 17', 'Number 18', 'Number 19'])
      expect(ready()).toBe(false)
      expect(synced.fresh).toBe(false)

      allow(14)
      await synced.ready
      expect(rows(synced)).toHaveLength(20)
      expect(synced.fresh).toBe(true)
      expect(asked).toHaveLength(20)
    })

    it('shows the folder of a row that arrived', async () => {
      const list = fake.folder('Groceries', home)
      store(8, i => ({ name: `Number ${i}` }), list)
      const synced = sync({ folders: true })
      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      expect([...synced.folders.values()]).toMatchObject([{ key: list, container: list, title: 'Groceries' }])
      expect(rows(synced).every(row => row.folder === list)).toBe(true)
      allow(2)
      await synced.ready
      expect(synced.folders.size).toBe(1)
    })

    it('keeps a change to a row that arrived, and does not read the rows it has again', async () => {
      store(12, i => ({ name: `Number ${i}` }))
      const synced = sync()
      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      const row = rows(synced).find(each => each.data.name === 'Number 9')!
      synced.update(row.key, { name: 'Changed here' })
      const mine = synced.insert({ ...milk, name: 'Added here' })
      await until(() => synced.status(row.key) === 'synced' && synced.status(mine.key) === 'synced', 'both stored')

      allow(100)
      await until(() => synced.fresh, 'the whole kind')
      expect(rows(synced)).toHaveLength(13)
      expect(names(synced)).toContain('Changed here')
      expect(names(synced)).not.toContain('Number 9')
      expect(names(synced).filter(name => name === 'Added here')).toHaveLength(1)
      expect(new Set(rows(synced).map(each => each.resource)).size).toBe(13)
      // Every document once, and the changed one again, since its stamp is new.
      expect(asked.filter(url => url !== row.resource)).toHaveLength(11)
    })

    it('goes on from the rows it had when the page closed halfway, and is ready only when all are in', async () => {
      store(12, i => ({ name: `Number ${i}` }))
      const first = sync()
      allow(6)
      await until(() => rows(first).length >= 6, 'the first rows')
      const row = rows(first)[0]!
      first.update(row.key, { actionStatus: 'CompletedActionStatus' })
      await until(() => first.status(row.key) === 'synced', 'the change stored')
      await until(() => device.values.size > 0 && [...device.values.values()].some(text => text.includes('"partial":true')), 'the rows so far saved')
      first.close()
      const before = asked.length

      const second = sync()
      const ready = settled(second)
      await until(() => rows(second).length >= 6, 'the rows of the copy')
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(ready()).toBe(false)
      allow(100)
      await second.ready
      expect(rows(second)).toHaveLength(12)
      // The six that were missing, and the changed one, whose stamp this device did not know.
      expect(new Set(asked.slice(before)).size).toBeLessThanOrEqual(7)

      await until(() => [...device.values.values()].every(text => !text.includes('"partial":true')), 'the whole copy saved')
    })

    // THU-1209: a server can send the documents along with a page of the search, so nothing is read one by one.
    describe('from a server that sends the documents along', () => {
      const searches = () => fake.requests.filter(request => request.url.includes('search') && (request.headers.get('Accept') ?? '').startsWith('multipart/related'))

      beforeEach(() => {
        fake.searchDocuments = true
      })

      it('shows every row without reading a document by itself', async () => {
        store(250, i => ({ name: `Number ${i}, été 🥛` }))
        const synced = sync()
        await synced.ready
        expect(rows(synced)).toHaveLength(250)
        expect(names(synced)).toContain('Number 7, été 🥛')
        expect(synced.fresh).toBe(true)
        expect(asked).toEqual([])
        expect(searches()).toHaveLength(3)

        // The row can be changed with the tag that came along, and is not read again.
        const row = rows(synced).find(each => each.data.name.startsWith('Number 7,'))!
        synced.update(row.key, { name: 'Changed here' })
        await synced.flush()
        expect(synced.status(row.key)).toBe('synced')
        expect(asked).toEqual([])
      })

      it('reads a document by itself when it did not come along', async () => {
        store(12, i => ({ name: `Number ${i}` }))
        fake.leftOut.add(documents[3]!).add(documents[8]!)
        allow(2)
        const synced = sync()
        await synced.ready
        expect(rows(synced)).toHaveLength(12)
        expect([...asked].sort()).toEqual([documents[3], documents[8]].sort())
      })

      it('waits when the server has too much to do, and does not read one by one instead', async () => {
        store(12, i => ({ name: `Number ${i}` }))
        fake.busy = 1
        const began = Date.now()
        const synced = sync()
        await synced.ready
        expect(Date.now() - began).toBeGreaterThanOrEqual(1000)
        expect(rows(synced)).toHaveLength(12)
        expect(asked).toEqual([])
      })

      it('reads one by one when the answer is cut off', async () => {
        store(12, i => ({ name: `Number ${i}` }))
        fake.cutOff = true
        allow(12)
        const synced = sync()
        await synced.ready
        expect(rows(synced)).toHaveLength(12)
        expect(new Set(asked).size).toBe(12)
        expect(searches()).toHaveLength(1)
      })

      it('stops waiting when it is closed', async () => {
        store(3, i => ({ name: `Number ${i}` }))
        fake.busy = 1
        const synced = sync()
        await until(() => fake.busy === 0, 'the server said it is busy')
        synced.close()
        await new Promise(resolve => setTimeout(resolve, 1300))
        expect(searches()).toHaveLength(1)
        expect(asked).toEqual([])
      })

      it('keeps a change made while the rest comes in', async () => {
        store(150, i => ({ name: `Number ${i}` }))
        let second: () => void = () => undefined
        const held = new Promise<void>(resolve => { second = resolve })
        client = createClient({
          base: BASE,
          persona: PERSONA,
          fetch: async (input, init) => {
            if (String(input instanceof Request ? input.url : input).includes('after=')) await held
            return fake.fetch(input, init)
          },
        })
        const synced = sync()
        await until(() => rows(synced).length >= 100, 'the first page')
        expect(synced.fresh).toBe(false)
        const row = rows(synced)[0]!
        synced.update(row.key, { name: 'Changed here' })
        await until(() => synced.status(row.key) === 'synced', 'the change stored')
        second()
        await synced.ready
        expect(rows(synced)).toHaveLength(150)
        expect(names(synced).filter(name => name === 'Changed here')).toHaveLength(1)
      })

      it('shows the folder of a row that came along', async () => {
        const list = fake.folder('Groceries', home)
        store(8, i => ({ name: `Number ${i}` }), list)
        const synced = sync({ folders: true })
        await synced.ready
        expect(rows(synced)).toHaveLength(8)
        expect(rows(synced).every(row => row.folder === list)).toBe(true)
        expect(asked).toEqual([])
      })

      it('asks for no documents once it has the kind', async () => {
        store(3, i => ({ name: `Number ${i}` }))
        const synced = sync()
        await synced.ready
        const before = searches().length
        store(1, () => ({ name: 'Added elsewhere' }))
        allow(1)
        await synced.refresh()
        expect(names(synced)).toContain('Added elsewhere')
        expect(searches()).toHaveLength(before)
      })

      it('reads one by one from a server that answers with the page alone', async () => {
        fake.searchDocuments = false
        store(3, i => ({ name: `Number ${i}` }))
        allow(3)
        const synced = sync()
        await synced.ready
        expect(rows(synced)).toHaveLength(3)
        expect(asked).toHaveLength(3)
      })
    })

    /** Holds the answer to an insert, which the server stores at once, until released. */
    const holdInsert = () => {
      let release: () => void = () => undefined
      inserted = new Promise<void>(resolve => { release = resolve })
      return () => release()
    }

    it('is ready with every row when a write still runs as the read ends, and reads no row twice', async () => {
      store(12, i => ({ name: `Number ${i}` }))
      const release = holdInsert()
      const synced = sync()
      const ready = settled(synced)
      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      const mine = synced.insert({ ...milk, name: 'Added here' })
      await until(() => stored().length === 13, 'the insert at the server')
      allow(100)
      await until(() => asked.length === 12, 'every document asked for')
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(ready()).toBe(false)
      release()

      await synced.ready
      expect(rows(synced)).toHaveLength(13)
      expect(synced.fresh).toBe(true)
      expect(synced.status(mine.key)).toBe('synced')
      expect(asked).toHaveLength(12)
    })

    it('does not bring back a row that was added and removed while the rest was read', async () => {
      store(12, i => ({ name: `Number ${i}` }))
      const release = holdInsert()
      const synced = sync()
      // Stored before the folder is listed, so this read brings the new row too.
      let list: () => void = () => undefined
      listing = new Promise<void>(resolve => { list = resolve })
      const mine = synced.insert({ ...milk, name: 'Added here' })
      await until(() => stored().length === 13, 'the insert at the server')
      list()
      await until(() => asked.length > 0, 'the first documents asked for')
      synced.remove(mine.key)
      await new Promise(resolve => setTimeout(resolve, 300))
      release()
      await until(() => stored().length === 12, 'the remove at the server')
      await until(() => synced.pending() === 0, 'both writes done')

      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      expect(names(synced)).not.toContain('Added here')
      allow(100)
      await synced.ready
      expect(names(synced)).not.toContain('Added here')
      expect(rows(synced)).toHaveLength(12)
    })

    it('keeps the key a row was first shown with when two documents have one @id', async () => {
      store(8, i => ({ name: `Number ${i}`, ...(i === 0 || i === 7 ? { '@id': 'urn:uuid:same' } : {}) }))
      const synced = sync()
      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      expect(synced.rows.get('urn:uuid:same')?.data.name).toBe('Number 7')
      allow(2)
      await synced.ready
      expect(synced.rows.get('urn:uuid:same')?.data.name).toBe('Number 7')
      expect(synced.rows.get(documents[0]!)?.data.name).toBe('Number 0')
    })

    it('shows a reference by the key of its row once that row is in', async () => {
      type Step = Todo & { stepOf?: string }
      const stepShape = { ...todoShape, properties: { ...todoShape.properties, stepOf: { iri: 'https://hypersona.org/ns/todo#stepOf', kind: 'string' as const, required: false } } }
      fake.context = fake.context.replace('"name":"https://schema.org/name"', '"name":"https://schema.org/name","stepOf":"https://hypersona.org/ns/todo#stepOf"')
      store(1, () => ({ '@id': 'urn:uuid:parent', 'name': 'Parent' }))
      store(6, i => ({ name: `Step ${i}`, stepOf: documents[0] }))
      const synced = openSync<Step>(client, stepShape, { container: 'Todos', store: device, outbox, leaderElection: leader, onlineDetector: new Online(), refreshEvery: 0, broadcast: false, references: ['stepOf'] })
      open.push(synced)
      const steps = () => [...synced.rows.values()].filter(row => row.data.name.startsWith('Step'))
      allow(6)
      await until(() => steps().length === 6, 'the steps')
      expect(steps().map(row => row.data.stepOf)).toEqual(Array.from({ length: 6 }, () => documents[0]))
      allow(1)
      await synced.ready
      expect(steps().map(row => row.data.stepOf)).toEqual(Array.from({ length: 6 }, () => 'urn:uuid:parent'))
    })

    it('shows what it read when the network fails halfway, and reads only the rest later', async () => {
      store(12, i => ({ name: `Number ${i}` }))
      const synced = sync()
      const failed = synced.ready.then(() => false, () => true)
      allow(6)
      await until(() => rows(synced).length >= 6, 'the first rows')
      fake.offline = true
      allow(6)
      expect(await failed).toBe(true)
      expect(rows(synced)).toHaveLength(6)
      fake.offline = false
      const before = asked.length
      allow(100)
      await synced.refresh()
      expect(rows(synced)).toHaveLength(12)
      expect(asked.length - before).toBe(6)
    })
  })

  describe('what a document holds outside the shape', () => {
    const MOOD = 'https://example.org/vocab#mood'
    const elsewhere = (body: string, mood: string) => JSON.stringify({ ...JSON.parse(body) as Record<string, unknown>, [MOOD]: [{ '@value': mood }] })
    const moodOf = (resource: string) => (JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>)[MOOD]

    it('keeps it when a row is ticked and renamed', async () => {
      const synced = sync()
      await synced.ready
      const row = synced.insert(milk)
      await synced.flush()
      const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
      fake.update(resource, elsewhere(fake.resources.get(resource)!.body, 'calm'))
      await synced.refresh()

      synced.update(row.key, { actionStatus: 'CompletedActionStatus' })
      synced.update(row.key, { name: 'Buy oat milk' })
      await synced.flush()

      expect(synced.status(row.key)).toBe('synced')
      expect(moodOf(resource)).toEqual([{ '@value': 'calm' }])
      expect(JSON.parse(fake.resources.get(resource)!.body)).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
    })

    it('keeps what the other app stored since, in the merge after a refused If-Match', async () => {
      const synced = sync()
      await synced.ready
      const row = synced.insert(milk)
      await synced.flush()
      const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
      // Not read by this device: its update is refused with 412, and the merge reads it.
      fake.update(resource, elsewhere(fake.resources.get(resource)!.body, 'busy'))

      synced.update(row.key, { name: 'Buy oat milk' })
      await synced.flush()

      expect(synced.status(row.key)).toBe('synced')
      expect(moodOf(resource)).toEqual([{ '@value': 'busy' }])
      expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy oat milk')
    })

    it('keeps it in the copy when a row is moved with insert({ from })', async () => {
      const synced = sync()
      await synced.ready
      const row = synced.insert(milk)
      await synced.flush()
      const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
      fake.update(resource, elsewhere(fake.resources.get(resource)!.body, 'calm'))
      await synced.refresh()

      let copy = ''
      synced.batch(() => {
        copy = synced.insert(synced.rows.get(synced.currentKey(row.key))!.data, { from: row.key }).key
        synced.remove(row.key)
      })
      await synced.flush()

      expect(fake.resources.has(resource)).toBe(false)
      expect(moodOf(synced.rows.get(synced.currentKey(copy))!.resource!)).toEqual([{ '@value': 'calm' }])
    })
  })

  it('merges a change made elsewhere to another property without asking', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    // An agent sets a due date; this device has not read it yet.
    const agent = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...agent, actionStatus: 'CompletedActionStatus', endTime: now }))

    synced.update(row.key, { name: 'Buy oat milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    const body = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    expect(body.name).toBe('Buy oat milk')
    expect(body.actionStatus).toBe('CompletedActionStatus')
    expect(synced.rows.get(synced.currentKey(row.key))?.data).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus', endTime: now })
  })

  // An agent may store a document whose node is a blank node. jsonld.js labels it `b0` in every document, without `_:`,
  // so the label is no key, and written back as `@id` it would name the address `../b0` (seen on production, 2 Dec 2026).
  it('keys a stored blank node by its resource and names it with the resource when it changes', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const stored = fake.resources.get(synced.rows.get(synced.currentKey(row.key))!.resource!)!
    const { '@id': _id, ...blank } = JSON.parse(stored.body) as Record<string, unknown>
    const walk = fake.add({ kind: 'data', parent: stored.parent!, body: JSON.stringify({ ...blank, name: 'Walk the dog' }), mediaType: 'application/ld+json', conformsTo: [todoShape.iri] })
    const feed = fake.add({ kind: 'data', parent: stored.parent!, body: JSON.stringify({ ...blank, name: 'Feed the cat' }), mediaType: 'application/ld+json', conformsTo: [todoShape.iri] })
    await synced.refresh()

    const keyOf = (name: string) => [...synced.rows.values()].find(r => r.data.name === name)?.key
    expect(keyOf('Walk the dog')).toBe(walk)
    expect(keyOf('Feed the cat')).toBe(feed)

    synced.update(walk, { name: 'Walk the dog twice' })
    await synced.flush()
    expect(JSON.parse(fake.resources.get(walk)!.body)).toMatchObject({ '@id': '', name: 'Walk the dog twice' })
  })

  it('keeps the stored value when both sides changed the same property, and useMine writes mine', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))

    synced.update(row.key, { name: 'Buy soy milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('conflict')
    expect(synced.conflict(row.key)?.mine).toEqual({ name: 'Buy soy milk' })
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy oat milk')

    synced.useMine(row.key)
    await synced.flush()
    expect(synced.status(row.key)).toBe('synced')
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy soy milk')
    expect(fake.resources.get(resource)!.body).toContain('Buy soy milk')
  })

  it('lets onConflict pick this device\'s value', async () => {
    const synced = sync({ onConflict: () => 'mine' })
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))

    synced.update(row.key, { name: 'Buy soy milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    expect(fake.resources.get(resource)!.body).toContain('Buy soy milk')
  })

  it('keeps the stored value without a mark when onConflict picks theirs', async () => {
    const synced = sync({ onConflict: () => 'theirs' })
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))

    synced.update(row.key, { name: 'Buy soy milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    expect(synced.conflict(row.key)).toBeUndefined()
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy oat milk')
    expect(fake.resources.get(resource)!.body).toContain('Buy oat milk')
  })

  it('merges against the row as this device saw it, even after a refresh read the other writer\'s value', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    fake.refuse = request => request.method === 'PUT' ? { status: 503 } : undefined

    synced.update(row.key, { name: 'Buy soy milk' })
    await until(() => synced.status(row.key) === 'waiting', 'waiting')
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    await synced.refresh()
    fake.refuse = undefined
    synced.retryNow()
    await until(() => synced.status(row.key) !== 'waiting' && synced.status(row.key) !== 'saving', 'the retry')

    expect(synced.status(row.key)).toBe('conflict')
    expect(synced.conflict(row.key)?.mine).toEqual({ name: 'Buy soy milk' })
    expect(fake.resources.get(resource)!.body).toContain('Buy oat milk')
  })

  it('brings a row back when it was deleted here but changed elsewhere', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy milk and bread' }))

    synced.remove(row.key)
    expect(synced.rows.get(synced.currentKey(row.key))).toBeUndefined()
    await synced.flush()

    expect(synced.status(row.key)).toBe('conflict')
    expect(synced.conflict(row.key)?.kind).toBe('delete')
    expect(synced.rows.get(synced.currentKey(row.key))?.data.name).toBe('Buy milk and bread')
    synced.useMine(row.key)
    await synced.flush()
    expect(stored()).toHaveLength(0)
  })

  it('fails a write the full storage refuses with 507 instead of retrying it without end (THU-842)', async () => {
    const synced = sync()
    await synced.ready
    fake.refuse = request => request.method === 'GET' ? undefined : { status: 507, code: 'quota_exceeded', detail: 'This storage is full.' }

    const row = synced.insert(milk)
    await synced.flush()
    await until(() => synced.status(row.key) === 'failed', 'failed')
    expect(synced.failure(row.key)).toMatchObject({ kind: 'insert', status: 507, code: 'quota_exceeded', detail: 'This storage is full.' })
    expect(synced.pending()).toBe(0)

    fake.refuse = undefined
    synced.retry(row.key)
    await synced.flush()
    await until(() => synced.status(row.key) === 'synced', 'synced')
  })

  it('marks a refused write as failed, undoes it on screen, and retry sends it again', async () => {
    const synced = sync()
    await synced.ready
    fake.refuse = () => ({ detail: 'The name is too long for this shape' })

    const row = synced.insert(milk)
    await synced.flush()
    await until(() => synced.status(row.key) === 'failed', 'failed')
    expect(synced.failure(row.key)).toMatchObject({ kind: 'insert', status: 422, detail: 'The name is too long for this shape' })
    expect(synced.rows.get(synced.currentKey(row.key))).toBeUndefined()
    expect(synced.failure(row.key)?.wanted?.data).toMatchObject({ name: milk.name })

    fake.refuse = undefined
    synced.retry(row.key)
    await synced.flush()
    await until(() => synced.status(row.key) === 'synced', 'synced')
    expect(stored()).toHaveLength(1)
  })

  it('stores a step under a parent that was created offline, with the parent\'s address', async () => {
    type Step = Todo & { stepOf?: string }
    const stepShape = { ...todoShape, properties: { ...todoShape.properties, stepOf: { iri: 'https://hypersona.org/ns/todo#stepOf', kind: 'string' as const, required: false } } }
    fake.context = fake.context.replace('"name":"https://schema.org/name"', '"name":"https://schema.org/name","stepOf":"https://hypersona.org/ns/todo#stepOf"')
    const synced = openSync<Step>(client, stepShape, { container: 'Todos', store: device, outbox, leaderElection: leader, onlineDetector: new Online(), refreshEvery: 0, broadcast: false, references: ['stepOf'] })
    try {
      await synced.ready
      fake.offline = true
      const parent = synced.insert(milk)
      const step = synced.insert({ ...milk, name: 'Find the shop', stepOf: parent.key })

      fake.offline = false
      synced.retryNow()
      await until(() => synced.status(step.key) === 'synced' && synced.status(parent.key) === 'synced', 'both synced')

      const parentResource = synced.rows.get(synced.currentKey(parent.key))!.resource!
      expect(fake.resources.get(synced.rows.get(synced.currentKey(step.key))!.resource!)!.body).toContain(parentResource)
      // Once stored, both are keyed by their resource, so the step points at its parent's resource, as on any device.
      expect(synced.currentKey(parent.key)).toBe(parentResource)
      expect(synced.rows.get(synced.currentKey(step.key))?.data.stepOf).toBe(parentResource)
      await synced.refresh()
      expect(synced.rows.get(synced.currentKey(step.key))?.data.stepOf).toBe(parentResource)
    }
    finally {
      synced.close()
    }
  })

  it('keeps showing the lists in the folder made before homes once the server home exists (THU-759)', async () => {
    fake = new FakeHypersona({ homes: true })
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const before = fake.folder('Todos')
    const groceries = fake.folder('Groceries', before)
    const home = fake.folder('Server home')
    fake.homes.set(SHAPE, home)
    const first = await (await client.shape(todoShape)).in(groceries).create(milk)

    const synced = sync({ folders: true, container: undefined })
    await synced.ready
    await synced.refresh()

    expect([...synced.folders.values()].map(folder => folder.title)).toEqual(['Groceries'])
    const row = rows(synced).find(entry => entry.resource === first.resource)
    expect(row?.folder).toBe([...synced.folders.values()][0]!.key)
    const added = synced.insert(milk)
    await synced.flush()
    await until(() => synced.status(added.key) === 'synced', 'synced')
    expect(fake.members(home)).toEqual([synced.rows.get(synced.currentKey(added.key))!.resource])
  })

  it('puts a row in a folder that is made in the same go', async () => {
    const synced = sync({ folders: true })
    await synced.ready

    const folder = synced.addFolder('Groceries')
    const row = synced.insert(milk, { folder: folder.key })
    expect(synced.folders.get(synced.currentKey(folder.key))?.title).toBe('Groceries')
    await synced.flush()
    await until(() => synced.status(row.key) === 'synced', 'synced')

    const container = synced.folders.get(synced.currentKey(folder.key))!.container!
    expect(fake.members(container)).toEqual([synced.rows.get(synced.currentKey(row.key))!.resource])

    await synced.refresh()
    expect(synced.currentKey(folder.key)).toBe(container)
    expect(synced.rows.get(synced.currentKey(row.key))?.folder).toBe(container)
    expect([...synced.folders.values()].map(f => f.key)).toEqual([container])
  })

  it('stores the writes of a batch in order, as one write', async () => {
    const synced = sync({ folders: true })
    await synced.ready
    const folder = synced.addFolder('Groceries')
    const original = synced.insert(milk)
    await synced.flush()
    await until(() => synced.status(original.key) === 'synced' && synced.status(folder.key) === 'synced', 'stored')

    let copy = original
    synced.batch(() => {
      copy = synced.insert(milk, { folder: folder.key })
      synced.remove(original.key)
    })
    expect(names(synced)).toEqual(['Buy milk'])
    expect(synced.rows.get(synced.currentKey(copy.key))?.folder).toBe(synced.currentKey(folder.key))
    await synced.flush()
    await until(() => synced.status(copy.key) === 'synced', 'the copy stored')
    expect(stored()).toHaveLength(1)
    expect(fake.members(synced.folders.get(synced.currentKey(folder.key))!.container!)).toEqual([synced.rows.get(synced.currentKey(copy.key))!.resource])
  })

  it('keeps the original when the copy of a batch is refused for good', async () => {
    const synced = sync({ folders: true })
    await synced.ready
    const folder = synced.addFolder('Groceries')
    const original = synced.insert(milk)
    await synced.flush()
    await until(() => synced.status(original.key) === 'synced' && synced.status(folder.key) === 'synced', 'stored')
    const address = synced.rows.get(synced.currentKey(original.key))!.resource!
    fake.refuse = request => request.method === 'POST' ? { detail: 'Not allowed in this container' } : undefined

    let copy = original
    synced.batch(() => {
      copy = synced.insert(milk, { folder: folder.key })
      synced.remove(original.key)
    })
    await until(() => synced.status(copy.key) === 'failed', `the copy refused, now ${synced.status(copy.key)} ${synced.status(original.key)}`)
    expect(synced.failure(copy.key)).toMatchObject({ kind: 'insert', status: 422 })
    expect([...fake.resources.keys()]).toContain(address)
    expect(synced.rows.get(synced.currentKey(original.key))?.resource).toBe(address)
    expect(synced.status(original.key)).not.toBe('saving')
  })

  it('reads what another writer stored, and drops what it deleted', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const other = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const todos = await other.shape(todoShape, { container: 'Todos' })
    await todos.create({ ...milk, name: 'Call the vet' })
    fake.resources.delete(synced.rows.get(synced.currentKey(row.key))!.resource!)

    await synced.refresh()

    expect(names(synced)).toEqual(['Call the vet'])
  })

  it('reads the versions the grant gives when it does not give every version it also reads', async () => {
    const earlier = 'https://example.test/shapes/todo/0.9.0#Todo'
    const other = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const todos = await other.shape(todoShape, { container: 'Todos' })
    await todos.create({ ...milk, name: 'Call the vet' })
    for (const [, resource] of stored()) resource.conformsTo = [earlier]
    // A connection made before the app read the newer version: the grant gives the earlier one only.
    fake.given = [earlier]

    const synced = sync({ anywhere: true, alsoReads: [earlier] })
    await synced.ready

    expect(names(synced)).toEqual(['Call the vet'])
    // The next read searches only the version the grant gave, in one search.
    const searches = () => fake.requests.filter(request => request.url.includes('/types/search')).length
    const before = searches()
    await synced.refresh()
    expect(searches() - before).toBe(1)
    expect(names(synced)).toEqual(['Call the vet'])
  })

  it('fails the read when the grant gives none of the versions', async () => {
    fake.given = []
    const synced = sync({ anywhere: true, alsoReads: ['https://example.test/shapes/todo/0.9.0#Todo'] })
    await expect(synced.ready).rejects.toMatchObject({ status: 404 })
  })

  it('waits while the server is busy and stores the write once it answers', async () => {
    const synced = sync()
    await synced.ready
    fake.refuse = request => request.method === 'POST' ? { status: 503, detail: 'Busy' } : undefined

    const row = synced.insert(milk)
    await until(() => synced.status(row.key) === 'waiting', 'waiting')
    expect(synced.failure(row.key)).toBeUndefined()

    fake.refuse = undefined
    synced.retryNow()
    await until(() => synced.status(row.key) === 'synced', 'synced')
    expect(stored()).toHaveLength(1)
  })

  it('fails a change the server answers with 409, instead of retrying it forever', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    fake.refuse = request => request.method === 'PUT' ? { status: 409, detail: 'Conflict' } : undefined

    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => synced.status(row.key) === 'failed', 'failed')

    expect(synced.failure(row.key)).toMatchObject({ kind: 'update', status: 409 })
  })

  it('asks to connect again when the token is refused, and keeps the write', async () => {
    let asked = 0
    const synced = sync({ onAuthRequired: () => asked++ })
    await synced.ready
    fake.refuse = request => request.method === 'POST' ? { status: 401 } : undefined

    const row = synced.insert(milk)
    await until(() => synced.status(row.key) === 'waiting', 'waiting')

    expect(asked).toBeGreaterThan(0)
    expect(names(synced)).toEqual(['Buy milk'])
    expect(stored()).toHaveLength(0)
  })

  describe('a read refused after the app let go of the sync (THU-586)', () => {
    /** Holds the next request once `hold()` is called and answers it 401 on `release()`, as for a connection that ended. */
    function refusedLate() {
      let holding = false
      let held = false
      let release!: () => void
      const gate = new Promise<void>(resolve => release = resolve)
      client = createClient({
        base: BASE,
        persona: PERSONA,
        fetch: async (input, init) => {
          if (!holding || held) return fake.fetch(input, init)
          held = true
          await gate
          return new Response(JSON.stringify({ status: 401, title: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/problem+json' } })
        },
      })
      return { hold: () => holding = true, held: () => held, release: () => release() }
    }

    it('does not ask to connect again after close()', async () => {
      const late = refusedLate()
      let asked = 0
      const synced = sync({ onAuthRequired: () => asked++ })
      await synced.ready
      late.hold()
      const read = synced.refresh().catch(() => undefined)
      await until(late.held, 'a read on its way')
      synced.close()
      late.release()
      await read
      expect(asked).toBe(0)
    })

    it('does not ask to connect again once disconnect() was called', async () => {
      const late = refusedLate()
      let asked = 0
      const synced = sync({ onAuthRequired: () => asked++ })
      await synced.ready
      late.hold()
      const read = synced.refresh().catch(() => undefined)
      await until(late.held, 'a read on its way')
      const gone = synced.disconnect()
      late.release()
      await read
      await gone
      expect(asked).toBe(0)
    })

    it('still asks while the sync is open', async () => {
      const late = refusedLate()
      let asked = 0
      const synced = sync({ onAuthRequired: () => asked++ })
      await synced.ready
      late.hold()
      const read = synced.refresh().catch(() => undefined)
      await until(late.held, 'a read on its way')
      late.release()
      await read
      expect(asked).toBe(1)
    })
  })

  it('marks a change to a row deleted elsewhere as failed', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    fake.resources.delete(synced.rows.get(synced.currentKey(row.key))!.resource!)

    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => synced.status(row.key) === 'failed', 'failed')

    expect(synced.failure(row.key)).toMatchObject({ kind: 'update', status: 404, detail: 'This was deleted elsewhere.' })
    expect(synced.rows.get(synced.currentKey(row.key))).toBeUndefined()
  })

  it('treats deleting a row that is already gone as done', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    fake.resources.delete(synced.rows.get(synced.currentKey(row.key))!.resource!)

    synced.remove(row.key)
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    expect(synced.failure(row.key)).toBeUndefined()
    expect(rows(synced)).toEqual([])
  })

  it('forgets a failed write on dismiss, and tells listeners even when one throws', async () => {
    const synced = sync()
    await synced.ready
    let heard = 0
    synced.onStatus(() => {
      throw new Error('a broken listener')
    })
    const stop = synced.onStatus(() => heard++)
    fake.refuse = () => ({ detail: 'Not this one' })

    const row = synced.insert(milk)
    await until(() => synced.status(row.key) === 'failed', 'failed')
    synced.dismiss(row.key)

    expect(synced.status(row.key)).toBe('synced')
    expect(synced.failure(row.key)).toBeUndefined()
    expect(heard).toBeGreaterThan(0)
    stop()
  })

  it('looks the home container up again when the remembered one is gone', async () => {
    const kept = new Map<string, string>()
    const remember = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) }
    const first = sync({ remember })
    await first.ready
    first.insert(milk)
    await first.flush()
    first.close()
    const home = [...fake.resources.entries()].find(([, r]) => r.kind === 'container' && r.parent === fake.root)![0]
    for (const [iri, r] of [...fake.resources.entries()]) {
      if (iri === home || r.parent === home) fake.resources.delete(iri)
    }
    device.values.clear()

    const second = sync({ remember })
    await second.ready

    expect(rows(second)).toEqual([])
    const again = [...fake.resources.entries()].find(([, r]) => r.kind === 'container' && r.parent === fake.root)
    expect(again?.[0]).toBeDefined()
    expect(again?.[0]).not.toBe(home)
  })

  // The outbox lets a write go a moment after it was stored, so the last notice still counted it (THU-1212).
  it('tells listeners when the last waiting change is gone, also one of an earlier visit', async () => {
    const first = sync()
    await first.ready
    fake.refuse = request => request.method === 'POST' && !request.url.includes('search') ? { status: 503, detail: 'Busy' } : undefined
    const row = first.insert(milk)
    await until(() => first.status(row.key) === 'waiting', 'waiting')
    first.close()

    // IndexedDB takes a moment too.
    const remove = outbox.delete.bind(outbox)
    outbox.delete = async (key) => {
      await new Promise(resolve => setTimeout(resolve, 50))
      return remove(key)
    }
    const second = sync()
    const heard: number[] = []
    second.onStatus(() => heard.push(second.pending()))
    await second.ready
    await until(() => second.pending() === 1, 'the change of the earlier visit')
    fake.refuse = undefined
    second.retryNow()
    await until(() => stored().length === 1 && second.pending() === 0, 'the change stored')
    await until(() => heard.at(-1) === 0, 'the notice')
    expect(Math.max(...heard)).toBe(1)

    second.insert({ ...milk, name: 'Call the vet' })
    await until(() => stored().length === 2 && second.pending() === 0, 'the new change stored')
    await until(() => heard.at(-1) === 0, 'the notice of the new change')
  })

  it('counts one waiting write once, also while it is being sent', async () => {
    const synced = sync()
    await synced.ready
    expect(synced.pending()).toBe(0)
    let sending = false
    fake.stall = request => {
      const write = request.method !== 'GET' && request.method !== 'HEAD'
      if (write) sending = true
      return write
    }
    synced.insert({ ...milk, name: 'Call the vet' })
    await until(() => sending, 'the write on its way')
    expect(synced.pending()).toBe(1)
    fake.stall = undefined
  })

  it('removes the copy and the waiting writes, and tells the other tabs, on a disconnect after close', async () => {
    const synced = sync({ broadcast: true })
    await synced.ready
    synced.insert(milk)
    await synced.flush()
    fake.offline = true
    synced.insert({ ...milk, name: 'Call the vet' })
    await until(() => synced.pending() > 0, 'a waiting write')
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(device.values.size).toBe(1)
    const [id] = [...device.values.keys()]
    const heard: unknown[] = []
    const otherTab = new BroadcastChannel(id!)
    otherTab.onmessage = event => heard.push(event.data)

    // Folio and Chronicle leave their page first, then forget what is kept.
    synced.close()
    await synced.disconnect()

    expect(device.values.size).toBe(0)
    expect(await outbox.keys()).toEqual([])
    await until(() => heard.length > 0, 'the other tab')
    otherTab.close()
    // Once more changes nothing and is not an error.
    await synced.disconnect()
  })

  it('leaves no waiting change on the device after disconnect, also when one of them cannot be read', async () => {
    const synced = sync()
    await synced.ready
    fake.offline = true
    synced.insert(milk)
    synced.insert({ ...milk, name: 'Call the vet' })
    const waiting = () => [...outbox.values.keys()].filter(key => key.includes('tx:'))
    await until(() => waiting().length === 2, 'the writes kept')
    const [unreadable] = waiting()
    const get = outbox.get.bind(outbox)
    vi.spyOn(outbox, 'get').mockImplementation(async (key) => {
      if (key === unreadable) throw new DOMException('Failed to read large IndexedDB value', 'UnknownError')
      return get(key)
    })

    await synced.disconnect()

    expect([...outbox.values.keys()]).toEqual([])
  })

  it('removes the device copy, a pending write and the remembered address on disconnect, and only its own', async () => {
    const kept = new Map<string, string>()
    const remember = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) }
    const synced = sync({ remember })
    const other = sync({ container: 'Other to-dos' })
    await Promise.all([synced.ready, other.ready])
    synced.insert(milk)
    await synced.flush()
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(device.values.size).toBe(2)
    expect(kept.size).toBeGreaterThan(0)
    fake.offline = true
    synced.insert({ ...milk, name: 'Call the vet' })
    other.insert({ ...milk, name: 'Book the train' })
    await until(() => synced.pending() > 0 && other.pending() > 0, 'pending writes')
    const before = (await outbox.keys()).length

    await synced.disconnect()

    expect(device.values.size).toBe(1)
    expect(kept.size).toBe(0)
    const after = await outbox.keys()
    expect(after.length).toBeGreaterThan(0)
    expect(after.length).toBeLessThan(before)
    expect(after.every(key => key.includes('Other to-dos'))).toBe(true)
    fake.offline = false
    other.retryNow()
    await other.flush()
    await until(() => stored().some(([, r]) => r.body.includes('Book the train')), 'the other write')
    const reopened = sync({ remember })
    await reopened.ready
    reopened.retryNow()
    await reopened.flush()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(reopened.pending()).toBe(0)
    expect(stored().some(([, r]) => r.body.includes('Call the vet'))).toBe(false)
  })
})

describe('live updates over the event stream (fixture server)', () => {
  beforeEach(() => {
    fake = new FakeHypersona({ notifications: true })
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
  })

  const subscribes = () => fake.requests.filter(request => request.method === 'POST' && request.url === NOTIFICATIONS)

  async function storedHere(synced: Synced<Todo>): Promise<string> {
    const row = synced.insert(milk)
    await synced.flush()
    // Let the reads the write set off finish, so only the stream can tell of what happens next.
    await until(() => names(synced).includes('Buy milk'), 'the row read back')
    await new Promise(resolve => setTimeout(resolve, 150))
    return synced.rows.get(synced.currentKey(row.key))!.resource!
  }

  it('shows a change made elsewhere when the stream tells of it, without polling', async () => {
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    const resource = await storedHere(synced)
    expect(subscribes()).toHaveLength(1)
    // The storage description read to find the home names the notification service too.
    expect(fake.requests.filter(request => request.url.endsWith('/storage'))).toHaveLength(1)
    // The type search finds rows anywhere in the storage, so the whole storage is heard.
    expect(JSON.parse(subscribes()[0]!.body!)).toEqual({ type: 'EventStreamSubscription', topic: [fake.root] })

    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    fake.emit('Update', resource)
    await until(() => names(synced).includes('Buy oat milk'), 'the change made elsewhere')
  })

  it('reads only the row an update names, and the whole home for anything else', async () => {
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    const resource = await storedHere(synced)
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>

    const before = fake.requests.length
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    fake.emit('Update', resource)
    await until(() => names(synced).includes('Buy oat milk'), 'the change')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(fake.requests.slice(before).map(request => `${request.method} ${request.url}`)).toEqual([`GET ${resource}`])
    // Asked with the version this device held.
    expect(fake.requests.at(-1)!.headers.get('If-None-Match')).toBe('"1"')

    // Deleted elsewhere: an update the row cannot be read for leaves the row.
    fake.resources.delete(resource)
    fake.emit('Update', resource)
    await until(() => names(synced).length === 0, 'the row to leave')

    // A create is not a row this device holds: the whole home is read.
    const home = [...fake.resources.entries()].find(([, r]) => r.kind === 'container' && r.parent === fake.root)![0]
    const listed = fake.requests.length
    const added = fake.add({ kind: 'data', parent: home, body: JSON.stringify({ ...theirs, '@id': 'urn:uuid:elsewhere', 'name': 'Walk the dog' }), mediaType: 'application/ld+json', conformsTo: [todoShape.iri] })
    fake.emit('Create', added)
    await until(() => names(synced).includes('Walk the dog'), 'the new row')
    expect(fake.requests.slice(listed).some(request => request.url === home)).toBe(true)
  })

  it('shows a row that came while it was still reading the home', async () => {
    const slow: { until?: Promise<void> } = {}
    let resource = ''
    let waits = 0
    client = createClient({
      base: BASE,
      persona: PERSONA,
      fetch: async (input, init) => {
        const answer = await fake.fetch(input, init)
        if (slow.until !== undefined && String(input) === resource) {
          waits += 1
          await slow.until
        }
        return answer
      },
    })
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    resource = await storedHere(synced)
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    const home = [...fake.resources.entries()].find(([, r]) => r.kind === 'container' && r.parent === fake.root)![0]
    const add = (name: string) => fake.add({ kind: 'data', parent: home, body: JSON.stringify({ ...theirs, '@id': `urn:uuid:${name}`, name }), mediaType: 'application/ld+json', conformsTo: [todoShape.iri] })

    // A first row comes, so the whole home is read. One of its documents takes a while to answer.
    let release: () => void = () => undefined
    slow.until = new Promise<void>((resolve) => { release = resolve })
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    fake.emit('Create', add('first'))
    await until(() => waits > 0, 'the document that takes a while')
    // The list was read by now. Then a second row comes, and the stream tells of it.
    fake.emit('Create', add('second'))
    await new Promise(resolve => setTimeout(resolve, 200))
    release()
    await until(() => names(synced).includes('second'), 'the second row')
    expect(names(synced)).toContain('first')
  })

  it('shows a row that came between its first read of the home and the opening of the stream', async () => {
    const first = sync()
    await first.ready
    const resource = await storedHere(first)
    first.close()
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    const home = [...fake.resources.entries()].find(([, r]) => r.kind === 'container' && r.parent === fake.root)![0]

    let waits = 0
    let release: () => void = () => undefined
    const slow = new Promise<void>((resolve) => { release = resolve })
    client = createClient({
      base: BASE,
      persona: PERSONA,
      fetch: async (input, init) => {
        const answer = await fake.fetch(input, init)
        if (String(input) === resource) {
          waits += 1
          await slow
        }
        return answer
      },
    })
    const synced = sync({ store: new MemoryStore() })
    await until(() => waits > 0, 'the document that takes a while')
    // No event tells of this one: the stream may not be open yet.
    fake.add({ kind: 'data', parent: home, body: JSON.stringify({ ...theirs, '@id': 'urn:uuid:second', name: 'second' }), mediaType: 'application/ld+json', conformsTo: [todoShape.iri] })
    await until(() => synced.live, 'the stream to open')
    await new Promise(resolve => setTimeout(resolve, 200))
    release()
    await until(() => names(synced).includes('second'), 'the second row')
    expect(synced.live).toBe(true)
  })

  it('listens only in the leading tab when tabs share their copy, and takes over when it leads', async () => {
    let tell: (leader: boolean) => void = () => undefined
    const follower: LeaderElection = {
      requestLeadership: async () => false,
      releaseLeadership: () => undefined,
      isLeader: () => false,
      onLeadershipChange: (callback) => {
        tell = callback
        return () => undefined
      },
    }
    const synced = sync({ leaderElection: follower, broadcast: true })
    await synced.ready
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(synced.live).toBe(false)
    expect(fake.requests.some(request => request.url.startsWith(`${NOTIFICATIONS}/`))).toBe(false)

    tell(true)
    await until(() => synced.live, 'the stream once it leads')
    tell(false)
    await until(() => !synced.live && fake.open === 0, 'the stream to stop when it no longer leads')
  })

  // A browser opens six connections to a host, and a stream keeps one: a stream per sync left a page's other requests
  // waiting (the scenarios of Docs and Tasks open side by side). One page holds the stream, as before.
  it('holds one stream for all the pages of a browser, and hands it over when its holder closes', async () => {
    const { waiting } = webLocks()
    try {
      const tasks = sync({ leaderElection: undefined, broadcast: true })
      const lists = sync({ leaderElection: undefined, broadcast: true, container: 'Lists', store: new MemoryStore() })
      await Promise.all([tasks.ready, lists.ready])
      await until(() => tasks.live || lists.live, 'a stream to open')
      await new Promise(resolve => setTimeout(resolve, 150))
      expect([tasks.live, lists.live].filter(Boolean)).toHaveLength(1)
      expect(fake.open).toBe(1)

      const [holder, other] = tasks.live ? [tasks, lists] : [lists, tasks]
      holder.close()
      await until(() => other.live, 'the other sync to take the stream')
      other.close()
      expect(waiting.get('hypersona event stream') ?? []).toHaveLength(0)
    }
    finally {
      delete (navigator as { locks?: unknown }).locks
    }
  })

  it('lets the stream lock go when it closes before the lock is granted', async () => {
    webLocks()
    try {
      const early = sync({ leaderElection: undefined, broadcast: true })
      early.close()
      await early.ready.catch(() => undefined)
      const later = sync({ leaderElection: undefined, broadcast: true, container: 'Lists' })
      await later.ready
      await until(() => later.live, 'the later sync to take the stream')
      expect(early.live).toBe(false)
      later.close()
    }
    finally {
      delete (navigator as { locks?: unknown }).locks
    }
  })

  it('streams as before where navigator.locks is null, as in happy-dom', async () => {
    Object.defineProperty(navigator, 'locks', { value: null, configurable: true })
    try {
      const synced = sync({ leaderElection: undefined, broadcast: true })
      await synced.ready
      await until(() => synced.live, 'the stream to open')
      expect(fake.open).toBe(1)
      synced.close()
    }
    finally {
      delete (navigator as { locks?: unknown }).locks
    }
  })

  it('withdraws its place in line for the stream when it closes first', async () => {
    const { waiting } = webLocks()
    try {
      const tasks = sync({ leaderElection: undefined, broadcast: true })
      const lists = sync({ leaderElection: undefined, broadcast: true, container: 'Lists', store: new MemoryStore() })
      await Promise.all([tasks.ready, lists.ready])
      await until(() => tasks.live || lists.live, 'a stream to open')
      const [holder, other] = tasks.live ? [tasks, lists] : [lists, tasks]
      await until(() => (waiting.get('hypersona event stream') ?? []).length === 1, 'the other sync to wait in line')
      other.close()
      expect(waiting.get('hypersona event stream')).toHaveLength(0)
      holder.close()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(other.live).toBe(false)
    }
    finally {
      delete (navigator as { locks?: unknown }).locks
    }
  })

  it('opens the stream again when it ends, and reads what changed while it was closed', async () => {
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    const resource = await storedHere(synced)

    fake.endStreams()
    await until(() => !synced.live, 'the stream to end')
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    await until(() => synced.live && names(synced).includes('Buy oat milk'), 'the stream to open again and read')
    expect(subscribes()).toHaveLength(1)
  })

  it('opens the subscription it made before, and makes one anew when the server has forgotten it', async () => {
    const first = sync()
    await first.ready
    await until(() => first.live, 'the first stream')
    first.close()

    const second = sync()
    await second.ready
    await until(() => second.live, 'the second stream')
    expect(subscribes()).toHaveLength(1)
    second.close()

    fake.subscriptions.clear()
    const third = sync()
    await third.ready
    await until(() => third.live, 'a stream on a new subscription')
    expect(subscribes()).toHaveLength(2)
  })

  it('subscribes anew when the stream is refused as another subscriber\'s', async () => {
    fake.streamStatus = 406
    const synced = sync()
    await synced.ready
    await until(() => fake.requests.some(request => request.url.startsWith(`${NOTIFICATIONS}/`)), 'the first stream request')
    fake.streamStatus = undefined
    await until(() => synced.live, 'a stream on a new subscription')
    expect(subscribes()).toHaveLength(2)
  })

  it('makes a new subscription when the one it holds ends soon', async () => {
    fake.subscriptionLifetime = 60_000
    const first = sync()
    await first.ready
    await until(() => first.live, 'the first stream')
    first.close()

    const second = sync()
    await second.ready
    await until(() => second.live, 'the second stream')
    expect(subscribes()).toHaveLength(2)
    // The one about to end is removed rather than left to lapse.
    expect([...fake.subscriptions.keys()]).toEqual([`${NOTIFICATIONS}/2`])
  })

  it('checks every refreshEvery instead when the server refuses a subscription', async () => {
    fake.subscribeStatus = 422
    const synced = sync({ refreshEvery: 50 })
    await synced.ready
    await until(() => subscribes().length === 1, 'the subscription request')
    const resource = await storedHere(synced)
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    await until(() => names(synced).includes('Buy oat milk'), 'the next check')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(synced.live).toBe(false)
    expect(subscribes()).toHaveLength(1)
  })

  it('makes room by removing the app\'s subscription that ends first when the server holds as many as it keeps', async () => {
    fake.maxSubscriptions = 20
    // Twenty devices that opened the app earlier, one of them long gone: its subscription ends first.
    const hour = 60 * 60_000
    const others = Array.from({ length: 20 }, (_, i) => fake.subscribed([fake.root], new Date(Date.now() + (i === 7 ? 1 : 2 + i) * hour).toISOString()))
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    expect(fake.subscriptions.has(others[7]!)).toBe(false)
    expect(others.filter(other => fake.subscriptions.has(other))).toHaveLength(19)
    expect(fake.subscriptions.size).toBe(20)

    const resource = await storedHere(synced)
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))
    fake.emit('Update', resource)
    await until(() => names(synced).includes('Buy oat milk'), 'the change made elsewhere')
  })

  it('tries again when another page took the subscription it made room for, and both end up live', async () => {
    fake.maxSubscriptions = 20
    const hour = 60 * 60_000
    for (let i = 0; i < 20; i++) fake.subscribed([fake.root], new Date(Date.now() + (2 + i) * hour).toISOString())
    // Both pages are refused, and see the same subscriptions, before either removes one.
    let removals: (() => void)[] | undefined = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (init?.method === 'DELETE' && removals !== undefined) {
        await new Promise<void>((resolve) => {
          removals!.push(resolve)
          if (removals!.length === 2) {
            removals!.forEach(go => go())
            removals = undefined
          }
        })
      }
      return fake.fetch(input, init)
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch })
    const one = sync()
    const other = sync({ store: new MemoryStore(), outbox: new MemoryStore() })
    await Promise.all([one.ready, other.ready])
    await until(() => one.live && other.live, 'both streams to open')
    // Two refusals, one page through, one refused again and through after a wait.
    expect(fake.subscriptions.size).toBe(20)
    expect(subscribes().length).toBeGreaterThan(4)
  })

  it('stops trying when other pages keep taking the place', async () => {
    fake.maxSubscriptions = 1
    const later = () => new Date(Date.now() + 60 * 60_000).toISOString()
    fake.subscribed([fake.root], later())
    // Whenever a place comes free, another page has it before this one asks.
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const answer = await fake.fetch(input, init)
      if (init?.method === 'DELETE') fake.subscribed([fake.root], later())
      return answer
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 20 })
    try {
      const synced = sync()
      await vi.advanceTimersByTimeAsync(120_000)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(subscribes()).toHaveLength(2 * 6)
      expect(synced.live).toBe(false)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('does not go on removing subscriptions when the refusal is for something else', async () => {
    const other = fake.subscribed([fake.root], new Date(Date.now() + 60 * 60_000).toISOString())
    const third = fake.subscribed([fake.root], new Date(Date.now() + 2 * 60 * 60_000).toISOString())
    fake.subscribeStatus = 422
    const synced = sync()
    await synced.ready
    await until(() => subscribes().length === 2, 'the second request')
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(subscribes()).toHaveLength(2)
    expect(fake.subscriptions.has(other)).toBe(false)
    expect(fake.subscriptions.has(third)).toBe(true)
  })

  it('settles when more pages are open than the server keeps places for, and takes a place that comes free', async () => {
    fake.maxSubscriptions = 3
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    // Answers take a while, so that what the pages do overlaps.
    let answers = 0
    const fetch: typeof globalThis.fetch = async (input, init) => {
      await new Promise(resolve => setTimeout(resolve, 20 + (answers++ % 7) * 10))
      return fake.fetch(input, init)
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch })
    const pages = Array.from({ length: 5 }, () => sync({ store: new MemoryStore(), outbox: new MemoryStore() }))
    const live = () => pages.filter(page => page.live)
    try {
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(live()).toHaveLength(3)

      const made = fake.subscriptionsMade
      const before = subscribes().length
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(fake.subscriptionsMade).toBe(made)
      // The two without a place ask once a minute whether one is free.
      expect(subscribes().length - before).toBeLessThanOrEqual(2 * 5)

      const gone = live()[0]!
      await Promise.all([gone.disconnect(), vi.advanceTimersByTimeAsync(2 * 60_000)])
      expect(fake.subscriptions.size).toBe(3)
      expect(live()).toHaveLength(3)
      expect(gone.live).toBe(false)
    }
    finally {
      pages.forEach(page => page.close())
      vi.useRealTimers()
    }
  })

  it('polls when the server refuses a subscription though the app holds none', async () => {
    fake.maxSubscriptions = 0
    const synced = sync({ refreshEvery: 50 })
    await synced.ready
    await until(() => subscribes().length === 1, 'the subscription request')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(synced.live).toBe(false)
    expect(subscribes()).toHaveLength(1)
  })

  it('reads the storage description for a home remembered without its addresses', async () => {
    const kept = new Map<string, string>()
    const remember = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) }
    const first = sync({ remember })
    await first.ready
    await until(() => first.live, 'the first stream')
    first.close()
    const [key, value] = [...kept.entries()][0]!
    const { root: _root, notifications: _notifications, ...older } = JSON.parse(value) as Record<string, unknown>
    kept.set(key, JSON.stringify(older))
    await device.delete(`hypersona ${JSON.stringify([BASE, PERSONA])} live`)
    const before = fake.requests.filter(request => request.url.endsWith('/storage')).length

    const second = sync({ remember })
    await second.ready
    await until(() => second.live, 'the second stream')
    expect(fake.requests.filter(request => request.url.endsWith('/storage')).length - before).toBe(1)
    expect(JSON.parse(subscribes()[1]!.body!)).toEqual({ type: 'EventStreamSubscription', topic: [fake.root] })
  })

  it('hears only the home container when there is no type search', async () => {
    fake = new FakeHypersona({ notifications: true, search: false })
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    const home = [...fake.resources.entries()].find(([, r]) => r.kind === 'container' && r.parent === fake.root)![0]
    expect(JSON.parse(subscribes()[0]!.body!)).toEqual({ type: 'EventStreamSubscription', topic: [home] })
  })

  it('does not ask for a stream on a server that offers none, or when live is off', async () => {
    fake = new FakeHypersona()
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const synced = sync()
    await synced.ready
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(synced.live).toBe(false)
    synced.close()

    fake = new FakeHypersona({ notifications: true })
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const quiet = sync({ live: false })
    await quiet.ready
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(quiet.live).toBe(false)
    expect(subscribes()).toHaveLength(0)
  })

  it('removes its subscription on disconnect', async () => {
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    await synced.disconnect()
    expect(fake.subscriptions.size).toBe(0)
    expect(fake.open).toBe(0)
    expect(await device.get(`hypersona ${JSON.stringify([BASE, PERSONA])} live`)).toBeNull()
  })

  it('stops the stream on close', async () => {
    const synced = sync()
    await synced.ready
    await until(() => synced.live, 'the stream to open')
    synced.close()
    await until(() => fake.open === 0, 'the stream to close')
    expect(fake.subscriptions.size).toBe(1)
  })
})

// THU-1217: only the leading tab had an outbox, so a change made offline in another tab was dropped.
describe('a second tab of the app, offline', () => {
  let store: { restore: () => void }
  const tab = (options: SyncOptions<Todo> = {}) => sync({ leaderElection: undefined, live: false, broadcast: true, ...options })
  /** What the server holds, by name. */
  const saved = () => stored().map(([, r]) => (JSON.parse(r.body) as { name: string }).name).sort()

  beforeEach(() => {
    store = withoutWebLocks()
    webLocks()
  })

  afterEach(async () => {
    open.splice(0).forEach(synced => synced.close())
    await new Promise(resolve => setTimeout(resolve, 20))
    store.restore()
  })

  it('keeps a change made there, and sends it once Hypersona is back', async () => {
    const online = new Online()
    const first = tab()
    await first.ready
    const second = tab({ onlineDetector: online })
    await second.ready
    fake.offline = true
    const row = second.insert(milk)
    await until(() => second.status(row.key) === 'waiting', 'the write to wait')

    expect(names(second)).toEqual(['Buy milk'])
    expect(second.pending()).toBe(1)
    expect(outboxed()).toBe(1)

    fake.offline = false
    second.retryNow()
    await until(() => second.status(row.key) === 'synced', 'the write to be stored')
    expect(saved()).toEqual(['Buy milk'])
    expect(second.pending()).toBe(0)
    expect(outboxed()).toBe(0)
  })

  // THU-1278: the outbox is read a moment after the page opens.
  it('keeps a new row and its change made before the outbox is read, and stores them later', async () => {
    fake.offline = true
    const online = new Online()
    const synced = tab({ onlineDetector: online })
    // Its first read fails.
    synced.ready.catch(() => undefined)
    const row = synced.insert(milk)
    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 2, 'both writes kept')
    await until(() => synced.status(row.key) === 'waiting', 'the writes to wait')
    expect(names(synced)).toEqual(['Buy oat milk'])
    expect(synced.failures()).toEqual([])
    synced.close()

    fake.offline = false
    const later = tab()
    await until(() => outboxed() === 0 && saved().length === 1, 'the writes to be stored')
    await until(() => names(later).length === 1, 'the row')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(names(later)).toEqual(['Buy oat milk'])
  })

  it.each([0, 1, 3, 5, 10, 20, 100, 300])('changes a row made when the page opened, %i ms later', async (ms) => {
    fake.offline = true
    const online = new Online()
    const synced = tab({ onlineDetector: online })
    // Its first read fails.
    synced.ready.catch(() => undefined)
    const row = synced.insert(milk)
    await new Promise(resolve => setTimeout(resolve, ms))
    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 2, 'both writes kept')
    fake.offline = false
    synced.retryNow()
    await until(() => synced.status(row.key) === 'synced', 'the writes to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(names(synced)).toEqual(['Buy oat milk'])
  })

  // THU-1301: an app that saves while it leaves a page closes its sync in the same tick.
  describe.each([['once it has read its outbox', true], ['when the page just opened', false]])('closed right after a change, %s', (_, ready) => {
    describe.each([['with', {}], ['without', { leaderElection: leader }]])('%s Web Locks', (_locks, options) => {
      it.each([true, false])('keeps the changes for the next page (offline: %s)', async (offline) => {
        const before = tab(options)
        await before.ready
        const old = before.insert({ ...milk, name: 'Old' })
        const gone = before.insert({ ...milk, name: 'Gone' })
        await before.flush()
        const [oldKey, goneKey] = [before.currentKey(old.key), before.currentKey(gone.key)]
        await new Promise(resolve => setTimeout(resolve, 300))
        before.close()
        await new Promise(resolve => setTimeout(resolve, 20))

        fake.offline = offline
        const synced = tab(options)
        synced.ready.catch(() => undefined)
        await until(() => rows(synced).length === 2, 'the copy on the device')
        if (ready) await new Promise(resolve => setTimeout(resolve, 50))
        const row = synced.insert(milk)
        synced.update(row.key, { name: 'Buy oat milk' })
        synced.update(oldKey, { name: 'New' })
        synced.remove(goneKey)
        synced.close()

        await new Promise(resolve => setTimeout(resolve, 50))
        expect(outboxed()).toBe(4)
        fake.offline = false
        const next = tab(options)
        await until(() => outboxed() === 0, 'the changes to be stored')
        expect(saved()).toEqual(['Buy oat milk', 'New'])
        await next.refresh()
        expect(names(next)).toEqual(['Buy oat milk', 'New'])
      })

      it('shows the change on a page that opens in the same tick', async () => {
        const synced = tab(options)
        if (ready) await synced.ready
        synced.ready.catch(() => undefined)
        synced.insert(milk)
        synced.close()
        const next = tab(options)
        await until(() => saved().length === 1 && names(next).length === 1, 'the row')
        await until(() => outboxed() === 0, 'an empty outbox')
        expect(saved()).toEqual(['Buy milk'])
        expect(names(next)).toEqual(['Buy milk'])
      })

      it('leaves nothing when the app disconnects next', async () => {
        const synced = tab(options)
        if (ready) await synced.ready
        synced.ready.catch(() => undefined)
        fake.offline = true
        synced.insert(milk)
        synced.close()
        await synced.disconnect()
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(outboxed()).toBe(0)
      })
    })
  })

  // THU-1303
  it('leaves nothing of a page that still writes its last change when another page disconnects', async () => {
    const set = outbox.set.bind(outbox)
    vi.spyOn(outbox, 'set').mockImplementation(async (key, change) => {
      await new Promise(resolve => setTimeout(resolve, 10))
      return set(key, change)
    })
    const left: string[] = []
    for (const ready of [true, false]) {
      for (const ms of [0, 2, 5, 9, 12]) {
        const other = tab()
        await other.ready
        fake.offline = true
        const synced = tab()
        synced.ready.catch(() => undefined)
        if (ready) await new Promise(resolve => setTimeout(resolve, 50))
        synced.insert(milk)
        synced.close()
        await new Promise(resolve => setTimeout(resolve, ms))
        await other.disconnect()
        await new Promise(resolve => setTimeout(resolve, 40))
        if (outboxed() > 0) left.push(`${ready ? 'open' : 'opening'}, ${ms} ms`)
        outbox.values.clear()
        fake.offline = false
      }
    }
    expect(left).toEqual([])
  })

  it('disconnects within seconds when a page that closed never finishes its last change', async () => {
    const other = tab()
    await other.ready
    const synced = tab()
    synced.ready.catch(() => undefined)
    vi.spyOn(outbox, 'set').mockReturnValueOnce(new Promise(() => undefined))
    synced.insert(milk)
    synced.close()
    const before = Date.now()
    await other.disconnect()
    expect(Date.now() - before).toBeLessThan(3_000)
    expect(outboxed()).toBe(0)
  })

  it('gives the changes of a page that closed while it opened to an open page, all to the same one', async () => {
    const tabs = [tab(), tab()]
    await Promise.all(tabs.map(one => one.ready))
    fake.offline = true
    const synced = tab()
    synced.ready.catch(() => undefined)
    const row = synced.insert(milk)
    synced.update(row.key, { name: 'Buy oat milk' })
    synced.close()
    await until(() => outboxed() === 2, 'both changes kept')
    expect(new Set([...outbox.values.keys()].map(key => key.split('tx:')[0])).size).toBe(1)
    fake.offline = false
    tabs.forEach(one => one.retryNow())
    await until(() => outboxed() === 0 && saved().length === 1, 'the changes to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(tabs.flatMap(one => one.failures())).toEqual([])
  })

  it('leaves a change that waits to be put back, and none that is shown as failed', async () => {
    const synced = tab()
    await synced.ready
    // The executor takes no change any more once the device did not remove one.
    vi.spyOn(outbox, 'delete').mockRejectedValueOnce(new Error('The device is busy'))
    synced.insert({ ...milk, name: 'First' })
    await until(() => saved().length === 1, 'the first row')
    await new Promise(resolve => setTimeout(resolve, 50))
    const row = synced.insert(milk)
    await until(() => synced.status(row.key) === 'failed', 'the second row to fail')
    // This one waits to be put back when the page closes.
    synced.insert({ ...milk, name: 'Third' })
    await new Promise(resolve => setTimeout(resolve, 50))
    synced.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    const left = (name: string) => [...outbox.values.values()].filter(change => change.includes(name)).length
    expect([left('Buy milk'), left('Third')]).toEqual([0, 1])
  })

  it('sends a change made just before it closed where the outbox cannot keep it', async () => {
    const synced = tab()
    synced.insert(milk)
    vi.spyOn(outbox, 'set').mockRejectedValue(new Error('The device is full'))
    synced.close()
    await until(() => saved().length === 1, 'the row to be stored')
    expect(saved()).toEqual(['Buy milk'])
    expect(outboxed()).toBe(0)
  })

  it.each(['with', 'without'])('leaves nothing of a row made when the page opened after a disconnect, %s Web Locks', async (locks) => {
    fake.offline = true
    // The tab that leads is known only after a while.
    const slow: LeaderElection = { ...leader, requestLeadership: () => new Promise(resolve => setTimeout(() => resolve(true), 50)) }
    const synced = tab(locks === 'with' ? {} : { leaderElection: slow })
    synced.ready.catch(() => undefined)
    synced.insert(milk)
    await synced.disconnect()
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(outboxed()).toBe(0)
    expect(device.values.size).toBe(0)
  })

  it('leaves nothing in an outbox that is read while the app disconnects', async () => {
    const keys = outbox.keys.bind(outbox)
    vi.spyOn(outbox, 'keys').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
      return keys()
    })
    fake.offline = true
    const left: number[] = []
    for (let ms = 0; ms <= 60; ms += 2) {
      const synced = tab()
      synced.ready.catch(() => undefined)
      synced.insert(milk)
      await new Promise(resolve => setTimeout(resolve, ms))
      await synced.disconnect()
      await new Promise(resolve => setTimeout(resolve, 60))
      if (outboxed() > 0) left.push(ms)
      outbox.values.clear()
    }
    expect(left).toEqual([])
  }, 20_000)

  it('stores a new row and its change made at once with a TanStack that has no way into its outbox', async () => {
    const inside = OfflineExecutor.prototype as unknown as { persistTransaction?: unknown }
    const persist = inside.persistTransaction
    delete inside.persistTransaction
    try {
      const synced = tab()
      const row = synced.insert(milk)
      synced.update(row.key, { name: 'Buy oat milk' })
      await until(() => synced.status(row.key) === 'synced', 'the writes to be stored')
      expect(saved()).toEqual(['Buy oat milk'])
      expect(names(synced)).toEqual(['Buy oat milk'])
    }
    finally {
      inside.persistTransaction = persist
    }
  })

  it('stores a new row and its change made at once where the page has no outbox', async () => {
    const synced = tab({ leaderElection: follower })
    const row = synced.insert(milk)
    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => synced.status(row.key) === 'synced', 'the writes to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(outboxed()).toBe(0)
    // It was sent already: closing leaves nothing for the next page to send again.
    synced.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(outboxed()).toBe(0)
  })

  // THU-1281
  it('stores the change of a page that came and went while the page before it stored the row', async () => {
    /** A page whose creates are answered only once told to. */
    const page = () => {
      let answer = () => undefined as void
      const told = new Promise<void>((resolve) => {
        answer = resolve
      })
      const seen = { sent: false }
      const own = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
        const made = init?.method === 'POST' && String(init.body).includes('Buy milk')
        const response = await fake.fetch(input, init)
        if (made) {
          seen.sent = true
          await told
        }
        return response
      } })
      const synced = openSync(own, todoShape, { container: 'Todos', store: device, outbox, onlineDetector: new Online(), refreshEvery: 0, live: false })
      open.push(synced)
      return { synced, answer, seen }
    }
    const first = page()
    await first.synced.ready
    first.synced.insert(milk)
    await until(() => first.seen.sent, 'the row to be sent')
    first.synced.close()

    const second = page()
    await until(() => rows(second.synced).length === 1 && second.seen.sent, 'the row in the next page')
    second.synced.update(rows(second.synced)[0]!.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 2, 'the change to be kept')
    second.synced.close()
    first.answer()
    await until(() => ![...outbox.values.values()].some(change => change.includes('"insert"')), 'the first page to be done')

    const third = page()
    await until(() => saved()[0] === 'Buy oat milk', 'the change to be stored')
    await until(() => outboxed() === 0, 'an empty outbox')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(names(third.synced)).toEqual(['Buy oat milk'])
    expect(third.synced.failures()).toEqual([])
    second.answer()
  })

  it('sends what each tab changed, once each', async () => {
    const tabs = [tab(), tab(), tab()]
    await Promise.all(tabs.map(one => one.ready))
    fake.offline = true
    tabs.forEach((one, index) => one.insert({ ...milk, name: `From tab ${index + 1}` }))
    await until(() => outboxed() === 3, 'three writes kept')
    fake.offline = false
    tabs.forEach(one => one.retryNow())
    await until(() => tabs.every(one => one.pending() === 0), 'the writes to be stored')
    expect(saved()).toEqual(['From tab 1', 'From tab 2', 'From tab 3'])
  })

  it('shows the change again after that tab is reloaded', async () => {
    const first = tab()
    await first.ready
    const second = tab()
    await second.ready
    await until(() => device.values.size > 0, 'the device copy')
    fake.offline = true
    second.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    second.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    const reloaded = tab()
    await reloaded.ready
    expect(names(reloaded)).toEqual(['Buy milk'])
    expect(reloaded.pending()).toBe(1)
    fake.offline = false
    reloaded.retryNow()
    await until(() => reloaded.pending() === 0, 'the write to be stored')
    expect(saved()).toEqual(['Buy milk'])
  })

  // THU-1242: the outbox sorts by the millisecond, and lists its keys by their random ids.
  it('sends the changes of one millisecond in the order they were made, after a reload', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    const row = before.insert(milk)
    before.update(row.key, { name: 'Buy oat milk' })
    before.update(row.key, { name: 'Buy soy milk' })
    await until(() => outboxed() === 3, 'the writes kept')
    before.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    const kept = [...outbox.values].reverse()
    outbox.values.clear()
    kept.forEach(([key, change]) => outbox.values.set(key, JSON.stringify({ ...JSON.parse(change) as object, createdAt: '2026-11-17T16:00:00.000Z' })))

    fake.offline = false
    const reloaded = tab()
    await reloaded.ready
    expect(names(reloaded)).toEqual(['Buy soy milk'])
    await until(() => reloaded.pending() === 0, 'the writes to be stored')
    expect(saved()).toEqual(['Buy soy milk'])
    expect(reloaded.failure(row.key)).toBeUndefined()
  })

  it('shows the last of the edits of one millisecond after a reload without a network', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    const row = before.insert(milk)
    before.update(row.key, { name: 'Buy oat milk' })
    before.update(row.key, { name: 'Buy soy milk' })
    await until(() => outboxed() === 3, 'the writes kept')
    before.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    // A browser gives the changes back sorted by a random id: here the later one first.
    const kept = [...outbox.values].reverse()
    outbox.values.clear()
    kept.forEach(([key, change]) => outbox.values.set(key, JSON.stringify({ ...JSON.parse(change) as object, createdAt: '2026-11-17T16:00:00.000Z' })))

    const reloaded = tab()
    await reloaded.ready.catch(() => undefined)
    await until(() => names(reloaded).length === 1, 'the row')
    expect(names(reloaded)).toEqual(['Buy soy milk'])

    fake.offline = false
    await until(() => {
      reloaded.retryNow()
      return reloaded.pending() === 0
    }, 'the writes to be stored')
    expect(saved()).toEqual(['Buy soy milk'])
  })

  it('keeps that order when a change had a failed try in between, and the app opens once more', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    before.insert({ ...milk, name: 'Bread' })
    before.insert({ ...milk, name: 'Eggs' })
    const row = before.insert(milk)
    before.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 4, 'the writes kept')
    before.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    // Three in one millisecond, the fourth in the next.
    outbox.values.forEach((change, key) => {
      const made = JSON.parse(change) as { mutations: { type: string }[] }
      outbox.values.set(key, JSON.stringify({ ...made, createdAt: made.mutations[0]!.type === 'insert' ? '2026-11-17T16:00:00.000Z' : '2026-11-17T16:00:00.001Z' }))
    })

    // The network drops at the third create.
    const real = fake.fetch
    let cut = true
    client = createClient({ base: BASE, persona: PERSONA, fetch: (async (input: string, init?: RequestInit) => {
      if (cut && init?.method === 'POST' && String(init.body).includes('Buy milk')) throw new TypeError('no network')
      return real(input, init)
    }) as typeof fetch })
    fake.offline = false
    const second = tab()
    await second.ready
    await until(() => saved().length === 2, 'the first two')
    await new Promise(resolve => setTimeout(resolve, 300))
    second.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    cut = false
    const third = tab()
    await third.ready
    await until(() => {
      third.retryNow()
      return third.pending() === 0
    }, 'the writes to be stored')
    expect(saved()).toEqual(['Bread', 'Buy oat milk', 'Eggs'])
  })

  it('sends a change made just after a reload behind the ones it builds on', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    const made = Array.from({ length: 400 }, (_, i) => before.insert({ ...milk, name: `Item ${i}` }))
    await until(() => outboxed() === 400, 'the writes kept')
    before.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    const at = new Date().toISOString()
    outbox.values.forEach((change, key) => outbox.values.set(key, JSON.stringify({ ...JSON.parse(change) as object, createdAt: at })))
    const reloaded = tab()
    // Opened offline: its first read fails.
    reloaded.ready.catch(() => undefined)
    await until(() => names(reloaded).length === 400, 'the rows on screen')
    reloaded.update(made.at(-1)!.key, { name: 'Changed' })
    fake.offline = false
    await until(() => {
      reloaded.retryNow()
      return reloaded.pending() === 0
    }, 'the writes to be stored')
    expect(saved()).toContain('Changed')
  }, 20000)

  it('still sends a change that an SDK without that order stored', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    before.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    before.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    outbox.values.forEach((change, key) => outbox.values.set(key, JSON.stringify({ ...JSON.parse(change) as object, metadata: {} })))

    fake.offline = false
    const reloaded = tab()
    await reloaded.ready
    await until(() => reloaded.pending() === 0, 'the write to be stored')
    expect(saved()).toEqual(['Buy milk'])
  })

  it.each([
    ['the first tab', true],
    ['the second tab', true],
    ['the second tab, not heard from,', false],
  ])('sends from the tab left open what %s left when it closed', async (which, broadcast) => {
    const tabs = [tab({ broadcast }), tab()]
    await Promise.all(tabs.map(one => one.ready))
    const [closing, left] = which === 'the first tab' ? tabs as [Synced<Todo>, Synced<Todo>] : [tabs[1]!, tabs[0]!]
    const row = closing.insert(milk)
    await until(() => closing.currentKey(row.key) !== row.key, 'the row to be stored')
    await until(() => [...device.values.values()].some(copy => copy.includes('Buy milk')), 'the device copy')
    fake.offline = true
    // An update of a row the open tab has not heard of yet.
    closing.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 1, 'the write kept')
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    left.retryNow()
    await until(() => left.pending() === 1, 'the open tab to take the write over')
    expect(names(left)).toEqual(['Buy oat milk'])
    fake.offline = false
    left.retryNow()
    await until(() => left.pending() === 0, 'the write to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(outboxed()).toBe(0)
  })

  it.each(['an update', 'a removal'])('sends %s of a row the open tab never heard of', async (what) => {
    const left = tab()
    await left.ready
    const closing = tab({ broadcast: false })
    await closing.ready
    const row = closing.insert(milk)
    await until(() => closing.currentKey(row.key) !== row.key, 'the row to be stored')
    fake.offline = true
    if (what === 'an update') closing.update(row.key, { name: 'Buy oat milk' })
    else closing.remove(row.key)
    await until(() => outboxed() === 1, 'the write kept')
    // Closed before its device copy was saved.
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    fake.offline = false
    left.retryNow()
    await until(() => outboxed() === 0, 'the write to be sent')
    await until(() => left.pending() === 0, 'the write to be stored')
    expect(saved()).toEqual(what === 'an update' ? ['Buy oat milk'] : [])
    expect(names(left)).toEqual(saved())
  })

  // The row gets its new key only once nothing is waiting any more, so these changes name the key it had at first. The
  // other tab found the row on the server, under its address, and its device copy replaced the one with both.
  it.each([
    ['made before the row was stored', 'before'],
    ['made after the row was stored', 'after'],
    ['that adds a row to a folder just made', 'folder'],
    ['that was reloaded once', 'reloaded'],
  ])('sends a change of a new row %s, when its tab closes before the row has its new key', async (_, when) => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const plain = client
    let armed = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      // Making a folder takes more than one request, so there the row's own one is the first that fails.
      if (when === 'folder' && armed && String(init?.body).includes('Buy oat milk')) fake.offline = true
      const answer = await fake.fetch(input, init)
      if (init?.method === 'POST' && armed && when !== 'folder') {
        await gate
        // Stored, and the next request does not get through.
        fake.offline = true
      }
      return answer
    } })
    const closing = tab({ folders: true, broadcast: false })
    await closing.ready
    client = plain
    armed = true
    const folder = when === 'folder' ? closing.addFolder('Groceries').key : undefined
    const row = folder === undefined ? closing.insert(milk) : undefined
    const change = () => folder === undefined
      ? closing.update(row!.key, { name: 'Buy oat milk' })
      : void closing.insert({ ...milk, name: 'Buy oat milk' }, { folder })
    if (when === 'after') {
      // Just stored, and leaving the outbox: nothing else waited, so its address was not kept there.
      const gone = outbox.delete.bind(outbox)
      vi.spyOn(outbox, 'delete').mockImplementationOnce((key) => {
        change()
        return gone(key)
      })
    }
    else {
      change()
    }
    release()
    // What is left: the change, and the address the first one got.
    await until(() => fake.offline && outboxed() === (when === 'after' ? 1 : 2), 'the first write to be stored')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect([...outbox.values.keys()].filter(key => key.includes('|address:'))).toHaveLength(when === 'after' ? 0 : 1)
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    device.values.clear()
    fake.offline = false

    if (when === 'reloaded') {
      fake.offline = true
      const again = tab({ folders: true, broadcast: false })
      void again.ready.catch(() => undefined)
      await until(() => again.pending() === 1, 'the change again')
      again.close()
      await new Promise(resolve => setTimeout(resolve, 20))
      fake.offline = false
    }
    const left = tab({ folders: true })
    await left.ready
    left.retryNow()
    await until(() => left.pending() === 0, 'the change to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    await until(() => outboxed() === 0, 'the outbox to be empty')
    if (folder !== undefined) await until(() => rows(left)[0]?.folder === [...left.folders.values()][0]?.key && left.folders.size === 1, 'the folder of the row')
  })

  /** A tab that makes a row and changes it, and closes before it hears that the row is stored: `answer` tells it. */
  const closedWhileStoring = async () => {
    let answer: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { answer = resolve })
    const plain = client
    let sent = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      const response = await fake.fetch(input, init)
      if (init?.method === 'POST' && String(init.body).includes('Buy milk')) {
        sent = true
        await gate
      }
      return response
    } })
    const closing = tab({ broadcast: false })
    await closing.ready
    client = plain
    const row = closing.insert(milk)
    closing.update(row.key, { name: 'Buy oat milk' })
    await until(() => sent && outboxed() === 2, 'the row to be on its way')
    const create = [...outbox.values].find(([, change]) => !change.includes('Buy oat milk'))![0]
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    return { answer, create }
  }

  /**
   * The closed tab hears its answer just as another one reads the row's create, to take it over. A tab that runs an
   * earlier version of the SDK then keeps the address and removes the create, also when another one has its outbox.
   */
  const answeredWhenRead = ({ create }: { create: string }) => {
    const read = outbox.get.bind(outbox)
    const state = { answered: false }
    const { key } = JSON.parse(outbox.values.get(create)!).mutations[0].modified as { key: string }
    vi.spyOn(outbox, 'get').mockImplementation(async (at) => {
      if (at === create && !state.answered) {
        state.answered = true
        outbox.values.set(`${create.slice(0, create.lastIndexOf('|'))}|address:${key}`, stored()[0]![0])
        outbox.values.delete(create)
      }
      return read(at)
    })
    return state
  }

  // The answer comes after the tab closed, and after its changes were listed to take over: the address the row got is
  // not in that list, and the row's own create is gone from it (THU-1225).
  it.each([
    ['another tab takes its changes over', true],
    ['the next page reads its outbox', false],
  ])('sends a change of a new row that is stored just as %s', async (_, other) => {
    const left = other ? tab() : undefined
    await left?.ready
    answeredWhenRead(await closedWhileStoring())
    const open = left ?? tab()
    await open.ready
    open.retryNow()
    await until(() => saved()[0] === 'Buy oat milk' && open.pending() === 0, 'the change to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    await open.refresh()
    expect(names(open)).toEqual(['Buy oat milk'])
  })

  it('sends that change also when a third tab clears up what the closed one left', async () => {
    let go: () => void = () => undefined
    const line = new Promise<void>((resolve) => { go = resolve })
    let held = false
    const plain = client
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      if (init?.method === 'POST' && String(init.body).includes('Buy bread')) {
        held = true
        await line
      }
      return fake.fetch(input, init)
    } })
    const taking = tab()
    await taking.ready
    client = plain
    const third = tab()
    await third.ready
    const state = answeredWhenRead(await closedWhileStoring())
    // What this tab takes over waits behind a change of its own.
    taking.insert({ ...milk, name: 'Buy bread' })
    await until(() => held, 'the change in front to be on its way')
    taking.retryNow()
    await until(() => state.answered, 'the changes to be taken over')
    await new Promise(resolve => setTimeout(resolve, 50))
    third.retryNow()
    await new Promise(resolve => setTimeout(resolve, 50))
    go()
    await until(() => taking.pending() === 0 && saved().includes('Buy oat milk'), 'the change to be stored')
    expect(saved()).toEqual(['Buy bread', 'Buy oat milk'])
    // The third tab has the address in its own outbox by now, and forgets it when it looks again.
    third.retryNow()
    await until(() => outboxed() === 0, 'the outbox to be empty')
  })

  // The next page sends the same create again, and a change made there needs it until its own answer is in (THU-1225).
  it('leaves a create that the next page has taken over, when a closed tab hears that the row is stored', async () => {
    const { answer, create } = await closedWhileStoring()
    fake.offline = true
    const next = tab()
    void next.ready.catch(() => undefined)
    await until(() => next.pending() === 2, 'the next page to have both changes')
    next.remove(rows(next)[0]!.key)
    await until(() => outboxed() === 3, 'the removal kept')
    answer()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(outbox.values.has(create)).toBe(true)
    next.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    fake.offline = false
    const last = tab()
    await last.ready
    await until(() => outboxed() === 0 && last.pending() === 0, 'everything to be sent')
    expect(saved()).toEqual([])
  })

  it('sends a removal made just as the page hears that a row of an earlier page is stored', async () => {
    fake.offline = true
    const first = tab()
    void first.ready.catch(() => undefined)
    const row = first.insert(milk)
    await until(() => outboxed() === 1, 'the row kept')
    first.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    fake.offline = false

    const plain = client
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      const answer = await fake.fetch(input, init)
      // A create that an earlier page may have sent is read back, and is done after that.
      if (stored().some(([resource]) => resource === String(input)) && !fake.offline) {
        next.remove(row.key)
        fake.offline = true
      }
      return answer
    } })
    // The device takes a moment, so the removal is not in the outbox yet when the row is stored.
    const write = outbox.set.bind(outbox)
    vi.spyOn(outbox, 'set').mockImplementation(async (key, value) => {
      if (value.includes('"delete"')) await new Promise(resolve => setTimeout(resolve, 20))
      return write(key, value)
    })
    const next = tab({ broadcast: false })
    void next.ready.catch(() => undefined)
    client = plain
    await until(() => fake.offline, 'the row to be stored')
    await until(() => [...outbox.values.values()].some(change => change.includes('"delete"')), 'the removal kept')
    await new Promise(resolve => setTimeout(resolve, 50))
    next.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    device.values.clear()

    fake.offline = false
    const last = tab()
    await last.ready
    await until(() => outboxed() === 0 && last.pending() === 0, 'everything to be sent')
    expect(saved()).toEqual([])
  })

  // Such a change names the row by its first key, and the page can have the row by its address: a change made to that
  // second one ended as a conflict with the person's own (THU-1225).
  it.each([
    ['the row was stored', true],
    ['the row was sent', false],
  ])('shows a new row once while a change waits that an earlier page made, when that page closed after %s', async (_, wasStored) => {
    if (!wasStored) fake.offline = true
    const plain = client
    let armed = wasStored
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      const answer = await fake.fetch(input, init)
      if (init?.method === 'POST' && armed && String(init.body).includes('Buy milk')) fake.offline = true
      return answer
    } })
    const first = tab()
    if (wasStored) await first.ready
    else {
      void first.ready.catch(() => undefined)
      // It has its outbox after a moment.
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const row = first.insert(milk)
    first.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 2 && (!wasStored || (stored().length === 1 && fake.offline)), 'the change kept')
    await new Promise(resolve => setTimeout(resolve, 50))
    first.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    device.values.clear()
    armed = false

    // The change of the earlier page is held on its way.
    let go: () => void = () => undefined
    const line = new Promise<void>((resolve) => { go = resolve })
    let held = false
    fake.offline = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      if (init?.method === 'PUT') {
        held = true
        await line
      }
      return fake.fetch(input, init)
    } })
    const next = tab()
    void next.ready.catch(() => undefined)
    client = plain
    await until(() => held, 'the change on its way')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(names(next)).toEqual(['Buy oat milk'])

    next.update(rows(next)[0]!.key, { name: 'Buy soy milk' })
    go()
    await until(() => next.pending() === 0 && outboxed() === 0, 'everything to be sent')
    expect(saved()).toEqual(['Buy soy milk'])
    expect(names(next)).toEqual(['Buy soy milk'])
    // Everything is sent a moment before the row says so.
    await until(() => next.status(row.key) === 'synced', 'the row to be saved')
    // The key the app may have kept still names it.
    await until(() => next.currentKey(row.key) === stored()[0]![0], 'the new key')
    expect(rows(next).map(one => one.key)).toEqual([stored()[0]![0]])
  })

  it('shows a row once when a waiting change names its address and the copy has it under its first key', async () => {
    const first = tab()
    await first.ready
    const row = first.insert(milk)
    await until(() => first.currentKey(row.key) !== row.key, 'the new key')
    const address = first.currentKey(row.key)
    await until(() => [...device.values.values()].some(text => text.includes('"aliases":[[')), 'the copy saved')
    fake.offline = true
    first.update(address, { name: 'Buy oat milk' })
    await until(() => outboxed() === 1, 'the change kept')
    first.close()
    await new Promise(resolve => setTimeout(resolve, 30))
    // The copy as it was before the row had its new key: the page closed before it was saved again.
    const id = [...device.values.keys()].find(key => device.values.get(key)!.includes('Buy '))!
    const copy = JSON.parse(device.values.get(id)!) as { rows: { key: string, data: Todo }[], aliases: [string, string][] }
    copy.rows[0]!.key = row.key
    copy.rows[0]!.data.name = 'Buy milk'
    copy.aliases = []
    device.values.set(id, JSON.stringify(copy))

    const next = tab()
    void next.ready.catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(names(next)).toEqual(['Buy oat milk'])
    fake.offline = false
    next.retryNow()
    await until(() => next.pending() === 0 && outboxed() === 0, 'the change to be sent')
    expect(saved()).toEqual(['Buy oat milk'])
    await until(() => next.status(address) === 'synced', 'the row to be saved')
    expect(rows(next).map(one => one.key)).toEqual([address])
  })

  it('shows a new row once, and stores an edit of it, when the page opens twice while offline', async () => {
    const plain = client
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      const answer = await fake.fetch(input, init)
      if (init?.method === 'POST' && String(init.body).includes('Buy milk')) fake.offline = true
      return answer
    } })
    const first = tab()
    await first.ready
    const row = first.insert(milk)
    first.update(row.key, { name: 'Buy oat milk' })
    await until(() => stored().length === 1 && fake.offline, 'the row to be stored')
    // The copy is saved, with the row under its first key: the edit still waits.
    await new Promise(resolve => setTimeout(resolve, 400))
    first.close()
    await new Promise(resolve => setTimeout(resolve, 30))
    client = plain

    const second = tab()
    void second.ready.catch(() => undefined)
    // It tries to send the edit, and writes it to the outbox again with the row's address as its key.
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(names(second)).toEqual(['Buy oat milk'])
    second.close()
    await new Promise(resolve => setTimeout(resolve, 30))

    const third = tab()
    void third.ready.catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(names(third)).toEqual(['Buy oat milk'])

    third.update(rows(third)[0]!.key, { name: 'Buy soy milk' })
    fake.offline = false
    third.retryNow()
    await until(() => third.pending() === 0 && outboxed() === 0, 'everything to be sent')
    expect(saved()).toEqual(['Buy soy milk'])
    expect(third.status(row.key)).toBe('synced')
    expect(names(third)).toEqual(['Buy soy milk'])
  })

  it.each([
    ['another tab', true],
    ['the next page', false],
  ])('leaves no address on the device when %s disconnects before a closed one hears that its row is stored', async (_, other) => {
    const left = other ? tab() : undefined
    await left?.ready
    const { answer } = await closedWhileStoring()
    const open = left ?? tab()
    await open.disconnect()
    expect(outboxed()).toBe(0)
    const written = vi.spyOn(outbox, 'set')
    answer()
    await until(() => written.mock.calls.some(([key]) => key.includes('|address:')), 'the address to be kept')
    await until(() => outboxed() === 0, 'the address to be removed')
  })

  it('does not call a change a conflict because the open tab has an older row', async () => {
    const left = tab()
    await left.ready
    const row = left.insert(milk)
    await until(() => left.currentKey(row.key) !== row.key, 'the row to be stored')
    await until(() => device.values.size > 0, 'the device copy')
    const closing = tab({ broadcast: false })
    await closing.ready
    const key = rows(closing)[0]!.key
    closing.update(key, { name: 'Buy oat milk' })
    await until(() => saved()[0] === 'Buy oat milk' && closing.pending() === 0, 'the first change to be stored')
    fake.offline = true
    closing.update(key, { name: 'Buy soy milk' })
    await until(() => outboxed() === 1, 'the write kept')
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    fake.offline = false
    left.retryNow()
    await until(() => outboxed() === 0 && left.pending() === 0, 'the write to be stored')
    expect(saved()).toEqual(['Buy soy milk'])
    expect(left.status(key)).toBe('synced')
  })

  it('does not call a removal a conflict because the open tab has an older row', async () => {
    const left = tab()
    await left.ready
    const row = left.insert(milk)
    await until(() => left.currentKey(row.key) !== row.key, 'the row to be stored')
    await until(() => device.values.size > 0, 'the device copy')
    const closing = tab({ broadcast: false })
    await closing.ready
    const key = rows(closing)[0]!.key
    closing.update(key, { name: 'Buy oat milk' })
    await until(() => saved()[0] === 'Buy oat milk' && closing.pending() === 0, 'the change to be stored')
    fake.offline = true
    closing.remove(key)
    await until(() => outboxed() === 1, 'the removal kept')
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    fake.offline = false
    left.retryNow()
    await until(() => outboxed() === 0 && left.pending() === 0, 'the removal to be sent')
    expect(saved()).toEqual([])
    expect(left.conflict(key)).toBeUndefined()
  })

  it('sends what it took over also when the storage fails right after', async () => {
    const left = tab()
    await left.ready
    const closing = tab()
    await closing.ready
    fake.offline = true
    closing.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    vi.spyOn(outbox, 'delete').mockRejectedValueOnce(new Error('busy'))
    fake.offline = false
    left.retryNow()
    await until(() => saved().length === 1, 'the write to be stored')
    left.retryNow()
    await until(() => outboxed() === 0, 'the rest to be cleaned up')
    expect(saved()).toEqual(['Buy milk'])
  })

  it('looks for what a closed tab left by itself, every ten seconds', async () => {
    const timers = vi.spyOn(globalThis, 'setInterval')
    try {
      const left = tab()
      await left.ready
      const look = timers.mock.calls.find(([, every]) => every === 10_000)![0]
      const closing = tab()
      await closing.ready
      fake.offline = true
      closing.insert(milk)
      await until(() => outboxed() === 1, 'the write kept')
      closing.close()
      await new Promise(resolve => setTimeout(resolve, 20))
      look()
      await until(() => left.pending() === 1, 'the open tab to take the write over')
      expect(names(left)).toEqual(['Buy milk'])
    }
    finally {
      timers.mockRestore()
    }
  })

  it('leaves alone what an open tab still has to send', async () => {
    const tabs = [tab(), tab()]
    await Promise.all(tabs.map(one => one.ready))
    fake.offline = true
    tabs[1]!.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    tabs[0]!.retryNow()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(tabs[0]!.pending()).toBe(0)
    expect(tabs[1]!.pending()).toBe(1)
  })

  it('sends what a page with an earlier version of the SDK left', async () => {
    const before = sync()
    await before.ready
    await until(() => device.values.size > 0, 'the device copy')
    fake.offline = true
    before.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    before.close()

    const later = tab()
    await until(() => later.pending() === 1, 'the write to be found')
    expect(names(later)).toEqual(['Buy milk'])
    fake.offline = false
    later.retryNow()
    await until(() => later.pending() === 0, 'the write to be stored')
    expect(saved()).toEqual(['Buy milk'])
  })

  it('removes what every tab kept on disconnect', async () => {
    const tabs = [tab(), tab()]
    await Promise.all(tabs.map(one => one.ready))
    const other = tab({ container: 'Lists' })
    await other.ready
    fake.offline = true
    tabs.forEach(one => one.insert(milk))
    other.insert({ ...milk, name: 'Of another sync' })
    await until(() => outboxed() === 3, 'three writes kept')
    tabs[1]!.close()
    await tabs[0]!.disconnect()
    expect(outboxed()).toBe(1)
    expect([...outbox.values.values()][0]).toContain('Of another sync')
  })

  it('answers a second disconnect with the first, so a tab opened since keeps its copy', async () => {
    const first = tab()
    await first.ready
    await first.disconnect()
    const later = tab()
    await later.ready
    fake.offline = true
    later.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    await first.disconnect()
    expect(outboxed()).toBe(1)
  })

  it.each([['waits', false], ['is being taken over', true]])('keeps nothing on the device after a disconnect while a change in another tab %s', async (_, taking) => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    fake.offline = true
    const row = other.insert(milk)
    other.update(row.key, { name: 'Buy oat milk' })
    await until(() => outboxed() === 2, 'the writes kept')
    if (taking) {
      const closing = tab()
      await closing.ready.catch(() => undefined)
      closing.insert({ ...milk, name: 'From a closed tab' })
      await until(() => outboxed() === 3, 'the third write kept')
      closing.close()
      await new Promise(resolve => setTimeout(resolve, 20))
      other.retryNow()
    }
    await first.disconnect()
    other.retryNow()
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(outboxed()).toBe(0)
    expect(device.values.size).toBe(0)

    // The other tab goes on with what it has, in memory.
    expect(names(other)).toContain('Buy oat milk')
    expect(other.status(row.key)).toBe('waiting')
    fake.offline = false
    other.insert({ ...milk, name: 'Buy bread' })
    other.retryNow()
    await until(() => other.pending() === 0, 'the writes to be stored')
    expect(saved()).toEqual(expect.arrayContaining(['Buy bread', 'Buy oat milk']))
    await other.refresh()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(outboxed()).toBe(0)
    expect(device.values.size).toBe(0)
  })

  it('does not keep what a disconnect removed while it was being taken over', async () => {
    const [left, closing] = [tab(), tab()]
    await Promise.all([left.ready, closing.ready])
    fake.offline = true
    closing.insert(milk)
    await until(() => outboxed() === 1, 'the write kept')
    closing.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    const from = [...outbox.values.keys()][0]!
    const set = outbox.set.bind(outbox)
    // The disconnect removes it just as this tab stores its own copy.
    vi.spyOn(outbox, 'set').mockImplementation(async (key, value) => {
      await set(key, value)
      await outbox.delete(from)
    })
    left.retryNow()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(outboxed()).toBe(0)
    expect(left.pending()).toBe(0)
  })

  it('sends an edit that waits behind a write under way when another tab disconnects', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let held = 0
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      if (init?.method === 'POST' && String(init.body).includes('Buy milk') && held++ === 0) await gate
      return fake.fetch(input, init)
    } })
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    const row = other.insert(milk)
    other.update(row.key, { name: 'Buy oat milk' })
    await until(() => held === 1, 'the write under way')
    await first.disconnect()
    await new Promise(resolve => setTimeout(resolve, 50))
    release()
    await until(() => other.pending() === 0, 'the writes to be stored')
    expect(saved()).toEqual(['Buy oat milk'])
    expect(outboxed()).toBe(0)
  })

  // No Web Locks, or no storage: the tab has no outbox, so the app must hear that the change was not kept.
  it.each([['an insert', false], ['a batch', true]])('says that %s failed where it cannot be kept, and sends it when asked', async (_, inBatch) => {
    const synced = sync({ leaderElection: follower })
    await synced.ready
    fake.offline = true
    let key = ''
    let bread = ''
    if (inBatch) {
      synced.batch(() => {
        key = synced.insert(milk).key
        bread = synced.insert({ ...milk, name: 'Buy bread' }).key
      })
    }
    else {
      key = synced.insert(milk).key
    }
    await until(() => synced.status(key) === 'failed', 'the failure')
    const before = [key, bread]
    expect(synced.failure(key)?.detail).toBeTruthy()

    fake.offline = false
    synced.retry(key)
    await until(() => synced.status(key) === 'synced', 'the write to be stored')
    await until(() => synced.status(bread) === 'synced', 'the rest of the batch')
    expect(saved()).toEqual(inBatch ? ['Buy bread', 'Buy milk'] : ['Buy milk'])
    expect(before.map(one => synced.failure(one))).toEqual([undefined, undefined])
    expect(before.map(one => synced.status(one))).toEqual(['synced', 'synced'])
  })
})
