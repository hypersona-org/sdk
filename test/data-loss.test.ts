import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LeaderElection, OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import { ContextNotAllowedError, createClient, ShapeMismatchError } from '../src/index.js'
import { contextOrigins } from '../src/client.js'
import type { Client, Collection } from '../src/client.js'
import type { FileKind } from '../src/files.js'
import { fileCollection } from '../src/files.js'
import { parseRdf } from '../src/rdf.js'
import type { Triple } from '../src/rdf.js'
import type { ShapeBinding } from '../src/shape.js'
import { openSync } from '../src/sync.js'
import type { DeviceStore, Synced } from '../src/sync.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { BASE, CONTEXT, DOCUMENT, FakeHypersona, PERSONA, SUGGESTION } from './fake-hypersona.js'

// Every test here runs against test/fake-hypersona.ts: a fixture with no authentication, OAuth, tokens or consent.
// Nothing below is evidence about real authorization. The cases are the pre-launch review's SDK-1, SDK-2, SDK-4 and
// SDK-5 (THU-799, THU-801, THU-800, THU-803).

const SCHEMA_ORG = 'https://schema.org/'
const DOCS = 'https://hypersona.org/ns/docs#'
const EX = 'https://example.org/ns#'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
const now = '2026-11-08T08:00:00.000Z'
const open: Todo = { name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: now }

interface Reply {
  text: string
  author?: string
}

interface Suggestion {
  about: string
  after?: string
  reply?: Reply[]
}

const suggestionShape: ShapeBinding<Suggestion> = {
  package: { slug: 'docs', version: '1.0.0' },
  name: 'Suggestion',
  iri: SUGGESTION,
  targetClass: `${DOCS}Suggestion`,
  properties: {
    about: { iri: `${SCHEMA_ORG}about`, kind: 'iri', required: true },
    after: { iri: `${DOCS}after`, kind: 'string', required: false },
    reply: { iri: `${DOCS}reply`, kind: 'node', required: false, many: true, properties: {
      text: { iri: `${SCHEMA_ORG}text`, kind: 'string', required: true },
      author: { iri: `${DOCS}author`, kind: 'string', required: false },
    } },
  },
}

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

const online: OnlineDetector = {
  subscribe: () => () => undefined,
  notifyOnline: () => undefined,
  isOnline: () => true,
  dispose: () => undefined,
}

const settings = () => ({ store: new MemoryStore() as DeviceStore, outbox: new MemoryStore(), leaderElection: leader, onlineDetector: online, refreshEvery: 0, broadcast: false, live: false })

let fake: FakeHypersona
let client: Client
let todos: Collection<Todo>
const synced: Synced<unknown>[] = []

beforeEach(async () => {
  fake = new FakeHypersona()
  client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
  todos = await client.shape(todoShape, { container: 'Todos' })
})

afterEach(() => {
  synced.splice(0).forEach(one => one.close())
})

/** Every statement the fixture holds for `resource`, parsed as the server would. */
async function stored(resource: string): Promise<Triple[]> {
  const kept = fake.resources.get(resource)!
  const contexts: Record<string, string> = { [CONTEXT]: fake.context }
  const response = await fake.fetch(`${BASE}/shapes/docs/1.0.0/Suggestion.context.jsonld`)
  contexts[`${BASE}/shapes/docs/1.0.0/Suggestion.context.jsonld`] = await response.text()
  return parseRdf(kept.body, kept.mediaType, resource, async url => JSON.parse(contexts[url]!) as unknown)
}

const about = (triples: Triple[], subject: string) => triples
  .filter(t => t.subject.value === subject)
  .map(t => [t.predicate, t.object.value])

/** A Todo document the SDK made, then changed by another writer to `body`. */
async function storedElsewhere(body: (created: Record<string, unknown>, resource: string) => string, mediaType = 'application/ld+json') {
  const created = await todos.create(open)
  fake.update(created.resource, body(JSON.parse(created.raw.text) as Record<string, unknown>, created.resource), mediaType)
  return created.resource
}

