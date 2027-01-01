import { describe, expect, it } from 'vitest'
import { createClient, fileCollection } from '../src/index.js'
import type { FileKind } from '../src/files.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { kindPlural } from '../src/plural.js'
import { atForm } from '../src/shape-iri.js'
import { CONTEXT, BASE, DOCUMENT, FakeHypersona, HOMES, PERSONA, SHAPE } from './fake-hypersona.js'

// Against test/fake-hypersona.ts, a fixture with no authentication or consent: it shows what the SDK asks for and what
// it does with the answer, not how the real server decides (HomesResourceTest covers that). The home is always the
// server's own folder; a folder the app made before stays a plain collection that is still read (Laurens, 26 Nov 2026).

const containerPosts = (fake: FakeHypersona) => fake.requests.filter(request => request.method === 'POST'
  && (request.headers.get('Link') ?? '').includes('lws#Container'))
const claims = (fake: FakeHypersona) => fake.requests.filter(request => request.method === 'POST' && request.url === HOMES)
const milk = { name: 'Buy milk', actionStatus: 'PotentialActionStatus' as const, dateCreated: '2026-11-26T08:00:00.000Z' }
const open = (fake: FakeHypersona, container?: string) =>
  createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, container === undefined ? {} : { container })
const memory = () => {
  const kept = new Map<string, string>()
  return { kept, remember: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } }
}

describe('the plural of a kind', () => {
  it('follows the server rule', () => {
    expect(['Memory', 'Todo', 'Box', 'Person', 'Day', 'Match'].map(kindPlural)).toEqual(['Memories', 'Todos', 'Boxes', 'People', 'Days', 'Matches'])
  })
})

