import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LeaderElection, OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import { openSync } from '../src/sync.js'
import type { DeviceStore, Synced, SyncOptions } from '../src/sync.js'
import type { Todo } from '../src/generated/todo.js'
import { todoShape } from '../src/generated/todo.js'
import { BASE, FakeHypersona, PERSONA } from './fake-hypersona.js'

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
    store: device as DeviceStore,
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
    expect(synced.rows.get(row.key)?.resource).toBe(stored()[0]![0])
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

  it('merges a change made elsewhere to another property without asking', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(row.key)!.resource!
    // An agent sets a due date; this device has not read it yet.
    const agent = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...agent, actionStatus: 'CompletedActionStatus', endTime: now }))

    synced.update(row.key, { name: 'Buy oat milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    const body = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    expect(body.name).toBe('Buy oat milk')
    expect(body.actionStatus).toBe('CompletedActionStatus')
    expect(synced.rows.get(row.key)?.data).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus', endTime: now })
  })

  it('keeps the stored value when both sides changed the same property, and useMine writes mine', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(row.key)!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))

    synced.update(row.key, { name: 'Buy soy milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('conflict')
    expect(synced.conflict(row.key)?.mine).toEqual({ name: 'Buy soy milk' })
    expect(synced.rows.get(row.key)?.data.name).toBe('Buy oat milk')

    synced.useMine(row.key)
    await synced.flush()
    expect(synced.status(row.key)).toBe('synced')
    expect(synced.rows.get(row.key)?.data.name).toBe('Buy soy milk')
    expect(fake.resources.get(resource)!.body).toContain('Buy soy milk')
  })

  it('lets onConflict pick this device\'s value', async () => {
    const synced = sync({ onConflict: () => 'mine' })
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(row.key)!.resource!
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
    const resource = synced.rows.get(row.key)!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy oat milk' }))

    synced.update(row.key, { name: 'Buy soy milk' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    expect(synced.conflict(row.key)).toBeUndefined()
    expect(synced.rows.get(row.key)?.data.name).toBe('Buy oat milk')
    expect(fake.resources.get(resource)!.body).toContain('Buy oat milk')
  })

  it('merges against the row as this device saw it, even after a refresh read the other writer\'s value', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const resource = synced.rows.get(row.key)!.resource!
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
    const resource = synced.rows.get(row.key)!.resource!
    const theirs = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    fake.update(resource, JSON.stringify({ ...theirs, name: 'Buy milk and bread' }))

    synced.remove(row.key)
    expect(synced.rows.get(row.key)).toBeUndefined()
    await synced.flush()

    expect(synced.status(row.key)).toBe('conflict')
    expect(synced.conflict(row.key)?.kind).toBe('delete')
    expect(synced.rows.get(row.key)?.data.name).toBe('Buy milk and bread')
    synced.useMine(row.key)
    await synced.flush()
    expect(stored()).toHaveLength(0)
  })

  it('marks a refused write as failed, undoes it on screen, and retry sends it again', async () => {
    const synced = sync()
    await synced.ready
    fake.refuse = () => ({ detail: 'The name is too long for this shape' })

    const row = synced.insert(milk)
    await synced.flush()
    await until(() => synced.status(row.key) === 'failed', 'failed')
    expect(synced.failure(row.key)).toMatchObject({ kind: 'insert', status: 422, detail: 'The name is too long for this shape' })
    expect(synced.rows.get(row.key)).toBeUndefined()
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

      const parentResource = synced.rows.get(parent.key)!.resource!
      expect(fake.resources.get(synced.rows.get(step.key)!.resource!)!.body).toContain(parentResource)
      expect(synced.rows.get(step.key)?.data.stepOf).toBe(parent.key)
      await synced.refresh()
      expect(synced.rows.get(step.key)?.data.stepOf).toBe(parent.key)
    }
    finally {
      synced.close()
    }
  })

  it('puts a row in a folder that is made in the same go', async () => {
    const synced = sync({ folders: true })
    await synced.ready

    const folder = synced.addFolder('Groceries')
    const row = synced.insert(milk, { folder: folder.key })
    expect(synced.folders.get(folder.key)?.title).toBe('Groceries')
    await synced.flush()
    await until(() => synced.status(row.key) === 'synced', 'synced')

    const container = synced.folders.get(folder.key)!.container!
    expect(fake.members(container)).toEqual([synced.rows.get(row.key)!.resource])

    await synced.refresh()
    expect(synced.rows.get(row.key)?.folder).toBe(folder.key)
    expect([...synced.folders.values()].map(f => f.key)).toEqual([folder.key])
  })

  it('reads what another writer stored, and drops what it deleted', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    const other = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const todos = await other.shape(todoShape, { container: 'Todos' })
    await todos.create({ ...milk, name: 'Call the vet' })
    fake.resources.delete(synced.rows.get(row.key)!.resource!)

    await synced.refresh()

    expect(names(synced)).toEqual(['Call the vet'])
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

  it('marks a change to a row deleted elsewhere as failed', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    fake.resources.delete(synced.rows.get(row.key)!.resource!)

    synced.update(row.key, { name: 'Buy oat milk' })
    await until(() => synced.status(row.key) === 'failed', 'failed')

    expect(synced.failure(row.key)).toMatchObject({ kind: 'update', status: 404, detail: 'This was deleted elsewhere.' })
    expect(synced.rows.get(row.key)).toBeUndefined()
  })

  it('treats deleting a row that is already gone as done', async () => {
    const synced = sync()
    await synced.ready
    const row = synced.insert(milk)
    await synced.flush()
    fake.resources.delete(synced.rows.get(row.key)!.resource!)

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
