import { readFileSync } from 'node:fs'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import { assemblePackage, packageAddress, parseManifest, resolveKind } from '../src/manifest.js'

// The JSON Schema the website serves for editors, at its $id. The CLI reads the manifest with parseManifest; the two
// must agree on what a manifest is, so each example goes through both.
const schema = JSON.parse(readFileSync(new URL('../schema/hypersona.json.v1.json', import.meta.url), 'utf8'))
const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema)

const RECALL = {
  $schema: 'https://hypersona.org/schemas/hypersona.json/v1.json',
  manifestVersion: 1,
  developer: 'laurens',
  publish: { name: 'board', version: '1.0.0', title: 'Board', icon: 'tasks', files: ['shape/board.ttl'] },
  dependencies: { notes: 'https://hypersona.org/shapehub/notes/1.1.0', recipes: 'https://app.hypersona.org/shapes/ruben/recipes/1.0.0' },
  generate: { folder: 'src/kinds', kinds: { Task: 'board/Task', Memory: 'notes/Memory', Recipe: 'recipes/Recipe' } },
}

const accepted = (manifest: unknown) => {
  let parsed = true
  try {
    parseManifest(JSON.stringify(manifest))
  }
  catch {
    parsed = false
  }
  return { parsed, valid: validate(manifest) }
}

