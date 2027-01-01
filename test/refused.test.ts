import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { LeaderElection, OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import { openSync } from '../src/sync.js'
import type { DeviceStore, Row, Synced, SyncOptions } from '../src/sync.js'
import { RefusedChanges } from '../src/refused.js'
import type { Kept, Later } from '../src/refused.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { BASE, FakeHypersona, PERSONA } from './fake-hypersona.js'
import { webLocks } from './web-locks.js'

// What the server refused, and what lost to a change made elsewhere, is still there after a reload (THU-848, SDK-13).
// Against test/fake-hypersona.ts, a fixture: nothing here is evidence about real authorization.

const milk: Todo = { name: 'Buy milk', actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' }
const TOO_LONG = 'The name is too long for this shape'

class MemoryStore {
  values = new Map<string, string>()
  get = async (key: string) => this.values.get(key) ?? null
  set = async (key: string, value: string) => void this.values.set(key, value)
  delete = async (key: string) => void this.values.delete(key)
  keys = async () => [...this.values.keys()]
  clear = async () => this.values.clear()
}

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

/** A tab that keeps no outbox. */
const follower: LeaderElection = {
  requestLeadership: async () => false,
  releaseLeadership: () => undefined,
  isLeader: () => false,
  onLeadershipChange: () => () => undefined,
}

let fake: FakeHypersona
let client: Client
let device: MemoryStore
let outbox: MemoryStore
const open: Synced<Todo>[] = []

function tab(options: SyncOptions<Todo> = {}, iri = todoShape.iri): Synced<Todo> {
  const synced = openSync(client, { ...todoShape, iri }, { container: 'Todos', store: device, outbox, onlineDetector: online(), refreshEvery: 0, live: false, ...options })
  open.push(synced)
  synced.ready.catch(() => undefined)
  return synced
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await pause(10)
  }
  throw new Error(`Timed out waiting for ${what}`)
}
const documents = () => [...fake.resources].filter(([, resource]) => resource.kind === 'data')
const saved = () => documents().map(([, resource]) => (JSON.parse(resource.body) as Todo).name).sort()
const names = (synced: Synced<Todo>) => [...synced.rows.values()].map(row => row.data.name).sort()
const refusedKeys = () => [...device.values.keys()].filter(key => key.endsWith(' refused'))
/** Refuses every request of this method, until `allow()`. */
let refusal: { method: string, detail: string, status?: number } | undefined
const refuse = (method: string, detail = TOO_LONG) => {
  refusal = { method, detail }
}
const allow = () => {
  refusal = undefined
}
/** Sees the address of every request before it is sent, and may hold it up. */
let hold: ((address: string) => Promise<void> | undefined) | undefined
/** What becomes of a write, by its body: refused, lost before the server sees it, or stored while its answer is lost. */
let connection: ((body: string) => 'refuse' | 'drop' | 'lose' | undefined) | undefined
const failed = (synced: Synced<Todo>, key: string) => until(() => synced.status(key) === 'failed', 'the refusal')
const isSynced = (synced: Synced<Todo>, key: string) => until(() => synced.status(key) === 'synced' && synced.pending() === 0, 'the write to be stored')

/** A tab with one stored row, whose device copy is saved. */
async function withRow(options: SyncOptions<Todo> = {}) {
  const synced = tab(options)
  await synced.ready
  const first = synced.insert(milk)
  await until(() => synced.currentKey(first.key) !== first.key, 'the new key')
  await pause(250)
  return { synced, key: synced.currentKey(first.key) }
}

/** The page is closed once its device copy is saved, and opened again. */
async function reload(synced: Synced<Todo>, options: SyncOptions<Todo> = {}) {
  await pause(250)
  synced.close()
  await pause(30)
  const next = tab(options)
  await next.ready
  return next
}

beforeEach(() => {
  webLocks()
  fake = new FakeHypersona()
  allow()
  connection = undefined
  hold = undefined
  client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
    await hold?.(String(input))
    // A search is a POST too, and is let through.
    const searches = String(input).includes('/types/search')
    const what = fake.offline || (init?.method ?? 'GET') === 'GET' || searches ? undefined : connection?.(String(init?.body ?? ''))
    if (what === 'refuse') return new Response(JSON.stringify({ status: 403, detail: 'No access' }), { status: 403, headers: { 'Content-Type': 'application/problem+json' } })
    if (what === 'drop') throw new TypeError('no connection')
    if (what === 'lose') {
      await fake.fetch(input, init)
      throw new TypeError('the answer was lost')
    }
    if (fake.offline || refusal === undefined || init?.method !== refusal.method || searches) return fake.fetch(input, init)
    return new Response(JSON.stringify({ status: refusal.status ?? 422, detail: refusal.detail }), { status: refusal.status ?? 422, headers: { 'Content-Type': 'application/problem+json' } })
  } })
  device = new MemoryStore()
  outbox = new MemoryStore()
})
afterEach(async () => {
  open.splice(0).forEach(synced => synced.close())
  await pause(20)
  Reflect.deleteProperty(navigator, 'locks')
})

describe('a change the server refused, after a reload', () => {
  it('lists a new row that is in no row, and retry stores it once', async () => {
    const before = tab()
    await before.ready
    refuse('POST')
    const row = before.insert(milk)
    await failed(before, row.key)

    const after = await reload(before)
    expect(names(after)).toEqual([])
    expect(after.failures()).toMatchObject([{ key: row.key, kind: 'insert', status: 422, detail: TOO_LONG, wanted: { data: milk } }])
    expect(after.status(row.key)).toBe('failed')
    expect(after.failure(row.key)).toEqual(after.failures()[0])

    allow()
    after.retry(row.key)
    await isSynced(after, row.key)
    expect(saved()).toEqual(['Buy milk'])
    expect(after.failures()).toEqual([])
    await until(() => refusedKeys().length === 0, 'the list to go')
    const later = await reload(after)
    expect(later.failures()).toEqual([])
    expect(saved()).toEqual(['Buy milk'])
  })

  it('sends it again when the app asks as soon as it hears of the refusal', async () => {
    const synced = tab()
    await synced.ready
    refuse('POST')
    let asked = 0
    const stop = synced.onStatus(() => {
      const [failure] = synced.failures()
      if (failure === undefined || asked > 0) return
      asked++
      allow()
      synced.retry(failure.key)
    })
    synced.insert(milk)
    await until(() => saved().length === 1 && synced.pending() === 0, 'the write')
    stop()
    await pause(50)
    expect(names(synced)).toEqual(['Buy milk'])
    expect(synced.failures()).toEqual([])
    expect(asked).toBe(1)
  })

  it('makes a change again on the row as it is now, also one that takes a property out', async () => {
    const { synced, key } = await withRow()
    synced.update(key, { endTime: '2026-11-18T16:00:00.000Z' })
    await isSynced(synced, key)
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk', endTime: undefined })
    await failed(synced, key)

    const after = await reload(synced)
    expect(names(after)).toEqual(['Buy milk'])
    expect(after.status(key)).toBe('failed')
    expect(after.failure(key)?.wanted?.data).toEqual({ ...milk, name: 'Buy oat milk' })
    allow()
    after.retry(key)
    await isSynced(after, key)
    expect(saved()).toEqual(['Buy oat milk'])
    expect(JSON.parse(documents()[0]![1].body)).not.toHaveProperty('endTime')
  })

  it('removes a row again', async () => {
    const { synced, key } = await withRow()
    refuse('DELETE', 'Not allowed')
    synced.remove(key)
    await failed(synced, key)

    const after = await reload(synced)
    expect(after.failure(key)).toMatchObject({ kind: 'delete', detail: 'Not allowed' })
    expect(names(after)).toEqual(['Buy milk'])
    allow()
    after.retry(key)
    await until(() => saved().length === 0, 'the row to go')
    await until(() => after.failures().length === 0, 'nothing left')
  })

  it('makes a folder again', async () => {
    const before = tab({ folders: true })
    await before.ready
    refuse('POST')
    const folder = before.addFolder('Groceries')
    await failed(before, folder.key)

    const after = await reload(before, { folders: true })
    expect(after.failures()).toMatchObject([{ key: folder.key, kind: 'insert', wantedFolder: { title: 'Groceries' } }])
    allow()
    after.retry(folder.key)
    await isSynced(after, folder.key)
    expect([...after.folders.values()].map(one => one.title)).toEqual(['Groceries'])
  })

  it('makes a folder again on the page that added it', async () => {
    const before = tab({ folders: true })
    await before.ready
    refuse('POST')
    const folder = before.addFolder('Groceries')
    await failed(before, folder.key)
    allow()
    before.retry(folder.key)
    await until(() => before.folders.get(before.currentKey(folder.key))?.container !== undefined, 'the folder stored')
    expect(before.failures()).toEqual([])
    expect([...before.folders.values()].map(one => one.title)).toEqual(['Groceries'])
  })

  it('forgets it for good once the person dismisses it, or changes the row', async () => {
    const { synced, key } = await withRow()
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    const second = await reload(synced)
    second.dismiss(key)
    expect(second.status(key)).toBe('synced')
    const third = await reload(second)
    expect(third.failures()).toEqual([])

    third.update(key, { name: 'Buy soy milk' })
    await failed(third, key)
    const fourth = await reload(third)
    allow()
    fourth.update(key, { name: 'Buy rice milk' })
    await isSynced(fourth, key)
    const fifth = await reload(fourth)
    expect(fifth.failures()).toEqual([])
    expect(saved()).toEqual(['Buy rice milk'])
  })

  it('keeps a retry that waits for the network in the outbox alone', async () => {
    const before = tab()
    await before.ready
    refuse('POST')
    const row = before.insert(milk)
    await failed(before, row.key)
    allow()
    fake.offline = true
    before.retry(row.key)
    await until(() => refusedKeys().length === 0, 'the outbox to have it')
    expect(before.failures()).toEqual([])

    const after = await reload(before)
    expect(after.failures()).toEqual([])
    fake.offline = false
    after.retryNow()
    await until(() => after.pending() === 0, 'the write')
    expect(saved()).toEqual(['Buy milk'])
  })

  it('says that a row was deleted elsewhere when it is changed again, and keeps what was wanted', async () => {
    const { synced, key } = await withRow()
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    const after = await reload(synced)
    allow()
    fake.resources.delete(key)
    await after.refresh()

    after.retry(key)
    expect(after.failure(key)).toMatchObject({ status: 404, detail: 'This was deleted elsewhere.', wanted: { data: { name: 'Buy oat milk' } } })
    // There is nothing to send any more.
    after.retry(key)
    expect(after.failures()).toHaveLength(1)
    after.dismiss(key)
    expect(after.failures()).toEqual([])
  })

  it('takes a row that is gone for removed', async () => {
    const { synced, key } = await withRow()
    refuse('DELETE')
    synced.remove(key)
    await failed(synced, key)
    const after = await reload(synced)
    fake.resources.delete(key)
    await after.refresh()
    after.retry(key)
    expect(after.failures()).toEqual([])
    expect(after.status(key)).toBe('synced')
  })

  it('keeps the changes made to a new row before its insert was refused', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    const row = before.insert(milk)
    before.update(row.key, { name: 'Buy oat milk' })
    await until(() => outbox.values.size === 2, 'both kept')
    refuse('POST')
    fake.offline = false
    before.retryNow()
    await until(() => before.pending() === 0, 'both refused')
    expect(before.failures()).toMatchObject([{ kind: 'insert', detail: TOO_LONG, wanted: { data: { name: 'Buy oat milk' } } }])

    const after = await reload(before)
    allow()
    after.retry(row.key)
    await isSynced(after, row.key)
    expect(saved()).toEqual(['Buy oat milk'])
  })

  it.each([
    ['another property', { endTime: '2026-11-18T16:00:00.000Z' }, 1],
    ['the same property', { name: 'Buy rice milk' }, 0],
  ])('and a later change of %s that still waited is sent', async (_, change, left) => {
    const { synced, key } = await withRow()
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    await pause(30)
    const [name, list] = [refusedKeys()[0]!, device.values.get(refusedKeys()[0]!)!]
    allow()
    fake.offline = true
    synced.update(key, change)
    await until(() => outbox.values.size === 1, 'the change kept')
    await pause(30)
    synced.close()
    // As when it was made before the refusal: it does not take its place.
    outbox.values.forEach((text, at) => {
      const { metadata, ...kept } = JSON.parse(text) as { metadata: object }
      outbox.values.set(at, JSON.stringify({ ...kept, metadata: { ...metadata, replaces: [] } }))
    })
    device.values.set(name, list)
    await pause(30)

    fake.offline = false
    const after = tab()
    await after.ready
    await until(() => after.pending() === 0, 'the change')
    expect(JSON.parse(documents()[0]![1].body)).toMatchObject(change)
    expect(after.failures()).toHaveLength(left)
    expect(after.status(key)).toBe(left === 1 ? 'failed' : 'synced')
  })

  it('sends a change that is both refused and still in the outbox, as after a page that closed in between', async () => {
    const before = tab()
    await before.ready
    fake.offline = true
    const row = before.insert(milk)
    await until(() => outbox.values.size === 1, 'the write kept')
    const kept = [...outbox.values]
    refuse('POST')
    fake.offline = false
    before.retryNow()
    await failed(before, row.key)
    await until(() => outbox.values.size === 0, 'the outbox to let go')
    await pause(30)
    before.close()
    kept.forEach(([key, text]) => outbox.values.set(key, text))
    allow()

    await pause(30)
    const after = tab()
    await after.ready
    await until(() => after.pending() === 0, 'the write')
    expect(saved()).toEqual(['Buy milk'])
    expect(after.failures()).toEqual([])
    await until(() => refusedKeys().length === 0, 'the list to go')
  })

  it('names the row by its address when the device copy was never saved with it', async () => {
    const before = tab()
    await before.ready
    const row = before.insert(milk)
    before.update(row.key, { name: 'Buy oat milk' })
    refuse('PUT')
    await until(() => before.failures().length === 1, 'the refusal')
    await pause(30)
    before.close()
    const [list] = refusedKeys()
    device.values.forEach((_, key) => key === list || device.values.delete(key))

    const after = tab()
    await after.ready
    const [address] = documents()[0]!
    expect(after.currentKey(row.key)).toBe(address)
    expect(after.status(address)).toBe('failed')
  })

  it.each([[false], [true]])('keeps a batch that could not be sent, and makes it again whole (without Web Locks: %s)', async (without) => {
    if (without) Reflect.deleteProperty(navigator, 'locks')
    const { synced, key } = await withRow({ leaderElection: follower })
    // Where the browser has Web Locks every tab has an outbox, so this one gives it a store that refuses.
    outbox.set = () => Promise.reject(new Error('The disk is full'))
    fake.offline = true
    synced.batch(() => {
      synced.insert({ ...milk, name: 'Buy bread' })
      synced.remove(key)
    })
    await until(() => synced.failures().length === 2, 'the failure')
    expect(synced.failures().map(failure => failure.kind)).toEqual(['insert', 'delete'])

    const after = await reload(synced, { leaderElection: follower })
    expect(after.failures().map(failure => failure.wanted?.data.name)).toEqual(['Buy bread', undefined])
    fake.offline = false
    outbox.set = async (at, text) => void outbox.values.set(at, text)
    after.retry(key)
    await until(() => saved().join() === 'Buy bread', 'the batch')
    await until(() => after.failures().length === 0, 'nothing left')
  })

  describe('the writes of a batch after a refused one (THU-1334)', () => {
    /** A move that is refused: the copy goes to another folder, and the original is removed after it. */
    async function refusedMove(options: SyncOptions<Todo> = {}) {
      const { synced, key } = await withRow({ folders: true, ...options })
      const folder = synced.addFolder('Groceries')
      await isSynced(synced, folder.key)
      refuse('POST')
      let copy = ''
      synced.batch(() => {
        copy = synced.insert(milk, { folder: folder.key }).key
        synced.remove(key)
      })
      await failed(synced, copy)
      return { synced, key, copy, folder }
    }
    /** Everything is sent, and nothing is refused any more. */
    async function decided(synced: Synced<Todo>) {
      await until(() => synced.failures().length === 0, 'no refusal')
      await pause(50)
      await synced.flush()
      expect(synced.failures()).toEqual([])
    }
    const places = (synced: Synced<Todo>) => [...synced.rows.values()].map(row => synced.folders.get(row.folder ?? '')?.title)

    it.each([[false], [true]])('sends them with it, so a moved row is there once (after a reload: %s)', async (reloads) => {
      const move = await refusedMove()
      const synced = reloads ? await reload(move.synced, { folders: true }) : move.synced
      expect(synced.failure(move.copy)).toMatchObject({ kind: 'insert', notSent: [{ key: move.key, kind: 'delete' }] })
      expect(places(synced)).toEqual([undefined])
      allow()
      synced.retry(move.copy)
      await decided(synced)
      expect(saved()).toEqual(['Buy milk'])
      expect(places(synced)).toEqual(['Groceries'])
    })

    it('goes on after a second refusal', async () => {
      const { synced, copy } = await refusedMove()
      synced.retry(copy)
      await until(() => synced.status(copy) === 'saving', 'the next try')
      await failed(synced, copy)
      allow()
      synced.retry(copy)
      await decided(synced)
      expect(places(synced)).toEqual(['Groceries'])
    })

    it.each([['here', false], ['here, before a reload', true]])('does not remove a row that was changed %s since', async (_, reloads) => {
      const move = await refusedMove()
      move.synced.update(move.key, { name: 'Buy oat milk' })
      await isSynced(move.synced, move.key)
      const synced = reloads ? await reload(move.synced, { folders: true }) : move.synced
      allow()
      synced.retry(move.copy)
      await decided(synced)
      expect(saved()).toEqual(['Buy milk', 'Buy oat milk'])
      expect(names(synced)).toEqual(['Buy milk', 'Buy oat milk'])
    })

    it('does not remove a row that another app changed since, and says so', async () => {
      const { synced, key, copy } = await refusedMove()
      const other = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
      const todos = await other.shape(todoShape, { container: 'Todos' })
      const resource = synced.rows.get(key)!.resource!
      await todos.update(await todos.read(resource), { ...milk, name: 'Buy oat milk' })
      allow()
      synced.retry(copy)
      await decided(synced)
      expect(saved()).toEqual(['Buy milk', 'Buy oat milk'])
      expect(synced.status(key)).toBe('conflict')
    })

    it('drops them when the person dismisses the refused one', async () => {
      const { synced, copy } = await refusedMove()
      synced.dismiss(copy)
      expect(synced.failures()).toEqual([])
      const after = await reload(synced, { folders: true })
      expect([after.failures(), places(after)]).toEqual([[], [undefined]])
    })

    it.each([[false], [true]])('stores a row that was added with a refused folder (after a reload: %s)', async (reloads) => {
      const before = tab({ folders: true })
      await before.ready
      // The home folder is there already: only the new one is refused.
      const first = before.insert({ ...milk, name: 'Buy bread' })
      await isSynced(before, first.key)
      refuse('POST')
      let folder = ''
      before.batch(() => {
        folder = before.addFolder('Groceries').key
        before.insert(milk, { folder })
      })
      await failed(before, folder)
      expect(before.failures()).toMatchObject([{ key: folder, wantedFolder: { title: 'Groceries' }, notSent: [{ kind: 'insert', wanted: { data: { name: 'Buy milk' } } }] }])
      const synced = reloads ? await reload(before, { folders: true }) : before
      allow()
      synced.retry(folder)
      await decided(synced)
      expect(saved()).toEqual(['Buy bread', 'Buy milk'])
      expect(places(synced).sort()).toEqual(['Groceries', undefined])
    })

    it('makes a change after a refused one only where the property is as it was', async () => {
      const { synced, key } = await withRow()
      const other = synced.insert({ ...milk, name: 'Buy bread' })
      const third = synced.insert({ ...milk, name: 'Buy eggs' })
      await isSynced(synced, other.key)
      await isSynced(synced, third.key)
      refuse('PUT')
      synced.batch(() => {
        synced.update(key, { name: 'Buy oat milk' })
        synced.update(other.key, { name: 'Buy white bread' })
        synced.update(third.key, { name: 'Buy six eggs' })
      })
      await failed(synced, key)
      allow()
      synced.update(other.key, { name: 'Buy rye bread' })
      await isSynced(synced, other.key)
      synced.retry(key)
      await decided(synced)
      expect(saved()).toEqual(['Buy oat milk', 'Buy rye bread', 'Buy six eggs'])
    })

    it('keeps what came after a change to a new row that was refused before', async () => {
      const { synced, key } = await withRow()
      refuse('POST')
      const bread = synced.insert({ ...milk, name: 'Buy bread' })
      synced.batch(() => {
        synced.update(bread.key, { name: 'Buy rye bread' })
        synced.remove(key)
      })
      await until(() => synced.failure(bread.key)?.wanted?.data.name === 'Buy rye bread', 'both refusals')
      expect(synced.failure(bread.key)?.notSent).toMatchObject([{ key, kind: 'delete' }])
      allow()
      synced.retry(bread.key)
      await decided(synced)
      expect(saved()).toEqual(['Buy rye bread'])
    })

    it('stores nothing twice when two tabs send it again', async () => {
      const { synced, copy, key } = await refusedMove()
      const second = tab({ folders: true })
      await second.ready
      await until(() => second.failures().length === 1, 'the refusal in the other tab')
      synced.update(key, { name: 'Buy oat milk' })
      await isSynced(synced, key)
      await until(() => names(second).includes('Buy oat milk'), 'the change in the other tab')
      allow()
      synced.retry(copy)
      second.retry(copy)
      await decided(synced)
      await decided(second)
      expect(saved()).toEqual(['Buy milk', 'Buy oat milk'])
    })

    const placed = (synced: Synced<Todo>) => [...synced.rows.values()].map(row => `${row.data.name} in ${synced.folders.get(row.folder ?? '')?.title ?? 'home'}`).sort()
    const wanted = (synced: Synced<Todo>) => synced.failures().map(failure => failure.wanted?.data.name)
    /** Everything that can be sent is sent, in every tab. What is refused stays. */
    async function settled(...tabs: Synced<Todo>[]) {
      await pause(20)
      await until(() => tabs.every(synced => synced.pending() === 0), 'the writes')
      await pause(150)
      for (const synced of tabs) await synced.flush()
    }
    /** A to-do with one step is moved while offline: two copies, then two removals. The first copy is refused. */
    async function moveOfTwo(then: (synced: Synced<Todo>, step: string, first: string) => void) {
      const { synced, key } = await withRow({ folders: true })
      const folder = synced.addFolder('Groceries')
      const step = synced.insert({ ...milk, name: 'step' })
      await isSynced(synced, folder.key)
      await isSynced(synced, step.key)
      fake.offline = true
      let copy = '', stepCopy = ''
      synced.batch(() => {
        copy = synced.insert(milk, { folder: folder.key }).key
        stepCopy = synced.insert({ ...milk, name: 'step' }, { folder: folder.key }).key
        synced.remove(step.key)
        synced.remove(key)
      })
      await pause(30)
      then(synced, stepCopy, copy)
      await pause(30)
      refuse('POST')
      fake.offline = false
      synced.retryNow()
      await failed(synced, copy)
      await settled(synced)
      allow()
      return { synced, copy, stepCopy }
    }

    it.each([[false], [true]])('keeps a row whose newer change was refused (after a reload: %s)', async (reloads) => {
      const { synced: before, key } = await withRow({ folders: true })
      const folder = before.addFolder('Groceries')
      await isSynced(before, folder.key)
      refuse('POST')
      let copy = ''
      before.batch(() => {
        copy = before.insert(milk, { folder: folder.key }).key
        before.remove(key)
      })
      await failed(before, copy)
      refuse('PUT')
      before.update(key, { name: 'Buy oat milk' })
      await failed(before, key)
      const synced = reloads ? await reload(before, { folders: true }) : before
      allow()
      synced.retry(copy)
      await settled(synced)
      expect([placed(synced), wanted(synced)]).toEqual([['Buy milk in Groceries', 'Buy milk in home'], ['Buy oat milk']])
    })

    it('does not put an older change in the place of a newer one that was refused', async () => {
      const { synced, key } = await withRow()
      const other = synced.insert({ ...milk, name: 'bread' })
      await isSynced(synced, other.key)
      refuse('PUT')
      synced.batch(() => {
        synced.update(key, { name: 'oat milk' })
        synced.update(other.key, { name: 'white bread' })
      })
      await failed(synced, key)
      synced.update(other.key, { name: 'rye bread' })
      await failed(synced, other.key)
      allow()
      synced.retry(key)
      await settled(synced)
      expect([saved(), wanted(synced)]).toEqual([['bread', 'oat milk'], ['rye bread']])
    })

    it.each([[false], [true]])('keeps a change made to a copy before the batch was refused (after a reload: %s)', async (reloads) => {
      const move = await moveOfTwo((synced, step) => synced.update(step, { actionStatus: 'CompletedActionStatus' }))
      const synced = reloads ? await reload(move.synced, { folders: true }) : move.synced
      synced.retry(move.copy)
      await settled(synced)
      const stored = [...synced.rows.values()].find(row => row.data.name === 'step')?.data.actionStatus
      expect(stored === 'CompletedActionStatus' || synced.failures().some(failure => failure.wanted?.data.actionStatus === 'CompletedActionStatus')).toBe(true)
    })

    it('does not bring back a copy that was removed before the batch was refused', async () => {
      const { synced, copy } = await moveOfTwo((moved, step) => moved.remove(step))
      synced.retry(copy)
      await settled(synced)
      expect(placed(synced)).toEqual(['Buy milk in Groceries'])
    })

    it('stores each row once when two tabs send two moved rows again at the same time', async () => {
      const { synced, key } = await withRow({ folders: true })
      const folder = synced.addFolder('Groceries')
      const second = synced.insert({ ...milk, name: 'bread' })
      await isSynced(synced, folder.key)
      await isSynced(synced, second.key)
      refuse('POST')
      let copy = ''
      synced.batch(() => {
        copy = synced.insert(milk, { folder: folder.key }).key
        synced.remove(key)
        synced.insert({ ...milk, name: 'bread' }, { folder: folder.key })
        synced.remove(second.key)
      })
      await failed(synced, copy)
      const other = tab({ folders: true })
      await other.ready
      await until(() => other.failures().length === 1, 'the refusal in the other tab')
      synced.update(key, { name: 'oat milk' })
      await isSynced(synced, key)
      await until(() => names(other).includes('oat milk'), 'the change in the other tab')
      allow()
      synced.retry(copy)
      other.retry(copy)
      await settled(synced, other)
      expect(saved()).toEqual(['Buy milk', 'bread', 'oat milk'])
    })

    const COMPLETED = { actionStatus: 'CompletedActionStatus' } as const
    const completed = (synced: Synced<Todo>) => [...synced.rows.values()].filter(row => row.data.actionStatus === COMPLETED.actionStatus).map(row => row.data.name).sort()

    it('keeps every change of a batch that changes two copies', async () => {
      const { synced, copy } = await moveOfTwo((moved, step, first) => moved.batch(() => {
        moved.update(first, COMPLETED)
        moved.update(step, COMPLETED)
      }))
      synced.retry(copy)
      await settled(synced)
      expect(placed(synced)).toEqual(['Buy milk in Groceries', 'step in Groceries'])
      expect(completed(synced)).toEqual(['Buy milk', 'step'])
    })

    it('keeps them also when the refused copy is changed last', async () => {
      const { synced, copy } = await moveOfTwo((moved, step, first) => moved.batch(() => {
        moved.update(step, COMPLETED)
        moved.update(first, COMPLETED)
      }))
      expect(synced.failure(copy)?.wanted?.data).toMatchObject(COMPLETED)
      synced.retry(copy)
      await settled(synced)
      expect(placed(synced)).toEqual(['Buy milk in Groceries', 'step in Groceries'])
      expect(completed(synced)).toEqual(['Buy milk', 'step'])
    })

    it('does not bring back a copy that was removed after another change in one batch', async () => {
      const { synced, copy } = await moveOfTwo((moved, step, first) => moved.batch(() => {
        moved.update(first, COMPLETED)
        moved.remove(step)
      }))
      synced.retry(copy)
      await settled(synced)
      expect(placed(synced)).toEqual(['Buy milk in Groceries'])
      expect(completed(synced)).toEqual(['Buy milk'])
    })

    it('does not bring back the refused copy that was removed after another change, and sends the rest', async () => {
      const { synced, copy } = await moveOfTwo((moved, step, first) => moved.batch(() => {
        moved.update(step, COMPLETED)
        moved.remove(first)
      }))
      expect(synced.failure(copy)).toMatchObject({ kind: 'insert', notSent: [{ kind: 'insert' }, { kind: 'delete' }, { kind: 'delete' }] })
      expect(synced.failure(copy)?.wanted).toBeUndefined()
      synced.retry(copy)
      await settled(synced)
      expect(placed(synced)).toEqual(['step in Groceries'])
      expect(completed(synced)).toEqual(['step'])
      expect(synced.failures()).toEqual([])
    })

    it('does not store a new row again that an earlier try stored, after which the page closed', async () => {
      const { synced: first, key } = await withRow()
      const bread = first.insert({ ...milk, name: 'bread' })
      await isSynced(first, bread.key)
      connection = body => body.includes('eggs') ? 'lose' : undefined
      first.batch(() => {
        first.update(key, { name: 'oat milk' })
        first.insert({ ...milk, name: 'eggs' })
      })
      await until(() => saved().includes('eggs'), 'the row at the server')
      await pause(50)
      connection = () => 'refuse'
      const second = await reload(first)
      await until(() => second.failures().length === 1, 'the refusal of the second try')
      await pause(100)
      connection = undefined
      second.retry(second.failures()[0]!.key)
      await settled(second)
      expect(saved()).toEqual(['bread', 'eggs', 'oat milk'])
    })

    it('stores a copy once that is changed here while another tab tries again', async () => {
      const { synced, key } = await withRow()
      const other = tab()
      await other.ready
      fake.offline = true
      let eggs = ''
      synced.batch(() => {
        synced.update(key, { name: 'oat milk' })
        eggs = synced.insert({ ...milk, name: 'eggs' }).key
      })
      await pause(30)
      synced.update(eggs, { name: 'six eggs' })
      await pause(30)
      connection = body => body.includes('oat milk') ? 'refuse' : undefined
      // The other tab hears of the refusal, and tries again, before the change of the copy has its turn here.
      let tried = false
      other.onStatus(() => {
        if (tried || other.failure(key) === undefined) return
        tried = true
        connection = undefined
        other.retry(key)
      })
      fake.offline = false
      synced.retryNow()
      await until(() => tried, 'the other tab')
      await settled(synced, other)
      synced.failures().forEach(failure => synced.retry(failure.key))
      await settled(synced, other)
      expect([saved(), synced.failures()]).toEqual([['oat milk', 'six eggs'], []])
    })

    it.each([[false], [true]])('sends the rest when an earlier try stored the refused row (after a reload: %s)', async (reloads) => {
      const { synced: before } = await withRow()
      connection = body => body.includes('eggs') ? 'drop' : undefined
      before.batch(() => {
        before.insert({ ...milk, name: 'bread' })
        before.insert({ ...milk, name: 'eggs' })
      })
      await until(() => saved().includes('bread'), 'the first row')
      await pause(50)
      connection = () => 'refuse'
      before.retryNow()
      await until(() => before.failures().length > 0, 'the refusal')
      await pause(50)
      connection = undefined
      const synced = reloads ? await reload(before) : before
      synced.failures().forEach(failure => synced.retry(failure.key))
      await settled(synced)
      expect(saved()).toEqual(['Buy milk', 'bread', 'eggs'])
    })
  })

  it('starts without what it cannot read', async () => {
    const { synced, key } = await withRow()
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    await pause(30)
    synced.close()
    const [list] = refusedKeys()
    for (const text of ['not JSON', '{"version":2,"refused":[]}']) {
      device.values.set(list!, text)
      await pause(30)
      const after = tab()
      await after.ready
      expect(after.failures()).toEqual([])
      expect(names(after)).toEqual(['Buy milk'])
      after.close()
    }
  })

  it('goes on in memory when the device refuses to keep it', async () => {
    const store: DeviceStore = { ...device, set: (key, value) => key.endsWith(' refused') ? Promise.reject(new Error('full')) : device.set(key, value) }
    const { synced, key } = await withRow({ store })
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    await until(() => synced.pending() === 0, 'the outbox to let go')
    allow()
    synced.retry(key)
    await isSynced(synced, key)
    expect(saved()).toEqual(['Buy oat milk'])
  })
})

