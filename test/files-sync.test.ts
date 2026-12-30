import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Parser } from 'n3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LeaderElection, OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import { createClient } from '../src/index.js'
import type { Client } from '../src/client.js'
import type { FileKind } from '../src/files.js'
import { fileCollection } from '../src/files.js'
import { openFileSync, openSync } from '../src/sync.js'
import type { DeviceStore, Synced } from '../src/sync.js'
import type { ShapeBinding } from '../src/shape.js'
import { generateShapeModule } from '../src/typegen.js'
import { atForm } from '../src/shape-iri.js'
import { BASE, DOCUMENT, FakeHypersona, PERSONA, SUGGESTION } from './fake-hypersona.js'

// Every test here runs against test/fake-hypersona.ts: a fixture with no authentication, OAuth, tokens or consent.
// Nothing below is evidence about real authorization.

const DOCS = 'https://hypersona.org/ns/docs#'
const TITLE = 'http://purl.org/dc/terms/title'
const MENTIONS = 'https://schema.org/mentions'

interface Details {
  title: string
  mentions: string[]
}

const documentKind: FileKind<Details> = {
  iri: DOCUMENT,
  name: 'Document',
  mediaType: 'text/markdown',
  details: {
    title: { iri: TITLE, kind: 'string', required: false },
    mentions: { iri: MENTIONS, kind: 'iri', required: false, many: true },
  },
}

interface Reply {
  text: string
  author?: string
  dateCreated?: string
}

interface Suggestion {
  about: string
  after?: string
  reply?: Reply[]
}

