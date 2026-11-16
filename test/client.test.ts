import { beforeEach, describe, expect, it } from 'vitest'
import { createClient, ClientViolationError, inParallel, LwsError, ShapeMismatchError } from '../src/index.js'
import type { Collection } from '../src/client.js'
import type { ShapeBinding } from '../src/shape.js'
import type { Todo } from '../src/generated/todo.js'
import { todoShape } from '../src/generated/todo.js'
import { compileValidator } from '../src/validate.js'
import { BASE, FakeHypersona, PERSONA } from './fake-hypersona.js'
import { readFileSync } from 'node:fs'

// Every test here runs against test/fake-hypersona.ts: a fixture with no authentication,
// OAuth, tokens or consent. Nothing below is evidence about real authorization.

const now = '2026-11-08T08:00:00.000Z'
const open: Todo = { name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: now }

let fake: FakeHypersona
let todos: Collection<Todo>

beforeEach(async () => {
  fake = new FakeHypersona()
  todos = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos' })
})

describe('typed Todo collection (fixture server)', () => {
  it('returns a property the binding marks sensitive', async () => {
    const name = todoShape.properties.name
    if (name === undefined) {
      throw new Error('todo fixture has no name property')
    }
    const marked: ShapeBinding<Todo> = {
      ...todoShape,
      properties: {
        ...todoShape.properties,
        name: { iri: name.iri, kind: name.kind, required: name.required, sensitive: true },
      },
    }
    const collection = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(marked, { container: 'Todos' })
    const created = await collection.create(open)
    expect((await collection.read(created.resource)).data.name).toBe('Water the plants')
    expect((await collection.list())[0]?.data.name).toBe('Water the plants')
  })

  it('creates, lists and reads a todo, keeping endTime optional', async () => {
    const created = await todos.create(open)
    const [listed] = await todos.list()
    expect(listed?.data).toEqual(open)
    expect(listed?.data).not.toHaveProperty('endTime')
    expect((await todos.read(created.resource)).data).toEqual(open)
  })

  it('updates through the returned etag and reads the change back', async () => {
    const created = await todos.create(open)
    const done: Todo = { ...open, actionStatus: 'CompletedActionStatus', endTime: now }
    const updated = await todos.update(created, done)
    expect(updated.etag).not.toBe(created.etag)
    expect((await todos.read(created.resource)).data).toEqual(done)
  })

  it('refuses a stale etag with the server problem', async () => {
    const created = await todos.create(open)
    await todos.update(created, { ...open, name: 'Changed' })
    await expect(todos.update(created, open)).rejects.toMatchObject({ status: 412 })
  })

  it('removes a todo', async () => {
    const created = await todos.create(open)
    await todos.remove(created)
    expect(await todos.list()).toEqual([])
  })

  it('lists through a container listing when the server has no search service', async () => {
    const plain = new FakeHypersona({ search: false })
    const collection = await createClient({ base: BASE, persona: PERSONA, fetch: plain.fetch }).shape(todoShape, { container: 'Todos' })
    await collection.create(open)
    expect((await collection.list()).map(e => e.data)).toEqual([open])
  })

  it('creates the container when the shape is opened, then writes the document into it', async () => {
    const containerPosts = () => fake.requests.filter(request => request.method === 'POST' && (request.headers.get('Link') ?? '').includes('lws#Container'))
    expect(containerPosts()).toHaveLength(1)
    expect(containerPosts()[0]?.url).toBe(fake.root)
    expect(fake.members(fake.root)).toEqual([todos.container])
    await todos.create(open)
    expect(containerPosts()).toHaveLength(1)
    expect(fake.members(todos.container)).toHaveLength(1)
  })

  it('stores nothing when the server refuses the container', async () => {
    const refused = new FakeHypersona()
    refused.containerStatus = 403
    await expect(createClient({ base: BASE, persona: PERSONA, fetch: refused.fetch }).shape(todoShape))
      .rejects.toMatchObject({ name: 'LwsError', status: 403 })
    expect([...refused.resources.values()].some(resource => resource.kind === 'data')).toBe(false)
    expect(refused.members(refused.root)).toEqual([])
  })

  it('reuses the titled container instead of creating another', async () => {
    const again = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos' })
    expect(again.container).toBe(todos.container)
  })

  it('keeps the raw document and the metadata inspectable', async () => {
    const created = await todos.create(open)
    const read = await todos.read(created.resource)
    expect(JSON.parse(read.raw.text)).toMatchObject({ '@type': 'Todo', 'actionStatus': 'PotentialActionStatus', 'name': 'Water the plants' })
    expect(read.raw.mediaType).toContain('json')
    const metadata = await todos.metadata(created.resource)
    expect(metadata.iri).toBe(`${created.resource}/meta`)
  })

  it('maps a status outside the enumeration to a named failure', async () => {
    const created = await todos.create(open)
    fake.update(created.resource, JSON.stringify({ ...JSON.parse(created.raw.text), actionStatus: 'ActiveActionStatus' }))
    await expect(todos.read(created.resource)).rejects.toMatchObject({ code: 'outside-enumeration' })
    await expect(todos.read(created.resource)).rejects.toBeInstanceOf(ShapeMismatchError)
  })

  it('lists a stored todo outside the enumeration as an error instead of dropping it', async () => {
    const created = await todos.create(open)
    fake.update(created.resource, JSON.stringify({ ...JSON.parse(created.raw.text), actionStatus: 'ActiveActionStatus' }))
    await expect(todos.list()).rejects.toMatchObject({ name: 'ShapeMismatchError', code: 'outside-enumeration' })
  })

  it('lists a stored todo missing a required value as an error', async () => {
    const created = await todos.create(open)
    const { name: _name, ...incomplete } = JSON.parse(created.raw.text) as Record<string, unknown>
    fake.update(created.resource, JSON.stringify(incomplete))
    await expect(todos.list()).rejects.toMatchObject({ code: 'missing-required' })
  })

  it('still skips members that are not this shape at all', async () => {
    await todos.create(open)
    fake.add({ kind: 'data', parent: todos.container, body: '<urn:x> <https://schema.org/name> "other" .', mediaType: 'text/turtle', conformsTo: ['https://hypersona.org/shapehub/todo/1.0.0#Todo'] })
    expect((await todos.list()).map(e => e.data)).toEqual([open])
  })

  it('names a missing shape version instead of guessing', async () => {
    const newer = { ...todoShape, package: { slug: 'todo', version: '9.9.9' } }
    await expect(createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(newer)).rejects.toThrow(/todo 9\.9\.9/)
  })
})