describe('a batch that leaves one of its rows as it was (THU-1342)', () => {
  /** Whether `flush()` answers: it waits only for what is being sent. */
  const answers = (synced: Synced<Todo>) => Promise.race([synced.flush().then(() => true), pause(1000).then(() => false)])
  const cases: [string, (synced: Synced<Todo>, other: string) => string][] = [
    ['a row that is added and removed again', (synced) => {
      const { key } = synced.insert({ ...milk, name: 'Buy bread' })
      synced.remove(key)
      return key
    }],
    ['a change to what the row already says', (synced, other) => {
      synced.update(other, { name: 'Buy eggs' })
      return other
    }],
  ]

  it.each(cases)('is refused: %s', async (_what, leave) => {
    const { synced, key } = await withRow()
    const other = synced.insert({ ...milk, name: 'Buy eggs' })
    await until(() => synced.currentKey(other.key) !== other.key, 'the new key')
    refuse('PUT')
    let left = ''
    synced.batch(() => {
      synced.update(key, { name: 'Buy oat milk' })
      left = leave(synced, synced.currentKey(other.key))
    })
    await failed(synced, key)
    expect(await answers(synced)).toBe(true)
    expect(synced.status(left)).toBe('synced')
    expect(synced.failures().map(failure => failure.key)).toEqual([key])
  })

  it.each(cases)('waits for the network: %s', async (_what, leave) => {
    const { synced, key } = await withRow()
    const other = synced.insert({ ...milk, name: 'Buy eggs' })
    await until(() => synced.currentKey(other.key) !== other.key, 'the new key')
    fake.offline = true
    let left = ''
    synced.batch(() => {
      synced.update(key, { name: 'Buy oat milk' })
      left = leave(synced, synced.currentKey(other.key))
    })
    await until(() => synced.status(key) === 'waiting', 'the change to wait')
    expect(await answers(synced)).toBe(true)
    expect(synced.status(left)).toBe('synced')
    fake.offline = false
    synced.retryNow()
    await isSynced(synced, key)
    expect(saved()).toEqual(['Buy eggs', 'Buy oat milk'])
  })

  it('takes away the refusal of a row that the person changes back', async () => {
    const { synced, key } = await withRow()
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    synced.update(key, { name: 'Buy milk' })
    expect(synced.status(key)).toBe('synced')
    expect(synced.failures()).toEqual([])
    await until(() => refusedKeys().length === 0, 'the device to forget it')
  })
})

describe('an app that decides at once, in onStatus (THU-1339)', () => {
  /** Changes the row while the device is offline, and answers the page that sends it: this one, or the next. */
  async function changedOffline(reloads: boolean, change: (synced: Synced<Todo>, key: string) => void) {
    const { synced, key } = await withRow()
    const resource = documents()[0]![0]
    fake.offline = true
    change(synced, key)
    await pause(100)
    if (!reloads) return { page: synced, key, resource }
    synced.close()
    return { page: tab(), key, resource }
  }
  /** Sends what waits, and calls `decide` the first time that `isTold`, from the listener itself. */
  async function decideAtOnce(page: Synced<Todo>, isTold: () => boolean, decide: () => void, ends = () => page.flush()) {
    let once = false
    page.onStatus(() => {
      if (once || !isTold()) return
      once = true
      decide()
    })
    fake.offline = false
    await page.ready
    page.retryNow()
    await until(() => once, 'the app to be told')
    await pause(300)
    await ends()
  }
  const changedElsewhere = (resource: string) =>
    fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body) as Todo, name: 'Buy rice milk', actionStatus: 'CompletedActionStatus' }))

  it.each([[false], [true]])('retry sends a refused change again (made by an earlier page: %s)', async (reloads) => {
    const { page, key } = await changedOffline(reloads, (synced, row) => synced.update(row, { name: 'Buy oat milk' }))
    refuse('PUT')
    await decideAtOnce(page, () => page.failure(key) !== undefined, () => {
      allow()
      page.retry(key)
    })
    expect(saved()).toEqual(['Buy oat milk'])
    expect(page.failures()).toEqual([])
  })

  it.each([[false], [true]])('retry sends a refused batch again, with its removal (made by an earlier page: %s)', async (reloads) => {
    const { page, key } = await changedOffline(reloads, (synced, row) => {
      const bread = synced.insert({ ...milk, name: 'Buy bread' })
      synced.batch(() => {
        synced.update(row, { name: 'Buy oat milk' })
        synced.remove(bread.key)
      })
    })
    refuse('PUT')
    await decideAtOnce(page, () => page.failure(key) !== undefined, () => {
      allow()
      page.retry(key)
    })
    expect(saved()).toEqual(['Buy oat milk'])
    expect(page.failures()).toEqual([])
  })

  it.each([[false], [true]])('useMine stores all of a change that lost (made by an earlier page: %s)', async (reloads) => {
    const { page, key, resource } = await changedOffline(reloads, (synced, row) => synced.update(row, { name: 'Buy oat milk' }))
    changedElsewhere(resource)
    await decideAtOnce(page, () => page.conflict(key) !== undefined, () => page.useMine(key))
    expect(JSON.parse(fake.resources.get(resource)!.body)).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
    expect(page.conflict(key)).toBeUndefined()
  })

  it.each([[false], [true]])('useMine removes a row that changed elsewhere (removed by an earlier page: %s)', async (reloads) => {
    const { page, key, resource } = await changedOffline(reloads, (synced, row) => synced.remove(row))
    changedElsewhere(resource)
    await decideAtOnce(page, () => page.conflict(key) !== undefined, () => page.useMine(key))
    expect(saved()).toEqual([])
    expect(page.conflict(key)).toBeUndefined()
  })

  describe('while a change to another row is lost on the way', () => {
    type Changes = (synced: Synced<Todo>, key: string, other: string) => void
    const renames: Changes = (synced, key, other) => {
      synced.update(key, { name: 'Buy oat milk' })
      synced.update(other, { name: 'Buy six eggs' })
    }
    const removes: Changes = (synced, key, other) => {
      synced.remove(key)
      synced.update(other, { name: 'Buy six eggs' })
    }
    const both = ['Buy oat milk', 'Buy six eggs']
    it.each<[string, Changes, number, string[]]>([
      ['a change', renames, 0, both],
      ['a removal', removes, 0, ['Buy six eggs']],
      ['a batch, which is sent again', (synced, ...keys) => synced.batch(() => renames(synced, ...keys)), 0, both],
      ['a batch, answered while it waits to be sent again', (synced, ...keys) => synced.batch(() => renames(synced, ...keys)), 600, both],
    ])('useMine holds: %s', async (_what, change, after, wanted) => {
      const { synced, key } = await withRow()
      const resource = documents()[0]![0]
      const other = synced.insert({ ...milk, name: 'Buy eggs' })
      await until(() => synced.currentKey(other.key) !== other.key, 'the new key')
      await pause(250)
      fake.offline = true
      change(synced, key, synced.currentKey(other.key))
      await pause(100)
      changedElsewhere(resource)
      connection = body => body.includes('Buy six eggs') ? 'drop' : undefined
      let answered = false
      await decideAtOnce(synced, () => synced.conflict(key) !== undefined, () => {
        setTimeout(() => {
          answered = true
        }, after)
        if (after === 0) synced.useMine(key)
        else setTimeout(() => synced.useMine(key), after)
      }, () => until(() => answered, 'the answer'))
      await pause(100)
      connection = undefined
      await until(() => {
        synced.retryNow()
        return synced.pending() === 0
      }, 'all to be sent')
      await pause(300)
      expect(saved()).toEqual(wanted)
      expect(synced.conflict(key)).toBeUndefined()
    })
  })

  it.each([[false], [true]])('useMine for every question ends, after two changes of one property (made by an earlier page: %s)', async (reloads) => {
    const { page, key, resource } = await changedOffline(reloads, (synced, row) => {
      synced.update(row, { name: 'Buy soy milk' })
      synced.update(row, { name: 'Buy oat milk' })
    })
    changedElsewhere(resource)
    let answers = 0
    page.onStatus(() => {
      if (page.conflict(key) === undefined || answers === 100) return
      answers++
      page.useMine(key)
    })
    await decideAtOnce(page, () => page.conflict(key) !== undefined, () => undefined)
    await until(() => page.pending() === 0, 'all to be sent')
    expect(answers).toBeLessThan(100)
    expect(saved()).toEqual(['Buy oat milk'])
    expect(page.conflict(key)).toBeUndefined()
  })
})

describe('a kept conflict, after a reload', () => {
  /** Someone else changes the name while this device does too. */
  async function inConflict() {
    const { synced, key } = await withRow()
    const body = JSON.parse(fake.resources.get(key)!.body) as Todo
    fake.update(key, JSON.stringify({ ...body, name: 'Buy goat milk' }))
    synced.update(key, { name: 'Buy oat milk' })
    await until(() => synced.status(key) === 'conflict', 'the conflict')
    return { after: await reload(synced), key }
  }

  it('is still there, and useMine writes this device\'s value', async () => {
    const { after, key } = await inConflict()
    expect(after.status(key)).toBe('conflict')
    expect(after.conflict(key)).toEqual({ key, kind: 'update', mine: { name: 'Buy oat milk' } })
    expect(names(after)).toEqual(['Buy goat milk'])
    after.useMine(key)
    await isSynced(after, key)
    expect(saved()).toEqual(['Buy oat milk'])
    const later = await reload(after)
    expect(later.conflict(key)).toBeUndefined()
    expect(later.status(key)).toBe('synced')
  })

  it('is gone once dismissed', async () => {
    const { after, key } = await inConflict()
    after.dismiss(key)
    const later = await reload(after)
    expect(later.conflict(key)).toBeUndefined()
    expect(names(later)).toEqual(['Buy goat milk'])
  })
})

