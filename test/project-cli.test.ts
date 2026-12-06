import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Parser } from 'n3'
import { describe, expect, it } from 'vitest'
import { assemblePackage, parseManifest } from '../src/manifest.js'
import { relativeStarter, runCli } from '../src/project-cli.js'
import { starter, type ShapesIo } from '../src/shapes-cli.js'
import type { Terminal } from '../src/term.js'
import { matcher, parseVersion } from '../src/versions.js'

const BASE = 'https://hypersona.example'
const SHAPEHUB = 'https://hypersona.org/shapehub'
const fixture = (file: string) => readFileSync(new URL(`../fixtures/todo-1.0.0/${file}`, import.meta.url), 'utf8')

interface Version { slug: string, version: string, developer?: string, shapes: string[] }

const TODO: Version[] = [
  { slug: 'todo', version: '1.0.0', shapes: ['Todo'] },
  { slug: 'todo', version: '1.1.0', shapes: ['Todo'] },
  { slug: 'todo', version: '1.2.0', shapes: ['Todo', 'Status'] },
  { slug: 'todo', version: '2.0.0', shapes: ['Todo', 'Status'] },
  { slug: 'recipes', version: '1.0.0', developer: 'acme', shapes: ['Recipe', 'Todo'] },
]

const iriOf = (v: Version) => (v.developer ? `${BASE}/shapes/${v.developer}/${v.slug}` : `${SHAPEHUB}/${v.slug}`)

/** A fake service: ShapeHub's listing, the catalog, the files of every kind, and the Turtle of one draft. */
function service(versions: Version[] = TODO, base = BASE, iri: (v: Version) => string = iriOf) {
  const urls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const io: ShapesIo = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      expect(new Headers(init?.headers).get('Authorization')).toBeNull()
      expect(init?.redirect).toBe('error')
      if (url === `${base}/shapes`) {
        return Response.json({ packages: versions.map((v) => ({ iri: iri(v), slug: v.slug, version: v.version, ...(v.developer ? { developer: v.developer } : {}), shapes: v.shapes.map((name) => ({ name })) })) })
      }
      if (url === `${base}/api/catalog`) {
        return Response.json({
          packagePicks: [{ address: 'todo', title: 'Todo', description: 'To-dos with a due date, a star and steps.', shapes: ['To-do', 'Status'] }],
          categories: [{ packages: [{ address: 'acme/recipes', title: 'Recipes', description: 'Dishes and what goes in them.', shapes: ['Recipe'] }] }],
        })
      }
      if (url === `${base}/api/catalog/packages/notes`) {
        return Response.json({ shapes: [{ name: 'Note', content: 'file' }, { name: 'Memory', content: 'file' }, { name: 'MemoryDetails', content: 'data' }] })
      }
      if (url.endsWith('.schema.json')) return new Response(fixture('Todo.schema.json'))
      if (url.endsWith('.context.jsonld')) return new Response(fixture('Todo.context.jsonld'))
      if (url === `${base}/shapes/acme/pantry/0.1.0`) {
        return new Response(`<${base}/shapes/acme/pantry/0.1.0#Item> a <https://hypersona.org/sdk/domain#Shape> .\n<${base}/shapes/acme/pantry/0.1.0#Shelf> a <https://hypersona.org/sdk/domain#Shape> .`)
      }
      return new Response(null, { status: 404 })
    }),
    env: { HYPERSONA_BASE_URL: base },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: async () => {},
  }
  return { io, urls, out, err }
}

const app = () => mkdtempSync(join(tmpdir(), 'app-'))
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