describe('the home folder of a shape (THU-759)', () => {
  it('uses the home the server records, and still reads the folder the app made before', async () => {
    const fake = new FakeHypersona({ homes: true })
    const home = fake.folder('Server home')
    const before = fake.folder('Todos')
    fake.homes.set(SHAPE, home)

    const todos = await open(fake)

    expect(todos.container).toBe(home)
    expect(todos.also).toEqual([before])
    expect(claims(fake)).toHaveLength(0)
    expect(containerPosts(fake)).toHaveLength(0)
  })

  it('reads the folder made before on opening, and the first create makes the server home and writes there', async () => {
    const fake = new FakeHypersona({ homes: true })
    const before = fake.folder('Todos')

    const todos = await open(fake)
    expect(todos.container).toBe(before)
    expect(claims(fake)).toHaveLength(0)

    await todos.create(milk)
    await todos.create(milk)

    const home = fake.homes.get(SHAPE)!
    expect(home).not.toBe(before)
    expect(claims(fake).map(claim => JSON.parse(claim.body!))).toEqual([{ shape: atForm(SHAPE) }])
    expect(fake.members(home)).toHaveLength(2)
    expect(fake.members(before)).toHaveLength(0)
    expect(containerPosts(fake)).toHaveLength(0)

    const again = await open(fake)
    expect(again.container).toBe(home)
    expect(again.also).toEqual([before])
  })

  it('finds the folder of SDK 0.1.0 by its old title and by the plural', async () => {
    const fake = new FakeHypersona({ homes: true })
    const home = fake.folder('Server home')
    fake.homes.set(SHAPE, home)
    const old = fake.folder('Todos')

    expect((await open(fake)).also).toEqual([old])
  })

  it('writes into the home an agent made after the app opened, and looks the folder up again next time', async () => {
    const fake = new FakeHypersona({ homes: true })
    fake.folder('Todos')
    const { kept, remember } = memory()
    const todos = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { remember })
    const agents = fake.folder('Memories')
    fake.homes.set(SHAPE, agents)

    const created = await todos.create(milk)

    expect(fake.resources.get(created.resource)?.parent).toBe(agents)
    expect(kept.size).toBe(0)
    expect((await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { remember })).container).toBe(agents)
  })

  it('never claims a home for a folder the app writes to through in()', async () => {
    const fake = new FakeHypersona({ homes: true })
    fake.folder('Todos')
    const other = fake.folder('Errands')

    await (await open(fake)).in(other).create(milk)

    expect(claims(fake)).toHaveLength(0)
  })

  it('reads the folder by the title the app names, and never sends a title or folder to claim', async () => {
    const fake = new FakeHypersona({ homes: true })
    const tasks = fake.folder('Tasks')
    expect((await open(fake, 'Tasks')).container).toBe(tasks)

    const empty = new FakeHypersona({ homes: true })
    const made = await open(empty, 'Tasks')
    expect(JSON.parse(claims(empty)[0]!.body!)).toEqual({ shape: atForm(SHAPE) })
    expect(empty.homes.get(SHAPE)).toBe(made.container)
  })

  it('lets the server make and title a new home when there is nothing to read', async () => {
    const fake = new FakeHypersona({ homes: true })

    const todos = await open(fake)

    expect(JSON.parse(claims(fake)[0]!.body!)).toEqual({ shape: atForm(SHAPE) })
    expect(fake.homes.get(SHAPE)).toBe(todos.container)
    expect(todos.also).toEqual([])
    expect(containerPosts(fake)).toHaveLength(0)
  })

  it('finds the same home on the next open and writes into it', async () => {
    const fake = new FakeHypersona({ homes: true })
    const first = await open(fake)
    const again = await open(fake)

    await again.create(milk)

    expect(again.container).toBe(first.container)
    expect(claims(fake)).toHaveLength(1)
    expect(fake.members(first.container)).toHaveLength(1)
  })

  it('falls back to the titled folder when the grant gives no CREATE on the shape', async () => {
    const fake = new FakeHypersona({ homes: true })
    fake.claimStatus = 403
    const before = fake.folder('Todos')
    const todos = await open(fake)
    await todos.create(milk)
    expect(todos.container).toBe(before)
    expect(fake.members(before)).toHaveLength(1)

    const empty = new FakeHypersona({ homes: true })
    empty.claimStatus = 403
    const made = await open(empty)
    expect(containerPosts(empty)).toHaveLength(1)
    expect(empty.members(empty.root)).toEqual([made.container])
  })

  it('tells which folder is the home of which shape, as the server marks it (THU-761)', async () => {
    const fake = new FakeHypersona({ homes: true })
    const home = fake.folder('Todos')
    const plain = fake.folder('Groceries')
    fake.homes.set(SHAPE, home)

    const containers = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).containers(fake.root)

    expect(containers).toEqual(expect.arrayContaining([
      { container: home, title: 'Todos', homeOf: [SHAPE] },
      { container: plain, title: 'Groceries' },
    ]))
  })

  it('reads every collection the server says holds the kind, whatever its title (THU-762)', async () => {
    const fake = new FakeHypersona({ homes: true })
    const home = fake.folder('Todos')
    fake.homes.set(SHAPE, home)
    const shelf = fake.folder('Errands')
    const list = fake.folder('Saturday', shelf)
    fake.add({ kind: 'data', parent: list, body: '{}', mediaType: 'application/ld+json', conformsTo: ['https://hypersona.org/shapehub/todo/1.2.0#Todo'] })
    fake.folder('Recipes')

    const todos = await open(fake)

    expect(todos.container).toBe(home)
    expect(todos.also).toEqual([shelf])
  })

  it('uses the folder the server marks as the home when it offers no homes endpoint', async () => {
    const fake = new FakeHypersona()
    fake.folder('Todos')
    const marked = fake.folder('Tasks')
    fake.homes.set(SHAPE, marked)

    expect((await open(fake)).container).toBe(marked)
    expect(containerPosts(fake)).toHaveLength(0)
  })

  it('keeps the titled folder against a server that keeps no homes', async () => {
    const fake = new FakeHypersona()
    const before = fake.folder('Todos')

    expect((await open(fake)).container).toBe(before)
  })

  it('opens a kind of file in its home, and reads its folder from before', async () => {
    const fake = new FakeHypersona({ homes: true })
    const home = fake.folder('Documents')
    fake.homes.set(DOCUMENT, home)
    const docs = fake.folder('Docs')
    const kind: FileKind<{ title?: string }> = { iri: DOCUMENT, name: 'Document', mediaType: 'text/markdown', details: { title: { iri: 'http://purl.org/dc/terms/title', kind: 'string', required: false } } }

    const documents = await fileCollection(createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }), kind, { container: 'Docs' })
    expect(documents.container).toBe(home)
    expect(documents.also).toEqual([docs])
  })

  it('claims the server home after a reload when the app opened its folder from before', async () => {
    const fake = new FakeHypersona({ homes: true })
    const before = fake.folder('Todos')
    const { remember } = memory()
    await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { remember })

    const reloaded = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { remember })
    await reloaded.create(milk)

    expect(fake.homes.get(SHAPE)).toBeDefined()
    expect(fake.homes.get(SHAPE)).not.toBe(before)
  })

  describe('kinds opened together (THU-1209)', () => {
    const DOCUMENT_KIND: FileKind<{ title?: string }> = { iri: DOCUMENT, name: 'Document', mediaType: 'text/markdown', details: { title: { iri: 'http://purl.org/dc/terms/title', kind: 'string', required: false } } }
    const asked = (fake: FakeHypersona) => {
      const times = new Map<string, number>()
      for (const { method, url } of fake.requests) times.set(`${method} ${url}`, (times.get(`${method} ${url}`) ?? 0) + 1)
      return times
    }

    it('ask for the catalog, the storage and its folders once', async () => {
      const fake = new FakeHypersona({ homes: true })
      const home = fake.folder('Server home')
      fake.homes.set(SHAPE, home)
      const documents = fake.folder('Documents')
      fake.homes.set(DOCUMENT, documents)
      const before = fake.folder('Todos')
      const client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })

      const [one, two, files] = await Promise.all([client.shape(todoShape), client.shape(todoShape, { container: 'Errands' }), fileCollection(client, DOCUMENT_KIND)])

      expect(one.container).toBe(home)
      expect(one.also).toEqual([before])
      expect(two.container).toBe(home)
      expect(files.container).toBe(documents)
      const times = asked(fake)
      expect(times.get(`GET ${BASE}/shapes`)).toBe(1)
      expect(times.get(`GET ${BASE}/p/${PERSONA}/storage`)).toBe(1)
      expect(times.get(`GET ${fake.root}`)).toBe(1)
      expect([home, documents, before].map(folder => times.get(`HEAD ${folder}`))).toEqual([1, 1, 1])
    })

    it('read a title kept as JSON-LD with a named context, also when a file kind asks first', async () => {
      const fake = new FakeHypersona({ homes: true })
      fake.homes.set(SHAPE, fake.folder('Server home'))
      fake.homes.set(DOCUMENT, fake.folder('Documents'))
      const before = fake.folder('Todos')
      const metadata = fake.resources.get(`${before}/meta`)!
      metadata.mediaType = 'application/ld+json'
      metadata.body = JSON.stringify({ '@context': CONTEXT, '@id': before, 'http://purl.org/dc/terms/title': 'Todos' })
      const client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })

      const [, tasks] = await Promise.all([fileCollection(client, DOCUMENT_KIND), client.shape(todoShape)])

      expect(tasks.also).toEqual([before])
      expect(asked(fake).get(`GET ${fake.root}`)).toBe(1)
    })

    it('ask again once the answer is in', async () => {
      const fake = new FakeHypersona({ homes: true })
      fake.homes.set(SHAPE, fake.folder('Server home'))
      const client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
      await client.shape(todoShape)
      const added = fake.folder('Todos')

      expect((await client.shape(todoShape)).also).toEqual([added])
    })

    it('ask again after a failure', async () => {
      const fake = new FakeHypersona({ homes: true })
      fake.homes.set(SHAPE, fake.folder('Server home'))
      const client = createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch })
      fake.offline = true
      expect((await Promise.allSettled([client.shape(todoShape), client.shape(todoShape)])).map(each => each.status)).toEqual(['rejected', 'rejected'])
      fake.offline = false

      await expect(client.shape(todoShape)).resolves.toBeDefined()
    })

    it('see a folder this client made while an earlier look was under way', async () => {
      const fake = new FakeHypersona({ homes: true })
      fake.homes.set(SHAPE, fake.folder('Server home'))
      let release = () => {}
      const held = new Promise<void>(resolve => { release = resolve })
      let hold = true
      const slow: typeof fetch = async (input, init) => {
        const answer = await fake.fetch(input, init)
        if (hold && new Request(input, init).url === fake.root && new Request(input, init).method === 'GET') await held
        return answer
      }
      const client = createClient({ base: BASE, persona: PERSONA, fetch: slow })
      const first = client.shape(todoShape)
      await expect.poll(() => asked(fake).get(`GET ${fake.root}`)).toBe(1)
      const { container } = await client.createContainer(fake.root, 'Todos')
      hold = false

      expect((await client.shape(todoShape)).also).toEqual([container])
      release()
      expect((await first).also).toEqual([])
    })
  })
})