describe('hypersona.json', () => {
  it('reads a manifest with all three parts, and the schema accepts it', () => {
    expect(accepted(RECALL)).toEqual({ parsed: true, valid: true })
    expect(accepted({ manifestVersion: 1 })).toEqual({ parsed: true, valid: true })
  })

  it('writes bindings only inside the manifest\'s folder, and the schema agrees (THU-844)', () => {
    const withFolder = (folder: string) => ({ ...RECALL, generate: { ...RECALL.generate, folder } })
    for (const folder of ['src/kinds', 'lib/kinds/', '.', 'kinds', 'a..b/c']) {
      expect(accepted(withFolder(folder)), folder).toEqual({ parsed: true, valid: true })
    }
    for (const folder of ['../elsewhere', 'src/../../out', '..', '/etc/app', 'C:/Users/app', 'src\\kinds', 'src/kinds/..']) {
      expect(accepted(withFolder(folder)), folder).toEqual({ parsed: false, valid: false })
    }
    expect(() => parseManifest(JSON.stringify(withFolder('../elsewhere')))).toThrow(/inside the manifest's folder/)
  })

  it('names a kind by its package, so the same name in two packages does not clash', () => {
    const manifest = parseManifest(JSON.stringify(RECALL))
    expect(resolveKind('board/Task', manifest, 'https://app.hypersona.org', 'laurens')).toBe('https://app.hypersona.org/shapes/laurens/board@1.0.0#Task')
    expect(resolveKind('notes/Memory', manifest, 'https://app.hypersona.org', 'laurens')).toBe('https://hypersona.org/shapehub/notes/1.1.0#Memory')
    expect(resolveKind('recipes/Recipe', manifest, 'https://staging.example', undefined)).toBe('https://app.hypersona.org/shapes/ruben/recipes/1.0.0#Recipe')
    expect(() => resolveKind('board/Task', manifest, 'https://app.hypersona.org', undefined)).toThrow(/developer/)
  })

  it.each([
    ['an unknown version', { manifestVersion: 2 }],
    ['no version', { publish: RECALL.publish }],
    ['an unknown part', { manifestVersion: 1, uses: {} }],
    ['an unknown package field', { manifestVersion: 1, publish: { ...RECALL.publish, slug: 'board' } }],
    ['a package version that is not MAJOR.MINOR.PATCH', { manifestVersion: 1, publish: { ...RECALL.publish, version: '1.0' } }],
    ['a package without files', { manifestVersion: 1, publish: { ...RECALL.publish, files: [] } }],
    ['a dependency with a fragment', { manifestVersion: 1, dependencies: { todo: 'https://hypersona.org/shapehub/todo/1.4.0#Todo' } }],
    ['a dependency without a version', { manifestVersion: 1, dependencies: { todo: 'https://hypersona.org/shapehub/todo' } }],
    ['a dependency name with capitals', { manifestVersion: 1, dependencies: { Todo: 'https://hypersona.org/shapehub/todo/1.4.0' } }],
    ['a kind not written package/Kind', { manifestVersion: 1, generate: { kinds: { Task: '#Task' } } }],
    ['a binding name that is not an identifier', { manifestVersion: 1, generate: { kinds: { 'my-task': 'board/Task' } } }],
    ['no kinds to generate', { manifestVersion: 1, generate: { kinds: {} } }],
  ])('refuses %s, and so does the schema', (_, manifest) => {
    expect(accepted(manifest)).toEqual({ parsed: false, valid: false })
  })

  it.each([
    ['a kind of a package it does not name', { manifestVersion: 1, generate: { kinds: { Task: 'board/Task' } } }],
    ['a dependency named like the published package', { ...RECALL, dependencies: { board: 'https://hypersona.org/shapehub/todo/1.4.0' } }],
  ])('refuses %s, which the schema cannot see', (_, manifest) => {
    expect(accepted(manifest).parsed).toBe(false)
  })

  it('names a package at ShapeHub\'s own address when the manifest says so, and under its Hypersona otherwise (THU-860)', () => {
    const pkg = { name: 'pantry', version: '0.1.0' }
    expect(packageAddress('https://app.hypersona.org', 'noor', pkg).address).toBe('https://app.hypersona.org/shapes/noor/pantry/0.1.0')
    expect(packageAddress('https://app.hypersona.org', 'noor', { ...pkg, address: 'shapehub' })).toEqual({ home: 'https://shapehub.org/noor/pantry', address: 'https://shapehub.org/noor/pantry/0.1.0' })
    expect(packageAddress('https://app.staging.hypersona.org', 'noor', { ...pkg, address: 'shapehub' }).home).toBe('https://staging.shapehub.org/noor/pantry')
    // A Hypersona with no ShapeHub address of its own, such as a local one, serves ShapeHub at {service}/shapes.
    expect(packageAddress('http://localhost:8080', 'noor', { ...pkg, address: 'shapehub' }).home).toBe('http://localhost:8080/shapes/noor/pantry')
    const manifest = { manifestVersion: 1, publish: { ...pkg, files: ['shapes/pantry.ttl'], address: 'shapehub' }, generate: { kinds: { Item: 'pantry/Item' } } }
    expect(accepted(manifest)).toEqual({ parsed: true, valid: true })
    expect(resolveKind('pantry/Item', parseManifest(JSON.stringify(manifest)), 'https://app.hypersona.org', 'noor')).toBe('https://shapehub.org/noor/pantry@0.1.0#Item')
    expect(accepted({ ...manifest, publish: { ...manifest.publish, address: 'service' } })).toEqual({ parsed: false, valid: false })
  })
})

describe('errors keep their cause', () => {
  it('says a manifest that is not JSON is not JSON, and keeps the parse error', () => {
    let thrown: unknown
    try { parseManifest('{ not json') } catch (error) { thrown = error }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toMatch(/^it is not JSON: /u)
    expect((thrown as Error).cause).toBeInstanceOf(SyntaxError)
  })

  it('says package files that are not Turtle are not Turtle, and keeps the parse error', () => {
    const spec = parseManifest(JSON.stringify({ manifestVersion: 1, publish: { name: 'pantry', version: '0.1.0', files: ['shapes/pantry.ttl'] } })).publish!
    let thrown: unknown
    try { assemblePackage(spec, [{ file: 'shapes/pantry.ttl', turtle: '<#A> a .' }], 'https://app.hypersona.org', 'noor') } catch (error) { thrown = error }
    expect((thrown as Error).message).toMatch(/^shapes\/pantry\.ttl is not Turtle: /u)
    expect((thrown as Error).cause).toBeInstanceOf(Error)
  })
})