describe('several containers of one shape (fixture server)', () => {
  it('lists titled containers, creates one, and keeps each collection to its own container', async () => {
    const client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const groceries = await client.createContainer(todos.container, 'Groceries')
    const home = await client.createContainer(todos.container, 'Home')
    const untitled = await client.lws.createContainer(todos.container)
    expect(await client.containers(todos.container)).toEqual([groceries, home, { container: untitled }])

    const inGroceries = todos.in(groceries.container)
    expect(inGroceries.container).toBe(groceries.container)
    const milk = await inGroceries.create({ ...open, name: 'Oat milk' })
    await todos.in(home.container).create({ ...open, name: 'Fix the tap' })
    expect((await inGroceries.list()).map(entity => entity.data.name)).toEqual(['Oat milk'])
    expect(milk.resource.startsWith(BASE)).toBe(true)
  })
})

describe('a minimum length on the binding (fixture server)', () => {
  it('refuses a shorter value before anything is sent, and counts characters, not code units', async () => {
    const name = todoShape.properties.name!
    const strict: ShapeBinding<Todo> = { ...todoShape, properties: { ...todoShape.properties, name: { ...name, minLength: 2 } } }
    const collection = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(strict, { container: 'Todos' })
    const before = fake.requests.length
    await expect(collection.create({ ...open, name: '🌱' })).rejects.toBeInstanceOf(ClientViolationError)
    expect(fake.requests).toHaveLength(before)
    const created = await collection.create({ ...open, name: 'ok' })
    await expect(collection.update(created, { ...open, name: '' })).rejects.toMatchObject({ violations: [{ path: 'name' }] })
  })
})