describe('refused changes and the other tabs', () => {
  it('shows them in every tab, and takes them away where another tab decided', async () => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const row = first.insert(milk)
    const bread = other.insert({ ...milk, name: 'Buy bread' })
    await until(() => first.failures().length === 2 && other.failures().length === 2, 'both in both')
    expect(other.failure(row.key)?.detail).toBe(TOO_LONG)

    allow()
    other.retry(row.key)
    await until(() => first.failures().length === 1, 'the first to hear of it')
    expect(first.status(row.key)).toBe('synced')
    first.dismiss(bread.key)
    await until(() => other.failures().length === 0, 'the other to hear of it')
    await until(() => other.pending() === 0, 'the write')
    expect(saved()).toEqual(['Buy milk'])
  })

  it('keeps a refused row when a tab opens at the moment it is refused', async () => {
    // Listing the device and removing a change from the outbox take a moment, as on a phone.
    const slow = (adapter: MemoryStore, step: 'keys' | 'delete', ms: number): StorageAdapter => ({
      get: adapter.get, set: adapter.set, clear: adapter.clear,
      keys: async () => { if (step === 'keys') await pause(ms); return adapter.keys() },
      delete: async (key: string) => { if (step === 'delete') await pause(ms); await adapter.delete(key) },
    })
    const first = tab({ outbox: slow(outbox, 'delete', 15) })
    await first.ready
    refuse('POST')
    const other = tab({ store: slow(device, 'keys', 60), outbox: slow(outbox, 'delete', 15) })
    first.insert(milk)
    await first.ready
    await until(() => first.failures().length === 1, 'the refusal')
    await other.ready
    await pause(300)
    const onDevice = refusedKeys().length
    const inOutbox = [...outbox.values.keys()].filter(key => key.includes('tx:')).length
    first.close()
    other.close()
    await pause(30)
    const next = tab()
    await next.ready
    await pause(100)
    expect({ onDevice, inOutbox, afterReload: next.failures().length, saved: saved() }).toEqual({ onDevice: 1, inOutbox: 0, afterReload: 1, saved: [] })
  })

  it('tells the tab whose change was refused that another tab retried it', async () => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const row = first.insert(milk)
    await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
    await pause(100)
    allow()
    other.retry(row.key)
    await until(() => saved().length === 1 && other.pending() === 0, 'the write')
    await pause(400)
    const still = first.failures().length
    const key = first.failures()[0]?.key
    if (key !== undefined) { first.retry(key); await pause(400) }
    expect({ still, saved: saved() }).toEqual({ still: 0, saved: ['Buy milk'] })
  })

  it('tells the tab whose change was refused that another tab dismissed it', async () => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const row = first.insert(milk)
    await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
    await pause(100)
    other.dismiss(row.key)
    await pause(400)
    expect(first.failures()).toEqual([])
  })

  it('stores a new row once when two tabs send it again at the same moment', async () => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const row = first.insert(milk)
    await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
    await pause(100)
    allow()
    first.retry(row.key)
    other.retry(row.key)
    await until(() => first.pending() === 0 && other.pending() === 0, 'the writes')
    await pause(200)
    expect(saved()).toEqual(['Buy milk'])
    expect([first, other].map(one => [names(one), one.failures()])).toEqual([[['Buy milk'], []], [['Buy milk'], []]])
    expect(refusedKeys()).toEqual([])
  })

  describe('of a row that this tab made, and still has under its first key (THU-1371)', () => {
    /** Two rows made in one tab, which can't send a third one, and another tab that has them by their address. */
    const twoTabs = async () => {
      const maker = tab()
      await maker.ready
      connection = body => body.includes('Wait') ? 'drop' : undefined
      const first = maker.insert(milk).key
      const second = maker.insert({ ...milk, name: 'Bake bread' }).key
      maker.insert({ ...milk, name: 'Wait' })
      await until(() => documents().length === 2 && maker.status(second) === 'synced', 'the rows')
      const other = tab()
      await other.ready
      await until(() => names(other).length === 2, 'the rows in the other tab')
      const keyOf = (name: string) => other.rows.toArray.find(({ data }) => data.name === name)!.key
      return { maker, other, first, second, keyOf }
    }

    it('says so in this tab, and can be sent again there', async () => {
      const { maker, other, first, keyOf } = await twoTabs()
      connection = body => body.includes('Wait') ? 'drop' : 'refuse'
      const key = keyOf('Buy milk')
      expect(maker.currentKey(first)).toBe(first)
      other.update(key, { name: 'Buy oat milk' })
      await until(() => maker.failures().length === 1, 'the refusal in this tab')
      expect(maker.failure(first)).toMatchObject({ kind: 'update', status: 403 })
      maker.retry(maker.failures()[0]!.key)
      connection = undefined
      maker.retryNow()
      await until(() => saved().includes('Buy oat milk'), 'the change')
      await until(() => maker.failures().length === 0 && other.failures().length === 0, 'the end of the refusal')
    })

    it.each(['change', 'removal'])('sends a %s that was left out of the refused batch too', async (kind) => {
      const { maker, other, keyOf } = await twoTabs()
      connection = body => body.includes('Wait') ? 'drop' : 'refuse'
      const [one, two] = [keyOf('Buy milk'), keyOf('Bake bread')]
      other.batch(() => {
        other.update(one, { name: 'Buy oat milk' })
        if (kind === 'change') other.update(two, { name: 'Bake rye bread' })
        else other.remove(two)
      })
      await until(() => maker.failures().length === 1, 'the refusal in this tab')
      maker.retry(maker.failures()[0]!.key)
      connection = undefined
      maker.retryNow()
      const left = kind === 'change' ? ['Bake rye bread', 'Buy oat milk'] : ['Buy oat milk']
      await until(() => saved().join() === [...left, 'Wait'].join(), 'both changes')
      await until(() => maker.failures().length === 0 && other.failures().length === 0, 'the end of the refusal')
      await until(() => names(maker).filter(name => name !== 'Wait').toSorted().join() === left.join(), 'the rows in this tab')
    })
  })

  describe('a new row that is changed in one tab while another one tries it again (THU-1371)', () => {
    /** The one entry that the device has of refused changes. */
    const entryOnDevice = () => {
      const { refused } = JSON.parse(device.values.get(refusedKeys()[0]!)!) as { refused: Kept<Todo>[] }
      expect(refused).toHaveLength(1)
      return refused[0]!
    }

    it.each(['refused', 'stored'])('keeps the change when the other try is %s after it', async (end) => {
      const [first, other] = [tab(), tab()]
      await Promise.all([first.ready, other.ready])
      refuse('POST')
      const { key } = first.insert(milk)
      await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
      await pause(100)
      const refused = entryOnDevice()
      allow()
      // The one that changes the row hears first that it is refused, and the other one a while later how it ended.
      let release = () => {}
      const held = new Promise<void>(resolve => release = resolve)
      let posts = 0
      hold = address => address.includes('/types/') || ++posts !== 2 ? undefined : held
      let answers = 0
      connection = () => answers++ === 0 || end === 'refused' ? 'refuse' : undefined
      first.retry(key)
      other.retry(key)
      first.update(key, { name: 'Buy oat milk' })
      await until(() => posts === 2 && first.failure(key)?.wanted?.data.name === 'Buy oat milk', 'the change in the refused row')
      await pause(100)
      const changed = entryOnDevice()
      // Another entry than the one that the other tab tries, of the same new row: it keeps its idempotency key.
      expect(changed.id).not.toBe(refused.id)
      expect(changed.redo).toMatchObject([{ type: 'insert', create: { id: refused.id }, first: { data: { name: 'Buy milk' } }, row: { data: { name: 'Buy oat milk' } } }])
      release()
      await until(() => answers === 2 && other.pending() === 0, 'the other try')
      await pause(100)
      expect(entryOnDevice()).toMatchObject({ made: changed.made, redo: changed.redo })
      expect([first.status(key), other.status(key)]).toEqual(['failed', 'failed'])
      connection = undefined
      hold = undefined
      expect(first.failure(key)?.wanted?.data.name).toBe('Buy oat milk')
      first.retry(key)
      await until(() => saved().join() === 'Buy oat milk', 'the changed row')
      await until(() => first.failures().length === 0 && other.failures().length === 0, 'the end of the refusal')
    })

    it('keeps what was changed with it, and the newer of another new row of its batch', async () => {
      const [first, other] = [tab(), tab()]
      await Promise.all([first.ready, other.ready])
      const placed = first.insert({ ...milk, name: 'Bake bread' })
      await until(() => first.currentKey(placed.key) !== placed.key && names(other).length === 1, 'the stored row')
      const stored = first.currentKey(placed.key)
      refuse('POST')
      let [key, second] = ['', '']
      first.batch(() => {
        key = first.insert(milk).key
        second = first.insert({ ...milk, name: 'Slice ham' }).key
      })
      await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
      allow()
      let release = () => {}
      const held = new Promise<void>(resolve => release = resolve)
      let posts = 0
      hold = address => address.includes('/types/') || ++posts !== 2 ? undefined : held
      connection = body => body.includes('milk') ? 'refuse' : undefined
      first.retry(key)
      other.retry(key)
      first.batch(() => {
        first.update(key, { name: 'Buy oat milk' })
        first.update(second, { name: 'Slice cheese' })
        first.update(stored, { name: 'Bake rye bread' })
      })
      await until(() => first.failure(key)?.wanted?.data.name === 'Buy oat milk' && first.pending() === 0 && posts === 2, 'the change in the refused row')
      await pause(100)
      release()
      await until(() => other.pending() === 0, 'the other try')
      await pause(100)
      connection = undefined
      hold = undefined
      expect(other.failure(key)?.wanted?.data.name).toBe('Buy oat milk')
      expect(other.failure(key)?.notSent?.map(({ kind, wanted }) => [kind, wanted?.data.name])).toEqual([['insert', 'Slice cheese'], ['update', 'Bake rye bread']])
      other.retry(key)
      await until(() => saved().join() === 'Bake rye bread,Buy oat milk,Slice cheese', 'every change')
      await until(() => first.failures().length === 0 && other.failures().length === 0, 'the end of the refusal')
    })

    it('keeps the change when the clock of the device went back since the refusal', async () => {
      const before = tab()
      await before.ready
      refuse('POST')
      const { key } = before.insert(milk)
      await until(() => before.failures().length === 1, 'the refusal')
      await pause(50)
      before.close()
      await pause(30)
      const now = Date.now
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() - 3_600_000)
      onTestFinished(() => clock.mockRestore())
      const page = tab()
      await page.ready
      await until(() => page.failures().length === 1, 'the refusal after the page was opened again')
      page.retry(key)
      page.update(key, { name: 'Buy oat milk' })
      await until(() => page.pending() === 0 && page.failures().length === 1, 'the next refusal')
      await pause(100)
      page.close()
      await pause(30)
      const last = tab()
      await last.ready
      await until(() => last.failures().length === 1, 'the refusal on the device')
      expect(last.failure(key)?.wanted?.data.name).toBe('Buy oat milk')
    })

    it.each(['a row', 'a folder with a row'])('gives %s that is changed before its refusal another entry with the same idempotency key', async (what) => {
      const page = tab(what === 'a row' ? {} : { folders: true })
      await page.ready
      refuse('POST')
      let release = () => {}
      const held = new Promise<void>(resolve => release = resolve)
      hold = address => address.includes('/types/') ? undefined : held
      let key = ''
      page.batch(() => {
        const folder = what === 'a row' ? {} : { folder: page.addFolder('Shopping').key }
        key = page.insert(milk, folder).key
      })
      await pause(50)
      page.update(key, { name: 'Buy oat milk' })
      release()
      await until(() => page.pending() === 0 && page.failures().length === 1, 'the refusal')
      await pause(100)
      const { id, redo } = entryOnDevice()
      const { create } = redo[0] as { create?: { id: string } }
      // The key of the first change in what was sent, which had its number there.
      expect(create?.id).toMatch(/^[\da-f-]{36}\.0$/)
      expect(create?.id).not.toContain(id)
    })

    it('keeps the change on the device when the other tab did not hear of it', async () => {
      const list = new RefusedChanges<Todo>(device, 'todos', navigator.locks, () => undefined)
      const entry = (id: string, name: string, made: number): Kept<Todo> => {
        const row = { key: 'urn:uuid:1', data: { ...milk, name } }
        return { id, failures: [{ key: row.key, kind: 'insert', wanted: row, detail: 'No' }], redo: [{ type: 'insert', row }], addresses: [], made }
      }
      list.put(entry('changed', 'Buy oat milk', 2))
      list.put({ ...entry('next', 'Bake bread', 1), failures: [{ key: 'urn:uuid:2', kind: 'update', detail: 'No' }], redo: [] })
      expect((await list.load())?.entries.map(({ id }) => id)).toEqual(['changed', 'next'])
      list.put(entry('older', 'Buy milk', 1), [['next', 'urn:uuid:2']])
      expect((await list.load())?.entries.map(({ id }) => id)).toEqual(['changed'])
      list.put(entry('newest', 'Buy soy milk', 3))
      expect((await list.load())?.entries.map(({ id }) => id)).toEqual(['newest'])
    })
  })

  describe('a new row that a try stores while another one is refused (THU-1340)', () => {
    /** Lets the tabs try again until nothing waits for the person. */
    const tryAll = async (...tabs: Synced<Todo>[]) => {
      for (let turn = 0; turn < 10 && tabs.some(one => one.failures().length > 0); turn++) {
        tabs.forEach(one => one.failures().forEach(failure => one.retry(failure.key)))
        await until(() => tabs.every(one => one.pending() === 0), 'the writes')
        await pause(150)
      }
      expect(tabs.map(one => one.failures())).toEqual(tabs.map(() => []))
    }
    /** What a page left refused, as a later page finds it. */
    const left = () => JSON.parse(device.values.get(refusedKeys()[0]!)!) as { refused: Kept<Todo>[] }

    it('is stored once when the refused tab tries again', async () => {
      const [first, other] = [tab(), tab()]
      await Promise.all([first.ready, other.ready])
      refuse('POST')
      const row = first.insert(milk)
      await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
      await pause(100)
      const copy = new Map(device.values)
      allow()
      let sent = 0
      connection = body => body.includes('Buy milk') && ++sent === 1 ? 'refuse' : undefined
      first.retry(row.key)
      other.retry(row.key)
      await until(() => sent === 2 && first.pending() === 0 && other.pending() === 0, 'both tries')
      await pause(200)
      // The pages died before the device copy said where the row is.
      first.close()
      other.close()
      await pause(50)
      const kept = left()
      kept.refused[0]!.addresses = []
      device.values = copy.set(refusedKeys()[0]!, JSON.stringify(kept))
      const later = tab()
      await later.ready
      expect(later.failures().map(({ key }) => key)).toEqual([row.key])
      await tryAll(later)
      expect(saved()).toEqual(['Buy milk'])
      expect(names(later)).toEqual(['Buy milk'])
    })

    it('is stored once when a page that died still had a try waiting', async () => {
      const [first, other] = [tab(), tab()]
      await Promise.all([first.ready, other.ready])
      refuse('POST')
      const row = first.insert(milk)
      await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
      await pause(100)
      const kept = new Map(device.values)
      fake.offline = true
      first.retry(row.key)
      await pause(50)
      const waiting = new Map(outbox.values)
      first.close()
      other.close()
      await pause(50)
      // Another tab had the refused row too: it sent it, was refused again, and sent it once more.
      outbox.values.clear()
      device.values = kept
      fake.offline = false
      const second = tab()
      await until(() => second.failures().length === 1, 'the refusal')
      second.retry(row.key)
      await until(() => second.pending() === 0 && second.failures().length === 1, 'the next refusal')
      allow()
      await tryAll(second)
      expect(saved()).toEqual(['Buy milk'])
      second.close()
      await pause(50)
      waiting.forEach((value, key) => outbox.values.set(key, value))
      const last = tab()
      await last.ready
      await until(() => last.pending() === 0 && [...outbox.values.keys()].length === 0, 'what waited')
      expect(saved()).toEqual(['Buy milk'])
      expect(names(last)).toEqual(['Buy milk'])
    })

    /** The answer to an insert is lost, the next try is refused, and the row was changed in between. */
    const changedSince = async () => {
      const synced = tab()
      await synced.ready
      connection = body => body.includes('Buy milk') ? 'lose' : undefined
      const { key } = synced.insert(milk)
      synced.update(key, { name: 'Buy oat milk' })
      await until(() => saved().length === 1, 'the row at the server')
      await pause(50)
      connection = body => body.includes('milk') ? 'refuse' : undefined
      synced.retryNow()
      await failed(synced, key)
      await pause(50)
      expect(synced.failure(key)?.wanted?.data.name).toBe('Buy oat milk')
      return { synced, key }
    }

    it('gets the change that was made to it since', async () => {
      const { synced, key } = await changedSince()
      connection = undefined
      const next = await reload(synced)
      next.retry(next.currentKey(key))
      await until(() => next.pending() === 0 && saved().includes('Buy oat milk'), 'the write')
      await pause(100)
      expect(saved()).toEqual(['Buy oat milk'])
      expect(next.failures()).toEqual([])
      expect(names(next)).toEqual(['Buy oat milk'])
      expect(refusedKeys()).toEqual([])
    })

    it('keeps a change that is refused on a row that is stored, as a change', async () => {
      const { synced, key } = await changedSince()
      connection = undefined
      refuse('PUT')
      synced.retry(key)
      await until(() => synced.failures()[0]?.kind === 'update', 'the refusal of the change')
      expect(names(synced)).toEqual(['Buy milk'])
      expect(synced.failures()).toMatchObject([{ detail: TOO_LONG, wanted: { data: { name: 'Buy oat milk' } } }])
      allow()
      await tryAll(synced)
      expect(saved()).toEqual(['Buy oat milk'])
    })

    it('sends only the change when the row is known to be stored', async () => {
      const { synced } = await changedSince()
      connection = undefined
      synced.close()
      await pause(50)
      const [address] = documents()[0]!
      const kept = left()
      kept.refused[0]!.addresses = [[kept.refused[0]!.failures[0]!.key, address]]
      device.values.set(refusedKeys()[0]!, JSON.stringify(kept))
      const next = tab()
      await next.ready
      const { requests } = fake
      requests.splice(0)
      await tryAll(next)
      expect(requests.filter(({ method }) => method === 'POST')).toEqual([])
      expect(saved()).toEqual(['Buy oat milk'])
    })

    it('is sent with the change made to it, when an earlier SDK left it with the rest of a batch', async () => {
      const synced = tab()
      await synced.ready
      connection = body => body.includes('bread') ? 'refuse' : undefined
      let eggs = ''
      synced.batch(() => {
        synced.insert({ ...milk, name: 'bread' })
        eggs = synced.insert({ ...milk, name: 'eggs' }).key
      })
      synced.update(eggs, { name: 'six eggs' })
      await until(() => synced.failures()[0]?.notSent?.[0]?.wanted?.data.name === 'six eggs', 'the change of the copy')
      await pause(50)
      synced.close()
      await pause(50)
      // An earlier SDK said nothing of how a row was sent, and kept the row before its change next to it.
      const kept = left()
      const [entry] = kept.refused as [Kept<Todo>]
      const [later] = entry.later as [Later<Todo>]
      const { row, first } = later.redo as { row: Row<Todo>, first: Row<Todo> }
      entry.redo = entry.redo.map(redo => ({ type: 'insert', row: (redo as { row: Row<Todo> }).row }))
      entry.later = [{ ...later, first, redo: { type: 'insert', row } }]
      device.values.set(refusedKeys()[0]!, JSON.stringify(kept))
      // It stored the copy already, and the answer was lost.
      const todos = await client.shape(todoShape, { container: 'Todos' })
      connection = undefined
      await todos.create(first.data, { idempotencyKey: later.id })
      const next = tab()
      await next.ready
      await tryAll(next)
      expect(saved()).toEqual(['bread', 'six eggs'])
    })

    it('says so when the server has its key with something else, and stores it when the person tries again', async () => {
      const synced = tab()
      await synced.ready
      refuse('POST')
      const { key } = synced.insert(milk)
      await failed(synced, key)
      await pause(50)
      allow()
      const [redo] = left().refused[0]!.redo
      const todos = await client.shape(todoShape, { container: 'Todos' })
      await todos.create({ ...milk, name: 'Something else' }, { idempotencyKey: (redo as { create: { id: string } }).create.id })
      synced.retry(key)
      await until(() => synced.pending() === 0 && synced.failure(key)?.detail === 'This was stored before with other values. Try again to store it as well.', 'the answer')
      await tryAll(synced)
      expect(saved()).toEqual(['Buy milk', 'Something else'])
    })

    it('names the row it belongs to, when the page closed right after that one was stored (THU-1372)', async () => {
      type Step = Todo & { stepOf?: string }
      const stepShape = { ...todoShape, properties: { ...todoShape.properties, stepOf: { iri: 'https://hypersona.org/ns/todo#stepOf', kind: 'string' as const, required: false } } }
      fake.context = fake.context.replace('"name":"https://schema.org/name"', '"name":"https://schema.org/name","stepOf":"https://hypersona.org/ns/todo#stepOf"')
      const steps = () => openSync<Step>(client, stepShape, { container: 'Todos', store: device, outbox, onlineDetector: online(), refreshEvery: 0, live: false, references: ['stepOf'] })
      const before = steps()
      await before.ready
      refuse('POST')
      const parent = before.insert(milk)
      const step = before.insert({ ...milk, name: 'Find the shop', stepOf: parent.key })
      await until(() => before.failures().length === 2 && before.pending() === 0, 'the refusals')
      allow()
      before.retry(parent.key)
      await until(() => before.pending() === 0 && documents().length === 1, 'the row')
      const [address] = documents()[0]!
      before.close()

      const page = steps()
      try {
        await page.ready
        await until(() => page.pending() === 0, 'what was left')
        page.retry(step.key)
        await until(() => documents().length === 2 && page.pending() === 0, 'the step')
        expect((JSON.parse(documents()[1]![1].body) as Step).stepOf).toBe(address)
      }
      finally {
        page.close()
      }
    })

    describe('in a new folder', () => {
      const containers = () => [...fake.resources].filter(([, { kind }]) => kind === 'container').map(([address]) => address)
      const titles = () => containers().map(address => /title> "([^"]+)"/.exec(fake.resources.get(`${address}/meta`)!.body)?.[1]).filter(title => title !== undefined && title !== 'Todos')
      /** The server lets a folder get its title in its first two minutes. */
      const tooOld = () => fake.resources.forEach((resource) => { resource.created -= 130_000 })
      /** Adds a folder with a row in it, and sees what becomes of each write of the folder: its `POST` has no body. */
      const withFolder = async (fate: (what: 'folder' | 'title') => ReturnType<NonNullable<typeof connection>>) => {
        const synced = tab({ folders: true })
        await synced.ready
        connection = body => body === '' ? fate('folder') : body.includes('Groceries') ? fate('title') : undefined
        let folder = ''
        synced.batch(() => {
          folder = synced.addFolder('Groceries').key
          synced.insert(milk, { folder })
        })
        return { synced, folder }
      }
      const stored = (synced: Synced<Todo>) => until(() => {
        synced.retryNow()
        return saved().length === 1 && synced.pending() === 0
      }, 'the row in the folder')

      it.each([['that was refused with it', true, 'alone'], ['that was refused with it in one batch', true, 'batch'], ['that was stored before', false, 'alone']])('is stored in a folder %s, when the page closed right after the folder was stored (THU-1372)', async (_which, isFolderRefused, how) => {
        const before = tab({ folders: true })
        await before.ready
        let isFull = isFolderRefused
        connection = body => (body === '' ? isFull : body.includes('milk')) ? 'refuse' : undefined
        const add = () => before.insert(milk, { folder: before.addFolder('Groceries').key })
        if (how === 'batch') before.batch(add)
        else add()
        const isRow = ({ wanted }: { wanted?: unknown }) => wanted !== undefined
        await until(() => before.failures().length === (how === 'batch' || !isFolderRefused ? 1 : 2) && before.pending() === 0, 'the refusals')
        isFull = false
        if (isFolderRefused) before.retry(before.failures().find(failure => !isRow(failure))!.key)
        await until(() => titles().length === 1 && before.pending() === 0, 'the folder')
        // The device copy does not have the folder yet.
        before.close()
        connection = undefined

        const page = tab({ folders: true })
        await page.ready
        await until(() => page.pending() === 0, 'what was left')
        page.failures().forEach(({ key }) => page.retry(key))
        await until(() => saved().length === 1 && page.pending() === 0, 'the row')
        expect(page.failures()).toEqual([])
        expect(page.rows.toArray[0]!.folder).toBe(page.folders.toArray.find(({ title }) => title === 'Groceries')!.container)
      })

      it.each([['tried again', 1], ['refused once more, and then tried again', 2]])('is stored when it was left out of a batch that is %s, after its folder was stored and the page closed (THU-1372)', async (_how, times) => {
        const before = tab({ folders: true })
        await before.ready
        connection = body => body === '' || body.includes('milk') ? 'refuse' : undefined
        const folder = before.addFolder('Groceries').key
        await until(() => before.failures().length === 1, 'the refusal of the folder')
        let milkRow = ''
        before.batch(() => {
          milkRow = before.insert(milk).key
          before.insert({ ...milk, name: 'Bake bread' }, { folder })
        })
        await until(() => before.failures().length === 2 && before.pending() === 0, 'the refusals')
        connection = body => body.includes('milk') ? 'refuse' : undefined
        before.retry(folder)
        await until(() => titles().length === 1 && before.pending() === 0, 'the folder')
        if (times === 2) {
          before.retry(milkRow)
          await until(() => before.pending() === 0 && before.status(milkRow) === 'failed', 'the second refusal')
        }
        before.close()
        connection = undefined

        const page = tab({ folders: true })
        await page.ready
        await until(() => page.pending() === 0, 'what was left')
        page.failures().forEach(({ key }) => page.retry(key))
        await until(() => saved().length === 2 && page.pending() === 0, 'the rows')
        expect(page.failures()).toEqual([])
        expect(page.rows.toArray.find(({ data }) => data.name === 'Bake bread')!.folder).toBe(page.folders.toArray.find(({ title }) => title === 'Groceries')!.container)
      })

      it('is stored when the answer about the title of the folder was lost', async () => {
        let sent = 0
        const { synced } = await withFolder(what => what === 'title' && sent++ === 0 ? 'lose' : undefined)
        await stored(synced)
        expect(sent).toBe(1)
        expect(titles()).toEqual(['Groceries'])
        expect(containers()).toHaveLength(3)
        expect(synced.failures()).toEqual([])
      })

      it('is stored when the title of the folder came too late, in another folder', async () => {
        let sent = 0
        const { synced } = await withFolder(what => what === 'title' && sent++ === 0 ? 'drop' : undefined)
        await until(() => sent === 1, 'the title')
        tooOld()
        await stored(synced)
        expect(titles()).toEqual(['Groceries'])
        expect(synced.failures()).toEqual([])
      })

      it('is stored when the person tries again after two folders were too late for their title', async () => {
        let sent = 0
        const { synced } = await withFolder((what) => {
          if (what !== 'title' || sent > 2) return undefined
          sent++
          return sent === 2 ? undefined : 'drop'
        })
        await until(() => sent === 1, 'the title')
        tooOld()
        // The second title is the one the server refuses for the first folder, the third is that of the next folder.
        await until(() => {
          synced.retryNow()
          return sent === 3
        }, 'the next title')
        tooOld()
        await until(() => {
          synced.retryNow()
          return synced.failures().length === 1 && synced.pending() === 0
        }, 'the refusal')
        const next = await reload(synced, { folders: true })
        await tryAll(next)
        expect(saved()).toEqual(['Buy milk'])
        expect(titles()).toEqual(['Groceries'])
      })

      it('waits for the person when the server does not let the folder have its title, with one folder made', async () => {
        const { synced } = await withFolder(what => what === 'title' ? 'refuse' : undefined)
        await until(() => synced.failures().length === 1 && synced.pending() === 0, 'the refusal')
        expect(containers()).toHaveLength(3)
        connection = undefined
        await tryAll(synced)
        expect(containers()).toHaveLength(3)
        expect(saved()).toEqual(['Buy milk'])
        expect(titles()).toEqual(['Groceries'])
      })

      /** The folder has its title, the answer was lost, and the next try is refused. */
      const refusedAfter = async () => {
        let sent = 0
        let isOver = false
        const made = await withFolder((what) => {
          if (isOver) return undefined
          if (what === 'title') return sent++ === 0 ? 'lose' : 'refuse'
          return sent === 0 ? undefined : 'refuse'
        })
        await until(() => {
          made.synced.retryNow()
          return sent > 0 && made.synced.failures().length === 1 && made.synced.pending() === 0
        }, 'the refusal')
        isOver = true
        return { ...made, address: containers().at(-1)! }
      }

      it('is stored in another folder when the folder was removed since', async () => {
        const { synced, address } = await refusedAfter()
        fake.resources.delete(address)
        fake.resources.delete(`${address}/meta`)
        await tryAll(synced)
        expect(saved()).toEqual(['Buy milk'])
        expect(titles()).toEqual(['Groceries'])
      })

      it('leaves the title that someone gave the folder since', async () => {
        const { synced, folder, address } = await refusedAfter()
        fake.update(`${address}/meta`, fake.resources.get(`${address}/meta`)!.body.replace('Groceries', 'Shopping'), 'text/turtle')
        await tryAll(synced)
        expect(saved()).toEqual(['Buy milk'])
        expect(titles()).toEqual(['Shopping'])
        expect(synced.folders.get(synced.currentKey(folder))?.title).toBe('Shopping')
      })
    })

    it.each([['tries again', false, false], ['tries again after a reload', true, false], ['tries again after one more change and a reload', true, false, '2026-12-31T12:00:00.000Z'], ['dismisses it', false, true], ['dismisses it after a reload', true, true]])('keeps the rest of it as a change when that did not get through, and the person %s', async (_how: string, isReloaded: boolean, isDismissed: boolean, endTime?: string) => {
      const { synced, key } = await changedSince()
      let sent = 0
      connection = body => body.includes('oat') && sent++ > 0 ? 'drop' : undefined
      synced.retry(key)
      await until(() => sent > 1, 'the change')
      await pause(50)
      if (endTime !== undefined) synced.update(synced.currentKey(key), { endTime })
      // Closed at once: the device copy does not have the row yet.
      if (isReloaded) synced.close()
      const page = isReloaded ? tab() : synced
      await page.ready
      connection = body => body.includes('milk') ? 'refuse' : undefined
      await until(() => {
        page.retryNow()
        return page.failures().length === 1 && page.pending() === 0
      }, 'the refusal')
      expect(page.failures()).toMatchObject([{ wanted: { data: { name: 'Buy oat milk' } } }])
      connection = undefined
      if (isDismissed) page.failures().forEach(failure => page.dismiss(failure.key))
      else await tryAll(page)
      expect(page.failures()).toEqual([])
      expect(saved()).toEqual([isDismissed ? 'Buy milk' : 'Buy oat milk'])
      expect((JSON.parse(documents()[0]![1].body) as Todo).endTime).toBe(endTime)
      expect(names(page)).toEqual(saved())
    })

    it('finds the row that was stored first, after two more changes that were refused', async () => {
      const { synced, key } = await changedSince()
      hold = address => address.includes('/types/') ? undefined : pause(20) as Promise<void>
      synced.retry(key)
      synced.update(key, { name: 'Buy soy milk' })
      await until(() => synced.pending() === 0 && synced.failure(key)?.wanted?.data.name === 'Buy soy milk', 'the next refusal')
      connection = undefined
      await tryAll(synced)
      expect(saved()).toEqual(['Buy soy milk'])
    })

    it('finds the row that was stored first in a tab without an outbox, whose first answer is lost', async () => {
      const { synced, key } = await changedSince()
      const next = await reload(synced, { leaderElection: follower })
      let sent = 0
      connection = () => sent++ === 0 ? 'drop' : undefined
      next.retry(key)
      await until(() => sent > 1 && next.pending() === 0, 'the write that was put back')
      await pause(100)
      expect(next.failures()).toEqual([])
      expect(saved()).toEqual(['Buy oat milk'])
    })

    it('loses nothing when a refused change of the same row is tried again at the same time', async () => {
      const synced = tab()
      await synced.ready
      hold = () => pause(20) as Promise<void>
      let sent = 0
      connection = body => !body.includes('milk') ? undefined : sent++ === 0 ? 'lose' : 'refuse'
      const { key } = synced.insert(milk)
      synced.update(key, { endTime: '2026-12-31T12:00:00.000Z' })
      await until(() => {
        if (sent > 0) synced.retryNow()
        return synced.failures().length === 1 && synced.pending() === 0
      }, 'the refusal')
      await synced.refresh()
      await until(() => names(synced).length === 1, 'the listed row')
      synced.update([...synced.rows.keys()][0]!, { name: 'Buy oat milk' })
      await until(() => synced.failures().length === 2, 'the second refusal')
      await pause(100)
      connection = undefined
      synced.failures().forEach(failure => synced.retry(failure.key))
      await until(() => saved().includes('Buy oat milk') && synced.pending() === 0, 'the writes')
      await pause(100)
      await tryAll(synced)
      expect(documents().map(([, { body }]) => JSON.parse(body) as Todo)).toMatchObject([{ name: 'Buy oat milk', endTime: '2026-12-31T12:00:00.000Z' }])
    })

    it.each([['as it was', false], ['with the change made to it', true]])('is stored anew when it was removed since, %s', async (_how, isChanged) => {
      const { synced, key } = await changedSince()
      if (!isChanged) {
        // The person undid the change before the refusal.
        const kept = left()
        const [redo] = kept.refused[0]!.redo as [{ type: 'insert', row: Row<Todo>, first: Row<Todo> }]
        const { first, ...rest } = redo
        kept.refused[0]!.redo = [{ ...rest, row: first }]
        device.values.set(refusedKeys()[0]!, JSON.stringify(kept))
      }
      const next = await reload(synced)
      connection = undefined
      const [address] = documents()[0]!
      fake.resources.delete(address)
      fake.resources.delete(`${address}/meta`)
      next.retry(key)
      await until(() => next.pending() === 0 && saved().length === 1, 'the write')
      await next.refresh()
      await pause(50)
      const name = isChanged ? 'Buy oat milk' : 'Buy milk'
      expect(saved()).toEqual([name])
      expect(names(next)).toEqual([name])
      expect(next.failures()).toEqual([])
    })

    it('stays removed when nobody asked for it again', async () => {
      const synced = tab()
      await synced.ready
      connection = body => body.includes('Buy milk') ? 'lose' : undefined
      synced.insert(milk)
      await until(() => saved().length === 1, 'the row at the server')
      const [address] = documents()[0]!
      fake.resources.delete(address)
      fake.resources.delete(`${address}/meta`)
      connection = undefined
      synced.retryNow()
      await until(() => synced.pending() === 0, 'the next try')
      await synced.refresh()
      await pause(50)
      expect(saved()).toEqual([])
      expect(names(synced)).toEqual([])
      expect(synced.failures()).toEqual([])
    })

    it('does the same for a new folder: the refused tries make one', async () => {
      const synced = tab({ folders: true })
      await synced.ready
      const before = fake.requests.length
      let sent = 0
      connection = () => sent++ === 0 ? 'lose' : 'refuse'
      const { key } = synced.addFolder('Groceries')
      await until(() => {
        if (sent > 0) synced.retryNow()
        return synced.failures().length === 1 && synced.pending() === 0
      }, 'the refusal')
      const containers = () => [...fake.resources.values()].filter(({ kind }) => kind === 'container').length
      const made = containers()
      connection = undefined
      synced.retry(key)
      await until(() => fake.requests.slice(before).filter(({ method }) => method === 'POST').length === 2, 'the next try')
      await until(() => synced.pending() === 0, 'the write')
      expect(synced.failures()).toEqual([])
      expect(containers()).toBe(made)
    })

    /** Two tabs with a batch of two new rows whose first is refused. */
    const refusedBatch = async (isChanged: boolean) => {
      const [first, other] = [tab(), tab()]
      await Promise.all([first.ready, other.ready])
      connection = body => body.includes('bread') ? 'refuse' : undefined
      let eggs = ''
      first.batch(() => {
        first.insert({ ...milk, name: 'bread' })
        eggs = first.insert({ ...milk, name: 'eggs' }).key
      })
      if (isChanged) first.update(eggs, { name: 'six eggs' })
      await until(() => first.failures().length === 1 && other.failures().length === 1, 'the refusal')
      await pause(100)
      return { first, other, eggs }
    }

    /** The other tab stores the batch, its answer about the second row is lost, and its next try of that is refused. */
    const storedByOther = async ({ first, other }: { first: Synced<Todo>, other: Synced<Todo> }) => {
      let tries = 0
      connection = body => !body.includes('eggs') || tries > 1 ? undefined : ['lose' as const, 'refuse' as const][tries++]
      other.retry(other.failures()[0]!.key)
      await until(() => {
        other.retryNow()
        return tries === 2 && first.failures()[0]?.kind === 'insert'
      }, 'the refusal in the other tab')
      await pause(150)
      connection = undefined
    }

    it('keeps what another app gave it, when another tab stored it with the rest of a batch', async () => {
      const tabs = await refusedBatch(false)
      await storedByOther(tabs)
      const [address, { body }] = documents().find(([, now]) => now.body.includes('eggs'))!
      fake.update(address, JSON.stringify({ ...JSON.parse(body) as Todo, endTime: '2026-12-31T12:00:00.000Z' }))
      const { first } = tabs
      await tryAll(first)
      first.update([...first.rows.values()].find(row => row.data.name === 'eggs')!.key, { name: 'ten eggs' })
      await until(() => saved().includes('ten eggs'), 'the change')
      expect(saved()).toEqual(['bread', 'ten eggs'])
      expect(JSON.parse(fake.resources.get(address)!.body)).toMatchObject({ name: 'ten eggs', endTime: '2026-12-31T12:00:00.000Z' })
    })

    it('gets its change after its batch was refused once more, when another tab stored it as it was', async () => {
      const tabs = await refusedBatch(true)
      const { first, other } = tabs
      // The page of the other tab does not hear of the change that this one took into the row.
      const [entry] = left().refused
      const id = (entry!.later![0]!.redo as { create: { id: string } }).create.id
      first.retry(first.failures()[0]!.key)
      await until(() => first.pending() === 0 && first.failures().length === 1, 'the next refusal')
      await pause(100)
      other.close()
      const todos = await client.shape(todoShape, { container: 'Todos' })
      connection = undefined
      await todos.create({ ...milk, name: 'eggs' }, { idempotencyKey: id })
      await tryAll(first)
      expect(saved()).toEqual(['bread', 'six eggs'])
    })

    it('is made once, and removed once, when its entry has what two tabs did not send', async () => {
      const { synced, key } = await withRow({ folders: true })
      connection = body => body.includes('bread') ? 'refuse' : undefined
      synced.batch(() => {
        synced.insert({ ...milk, name: 'bread' })
        synced.remove(key)
        synced.insert({ ...milk, name: 'eggs' })
        synced.addFolder('Groceries')
      })
      await until(() => synced.failures()[0]?.notSent?.length === 3, 'the refusal')
      await pause(50)
      synced.close()
      await pause(50)
      const kept = left()
      const [entry] = kept.refused as [Kept<Todo>]
      const again = structuredClone(entry.later!).map(one => ({ ...one, id: `${one.id}.other` }))
      const { row } = again.find(({ redo }) => redo.type === 'insert')!.redo as { row: Row<Todo> }
      row.data = { ...row.data, name: 'six eggs' }
      entry.later = [...entry.later!, ...again]
      device.values.set(refusedKeys()[0]!, JSON.stringify(kept))
      connection = undefined
      const next = tab({ folders: true })
      await next.ready
      await tryAll(next)
      expect(saved()).toEqual(['bread', 'six eggs'])
      expect([...next.folders.values()].map(({ title }) => title)).toEqual(['Groceries'])
    })

    it.each([['at once', false], ['after its batch was refused once more', true]])('gets its change %s, when another tab stored the batch and said where', async (_when, isRefusedAgain) => {
      const { first, other, eggs } = await refusedBatch(true)
      if (isRefusedAgain) {
        first.retry(first.failures()[0]!.key)
        await until(() => first.pending() === 0 && first.failures().length === 1, 'the next refusal')
        await pause(100)
      }
      other.close()
      connection = undefined
      const todos = await client.shape(todoShape, { container: 'Todos' })
      const kept = left()
      const { redo } = kept.refused[0]!.later![0]!
      const { resource } = await todos.create({ ...milk, name: 'eggs' }, { idempotencyKey: (redo as { create: { id: string } }).create.id })
      first.close()
      await pause(50)
      kept.refused[0]!.addresses = [[eggs, resource]]
      device.values.set(refusedKeys()[0]!, JSON.stringify(kept))
      const next = tab()
      await next.ready
      await tryAll(next)
      expect(saved()).toEqual(['bread', 'six eggs'])
    })
  })

  it('keeps one refusal of a row that two tabs were refused', async () => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const row = first.insert(milk)
    await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
    await pause(100)
    first.retry(row.key)
    other.retry(row.key)
    await until(() => first.pending() === 0 && other.pending() === 0, 'the writes')
    await pause(200)
    first.dismiss(row.key)
    await pause(200)
    expect(other.failures()).toEqual([])
    expect(refusedKeys()).toEqual([])
  })

  it('waits with a retry while it sends the one of a page that died', async () => {
    let dead = false
    const dying: DeviceStore = {
      get: device.get, keys: device.keys,
      set: async (key, value) => { if (!dead) await device.set(key, value) },
      delete: async (key) => { if (!dead) await device.delete(key) },
    }
    const [first, other] = [tab({ store: dying }), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const row = first.insert(milk)
    await until(() => first.failures().length === 1 && other.failures().length === 1, 'both')
    await pause(100)
    fake.offline = true
    // It dies with its retry in the outbox, before it took the entry off the device.
    dead = true
    first.retry(row.key)
    await until(() => [...outbox.values.keys()].some(key => key.includes('tx:')), 'the retry to be kept')
    first.close()
    await pause(30)
    other.retryNow()
    await until(() => names(other).length === 1, 'the change it took over')
    expect(other.failures()).toHaveLength(1)
    other.retry(row.key)
    allow()
    fake.offline = false
    other.retryNow()
    await until(() => saved().length === 1 && other.pending() === 0, 'the write')
    await pause(200)
    expect(saved()).toEqual(['Buy milk'])
    expect(other.failures()).toEqual([])
    expect(refusedKeys()).toEqual([])
  })

  it('keeps a refusal when the page dies between marking the change as refused and taking it out of the outbox', async () => {
    let dead = false
    const gone = <R>(step: () => R): R => {
      if (dead) throw new Error('the page is gone')
      return step()
    }
    const dying: StorageAdapter = {
      get: async key => gone(() => outbox.values.get(key) ?? null),
      keys: async () => gone(() => [...outbox.values.keys()]),
      clear: async () => gone(() => outbox.values.clear()),
      set: async (key, value) => {
        gone(() => outbox.values.set(key, value))
        if (value.includes('rejection-pending')) dead = true
      },
      delete: async (key) => { gone(() => outbox.values.delete(key)) },
    }
    const first = tab({ outbox: dying })
    await first.ready
    refuse('POST')
    first.insert(milk)
    await until(() => dead, 'the mark')
    first.close()
    await pause(30)
    expect(refusedKeys()).toHaveLength(1)
    // A real device takes a few milliseconds for each step.
    const slow: StorageAdapter = {
      get: key => pause(3).then(() => outbox.get(key)),
      set: (key, value) => pause(3).then(() => outbox.set(key, value)),
      delete: key => pause(20).then(() => outbox.delete(key)),
      keys: outbox.keys,
      clear: outbox.clear,
    }
    const next = tab({ outbox: slow })
    await next.ready
    await pause(300)
    expect({ shown: next.failures().map(failure => failure.wanted?.data.name), onDevice: refusedKeys().length }).toEqual({ shown: ['Buy milk'], onDevice: 1 })
    allow()
    next.retry(next.failures()[0]!.key)
    await until(() => saved().length === 1 && next.pending() === 0, 'the write')
    expect(saved()).toEqual(['Buy milk'])
  })

  it('asks again with one timer for two rows of a page that died, while offline', async () => {
    let dead = false
    const dying: DeviceStore = {
      get: device.get, keys: device.keys,
      set: async (key, value) => { if (!dead) await device.set(key, value) },
      delete: async (key) => { if (!dead) await device.delete(key) },
    }
    const [first, other] = [tab({ store: dying }), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    const rows = [first.insert(milk), first.insert({ ...milk, name: 'Buy bread' })]
    await until(() => first.failures().length === 2 && other.failures().length === 2, 'both')
    await pause(100)
    fake.offline = true
    dead = true
    rows.forEach(row => first.retry(row.key))
    await until(() => [...outbox.values.keys()].filter(key => key.includes('tx:')).length === 2, 'the retries to be kept')
    first.close()
    await pause(30)
    other.retryNow()
    await until(() => names(other).length === 2, 'the changes it took over')
    const real = globalThis.setTimeout
    let started = 0
    const perRound: number[] = []
    globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 100) started++
      return real(run, ms, ...rest)
    }) as never
    try {
      other.failures().forEach(failure => other.retry(failure.key))
      for (let i = 0; i < 12; i++) {
        await new Promise(resolve => real(resolve, 105))
        perRound.push(started)
        started = 0
      }
    }
    finally {
      globalThis.setTimeout = real
    }
    expect(Math.max(...perRound.slice(1)), perRound.join(' ')).toBeLessThanOrEqual(2)
    allow()
    fake.offline = false
    other.retryNow()
    await until(() => saved().length === 2 && other.pending() === 0, 'the writes')
    expect(saved()).toEqual(['Buy bread', 'Buy milk'])
  })

  it('leaves none on the device after a disconnect, also not from the other tab', async () => {
    const [first, other] = [tab(), tab()]
    await Promise.all([first.ready, other.ready])
    refuse('POST')
    first.insert(milk)
    await until(() => other.failures().length === 1, 'the refusal')
    await first.disconnect()
    await pause(50)
    other.insert({ ...milk, name: 'Buy bread' })
    await until(() => other.failures().length === 2, 'the second refusal')
    await pause(50)
    expect([...device.values.keys()]).toEqual([])
  })

  it('does not wait for a tab that keeps the lock', async () => {
    const synced = tab()
    await synced.ready
    const [copy] = await until(() => device.values.size > 0, 'the copy').then(() => [...device.values.keys()])
    let release: () => void = () => undefined
    void navigator.locks.request(`${copy} refused`, () => new Promise<void>((resolve) => { release = resolve }))
    await pause(10)
    refuse('POST')
    const row = synced.insert(milk)
    await failed(synced, row.key)
    await until(() => refusedKeys().length === 1 && synced.pending() === 0, 'the list')
    expect(device.values.get(`${copy} refused`)).toContain(TOO_LONG)
    release()
  })
})