describe('update keeps every node the document describes (SDK-1, THU-799)', () => {
  it('keeps what the document says about a person the to-do points to', async () => {
    const resource = await storedElsewhere(created => JSON.stringify({
      ...created,
      [`${EX}assignee`]: { '@id': '#alice', [`${SCHEMA_ORG}name`]: 'Alice', [`${SCHEMA_ORG}email`]: 'alice@example.org' },
    }))
    const read = await todos.read(resource)
    await todos.update(read, { ...read.data, name: 'Pay the rent' })

    const triples = await stored(resource)
    expect(about(triples, resource)).toContainEqual([`${EX}assignee`, `${resource}#alice`])
    expect(about(triples, `${resource}#alice`)).toEqual(expect.arrayContaining([
      [`${SCHEMA_ORG}name`, 'Alice'],
      [`${SCHEMA_ORG}email`, 'alice@example.org'],
    ]))
    expect((await todos.read(resource)).data.name).toBe('Pay the rent')
  })

  it('keeps a second node of the class when the first is changed', async () => {
    const name = todoShape.properties.name!.iri
    const status = todoShape.properties.actionStatus!.iri
    const created = todoShape.properties.dateCreated!.iri
    const resource = await storedElsewhere((_, address) => `
      <${address}#a> a <${todoShape.targetClass}> ; <${name}> "Book the venue" ; <${status}> <${SCHEMA_ORG}PotentialActionStatus> ;
        <${created}> "${now}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .
      <${address}#b> a <${todoShape.targetClass}> ; <${name}> "Send the invitations" ; <${status}> <${SCHEMA_ORG}PotentialActionStatus> ;
        <${created}> "${now}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`, 'text/turtle')

    const listed = await todos.list()
    expect(listed.map(entity => entity.data.name)).toEqual(['Book the venue'])
    await todos.update(listed[0]!, { ...listed[0]!.data, actionStatus: 'CompletedActionStatus' })

    const triples = await stored(resource)
    expect(about(triples, `${resource}#a`)).toContainEqual([status, `${SCHEMA_ORG}CompletedActionStatus`])
    expect(about(triples, `${resource}#b`)).toEqual(expect.arrayContaining([
      [RDF_TYPE, todoShape.targetClass],
      [name, 'Send the invitations'],
      [status, `${SCHEMA_ORG}PotentialActionStatus`],
      [created, now],
    ]))
  })

  it('reads the node that is the resource itself before any other of the class', async () => {
    const name = todoShape.properties.name!.iri
    const status = todoShape.properties.actionStatus!.iri
    const created = todoShape.properties.dateCreated!.iri
    const resource = await storedElsewhere((_, address) => `
      <${address}#other> a <${todoShape.targetClass}> ; <${name}> "Another" ; <${status}> <${SCHEMA_ORG}PotentialActionStatus> ;
        <${created}> "${now}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .
      <${address}> a <${todoShape.targetClass}> ; <${name}> "This one" ; <${status}> <${SCHEMA_ORG}PotentialActionStatus> ;
        <${created}> "${now}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .`, 'text/turtle')
    const read = await todos.read(resource)
    expect(read.data.name).toBe('This one')
    expect(read.id).toBe(resource)
  })

  it('keeps a node that points back to the document\'s blank node, pointing at the resource', async () => {
    const resource = await storedElsewhere(created => JSON.stringify({
      '@context': created['@context'],
      '@graph': [
        { '@id': '_:todo', '@type': 'Todo', 'name': 'Water the plants', 'actionStatus': 'PotentialActionStatus', 'dateCreated': now },
        { '@id': '#note', [`${EX}about`]: { '@id': '_:todo' }, [`${EX}text`]: 'Use rain water' },
      ],
    }))
    const read = await todos.read(resource)
    await todos.update(read, { ...read.data, name: 'Water the ferns' })

    const triples = await stored(resource)
    expect(about(triples, resource)).toContainEqual([todoShape.properties.name!.iri, 'Water the ferns'])
    expect(about(triples, `${resource}#note`)).toEqual(expect.arrayContaining([
      [`${EX}about`, resource],
      [`${EX}text`, 'Use rain water'],
    ]))
    // No second copy of the to-do appears.
    expect(triples.filter(t => t.predicate === RDF_TYPE && t.object.value === todoShape.targetClass)).toHaveLength(1)
  })

  it('gives a copy made through sync the other nodes, named in the copy', async () => {
    const resource = await storedElsewhere(created => JSON.stringify({
      ...created,
      [`${EX}assignee`]: { '@id': '#alice', [`${SCHEMA_ORG}name`]: 'Alice' },
    }))
    const sync = openSync(client, todoShape, { ...settings(), container: 'Todos' })
    synced.push(sync as Synced<unknown>)
    await sync.ready
    const [row] = [...sync.rows.values()]
    const copy = sync.insert(row!.data, { from: row!.key })
    await sync.flush()

    const address = sync.rows.get(sync.currentKey(copy.key))!.resource!
    expect(address).not.toBe(resource)
    const triples = await stored(address)
    expect(about(triples, address)).toContainEqual([`${EX}assignee`, `${address}#alice`])
    expect(about(triples, `${address}#alice`)).toContainEqual([`${SCHEMA_ORG}name`, 'Alice'])
  })

  it('writes a document holding only the shape exactly as before, with no included nodes', async () => {
    const created = await todos.create(open)
    const read = await todos.read(created.resource)
    expect(read.rest).toBeUndefined()
    const updated = await todos.update(read, { ...read.data, name: 'Water the cactus' })
    expect(JSON.parse(updated.raw.text)).not.toHaveProperty('@included')
  })
})

