import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StorageAdapter } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import { liveName, syncName } from '../src/earlier-versions.js'
import type { FileKind } from '../src/files.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { slashForm } from '../src/shape-iri.js'
import { openFileSync, openSync } from '../src/sync.js'
import type { Synced } from '../src/sync.js'
import { BASE, FakeHypersona, NOTIFICATIONS, PERSONA, SHAPE } from './fake-hypersona.js'
import { webLocks } from './web-locks.js'

// Runs against test/fake-hypersona.ts: a fixture without authentication or grants, so no evidence about those.

const DOCUMENT = `${BASE}/shapes/docs/1.1.0#Document`
const NOTE = `${BASE}/shapes/notes/1.0.0#Note`
const file = (iri: string, name: string): FileKind<{ title?: string }> =>
  ({ iri, name, mediaType: 'text/markdown', details: { title: { iri: 'http://purl.org/dc/terms/title', kind: 'string', required: false } } })
const HOUR = 60 * 60_000
const KEPT = `hypersona ${JSON.stringify([BASE, PERSONA])} live`

class MemoryStore implements StorageAdapter {
  readonly values = new Map<string, string>()
  get = async (key: string) => this.values.get(key) ?? null
  set = async (key: string, value: string) => void this.values.set(key, value)
  delete = async (key: string) => void this.values.delete(key)
  keys = async () => [...this.values.keys()]
  clear = async () => this.values.clear()
}

interface Device {
  client: Client
  store: MemoryStore
  outbox: MemoryStore
}

let fake: FakeHypersona
let todos: string
let documents: string
let notes: string
const open: { close: () => void }[] = []

function serve(options: ConstructorParameters<typeof FakeHypersona>[0] = {}) {
  fake = new FakeHypersona({ homes: true, notifications: true, ...options })
  todos = fake.folder('To-dos')
  documents = fake.folder('Documents')
  notes = fake.folder('Notes')
  fake.homes.set(SHAPE, todos)
  fake.homes.set(DOCUMENT, documents)
  fake.homes.set(NOTE, notes)
}

const newDevice = (): Device => ({ client: createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }), store: new MemoryStore(), outbox: new MemoryStore() })

function kinds({ client, store, outbox }: Device) {
  const options = { store, outbox, refreshEvery: 0 }
  const all = [
    openSync(client, todoShape, options),
    openFileSync(client, file(DOCUMENT, 'Document'), options),
    openFileSync(client, file(NOTE, 'Note'), options),
  ] as const
  open.push(...all)
  return all
}

const live = (syncs: readonly Pick<Synced<never>, 'live'>[]) => syncs.every(synced => synced.live)
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = (check: () => boolean) => expect.poll(check, { timeout: 5_000, interval: 10 }).toBe(true)
const subscribes = () => fake.requests.filter(({ method, url }) => method === 'POST' && url === NOTIFICATIONS).map(({ body }) => (JSON.parse(body!) as { topic: string[] }).topic)
const addTodo = (name: string) => fake.add({ kind: 'data', parent: todos, body: JSON.stringify({ '@context': `${BASE}/shapes/todo/1.0.0/Todo.context.jsonld`, '@id': '', '@type': 'Todo', name, 'actionStatus': 'PotentialActionStatus', 'dateCreated': '2026-11-17T16:00:00.000Z' }), mediaType: 'application/ld+json', conformsTo: [SHAPE] })

beforeEach(() => {
  webLocks()
  serve()
})
afterEach(() => {
  open.splice(0).forEach(synced => synced.close())
  delete (navigator as { locks?: unknown }).locks
  vi.useRealTimers()
})