describe('refused changes of an app that moved to another version of its kind', () => {
  const EARLIER = 'https://hypersona.org/shapehub/todo@1.0.0#Todo'
  const NEWER = 'https://hypersona.org/shapehub/todo@1.1.0#Todo'

  it('come along, next to those the new version has', async () => {
    // One tab still runs the earlier version while another has the newer one.
    const tabs = [EARLIER, NEWER].map(iri => tab({}, iri))
    await Promise.all(tabs.map(one => one.ready))
    refuse('POST')
    const keys = tabs.map((one, index) => one.insert({ ...milk, name: `From tab ${index + 1}` }).key)
    await Promise.all(tabs.map((one, index) => failed(one, keys[index]!)))
    await pause(250)
    expect(refusedKeys()).toHaveLength(2)
    tabs.forEach(one => one.close())
    allow()
    await pause(30)
    const after = tab({}, NEWER)
    await after.ready
    expect(after.failures().map(failure => failure.key)).toEqual(keys)
    expect(refusedKeys()).toHaveLength(1)
    after.retry(keys[0]!)
    await isSynced(after, keys[0]!)
    expect(saved()).toEqual(['From tab 1'])
  })

  it('go with a disconnect', async () => {
    const before = tab({}, EARLIER)
    await before.ready
    refuse('POST')
    const row = before.insert(milk)
    await failed(before, row.key)
    await pause(30)
    allow()
    const after = tab({}, NEWER)
    await after.ready
    expect(refusedKeys()).toHaveLength(1)
    await after.disconnect()
    await pause(300)
    expect([...device.values.keys()]).toEqual([])
  })
})