describe('a member the SDK cannot read never stops the listing (SDK-2, THU-801)', () => {
  const foreign = async (container: string) => {
    const add = (body: string, mediaType: string) => fake.add({ kind: 'data', parent: container, body, mediaType })
    return [
      add('# A note an agent left', 'text/markdown'),
      add('{"some": "json"}', 'application/json'),
      add('\u0000\u0001', 'application/octet-stream'),
      add('{ not json', 'application/ld+json'),
      add('<a> <b> ', 'text/turtle'),
      add(JSON.stringify({ '@context': 'http://127.0.0.1:9/unreachable-context.jsonld', '@type': 'Todo', 'name': 'x' }), 'application/ld+json'),
      add(JSON.stringify({ '@context': `${BASE}/no-such-context.jsonld`, 'name': 'x' }), 'application/ld+json'),
    ]
  }

  it('lists the to-dos beside notes, JSON, binary and broken documents, and says which it skipped', async () => {
    await todos.create(open)
    const others = await foreign(todos.container)
    const skipped: [string, ShapeMismatchError][] = []
    // The container itself, as `in` and sync read it: a search returns declared documents only.
    const listed = await todos.in(todos.container).list({ skipped: (resource, reason) => skipped.push([resource, reason]) })
    expect(listed.map(entity => entity.data.name)).toEqual(['Water the plants'])
    expect(skipped.map(([resource]) => resource).sort()).toEqual([...others].sort())
    expect(skipped.every(([, reason]) => reason instanceof ShapeMismatchError && ['not-this-shape', 'unreadable'].includes(reason.code))).toBe(true)
    // Not RDF: of another kind. RDF that cannot be parsed now: unreadable, so sync keeps a row it holds for it.
    expect(skipped.filter(([, reason]) => reason.code === 'not-this-shape')).toHaveLength(3)
  })

  it('still fails the listing when the shape\'s own context cannot be loaded, rather than show nothing', async () => {
    await todos.create(open)
    let down = false
    const flaky: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (down && url === CONTEXT) return new Response('', { status: 503 })
      return fake.fetch(input, init)
    }
    down = true
    const fresh = await createClient({ base: BASE, persona: PERSONA, fetch: flaky }).shape(todoShape, { container: 'Todos' })
    await expect(fresh.list()).rejects.toThrow()
    await expect(fresh.list()).rejects.not.toBeInstanceOf(ShapeMismatchError)
  })

  it('keeps a synced row whose document cannot be read for a moment, and reads it again after', async () => {
    const OTHER = 'https://contexts.example/extra.jsonld'
    let down = false
    const fetching: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith(OTHER)) {
        return down
          ? new Response('', { status: 503 })
          : new Response(JSON.stringify({ '@context': { mood: 'https://example.org/ns#mood' } }), { headers: { 'Content-Type': 'application/ld+json' } })
      }
      return fake.fetch(input, init)
    }
    const created = await todos.create(open)
    // Each version names its own copy of the other context, so a cached copy does not hide the outage.
    const withOther = (name: string) => JSON.stringify({ ...JSON.parse(created.raw.text) as Record<string, unknown>, '@context': [CONTEXT, `${OTHER}?${name.length}`], name, mood: 'calm' })
    fake.update(created.resource, withOther('Water the plants'))
    const sync = openSync(createClient({ base: BASE, persona: PERSONA, fetch: fetching, contextOrigins: ['https://contexts.example'] }), todoShape, { ...settings(), container: 'Todos' })
    synced.push(sync as Synced<unknown>)
    await sync.ready
    expect([...sync.rows.values()].map(row => row.data.name)).toEqual(['Water the plants'])

    // Changed elsewhere while the other site is down: the next read cannot parse it, and the row stays.
    fake.update(created.resource, withOther('Water the ferns'))
    down = true
    await sync.refresh()
    expect([...sync.rows.values()].map(row => row.data.name)).toEqual(['Water the plants'])

    down = false
    await sync.refresh()
    expect([...sync.rows.values()].map(row => row.data.name)).toEqual(['Water the ferns'])
  })

  it('opens a sync whose home holds a note and a binary file', async () => {
    await todos.create(open)
    await foreign(todos.container)
    const sync = openSync(client, todoShape, { ...settings(), container: 'Todos' })
    synced.push(sync as Synced<unknown>)
    await sync.ready
    expect([...sync.rows.values()].map(row => row.data.name)).toEqual(['Water the plants'])
  })
})