/** The part of the binding typegen makes from the recorded Suggestion fixture that these tests use. */
const suggestionShape: ShapeBinding<Suggestion> = {
  package: { slug: 'docs', version: '1.0.0' },
  name: 'Suggestion',
  iri: SUGGESTION,
  targetClass: `${DOCS}Suggestion`,
  properties: {
    about: { iri: 'https://schema.org/about', kind: 'iri', required: true },
    after: { iri: `${DOCS}after`, kind: 'string', required: false, minLength: 1 },
    reply: { iri: `${DOCS}reply`, kind: 'node', required: false, many: true, properties: {
      text: { iri: 'https://schema.org/text', kind: 'string', required: true },
      author: { iri: `${DOCS}author`, kind: 'string', required: false },
      dateCreated: { iri: 'https://schema.org/dateCreated', kind: 'dateTime', required: false },
    }, node: { name: 'Reply', targetClass: `${DOCS}Reply` } },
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

let fake: FakeHypersona
let client: Client
const open: Synced<unknown>[] = []

const settings = () => ({ store: new MemoryStore() as DeviceStore, outbox: new MemoryStore(), leaderElection: leader, onlineDetector: online, refreshEvery: 0, broadcast: false, live: false })

function pages(): Synced<{ body: string } & Partial<Details>> {
  const synced = openFileSync(client, documentKind, { ...settings(), container: 'Docs', folders: true })
  open.push(synced as Synced<unknown>)
  return synced
}

function suggestions(): Synced<Suggestion> {
  const synced = openSync(client, suggestionShape, { ...settings(), anywhere: true })
  open.push(synced as Synced<unknown>)
  return synced
}

const metadataOf = (resource: string) => fake.resources.get(`${resource}/meta`)!.body
const writes = (method: string) => fake.requests.filter(request => request.method === method)

beforeEach(() => {
  fake = new FakeHypersona()
  client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
})

afterEach(() => {
  open.splice(0).forEach(synced => synced.close())
})

describe('files of a kind, synced (fixture server)', () => {
  it('stores a new page as a Markdown file and its title and mentions in its metadata, by the file\'s full IRI', async () => {
    const synced = pages()
    await synced.ready

    const row = synced.insert({ body: '# Shed\n\nA new roof before March.', title: 'Shed plan', mentions: ['https://example.org/person/1'] })
    expect(synced.rows.get(synced.currentKey(row.key))?.data.title).toBe('Shed plan')
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    const [resource, file] = [...fake.resources.entries()].find(([, stored]) => stored.kind === 'data')!
    expect(file.body).toBe('# Shed\n\nA new roof before March.')
    expect(file.mediaType).toBe('text/markdown')
    expect(file.conformsTo).toEqual([DOCUMENT])
    const metadata = metadataOf(resource)
    expect(metadata).toContain(`<${resource}> <http://purl.org/dc/terms/conformsTo> <${DOCUMENT}>`)
    expect(metadata).toContain(`<${resource}> <${TITLE}> "Shed plan"`)
    expect(metadata).toContain(`<${resource}> <${MENTIONS}> <https://example.org/person/1>`)
    expect(metadata).not.toContain('<>')
    expect(synced.rows.get(synced.currentKey(row.key))?.resource).toBe(resource)
  })

  /** A new page whose file is stored and whose first title is refused, while the person gives it another title or not. */
  const titleRefused = async (next?: string) => {
    let isOver = false
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) =>
      !isOver && init?.method === 'PUT' && String(init.body).includes('First title')
        ? new Response(JSON.stringify({ status: 403, detail: 'No access' }), { status: 403, headers: { 'Content-Type': 'application/problem+json' } })
        : fake.fetch(input, init) })
    const synced = pages()
    await synced.ready
    const { key } = synced.insert({ body: 'Text', title: 'First title', mentions: ['https://example.org/first', 'https://example.org/a'] })
    if (next !== undefined) synced.update(key, { title: next })
    await vi.waitFor(() => expect(synced.failures()).toHaveLength(1))
    await synced.flush()
    isOver = true
    const [resource] = [...fake.resources].find(([, { kind, body }]) => kind === 'data' && body === 'Text')!
    const tryAgain = async () => {
      synced.retry(key)
      await vi.waitFor(() => expect(writes('POST').filter(({ body }) => body === 'Text')).toHaveLength(2))
      await synced.flush()
      expect(synced.failures()).toEqual([])
      expect([...fake.resources.values()].filter(({ body }) => body === 'Text')).toHaveLength(1)
      return synced.currentKey(key)
    }
    const details = (iri: string) => new Parser({ baseIRI: resource }).parse(metadataOf(resource)).filter(({ predicate }) => predicate.value === iri).map(({ object }) => object.value)
    return { synced, resource, tryAgain, details }
  }

  it.each([[undefined, 'First title'], ['Next title', 'Next title']])('stores the title of a new page that was refused, changed since to %s (THU-1340)', async (next, title) => {
    const { synced, tryAgain, details } = await titleRefused(next)
    const key = await tryAgain()
    expect(details(TITLE)).toEqual([title])
    expect(details(MENTIONS)).toEqual(['https://example.org/first', 'https://example.org/a'])
    expect(synced.conflict(key)).toBeUndefined()
  })

  it('keeps the title someone else gave a new page since, and asks (THU-1340)', async () => {
    const { synced, resource, tryAgain, details } = await titleRefused()
    fake.update(`${resource}/meta`, `${metadataOf(resource)}\n<${resource}> <${TITLE}> "Better title" .\n`, 'text/turtle')
    const key = await tryAgain()
    expect(details(TITLE)).toEqual(['Better title'])
    expect(details(MENTIONS)).toEqual(['https://example.org/first', 'https://example.org/a'])
    expect(synced.conflict(key)?.mine).toEqual({ title: 'First title' })
  })

  it('replaces the title that an earlier try of this device stored (THU-1340)', async () => {
    const { synced, resource, tryAgain, details } = await titleRefused('Next title')
    fake.update(`${resource}/meta`, `${metadataOf(resource)}\n<${resource}> <${TITLE}> "First title" .\n<${resource}> <${MENTIONS}> <https://example.org/a>, <https://example.org/first> .\n`, 'text/turtle')
    const key = await tryAgain()
    expect(details(TITLE)).toEqual(['Next title'])
    expect(synced.conflict(key)).toBeUndefined()
  })

  it('writes no details again that an earlier try stored, in another order (THU-1340)', async () => {
    const { synced, resource, tryAgain } = await titleRefused()
    fake.update(`${resource}/meta`, `${metadataOf(resource)}\n<${resource}> <${TITLE}> "First title" .\n<${resource}> <${MENTIONS}> <https://example.org/a>, <https://example.org/first> .\n`, 'text/turtle')
    const before = writes('PUT').length
    const key = await tryAgain()
    expect(writes('PUT')).toHaveLength(before)
    expect(synced.conflict(key)).toBeUndefined()
  })

  it('leaves a page that it stored as someone changed it, while the next page of the batch waits (THU-1340)', async () => {
    let isDown = true
    let tries = 0
    client = createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      if (isDown && init?.body === 'Second') {
        tries++
        throw new TypeError('no connection')
      }
      return fake.fetch(input, init)
    } })
    const listeners = new Set<() => void>()
    const detector = { ...online, subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    } }
    const synced = openFileSync(client, documentKind, { ...settings(), onlineDetector: detector, container: 'Docs' })
    open.push(synced as Synced<unknown>)
    await synced.ready
    let key = ''
    synced.batch(() => {
      key = synced.insert({ body: 'First', title: 'First title' }).key
      synced.insert({ body: 'Second', title: 'Second title' })
    })
    await vi.waitFor(() => expect(tries).toBe(1))
    const [resource] = [...fake.resources].find(([, { body }]) => body === 'First')!
    fake.update(`${resource}/meta`, metadataOf(resource).replace('First title', 'Better title'), 'text/turtle')
    isDown = false
    await vi.waitFor(() => {
      listeners.forEach(listener => listener())
      synced.retryNow()
      expect([...fake.resources.values()].some(({ body }) => body === 'Second')).toBe(true)
    })
    await synced.flush()
    await synced.refresh()
    expect(metadataOf(resource)).toContain('Better title')
    expect(synced.conflict(synced.currentKey(key))).toBeUndefined()
    expect([...synced.rows.values()].map(({ data }) => data.title).sort()).toEqual(['Better title', 'Second title'])
  })

  it('stores a refused new page anew when it was removed since (THU-1340)', async () => {
    const { synced, resource } = await titleRefused()
    fake.resources.delete(resource)
    fake.resources.delete(`${resource}/meta`)
    synced.retry(synced.failures()[0]!.key)
    await vi.waitFor(() => expect([...fake.resources.values()].filter(({ body }) => body === 'Text')).toHaveLength(1))
    await synced.flush()
    await synced.refresh()
    expect([...synced.rows.values()].map(({ data }) => data)).toMatchObject([{ body: 'Text', title: 'First title' }])
    expect(synced.failures()).toEqual([])
  })

  it('writes only the metadata for a new title, and only the file for new text', async () => {
    const synced = pages()
    await synced.ready
    const row = synced.insert({ body: 'First words', title: 'Draft' })
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    const before = writes('PUT').length

    synced.update(row.key, { title: 'Plan' })
    await synced.flush()
    const titled = writes('PUT').slice(before)
    expect(titled.map(request => request.url)).toEqual([`${resource}/meta`])
    expect(metadataOf(resource)).toContain('"Plan"')
    expect(metadataOf(resource)).not.toContain('"Draft"')

    synced.update(row.key, { body: 'Second words' })
    await synced.flush()
    const edited = writes('PUT').slice(before + titled.length)
    expect(edited.map(request => request.url)).toEqual([resource])
    expect(edited[0]!.headers.get('If-Match')).toBeTruthy()
    expect(fake.resources.get(resource)!.body).toBe('Second words')
  })

  // Docs stuck on "Saving…" (THU-547): a change made while the earlier change to the same page is still being stored.
  for (const [what, first, second] of [
    ['text, then text', { body: 'Second words' }, { body: 'Third words' }],
    ['text, then a link removed', { body: 'Second words' }, { mentions: [] }],
    ['a link removed, then text', { mentions: [] }, { body: 'Third words' }],
  ] as const) {
    it(`stores the second of two quick changes to one page: ${what}`, async () => {
      let release: () => void = () => undefined
      const gate = new Promise<void>(resolve => { release = resolve })
      let gated = false
      let held = 0
      const slowFetch: typeof fetch = async (input, init) => {
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        if (gated && method === 'PUT' && held++ === 0) await gate
        return fake.fetch(input, init)
      }
      client = createClient({ base: BASE, persona: PERSONA, fetch: slowFetch })
      const synced = pages()
      await synced.ready
      const row = synced.insert({ body: 'First words', title: 'Draft', mentions: ['https://example.org/person/1'] })
      await synced.flush()
      const resource = synced.rows.get(synced.currentKey(row.key))!.resource!

      gated = true
      synced.update(row.key, first)
      for (let i = 0; i < 300 && held === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(held).toBe(1)
      synced.update(row.key, second)
      release()

      for (let i = 0; i < 300 && synced.status(row.key) !== 'synced'; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(synced.status(row.key)).toBe('synced')
      const wanted = { ...first, ...second }
      if ('body' in wanted) expect(fake.resources.get(resource)!.body).toBe(wanted.body)
      if ('mentions' in wanted) expect(metadataOf(resource)).not.toContain('person/1')
      expect(synced.rows.get(synced.currentKey(row.key))?.data.body).toBe('body' in wanted ? wanted.body : 'Second words'.replace('Second', 'First'))
    })
  }

  for (const [what, change] of [['text', { body: 'Typed words' }], ['a title', { title: 'Plan' }]] as const) {
    it(`keeps a change to ${what} made while the new page is still being stored`, async () => {
      let release: () => void = () => undefined
      const gate = new Promise<void>(resolve => { release = resolve })
      let gated = false
      let held = 0
      const slowFetch: typeof fetch = async (input, init) => {
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        if (gated && (method === 'POST' || method === 'PUT') && held++ === 0) await gate
        return fake.fetch(input, init)
      }
      client = createClient({ base: BASE, persona: PERSONA, fetch: slowFetch })
      const synced = pages()
      await synced.ready
      gated = true
      const row = synced.insert({ body: '', title: 'Draft', mentions: ['https://example.org/person/1'] })
      for (let i = 0; i < 300 && held === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
      synced.update(row.key, change)
      release()
      for (let i = 0; i < 200 && synced.status(row.key) !== 'synced'; i++) await new Promise(resolve => setTimeout(resolve, 10))
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(synced.status(row.key)).toBe('synced')
      const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
      if ('body' in change) expect(fake.resources.get(resource)!.body).toBe(change.body)
      if ('title' in change) expect(metadataOf(resource)).toContain('"Plan"')
      expect(synced.rows.get(synced.currentKey(row.key))?.data).toMatchObject(change)
    })
  }

  it('stores a link removed and a text change made together while an earlier change is still being stored', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    let gated = false
    let held = 0
    const slowFetch: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (gated && method === 'PUT' && held++ === 0) await gate
      return fake.fetch(input, init)
    }
    client = createClient({ base: BASE, persona: PERSONA, fetch: slowFetch })
    const synced = pages()
    await synced.ready
    const row = synced.insert({ body: 'First words', title: 'Draft', mentions: ['https://example.org/person/1'] })
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    gated = true
    synced.update(row.key, { body: 'Second words' })
    for (let i = 0; i < 300 && held === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    synced.update(row.key, { mentions: [] })
    synced.update(row.key, { body: 'Third words' })
    release()
    for (let i = 0; i < 200 && synced.status(row.key) !== 'synced'; i++) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(synced.status(row.key)).toBe('synced')
    expect(metadataOf(resource)).not.toContain('person/1')
    expect(fake.resources.get(resource)!.body).toBe('Third words')
  })

  // Folio Slides lost a slide (THU-675): the browser went offline while the new deck or its rename was still being
  // stored, and the slide added offline was then refused as a conflict. Each case names the request during which the
  // browser goes offline, and whether that request still reached the server.
  const cases: [string, boolean, (method: string, url: string) => boolean, boolean][] = [
    ['the file\'s write of the rename, which reached the server', true, (method, url) => method === 'PUT' && !url.endsWith('/meta'), false],
    ['the file\'s write of the rename, which did not reach the server', false, (method, url) => method === 'PUT' && !url.endsWith('/meta'), false],
    ['the metadata write of the rename, which reached the server', true, (method, url) => method === 'PUT' && url.endsWith('/meta'), false],
    ['the read of the metadata before the rename\'s metadata write', false, (method, url) => method === 'GET' && url.endsWith('/meta'), false],
    ['the read back after the rename', true, (() => { let gets = 0; return (method: string) => method === 'GET' && ++gets === 2 })(), false],
    ['the new deck\'s metadata write, with the rename made while the deck was stored', true, (method, url) => method === 'PUT' && url.endsWith('/meta'), true],
    ['the new deck\'s read back, with the rename made while the deck was stored', true, (() => { let gets = 0; return (method: string) => method === 'GET' && ++gets === 2 })(), true],
    ['the rename\'s file write, with the rename made while the deck was stored', true, (method, url) => method === 'PUT' && !url.endsWith('/meta'), true],
  ]
  for (const [during, reaches, cut, renameWhileStored] of cases) {
    it(`keeps a change made offline when the browser went offline during ${during}`, async () => {
      let offline = false
      let watching = false
      let lost = false
      const flakyFetch: typeof fetch = async (input, init) => {
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        const url = input instanceof Request ? input.url : String(input)
        if (offline) throw new TypeError('Failed to fetch')
        if (watching && cut(method, url)) {
          watching = false
          lost = true
          if (reaches) await fake.fetch(input, init)
          offline = true
          throw new TypeError('Failed to fetch')
        }
        return fake.fetch(input, init)
      }
      client = createClient({ base: BASE, persona: PERSONA, fetch: flakyFetch })
      const synced = pages()
      await synced.ready
      if (renameWhileStored) watching = true
      const row = synced.insert({ body: '# Deck\n\n---\n\nOne', title: 'Deck' })
      if (!renameWhileStored) {
        await synced.flush()
        watching = true
      }
      synced.update(row.key, { body: '# Plan\n\n---\n\nOne', title: 'Plan' })
      for (let i = 0; i < 300 && !lost; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(lost).toBe(true)
      synced.update(row.key, { body: '# Plan\n\n---\n\nOne\n\n---\n\nTwo' })
      await new Promise(resolve => setTimeout(resolve, 50))

      offline = false
      synced.retryNow()
      for (let i = 0; i < 500 && (synced.status(row.key) !== 'synced' || synced.pending() > 0); i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(synced.status(row.key)).toBe('synced')
      const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
      expect(fake.resources.get(resource)!.body).toBe('# Plan\n\n---\n\nOne\n\n---\n\nTwo')
      expect(metadataOf(resource)).toContain('"Plan"')
      expect(synced.rows.get(synced.currentKey(row.key))?.data).toMatchObject({ body: '# Plan\n\n---\n\nOne\n\n---\n\nTwo', title: 'Plan' })
    })
  }

  it('keeps the other statements in the metadata when it writes the title', async () => {
    const synced = pages()
    await synced.ready
    const row = synced.insert({ body: 'Text', title: 'One' })
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    const meta = fake.resources.get(`${resource}/meta`)!
    meta.body += `\n<${resource}> <https://schema.org/keywords> "garden"@en .`
    meta.version++

    await synced.refresh()
    synced.update(row.key, { title: 'Two' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    expect(metadataOf(resource)).toContain('"garden"@en')
    expect(metadataOf(resource)).toContain('"Two"')
  })

  it('reads a page saved with the slash form of its kind, and writes the @ form when it updates it (THU-782)', async () => {
    const synced = openFileSync(client, { ...documentKind, iri: atForm(DOCUMENT) }, { ...settings(), container: 'Docs', folders: true })
    open.push(synced as Synced<unknown>)
    await synced.ready
    const other = fake.add({ kind: 'container', parent: fake.root, body: '', mediaType: '' })
    const older = fake.add({ kind: 'data', parent: other, body: 'Saved before', mediaType: 'text/markdown', conformsTo: [DOCUMENT] })
    fake.resources.get(`${older}/meta`)!.body = `<${older}> <http://purl.org/dc/terms/conformsTo> <${DOCUMENT}> .`

    await synced.refresh()
    const row = [...synced.rows.values()].find(found => found.resource === older)!
    expect(row.data.body).toBe('Saved before')
    synced.update(row.key, { title: 'Renamed' })
    await synced.flush()

    expect(synced.status(row.key)).toBe('synced')
    expect(metadataOf(older)).toContain(`<${older}> <http://purl.org/dc/terms/conformsTo> <${atForm(DOCUMENT)}>`)
    expect(metadataOf(older)).not.toContain(`<${DOCUMENT}>`)
  })

  it('reads only the metadata of a page that came along with the search (THU-1209)', async () => {
    const first = pages()
    await first.ready
    first.insert({ body: '# Plan, été', title: 'Plan' })
    await first.flush()
    const resource = [...first.rows.values()][0]!.resource!
    first.close()
    fake.searchDocuments = true
    const before = fake.requests.length

    // A client that got an ordinary page asks for no documents again, so this is another one.
    client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
    const again = openFileSync(client, documentKind, { ...settings(), container: 'Docs' })
    open.push(again as Synced<unknown>)
    await again.ready
    expect([...again.rows.values()].map(row => row.data)).toMatchObject([{ body: '# Plan, été', title: 'Plan' }])
    const read = fake.requests.slice(before).filter(request => request.method === 'GET').map(request => request.url)
    expect(read).toContain(`${resource}/meta`)
    expect(read).not.toContain(resource)
  })

  it('keeps few requests open at once while whole pages come along (THU-1209)', async () => {
    const folder = fake.folder('Docs')
    const made = Array.from({ length: 60 }, (_, i) => fake.add({ kind: 'data', parent: folder, body: `# Page ${i}`, mediaType: 'text/markdown', conformsTo: [DOCUMENT] }))
    for (const resource of made) fake.resources.get(`${resource}/meta`)!.body = `<${resource}> <http://purl.org/dc/terms/conformsTo> <${DOCUMENT}> .\n`
    for (const missing of made.slice(0, 20)) fake.leftOut.add(missing)
    fake.searchDocuments = true
    let now = 0
    let most = 0
    const counted = createClient({
      base: BASE,
      persona: PERSONA,
      fetch: async (input, init) => {
        const counts = made.some(resource => String(input instanceof Request ? input.url : input).startsWith(resource))
        if (counts) most = Math.max(most, ++now)
        await new Promise(resolve => setTimeout(resolve, 2))
        if (counts) now--
        return fake.fetch(input, init)
      },
    })
    const synced = openFileSync(counted, documentKind, { ...settings(), container: 'Docs' })
    open.push(synced as Synced<unknown>)
    await synced.ready
    expect(synced.rows.size).toBe(60)
    expect(most).toBe(6)
  })

  it('merges a title changed elsewhere with text changed here', async () => {
    const synced = pages()
    await synced.ready
    const row = synced.insert({ body: 'Mine', title: 'Old' })
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!
    // Another app renames the page; this device has not read that yet.
    fake.update(`${resource}/meta`, metadataOf(resource).replace('"Old"', '"Renamed elsewhere"'), 'text/turtle')

    synced.update(row.key, { body: 'Mine, edited' })
    await synced.flush()
    await synced.refresh()

    expect(synced.status(row.key)).toBe('synced')
    expect(synced.rows.get(synced.currentKey(row.key))?.data).toMatchObject({ body: 'Mine, edited', title: 'Renamed elsewhere' })
    expect(fake.resources.get(resource)!.body).toBe('Mine, edited')
  })

  it('sees a rename made elsewhere although the file itself did not change', async () => {
    const synced = pages()
    await synced.ready
    const row = synced.insert({ body: 'Text', title: 'Before' })
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!

    fake.update(`${resource}/meta`, metadataOf(resource).replace('"Before"', '"After"'), 'text/turtle')
    await synced.refresh()

    expect(synced.rows.get(synced.currentKey(row.key))?.data.title).toBe('After')
  })

  it('reads pages in folders, and marks a page of the kind found elsewhere', async () => {
    const synced = pages()
    await synced.ready
    const folder = synced.addFolder('Garden')
    synced.insert({ body: 'In the folder', title: 'Beds' }, { folder: folder.key })
    await synced.flush()
    // Another app keeps a page of the same kind in its own container.
    const other = fake.add({ kind: 'container', parent: fake.root, body: '', mediaType: '' })
    const elsewhere = fake.add({ kind: 'data', parent: other, body: 'From another app', mediaType: 'text/markdown', conformsTo: [DOCUMENT] })
    fake.resources.get(`${elsewhere}/meta`)!.body = `<${elsewhere}> <http://purl.org/dc/terms/conformsTo> <${DOCUMENT}> .`

    await synced.refresh()

    const rows = [...synced.rows.values()]
    const inFolder = rows.find(row => row.data.title === 'Beds')!
    expect(inFolder.folder).toBe(synced.currentKey(folder.key))
    expect(inFolder.elsewhere).toBeUndefined()
    const found = rows.find(row => row.resource === elsewhere)!
    expect(found.data.body).toBe('From another app')
    expect(found.elsewhere).toBe(true)
  })

  it('skips a file in the home container that is not of the kind', async () => {
    const synced = pages()
    await synced.ready
    const home = (await fileCollection(client, documentKind, { container: 'Docs' })).container
    fake.add({ kind: 'data', parent: home, body: 'notes', mediaType: 'text/plain' })

    await synced.refresh()

    expect([...synced.rows.values()]).toEqual([])
  })

  it('deletes the file with the version it read', async () => {
    const synced = pages()
    await synced.ready
    const row = synced.insert({ body: 'Gone soon' })
    await synced.flush()
    const resource = synced.rows.get(synced.currentKey(row.key))!.resource!

    synced.remove(row.key)
    await synced.flush()

    expect(fake.resources.has(resource)).toBe(false)
    expect(writes('DELETE').at(-1)!.headers.get('If-Match')).toBe('"1"')
  })
})

describe('a kind found anywhere, with links and nested nodes (fixture server)', () => {
  async function leftByAnAgent(page: string): Promise<string> {
    const folder = fake.add({ kind: 'container', parent: fake.root, body: '', mediaType: '' })
    return fake.add({
      kind: 'data',
      parent: folder,
      mediaType: 'text/turtle',
      conformsTo: [SUGGESTION],
      body: `<urn:uuid:s1> a <${DOCS}Suggestion> ; <https://schema.org/about> <${page}> ; <${DOCS}after> "in February" ;
        <${DOCS}reply> [ <https://schema.org/text> "First" ; <${DOCS}author> "Agent" ] .`,
    })
  }

  it('reads a suggestion wherever it is, with its link and its untyped replies, and makes no container', async () => {
    const resource = await leftByAnAgent(`${BASE}/p/${PERSONA}/r/page`)
    const synced = suggestions()
    await synced.ready

    const [row] = [...synced.rows.values()]
    expect(row?.resource).toBe(resource)
    expect(row?.data).toEqual({ about: `${BASE}/p/${PERSONA}/r/page`, after: 'in February', reply: [{ text: 'First', author: 'Agent' }] })
    expect(writes('POST').filter(request => request.headers.get('Link')?.includes('Container'))).toEqual([])
    expect(() => synced.insert({ about: 'x' })).toThrow(/no home/)
  })

  it('adds a reply as a nested node typed with its shape\'s term and short names, and the link stays a link', async () => {
    const resource = await leftByAnAgent(`${BASE}/p/${PERSONA}/r/page`)
    const synced = suggestions()
    await synced.ready
    const [row] = [...synced.rows.values()]

    synced.update(row!.key, { reply: [...row!.data.reply!, { text: 'Second', dateCreated: '2026-11-19T10:00:00Z' }] })
    await synced.flush()

    expect(synced.status(row!.key)).toBe('synced')
    const written = JSON.parse(fake.resources.get(resource)!.body) as Record<string, unknown>
    expect(written['@type']).toBe('Suggestion')
    expect(written.about).toBe(`${BASE}/p/${PERSONA}/r/page`)
    expect(written.reply).toEqual([
      { '@type': 'Reply', text: 'First', author: 'Agent' },
      { '@type': 'Reply', text: 'Second', dateCreated: '2026-11-19T10:00:00Z' },
    ])
    // The context's Reply terms apply inside each reply, so the values read back as they were written.
    await synced.refresh()
    expect(synced.rows.get(synced.currentKey(row!.key))?.data.reply).toEqual([
      { text: 'First', author: 'Agent' },
      { text: 'Second', dateCreated: '2026-11-19T10:00:00Z' },
    ])
  })
})

describe('typegen on the recorded Suggestion fixture', () => {
  it('binds the link, the several replies and their nested properties as the tests above use them', () => {
    const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'docs-1.0.0', name), 'utf8')) as unknown
    const source = generateShapeModule({ schema: fixture('Suggestion.schema.json'), context: fixture('Suggestion.context.jsonld'), slug: 'docs', version: '1.0.0', iri: SUGGESTION })
    expect(source).toContain('export interface Reply {\n  text: string\n  author?: string\n  dateCreated?: string\n}')
    expect(source).toContain('  reply?: Reply[]')
    expect(source).toContain(`about: ${JSON.stringify(suggestionShape.properties.about)},`)
    expect(source).toContain(`reply: ${JSON.stringify(suggestionShape.properties.reply)},`)
  })
})

describe('the files of a kind as a collection (fixture server)', () => {
  interface Typed {
    due: string
    day: string
    done: boolean
    count: number
    weight: number
    price: string
  }
  const typedKind: FileKind<Typed> = {
    iri: DOCUMENT,
    name: 'Note',
    mediaType: 'text/plain',
    details: {
      due: { iri: 'https://schema.org/endDate', kind: 'dateTime', required: false },
      day: { iri: 'http://purl.org/dc/terms/date', kind: 'date', required: false },
      done: { iri: 'https://schema.org/done', kind: 'boolean', required: false },
      count: { iri: 'https://schema.org/count', kind: 'integer', required: false },
      weight: { iri: 'https://schema.org/weight', kind: 'number', required: false },
      price: { iri: 'https://schema.org/price', kind: 'decimal', required: false },
    },
  }

  it('writes typed literals and reads them back as values, and lists, reads and removes by the collection', async () => {
    const notes = await fileCollection(client, typedKind)
    const made = await notes.create({ body: 'note', due: '2026-12-01T09:00:00Z', day: '2026-12-01', done: true, count: 3, weight: 1.5, price: '12.50' })
    const metadata = metadataOf(made.resource)
    expect(metadata).toContain('"2026-12-01T09:00:00Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>')
    expect(metadata).toContain('"2026-12-01"^^<http://www.w3.org/2001/XMLSchema#date>')
    expect(metadata).toContain('"true"^^<http://www.w3.org/2001/XMLSchema#boolean>')
    expect(metadata).toContain('"3"^^<http://www.w3.org/2001/XMLSchema#integer>')
    expect(metadata).toContain('"12.50"^^<http://www.w3.org/2001/XMLSchema#decimal>')
    expect(made.data).toEqual({ body: 'note', due: '2026-12-01T09:00:00Z', day: '2026-12-01', done: true, count: 3, weight: 1.5, price: '12.50' })

    expect((await notes.list()).map(entity => entity.resource)).toEqual([made.resource])
    expect((await notes.in(notes.container).list()).map(entity => entity.resource)).toEqual([made.resource])
    expect(await notes.readIfChanged(made.resource, made.etag)).toBe('unchanged')
    expect((await notes.metadata(made.resource)).iri).toBe(`${made.resource}/meta`)
    notes.forget()

    await notes.remove(made)
    expect(await notes.list()).toEqual([])
  })

  it('reads a plain entity tag as the body\'s, and reads the file again', async () => {
    const notes = await fileCollection(client, typedKind)
    const made = await notes.create({ body: 'note' })
    const read = await notes.readIfChanged(made.resource, '"0"')
    expect(read).not.toBe('unchanged')
  })

  it('refuses metadata that is not Turtle, and a detail that metadata does not carry', async () => {
    const notes = await fileCollection(client, typedKind)
    const made = await notes.create({ body: 'note' })
    fake.resources.get(`${made.resource}/meta`)!.mediaType = 'application/ld+json'
    await expect(notes.read(made.resource)).rejects.toThrow(/not Turtle/)
    const nodeKind: FileKind<{ nested: string }> = { iri: typedKind.iri, name: typedKind.name, mediaType: typedKind.mediaType, details: { nested: { iri: 'https://schema.org/x', kind: 'node', required: false } } }
    await expect(fileCollection(client, nodeKind))
      .rejects.toThrow(RangeError)
  })

  // THU-1210: the binding typegen makes of Hypersona's Memory (notes 1.1.0) has a choice list in its details.
  const NOTES = 'https://hypersona.org/ns/notes#'
  interface MemoryDetails {
    kind?: 'Preference' | 'Fact' | 'Project' | 'Person'
    about?: string
  }
  const memoryKind: FileKind<MemoryDetails> = {
    iri: DOCUMENT,
    name: 'Memory',
    mediaType: 'text/markdown',
    details: {
      kind: { iri: `${NOTES}memoryKind`, kind: 'enum', required: false, values: { Preference: `${NOTES}Preference`, Fact: `${NOTES}Fact`, Project: `${NOTES}Project`, Person: `${NOTES}Person` } },
      about: { iri: 'https://schema.org/about', kind: 'string', required: false, minLength: 1 },
    },
  }

  it('writes a choice of the details as its address and reads it back by its short name (THU-1210)', async () => {
    const memories = await fileCollection(client, memoryKind)
    const made = await memories.create({ body: 'Likes tea without sugar.', kind: 'Preference', about: 'you' })
    expect(metadataOf(made.resource)).toContain(`<${made.resource}> <${NOTES}memoryKind> <${NOTES}Preference>`)
    expect(made.data).toEqual({ body: 'Likes tea without sugar.', kind: 'Preference', about: 'you' })
    const updated = await memories.update(made, { ...made.data, kind: 'Fact' })
    expect(metadataOf(made.resource)).toContain(`<${NOTES}Fact>`)
    expect(metadataOf(made.resource)).not.toContain(`<${NOTES}Preference>`)
    expect((await memories.read(updated.resource)).data.kind).toBe('Fact')
  })

  it('keeps a choice the binding does not know, as an address or as text, when it writes the details', async () => {
    const memories = await fileCollection(client, memoryKind)
    const made = await memories.create({ body: 'Plays the cello.', about: 'you' })
    const meta = fake.resources.get(`${made.resource}/meta`)!
    meta.body += `<${made.resource}> <${NOTES}memoryKind> <${NOTES}Habit> .\n`
    const read = await memories.read(made.resource)
    expect(read.data.kind).toBe(`${NOTES}Habit`)
    await memories.update(read, { ...read.data, about: 'Anna' })
    expect(metadataOf(made.resource)).toContain(`<${made.resource}> <${NOTES}memoryKind> <${NOTES}Habit>`)
    // A choice stored as text by an app of before reads as it was, and stays text.
    const other = await memories.create({ body: 'Lives in Ghent.' })
    fake.resources.get(`${other.resource}/meta`)!.body += `<${other.resource}> <${NOTES}memoryKind> "somewhere" .\n`
    const text = await memories.read(other.resource)
    expect(text.data.kind).toBe('somewhere')
    await memories.update(text, { ...text.data, about: 'you' })
    expect(metadataOf(other.resource)).toContain(`<${other.resource}> <${NOTES}memoryKind> "somewhere"`)
  })

  it('syncs memories with their kind, and refuses a nested node in the details when the sync is opened', async () => {
    const synced = openFileSync(client, memoryKind, { ...settings(), container: 'Memories' })
    open.push(synced as Synced<unknown>)
    await synced.ready
    const row = synced.insert({ body: 'Runs on Sundays.', kind: 'Fact', about: 'you' })
    await synced.flush()
    expect(synced.status(row.key)).toBe('synced')
    const resource = synced.rows.get(synced.currentKey(row.key))?.resource ?? ''
    expect(metadataOf(resource)).toContain(`<${resource}> <${NOTES}memoryKind> <${NOTES}Fact>`)
    const nodeKind: FileKind<{ nested: string }> = { iri: DOCUMENT, name: 'Memory', mediaType: 'text/markdown', details: { nested: { iri: 'https://schema.org/x', kind: 'node', required: false } } }
    expect(() => openFileSync(client, nodeKind, settings())).toThrow(/nested node, which metadata does not carry/)
    const bare: FileKind<{ kind: string }> = { iri: DOCUMENT, name: 'Memory', mediaType: 'text/markdown', details: { kind: { iri: `${NOTES}memoryKind`, kind: 'enum', required: false } } }
    expect(() => openFileSync(client, bare, settings())).toThrow(/enumeration without its values/)
  })

  /** The subjects and objects of the statements in a file's metadata, as a Turtle reader reads them. */
  const statementsOf = (resource: string) => new Parser({ baseIRI: `${resource}/meta` }).parse(metadataOf(resource))
  const SNEAKY = 'x:a>.<https://victim.example/s><https://schema.org/about><https://victim.example/o>.<x:b><x:c><x:d'

  it('writes back a choice the app left alone as it was read, also text that only looks like an address', async () => {
    const memories = await fileCollection(client, memoryKind)
    for (const text of [SNEAKY, 'work:project', 'constructor']) {
      const made = await memories.create({ body: 'One.' })
      fake.resources.get(`${made.resource}/meta`)!.body += `<${made.resource}> <${NOTES}memoryKind> ${JSON.stringify(text)} .\n`
      const read = await memories.read(made.resource)
      expect(read.data.kind).toBe(text)
      await memories.update(read, { ...read.data, about: 'you' })
      const statements = statementsOf(made.resource)
      expect(statements.every(q => q.subject.value === made.resource)).toBe(true)
      expect(statements.filter(q => q.predicate.value === `${NOTES}memoryKind`).map(q => [q.object.termType, q.object.value])).toEqual([['Literal', text]])
      expect((await memories.read(made.resource)).data).toMatchObject({ kind: text, about: 'you' })
    }
  })

  it('refuses a choice or an address the app sets that metadata cannot carry, before it writes anything', async () => {
    const memories = await fileCollection(client, memoryKind)
    const before = fake.resources.size
    for (const kind of [SNEAKY, 'Preference ', 'two words', 'constructor', '']) {
      await expect(memories.create({ body: 'One.', kind: kind as MemoryDetails['kind'] })).rejects.toThrow(/Memory detail kind must be an absolute address/)
    }
    expect(fake.resources.size).toBe(before)
    const made = await memories.create({ body: 'One.', kind: 'Fact' })
    await expect(memories.update(made, { ...made.data, body: 'Two.', kind: SNEAKY as MemoryDetails['kind'] })).rejects.toThrow(RangeError)
    expect((await memories.read(made.resource)).data).toEqual({ body: 'One.', kind: 'Fact' })
    // An address the binding does not know yet, such as a newer choice, is written as an address.
    const newer = await memories.update(made, { ...made.data, kind: `${NOTES}Habit` as MemoryDetails['kind'] })
    expect(statementsOf(made.resource).find(q => q.predicate.value === `${NOTES}memoryKind`)?.object).toMatchObject({ termType: 'NamedNode', value: `${NOTES}Habit` })
    expect(newer.data.kind).toBe(`${NOTES}Habit`)
    // The same for a detail that holds an address.
    const documents = await fileCollection(client, documentKind)
    const count = fake.resources.size
    await expect(documents.create({ body: '# One', title: 'One', mentions: ['https://example.org/anna', SNEAKY] })).rejects.toThrow(/Document detail mentions must be an absolute address/)
    await expect(documents.create({ body: '# One', title: 'One', mentions: ['anna'] })).rejects.toThrow(RangeError)
    await expect(documents.create({ body: '# One', title: 'One', mentions: ['https://example.org/\u0001'] })).rejects.toThrow(RangeError)
    expect(fake.resources.size).toBe(count)
    const doc = await documents.create({ body: '# One', title: 'One', mentions: ['https://example.org/anna'] })
    await expect(documents.update(doc, { ...doc.data, mentions: ['https://example.org/a b'] })).rejects.toThrow(RangeError)
    expect(statementsOf(doc.resource).every(q => q.subject.value === doc.resource)).toBe(true)
  })

  it('keeps a kind with no details of its own', async () => {
    const plain: FileKind<{ title: string }> = { iri: typedKind.iri, name: typedKind.name, mediaType: typedKind.mediaType }
    const notes = await fileCollection(client, plain)
    const made = await notes.create({ body: 'plain note' })
    expect((await notes.read(made.resource)).raw.text).toBe('plain note')
  })

  it('reads the kind wherever the search finds it, with no container of its own', async () => {
    const before = fake.resources.size
    const anywhere = await fileCollection(client, typedKind, { anywhere: true })
    expect(anywhere.container).toBe(fake.root)
    expect(fake.resources.size).toBe(before)
    await expect(anywhere.create({ body: 'note' })).rejects.toThrow(RangeError)
    expect(fake.resources.size).toBe(before)
  })

  it('refuses a body that is not text', async () => {
    const notes = await fileCollection(client, typedKind)
    await expect(notes.create({ body: { not: 'text' } as unknown as string })).rejects.toThrow(TypeError)
  })
})

describe('a file whose choices were saved with an earlier version of its kind (THU-1241)', () => {
  const GARDEN = 'https://shapehub.org/noor/garden'

  interface Plant {
    spots: string[]
    about: string
  }

  /** The kind as a version of its package describes it, with the choices named under that version's address. */
  const plantOf = (version: string): FileKind<Plant> => ({
    iri: DOCUMENT,
    name: 'Plant',
    mediaType: 'text/markdown',
    details: {
      spots: { iri: `${GARDEN}#spots`, kind: 'enum', required: false, many: true, values: { shade: `${GARDEN}/${version}#Sun-shade`, sun: `${GARDEN}/${version}#Sun-sun`, half: `${GARDEN}/${version}#Sun-half` } },
      about: { iri: 'https://schema.org/about', kind: 'string', required: false },
    },
  })
  const spotsOf = (resource: string) => new Parser({ baseIRI: resource }).parse(metadataOf(resource))
    .filter(q => q.predicate.value === `${GARDEN}#spots`).map(q => q.object.value.slice(GARDEN.length + 1)).sort((one, other) => one.localeCompare(other))

  const saved = async () => (await fileCollection(client, plantOf('1.0.0'))).create({ body: 'fern', spots: ['shade', 'sun'] })

  it('keeps the address of every choice that stays, and writes a new one as the app names it', async () => {
    const { resource } = await saved()
    const plants = await fileCollection(client, plantOf('1.1.0'))
    const read = await plants.read(resource)
    expect(read.data.spots).toEqual(['shade', 'sun'])

    const fewer = await plants.update(read, { ...read.data, spots: ['shade'] })
    expect(spotsOf(resource)).toEqual(['1.0.0#Sun-shade'])
    const more = await plants.update(fewer, { ...fewer.data, spots: ['half', 'shade'] })
    expect(spotsOf(resource)).toEqual(['1.0.0#Sun-shade', '1.1.0#Sun-half'])
    await plants.update(more, { ...more.data, about: 'by the wall' })
    expect(spotsOf(resource)).toEqual(['1.0.0#Sun-shade', '1.1.0#Sun-half'])
  })

  it('does the same in a synced list', async () => {
    const { resource } = await saved()
    const plants = openFileSync(client, plantOf('1.1.0'), { ...settings(), container: 'Plants', anywhere: true })
    open.push(plants as Synced<unknown>)
    await plants.ready
    const row = [...plants.rows.values()].find(each => each.resource === resource)!
    plants.update(row.key, { spots: ['shade'] })
    await plants.flush()
    expect(spotsOf(resource)).toEqual(['1.0.0#Sun-shade'])
  })
})

/** A page with a title and a mention, stored, and its key. */
const storedPage = async () => {
  const synced = pages()
  await synced.ready
  const row = synced.insert({ body: 'Words', title: 'Plan', mentions: ['https://example.org/todo/1'] })
  await synced.flush()
  const key = synced.currentKey(row.key)
  return { synced, key, resource: synced.rows.get(key)!.resource! }
}
const pageIsThere = (resource: string) => fake.resources.has(resource)

describe('a page that is removed', () => {
  it('goes without a question after its last mention was taken off here', async () => {
    const { synced, key, resource } = await storedPage()
    synced.update(key, { mentions: [] })
    synced.remove(key)
    await synced.flush()
    expect(synced.conflict(key)).toBeUndefined()
    expect(pageIsThere(resource)).toBe(false)
  })

  it('goes without a question after someone was mentioned twice here', async () => {
    const { synced, key, resource } = await storedPage()
    synced.update(key, { mentions: ['https://example.org/todo/2', 'https://example.org/todo/1', 'https://example.org/todo/2'] })
    synced.remove(key)
    await synced.flush()
    expect(synced.conflict(key)).toBeUndefined()
    expect(pageIsThere(resource)).toBe(false)
  })

  it.each([[true], [false]])('stays when someone else gave it a new title, read by this tab: %s', async (reads) => {
    const { synced, key, resource } = await storedPage()
    fake.offline = true
    synced.remove(key)
    await new Promise(resolve => setTimeout(resolve, 30))
    fake.offline = false
    fake.update(`${resource}/meta`, metadataOf(resource).replace('"Plan"', '"Their plan"'), 'text/turtle')
    if (reads) await synced.refresh()
    for (let i = 0; i < 100 && synced.pending() > 0; i++) {
      synced.retryNow()
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    expect(synced.pending()).toBe(0)
    expect(pageIsThere(resource)).toBe(true)
    expect(synced.conflict(key)?.kind).toBe('delete')
  })
})