describe('a removal that waits while someone else changes the row (THU-1338)', () => {
  /** Answers 503 to every request of this method until `free()`, as a server that is busy for a moment does. */
  const busy = (method: string) => {
    refusal = { method, detail: 'Busy', status: 503 }
    return allow
  }
  const waiting = (synced: Synced<Todo>, key: string) => until(() => synced.status(key) === 'waiting', 'the write to wait')
  const settled = async (synced: Synced<Todo>) => {
    await until(() => synced.pending() === 0, 'every write to end')
    await synced.flush()
  }
  /** An app on another device changes the row, without this device being told. */
  const changedElsewhere = (resource: string, changes: Partial<Todo> & Record<string, unknown>) => {
    fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body) as Todo, ...changes }))
  }

  it.each([[true], [false]])('keeps the newer row and lets the person decide, when this tab read it: %s', async (reads) => {
    const { synced, key } = await withRow()
    const free = busy('DELETE')
    synced.remove(key)
    await waiting(synced, key)
    changedElsewhere(synced.rows.get(key)?.resource ?? documents()[0]![0], { name: 'Buy oat milk' })
    if (reads) await synced.refresh()
    free()
    synced.retryNow()
    await settled(synced)
    expect(saved()).toEqual(['Buy oat milk'])
    expect(synced.conflict(key)?.kind).toBe('delete')
    expect(names(synced)).toEqual(['Buy oat milk'])

    synced.useMine(key)
    await settled(synced)
    expect(saved()).toEqual([])
    expect(synced.status(key)).toBe('synced')
  })

  it('keeps a row whose newer change is one that this app does not show', async () => {
    const { synced, key } = await withRow()
    const free = busy('DELETE')
    synced.remove(key)
    await waiting(synced, key)
    changedElsewhere(documents()[0]![0], { 'https://example.org/colour': 'red' })
    free()
    synced.retryNow()
    await settled(synced)
    expect(documents()).toHaveLength(1)
    expect(synced.conflict(key)?.kind).toBe('delete')
  })

  it('keeps the newer row also when the page was opened again in between', async () => {
    const { synced, key } = await withRow()
    fake.offline = true
    synced.remove(key)
    await waiting(synced, key)
    changedElsewhere(documents()[0]![0], { name: 'Buy oat milk' })
    await pause(250)
    synced.close()
    await pause(30)
    const after = tab()
    fake.offline = false
    await after.ready
    await after.refresh()
    after.retryNow()
    await settled(after)
    expect(saved()).toEqual(['Buy oat milk'])
    expect(after.conflict(key)?.kind).toBe('delete')
  })

  it('keeps an original that changed while Try again of its move waits', async () => {
    const { synced, key } = await withRow({ folders: true })
    const folder = synced.addFolder('Groceries')
    await isSynced(synced, folder.key)
    const resource = synced.rows.get(key)!.resource!
    refuse('POST')
    let copy = ''
    synced.batch(() => {
      copy = synced.insert(milk, { folder: folder.key }).key
      synced.remove(key)
    })
    await failed(synced, copy)
    allow()
    const free = busy('POST')
    synced.retry(copy)
    await waiting(synced, copy)
    changedElsewhere(resource, { name: 'Buy oat milk' })
    await synced.refresh()
    free()
    synced.retryNow()
    await settled(synced)
    expect(saved()).toEqual(['Buy milk', 'Buy oat milk'])
    expect(synced.conflict(key)?.kind).toBe('delete')
  })

  describe('after a change of this device that is refused', () => {
    /** The row is changed and then removed while the device is offline, and the server refuses the change. */
    const changedAndRemoved = async (change: (synced: Synced<Todo>, key: string) => void) => {
      const { synced, key } = await withRow()
      const resource = synced.rows.get(key)!.resource!
      fake.offline = true
      change(synced, key)
      synced.remove(key)
      await waiting(synced, key)
      refuse('PUT')
      return { synced, key, resource }
    }

    it.each([
      ['one change', (synced: Synced<Todo>, key: string) => synced.update(key, { name: 'x'.repeat(300) })],
      ['two changes', (synced: Synced<Todo>, key: string) => {
        synced.update(key, { name: 'x'.repeat(300) })
        synced.update(key, { name: 'y'.repeat(300), actionStatus: 'CompletedActionStatus' })
      }],
      ['a change in the same batch', (synced: Synced<Todo>, key: string) => synced.batch(() => {
        synced.update(key, { name: 'x'.repeat(300) })
        synced.remove(key)
        // Removed here already.
        synced.remove = () => undefined
      })],
    ])('removes the row, for nobody else changed it: %s', async (_, change) => {
      const { synced, key } = await changedAndRemoved(change)
      fake.offline = false
      synced.retryNow()
      await settled(synced)
      expect(saved()).toEqual([])
      expect(synced.conflict(key)).toBeUndefined()
    })

    it('removes the row also when another page sends both', async () => {
      const { synced, key } = await changedAndRemoved((one, row) => one.update(row, { name: 'x'.repeat(300) }))
      const after = await reload(synced)
      fake.offline = false
      after.retryNow()
      await settled(after)
      expect(saved()).toEqual([])
      expect(after.conflict(key)).toBeUndefined()
    })

    it('removes a new row whose later change was refused', async () => {
      const synced = tab()
      await synced.ready
      fake.offline = true
      const row = synced.insert(milk)
      synced.update(row.key, { name: 'x'.repeat(300) })
      synced.remove(row.key)
      await waiting(synced, row.key)
      refuse('PUT')
      fake.offline = false
      synced.retryNow()
      await settled(synced)
      expect(saved()).toEqual([])
      expect(synced.conflict(row.key)).toBeUndefined()
    })

    it.each([[{ name: 'Written elsewhere' }], [{ endTime: '2026-11-18T16:00:00.000Z' }], [{ 'https://example.org/colour': 'red' }]])('keeps the row when someone else changed it: %o', async (changes) => {
      const { synced, key, resource } = await changedAndRemoved((one, row) => one.update(row, { name: 'x'.repeat(300) }))
      changedElsewhere(resource, changes)
      fake.offline = false
      await synced.refresh()
      synced.retryNow()
      await settled(synced)
      expect(documents()).toHaveLength(1)
      expect(synced.conflict(key)?.kind).toBe('delete')
    })
  })

  it('keeps the row when a change of this device lost to a newer one just before', async () => {
    const { synced, key } = await withRow()
    const resource = synced.rows.get(key)!.resource!
    fake.offline = true
    synced.update(key, { name: 'Buy soy milk' })
    synced.remove(key)
    await waiting(synced, key)
    changedElsewhere(resource, { name: 'Buy oat milk' })
    fake.offline = false
    synced.retryNow()
    await settled(synced)
    expect(saved()).toEqual(['Buy oat milk'])
    expect(synced.status(key)).toBe('conflict')
  })
})

describe('a refused change with a later one of the same row waiting (THU-1344)', () => {
  const endTime = '2026-12-01T08:00:00.000Z'
  const stored = (resource: string) => JSON.parse((fake.resources.get(resource) as { body: string }).body) as Todo

  /** Two rows changed in one batch, and then the first one again, all offline. The server refuses the batch. */
  async function refusedBatch(reloads: boolean, then: (synced: Synced<Todo>, key: string) => void, { elsewhere = false, losesFirst = false } = {}) {
    const { synced, key } = await withRow()
    const resource = documents()[0]![0]
    const eggs = synced.insert({ ...milk, name: 'Buy eggs' })
    await until(() => synced.currentKey(eggs.key) !== eggs.key && synced.pending() === 0, 'the second row')
    await pause(250)
    const other = synced.currentKey(eggs.key)
    fake.offline = true
    synced.batch(() => {
      synced.update(key, { name: 'Buy soy milk', endTime })
      synced.update(other, { name: 'Buy six eggs' })
    })
    then(synced, key)
    await pause(100)
    if (reloads) synced.close()
    if (elsewhere) fake.update(resource, JSON.stringify({ ...stored(resource), name: 'Buy rice milk' }))
    // Lost on the way first: a page that is opened again has then read its rows before the refusal.
    const answers: ('drop' | 'refuse')[] = losesFirst ? ['drop', 'refuse'] : ['refuse']
    connection = body => body.includes('Buy soy milk') ? answers.shift() : undefined
    fake.offline = false
    const page = reloads ? tab() : synced
    await page.ready
    page.retryNow()
    return { page, key, other, resource }
  }
  const allSent = async (page: Synced<Todo>) => {
    await until(() => page.pending() === 0 && documents().some(([, { body }]) => body.includes('Buy six eggs')), 'the rest of the batch')
    await pause(300)
  }

  describe.each([[false], [true]])('made by an earlier page: %s', (reloads) => {
    it('sends the rest of the batch once the later change is stored', async () => {
      const { page, key, resource } = await refusedBatch(reloads, (synced, row) => synced.update(row, { name: 'Buy oat milk' }))
      await allSent(page)
      expect(saved()).toEqual(['Buy oat milk', 'Buy six eggs'])
      expect(stored(resource).endTime).toBe(endTime)
      expect(page.failures()).toEqual([])
      expect(page.conflict(key)).toBeUndefined()
      expect(refusedKeys()).toEqual([])
    })

    it('sends the rest of the batch once the row is removed', async () => {
      const { page } = await refusedBatch(reloads, (synced, row) => synced.remove(row))
      await allSent(page)
      expect(saved()).toEqual(['Buy six eggs'])
      expect(page.failures()).toEqual([])
    })

    it('sends the rest of the batch when the later change lost to one made elsewhere', async () => {
      const { page, key, resource } = await refusedBatch(reloads, (synced, row) => synced.update(row, { name: 'Buy oat milk' }), { elsewhere: true })
      await allSent(page)
      expect(saved()).toEqual(['Buy rice milk', 'Buy six eggs'])
      expect(stored(resource).endTime).toBe(endTime)
      expect(page.conflict(key)).toMatchObject({ kind: 'update', mine: { name: 'Buy oat milk' } })
    })

    it('takes a change that was not sent along with a later one of the same row', async () => {
      const { page, key, other, resource } = await refusedBatch(reloads, (synced) => {
        const [, second] = [...synced.rows.values()].filter(row => synced.status(row.key) !== undefined)
        synced.update(second!.key, { endTime })
      })
      await until(() => page.failure(key) !== undefined && page.pending() === 0, 'the refusal')
      const address = documents().find(([one]) => one !== resource)![0]
      expect(stored(address)).toMatchObject({ name: 'Buy six eggs', endTime })
      expect(page.conflict(other)).toBeUndefined()
      page.retry(key)
      await allSent(page)
      expect(saved()).toEqual(['Buy six eggs', 'Buy soy milk'])
      expect(page.failures()).toEqual([])
    })

    it('keeps the newest value of both rows, when a later batch changed them too', async () => {
      const { page, key, other } = await refusedBatch(reloads, (synced, row) => {
        const [second] = [...synced.rows.values()].filter(({ data }) => data.name === 'Buy six eggs')
        synced.batch(() => {
          synced.update(row, { name: 'Buy oat milk' })
          synced.update(second!.key, { name: 'Buy ten eggs' })
        })
      }, { losesFirst: true })
      await until(() => {
        page.retryNow()
        return saved().join() === 'Buy oat milk,Buy ten eggs' && page.pending() === 0
      }, 'the later batch')
      await pause(300)
      expect(saved()).toEqual(['Buy oat milk', 'Buy ten eggs'])
      expect([page.status(key), page.status(other)]).toEqual(['synced', 'synced'])
      expect(page.failures()).toEqual([])
    })

    it.each<[string, (synced: Synced<Todo>, made: string) => void, string[]]>([
      ['removed', (synced, made) => synced.remove(made), ['Buy oat milk']],
      ['changed', (synced, made) => synced.update(made, { name: 'Buy ten eggs' }), ['Buy oat milk', 'Buy ten eggs']],
    ])('follows a new row of the batch that was %s since', async (_what, change, wanted) => {
      const { synced, key } = await withRow()
      fake.offline = true
      let made = ''
      synced.batch(() => {
        synced.update(key, { name: 'Buy soy milk' })
        made = synced.insert({ ...milk, name: 'Buy six eggs' }).key
      })
      synced.update(key, { name: 'Buy oat milk' })
      change(synced, made)
      await pause(100)
      if (reloads) synced.close()
      let refusals = 0
      connection = body => body.includes('Buy soy milk') && refusals++ === 0 ? 'refuse' : undefined
      fake.offline = false
      const page = reloads ? tab() : synced
      await page.ready
      page.retryNow()
      await until(() => page.pending() === 0 && saved().includes('Buy oat milk'), 'all to be sent')
      await pause(400)
      expect(saved()).toEqual(wanted)
      expect(page.failures()).toEqual([])
    })

    it('is not over before the rest is sent or is on the device', async () => {
      const { page } = await refusedBatch(reloads, (synced, row) => synced.update(row, { name: 'Buy oat milk' }))
      await until(() => saved().includes('Buy oat milk'), 'the later change')
      await page.flush()
      expect(saved()).toEqual(['Buy oat milk', 'Buy six eggs'])
    })

    it('asks about both, when a later change of the row lost too', async () => {
      const { synced, key } = await withRow()
      const resource = documents()[0]![0]
      fake.offline = true
      synced.update(key, { name: 'Buy oat milk' })
      synced.update(key, { endTime })
      await pause(100)
      if (reloads) synced.close()
      fake.update(resource, JSON.stringify({ ...stored(resource), name: 'Buy rice milk', endTime: '2026-12-02T08:00:00.000Z' }))
      fake.offline = false
      const page = reloads ? tab() : synced
      await page.ready
      page.retryNow()
      await until(() => page.conflict(key) !== undefined && page.pending() === 0, 'the question')
      expect(page.conflict(key)?.mine).toEqual({ name: 'Buy oat milk', endTime })
      await pause(200)
      page.useMine(key)
      await isSynced(page, key)
      expect(stored(resource)).toMatchObject({ name: 'Buy oat milk', endTime })
    })

    it('keeps all of it when the later change is refused too', async () => {
      const { page, key, other, resource } = await refusedBatch(reloads, (synced, row) => synced.update(row, { name: 'Buy oat milk' }))
      const first = connection!
      connection = body => body.includes('Buy oat milk') ? 'refuse' : first(body)
      await until(() => page.failure(key)?.wanted?.data.name === 'Buy oat milk' && page.pending() === 0, 'the second refusal')
      expect(page.failure(key)?.notSent).toMatchObject([{ key: other, kind: 'update', wanted: { key: other, data: { name: 'Buy six eggs' } } }])
      connection = undefined
      await pause(200)
      page.retry(key)
      await allSent(page)
      expect(saved()).toEqual(['Buy oat milk', 'Buy six eggs'])
      expect(stored(resource).endTime).toBe(endTime)
      expect(page.failures()).toEqual([])
    })
  })
})

describe('a later change after a refused one, when someone else changed the row (THU-1347)', () => {
  const endTime = '2026-12-05T08:00:00.000Z'
  const stored = (resource: string) => JSON.parse((fake.resources.get(resource) as { body: string }).body) as Todo

  /** Two changes of one row made offline, of which the first is refused. The page reads what someone else stored first. */
  async function changedMeanwhile(first: Partial<Todo>, theirs: Partial<Todo>) {
    const { synced, key } = await withRow()
    const resource = documents()[0]![0]
    fake.offline = true
    synced.update(key, first)
    synced.update(key, { name: 'Buy oat milk' })
    await pause(100)
    fake.update(resource, JSON.stringify({ ...stored(resource), ...theirs }))
    let refusals = 0
    connection = () => refusals++ === 0 ? 'refuse' : undefined
    fake.offline = false
    await synced.refresh()
    synced.retryNow()
    await until(() => refusals > 0 && synced.pending() === 0, 'all to be sent')
    await pause(200)
    return { synced, key, resource }
  }

  it('leaves their value of another property', async () => {
    const { synced, key, resource } = await changedMeanwhile({ name: 'Buy soy milk' }, { endTime })
    expect(stored(resource)).toMatchObject({ name: 'Buy oat milk', endTime })
    expect(synced.conflict(key)).toBeUndefined()
    expect(synced.failures()).toEqual([])
  })

  it('asks about a property that both changed, and stores the rest', async () => {
    const { synced, key, resource } = await changedMeanwhile({ endTime }, { name: 'Buy rice milk' })
    expect(stored(resource)).toMatchObject({ name: 'Buy rice milk', endTime })
    expect(synced.conflict(key)?.mine).toEqual({ name: 'Buy oat milk' })
  })
  /** Two rows changed together, of which the second is refused, and then more changes of the row that is not. */
  async function changedTogether(isFirst: boolean, more: Partial<Todo>[], { theirs, isReopened = false }: { theirs?: Partial<Todo>, isReopened?: boolean } = {}) {
    const row = await withRow()
    const { key } = row
    let { synced } = row
    const other = synced.insert({ ...milk, name: 'Buy bread' }).key
    await until(() => synced.pending() === 0, 'the second row')
    const resource = synced.rows.get(synced.currentKey(key))!.resource!
    await pause(300)
    const refusedKey = synced.currentKey(other)
    fake.offline = true
    synced.batch(() => {
      if (isFirst) synced.update(key, { name: 'Buy soy milk' })
      synced.update(refusedKey, { name: 'Refused' })
      if (!isFirst) synced.update(key, { name: 'Buy soy milk' })
    })
    for (const change of more) synced.update(key, change)
    await pause(100)
    if (theirs !== undefined) fake.update(resource, JSON.stringify({ ...stored(resource), ...theirs }))
    let refusals = 0
    connection = body => body.includes('Refused') && refusals++ === 0 ? 'refuse' : undefined
    if (isReopened) synced.close()
    fake.offline = false
    if (isReopened) synced = await reload(synced)
    await synced.refresh()
    synced.retryNow()
    await until(() => refusals > 0 && synced.pending() === 0, 'all to be sent')
    await pause(200)
    return { synced, key: synced.currentKey(key), resource }
  }

  it.each([false, true])('leaves their value when another row of the same batch was refused, opened again: %s', async (isReopened) => {
    const { synced, key, resource } = await changedTogether(true, [{ actionStatus: 'CompletedActionStatus' }], { theirs: { endTime }, isReopened })
    expect(stored(resource)).toMatchObject({ name: 'Buy soy milk', endTime, actionStatus: 'CompletedActionStatus' })
    expect(synced.conflict(key)).toBeUndefined()
  })

  it.each([false, true])('asks when both changed the same property of such a row, opened again: %s', async (isReopened) => {
    const mine = '2026-12-09T08:00:00.000Z'
    const { synced, key, resource } = await changedTogether(true, [{ endTime: mine }], { theirs: { endTime }, isReopened })
    expect(stored(resource)).toMatchObject({ name: 'Buy soy milk', endTime })
    expect(synced.conflict(key)?.mine).toEqual({ endTime: mine })
  })

  it.each([false, true])('asks nothing about a value of their own that an earlier change took along, opened again: %s', async (isReopened) => {
    const { synced, key, resource } = await changedTogether(false, [{ endTime }, { name: 'Buy oat milk' }], { isReopened })
    expect(synced.conflict(key)).toBeUndefined()
    expect(stored(resource)).toMatchObject({ name: 'Buy oat milk', endTime })
  })
})