describe('hypersona init', () => {
  it('writes a manifest without asking, and never overwrites one', async () => {
    const manifest = join(app(), 'hypersona.json')
    const { io, out, err } = service()
    expect(await runCli(['init', '--manifest', manifest], io)).toBe(0)
    expect(read(manifest)).toEqual({ $schema: 'https://hypersona.org/schemas/hypersona.json/v1.json', manifestVersion: 1 })
    expect(out.at(-1)).toContain('hypersona search')
    expect(err).toEqual([])
    writeFileSync(manifest, '{"manifestVersion": 1, "service": "https://kept.example"}')
    const again = service()
    expect(await runCli(['init', '--manifest', manifest], again.io)).toBe(1)
    expect(again.err[0]).toContain('exists. Nothing was written')
    expect(read(manifest).service).toBe('https://kept.example')
  })

  it('with --publish starts a package whose built Turtle is the starter the server test publishes', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    const { io } = service()
    expect(await runCli(['init', '--manifest', manifest, '--publish', 'recipes', '--developer', 'ruben', '--base', `${BASE}/`], io)).toBe(0)
    const written = parseManifest(readFileSync(manifest, 'utf8'))
    expect(written).toMatchObject({ service: BASE, developer: 'ruben', publish: { name: 'recipes', version: '0.1.0', files: ['shapes/recipes.ttl'] } })
    const shapes = readFileSync(join(dir, 'shapes', 'recipes.ttl'), 'utf8')
    expect(shapes).toBe(relativeStarter())
    // PackagePublishingTest publishes starter(); the package init starts builds to the same statements.
    const built = assemblePackage(written.publish!, [{ file: 'shapes/recipes.ttl', turtle: shapes }], BASE, 'ruben')
    expect(statements(built)).toEqual(statements(starter(BASE, 'ruben', 'recipes')))
  })

  it('refuses names that are not lowercase, and a plain http service', async () => {
    const { io } = service()
    expect(await runCli(['init', '--manifest', join(app(), 'm.json'), '--publish', 'My Package'], io)).toBe(2)
    expect(await runCli(['init', '--manifest', join(app(), 'm.json'), '--base', 'http://hypersona.example'], io)).toBe(2)
  })
})

function statements(turtle: string): string[] {
  return new Parser().parse(turtle).map((q) => `${q.subject.value} ${q.predicate.value} ${q.object.termType}:${q.object.value}`).sort()
}

describe('hypersona search', () => {
  it('matches every word against names, titles, descriptions and kinds, and says how to add each', async () => {
    const { io, out } = service()
    expect(await runCli(['search', 'due', 'date'], io)).toBe(0)
    expect(out).toEqual([
      '  todo  2.0.0  Todo, Status',
      '               To-dos with a due date, a star and steps.',
      '',
      '1 package.',
      '',
      'Next: hypersona add todo',
    ])
    const kinds = service()
    expect(await runCli(['search', 'recipe'], kinds.io)).toBe(0)
    expect(kinds.out[0]).toMatch(/^ {2}acme\/recipes {2}1\.0\.0 {2}/)
  })

  it('answers one JSON object with --json, also when nothing matches', async () => {
    const { io, out } = service()
    expect(await runCli(['search', '--json'], io)).toBe(0)
    const answer = JSON.parse(out.join('\n'))
    expect(answer).toMatchObject({ ok: true, service: BASE, total: 2 })
    expect(answer.results[1]).toEqual({
      package: 'todo', developer: null, title: 'Todo', description: 'To-dos with a due date, a star and steps.', latest: '2.0.0',
      address: `${SHAPEHUB}/todo@2.0.0`, kinds: ['Todo', 'Status'], add: 'hypersona add todo',
    })
    const none = service()
    expect(await runCli(['search', 'spaceship', '--json'], none.io)).toBe(0)
    expect(JSON.parse(none.out.join('\n'))).toMatchObject({ ok: true, total: 0, results: [] })
  })

  it('still searches names and kinds when the catalog does not answer, and honours --limit', async () => {
    const { io, out } = service()
    const plain: ShapesIo = { ...io, fetch: ((url: string, init?: RequestInit) => (String(url).endsWith('/api/catalog') ? Promise.resolve(new Response(null, { status: 503 })) : io.fetch(url, init))) as typeof fetch }
    expect(await runCli(['search', 'status', '--limit', '1'], plain)).toBe(0)
    expect(out.slice(0, 4)).toEqual(['  todo  2.0.0  Todo, Status', '', '1 package.', ''])
  })
})