describe('server refusals (fixture server)', () => {
  const violations = [{ path: 'name', kind: 'minCount', message: 'name is required' }]

  it('keeps the 422 violations on create', async () => {
    fake.refuse = () => ({ title: 'Unprocessable', violations })
    const error = await todos.create(open).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LwsError)
    expect((error as LwsError).status).toBe(422)
    expect((error as LwsError).problem.violations).toEqual(violations)
  })

  it('keeps the 422 violations on update when the schema accepted the document', async () => {
    const validate = compileValidator(JSON.parse(readFileSync(new URL('../fixtures/todo-1.0.0/Todo.schema.json', import.meta.url), 'utf8')) as object)
    const checked = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', validate })
    const created = await checked.create(open)
    fake.refuse = () => ({ title: 'Unprocessable', violations })
    await expect(checked.update(created, { ...open, name: 'Renamed' })).rejects.toMatchObject({ status: 422, problem: { violations } })
  })

  it('runs the optional client pre-check and reports its violations without calling the server', async () => {
    const validate = compileValidator(JSON.parse(readFileSync(new URL('../fixtures/todo-1.0.0/Todo.schema.json', import.meta.url), 'utf8')) as object)
    const checked = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', validate })
    const before = fake.requests.length
    await expect(checked.create({ ...open, dateCreated: 'yesterday' })).rejects.toBeInstanceOf(ClientViolationError)
    expect(fake.requests).toHaveLength(before)
  })
})

describe('round trips (fixture server)', () => {
  it('gives the collection the type search service and finds its container again', async () => {
    expect(todos.search).toBe(`${BASE}/p/${PERSONA}/types/search`)
    expect(todos.in(todos.container).search).toBeUndefined()
    const again = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos' })
    expect(again.container).toBe(todos.container)
  })

  it('reads a container\'s containers and other members from one listing', async () => {
    const client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const list = await client.createContainer(todos.container, 'Groceries')
    const created = await todos.create(open)
    const before = fake.requests.filter(r => r.method === 'GET' && r.url === todos.container).length
    const { containers, members } = await client.contents(todos.container)
    expect(containers).toEqual([list])
    expect(members.map(member => member.id)).toEqual([created.resource])
    expect(fake.requests.filter(r => r.method === 'GET' && r.url === todos.container)).toHaveLength(before + 1)
  })

  it('maps in parallel, at most six at a time, and keeps the order', async () => {
    let running = 0
    let most = 0
    const doubled = await inParallel(Array.from({ length: 20 }, (_, i) => i), async (i) => {
      running++
      most = Math.max(most, running)
      await new Promise(resolve => setTimeout(resolve, 20 - i))
      running--
      return i * 2
    })
    expect(doubled).toEqual(Array.from({ length: 20 }, (_, i) => i * 2))
    expect(most).toBe(6)
  })

  it('reads the members of a list at the same time', async () => {
    for (const name of ['One', 'Two', 'Three']) {
      await todos.create({ ...open, name })
    }
    let inFlight = 0
    let most = 0
    const slow: typeof fetch = async (input, init) => {
      inFlight++
      most = Math.max(most, inFlight)
      await new Promise(resolve => setTimeout(resolve, 10))
      try {
        return await fake.fetch(input, init)
      }
      finally {
        inFlight--
      }
    }
    const collection = await createClient({ base: BASE, persona: PERSONA, fetch: slow }).shape(todoShape, { container: 'Todos' })
    most = 0
    expect((await collection.list()).map(todo => todo.data.name).sort()).toEqual(['One', 'Three', 'Two'])
    expect(most).toBeGreaterThan(1)
  })
})

describe('credential hygiene', () => {
  it('never puts a caller-supplied Authorization value into an error', async () => {
    const secret = 'Bearer FIXTURE-SECRET-NOT-A-REAL-TOKEN'
    const logged: unknown[] = []
    const spy = (...args: unknown[]) => logged.push(args)
    const original = { log: console.log, error: console.error, warn: console.warn }
    Object.assign(console, { log: spy, error: spy, warn: spy })
    const authed: typeof fetch = (input, init) => fake.fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Authorization: secret } })
    fake.refuse = () => ({ title: 'Unprocessable', violations: [{ message: 'bad' }] })
    try {
      const collection = await createClient({ base: BASE, persona: PERSONA, fetch: authed }).shape(todoShape, { container: 'Todos' })
      const error = await collection.create(open).catch((e: unknown) => e) as LwsError
      expect(error.message).not.toContain('FIXTURE-SECRET')
      expect(JSON.stringify(error.problem)).not.toContain('FIXTURE-SECRET')
      expect(String(error.stack)).not.toContain('FIXTURE-SECRET')
    }
    finally {
      Object.assign(console, original)
    }
    expect(JSON.stringify(logged)).not.toContain('FIXTURE-SECRET')
    expect(fake.requests.some(r => r.headers.get('Authorization') === secret)).toBe(true)
  })

  it('sends no Authorization header of its own', () => {
    expect(fake.requests.every(r => !r.headers.has('Authorization'))).toBe(true)
  })
})