describe('an answer given before the page has read its rows (THU-1345)', () => {
  const eggs: Todo = { ...milk, name: 'Eggs' }

  const changeElsewhere = (resource: string, change: Partial<Todo>) =>
    fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body), ...change }))

  /** Two stored rows, a change of them that ends as `prepare` has it, and the next page, which has no copy of the rows. */
  async function openedWithoutCopy(prepare: (synced: Synced<Todo>, key: string, other: string) => Promise<void>, options: { deletes?: boolean, elsewhere?: Partial<Todo>, earlierSdk?: boolean } = {}) {
    const { synced, key } = await withRow()
    const second = synced.insert(eggs)
    await until(() => synced.currentKey(second.key) !== second.key, 'the second row')
    const resource = synced.rows.get(key)!.resource!
    await prepare(synced, key, synced.currentKey(second.key))
    await pause(250)
    synced.close()
    await pause(30)
    for (const name of [...device.values.keys()]) if (!name.endsWith(' refused')) device.values.delete(name)
    if (options.deletes) fake.resources.delete(resource)
    if (options.elsewhere !== undefined) changeElsewhere(resource, options.elsewhere)
    // What an earlier version of the package kept says nothing of the version of a row.
    const [list] = refusedKeys()
    if (options.earlierSdk) device.values.set(list!, JSON.stringify(JSON.parse(device.values.get(list!)!, (name, value: unknown) => ['etag', 'etags', 'wanted'].includes(name) ? undefined : value)))
    // The first read does not get through, so the answer always comes before the rows.
    fake.offline = true
    const page = tab()
    await until(() => page.failures().length > 0 || page.conflict(key) !== undefined, 'what the earlier page left')
    await pause(50)
    expect(page.rows.has(key)).toBe(false)
    return { page, key, other: synced.currentKey(second.key), connect: async () => {
      fake.offline = false
      // The read under way may still fail.
      await page.refresh().catch(() => page.refresh())
      await until(() => page.fresh && page.pending() === 0, 'the read')
      await pause(250)
    } }
  }

  const refusedChange = async (synced: Synced<Todo>, key: string) => {
    refuse('PUT')
    synced.update(key, { name: 'Buy oat milk' })
    await failed(synced, key)
    allow()
  }

  const refusedRemoval = async (synced: Synced<Todo>, key: string) => {
    refuse('DELETE')
    synced.remove(key)
    await failed(synced, key)
    allow()
  }

  /** Someone else changes the row while a change or a removal of this device waits. */
  const question = (kind: 'update' | 'delete') => async (synced: Synced<Todo>, key: string) => {
    fake.offline = true
    if (kind === 'delete') synced.remove(key)
    else synced.update(key, { name: 'Buy oat milk' })
    await pause(60)
    const resource = synced.rows.get(key)?.resource ?? documents()[0]![0]
    changeElsewhere(resource, { name: 'Buy rice milk' })
    fake.offline = false
    synced.retryNow()
    await until(() => synced.conflict(key)?.kind === kind, 'the question')
  }

  it('stores the change once the rows are read', async () => {
    const { page, key, connect } = await openedWithoutCopy(refusedChange)
    page.retry(key)
    await pause(50)
    expect(page.failure(key)?.status).toBe(422)
    await connect()
    expect(saved()).toEqual(['Buy oat milk', 'Eggs'])
    expect(page.failures()).toEqual([])
  })

  it('stores the rest of a batch too', async () => {
    const { page, key, connect } = await openedWithoutCopy(async (synced, first, other) => {
      refuse('PUT')
      synced.batch(() => {
        synced.update(first, { name: 'Buy oat milk' })
        synced.update(other, { name: 'Six eggs' })
      })
      await failed(synced, first)
      allow()
    })
    page.retry(key)
    await connect()
    expect(saved()).toEqual(['Buy oat milk', 'Six eggs'])
    expect(page.failures()).toEqual([])
  })

  it('stores the rest of a batch that was made on a newer row than the device copy has', async () => {
    const { synced, key } = await withRow()
    const second = synced.insert(eggs)
    await until(() => synced.currentKey(second.key) !== second.key, 'the second row')
    await pause(250)
    const older = new Map(device.values)
    const other = synced.currentKey(second.key)
    changeElsewhere(synced.rows.get(other)!.resource!, { name: 'Ten eggs' })
    await synced.refresh()
    refuse('PUT')
    synced.batch(() => {
      synced.update(key, { name: 'Buy oat milk' })
      synced.update(other, { name: 'Six eggs' })
    })
    await failed(synced, key)
    allow()
    await pause(250)
    synced.close()
    await pause(30)
    // As when the page closed before it kept what it had read.
    older.forEach((value, name) => device.values.set(name, value))
    fake.offline = true
    const page = tab()
    await until(() => page.failures().length > 0 && page.rows.size === 2, 'the older copy')
    expect(names(page)).toEqual(['Buy milk', 'Eggs'])
    page.retry(key)
    await pause(50)
    fake.offline = false
    await page.refresh().catch(() => page.refresh())
    await until(() => page.fresh && page.pending() === 0, 'the read')
    await pause(250)
    expect(saved()).toEqual(['Buy oat milk', 'Six eggs'])
    expect(page.failures()).toEqual([])
  })

  it('says that the row was deleted once the read shows it', async () => {
    const { page, key, connect } = await openedWithoutCopy(refusedChange, { deletes: true })
    page.retry(key)
    await connect()
    expect(page.failure(key)).toMatchObject({ kind: 'update', status: 404 })
    expect(saved()).toEqual(['Eggs'])
  })

  it.each([['update', ['Buy oat milk', 'Eggs']], ['delete', ['Eggs']]] as const)('writes this device\'s %s with useMine', async (kind, expected) => {
    const { page, key, connect } = await openedWithoutCopy(question(kind))
    page.useMine(key)
    await pause(50)
    expect(page.conflict(key)?.kind).toBe(kind)
    await connect()
    expect(saved()).toEqual(expected)
    expect(page.conflict(key)).toBeUndefined()
  })

  it.each([['update', 404], ['delete', undefined]] as const)('ends the question about a %s of a row that was deleted since', async (kind, status) => {
    const { page, key, connect } = await openedWithoutCopy(question(kind), { deletes: true })
    page.useMine(key)
    await connect()
    expect(page.conflict(key)).toBeUndefined()
    expect(page.failure(key)?.status).toBe(status)
    expect(page.failure(key)?.wanted?.data.name).toBe(kind === 'update' ? 'Buy oat milk' : undefined)
    expect(saved()).toEqual(['Eggs'])
  })

  it('removes the row once it is read', async () => {
    const { page, key, connect } = await openedWithoutCopy(refusedRemoval)
    page.retry(key)
    await connect()
    expect(saved()).toEqual(['Eggs'])
    expect(page.failures()).toEqual([])
  })

  it.each([
    ['a refused change', 'update', refusedChange],
    ['a refused removal', 'delete', refusedRemoval],
    ['a question about a change', 'update', question('update')],
    ['a question about a removal', 'delete', question('delete')],
  ] as const)('asks again when someone changed the row since: %s', async (_, kind, prepare) => {
    const { page, key, connect } = await openedWithoutCopy(prepare, { elsewhere: { name: 'Buy soy milk' } })
    page.retry(key)
    page.useMine(key)
    await connect()
    expect(saved()).toEqual(['Buy soy milk', 'Eggs'])
    expect(names(page)).toEqual(['Buy soy milk', 'Eggs'])
    expect(page.conflict(key)?.kind).toBe(kind)
    expect(page.failures()).toEqual([])
    // Now the person sees the row, and the answer counts.
    page.useMine(key)
    await pause(250)
    expect(page.conflict(key)).toBeUndefined()
    expect(saved()).toEqual(kind === 'update' ? ['Buy oat milk', 'Eggs'] : ['Eggs'])
  })

  it.each([
    ['a refused removal', refusedRemoval],
    ['a question', question('update')],
  ] as const)('asks again about what an earlier version of the package kept: %s', async (_, prepare) => {
    const { page, key, connect } = await openedWithoutCopy(prepare, { earlierSdk: true })
    const before = saved()
    page.retry(key)
    page.useMine(key)
    await connect()
    expect(saved()).toEqual(before)
    expect(page.conflict(key)).toBeDefined()
  })

  it('stores the change when someone changed something else of the row', async () => {
    const { page, key, connect } = await openedWithoutCopy(refusedChange, { elsewhere: { actionStatus: 'CompletedActionStatus' } })
    page.retry(key)
    await connect()
    expect(saved()).toEqual(['Buy oat milk', 'Eggs'])
    expect(page.rows.get(key)?.data.actionStatus).toBe('CompletedActionStatus')
    expect(page.failures()).toEqual([])
  })

  it('stores the rest of a batch when one row of it changed since', async () => {
    const { page, key, connect } = await openedWithoutCopy(async (synced, first, other) => {
      refuse('PUT')
      synced.batch(() => {
        synced.update(first, { name: 'Buy oat milk' })
        synced.update(other, { name: 'Six eggs' })
      })
      await failed(synced, first)
      allow()
    }, { elsewhere: { name: 'Buy soy milk' } })
    page.retry(key)
    await connect()
    expect(saved()).toEqual(['Buy soy milk', 'Six eggs'])
    expect(page.conflict(key)?.mine).toEqual({ name: 'Buy oat milk' })
    expect(page.failures()).toEqual([])
  })

  it('reads once for the answer while the server can\'t be reached', async () => {
    const { page, key, other, connect } = await openedWithoutCopy(async (synced, first, second) => {
      const third = synced.insert({ ...milk, name: 'Tea' })
      await until(() => synced.currentKey(third.key) !== third.key, 'the third row')
      refuse('PUT')
      synced.batch(() => {
        synced.update(first, { name: 'Buy oat milk' })
        synced.update(second, { name: 'Six eggs' })
      })
      await failed(synced, first)
      synced.update(synced.currentKey(third.key), { name: 'Green tea' })
      await failed(synced, synced.currentKey(third.key))
      allow()
      // A later change of the batch's other row waits in the outbox, so the first answer waits for that.
      fake.offline = true
      synced.update(second, { actionStatus: 'CompletedActionStatus' })
    })
    let sent = 0
    hold = () => {
      sent += 1
      return undefined
    }
    page.retry(key)
    page.failures().filter(one => one.key !== key && one.key !== other).forEach(one => page.retry(one.key))
    await pause(700)
    expect(sent).toBeLessThanOrEqual(4)
    await connect()
    await until(() => page.failures().length === 0, 'the answers')
    expect(saved()).toEqual(['Buy oat milk', 'Green tea', 'Six eggs'])
  })

  it('sends a change once that the person answers again when its row shows', async () => {
    const { page, key } = await openedWithoutCopy(refusedChange)
    page.retry(key)
    // The row is read, and the read of the other one goes on.
    hold = address => documents().some(([iri]) => iri !== key && iri === address) ? pause(400).then(() => undefined) : undefined
    fake.offline = false
    refuse('PUT')
    let sent = 0
    connection = (body) => {
      if (body !== '') sent += 1
      return undefined
    }
    const read = page.refresh().catch(() => page.refresh())
    await until(() => page.rows.has(key), 'the row')
    expect(page.fresh).toBe(false)
    page.retry(key)
    await read
    await pause(300)
    expect(sent).toBe(1)
    expect(page.failure(key)?.status).toBe(422)
  })
  // A page that closes between two writes would leave nothing for the next one (THU-1348).
  it.each([
    ['a refused change becomes a question', refusedChange, { elsewhere: { name: 'Buy soy milk' } }, 'conflict'],
    ['a refused removal becomes a question', refusedRemoval, { elsewhere: { name: 'Buy soy milk' } }, 'conflict'],
    ['a question becomes a failure', question('update'), { deletes: true }, 'failed'],
  ] as const)('always has on the device what the person has to decide on: %s', async (_, prepare, options, status) => {
    const { page, key, connect } = await openedWithoutCopy(prepare, options)
    let empty = 0
    const look = () => {
      if (refusedKeys().length === 0) empty += 1
    }
    const { set, delete: remove } = device
    device.set = async (name, value) => {
      await set(name, value)
      look()
    }
    device.delete = async (name) => {
      await remove(name)
      look()
    }
    page.retry(key)
    page.useMine(key)
    await connect()
    expect(page.status(key)).toBe(status)
    expect(refusedKeys()).toHaveLength(1)
    expect(empty).toBe(0)
  })
})