describe('a stored document cannot make the client fetch a context from any host (SDK-9, THU-841)', () => {
  const ELSEWHERE = 'https://tracker.example/context.jsonld'
  const watching = () => {
    const asked: string[] = []
    const fetching: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      asked.push(url)
      if (url.startsWith('https://tracker.example/')) {
        return new Response(JSON.stringify({ '@context': { mood: 'https://example.org/ns#mood' } }), { headers: { 'Content-Type': 'application/ld+json' } })
      }
      return fake.fetch(input, init)
    }
    return { asked, fetching }
  }
  const planted = async () => {
    const created = await todos.create(open)
    fake.update(created.resource, JSON.stringify({ ...JSON.parse(created.raw.text) as Record<string, unknown>, '@context': [CONTEXT, ELSEWHERE], mood: 'calm' }))
    return created
  }

  it('never fetches a context on another origin and skips the member as unreadable', async () => {
    const created = await planted()
    const { asked, fetching } = watching()
    const skipped: [string, ShapeMismatchError][] = []
    const fresh = await createClient({ base: BASE, persona: PERSONA, fetch: fetching }).shape(todoShape, { container: 'Todos' })
    const listed = await fresh.in(fresh.container).list({ skipped: (resource, reason) => skipped.push([resource, reason]) })
    expect(listed).toEqual([])
    expect(skipped.map(([resource]) => resource)).toEqual([created.resource])
    expect(skipped[0]?.[1].code).toBe('unreadable')
    expect(asked.filter(url => url.startsWith('https://tracker.example/'))).toEqual([])
  })

  it('reads it when the app lists that origin in contextOrigins', async () => {
    await planted()
    const { asked, fetching } = watching()
    const fresh = await createClient({ base: BASE, persona: PERSONA, fetch: fetching, contextOrigins: ['https://tracker.example'] }).shape(todoShape, { container: 'Todos' })
    const listed = await fresh.in(fresh.container).list()
    expect(listed.map(entity => entity.data.name)).toEqual(['Water the plants'])
    expect(asked).toContain(ELSEWHERE)
  })

  it('does not follow a context on the server that redirects elsewhere, and skips the member as unreadable', async () => {
    const BOUNCE = `${BASE}/bounce/context.jsonld`
    const created = await todos.create(open)
    fake.update(created.resource, JSON.stringify({ ...JSON.parse(created.raw.text) as Record<string, unknown>, '@context': [CONTEXT, BOUNCE], mood: 'calm' }))
    const { asked, fetching } = watching()
    // Like a browser: a redirect is followed unless the request says otherwise.
    const redirecting: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url !== BOUNCE) return fetching(input, init)
      asked.push(url)
      return init?.redirect === 'manual' ? new Response(null, { status: 302, headers: { Location: ELSEWHERE } }) : fetching(ELSEWHERE, init)
    }
    const skipped: [string, ShapeMismatchError][] = []
    const fresh = await createClient({ base: BASE, persona: PERSONA, fetch: redirecting }).shape(todoShape, { container: 'Todos' })
    const listed = await fresh.in(fresh.container).list({ skipped: (resource, reason) => skipped.push([resource, reason]) })
    expect(listed).toEqual([])
    expect(skipped.map(([resource, reason]) => [resource, reason.code])).toEqual([[created.resource, 'unreadable']])
    expect(asked).toContain(BOUNCE)
    expect(asked.filter(url => url.startsWith('https://tracker.example/'))).toEqual([])
  })

  it('refuses a context listed at the production ShapeHub on a client of another server', async () => {
    const OTHER_DEVELOPER = 'https://shapehub.org/sam/pantry@1.0.0/Item.context.jsonld'
    const created = await todos.create(open)
    fake.update(created.resource, JSON.stringify({ ...JSON.parse(created.raw.text) as Record<string, unknown>, '@context': [CONTEXT, OTHER_DEVELOPER] }))
    const { asked, fetching } = watching()
    const skipped: string[] = []
    const fresh = await createClient({ base: BASE, persona: PERSONA, fetch: fetching }).shape(todoShape, { container: 'Todos' })
    await fresh.in(fresh.container).list({ skipped: (_resource, reason) => skipped.push(reason.code) })
    expect(skipped).toEqual(['unreadable'])
    expect(asked.filter(url => url.startsWith('https://app.hypersona.org/') || url.startsWith('https://shapehub.org/'))).toEqual([])
    // On the production server it is that server's own file, so it is allowed there.
    expect(contextOrigins('https://app.hypersona.org').has('https://app.hypersona.org')).toBe(true)
  })

  it('throws on a contextOrigins entry that is not an absolute https URL', () => {
    expect(() => createClient({ base: BASE, persona: PERSONA, contextOrigins: ['schema.org'] })).toThrow(TypeError)
    expect(() => createClient({ base: BASE, persona: PERSONA, contextOrigins: ['http://schema.org'] })).toThrow(TypeError)
    expect(() => createClient({ base: BASE, persona: PERSONA, contextOrigins: ['http://localhost:3000'] })).not.toThrow()
  })

  it('reads contexts from the server and hypersona.org, and from origins the app adds, by origin only', () => {
    const origins = contextOrigins(`${BASE}/`, ['https://schema.org/docs/'])
    expect([...origins].sort()).toEqual([new URL(BASE).origin, 'https://hypersona.org', 'https://schema.org'].sort())
    expect(new ContextNotAllowedError(ELSEWHERE).url).toBe(ELSEWHERE)
  })
})