describe('one event stream for every kind of an app (THU-1325)', () => {
  it('makes one subscription and opens one stream, and every kind is live', async () => {
    const all = kinds(newDevice())
    await until(() => live(all))
    await wait(150)
    expect(subscribes()).toEqual([[fake.root]])
    expect(fake.open).toBe(1)
  })

  it('keeps two devices live when a subscription for each kind would fill the server\'s places', async () => {
    fake.maxSubscriptions = 2
    const one = kinds(newDevice())
    await until(() => live(one))
    // The lock is one browser's: the other device has its own.
    webLocks()
    const two = kinds(newDevice())
    await until(() => live(two))
    await wait(1_200)
    expect(live([...one, ...two])).toBe(true)
    expect(fake.subscriptionsMade).toBe(2)

    fake.emit('Create', addTodo('Buy milk'), todos)
    await until(() => [one[0], two[0]].every(synced => [...synced.rows.values()].some(row => row.data.name === 'Buy milk')))
  })

  it('goes on while one kind is open, and ends with the last', async () => {
    const [first, second, third] = kinds(newDevice())
    await until(() => live([first, second, third]))
    first.close()
    second.close()
    await wait(50)
    expect([first.live, third.live]).toEqual([false, true])
    expect(fake.open).toBe(1)
    third.close()
    await until(() => fake.open === 0)
    expect(fake.subscriptions.size).toBe(1)
  })

  it('hears again, on the same subscription, when a kind opens after the last closed', async () => {
    const device = newDevice()
    const first = kinds(device)
    await until(() => live(first))
    first.forEach(synced => synced.close())
    const again = kinds(device)
    await until(() => live(again) && fake.open === 1)
    expect(subscribes()).toHaveLength(1)
  })

  it('keeps the subscription until the last kind disconnects', async () => {
    const device = newDevice()
    const [first, second, third] = kinds(device)
    await until(() => live([first, second, third]))
    await first.disconnect()
    expect(fake.subscriptions.size).toBe(1)
    expect(second.live).toBe(true)
    await Promise.all([second.disconnect(), third.disconnect()])
    expect(fake.subscriptions.size).toBe(0)
    expect(device.store.values.has(KEPT)).toBe(false)
  })

  it('goes on with one of the subscriptions an earlier version kept for each kind, and removes the others', async () => {
    const device = newDevice()
    const expires = new Date(Date.now() + HOUR).toISOString()
    const [first, second] = await Promise.all([[SHAPE, 'Todos'], [DOCUMENT, 'Documents']].map(async ([iri, title]) => {
      const url = fake.subscribed([fake.root], expires)
      const key = liveName(syncName([BASE, PERSONA, slashForm(iri!), title!]))
      await device.store.set(key, JSON.stringify({ url, topic: [fake.root], expires, home: fake.root }))
      return { url, key }
    }))
    const other = fake.subscribed([fake.root], expires)
    const all = kinds(device)
    await until(() => live(all) && fake.subscriptions.size === 2)
    expect(subscribes()).toHaveLength(0)
    expect(fake.subscriptions.has(other)).toBe(true)
    expect([first!, second!].filter(({ url }) => fake.subscriptions.has(url))).toHaveLength(1)
    expect([first!, second!].some(({ key }) => device.store.values.has(key))).toBe(false)
  })

  it('reads a change at once for its own kind, and only later for the others', async () => {
    const all = kinds(newDevice())
    await Promise.all(all.map(synced => synced.ready))
    await until(() => live(all))
    await wait(300)
    const reads = (home: string) => fake.requests.filter(({ method, url }) => method === 'GET' && url.split('?')[0] === home).length
    const before = [todos, documents, notes].map(reads)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    fake.emit('Create', addTodo('Buy milk'), todos)
    await vi.advanceTimersByTimeAsync(1_000)
    expect([todos, documents, notes].map(reads).map((now, i) => now - before[i]!)).toEqual([1, 0, 0])
    fake.emit('Create', addTodo('Call the vet'), todos)
    await vi.advanceTimersByTimeAsync(30_000)
    expect([todos, documents, notes].map(reads).map((now, i) => now - before[i]!)).toEqual([2, 1, 1])
  })

  it('has every kind read what no kind of the app claims', async () => {
    const all = kinds(newDevice())
    await Promise.all(all.map(synced => synced.ready))
    await until(() => live(all))
    await wait(300)
    const before = fake.requests.length
    fake.emit('Create', `${fake.root}/elsewhere`, `${fake.root}/other`)
    await until(() => [todos, documents, notes].every(home => fake.requests.slice(before).some(({ url }) => url.split('?')[0] === home)))
  })

  describe('in two tabs of a browser (THU-1329)', () => {
    /** The kinds are open in tabs with a client and an outbox of their own, on one device. */
    const tabs = () => {
      const { store, outbox } = newDevice()
      const tab = () => ({ client: newDevice().client, options: { store, outbox, refreshEvery: 0 } })
      return [tab(), tab()] as const
    }
    const reads = (home: string) => fake.requests.filter(({ method, url }) => method === 'GET' && url.split('?')[0] === home).length

    it('shows a change at once for a kind that only the tab without the stream has open', async () => {
      const [first, second] = tabs()
      const pages = openFileSync(first.client, file(DOCUMENT, 'Document'), first.options)
      open.push(pages)
      await until(() => pages.live)
      const tasks = openSync(second.client, todoShape, second.options)
      open.push(tasks)
      await tasks.ready
      await wait(300)
      expect(tasks.live).toBe(false)

      fake.emit('Create', addTodo('Buy milk'), todos)
      await until(() => [...tasks.rows.values()].some(row => row.data.name === 'Buy milk'))
      expect([fake.open, fake.subscriptions.size]).toEqual([1, 1])
    })

    it('reads once for a kind that both tabs have open, and shows it in both', async () => {
      const [first, second] = tabs()
      const both = [first, second].map(({ client, options }) => openSync(client, todoShape, options))
      open.push(...both)
      await Promise.all(both.map(synced => synced.ready))
      await until(() => both.some(synced => synced.live))
      await wait(300)
      const before = reads(todos)

      fake.emit('Create', addTodo('Buy milk'), todos)
      await until(() => both.every(synced => [...synced.rows.values()].some(row => row.data.name === 'Buy milk')))
      await wait(300)
      expect(reads(todos) - before).toBe(1)
    })

    it('does not read in the other tab what a kind of the first claims', async () => {
      const [first, second] = tabs()
      const tasks = openSync(first.client, todoShape, first.options)
      open.push(tasks)
      await until(() => tasks.live)
      const pages = openFileSync(second.client, file(DOCUMENT, 'Document'), second.options)
      open.push(pages)
      await pages.ready
      await wait(300)
      const before = reads(documents)

      fake.emit('Create', addTodo('Buy milk'), todos)
      await until(() => tasks.rows.size === 1)
      await wait(300)
      expect(reads(documents)).toBe(before)
    })

    it('reads what happened without a stream in the other tab too, once it opens again', async () => {
      const [first, second] = tabs()
      const pages = openFileSync(first.client, file(DOCUMENT, 'Document'), first.options)
      open.push(pages)
      await until(() => pages.live)
      const tasks = openSync(second.client, todoShape, second.options)
      open.push(tasks)
      await tasks.ready
      await wait(300)

      fake.endStreams()
      await until(() => !pages.live)
      addTodo('Buy milk')
      await until(() => [...tasks.rows.values()].some(row => row.data.name === 'Buy milk'))
      expect(tasks.live).toBe(false)
    })

    it('does not read a kind of the other tab when another kind there claims the event', async () => {
      const [first, second] = tabs()
      const other = openFileSync(first.client, file(NOTE, 'Note'), first.options)
      open.push(other)
      await until(() => other.live)
      const tasks = openSync(second.client, todoShape, second.options)
      const pages = openFileSync(second.client, file(DOCUMENT, 'Document'), second.options)
      open.push(tasks, pages)
      await Promise.all([tasks.ready, pages.ready])
      await wait(300)
      const before = reads(documents)

      fake.emit('Create', addTodo('Buy milk'), todos)
      await until(() => tasks.rows.size === 1)
      await wait(300)
      expect(reads(documents)).toBe(before)
    })

    it('stops listening to the other tabs when its last kind closes', async () => {
      const closed: string[] = []
      const really = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'close')!.value as () => void
      const close = vi.spyOn(BroadcastChannel.prototype, 'close').mockImplementation(function (this: BroadcastChannel) {
        closed.push(this.name)
        really.call(this)
      })
      const [first] = tabs()
      const tasks = openSync(first.client, todoShape, first.options)
      const pages = openFileSync(first.client, file(DOCUMENT, 'Document'), first.options)
      await until(() => tasks.live && pages.live)
      const events = () => closed.filter(name => name === `${KEPT} events`).length
      tasks.close()
      expect(events()).toBe(0)
      pages.close()
      expect(events()).toBe(1)
      close.mockRestore()
    })

    it('leaves a hidden tab to read when it shows again', async () => {
      const [first, second] = tabs()
      const pages = openFileSync(first.client, file(DOCUMENT, 'Document'), first.options)
      open.push(pages)
      await until(() => pages.live)
      const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
      vi.stubGlobal('document', page)
      const tasks = openSync(second.client, todoShape, second.options)
      open.push(tasks)
      await tasks.ready
      await wait(300)
      const before = reads(todos)

      page.visibilityState = 'hidden'
      fake.emit('Create', addTodo('Buy milk'), todos)
      await wait(500)
      expect(reads(todos)).toBe(before)
      page.visibilityState = 'visible'
      page.dispatchEvent(new Event('visibilitychange'))
      await until(() => [...tasks.rows.values()].some(row => row.data.name === 'Buy milk'))
    })

    it('tells nothing to a sync that keeps to its own tab', async () => {
      const [first, second] = tabs()
      const pages = openFileSync(first.client, file(DOCUMENT, 'Document'), first.options)
      open.push(pages)
      await until(() => pages.live)
      const tasks = openSync(second.client, todoShape, { ...second.options, broadcast: false })
      open.push(tasks)
      await tasks.ready
      await wait(300)
      const before = reads(todos)

      fake.emit('Create', addTodo('Buy milk'), todos)
      await wait(500)
      expect(reads(todos)).toBe(before)
    })
  })

  it('subscribes to the home of every kind where the server has no type search', async () => {
    serve({ search: false })
    const all = kinds(newDevice())
    await until(() => live(all) && fake.subscriptions.size === 1)
    const topics = () => [...fake.subscriptions.values()].flatMap(({ topic }) => topic)
    await until(() => topics().length === 3)
    expect(new Set(topics())).toEqual(new Set([todos, documents, notes]))
    await until(() => live(all))
    expect(fake.open).toBe(1)
  })

  it('asks once when the server refuses the subscription, not once for each kind', async () => {
    fake.subscribeStatus = 422
    const all = kinds(newDevice())
    await Promise.all(all.map(synced => synced.ready))
    await wait(1_300)
    expect(subscribes()).toHaveLength(1)
    expect(all.some(synced => synced.live)).toBe(false)
  })
})