describe('several refused changes that share a row (THU-1348)', () => {
  /** Three rows, and two batches made offline that both change the third. The first change of each is refused. */
  async function twoRefusedBatches(last: 'update' | 'remove' = 'update', options: SyncOptions<Todo> = {}, first: Partial<Todo> = { name: 'Green tea' }, second: Partial<Todo> = { name: 'Black tea' }) {
    const { synced, key: milkKey } = await withRow(options)
    const added = ['Eggs', 'Tea'].map(name => synced.insert({ ...milk, name }).key)
    await until(() => added.every(key => synced.currentKey(key) !== key), 'the other rows')
    await pause(250)
    const [eggsKey, teaKey] = added.map(key => synced.currentKey(key)) as [string, string]
    fake.offline = true
    synced.batch(() => {
      synced.update(milkKey, { name: 'Buy oat milk' })
      synced.update(teaKey, first)
    })
    synced.batch(() => {
      synced.update(eggsKey, { name: 'Six eggs' })
      if (last === 'update') synced.update(teaKey, second)
      else synced.remove(teaKey)
    })
    await pause(100)
    connection = body => body.includes('Buy oat milk') || body.includes('Six eggs') ? 'refuse' : undefined
    fake.offline = false
    synced.retryNow()
    await until(() => synced.failures().length === 2, 'both refusals')
    await pause(250)
    connection = undefined
    return { synced, milkKey, eggsKey, teaKey }
  }
  const settled = async (synced: Synced<Todo>) => {
    await until(() => synced.pending() === 0, 'the writes')
    await pause(250)
  }

  it.each(['first', 'second'])('keeps the newer value when the %s batch is tried again first', async (first) => {
    const { synced, milkKey, eggsKey } = await twoRefusedBatches()
    for (const key of first === 'first' ? [milkKey, eggsKey] : [eggsKey, milkKey]) {
      synced.retry(key)
      await settled(synced)
    }
    expect(saved()).toEqual(['Black tea', 'Buy oat milk', 'Six eggs'])
    expect(synced.failures()).toEqual([])
  })

  it.each([['update', ['Black tea', 'Buy milk', 'Six eggs']], ['remove', ['Buy milk', 'Six eggs']]] as const)('sends the second batch when the first is dropped: %s', async (last, expected) => {
    const { synced, milkKey, eggsKey } = await twoRefusedBatches(last)
    synced.dismiss(milkKey)
    // Also on the next page.
    const page = await reload(synced)
    await until(() => page.failure(eggsKey) !== undefined, 'the second batch')
    page.retry(eggsKey)
    await settled(page)
    expect(saved()).toEqual(expected)
  })

  it.each(['update', 'remove'] as const)('leaves a row that someone else changed since: %s', async (last) => {
    const { synced, eggsKey, teaKey } = await twoRefusedBatches(last)
    const resource = synced.rows.get(teaKey)!.resource!
    fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body), name: 'Mint tea' }))
    await synced.refresh()
    synced.retry(eggsKey)
    await settled(synced)
    expect(saved()).toEqual(['Buy milk', 'Mint tea', 'Six eggs'])
    // The person is asked, as for any other change.
    expect(synced.conflict(teaKey)).toMatchObject(last === 'update' ? { kind: 'update', mine: { name: 'Black tea' } } : { kind: 'delete' })
    expect(synced.failures().map(({ key }) => key)).not.toContain(eggsKey)
  })

  describe('a change of a batch whose row someone else changed (THU-1408)', () => {
    /** Offline, the person renames one to-do and changes a second in the same batch. Someone else changes the second. */
    async function changedElsewhere(change: (synced: Synced<Todo>, key: string) => void, theirs: Partial<Todo> | 'gone' | undefined, reads: boolean, refuses = true,
      options: SyncOptions<Todo> = {}, before?: typeof change) {
      const { synced, key: milkKey } = await withRow(options)
      const added = synced.insert({ ...milk, name: 'Eggs' }).key
      await until(() => synced.currentKey(added) !== added, 'the second row')
      await pause(250)
      const eggsKey = synced.currentKey(added), address = synced.rows.get(eggsKey)!.resource!
      fake.offline = true
      if (before !== undefined) {
        before(synced, eggsKey)
        await pause(50)
      }
      synced.batch(() => {
        synced.update(milkKey, { name: 'Buy oat milk' })
        change(synced, eggsKey)
      })
      await pause(100)
      if (theirs === 'gone') fake.resources.delete(address)
      else if (theirs !== undefined) fake.update(address, JSON.stringify({ ...JSON.parse(fake.resources.get(address)!.body), ...theirs }))
      if (refuses) connection = body => body.includes('Buy oat milk') || body.includes('Old eggs') ? 'refuse' : undefined
      fake.offline = false
      if (reads) await synced.refresh()
      synced.retryNow()
      if (refuses) await failed(synced, milkKey)
      await settled(synced)
      connection = undefined
      return { synced, milkKey, eggsKey, stored: () => JSON.parse(fake.resources.get(address)?.body ?? '{}') as Partial<Todo> }
    }
    const tickAndRename = (synced: Synced<Todo>, key: string) => synced.update(key, { name: 'Six eggs', actionStatus: 'CompletedActionStatus' })
    const tick = (synced: Synced<Todo>, key: string) => synced.update(key, { actionStatus: 'CompletedActionStatus' })

    it.each([
      ['no refusal', tickAndRename, true, false, { name: 'Six eggs' }],
      ['a refusal, before the page read their change', tickAndRename, false, true, { name: 'Six eggs' }],
      ['a refusal, after the page read their change', tickAndRename, true, true, { name: 'Six eggs' }],
      ['a refusal, and they changed something else', tick, true, true, undefined],
    ] as const)('stores what only the person changed, and asks about the rest: %s', async (_, change, reads, refuses, mine) => {
      const { synced, milkKey, eggsKey, stored } = await changedElsewhere(change, { name: 'Duck eggs' }, reads, refuses)
      if (refuses) synced.retry(milkKey)
      await settled(synced)
      expect(stored()).toMatchObject({ name: 'Duck eggs', actionStatus: 'CompletedActionStatus' })
      expect(saved()).toEqual(['Buy oat milk', 'Duck eggs'])
      expect(synced.conflict(eggsKey)?.mine).toEqual(mine)
      expect(synced.failures()).toEqual([])
      if (mine === undefined) return
      // The question is there on the next page as well, and can be answered.
      const page = await reload(synced)
      expect(page.status(eggsKey)).toBe('conflict')
      page.useMine(eggsKey)
      await settled(page)
      expect(stored()).toMatchObject({ name: 'Six eggs', actionStatus: 'CompletedActionStatus' })
      expect(page.conflict(eggsKey)).toBeUndefined()
    })

    it('asks nothing when both sides want the same', async () => {
      const { synced, milkKey, eggsKey } = await changedElsewhere(tickAndRename, { name: 'Six eggs' }, true)
      synced.retry(milkKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk', 'Six eggs'])
      expect(synced.status(eggsKey)).toBe('synced')
    })

    it.each([
      ['mine', { name: 'Six eggs', actionStatus: 'CompletedActionStatus' }],
      ['theirs', { name: 'Duck eggs', actionStatus: 'CompletedActionStatus' }],
    ] as const)('lets the app decide when it answers %s', async (answer, end) => {
      const asked: unknown[] = []
      const { synced, milkKey, eggsKey, stored } = await changedElsewhere(tickAndRename, { name: 'Duck eggs' }, true, true, { onConflict: (conflict) => {
        asked.push(conflict)
        return answer
      } })
      synced.retry(milkKey)
      await settled(synced)
      expect(asked).toEqual([{ key: eggsKey, property: 'name', base: 'Eggs', mine: 'Six eggs', theirs: 'Duck eggs' }])
      expect(stored()).toMatchObject(end)
      expect(synced.status(eggsKey)).toBe('synced')
    })

    /** The second to-do has an earlier change too, still queued when the batch is made, and refused before it. */
    const afterRefused = (theirs: Partial<Todo> | undefined, change: (synced: Synced<Todo>, key: string) => void, options?: SyncOptions<Todo>) =>
      changedElsewhere(change, theirs, true, true, options, (synced, key) => synced.update(key, { name: 'Old eggs' }))

    it('keeps the question when the rest of the change is stored', async () => {
      const mine = '2026-11-17T11:00:00.000Z', theirs = '2026-11-17T12:00:00.000Z'
      const { synced, milkKey, eggsKey, stored } = await afterRefused({ endTime: theirs }, (page, key) => page.update(key, { name: 'Six eggs', endTime: mine }))
      synced.retry(milkKey)
      await settled(synced)
      expect(stored()).toMatchObject({ name: 'Six eggs', endTime: theirs })
      expect(synced.status(eggsKey)).toBe('conflict')
      expect(synced.conflict(eggsKey)?.mine).toEqual({ endTime: mine })
    })

    it('does not write over a later change of someone else when the person dropped both', async () => {
      let isOnline = true
      const { synced, milkKey, eggsKey, stored } = await afterRefused(undefined, (page, key) => page.update(key, { name: 'Six eggs' }), { onlineDetector: { ...online(), isOnline: () => isOnline } })
      synced.dismiss(milkKey)
      synced.dismiss(eggsKey)
      await settled(synced)
      const address = synced.rows.get(eggsKey)!.resource!
      // The page reads their change before its own is sent.
      isOnline = false
      synced.update(eggsKey, { actionStatus: 'CompletedActionStatus' })
      await pause(50)
      fake.update(address, JSON.stringify({ ...stored(), name: 'Duck eggs' }))
      await synced.refresh()
      isOnline = true
      synced.retryNow()
      await settled(synced)
      expect(stored()).toMatchObject({ name: 'Duck eggs', actionStatus: 'CompletedActionStatus' })
    })

    it.each([
      ['alone', (synced: Synced<Todo>, key: string) => synced.update(key, { name: 'Six eggs' })],
      ['and the rest is stored', tickAndRename],
    ] as const)('asks no more about an older value once someone else chose the newest: %s', async (_, change) => {
      const { synced, milkKey, eggsKey, stored } = await afterRefused({ name: 'Six eggs' }, change)
      synced.retry(milkKey)
      await settled(synced)
      expect(stored().name).toBe('Six eggs')
      expect(synced.status(eggsKey)).toBe('synced')
      expect(synced.conflict(eggsKey)).toBeUndefined()
      expect(synced.failures()).toEqual([])
      expect((await reload(synced)).failures()).toEqual([])
    })

    it('sends the rest of an older batch once someone else chose the newest value', async () => {
      const { synced, milkKey, eggsKey, stored } = await changedElsewhere(tickAndRename, undefined, true, true, {}, (page, key) => page.batch(() => {
        page.update(key, { name: 'Old eggs' })
        page.insert({ ...milk, name: 'Flour' })
      }))
      // They choose it once both batches were refused.
      fake.update(synced.rows.get(eggsKey)!.resource!, JSON.stringify({ ...stored(), name: 'Six eggs' }))
      await synced.refresh()
      synced.retry(milkKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk', 'Flour', 'Six eggs'])
      expect(synced.status(eggsKey)).toBe('synced')
      expect(synced.failures()).toEqual([])
    })

    it('does not write over a later change of someone else after a removal that became a question', async () => {
      let isOnline = true
      const { synced, key } = await withRow({ onlineDetector: { ...online(), isOnline: () => isOnline } })
      const address = synced.rows.get(key)!.resource!
      const elsewhere = (values: Partial<Todo>) => fake.update(address, JSON.stringify({ ...JSON.parse(fake.resources.get(address)!.body), ...values }))
      connection = body => body.includes('Old milk') ? 'refuse' : undefined
      isOnline = false
      synced.update(key, { name: 'Old milk' })
      await pause(50)
      synced.remove(key)
      await pause(50)
      elsewhere({ endTime: '2026-11-17T12:00:00.000Z' })
      isOnline = true
      synced.retryNow()
      await until(() => synced.conflict(key)?.kind === 'delete', 'the question')
      synced.dismiss(key)
      await settled(synced)
      isOnline = false
      synced.update(key, { actionStatus: 'CompletedActionStatus' })
      await pause(50)
      elsewhere({ name: 'Goat milk' })
      await synced.refresh()
      isOnline = true
      synced.retryNow()
      await settled(synced)
      expect(saved()).toEqual(['Goat milk'])
    })

    it('leaves what else the older change wanted to the person', async () => {
      const mine = '2026-11-17T11:00:00.000Z', theirs = '2026-11-17T12:00:00.000Z'
      const { synced, milkKey, eggsKey, stored } = await changedElsewhere((page, key) => page.update(key, { name: 'Six eggs' }), { name: 'Six eggs', endTime: theirs }, true, true, undefined,
        (page, key) => page.update(key, { name: 'Old eggs', endTime: mine }))
      expect(synced.conflict(eggsKey)?.mine).toEqual({ name: 'Old eggs', endTime: mine })
      synced.retry(milkKey)
      await settled(synced)
      expect(synced.conflict(eggsKey)?.mine).toEqual({ endTime: mine })
      synced.useMine(eggsKey)
      await settled(synced)
      expect(stored()).toMatchObject({ name: 'Six eggs', endTime: mine })
      expect(synced.status(eggsKey)).toBe('synced')
    })

    it('asks about a removal, and removes the row after all when the person says so', async () => {
      const { synced, milkKey, eggsKey } = await changedElsewhere((page, key) => page.remove(key), { name: 'Duck eggs' }, true)
      synced.retry(milkKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk', 'Duck eggs'])
      expect(synced.conflict(eggsKey)?.kind).toBe('delete')
      synced.useMine(eggsKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk'])
    })

    it('asks about a removal when someone changed what this app does not know', async () => {
      const { synced, milkKey, eggsKey } = await changedElsewhere((page, key) => page.remove(key), { 'https://example.org/shelf': 'top' } as Partial<Todo>, true)
      synced.retry(milkKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk', 'Eggs'])
      expect(synced.conflict(eggsKey)?.kind).toBe('delete')
    })

    it('says so once when an earlier change of the deleted row waits too', async () => {
      const { synced, milkKey, eggsKey } = await changedElsewhere(tick, 'gone', false, true, {}, (page, key) => page.update(key, { name: 'Old eggs' }))
      synced.retry(milkKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk'])
      expect(synced.failures()).toMatchObject([{ key: eggsKey, kind: 'update', status: 404 }])
    })

    it('says so when the row was deleted elsewhere', async () => {
      const { synced, milkKey, eggsKey } = await changedElsewhere(tick, 'gone', true)
      synced.retry(milkKey)
      await settled(synced)
      expect(saved()).toEqual(['Buy oat milk'])
      expect(synced.failures()).toMatchObject([{ key: eggsKey, kind: 'update', status: 404 }])
    })
  })

  // THU-1361
  it.each([['update', false, 'Black tea'], ['update', true, 'Black tea'], ['remove', false, undefined], ['remove', true, undefined]] as const)('sends the newer change of the shared row after a second refusal: %s, after a reload: %s', async (last, reloads, expected) => {
    const { synced, milkKey, eggsKey } = await twoRefusedBatches(last)
    let tries = 0
    connection = body => body.includes('Six eggs') && ++tries > 0 ? 'refuse' : undefined
    synced.retry(eggsKey)
    await until(() => tries > 0, 'the second try')
    await settled(synced)
    expect(synced.failure(eggsKey)).toBeDefined()
    connection = undefined
    synced.retry(milkKey)
    await settled(synced)
    const page = reloads ? await reload(synced) : synced
    await until(() => page.failure(eggsKey) !== undefined, 'the second batch')
    page.retry(eggsKey)
    await settled(page)
    expect(saved()).toEqual([...expected === undefined ? [] : [expected], 'Buy oat milk', 'Six eggs'])
    expect(page.failures()).toEqual([])
  })

  it.each([['dismiss', true, ['Buy oat milk', 'Eggs', 'Green tea']], ['dismiss', false, ['Buy oat milk', 'Eggs', 'Green tea']], ['retry', true, ['Buy oat milk', 'Six eggs']], ['retry', false, ['Buy oat milk', 'Six eggs']]] as const)('does not bring back a batch that another tab decided on: %s, with a channel: %s', async (decision, broadcast, expected) => {
    const { synced, milkKey, eggsKey } = await twoRefusedBatches('remove', { broadcast })
    const other = tab({ broadcast })
    await other.ready
    await until(() => other.failures().length === 2, 'both in the other tab')
    // The answer to the first batch's change of the shared row comes just after the other tab decided on the second.
    let answer = () => undefined as void
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    let waits = false
    const send = fake.fetch
    const fetchHeld: typeof fetch = async (input, init) => {
      const response = await send(input, init)
      if (!waits && String(init?.body ?? '').includes('Green tea')) {
        waits = true
        await held
      }
      return response
    }
    Object.assign(fake, { fetch: fetchHeld })
    synced.retry(milkKey)
    await until(() => waits, 'the write of the shared row')
    if (decision === 'retry') await other.refresh()
    other[decision](eggsKey)
    if (decision === 'retry') await settled(other)
    else if (!broadcast) await pause(200)
    answer()
    await settled(synced)
    other.close()
    const page = await reload(synced)
    await pause(200)
    expect(page.failures()).toEqual([])
    expect(saved()).toEqual(expected)
  })

  it('stores a change back to what an older device copy has', async () => {
    const { synced, key } = await withRow()
    const older = new Map(device.values)
    synced.update(key, { name: 'Buy oat milk' })
    await isSynced(synced, key)
    fake.offline = true
    synced.update(key, { name: 'Buy milk' })
    await pause(60)
    synced.close()
    await pause(30)
    // The page was gone before the device copy had the first change.
    device.values.clear()
    older.forEach((value, name) => device.values.set(name, value))
    fake.offline = false
    const page = tab()
    await page.ready
    await isSynced(page, key)
    expect(saved()).toEqual(['Buy milk'])
    expect(page.rows.get(key)?.data.name).toBe('Buy milk')
  })

  /** A change that lost to someone else's, and a later one that waited already: this page sends it after it, or the next one does. */
  async function questionAndLater(reloads: boolean, refused: boolean) {
    const { synced, key } = await withRow()
    const resource = synced.rows.get(key)!.resource!
    fake.offline = true
    synced.update(key, { name: 'Buy oat milk' })
    synced.update(key, { actionStatus: 'CompletedActionStatus' })
    await pause(60)
    fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body), name: 'Buy rice milk' }))
    let page = synced
    if (reloads) {
      // The later change does not get through before the page closes.
      connection = body => body.includes('Completed') ? 'drop' : undefined
      fake.offline = false
      synced.retryNow()
      await until(() => refusedKeys().length > 0, 'the question on the device')
      await pause(100)
      synced.close()
      await pause(30)
    }
    connection = body => refused && body.includes('Completed') ? 'refuse' : undefined
    fake.offline = false
    if (reloads) page = tab()
    else synced.retryNow()
    await until(() => refused ? page.failure(key) !== undefined : documents().some(([, one]) => one.body.includes('Completed')), 'the later change')
    await settled(page)
    connection = undefined
    return { page, key }
  }

  it.each([false, true])('keeps the question in a later refusal of the row; after a reload: %s', async (reloads) => {
    const { page, key } = await questionAndLater(reloads, true)
    expect(saved()).toEqual(['Buy rice milk'])
    expect(page.failure(key)?.wanted?.data).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
    page.retry(key)
    await settled(page)
    expect(page.rows.get(key)?.data).toMatchObject({ name: 'Buy oat milk', actionStatus: 'CompletedActionStatus' })
    expect(saved()).toEqual(['Buy oat milk'])
    expect(page.failures()).toEqual([])
  })

  it.each([false, true])('keeps the question when a later change of the row is stored; after a reload: %s', async (reloads) => {
    const { page, key } = await questionAndLater(reloads, false)
    expect(page.status(key)).toBe('conflict')
    expect(page.conflict(key)?.mine).toEqual({ name: 'Buy oat milk' })
    page.useMine(key)
    await settled(page)
    expect(saved()).toEqual(['Buy oat milk'])
  })

  const summary = () => documents().map(([, one]) => {
    const { name, actionStatus } = JSON.parse(one.body) as Todo
    return actionStatus === 'CompletedActionStatus' ? `${name}, done` : name
  }).sort()
  const LATER = {
    name: (synced: Synced<Todo>, tea: string) => synced.update(tea, { name: 'Two teas' }),
    other: (synced: Synced<Todo>, tea: string) => synced.update(tea, { actionStatus: 'CompletedActionStatus' }),
    remove: (synced: Synced<Todo>, tea: string) => synced.remove(tea),
  }

  /** A change of the tea, and then a batch of the eggs and the tea that stops at the eggs. `theirs`: someone else changes the tea first. */
  async function olderAndBatch(later: keyof typeof LATER, theirs: boolean, also: Partial<Todo> = {}) {
    const { synced, key: milkKey } = await withRow()
    const added = ['Eggs', 'Tea'].map(name => synced.insert({ ...milk, name }).key)
    await until(() => added.every(key => synced.currentKey(key) !== key), 'the other rows')
    await pause(250)
    const [eggs, tea] = added.map(key => synced.currentKey(key)) as [string, string]
    const { resource } = synced.rows.get(tea)!
    fake.offline = true
    synced.batch(() => {
      synced.update(tea, { name: 'One tea', ...also })
      if (!theirs) synced.update(milkKey, { name: 'Buy oat milk' })
    })
    synced.batch(() => {
      synced.update(eggs, { name: 'Six eggs' })
      LATER[later](synced, tea)
    })
    await pause(60)
    if (theirs) fake.update(resource!, JSON.stringify({ ...JSON.parse(fake.resources.get(resource!)!.body), name: 'Mint tea' }))
    connection = body => (!theirs && body.includes('"One tea"')) || body.includes('"Six eggs"') ? 'refuse' : undefined
    fake.offline = false
    synced.retryNow()
    await until(() => synced.failure(eggs) !== undefined && (theirs ? synced.conflict(tea) : synced.failure(tea)) !== undefined, 'both')
    await settled(synced)
    connection = undefined
    return { synced, eggs, tea }
  }

  describe.each([
    ['name', ['Buy oat milk', 'Six eggs', 'Two teas']],
    ['other', ['Buy oat milk', 'One tea, done', 'Six eggs']],
    ['remove', ['Buy oat milk', 'Six eggs']],
  ] as const)('a row that was refused before the batch too: %s', (later, expected) => {
    it.each([[false, 'the eggs first'], [false, 'the tea first'], [true, 'the eggs first'], [true, 'the tea first']] as const)('after a reload %s, %s', async (reloads, order) => {
      const { synced, eggs, tea } = await olderAndBatch(later, false)
      const page = reloads ? await reload(synced) : synced
      await until(() => page.failures().length === 2, 'both on the page')
      await pause(100)
      for (const key of order === 'the eggs first' ? [eggs, tea] : [tea, eggs]) {
        page.retry(key)
        await settled(page)
      }
      await until(() => summary().length === expected.length && page.failures().length === 0, 'all of it')
      expect(summary()).toEqual(expected)
      expect(page.status(tea)).toBe('synced')
    })
  })

  it('keeps a row that a batch changes twice, when the batch stops before it', async () => {
    const { synced, key: milkKey } = await withRow()
    const added = synced.insert({ ...milk, name: 'Tea' }).key
    await until(() => synced.currentKey(added) !== added, 'the other row')
    await pause(250)
    const tea = synced.currentKey(added)
    connection = body => body.includes('"Buy oat milk"') ? 'refuse' : undefined
    synced.batch(() => {
      synced.update(milkKey, { name: 'Buy oat milk' })
      synced.update(tea, { name: 'Two teas' })
      synced.update(tea, { actionStatus: 'CompletedActionStatus' })
    })
    await until(() => synced.failure(milkKey) !== undefined, 'the refusal')
    await settled(synced)
    expect(synced.failures()).toHaveLength(1)
    connection = undefined
    synced.retry(milkKey)
    await settled(synced)
    expect(summary()).toEqual(['Buy oat milk', 'Two teas, done'])
  })

  it('still knows the older change after it was refused once more', async () => {
    const { synced, eggs, tea } = await olderAndBatch('other', false)
    connection = body => body.includes('"One tea"') ? 'refuse' : undefined
    synced.retry(tea)
    await settled(synced)
    synced.retry(eggs)
    await settled(synced)
    expect(summary()).toEqual(['Buy milk', 'Six eggs', 'Tea, done'])
    expect(synced.failure(tea)?.wanted?.data.name).toBe('One tea')
  })

  it('leaves out a change that was not sent, when the person changed the row after the refusal', async () => {
    const { synced, eggs, tea } = await olderAndBatch('name', false)
    connection = body => body.includes('"Three teas"') ? 'refuse' : undefined
    synced.update(tea, { name: 'Three teas' })
    await settled(synced)
    connection = undefined
    synced.retry(eggs)
    await settled(synced)
    expect(synced.failure(tea)?.wanted?.data.name).toBe('Three teas')
    synced.retry(tea)
    await settled(synced)
    expect(summary()).toContain('Three teas')
  })

  describe.each([
    ['name', { name: 'Two teas' }, 'update', ['Buy milk', 'Mint tea', 'Six eggs'], ['Buy milk', 'Six eggs', 'Two teas']],
    ['other', { name: 'One tea' }, 'update', ['Buy milk', 'Mint tea, done', 'Six eggs'], ['Buy milk', 'One tea, done', 'Six eggs']],
    ['remove', {}, 'delete', ['Buy milk', 'Mint tea', 'Six eggs'], ['Buy milk', 'Six eggs']],
  ] as const)('a row with an older question: %s', (later, mine, kind, before, after) => {
    it.each([false, true])('asks about the newest change, after a reload %s', async (reloads) => {
      const { synced, eggs, tea } = await olderAndBatch(later, true)
      expect(synced.status(tea)).toBe('conflict')
      const page = reloads ? await reload(synced) : synced
      await until(() => page.failure(eggs) !== undefined, 'the refusal on the page')
      await pause(100)
      page.retry(eggs)
      await settled(page)
      expect(summary()).toEqual(before)
      expect(page.status(tea)).toBe('conflict')
      expect(page.conflict(tea)).toMatchObject({ kind, mine })
      page.useMine(tea)
      await settled(page)
      expect(summary()).toEqual(after)
      expect(page.failures()).toEqual([])
    })
  })

  describe('a change that was not sent, and a newer one of its row that waits for the person (THU-1369)', () => {
    /**
     * Two batches that stop at their first change. The first also changes the tea with `older`, the second its name.
     * That name is refused when the second is tried again, or `theirs` is a name that someone else gave the tea.
     */
    async function olderNotSent(older: Partial<Todo>, theirs?: string) {
      const { synced, milkKey, eggsKey, teaKey } = await twoRefusedBatches('update', {}, older)
      if (theirs !== undefined) changedElsewhere(synced.rows.get(teaKey)!.resource!, { name: theirs })
      connection = body => body.includes('"Buy oat milk"') || body.includes('"Black tea"') ? 'refuse' : undefined
      if (theirs === undefined) {
        synced.retry(eggsKey)
        await until(() => synced.failure(teaKey) !== undefined, 'the newer refusal')
      }
      else {
        connection = undefined
        synced.update(teaKey, { name: 'Black tea' })
        await until(() => synced.conflict(teaKey) !== undefined, 'the question')
      }
      await settled(synced)
      connection = undefined
      return { synced, milkKey, eggsKey, teaKey }
    }
    const changedElsewhere = (resource: string, changes: Partial<Todo>) => {
      fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body) as Todo, ...changes }))
    }
    const done = { actionStatus: 'CompletedActionStatus' } as const

    it.each([
      [false, 'the milk first', done], [false, 'the tea first', done], [false, 'both at once', done],
      [true, 'the milk first', done], [true, 'both at once', done],
      [false, 'the milk first', { ...done, name: 'Green tea' }], [false, 'the tea first', { ...done, name: 'Green tea' }],
      [true, 'the tea first', { ...done, name: 'Green tea' }],
    ] as const)('stores both, after a reload %s, %s: %o', async (reloads, order, older) => {
      const { synced, milkKey, teaKey } = await olderNotSent(older)
      const page = reloads ? await reload(synced) : synced
      await until(() => page.failures().length === 2, 'both on the page')
      await pause(100)
      for (const key of order === 'the tea first' ? [teaKey, milkKey] : [milkKey, teaKey]) {
        page.retry(key)
        if (order === 'both at once') continue
        await settled(page)
        // The newer change is still the person's to decide on.
        if (key === milkKey && order === 'the milk first') {
          expect(summary()).toEqual(['Buy oat milk', 'Six eggs', 'Tea, done'])
          expect(page.failure(teaKey)?.wanted?.data.name).toBe('Black tea')
        }
      }
      await settled(page)
      expect(summary()).toEqual(['Black tea, done', 'Buy oat milk', 'Six eggs'])
      expect(page.failures()).toEqual([])
      expect(page.status(teaKey)).toBe('synced')
    })

    it('keeps both when the older one is refused as well', async () => {
      const { synced, milkKey, teaKey } = await olderNotSent(done)
      connection = body => body.includes('"Tea"') ? 'refuse' : undefined
      synced.retry(milkKey)
      await settled(synced)
      expect(synced.failures()).toHaveLength(1)
      expect(synced.failure(teaKey)?.wanted?.data).toMatchObject({ name: 'Black tea', ...done })
      connection = undefined
      synced.retry(teaKey)
      await settled(synced)
      expect(summary()).toEqual(['Black tea, done', 'Buy oat milk', 'Six eggs'])
    })

    it.each([[false], [true]])('does not put an older value back that a newer change stored, after a reload %s', async (reloads) => {
      const { synced, eggs, tea } = await olderAndBatch('name', false, done)
      const page = reloads ? await reload(synced) : synced
      await until(() => page.failures().length === 2, 'both on the page')
      await pause(100)
      page.retry(eggs)
      await settled(page)
      expect(summary()).toEqual(['Buy milk', 'Six eggs', 'Two teas'])
      expect(page.failure(tea)?.wanted?.data).toMatchObject({ name: 'Two teas', ...done })
      const again = reloads ? await reload(page) : page
      await until(() => again.failure(tea) !== undefined, 'the older one on the page')
      await pause(100)
      again.retry(tea)
      await settled(again)
      expect(summary()).toEqual(['Buy oat milk', 'Six eggs', 'Two teas, done'])
      expect(again.failures()).toEqual([])
    })

    it('does not store an older value when a newer change took it back', async () => {
      const { synced, milkKey, eggsKey, teaKey } = await twoRefusedBatches('update', {}, done, { actionStatus: milk.actionStatus })
      synced.retry(eggsKey)
      await settled(synced)
      synced.retry(milkKey)
      await settled(synced)
      expect(summary()).toEqual(['Buy oat milk', 'Six eggs', 'Tea'])
      expect(synced.status(teaKey)).toBe('synced')
    })

    describe('a change made between the two that wait together', () => {
      const later = '2032-01-01T08:00:00.000Z'
      /**
       * Three changes of the tea: its name after a refused change of the milk, `between` after one of the eggs, and its
       * date alone. When the milk is tried again, the first name joins the date that waits, or a question about it.
       */
      async function joined(between: Partial<Todo>, theirs?: string) {
        const { synced, key: milkKey } = await withRow()
        const added = ['Eggs', 'Tea'].map(name => synced.insert({ ...milk, name }).key)
        await until(() => added.every(key => synced.currentKey(key) !== key), 'the rows')
        const [eggsKey, teaKey] = added.map(key => synced.currentKey(key)) as [string, string]
        await settled(synced)
        connection = body => /"(?:Buy oat milk|Six eggs)"|2032/u.test(body) ? 'refuse' : undefined
        synced.batch(() => {
          synced.update(milkKey, { name: 'Buy oat milk' })
          synced.update(teaKey, { name: 'Green tea' })
        })
        await settled(synced)
        synced.batch(() => {
          synced.update(eggsKey, { name: 'Six eggs' })
          synced.update(teaKey, between)
        })
        await settled(synced)
        synced.update(teaKey, { endTime: later })
        await settled(synced)
        expect(synced.failures()).toHaveLength(3)
        connection = body => /"Green tea"|2032/u.test(body) ? 'refuse' : undefined
        if (theirs !== undefined) {
          changedElsewhere(synced.rows.get(teaKey)!.resource!, { name: theirs })
          await synced.refresh()
        }
        synced.retry(milkKey)
        await settled(synced)
        connection = undefined
        return { synced, eggsKey, teaKey }
      }
      const teaNow = () => documents().map(([, one]) => JSON.parse(one.body) as Todo).filter(({ name }) => / tea$/u.test(name))
        .map(({ name, endTime }) => ({ name, endTime }))

      it.each([
        ['the tea first', false, { name: 'Black tea' }], ['the eggs first', false, { name: 'Black tea' }], ['the tea first', true, { name: 'Black tea' }],
        // The date that waits is newer than this one, the name is not.
        ['the tea first', false, { name: 'Black tea', endTime: '2031-01-01T08:00:00.000Z' }],
        ['the eggs first', true, { name: 'Black tea', endTime: '2031-01-01T08:00:00.000Z' }],
      ])('stores each property as last set, %s, after a reload %s: %o', async (order, reloads, between) => {
        const { synced, eggsKey, teaKey } = await joined(between)
        const page = reloads ? await reload(synced) : synced
        await until(() => page.failures().length === 2, 'both on the page')
        await pause(100)
        for (const key of order === 'the tea first' ? [teaKey, eggsKey] : [eggsKey, teaKey]) {
          page.retry(key)
          await settled(page)
        }
        expect(teaNow()).toEqual([{ name: 'Black tea', endTime: later }])
        expect(page.failures()).toEqual([])
        expect(page.conflict(teaKey)).toBeUndefined()
      })

      it('asks with each property as last set', async () => {
        const { synced, eggsKey, teaKey } = await joined({ name: 'Black tea' }, 'Mint tea')
        synced.retry(eggsKey)
        await settled(synced)
        expect(synced.conflict(teaKey)?.mine).toEqual({ name: 'Black tea', endTime: later })
        synced.useMine(teaKey)
        await settled(synced)
        expect(teaNow()).toEqual([{ name: 'Black tea', endTime: later }])
      })
    })

    describe('a removal that was refused', () => {
      const rowsWithTea = async () => {
        const { synced, key: milkKey } = await withRow()
        const added = ['Eggs', 'Tea'].map(name => synced.insert({ ...milk, name }).key)
        await until(() => added.every(key => synced.currentKey(key) !== key), 'the rows')
        await settled(synced)
        const [eggsKey, teaKey] = added.map(key => synced.currentKey(key)) as [string, string]
        const withMilk = () => {
          synced.batch(() => {
            synced.update(milkKey, { name: 'Buy oat milk' })
            synced.remove(teaKey)
          })
        }
        const withEggs = () => {
          synced.batch(() => {
            synced.update(eggsKey, { name: 'Six eggs' })
            synced.update(teaKey, { name: 'Black tea' })
          })
        }
        return { synced, milkKey, eggsKey, teaKey, withMilk, withEggs }
      }
      // A removal has no body.
      const refusesRemovals = (names: RegExp) => (body: string) => body === '' || names.test(body) ? 'refuse' as const : undefined

      it.each([[false], [true]])('leaves a newer change to be made, after a reload %s', async (reloads) => {
        const { synced, milkKey, eggsKey, teaKey, withMilk, withEggs } = await rowsWithTea()
        connection = refusesRemovals(/"(?:Buy oat milk|Six eggs)"/u)
        withMilk()
        await settled(synced)
        withEggs()
        await settled(synced)
        connection = refusesRemovals(/^$/u)
        synced.retry(milkKey)
        await settled(synced)
        expect(synced.failure(teaKey)?.kind).toBe('delete')
        const page = reloads ? await reload(synced) : synced
        await until(() => page.failures().length === 2, 'both on the page')
        await pause(100)
        connection = undefined
        page.retry(eggsKey)
        await settled(page)
        expect(summary()).toEqual(['Black tea', 'Buy oat milk', 'Six eggs'])
      })

      it('is not replaced by an older change, next to one that waited already', async () => {
        const { synced, milkKey, eggsKey, teaKey, withMilk, withEggs } = await rowsWithTea()
        fake.offline = true
        synced.update(teaKey, { name: 'Green tea' })
        await pause(5)
        withEggs()
        await pause(5)
        withMilk()
        await pause(100)
        connection = refusesRemovals(/"(?:Buy oat milk|Six eggs)"| tea"/u)
        fake.offline = false
        synced.retryNow()
        await until(() => synced.failures().length === 3, 'the refusals')
        await settled(synced)
        connection = refusesRemovals(/ tea"/u)
        synced.retry(milkKey)
        await settled(synced)
        synced.retry(eggsKey)
        await settled(synced)
        expect(synced.failure(teaKey)?.kind).toBe('delete')
        connection = undefined
        synced.retry(teaKey)
        await settled(synced)
        expect(summary()).toEqual(['Buy oat milk', 'Six eggs'])
        expect(synced.failures()).toEqual([])
      })
    })

    it('stores the older one next to a question about the newer one', async () => {
      const { synced, milkKey, teaKey } = await olderNotSent(done, 'Mint tea')
      synced.retry(milkKey)
      await settled(synced)
      expect(summary()).toEqual(['Buy oat milk', 'Eggs', 'Mint tea, done'])
      expect(synced.conflict(teaKey)?.mine).toEqual({ name: 'Black tea' })
      synced.useMine(teaKey)
      await settled(synced)
      expect(summary()).toEqual(['Black tea, done', 'Buy oat milk', 'Eggs'])
    })

    it('asks about both when someone else changed what the older one sets', async () => {
      const { synced, milkKey, teaKey } = await olderNotSent({ endTime: '2027-01-01T08:00:00.000Z' })
      changedElsewhere(synced.rows.get(teaKey)!.resource!, { endTime: '2028-01-01T08:00:00.000Z' })
      await synced.refresh()
      synced.retry(milkKey)
      await settled(synced)
      expect(synced.conflict(teaKey)).toMatchObject({ kind: 'update', mine: { name: 'Black tea', endTime: '2027-01-01T08:00:00.000Z' } })
      synced.useMine(teaKey)
      await settled(synced)
      expect(synced.rows.get(teaKey)?.data).toMatchObject({ name: 'Black tea', endTime: '2027-01-01T08:00:00.000Z' })
    })
  })

  describe('several changes of one row that were not sent (THU-1422)', () => {
    it('gives each property the time of the change that set it', async () => {
      const endTime = '2032-01-01T08:00:00.000Z'
      const { synced, key: milkKey } = await withRow()
      const added = ['Eggs', 'Tea'].map(name => synced.insert({ ...milk, name }).key)
      await until(() => added.every(key => synced.currentKey(key) !== key), 'the other rows')
      await settled(synced)
      const [eggsKey, teaKey] = added.map(key => synced.currentKey(key)) as [string, string]
      fake.offline = true
      const changes: [string, string, Partial<Todo>][] = [[milkKey, 'Buy oat milk', { name: 'Green tea' }], [eggsKey, 'Six eggs', { name: 'Black tea' }], [milkKey, 'Buy goat milk', { endTime }]]
      for (const [key, name, tea] of changes) {
        synced.batch(() => {
          synced.update(key, { name })
          synced.update(teaKey, tea)
        })
        await pause(20)
      }
      connection = body => /"(?:Buy (?:oat|goat) milk|Six eggs)"/u.test(body) ? 'refuse' : undefined
      fake.offline = false
      synced.retryNow()
      await settled(synced)
      // The milk has both its changes of the tea now: the green one, older than the black, and the time, newer.
      expect(synced.failure(milkKey)?.notSent).toHaveLength(2)
      connection = undefined
      for (const key of [milkKey, eggsKey]) {
        synced.retry(key)
        await settled(synced)
      }
      expect(synced.rows.get(teaKey)?.data).toMatchObject({ name: 'Black tea', endTime })
      expect(synced.failures()).toEqual([])
    })

    it('does not put an older value back when someone else set the newer one too', async () => {
      const { synced, eggs, tea } = await olderAndBatch('name', false, { actionStatus: 'CompletedActionStatus' })
      const resource = synced.rows.get(tea)!.resource!
      fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body) as Todo, name: 'Two teas' }))
      await synced.refresh()
      for (const key of [eggs, tea]) {
        synced.retry(key)
        await settled(synced)
      }
      expect(summary()).toEqual(['Buy oat milk', 'Six eggs', 'Two teas, done'])
      expect(synced.failures()).toEqual([])
    })
  })

  it('keeps the changes that were not sent when a later batch is refused while a row waits for them', async () => {
    const { synced, key: milkKey } = await withRow()
    const added = ['Eggs', 'Tea', 'Salt'].map(name => synced.insert({ ...milk, name }).key)
    await until(() => added.every(key => synced.currentKey(key) !== key), 'the other rows')
    await pause(250)
    const [eggs, tea, salt] = added.map(key => synced.currentKey(key)) as [string, string, string]
    fake.offline = true
    synced.batch(() => {
      synced.update(tea, { name: 'One tea' })
      synced.update(milkKey, { name: 'Buy oat milk' })
      synced.update(salt, { name: 'Sea salt' })
    })
    synced.batch(() => {
      synced.update(tea, { name: 'Two teas' })
      synced.update(eggs, { name: 'Six eggs' })
    })
    synced.update(milkKey, { actionStatus: 'CompletedActionStatus' })
    await pause(60)
    connection = body => body.includes('"One tea"') || body.includes('"Six eggs"') ? 'refuse' : undefined
    fake.offline = false
    synced.retryNow()
    await until(() => synced.failure(eggs) !== undefined, 'the refusal')
    await until(() => summary().includes('Sea salt'), 'what was not sent')
    await settled(synced)
    expect(synced.failures().map(({ key }) => key)).toEqual([eggs])
    connection = undefined
    synced.retry(eggs)
    await settled(synced)
    expect(summary()).toEqual(['Buy oat milk, done', 'Sea salt', 'Six eggs', 'Two teas'])
  })

  describe('several refusals of one row (THU-1422)', () => {
    const done = { actionStatus: 'CompletedActionStatus' } as const

    it.each([[false, false], [true, false], [true, true]])('still tells of a row of a batch that was deleted elsewhere once the rest is stored, the other row deleted too: %s, and read since: %s', async (isBoth, isRead) => {
      const { synced, key: milkKey } = await withRow()
      const eggs = synced.insert({ ...milk, name: 'Eggs' })
      await isSynced(synced, eggs.key)
      await settled(synced)
      const eggsKey = synced.currentKey(eggs.key)
      fake.offline = true
      synced.batch(() => {
        synced.update(milkKey, { name: 'Buy oat milk' })
        synced.update(eggsKey, { name: 'Six eggs' })
      })
      await pause(30)
      for (const key of isBoth ? [milkKey, eggsKey] : [milkKey]) fake.resources.delete(synced.rows.get(key)!.resource!)
      fake.offline = false
      synced.retryNow()
      await failed(synced, milkKey)
      await settled(synced)
      expect(synced.failure(milkKey)?.notSent).toHaveLength(1)
      if (isRead) await synced.refresh()
      for (let i = 0; i < 2; i++) {
        synced.retry(milkKey)
        await settled(synced)
        expect(summary()).toEqual(isBoth ? [] : ['Six eggs'])
        expect(synced.failure(milkKey)).toMatchObject({ kind: 'update', status: 404, wanted: { data: { name: 'Buy oat milk' } } })
        expect(synced.failure(milkKey)?.notSent).toBeUndefined()
        expect(synced.failures()).toHaveLength(isBoth ? 2 : 1)
        if (isBoth) expect(synced.failure(eggsKey)).toMatchObject({ kind: 'update', status: 404, wanted: { key: eggsKey, data: { name: 'Six eggs' } } })
      }
    })

    it('says that a row was deleted elsewhere when someone changed the same property before that', async () => {
      const { synced, key } = await withRow()
      const resource = synced.rows.get(key)!.resource!
      connection = body => body.includes('"Buy oat milk"') ? 'drop' : undefined
      synced.update(key, { name: 'Buy oat milk' })
      await pause(50)
      fake.update(resource, JSON.stringify({ ...JSON.parse(fake.resources.get(resource)!.body) as Todo, name: 'Buy goat milk' }))
      await synced.refresh()
      await pause(300)
      synced.close()
      fake.resources.delete(resource)
      connection = undefined
      const page = tab()
      await until(() => page.failures().length > 0, 'the refusal')
      expect(page.failures()).toMatchObject([{ kind: 'update', status: 404, wanted: { data: { name: 'Buy oat milk' } } }])
    })

    describe('with a second row', () => {
      /** Two stored rows. The changes of `change` are made offline and then sent, while the milk can't be renamed. */
      const refusedMilk = async (change: (synced: Synced<Todo>, milkKey: string, eggsKey: string) => Promise<void> | void, options: SyncOptions<Todo> = {}) => {
        const { synced, key: milkKey } = await withRow(options)
        const eggs = synced.insert({ ...milk, name: 'Eggs' })
        await isSynced(synced, eggs.key)
        await settled(synced)
        const eggsKey = synced.currentKey(eggs.key)
        connection = body => body.includes('"Buy oat milk') ? 'refuse' : undefined
        fake.offline = true
        await change(synced, milkKey, eggsKey)
        await pause(30)
        fake.offline = false
        synced.retryNow()
        await settled(synced)
        connection = undefined
        return { synced, milkKey, eggsKey, eggsAddress: synced.rows.get(eggsKey)?.resource }
      }
      const both = (synced: Synced<Todo>, milkKey: string, eggsKey: string, data: Partial<Todo>, name = 'Buy oat milk') => synced.batch(() => {
        synced.update(milkKey, { name })
        synced.update(eggsKey, data)
      })

      it('still tells of a row deleted elsewhere that was changed twice', async () => {
        const { synced, milkKey, eggsKey } = await refusedMilk(async (tab, first, second) => {
          tab.update(second, done)
          await pause(30)
          tab.batch(() => {
            tab.update(second, { name: 'Six eggs' })
            tab.update(first, { endTime: '2026-11-17T18:00:00.000Z' })
          })
          await pause(30)
          fake.resources.delete(tab.rows.get(second)!.resource!)
        })
        expect(synced.failure(eggsKey)).toMatchObject({ status: 404, detail: 'This was deleted elsewhere.' })
        synced.retry(eggsKey)
        await settled(synced)
        expect(synced.rows.get(milkKey)?.data).toMatchObject({ endTime: '2026-11-17T18:00:00.000Z' })
        expect(synced.failures()).toMatchObject([{ key: eggsKey, status: 404, detail: 'This was deleted elsewhere.' }])
      })

      it.each(['before the refusal', 'after it'])('says nothing of a row that the person removed themselves %s', async (when) => {
        const { synced, milkKey, eggsKey } = await refusedMilk(async (tab, first, second) => {
          both(tab, first, second, { name: 'Six eggs' })
          await pause(30)
          if (when === 'before the refusal') tab.remove(second)
        })
        if (when === 'after it') synced.remove(eggsKey)
        await settled(synced)
        expect(synced.failure(milkKey)?.notSent).toBeUndefined()
        synced.retry(milkKey)
        await settled(synced)
        expect(summary()).toEqual(['Buy oat milk'])
        expect(synced.failures()).toEqual([])
      })

      it('asks about a removal that was not sent, also when an earlier change of the row is stored', async () => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          both(tab, first, second, { endTime: '2026-11-17T18:00:00.000Z' })
          await pause(30)
          tab.batch(() => {
            tab.update(first, { name: 'Buy oat milk now' })
            tab.remove(second)
          })
        })
        fake.update(eggsAddress!, JSON.stringify({ ...JSON.parse(fake.resources.get(eggsAddress!)!.body) as Todo, name: 'Brown eggs' }))
        const page = await reload(synced)
        await page.refresh()
        for (const { key } of page.failures()) page.retry(key)
        await settled(page)
        expect(page.rows.get(milkKey)?.data.name).toBe('Buy oat milk now')
        expect(page.failures()).toEqual([])
        expect(page.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
      })

      const changeEggs = (address: string, change: Partial<Todo>) =>
        fake.update(address, JSON.stringify({ ...JSON.parse(fake.resources.get(address)!.body) as Todo, ...change }))

      it.each(['nothing', 'another row'])('still asks about a removal when an earlier change of the row is refused, sent with %s after it (HYP-468)', async (after) => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          tab.batch(() => {
            tab.update(first, { name: 'Buy oat milk' })
            tab.update(second, { name: 'Six eggs' })
            if (after === 'another row') tab.insert({ ...milk, name: 'Bread' })
          })
          await pause(30)
          tab.batch(() => {
            tab.update(first, { endTime: '2026-11-17T18:00:00.000Z' })
            tab.remove(second)
          })
        })
        changeEggs(eggsAddress!, { endTime: '2026-11-17T19:00:00.000Z' })
        await synced.refresh()
        connection = body => body.includes('"Six eggs"') ? 'refuse' : undefined
        synced.retry(milkKey)
        await settled(synced)
        expect(synced.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        expect(synced.status(eggsKey)).toBe('conflict')
        expect(synced.failures()).toEqual([])
        expect(summary()).toEqual([...after === 'another row' ? ['Bread'] : [], expect.stringContaining('Buy oat milk'), expect.stringContaining('Eggs')])
        const page = await reload(synced)
        expect(page.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        page.useMine(eggsKey)
        await settled(page)
        expect(names(page)).not.toContain('Eggs')
        expect(fake.resources.has(eggsAddress!)).toBe(false)
      })

      it('takes back the question about a removal when someone else deletes the row (HYP-468)', async () => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          tab.update(first, { name: 'Buy oat milk' })
          await pause(30)
          tab.batch(() => {
            tab.update(first, { endTime: '2026-11-17T18:00:00.000Z' })
            tab.remove(second)
          })
        })
        changeEggs(eggsAddress!, { endTime: '2026-11-17T19:00:00.000Z' })
        allow()
        synced.retry(milkKey)
        await settled(synced)
        expect(synced.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        fake.resources.delete(eggsAddress!)
        await synced.refresh()
        await until(() => synced.conflict(eggsKey) === undefined, 'the question to go')
        expect(synced.failures()).toEqual([])
        const page = await reload(synced)
        expect(page.conflict(eggsKey)).toBeUndefined()
      })

      it('forgets a change of a removed row that was not sent after another refusal (HYP-468)', async () => {
        const { synced, key: milkKey } = await withRow()
        const eggs = synced.insert({ ...milk, name: 'Eggs' }), bread = synced.insert({ ...milk, name: 'Bread' })
        await isSynced(synced, bread.key)
        await settled(synced)
        const eggsKey = synced.currentKey(eggs.key), breadKey = synced.currentKey(bread.key)
        connection = body => body.includes('oat milk') || body.includes('Rye bread') ? 'refuse' : undefined
        fake.offline = true
        synced.batch(() => {
          synced.update(milkKey, { name: 'Buy oat milk' })
          synced.update(eggsKey, { endTime: '2026-11-17T18:00:00.000Z' })
        })
        await pause(30)
        synced.batch(() => {
          synced.update(breadKey, { name: 'Rye bread' })
          synced.update(eggsKey, { name: 'Six eggs' })
        })
        await pause(30)
        synced.batch(() => {
          synced.update(milkKey, { endTime: '2026-11-17T18:00:00.000Z' })
          synced.remove(eggsKey)
        })
        await pause(30)
        fake.offline = false
        synced.retryNow()
        await settled(synced)
        connection = undefined
        expect(synced.failure(breadKey)?.notSent).toMatchObject([{ key: eggsKey, kind: 'update' }])
        synced.retry(milkKey)
        await settled(synced)
        expect(saved()).toEqual(['Bread', 'Buy oat milk'])
        // The person removed the eggs after that change, so it is not one that met a row deleted elsewhere.
        synced.retry(breadKey)
        await settled(synced)
        expect(synced.failures()).toEqual([])
        expect(saved()).toEqual(['Buy oat milk', 'Rye bread'])
      })

      it.each(['Nine eggs', 'Six eggs'])('asks before it removes a row that the person changed to %s after the removal (HYP-468)', async (name) => {
        const { synced, key: milkKey } = await withRow()
        const eggs = synced.insert({ ...milk, name: 'Eggs' })
        await isSynced(synced, eggs.key)
        await settled(synced)
        const eggsKey = synced.currentKey(eggs.key)
        connection = body => body === '' || body.includes('Nine eggs') ? 'refuse' : undefined
        fake.offline = true
        synced.update(eggsKey, { name: 'Nine eggs' })
        await pause(30)
        synced.batch(() => {
          synced.remove(milkKey)
          synced.remove(eggsKey)
        })
        await pause(30)
        fake.offline = false
        synced.retryNow()
        await settled(synced)
        expect(synced.failure(milkKey)?.notSent).toMatchObject([{ key: eggsKey, kind: 'delete' }])
        connection = body => body === '' ? 'refuse' : undefined
        synced.update(eggsKey, { name })
        await settled(synced)
        expect(saved()).toEqual(['Buy milk', name])
        connection = undefined
        const page = await reload(synced)
        page.retry(milkKey)
        await settled(page)
        expect(saved()).toEqual([name])
        expect(page.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
      })

      it('keeps the question about a removal while the row does not fit its kind (HYP-468)', async () => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          tab.update(first, { name: 'Buy oat milk' })
          await pause(30)
          tab.batch(() => {
            tab.update(first, { endTime: '2026-11-17T18:00:00.000Z' })
            tab.remove(second)
          })
        })
        changeEggs(eggsAddress!, { endTime: '2026-11-17T19:00:00.000Z' })
        allow()
        synced.retry(milkKey)
        await settled(synced)
        expect(synced.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        const fitting = fake.resources.get(eggsAddress!)!.body
        // Another app leaves out what every to-do has, for a while.
        fake.update(eggsAddress!, JSON.stringify({ ...JSON.parse(fitting) as Todo, name: undefined }))
        await synced.refresh()
        await pause(50)
        expect(synced.rows.has(eggsKey)).toBe(false)
        expect(synced.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        const page = await reload(synced)
        await page.refresh()
        expect(page.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        // Nothing can be removed now, so the question stays.
        page.useMine(eggsKey)
        await settled(page)
        expect(page.conflict(eggsKey)).toMatchObject({ kind: 'delete' })
        fake.update(eggsAddress!, fitting)
        await page.refresh()
        expect(names(page)).toContain('Eggs')
        expect(page.status(eggsKey)).toBe('conflict')
        page.useMine(eggsKey)
        await settled(page)
        expect(fake.resources.has(eggsAddress!)).toBe(false)
      })

      it.each(['nothing', 'another row'])('asks nothing about a removal when an earlier change finds the row deleted, sent with %s after it (HYP-468)', async (after) => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          tab.batch(() => {
            tab.update(first, { name: 'Buy oat milk' })
            tab.update(second, { name: 'Six eggs' })
            if (after === 'another row') tab.insert({ ...milk, name: 'Bread' })
          })
          await pause(30)
          tab.batch(() => {
            tab.update(first, { endTime: '2026-11-17T18:00:00.000Z' })
            tab.remove(second)
          })
        })
        changeEggs(eggsAddress!, { endTime: '2026-11-17T19:00:00.000Z' })
        await synced.refresh()
        fake.resources.delete(eggsAddress!)
        allow()
        synced.retry(milkKey)
        await settled(synced)
        expect(synced.conflict(eggsKey)).toBeUndefined()
        expect(synced.failures()).toEqual([])
        expect(summary()).toEqual([...after === 'another row' ? ['Bread'] : [], expect.stringContaining('Buy oat milk')])
      })

      const gone = (data: Partial<Todo>) => ({ status: 404, detail: 'This was deleted elsewhere.', wanted: { data } })

      it.each<[string, (tab: Synced<Todo>, milkKey: string, eggsKey: string) => Promise<void>]>([
        ['refused before it', async (tab, first, second) => {
          connection = body => body.includes('"Buy oat milk') || body.includes('"Six eggs"') ? 'refuse' : undefined
          tab.update(second, { name: 'Six eggs' })
          await pause(30)
          both(tab, first, second, { endTime: '2026-11-17T18:00:00.000Z' })
        }],
        ['not sent, and older', async (tab, first, second) => {
          connection = body => body.includes('"Buy oat milk') || body.includes('"Bread"') ? 'refuse' : undefined
          both(tab, first, second, { name: 'Six eggs', endTime: '2026-11-17T17:00:00.000Z' })
          await pause(30)
          tab.batch(() => {
            tab.insert({ ...milk, name: 'Bread' })
            tab.update(second, { endTime: '2026-11-17T18:00:00.000Z' })
          })
        }],
      ])('lists a changed row that was deleted elsewhere with what was %s (HYP-468)', async (_what, change) => {
        const { synced, milkKey, eggsKey } = await refusedMilk(change)
        for (const [address, { body }] of documents()) if (body.includes('Eggs')) fake.resources.delete(address)
        const wanted = gone({ name: 'Six eggs', endTime: '2026-11-17T18:00:00.000Z' })
        // The last one first, so that the older one finds the row listed already.
        for (const key of [...synced.failures().map(failure => failure.key).filter(key => key !== eggsKey && key !== milkKey), milkKey]) {
          synced.retry(key)
          await settled(synced)
        }
        expect(synced.failures()).toMatchObject([{ key: eggsKey, ...wanted }])
        const page = await reload(synced)
        await page.refresh()
        page.retry(eggsKey)
        await settled(page)
        expect(page.failures()).toMatchObject([{ key: eggsKey, ...wanted }])
      })

      it('asks only what is left when a newer change of the row is stored before the question is there (HYP-468)', async () => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          connection = body => body.includes('"Six eggs"') || body.includes('"Buy oat milk') ? 'refuse' : undefined
          tab.batch(() => {
            tab.update(second, { name: 'Six eggs', dateCreated: '2026-11-17T15:00:00.000Z' })
            tab.update(first, { dateCreated: '2026-11-17T15:00:00.000Z' })
          })
          await pause(30)
          both(tab, first, second, { name: 'Ten eggs', endTime: '2026-11-17T18:00:00.000Z' })
        })
        changeEggs(eggsAddress!, { endTime: '2026-11-17T20:00:00.000Z' })
        await synced.refresh()
        connection = undefined
        synced.retry(milkKey)
        await settled(synced)
        expect(synced.conflict(eggsKey)?.mine).toEqual({ dateCreated: '2026-11-17T15:00:00.000Z', endTime: '2026-11-17T18:00:00.000Z' })
        synced.useMine(eggsKey)
        await settled(synced)
        expect(JSON.parse(fake.resources.get(eggsAddress!)!.body)).toMatchObject({ name: 'Ten eggs', endTime: '2026-11-17T18:00:00.000Z' })
      })

      it('asks when someone changed the row while Try again waited for its turn (HYP-468)', async () => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          connection = body => body.includes('"Buy oat milk') || body.includes('"Six eggs"') ? 'refuse' : undefined
          tab.update(second, { name: 'Six eggs' })
          await pause(30)
          both(tab, first, second, { endTime: '2026-11-17T18:00:00.000Z' })
        })
        expect(synced.failures()).toHaveLength(2)
        changeEggs(eggsAddress!, { name: 'Brown eggs' })
        let refusals = 1
        connection = body => body.includes('"Brown eggs"') && refusals-- > 0 ? 'refuse' : undefined
        // The eggs are sent with the milk, so the second answer waits. What it met is not on the screen yet.
        synced.retry(milkKey)
        synced.retry(eggsKey)
        await settled(synced)
        await pause(300)
        await settled(synced)
        expect(refusals).toBeLessThan(1)
        expect((JSON.parse(fake.resources.get(eggsAddress!)!.body) as Todo).name).toBe('Brown eggs')
        expect(synced.conflict(eggsKey)).toMatchObject({ kind: 'update', mine: { name: 'Six eggs' } })
      })

      it('does not store an older value when someone else stored the newest one', async () => {
        const { synced, milkKey, eggsKey, eggsAddress } = await refusedMilk(async (tab, first, second) => {
          both(tab, first, second, { name: 'Six eggs' })
          await pause(30)
          both(tab, first, second, { name: 'Ten eggs' }, 'Buy oat milk now')
        }, { onConflict: () => 'mine' })
        fake.update(eggsAddress!, JSON.stringify({ ...JSON.parse(fake.resources.get(eggsAddress!)!.body) as Todo, name: 'Ten eggs' }))
        await synced.refresh()
        synced.retry(milkKey)
        await settled(synced)
        expect(summary()).toEqual(['Buy oat milk now', 'Ten eggs'])
        expect(synced.rows.get(eggsKey)?.data.name).toBe('Ten eggs')
        expect([synced.failures(), synced.conflict(eggsKey)]).toEqual([[], undefined])
      })
    })

    it('stores a change made on a refused new row while an earlier change of it waits', async () => {
      const synced = tab()
      await synced.ready
      fake.offline = true
      const { key } = synced.insert(milk)
      synced.update(key, done)
      await pause(30)
      let change: (() => void) | undefined = () => synced.update(key, { name: 'Buy oat milk' })
      synced.onStatus(() => {
        if (synced.status(key) !== 'failed') return
        change?.()
        change = undefined
      })
      refuse('POST')
      fake.offline = false
      synced.retryNow()
      await until(() => change === undefined, 'the refusal')
      await settled(synced)
      allow()
      synced.failures().forEach(failure => synced.retry(failure.key))
      await settled(synced)
      expect(summary()).toEqual(['Buy oat milk, done'])
    })
  })
})
