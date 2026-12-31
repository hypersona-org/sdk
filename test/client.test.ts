import { beforeEach, describe, expect, it } from 'vitest'
import { createClient, ClientViolationError, inParallel, LwsError } from '../src/index.js'
import type { Collection } from '../src/client.js'
import type { ShapeBinding } from '../src/shape.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { compileValidator } from '../src/validate.js'
import { BASE, CONTEXT, FakeHypersona, PERSONA } from './fake-hypersona.js'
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

  /** The same collection, for an app that meets `before` ahead of each read of `resource`. */
  const meeting = (resource: string, before: () => Response | undefined) => createClient({
    base: BASE,
    persona: PERSONA,
    fetch: async (input, init) => (new Request(input, init).url === resource ? before() : undefined) ?? fake.fetch(input, init),
  }).shape(todoShape, { container: 'Todos' })

  it('leaves out a document that is deleted between the listing and its read', async () => {
    const kept = await todos.create(open)
    const deleted = await todos.create({ ...open, name: 'Sweep the path' })
    const collection = await meeting(deleted.resource, () => {
      fake.resources.delete(deleted.resource)
      return undefined
    })
    expect((await collection.list()).map(entity => entity.resource)).toEqual([kept.resource])
    expect(fake.resources.has(deleted.resource)).toBe(false)
  })

  it('fails when a document that is still listed answers 404, so it is never dropped without a word', async () => {
    await todos.create(open)
    const kept = await todos.create({ ...open, name: 'Sweep the path' })
    const collection = await meeting(kept.resource, () => new Response(null, { status: 404 }))
    await expect(collection.list()).rejects.toMatchObject({ name: 'LwsError', status: 404 })
  })

  it('updates through the returned etag and reads the change back', async () => {
    const created = await todos.create(open)
    const done: Todo = { ...open, actionStatus: 'CompletedActionStatus', endTime: now }
    const updated = await todos.update(created, done)
    expect(updated.etag).not.toBe(created.etag)
    expect((await todos.read(created.resource)).data).toEqual(done)
  })

  it('names its shape version on an update, so the server can move an older declaration to it', async () => {
    const created = await todos.create(open)
    await todos.update(created, { ...open, name: 'Changed' })
    const put = fake.requests.find(request => request.method === 'PUT' && request.url === created.resource)
    expect(put?.headers.get('Link')).toBe(`<${todoShape.iri}>; rel="http://purl.org/dc/terms/conformsTo"`)
    expect(put?.headers.get('Prefer')).toBe('set-linkset')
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

  // THU-481: another app stored more than this shape names. A change made with the SDK keeps all of it.
  describe('what a document holds outside the shape', () => {
    const EX = 'https://example.org/vocab#'
    const outside = {
      [`${EX}mood`]: [{ '@value': 'calm', '@language': 'en' }],
      [`${EX}weight`]: [{ '@value': '2', '@type': 'http://www.w3.org/2001/XMLSchema#integer' }],
      [`${EX}room`]: [{ '@id': 'https://example.org/rooms/kitchen' }],
      [`${EX}place`]: [{ [`${EX}label`]: [{ '@value': 'Windowsill' }] }],
    }
    const storedElsewhere = async () => {
      const created = await todos.create(open)
      const body = { ...JSON.parse(created.raw.text) as Record<string, unknown>, '@type': ['Todo', `${EX}Chore`], ...outside }
      fake.update(created.resource, JSON.stringify(body))
      return todos.read(created.resource)
    }

    it('reads it into rest and leaves data as the shape says', async () => {
      const read = await storedElsewhere()
      expect(read.data).toEqual(open)
      expect(read.rest).toEqual({ '@type': [`${EX}Chore`], ...outside })
    })

    it('writes it back on update', async () => {
      const read = await storedElsewhere()
      const updated = await todos.update(read, { ...read.data, name: 'Water the cactus', actionStatus: 'CompletedActionStatus' })
      expect(updated.rest).toEqual(read.rest)
      const again = await todos.read(read.resource)
      expect(again.data).toMatchObject({ name: 'Water the cactus', actionStatus: 'CompletedActionStatus' })
      expect(again.rest).toEqual({ '@type': [`${EX}Chore`], ...outside })
    })

    it('writes it into a copy made with rest', async () => {
      const read = await storedElsewhere()
      const copy = await todos.create(read.data, read.rest === undefined ? {} : { rest: read.rest })
      expect((await todos.read(copy.resource)).rest).toEqual(read.rest)
    })

    it('has no rest for a document that holds only the shape', async () => {
      const created = await todos.create(open)
      expect((await todos.read(created.resource)).rest).toBeUndefined()
    })
  })

  describe('a choice the binding does not know', () => {
    const NEWER = 'https://shapehub.org/noor/todo/1.9.0#Waiting'
    const validated = () => createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', validate: compileValidator(JSON.parse(readFileSync(new URL('../fixtures/todo-1.0.0/Todo.schema.json', import.meta.url), 'utf8')) as object) })
    const stored = async (actionStatus: unknown) => {
      const created = await todos.create(open)
      fake.update(created.resource, JSON.stringify({ ...JSON.parse(created.raw.text), actionStatus }))
      return created.resource
    }

    it('reads and lists as its address, next to the other items', async () => {
      const resource = await stored(NEWER)
      const other = await todos.create(open)
      expect((await todos.read(resource)).data).toEqual({ ...open, actionStatus: NEWER })
      expect((await todos.list()).map(entity => entity.data.actionStatus)).toEqual([NEWER, other.data.actionStatus])
    })

    it('is written back unchanged by an update, also with the schema check on', async () => {
      const collection = await validated()
      const read = await collection.read(await stored(NEWER))
      const updated = await collection.update(read, { ...read.data, name: 'Water the cactus' })
      const again = await collection.read(updated.resource)
      expect(again.data).toEqual({ ...open, name: 'Water the cactus', actionStatus: NEWER })
      const done = await collection.update(again, { ...again.data, actionStatus: 'CompletedActionStatus' })
      expect((await collection.read(done.resource)).data.actionStatus).toBe('CompletedActionStatus')
    })

    it('is still refused by the schema check when the document did not hold it, and does not excuse another fault', async () => {
      const collection = await validated()
      const unknown = NEWER as Todo['actionStatus']
      const created = await collection.create(open)
      await expect(collection.create({ ...open, actionStatus: unknown })).rejects.toBeInstanceOf(ClientViolationError)
      await expect(collection.update(created, { ...open, actionStatus: unknown })).rejects.toBeInstanceOf(ClientViolationError)
      const read = await collection.read(await stored(NEWER))
      await expect(collection.update(read, { ...read.data, dateCreated: 'yesterday' })).rejects.toThrow(/Schema: dateCreated ((?!actionStatus).)*$/)
    })

    it('fails by name when text stands where a choice belongs', async () => {
      const resource = await stored({ '@value': 'waiting' })
      await expect(todos.read(resource)).rejects.toMatchObject({ code: 'outside-enumeration' })
      await expect(todos.list()).rejects.toMatchObject({ name: 'ShapeMismatchError', code: 'outside-enumeration' })
    })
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

  it('names a blank node with its resource, so an update never writes a blank node label as @id', async () => {
    const created = await todos.create(open)
    const { '@id': _id, ...blank } = JSON.parse(created.raw.text) as Record<string, unknown>
    fake.update(created.resource, JSON.stringify(blank))
    const read = await todos.read(created.resource)
    expect(read.id).toBe(created.resource)
    await todos.update(read, { ...open, name: 'Water the plants again' })
    expect(JSON.parse(fake.resources.get(created.resource)!.body)).toMatchObject({ '@id': '' })
  })

  it('names a missing shape version instead of guessing', async () => {
    const newer = { ...todoShape, package: { slug: 'todo', version: '9.9.9' } }
    await expect(createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(newer)).rejects.toThrow(/todo 9\.9\.9/)
  })

  it('finds a developer\'s own version that waits for review by its address, though the catalog does not list it yet', async () => {
    const own = { ...todoShape, iri: `${BASE}/shapes/ada/todo/2.0.0#Todo`, package: { slug: 'todo', version: '2.0.0' } }
    const context = `${BASE}/shapes/ada/todo/2.0.0/Todo.context.jsonld`
    const asked: string[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      asked.push(String(input))
      return fake.fetch(String(input) === context ? CONTEXT : input, init)
    }
    await createClient({ base: BASE, persona: PERSONA, fetch }).shape(own, { container: 'Own' })
    expect(asked).toContain(context)
    // A path that climbs out of the version is not taken for one.
    const climbing = { ...todoShape, iri: `${BASE}/shapes/ada/../2.0.0#Todo`, package: { slug: 'todo', version: '2.0.0' } }
    await expect(createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(climbing)).rejects.toThrow(/todo 2\.0\.0/)
  })

  it('finds a shape named at ShapeHub\'s address as the one the service lists, with the folder it already has (THU-860)', async () => {
    const created = await todos.create(open)
    // The same shape at its other address: {service}/shapes/hypersona/todo is https://hypersona.org/shapehub/todo.
    const atHub = { ...todoShape, iri: `${BASE}/shapes/hypersona/todo@1.0.0#Todo` }
    const asked: string[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      asked.push(String(input))
      return fake.fetch(input, init)
    }
    const same = await createClient({ base: BASE, persona: PERSONA, fetch }).shape(atHub, { container: 'Todos' })
    expect(asked).toContain(CONTEXT)
    expect((await same.read(created.resource)).data.name).toBe('Water the plants')
  })

  it('takes the listed shape with the binding\'s IRI when two developers share a package name', async () => {
    const listing = { packages: [
      { slug: 'todo', version: '1.0.0', shapes: [{ iri: `${BASE}/shapes/bob/todo/1.0.0#Todo`, name: 'Todo', context: `${BASE}/shapes/bob/todo/1.0.0/Todo.context.jsonld` }] },
      { slug: 'todo', version: '1.0.0', shapes: [{ iri: todoShape.iri, name: 'Todo', context: CONTEXT }] },
    ] }
    const asked: string[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      asked.push(String(input))
      return String(input) === `${BASE}/shapes` ? new Response(JSON.stringify(listing), { headers: { 'Content-Type': 'application/json' } }) : fake.fetch(input, init)
    }
    await createClient({ base: BASE, persona: PERSONA, fetch }).shape(todoShape, { container: 'Mine' })
    expect(asked.some(url => url.includes('/bob/'))).toBe(false)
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

describe('a minimum length on a property with several values (fixture server)', () => {
  it('checks every value before anything is sent', async () => {
    type Tagged = Todo & { tags?: string[] }
    const tagged = {
      ...todoShape,
      properties: { ...todoShape.properties, tags: { iri: 'https://schema.org/keywords', kind: 'string', required: false, many: true, minLength: 1 } },
    } as ShapeBinding<Tagged>
    const collection = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(tagged, { container: 'Todos' })
    const before = fake.requests.length
    await expect(collection.create({ ...open, tags: ['Bed 1', ''] })).rejects.toMatchObject({ violations: [{ path: 'tags' }] })
    expect(fake.requests).toHaveLength(before)
    await expect(collection.create({ ...open, tags: ['Bed 1'] })).resolves.toBeDefined()
  })
})

describe('a decimal on the binding (fixture server)', () => {
  it('sends the text as it is and refuses a number or other text before anything is sent', async () => {
    type Priced = Todo & { price?: string, paid?: string[] }
    const priced = {
      ...todoShape,
      properties: {
        ...todoShape.properties,
        price: { iri: 'https://schema.org/price', kind: 'decimal', required: false },
        paid: { iri: 'https://schema.org/amount', kind: 'decimal', required: false, many: true },
      },
    } as ShapeBinding<Priced>
    const collection = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(priced, { container: 'Todos' })
    const before = fake.requests.length
    await expect(collection.create({ ...open, price: 12.5 as unknown as string })).rejects.toMatchObject({ violations: [{ path: 'price' }] })
    await expect(collection.create({ ...open, price: '12,50' })).rejects.toBeInstanceOf(ClientViolationError)
    await expect(collection.create({ ...open, paid: ['1.00', 'two'] })).rejects.toMatchObject({ violations: [{ path: 'paid' }] })
    expect(fake.requests).toHaveLength(before)
    await expect(collection.create({ ...open, price: '12.50', paid: ['-0.5', '.25', '3'] })).resolves.toBeDefined()
    expect(JSON.parse(String(fake.requests.at(-1)?.body))).toMatchObject({ price: '12.50', paid: ['-0.5', '.25', '3'] })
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

describe('remembering what shape() found (fixture server)', () => {
  const memory = () => {
    const kept = new Map<string, string>()
    return {
      kept,
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => { kept.set(key, value) },
      removeItem: (key: string) => { kept.delete(key) },
    }
  }

  it('opens the same collection again without looking anything up', async () => {
    const remember = memory()
    const first = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    const before = fake.requests.length
    const again = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    // Only the shape context, fetched ahead of the first read: no catalog, storage description or listing.
    expect(fake.requests.slice(before).map(r => r.url)).toEqual([JSON.parse([...remember.kept.values()][0]!).context])
    expect(again.container).toBe(first.container)
    expect(again.search).toBe(first.search)
    await again.create(open)
    expect((await again.list()).map(todo => todo.data.name)).toEqual([open.name])
  })

  it('asks for the shape context when the collection opens, before any document is read', async () => {
    const remember = memory()
    const first = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    await first.create(open)
    const context = JSON.parse([...remember.kept.values()][0]!).context as string
    fake.requests.length = 0
    const again = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    expect(fake.requests.map(r => r.url)).toEqual([context])
    await again.list()
    expect(fake.requests.filter(r => r.url === context)).toHaveLength(1)
  })

  it('keeps addresses only, one entry per persona and container title', async () => {
    const remember = memory()
    await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Errands', remember })
    expect(remember.kept.size).toBe(2)
    expect([...remember.kept.values()].filter(value => 'adopt' in JSON.parse(value))).toHaveLength(1)
    for (const value of remember.kept.values()) {
      // `adopt`, kept for the folder the app made before: the address to claim it as the shape's home at (THU-759).
      expect(Object.keys(JSON.parse(value)).filter(key => key !== 'adopt').sort()).toEqual(['container', 'context', 'root', 'search'])
    }
  })

  it('looks it up again after forget()', async () => {
    const remember = memory()
    const first = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    first.forget()
    expect(remember.kept.size).toBe(0)
    const before = fake.requests.length
    await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    expect(fake.requests.length).toBeGreaterThan(before)
    expect(remember.kept.size).toBe(1)
  })

  it('ignores an entry it did not write, one pointing off the server, and a store that refuses', async () => {
    const remember = memory()
    await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    const [key] = remember.kept.keys()
    remember.kept.set(key!, '{"container": 42}')
    const looked = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
    expect(looked.container).toBe(todos.container)
    for (const elsewhere of [
      { context: 'https://elsewhere.example/c.jsonld', container: todos.container },
      { context: `${BASE}/shapes/c.jsonld`, container: 'https://elsewhere.example/r/1/' },
      { context: `${BASE}/shapes/c.jsonld`, container: todos.container, search: 'https://elsewhere.example/search' },
      { context: `${BASE}/shapes/c.jsonld`, container: todos.container, root: 'https://elsewhere.example/r/' },
      { context: `${BASE}/shapes/c.jsonld`, container: todos.container, notifications: 'https://elsewhere.example/n' },
    ]) {
      remember.kept.set(key!, JSON.stringify(elsewhere))
      const relooked = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember })
      expect(relooked.container).toBe(todos.container)
      expect(relooked.search).toBe(todos.search)
    }
    const refusing = {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('full') },
      removeItem: () => { throw new Error('blocked') },
    }
    const opened = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos', remember: refusing })
    expect(opened.container).toBe(todos.container)
    expect(() => opened.forget()).not.toThrow()
  })

  it('forget() does nothing on a collection opened without remember', () => {
    expect(() => todos.forget()).not.toThrow()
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

describe('createClient from the storage address Connect gives (THU-843)', () => {
  it('takes the server and the persona from connection().storage', async () => {
    const client = createClient({ storage: `${BASE}/p/${PERSONA}/storage`, fetch: fake.fetch })
    expect(client.base).toBe(BASE)
    expect(client.persona).toBe(PERSONA)
    const collection = await client.shape(todoShape, { container: 'Todos' })
    await collection.create(open)
    expect((await collection.list()).map(entity => entity.data.name)).toEqual(['Water the plants'])
  })

  it('keeps a path in front of /p/ and decodes the persona', () => {
    const client = createClient({ storage: 'https://example.test/hs/p/a%20b/storage/' })
    expect(client.base).toBe('https://example.test/hs')
    expect(client.persona).toBe('a b')
  })

  it('refuses an address that is not a storage address, or both forms at once', () => {
    expect(() => createClient({ storage: 'not a url' })).toThrow(/absolute URL/)
    expect(() => createClient({ storage: `${BASE}/p/${PERSONA}/r/x` })).toThrow(/storage address/)
    expect(() => createClient({ storage: `${BASE}/p/${PERSONA}/storage?x=1` })).toThrow(/storage address/)
    expect(() => createClient({ storage: `${BASE}/p/${PERSONA}/storage`, base: BASE })).toThrow(/not both/)
    expect(() => createClient({ base: BASE })).toThrow(/needs storage/)
    expect(() => createClient({ storage: `${BASE}/p/%zz/storage` })).toThrow(TypeError)
    expect(() => createClient({ storage: `${BASE}/p/a%2Fb/storage` })).toThrow(/no valid persona/)
  })
})
