import type { StorageAdapter } from '@tanstack/offline-transactions'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClient } from '../src/index.js'
import { todoShape } from './generated/todo-1.0.0.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { openSync } from '../src/sync.js'
import type { Synced } from '../src/sync.js'
import { BASE, FakeHypersona, PERSONA, SHAPE } from './fake-hypersona.js'
import { webLocks } from './web-locks.js'

// Runs against test/fake-hypersona.ts: a fixture without authentication or grants, so no evidence about those.

const OTHER = 'persona-2'

class MemoryStore implements StorageAdapter {
  readonly values = new Map<string, string>()
  get = async (key: string) => this.values.get(key) ?? null
  set = async (key: string, value: string) => void this.values.set(key, value)
  delete = async (key: string) => void this.values.delete(key)
  keys = async () => [...this.values.keys()]
  clear = async () => this.values.clear()
}

/** The storage of another persona on the same server: a fixture of its own, whose addresses name that persona. */
function asOther(fake: FakeHypersona): typeof fetch {
  const there = (value: string) => value.replaceAll(OTHER, PERSONA)
  const back = (value: string) => value.replaceAll(PERSONA, OTHER)
  return async (input, init) => {
    const body = typeof init?.body === 'string' ? there(init.body) : init?.body
    const headers = new Headers([...new Headers(init?.headers)].map(([name, value]): [string, string] => [name, there(value)]))
    const answer = await fake.fetch(there(input instanceof Request ? input.url : String(input)), { ...init, headers, body })
    const told = new Headers([...answer.headers].map(([name, value]): [string, string] => [name, back(value)]))
    const text = new TransformStream<string, string>({ transform: (chunk, out) => out.enqueue(back(chunk)) })
    const stream = answer.body?.pipeThrough(new TextDecoderStream()).pipeThrough(text).pipeThrough(new TextEncoderStream()) ?? null
    return new Response(stream, { status: answer.status, headers: told })
  }
}

const until = (check: () => boolean) => expect.poll(check, { timeout: 5_000, interval: 10 }).toBe(true)
const names = (synced: Synced<Todo>) => [...synced.rows.values()].map(({ data }) => data.name).sort()

const todo = (name: string): Todo => ({ name, actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' })

const todoIn = (fake: FakeHypersona, name: string) => {
  const folder = fake.homes.get(SHAPE)!
  const made = fake.add({ kind: 'data', parent: folder, body: JSON.stringify({ '@context': `${BASE}/shapes/todo/1.0.0/Todo.context.jsonld`, '@id': '', '@type': 'Todo', name, 'actionStatus': 'PotentialActionStatus', 'dateCreated': '2026-11-17T16:00:00.000Z' }), mediaType: 'application/ld+json', conformsTo: [SHAPE] })
  fake.emit('Create', made, folder)
}

describe('two personas of one app in one page, on one device store (THU-1259)', () => {
  let first: FakeHypersona
  let second: FakeHypersona
  let one: Synced<Todo>
  let two: Synced<Todo>

  beforeEach(() => {
    webLocks()
    ;[first, second] = [0, 1].map(() => {
      const fake = new FakeHypersona({ homes: true, notifications: true })
      fake.homes.set(SHAPE, fake.folder('To-dos'))
      return fake
    }) as [FakeHypersona, FakeHypersona]
    const kept = { store: new MemoryStore(), outbox: new MemoryStore(), refreshEvery: 60 }
    one = openSync(createClient({ storage: `${BASE}/p/${PERSONA}/storage`, fetch: first.fetch }), todoShape, kept)
    two = openSync(createClient({ storage: `${BASE}/p/${OTHER}/storage`, fetch: asOther(second) }), todoShape, kept)
  })
  afterEach(() => {
    one.close()
    two.close()
    delete (navigator as { locks?: unknown }).locks
  })

  it('keeps the to-dos of each apart, also when both have documents at the same place', async () => {
    todoIn(first, 'Buy milk')
    todoIn(second, 'Send the report')
    await until(() => names(one).length === 1 && names(two).length === 1)
    expect([names(one), names(two)]).toEqual([['Buy milk'], ['Send the report']])

    one.insert(todo('Call Emma'))
    two.insert(todo('Plan the week'))
    await until(() => one.pending() === 0 && two.pending() === 0)
    expect(first.requests.filter(({ method, body }) => method === 'POST' && body?.includes('Plan the week'))).toEqual([])
    expect(second.requests.filter(({ method, body }) => method === 'POST' && body?.includes('Call Emma'))).toEqual([])
    expect([names(one), names(two)]).toEqual([['Buy milk', 'Call Emma'], ['Plan the week', 'Send the report']])
  })

  it('hears of changes made elsewhere in both, over the one stream a page holds and by checking', async () => {
    await until(() => one.live || two.live)
    todoIn(first, 'Buy milk')
    todoIn(second, 'Send the report')
    await until(() => names(one).length === 1 && names(two).length === 1)
    expect([one.live, two.live].filter(Boolean)).toHaveLength(1)
    expect(first.open + second.open).toBe(1)
  })
})