describe('hypersona add', () => {
  it('adds the package with ^ and its newest version, pins it in the lock file, and pulls every kind', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    const { io, out, err } = service()
    expect(await runCli(['add', 'todo', '--manifest', manifest], io)).toBe(0)
    expect(err).toEqual([])
    expect(read(manifest)).toEqual({
      $schema: 'https://hypersona.org/schemas/hypersona.json/v1.json',
      manifestVersion: 1,
      dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^2.0.0' } },
      generate: { kinds: { Todo: 'todo/Todo', Status: 'todo/Status' } },
    })
    expect(read(join(dir, 'hypersona.lock.json'))).toEqual({
      lockVersion: 1,
      dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^2.0.0', resolved: `${SHAPEHUB}/todo@2.0.0` } },
    })
    expect(readFileSync(join(dir, 'src', 'kinds', 'Todo.ts'), 'utf8')).toContain(`${SHAPEHUB}/todo@2.0.0#Todo`)
    expect(existsSync(join(dir, 'src', 'kinds', 'Status.ts'))).toBe(true)
    expect(out.slice(0, 2)).toEqual(['✓ Added todo ^2.0.0', '  resolved to 2.0.0, 2 kinds added'])
    expect(out).toContain(`  + Todo    ${join(dir, 'src', 'kinds', 'Todo.ts')}`)
    expect(out).toContain(`  + ${join(dir, 'hypersona.lock.json')}  commit it`)
    expect(out.at(-1)).toBe("Next: import { todoShape } from './kinds/Todo.js', then client.shape(todoShape)")
  })

  it('takes a range or one version, and only the kinds named', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    expect(await runCli(['add', 'todo@^1.0', 'Status', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies.todo).toEqual({ package: `${SHAPEHUB}/todo`, version: '^1.0' })
    expect(read(manifest).generate.kinds).toEqual({ Status: 'todo/Status' })
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@1.2.0`)
    expect(existsSync(join(dir, 'src'))).toBe(false)
    expect(await runCli(['add', 'todo@1.1.0', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies.todo.version).toBe('1.1.0')
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@1.1.0`)
    expect(await runCli(['add', 'todo', '--exact', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies.todo.version).toBe('2.0.0')
  })

  it('takes the full address of a kind or of a version, and then pins that exact address', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    expect(await runCli(['add', `${SHAPEHUB}/todo/1.2.0#Status`, '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies).toEqual({ todo: `${SHAPEHUB}/todo@1.2.0` })
    expect(read(manifest).generate.kinds).toEqual({ Status: 'todo/Status' })
    expect(existsSync(join(dir, 'hypersona.lock.json'))).toBe(false)
    // A draft ShapeHub does not list: its kinds come from its Turtle.
    const draft = service()
    expect(await runCli(['add', `${BASE}/shapes/acme/pantry/0.1.0`, '--manifest', manifest, '--no-pull'], draft.io)).toBe(0)
    expect(read(manifest).dependencies.pantry).toBe(`${BASE}/shapes/acme/pantry@0.1.0`)
    expect(read(manifest).generate.kinds).toMatchObject({ Item: 'pantry/Item', Shelf: 'pantry/Shelf' })
  })

  it('leaves out kinds of file, which get no binding, and refuses one named', async () => {
    const notes = [{ slug: 'notes', version: '1.1.0', shapes: ['Note', 'Memory', 'MemoryDetails'] }]
    const manifest = join(app(), 'hypersona.json')
    const { io, out } = service(notes)
    expect(await runCli(['add', 'notes', '--manifest', manifest, '--no-pull'], io)).toBe(0)
    expect(read(manifest).generate.kinds).toEqual({ MemoryDetails: 'notes/MemoryDetails' })
    expect(out).toContain('  · Note, Memory  kinds of file: read and write them with fileCollection, so no binding')
    expect(out).toContain('  · MemoryDetails  not pulled (--no-pull)')
    expect(out.at(-1)).toBe('Next: hypersona pull writes the bindings')
    const named = service(notes)
    expect(await runCli(['add', 'notes', 'Memory', '--manifest', manifest], named.io)).toBe(1)
    expect(named.err[0]).toContain('Memory is a kind of file')
  })

  it('names a binding after its package when another package has a kind of that name', async () => {
    const manifest = join(app(), 'hypersona.json')
    expect(await runCli(['add', 'todo', 'Todo', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(await runCli(['add', 'acme/recipes', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies.recipes).toEqual({ package: `${BASE}/shapes/acme/recipes`, version: '^1.0.0' })
    expect(read(manifest).generate.kinds).toEqual({ Todo: 'todo/Todo', Recipe: 'recipes/Recipe', RecipesTodo: 'recipes/Todo' })
  })

  it('refuses what it cannot add, says why, and writes nothing', async () => {
    const manifest = join(app(), 'hypersona.json')
    const unknown = service()
    expect(await runCli(['add', 'spaceship', '--manifest', manifest], unknown.io)).toBe(1)
    expect(unknown.err[0]).toContain('hypersona search spaceship')
    const kind = service()
    expect(await runCli(['add', 'todo', 'Rocket', '--manifest', manifest], kind.io)).toBe(1)
    expect(kind.err[0]).toBe('✗ todo 2.0.0 has no kind Rocket. Its kinds: Todo, Status.')
    const range = service()
    expect(await runCli(['add', 'todo@^3', '--manifest', manifest], range.io)).toBe(1)
    expect(range.err[0]).toContain('Its versions: 2.0.0, 1.2.0, 1.1.0, 1.0.0')
    expect(existsSync(manifest)).toBe(false)
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: `${BASE}/shapes/acme/todo/1.0.0` } }))
    const clash = service()
    expect(await runCli(['add', 'todo', '--manifest', manifest], clash.io)).toBe(1)
    expect(clash.err[0]).toContain('--as')
    expect(await runCli(['add', 'todo', '--as', 'tasks', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).generate.kinds).toEqual({ Todo: 'tasks/Todo', Status: 'tasks/Status' })
  })

  it('answers --json with what it wrote, and an error object when it fails', async () => {
    const manifest = join(app(), 'hypersona.json')
    const { io, out } = service()
    expect(await runCli(['add', 'todo', '--json', '--manifest', manifest], io)).toBe(0)
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      ok: true, name: 'todo', package: 'todo', version: '2.0.0', resolved: `${SHAPEHUB}/todo@2.0.0`,
      dependency: { package: `${SHAPEHUB}/todo`, version: '^2.0.0' }, kinds: { Todo: 'todo/Todo', Status: 'todo/Status' },
    })
    const failed = service()
    expect(await runCli(['add', 'spaceship', '--json', '--manifest', manifest], failed.io)).toBe(1)
    expect(failed.out).toHaveLength(1)
    expect(JSON.parse(failed.out[0]!)).toMatchObject({ ok: false, error: { code: 'failed' } })
    const usage = service()
    expect(await runCli(['add', '--json'], usage.io)).toBe(2)
    expect(JSON.parse(usage.out[0]!).error.code).toBe('usage')
  })
})

describe('ShapeHub at its own address (THU-860)', () => {
  const APP = 'https://app.hypersona.org'
  const AT_HUB = 'https://shapehub.org'
  /** The hosted service once it prints ShapeHub addresses: every package is {developer}/{slug}, hypersona for its own. */
  const hosted = () => service(TODO, APP, (v) => `${AT_HUB}/${v.developer ?? 'hypersona'}/${v.slug}`)

  it('adds a package by its name at the address ShapeHub lists it, and pulls its files from the service', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    const { io, err, urls } = hosted()
    expect(await runCli(['add', 'todo', '--manifest', manifest], io)).toBe(0)
    expect(err).toEqual([])
    expect(read(manifest).dependencies).toEqual({ todo: { package: `${AT_HUB}/hypersona/todo`, version: '^2.0.0' } })
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${AT_HUB}/hypersona/todo@2.0.0`)
    expect(readFileSync(join(dir, 'src', 'kinds', 'Todo.ts'), 'utf8')).toContain(`${AT_HUB}/hypersona/todo@2.0.0#Todo`)
    // The files are read where the version is registered, which every Hypersona serves.
    expect(urls).toContain(`${APP}/shapes/todo/2.0.0/Todo.schema.json`)
    expect(urls.every((url) => url.startsWith(`${APP}/`))).toBe(true)
  })

  it('keeps a manifest and a lock that name the registered address working, and takes either address typed', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^1.0.0' }, recipes: { package: `${APP}/shapes/acme/recipes`, version: '^1.0.0' } }, generate: { kinds: { Todo: 'todo/Todo', Recipe: 'recipes/Recipe' } } }))
    writeFileSync(join(dir, 'hypersona.lock.json'), JSON.stringify({ lockVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^1.0.0', resolved: `${SHAPEHUB}/todo@1.1.0` } } }))
    const { io, err } = hosted()
    expect(await runCli(['pull', '--manifest', manifest], io)).toBe(0)
    expect(err).toEqual([])
    const lock = read(join(dir, 'hypersona.lock.json')).dependencies
    // The pin stays, and a range the lock did not pin resolves against the listing at its other address.
    expect(lock.todo.resolved).toBe(`${SHAPEHUB}/todo@1.1.0`)
    expect(lock.recipes.resolved).toBe(`${APP}/shapes/acme/recipes@1.0.0`)
    expect(await runCli(['update', '--manifest', manifest], io)).toBe(0)
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@1.2.0`)

    const other = app()
    const typed = hosted()
    expect(await runCli(['add', `${SHAPEHUB}/todo@1.2.0#Todo`, '--manifest', join(other, 'hypersona.json')], typed.io)).toBe(0)
    expect(await runCli(['add', `${AT_HUB}/acme/recipes@1.0.0#Recipe`, '--manifest', join(other, 'hypersona.json')], typed.io)).toBe(0)
    expect(typed.err).toEqual([])
    expect(read(join(other, 'hypersona.json')).dependencies).toEqual({ todo: `${SHAPEHUB}/todo@1.2.0`, recipes: `${AT_HUB}/acme/recipes@1.0.0` })
  })

  it('init --publish starts a package named at ShapeHub\'s address', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    const { io } = hosted()
    expect(await runCli(['init', '--manifest', manifest, '--publish', 'pantry', '--developer', 'noor', '--base', APP], io)).toBe(0)
    const written = parseManifest(readFileSync(manifest, 'utf8'))
    expect(written.publish).toMatchObject({ name: 'pantry', address: 'shapehub' })
    const built = assemblePackage(written.publish!, [{ file: 'shapes/pantry.ttl', turtle: readFileSync(join(dir, 'shapes', 'pantry.ttl'), 'utf8') }], APP, 'noor')
    expect(built).toContain(`<${AT_HUB}/noor/pantry>`)
    expect(statements(built)).toEqual(statements(starter(APP, 'noor', 'pantry')))
  })
})

describe('the lock file', () => {
  const newer = [...TODO, { slug: 'todo', version: '2.1.0', shapes: ['Todo', 'Status'] }, { slug: 'todo', version: '3.0.0', shapes: ['Todo'] }]

  it('keeps pull on the pinned version until update moves it within the range', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    expect(await runCli(['add', 'todo', 'Todo', '--manifest', manifest], service().io)).toBe(0)
    const pulled = service(newer)
    expect(await runCli(['pull', '--manifest', manifest], pulled.io)).toBe(0)
    expect(pulled.urls).not.toContain(`${BASE}/shapes`)
    expect(pulled.urls[0]).toBe(`${BASE}/shapes/todo/2.0.0/Todo.schema.json`)
    const updated = service(newer)
    expect(await runCli(['update', '--manifest', manifest], updated.io)).toBe(0)
    expect(updated.out[0]).toBe('✓ Updated 1 dependency')
    expect(updated.out).toContain('  ~ todo  todo@2.0.0 → todo@2.1.0')
    expect(updated.err).toEqual([])
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@2.1.0`)
    expect(readFileSync(join(dir, 'src', 'kinds', 'Todo.ts'), 'utf8')).toContain(`${SHAPEHUB}/todo@2.1.0#Todo`)
    const major = service(newer)
    expect(await runCli(['update', 'todo@^3', '--manifest', manifest, '--no-pull'], major.io)).toBe(0)
    expect(major.err).toEqual(['! todo moves from major version 2 to 3, which ShapeHub treats as other kinds: people are asked to allow them again, and things saved under 2.x are not found as 3.x.'])
    expect(read(manifest).dependencies.todo.version).toBe('^3')
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@3.0.0`)
  })

  it('pull resolves a range the lock does not pin, and pull --check fails on it instead', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '~1.1.0' } }, generate: { kinds: { Todo: 'todo/Todo' } } }))
    const check = service()
    expect(await runCli(['pull', '--check', '--manifest', manifest], check.io)).toBe(1)
    expect(check.err[0]).toContain('does not pin todo ~1.1.0')
    expect(existsSync(join(dir, 'hypersona.lock.json'))).toBe(false)
    expect(await runCli(['pull', '--manifest', manifest], service().io)).toBe(0)
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@1.1.0`)
    expect(await runCli(['pull', '--check', '--manifest', manifest], service().io)).toBe(0)
  })

  it('trusts a pinned version only when it is a version of the package that the range takes', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    const lockFile = join(dir, 'hypersona.lock.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^1.1.0' } }, generate: { kinds: { Todo: 'todo/Todo' } } }))
    for (const resolved of [`https://elsewhere.example/shapes/todo/1.2.0`, `${SHAPEHUB}/notes/1.2.0`, `${SHAPEHUB}/todo/2.0.0`, `${SHAPEHUB}/todo/1.0.0`, `${SHAPEHUB}/todo/latest`]) {
      writeFileSync(lockFile, JSON.stringify({ lockVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^1.1.0', resolved } } }))
      const check = service()
      expect(await runCli(['pull', '--check', '--manifest', manifest], check.io), resolved).toBe(1)
      expect(check.err[0], resolved).toContain('does not pin todo ^1.1.0')
      const pulled = service()
      expect(await runCli(['pull', '--manifest', manifest], pulled.io), resolved).toBe(0)
      expect(pulled.urls.some((url) => url.startsWith('https://elsewhere.example')), resolved).toBe(false)
      expect(read(lockFile).dependencies.todo.resolved, resolved).toBe(`${SHAPEHUB}/todo@1.2.0`)
    }
  })

  it('pull says so when a range edited by hand moves a dependency to another major version', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    expect(await runCli(['add', 'todo@^1', 'Todo', '--manifest', manifest], service().io)).toBe(0)
    const edited = read(manifest)
    edited.dependencies.todo.version = '^2'
    writeFileSync(manifest, JSON.stringify(edited))
    const pulled = service()
    expect(await runCli(['pull', '--manifest', manifest], pulled.io)).toBe(0)
    expect(pulled.err).toEqual(['! todo moves from major version 1 to 2, which ShapeHub treats as other kinds: people are asked to allow them again, and things saved under 1.x are not found as 2.x.'])
  })

  it('update name@latest writes ^ and the newest version, as add does', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    expect(await runCli(['add', 'todo@^1', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(await runCli(['update', 'todo@latest', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies.todo.version).toBe('^2.0.0')
  })

  it('reads a short name such as constructor as a name, not as a property every object has', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: `${SHAPEHUB}/todo/1.0.0` } }))
    const update = service()
    expect(await runCli(['update', 'constructor', '--manifest', manifest], update.io)).toBe(1)
    expect(update.err[0]).toContain('"dependencies" has no constructor')
    expect(await runCli(['add', 'todo', '--as', 'constructor', '--manifest', manifest, '--no-pull'], service().io)).toBe(0)
    expect(read(manifest).dependencies.constructor).toEqual({ package: `${SHAPEHUB}/todo`, version: '^2.0.0' })
  })

  it('update keeps a dependency pinned to one address unless a range is given', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: `${SHAPEHUB}/todo/1.0.0` } }))
    const kept = service(newer)
    expect(await runCli(['update', '--manifest', manifest], kept.io)).toBe(0)
    expect(kept.out[0]).toBe('✓ Every dependency is up to date')
    expect(kept.out[1]).toBe('  · todo  pinned to todo@1.0.0. Give todo@<range> to move it')
    expect(read(manifest).dependencies.todo).toBe(`${SHAPEHUB}/todo/1.0.0`)
    expect(await runCli(['update', 'todo@^1', '--manifest', manifest], service(newer).io)).toBe(0)
    expect(read(manifest).dependencies.todo).toEqual({ package: `${SHAPEHUB}/todo`, version: '^1' })
    expect(read(join(dir, 'hypersona.lock.json')).dependencies.todo.resolved).toBe(`${SHAPEHUB}/todo@1.2.0`)
  })
})

