import { describe, expect, it } from 'vitest'
import { createClient } from '../src/index.js'
import type { Todo } from './generated/todo-1.0.0.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { BASE, FakeHypersona, PERSONA } from './fake-hypersona.js'

// A Hypersona whose ShapeHub has an address of its own (THU-860): the fixture server of test/fake-hypersona.ts, seen
// at https://app.hypersona.org, with a catalog that lists every file at https://shapehub.org. Nothing here is evidence
// about the real server; it shows which addresses the client writes and which it fetches.

const APP = 'https://app.hypersona.org'
const HUB = 'https://shapehub.org'
const LISTED = `${HUB}/hypersona/todo/1.0.0/Todo.context.jsonld`
const WRITTEN = `${HUB}/hypersona/todo@1.0.0/Todo.context.jsonld`
const open: Todo = { name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: '2026-12-04T08:00:00.000Z' }

function hosted(printsHub = true) {
  const fake = new FakeHypersona()
  const asked: string[] = []
  const bodies: string[] = []
  const there = (text: string) => text.replaceAll(APP, BASE)
  const here = (text: string) => text.replaceAll(BASE, APP)
  const doFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    asked.push(url)
    if (!url.startsWith(`${APP}/`)) return new Response('not this server', { status: 404 })
    // The fixture serves the file of a version at the slash address only; the real server serves both spellings.
    const path = there(url).replace('/shapes/todo@1.0.0/', '/shapes/todo/1.0.0/')
    const body = typeof init?.body === 'string' ? init.body : undefined
    if (body !== undefined) bodies.push(body)
    const response = await fake.fetch(path, body === undefined ? init : { ...init, body: there(body) })
    const headers = new Headers(response.headers)
    for (const name of ['Location', 'Link', 'Content-Location']) {
      const value = headers.get(name)
      if (value !== null) headers.set(name, here(value))
    }
    let text = here(await response.text())
    if (printsHub && url === `${APP}/shapes`) text = text.replaceAll(`${APP}/shapes/todo/1.0.0/`, `${HUB}/hypersona/todo/1.0.0/`)
    return new Response(response.status === 204 || response.status === 304 ? null : text, { status: response.status, headers })
  }
  return { fake, asked, bodies, fetch: doFetch }
}

const memory = () => {
  const kept = new Map<string, string>()
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => { kept.set(key, value) },
    removeItem: (key: string) => { kept.delete(key) },
  }
}

describe('a context ShapeHub lists at its own address (THU-860, fixture server)', () => {
  it('is written in a new document at shapehub.org with the version after @, and read from the Hypersona', async () => {
    const server = hosted()
    const todos = await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos' })
    const made = await todos.create(open)
    expect(JSON.parse(server.bodies.at(-1)!)['@context']).toBe(WRITTEN)
    expect((await todos.read(made.resource)).data.name).toBe(open.name)
    expect((await todos.list()).map(todo => todo.data.name)).toEqual([open.name])
    // One origin serves all the app fetches: nothing is asked of shapehub.org.
    expect(server.asked.filter(url => !url.startsWith(`${APP}/`))).toEqual([])
    expect(server.asked).toContain(`${APP}/shapes/todo@1.0.0/Todo.context.jsonld`)
  })

  it('reads a document that names the context at either address and in either spelling', async () => {
    const server = hosted()
    const client = createClient({ base: APP, persona: PERSONA, fetch: server.fetch })
    const todos = await client.shape(todoShape, { container: 'Todos' })
    for (const context of [LISTED, WRITTEN, `${APP}/shapes/todo/1.0.0/Todo.context.jsonld`]) {
      const body = { '@context': context, '@id': '', '@type': 'Todo', 'name': context, 'actionStatus': 'PotentialActionStatus', 'dateCreated': open.dateCreated }
      await client.lws.create(todos.container, JSON.stringify(body), 'application/ld+json', [todoShape.iri])
    }
    expect((await todos.list()).map(todo => todo.data.name).sort()).toEqual([LISTED, WRITTEN, `${APP}/shapes/todo/1.0.0/Todo.context.jsonld`].sort())
    expect(server.asked.filter(url => !url.startsWith(`${APP}/`))).toEqual([])
  })

  it('remembers the shapehub.org context and opens again without looking anything up', async () => {
    const server = hosted()
    const remember = memory()
    await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos', remember })
    expect(JSON.parse([...remember.kept.values()][0]!).context).toBe(WRITTEN)
    server.asked.length = 0
    const again = await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos', remember })
    expect(server.asked).toEqual([`${APP}/shapes/todo@1.0.0/Todo.context.jsonld`])
    await again.create(open)
    expect(JSON.parse(server.bodies.at(-1)!)['@context']).toBe(WRITTEN)
  })

  it('looks up again instead of trusting an entry kept before 0.5.1, which holds the context at the old address', async () => {
    const server = hosted()
    const remember = memory()
    const todos = await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos', remember })
    const [[key, value]] = [...remember.kept.entries()] as [[string, string]]
    remember.kept.clear()
    remember.kept.set(key.replace('hypersona.shape.home.2 ', 'hypersona.shape.home '), JSON.stringify({ ...JSON.parse(value), context: `${APP}/shapes/todo/1.0.0/Todo.context.jsonld` }))
    const again = await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos', remember })
    expect(again.container).toBe(todos.container)
    await again.create(open)
    expect(JSON.parse(server.bodies.at(-1)!)['@context']).toBe(WRITTEN)
  })

  it('refuses a remembered context on a site that is neither this Hypersona nor its ShapeHub', async () => {
    const server = hosted()
    const remember = memory()
    await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos', remember })
    const [[key, value]] = [...remember.kept.entries()] as [[string, string]]
    for (const context of ['https://shapehub.org.evil.example/hypersona/todo@1.0.0/Todo.context.jsonld', 'https://staging.shapehub.org/sam/todo@1.0.0/Todo.context.jsonld', 'https://shapehub.org/elsewhere.jsonld']) {
      remember.kept.set(key, JSON.stringify({ ...JSON.parse(value), context }))
      server.asked.length = 0
      await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos', remember })
      expect(server.asked).toContain(`${APP}/shapes`)
      expect(server.asked.filter(url => !url.startsWith(`${APP}/`))).toEqual([])
      expect(JSON.parse(remember.kept.get(key)!).context).toBe(WRITTEN)
    }
  })

  it('keeps writing the context as listed while the server lists it under its own address', async () => {
    const server = hosted(false)
    const todos = await createClient({ base: APP, persona: PERSONA, fetch: server.fetch }).shape(todoShape, { container: 'Todos' })
    await todos.create(open)
    expect(JSON.parse(server.bodies.at(-1)!)['@context']).toBe(`${APP}/shapes/todo/1.0.0/Todo.context.jsonld`)
  })
})