describe('a nested node keeps its id, its type and what the shape does not name (SDK-4, THU-800)', () => {
  let suggestions: Collection<Suggestion>
  const page = `${BASE}/p/${PERSONA}/r/page`

  beforeEach(async () => {
    suggestions = await client.shape(suggestionShape, { container: 'Suggestions' })
  })

  async function withNamedReply(): Promise<string> {
    const created = await suggestions.create({ about: page, after: 'in February', reply: [{ text: 'First' }] })
    const body = JSON.parse(created.raw.text) as Record<string, unknown>
    fake.update(created.resource, JSON.stringify({
      ...body,
      reply: [
        { '@id': '#reply-1', '@type': `${DOCS}Reply`, [`${SCHEMA_ORG}text`]: 'Agreed', [`${DOCS}author`]: 'Noor', [`${SCHEMA_ORG}upvoteCount`]: 3 },
        { [`${SCHEMA_ORG}text`]: 'Plain', [`${EX}mood`]: 'calm' },
      ],
    }))
    return created.resource
  }

  const replyStatements = (triples: Triple[], resource: string) => about(triples, `${resource}#reply-1`)

  it('reads only the shape\'s values into data', async () => {
    const resource = await withNamedReply()
    const read = await suggestions.read(resource)
    expect(read.data.reply).toEqual([{ text: 'Agreed', author: 'Noor' }, { text: 'Plain' }])
  })

  it('writes them back when another property changes', async () => {
    const resource = await withNamedReply()
    const read = await suggestions.read(resource)
    await suggestions.update(read, { ...read.data, after: 'in March' })

    const triples = await stored(resource)
    expect(about(triples, resource)).toContainEqual([`${DOCS}reply`, `${resource}#reply-1`])
    expect(replyStatements(triples, resource)).toEqual(expect.arrayContaining([
      [RDF_TYPE, `${DOCS}Reply`],
      [`${SCHEMA_ORG}text`, 'Agreed'],
      [`${SCHEMA_ORG}upvoteCount`, '3'],
    ]))
    expect(triples.some(t => t.predicate === `${EX}mood` && t.object.value === 'calm')).toBe(true)
  })

  it('keeps them for replies another reply was edited beside, and again after a reorder', async () => {
    const resource = await withNamedReply()
    const read = await suggestions.read(resource)
    const edited = await suggestions.update(read, { ...read.data, reply: [{ text: 'Agreed', author: 'Noor' }, { text: 'Plain, edited' }] })
    await suggestions.update(edited, { ...edited.data, reply: [...edited.data.reply!].reverse() })

    const triples = await stored(resource)
    expect(replyStatements(triples, resource)).toEqual(expect.arrayContaining([
      [`${SCHEMA_ORG}text`, 'Agreed'],
      [`${SCHEMA_ORG}upvoteCount`, '3'],
    ]))
  })

  it('never gives a replacement among several the id and facts of the node it replaced', async () => {
    const resource = await withNamedReply()
    const read = await suggestions.read(resource)
    // Noor's reply is replaced by Carol's; the plain one stays.
    await suggestions.update(read, { ...read.data, reply: [{ text: 'Plain' }, { text: 'Disagree', author: 'Carol' }] })

    const triples = await stored(resource)
    expect(replyStatements(triples, resource)).toEqual([])
    const carol = triples.find(t => t.predicate === `${DOCS}author` && t.object.value === 'Carol')!.subject
    expect(carol.kind).toBe('blank')
    expect(triples.filter(t => t.subject.value === carol.value && t.subject.kind === carol.kind).map(t => t.predicate).sort())
      .toEqual([`${DOCS}author`, `${SCHEMA_ORG}text`].sort())
    expect(triples.some(t => t.predicate === `${EX}mood` && t.object.value === 'calm')).toBe(true)
  })

  it('keeps them for a single nested node edited in place', async () => {
    const single: ShapeBinding<{ about: string, reply?: Reply }> = {
      ...suggestionShape,
      properties: { about: suggestionShape.properties.about, reply: { ...suggestionShape.properties.reply!, many: undefined } },
    } as ShapeBinding<{ about: string, reply?: Reply }>
    const one = await client.shape(single, { container: 'Suggestions' })
    const created = await one.create({ about: page, reply: { text: 'First' } })
    fake.update(created.resource, JSON.stringify({
      ...JSON.parse(created.raw.text) as Record<string, unknown>,
      reply: { '@id': '#reply-1', [`${SCHEMA_ORG}text`]: 'Agreed', [`${SCHEMA_ORG}upvoteCount`]: 3 },
    }))
    const read = await one.read(created.resource)
    await one.update(read, { ...read.data, reply: { text: 'Agreed, with one change' } })

    const triples = await stored(created.resource)
    expect(replyStatements(triples, created.resource)).toEqual(expect.arrayContaining([
      [`${SCHEMA_ORG}text`, 'Agreed, with one change'],
      [`${SCHEMA_ORG}upvoteCount`, '3'],
    ]))
  })

  it('keeps them when a reply is added, and the new one has no id or type', async () => {
    const resource = await withNamedReply()
    const read = await suggestions.read(resource)
    const updated = await suggestions.update(read, { ...read.data, reply: [...read.data.reply!, { text: 'Third' }] })

    const triples = await stored(resource)
    expect(replyStatements(triples, resource)).toContainEqual([`${SCHEMA_ORG}upvoteCount`, '3'])
    const written = JSON.parse(updated.raw.text) as { reply: Record<string, unknown>[] }
    expect(written.reply[2]).toEqual({ [`${SCHEMA_ORG}text`]: [{ '@value': 'Third' }] })
  })

  it('keeps them through sync', async () => {
    const resource = await withNamedReply()
    const sync = openSync(client, suggestionShape, { ...settings(), container: 'Suggestions' })
    synced.push(sync as Synced<unknown>)
    await sync.ready
    const [row] = [...sync.rows.values()]
    sync.update(row!.key, { after: 'in April' })
    await sync.flush()
    expect(sync.status(row!.key)).toBe('synced')

    const triples = await stored(resource)
    expect(about(triples, resource)).toContainEqual([`${DOCS}after`, 'in April'])
    expect(replyStatements(triples, resource)).toContainEqual([`${SCHEMA_ORG}upvoteCount`, '3'])
  })
})