describe('the command line', () => {
  it('prints the usage for help, and refuses what it does not know', async () => {
    const help = service()
    expect(await runCli(['help'], help.io)).toBe(0)
    expect(help.out[0]).toContain('hypersona add <package>')
    expect(help.out[0]).not.toContain('hypersona shapes pull')
    expect(await runCli(['launch'], service().io)).toBe(2)
    expect(await runCli([], service().io)).toBe(2)
    expect(await runCli(['add', 'todo', '--force'], service().io)).toBe(2)
  })

  it('shows one command\'s help, and for a typo the command that was likely meant', async () => {
    const one = service()
    expect(await runCli(['help', 'release'], one.io)).toBe(0)
    expect(one.out[0]).toMatch(/^Usage: hypersona release /)
    const flag = service()
    expect(await runCli(['add', '--help'], flag.io)).toBe(0)
    expect(flag.out[0]).toMatch(/^Usage: hypersona add /)
    const typo = service()
    expect(await runCli(['publsh'], typo.io)).toBe(2)
    expect(typo.err).toEqual(['✗ hypersona has no command publsh. Did you mean hypersona publish?', '', 'See every command with hypersona help.'])
    const none = service()
    expect(await runCli([], none.io)).toBe(2)
    expect(none.err[0]).toBe('✗ Give a command.')
    const wrong = service()
    expect(await runCli(['add', 'todo', '--force'], wrong.io)).toBe(2)
    expect(wrong.err.slice(0, 3)).toEqual(['✗ That is not how hypersona add is used.', '', expect.stringMatching(/^Usage: hypersona add /)])
    expect(wrong.err.at(-1)).toBe('Docs: https://developer.hypersona.org/apps/read-and-write/')
  })

  it('prints only what went wrong with --quiet', async () => {
    const manifest = join(app(), 'hypersona.json')
    const quiet = service()
    expect(await runCli(['add', 'todo', '--manifest', manifest, '--quiet'], quiet.io)).toBe(0)
    expect(quiet.out).toEqual([])
    expect(read(manifest).dependencies.todo).toBeDefined()
    const failing = service()
    expect(await runCli(['add', 'rocket', '--manifest', manifest, '--quiet'], failing.io)).toBe(1)
    expect(failing.err[0]).toContain('lists no package rocket')
  })

  it('in the rich look shows badges, a spinner while it waits, the next step and the docs page', async () => {
    const manifest = join(app(), 'hypersona.json')
    const spun: string[] = []
    let stopped = 0
    const term: Terminal = {
      look: 'rich', color: true, columns: 80, now: () => 0, started: 0,
      spin: (label) => {
        spun.push(label)
        return () => stopped++
      },
    }
    const { io, out } = service()
    expect(await runCli(['add', 'todo', '--manifest', manifest], { ...io, terminal: () => term })).toBe(0)
    expect(spun).toEqual(['Adding todo'])
    expect(stopped).toBeGreaterThan(0)
    expect(out[0]).toBe('\x1b[1;30;42m ✓ \x1b[0m \x1b[1mAdded todo ^2.0.0\x1b[0m')
    expect(out.at(-2)).toContain('\x1b[1mNext:')
    expect(out.at(-1)).toContain('\x1b]8;;https://developer.hypersona.org/apps/read-and-write/')
    // --plain gives the same words in the quiet look, and no spinner.
    const plain = service()
    let asked: unknown
    expect(await runCli(['search', '--plain'], { ...plain.io, terminal: (flags) => {
      asked = flags
      return { look: 'quiet', color: false, now: () => 0, started: 0 }
    } })).toBe(0)
    expect(asked).toEqual({ plain: true, noColor: false })
    expect(plain.out.at(-1)).toBe('Next: hypersona add <package>')
  })

  it('with colour keeps its own colours whole and drops control characters the service sends', async () => {
    const term = (): Terminal => ({ look: 'rich', color: true, columns: 80, now: () => 0, started: 0 })
    // A colour code that lost its ESC would show as [2m: drop every whole escape, then look for one.
    const bare = (line: string) => /\[\d+(;\d+)*m/.test(line.split(`${String.fromCodePoint(27)}[`).join(''))
    const added = service()
    expect(await runCli(['add', 'todo', '--manifest', join(app(), 'hypersona.json')], { ...added.io, terminal: term })).toBe(0)
    expect(added.out[1]).toBe('  \x1b[2mresolved to 2.0.0, 2 kinds added\x1b[0m')
    expect(added.out.some(bare)).toBe(false)
    const listed = service()
    const hostile: ShapesIo = {
      ...listed.io,
      fetch: (async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith('/api/catalog')) return listed.io.fetch(url, init)
        return Response.json({ packagePicks: [{ address: 'todo', title: 'Todo', description: 'Due\x1b]0;owned\x07 dates\x1b[2J.', shapes: ['To-do'] }] })
      }) as typeof fetch,
    }
    expect(await runCli(['search', 'due'], { ...hostile, terminal: term })).toBe(0)
    expect(listed.out[1]).toContain('Due]0;owned dates[2J.')
    expect(listed.out.join('\n')).not.toContain('\x07')
    expect(listed.out.join('\n')).not.toContain('\x1b]0;')
    expect(listed.out.join('\n')).not.toContain('\x1b[2J')
    expect(listed.out[0]).toContain('\x1b[1mtodo')
  })

  it('init asks for the package and developer in a terminal, and never with flags or without one', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    const questions: string[] = []
    const answers = ['My Pantry', 'pantry', 'noor']
    const term: Terminal = { look: 'rich', color: false, now: () => 0, started: 0, ask: async (question) => {
      questions.push(question)
      return answers.shift() ?? ''
    } }
    const { io, out } = service()
    expect(await runCli(['init', '--manifest', manifest], { ...io, terminal: () => term })).toBe(0)
    expect(questions).toHaveLength(3)
    expect(questions[1]).toContain('Lowercase letters, digits and dashes')
    expect(read(manifest)).toMatchObject({ developer: 'noor', publish: { name: 'pantry' } })
    expect(out[0]).toBe('✓ Started the package pantry 0.1.0')
    const skipped = join(app(), 'hypersona.json')
    const none: Terminal = { ...term, ask: async () => '' }
    expect(await runCli(['init', '--manifest', skipped], { ...service().io, terminal: () => none })).toBe(0)
    expect(read(skipped).publish).toBeUndefined()
    const flagged = join(app(), 'hypersona.json')
    const never: Terminal = { ...term, ask: async () => { throw new Error('init asked although flags were given') } }
    expect(await runCli(['init', '--manifest', flagged, '--developer', 'noor'], { ...service().io, terminal: () => never })).toBe(0)
  })

  it('answers --json with the fields a script needs and the time it took', async () => {
    const manifest = join(app(), 'hypersona.json')
    const { io, out } = service()
    expect(await runCli(['add', 'todo', '--manifest', manifest, '--json'], { ...io, terminal: () => { throw new Error('no terminal for --json') } })).toBe(0)
    const answer = JSON.parse(out.join('\n'))
    expect(answer).toMatchObject({ ok: true, name: 'todo', version: '2.0.0' })
    expect(typeof answer.durationMs).toBe('number')
    expect(answer.messages[0]).toBe('✓ Added todo ^2.0.0')
    expect(answer.messages).not.toContain('')
  })

  it('still runs the older spelling hypersona shapes <command>, whose init writes a package file', async () => {
    const dir = app()
    const manifest = join(dir, 'hypersona.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, dependencies: { todo: `${SHAPEHUB}/todo/1.0.0` }, generate: { kinds: { Todo: 'todo/Todo' } } }))
    expect(await runCli(['shapes', 'pull', '--manifest', manifest], service().io)).toBe(0)
    expect(existsSync(join(dir, 'src', 'kinds', 'Todo.ts'))).toBe(true)
    const file = join(dir, 'recipes.ttl')
    expect(await runCli(['shapes', 'init', file, '--developer', 'ruben', '--package', 'recipes'], service().io)).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(starter(BASE, 'ruben', 'recipes'))
  })
})

describe('versions', () => {
  const takes = (range: string, version: string) => matcher(range)!(parseVersion(version)!)

  it('reads ranges as npm does', () => {
    expect([takes('1.4.0', '1.4.0'), takes('1.4.0', '1.4.1')]).toEqual([true, false])
    expect([takes('^1.4', '1.9.0'), takes('^1.4', '1.3.9'), takes('^1.4', '2.0.0')]).toEqual([true, false, false])
    expect([takes('^0.2.1', '0.2.5'), takes('^0.2.1', '0.3.0'), takes('^0.0.3', '0.0.4')]).toEqual([true, false, false])
    expect([takes('~1.4.2', '1.4.9'), takes('~1.4.2', '1.5.0'), takes('~1', '1.9.9')]).toEqual([true, false, true])
    expect([takes('1.x', '1.7.0'), takes('1.4.x', '1.4.7'), takes('1', '2.0.0'), takes('latest', '9.0.0')]).toEqual([true, true, false, true])
    expect(['>=1.0.0', '1.x.2', 'v1', '^', ''].map((range) => matcher(range) !== undefined)).toEqual([false, false, false, false, true])
  })

  it('lets the manifest hold a package and a range, and refuses one that is not', () => {
    expect(() => parseManifest(JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '^1.4.0' } } }))).not.toThrow()
    expect(() => parseManifest(JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo/1.4.0`, version: '^1.4.0' } } }))).toThrow('without a version')
    expect(() => parseManifest(JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '>=1' } } }))).toThrow('a version or a range')
    expect(() => parseManifest(JSON.stringify({ manifestVersion: 1, dependencies: { todo: { package: `${SHAPEHUB}/todo`, version: '1.0.0', sha: 'x' } } }))).toThrow('"sha"')
  })
})