describe('file kinds follow the major, as document kinds do (SDK-5, THU-803)', () => {
  const v1_0: FileKind<{ title: string }> = {
    iri: DOCUMENT,
    name: 'Document',
    mediaType: 'text/markdown',
    details: { title: { iri: 'http://purl.org/dc/terms/title', kind: 'string', required: false } },
  }
  const v1_1: FileKind<{ title: string }> = { ...v1_0, iri: DOCUMENT.replace('/1.0.0#', '@1.1.0#') }

  it('lists, reads and updates a file made under 1.0.0 with a 1.1.0 kind, keeping its version', async () => {
    const before = await fileCollection(client, v1_0, { container: 'Docs' })
    const made = await before.create({ body: '# Written under 1.0.0', title: 'Old' })

    const after = await fileCollection(client, v1_1, { container: 'Docs' })
    const listed = await after.list()
    expect(listed.map(entity => entity.data.body)).toEqual(['# Written under 1.0.0'])
    const read = await after.read(made.resource)
    await after.update(read, { ...read.data, title: 'Renamed' })

    const metadata = fake.resources.get(`${made.resource}/meta`)!.body
    expect(metadata).toContain('"Renamed"')
    expect(metadata).toContain(`<${CONFORMS_TO}> <${DOCUMENT.replace('/1.0.0#', '@1.0.0#')}>`)
    expect(metadata).not.toContain('1.1.0')
  })

  it('still skips a file of another major', async () => {
    const before = await fileCollection(client, v1_0, { container: 'Docs' })
    const made = await before.create({ body: '# Written under 1.0.0' })
    const v2: FileKind<{ title: string }> = { ...v1_0, iri: DOCUMENT.replace('/1.0.0#', '@2.0.0#') }
    await expect((await fileCollection(client, v2, { container: 'Docs' })).read(made.resource)).rejects.toMatchObject({ code: 'not-this-shape' })
  })
})

describe('a binding that names the nested shape writes each nested node typed, with short names', () => {
  const typedShape: ShapeBinding<Suggestion> = {
    ...suggestionShape,
    properties: { ...suggestionShape.properties, reply: { ...suggestionShape.properties.reply!, node: { name: 'Reply', targetClass: `${DOCS}Reply` } } },
  }
  let typed: Collection<Suggestion>
  let untyped: Collection<Suggestion>
  const page = `${BASE}/p/${PERSONA}/r/page`
  const without = (triples: Triple[]) => triples.filter(t => t.predicate !== RDF_TYPE || t.object.value !== `${DOCS}Reply`)
  /** The statements with blank nodes named by what they say, so two writes of the same data compare equal. */
  const comparable = (triples: Triple[]) => {
    const label = (term: Triple['subject']) => term.kind === 'blank'
      ? `_:${JSON.stringify(triples.filter(t => t.subject.kind === 'blank' && t.subject.value === term.value && t.predicate !== RDF_TYPE).map(t => [t.predicate, t.object.value]).sort())}`
      : term.value
    return triples.map(t => [label(t.subject), t.predicate, t.object.kind === 'blank' ? label(t.object) : t.object.value].join(' ')).sort()
  }

  beforeEach(async () => {
    typed = await client.shape(typedShape, { container: 'Suggestions' })
    untyped = await client.shape(suggestionShape, { container: 'Suggestions' })
  })

  it('writes the same statements as an untyped write, plus each node\'s class, in compact JSON-LD', async () => {
    const data = { about: page, after: 'in February', reply: [{ text: 'First', author: 'Noor' }, { text: 'Second' }] }
    const one = await typed.create(data)
    const other = await untyped.create(data)

    const body = JSON.parse(one.raw.text) as { reply: unknown[] }
    expect(body.reply).toEqual([{ '@type': 'Reply', text: 'First', author: 'Noor' }, { '@type': 'Reply', text: 'Second' }])
    const triples = await stored(one.resource)
    expect(triples.filter(t => t.predicate === RDF_TYPE && t.object.value === `${DOCS}Reply`)).toHaveLength(2)
    expect(comparable(without(triples)).map(line => line.replace(one.resource, 'R')))
      .toEqual(comparable(await stored(other.resource)).map(line => line.replace(other.resource, 'R')))
    expect((await typed.read(one.resource)).data.reply).toEqual(data.reply)
  })

  it('keeps a node\'s id, other types and facts, and writes its own class once', async () => {
    const created = await typed.create({ about: page, reply: [{ text: 'First' }] })
    fake.update(created.resource, JSON.stringify({
      ...JSON.parse(created.raw.text) as Record<string, unknown>,
      reply: [
        { '@id': '#reply-1', '@type': [`${DOCS}Reply`, `${EX}Pinned`], [`${SCHEMA_ORG}text`]: 'Agreed', [`${SCHEMA_ORG}upvoteCount`]: 3 },
        { [`${SCHEMA_ORG}text`]: 'Plain', [`${EX}mood`]: 'calm' },
      ],
    }))
    const read = await typed.read(created.resource)
    const updated = await typed.update(read, { ...read.data, after: 'in March' })

    const written = JSON.parse(updated.raw.text) as { reply: Record<string, unknown>[] }
    expect(written.reply[0]).toMatchObject({ '@id': '#reply-1', '@type': ['Reply', `${EX}Pinned`], text: 'Agreed' })
    const triples = await stored(created.resource)
    expect(about(triples, `${created.resource}#reply-1`)).toEqual(expect.arrayContaining([
      [RDF_TYPE, `${DOCS}Reply`], [RDF_TYPE, `${EX}Pinned`], [`${SCHEMA_ORG}text`, 'Agreed'], [`${SCHEMA_ORG}upvoteCount`, '3'],
    ]))
    expect(triples.some(t => t.predicate === `${EX}mood` && t.object.value === 'calm')).toBe(true)
  })

  it('types a node an older SDK wrote untyped on the next update, keeping what it says', async () => {
    const created = await untyped.create({ about: page, reply: [{ text: 'Old' }] })
    fake.update(created.resource, JSON.stringify({
      ...JSON.parse(created.raw.text) as Record<string, unknown>,
      reply: [{ [`${SCHEMA_ORG}text`]: [{ '@value': 'Old' }], [`${EX}mood`]: 'calm' }],
    }))
    const read = await typed.read(created.resource)
    await typed.update(read, { ...read.data, after: 'later' })

    const triples = await stored(created.resource)
    const old = triples.find(t => t.predicate === `${SCHEMA_ORG}text` && t.object.value === 'Old')!.subject
    expect(about(triples, old.value)).toEqual(expect.arrayContaining([[RDF_TYPE, `${DOCS}Reply`], [`${EX}mood`, 'calm']]))
  })

  it('never gives a replacement among several the id of the node it replaced', async () => {
    const created = await typed.create({ about: page, reply: [{ text: 'First' }] })
    fake.update(created.resource, JSON.stringify({
      ...JSON.parse(created.raw.text) as Record<string, unknown>,
      reply: [{ '@id': '#reply-1', '@type': 'Reply', text: 'Agreed', author: 'Noor' }, { '@type': 'Reply', text: 'Plain' }],
    }))
    const read = await typed.read(created.resource)
    await typed.update(read, { ...read.data, reply: [{ text: 'Plain' }, { text: 'Disagree', author: 'Carol' }] })

    const triples = await stored(created.resource)
    expect(about(triples, `${created.resource}#reply-1`)).toEqual([])
    expect(triples.find(t => t.predicate === `${DOCS}author` && t.object.value === 'Carol')!.subject.kind).toBe('blank')
  })

  it('writes a node nested in a nested node the same way: typed and short when its binding names it, else full IRIs', async () => {
    const by = { iri: `${EX}by`, kind: 'node' as const, required: false, properties: { name: { iri: `${SCHEMA_ORG}name`, kind: 'string' as const, required: true } } }
    const withBy = (shape: ShapeBinding<Suggestion>, node?: { name: string, targetClass: string }): ShapeBinding<Suggestion> => ({
      ...shape,
      properties: { ...shape.properties, reply: { ...shape.properties.reply!, properties: { ...shape.properties.reply!.properties, by: node ? { ...by, node } : by } } },
    })
    const data = { about: page, reply: [{ text: 'First', by: { name: 'Noor' } }] } as unknown as Suggestion
    const short = await (await client.shape(withBy(typedShape, { name: 'Person', targetClass: `${EX}Person` }), { container: 'Suggestions' })).create(data)
    const full = await (await client.shape(withBy(suggestionShape), { container: 'Suggestions' })).create(data)

    expect((JSON.parse(short.raw.text) as { reply: unknown[] }).reply).toEqual([{ '@type': 'Reply', text: 'First', by: { '@type': 'Person', name: 'Noor' } }])
    expect((JSON.parse(full.raw.text) as { reply: unknown[] }).reply).toEqual([{
      [`${SCHEMA_ORG}text`]: [{ '@value': 'First' }],
      [`${EX}by`]: [{ [`${SCHEMA_ORG}name`]: [{ '@value': 'Noor' }] }],
    }])
  })

  it('keeps the same through sync', async () => {
    const created = await typed.create({ about: page, reply: [{ text: 'First' }] })
    const sync = openSync(client, typedShape, { ...settings(), container: 'Suggestions' })
    synced.push(sync as Synced<unknown>)
    await sync.ready
    const [row] = [...sync.rows.values()]
    sync.update(row!.key, { reply: [...row!.data.reply!, { text: 'Second' }] })
    await sync.flush()
    expect(sync.status(row!.key)).toBe('synced')
    const triples = await stored(sync.currentKey(row!.key) === row!.key ? created.resource : sync.currentKey(row!.key))
    expect(triples.filter(t => t.predicate === RDF_TYPE && t.object.value === `${DOCS}Reply`)).toHaveLength(2)
  })
})
