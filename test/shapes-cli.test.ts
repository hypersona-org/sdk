import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { atForm } from '../src/shape-iri.js'
import { runShapes, shapeAddress, starter, type ShapesIo } from '../src/shapes-cli.js'
import { generateShapeModule } from '../src/typegen.js'

const BASE = 'https://hypersona.example'
const TOKEN = 'hsp_synthetic'

interface Call { url: string, method?: string, authorization: string | null, contentType: string | null, body: string, redirect: string | undefined }

function io(answer: (call: Call) => Response, env: Record<string, string | undefined> = { HYPERSONA_BASE_URL: `${BASE}/`, HYPERSONA_PUBLISH_TOKEN: TOKEN }) {
  const calls: Call[] = []
  const out: string[] = []
  const err: string[] = []
  const fake: ShapesIo = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const call = { url: String(input), method: init?.method, authorization: headers.get('Authorization'), contentType: headers.get('Content-Type'), body: String(init?.body), redirect: init?.redirect }
      calls.push(call)
      const response = answer(call)
      if (init?.redirect === 'error' && response.status >= 300 && response.status < 400) {
        // What fetch does with redirect: 'error'.
        throw new TypeError('fetch failed')
      }
      return response
    }),
    env,
    out: line => out.push(line),
    err: line => err.push(line),
    sleep: async () => {},
  }
  return { fake, calls, out, err }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function packageFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'shapes-')), 'recipes.ttl')
  writeFileSync(file, starter(BASE, 'ruben', 'recipes'))
  return file
}

describe('hypersona shapes (fake service)', () => {
  it('writes the starter package the server test publishes', () => {
    // PackagePublishingTest publishes this fixture, so the starter stays a package the server accepts.
    expect(starter('http://localhost:8080', 'ruben', 'recipes')).toBe(readFileSync(new URL('../fixtures/starter-package.ttl', import.meta.url), 'utf8'))
  })

  it('check sends the file with the credential and prints where it would go', async () => {
    const file = packageFile()
    const { fake, calls, out, err } = io(() => json(200, { ok: true, slug: 'recipes', version: '0.1.0', address: `${BASE}/shapes/ruben/recipes/0.1.0`, errors: [], hints: [], changes: [] }))
    expect(await runShapes(['shapes', 'check', file], fake)).toBe(0)
    expect(calls).toEqual([{ url: `${BASE}/shapes/checks`, method: 'POST', authorization: `Bearer ${TOKEN}`, contentType: 'text/turtle', body: readFileSync(file, 'utf8'), redirect: 'error' }])
    expect(out.slice(0, 2)).toEqual(['✓ recipes 0.1.0 is fine', `  It would be published at ${BASE}/shapes/ruben/recipes@0.1.0`])
    expect(out.at(-1)).toBe('Next: hypersona publish publishes it')
    expect(err).toEqual([])
  })

  it('check prints every error and hint and exits 1', async () => {
    const { fake, err } = io(() => json(200, {
      ok: false,
      errors: [{ code: 'wrong_package_iri', message: 'The package IRI must be X.' }, { code: 'invalid_version', message: 'Three numbers.' }],
      hints: [{ code: 'no_target_class', message: 'Shape Thing has no class.' }],
    }))
    expect(await runShapes(['shapes', 'check', packageFile()], fake)).toBe(1)
    expect(err).toEqual([
      '✗ The package has 2 errors and 1 hint',
      '  ✗ wrong_package_iri  The package IRI must be X.',
      '  ✗ invalid_version    Three numbers.',
      '  ! no_target_class    Shape Thing has no class.',
      '',
      'Fix the errors, then run hypersona check again.',
      'Docs: https://developer.hypersona.org/shapes/package-terms/',
    ])
  })

  it('publish prints the address and what changed', async () => {
    const { fake, calls, out } = io(() => json(201, {
      ok: true, slug: 'recipes', version: '1.1.0', address: `${BASE}/shapes/ruben/recipes/1.1.0`, previous: '1.0.0', errors: [], hints: [],
      changes: [{ shape: 'Recipe', property: 'servings', change: 'added', was: null, now: 'integer' }, { shape: 'Recipe', property: 'name', change: 'changed', was: 'a', now: 'b' }, { shape: 'Old', property: null, change: 'removed', was: null, now: null }],
    }))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--base', BASE], fake)).toBe(0)
    expect(calls[0]?.url).toBe(`${BASE}/shapes`)
    expect(out).toEqual([
      '✓ Published recipes 1.1.0',
      `  ${BASE}/shapes/ruben/recipes@1.1.0`,
      '  Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.',
      '  Against 1.0.0:',
      '    + Recipe.servings',
      '    ~ Recipe.name      a → b',
      '    - Old',
      '',
      'Next: apps use it with hypersona add recipes',
    ])
  })

  it('publish reports a refusal with its findings, or its sentence and code', async () => {
    const refused = io(() => json(422, { detail: 'The package has 1 error.', code: 'kind_changed', errors: [{ code: 'kind_changed', message: 'Shape Recipe changed its class.' }], hints: [] }))
    expect(await runShapes(['shapes', 'publish', packageFile()], refused.fake)).toBe(1)
    expect(refused.err).toEqual([
      '✗ The service refused the package: 1 error',
      '  ✗ kind_changed  Shape Recipe changed its class.',
      '',
      'Fix the errors, then run hypersona check again.',
      'Docs: https://developer.hypersona.org/shapes/package-terms/',
    ])

    const exists = io(() => json(409, { detail: '1.0.0 is already published. Use 1.0.1 or later.', code: 'version_exists' }))
    expect(await runShapes(['shapes', 'publish', packageFile()], exists.fake)).toBe(1)
    expect(exists.err).toEqual(['✗ 1.0.0 is already published. Use 1.0.1 or later. (version_exists)', '', 'See what version_exists means.', 'Docs: https://developer.hypersona.org/reference/errors/'])

    const plain = io(() => new Response('nope', { status: 502 }))
    expect(await runShapes(['shapes', 'publish', packageFile()], plain.fake)).toBe(1)
    expect(plain.err).toEqual(['✗ The service answered 502.'])

    const down = io(() => { throw new Error('connect refused') })
    expect(await runShapes(['shapes', 'check', packageFile()], down.fake)).toBe(1)
    expect(down.err[0]).toContain('connect refused')
  })

  it('check and publish of a version already out succeed when the package is the same, and fail when it differs', async () => {
    const file = packageFile()
    const turtle = readFileSync(file, 'utf8')
    const address = `${BASE}/shapes/ruben/recipes/0.1.0`
    const serving = (served: string) => io(call => (call.url === address
      ? new Response(served, { headers: { 'Content-Type': 'text/turtle' } })
      : call.url.endsWith('/checks')
        ? json(200, { ok: false, errors: [{ code: 'version_exists', message: '0.1.0 is already published.' }] })
        : json(409, { detail: '0.1.0 is already published.', code: 'version_exists' })))
    for (const command of ['check', 'publish']) {
      const same = serving(turtle.replace(/\n\n/g, '\n'))
      expect(await runShapes(['shapes', command, file], same.fake), command).toBe(0)
      expect(same.out).toEqual(['✓ ruben/recipes@0.1.0 is already published with the same package', '  Nothing to do.'])
      expect(same.calls[1]).toMatchObject({ url: address, authorization: null, redirect: 'error' })
      const changed = serving(turtle.replace('hsd:minCount 1', 'hsd:minCount 0'))
      expect(await runShapes(['shapes', command, file], changed.fake), command).toBe(1)
      expect(changed.err.join('\n')).toContain('raise the version')
    }
  })

  it('sends the credential only to an https address, or to this computer, and follows no redirect', async () => {
    for (const address of ['http://shapes.example', 'ftp://shapes.example', 'shapes.example', 'https://user:secret@shapes.example', 'http://localhost.shapes.example']) {
      const refused = io(() => json(200, {}), { HYPERSONA_BASE_URL: address, HYPERSONA_PUBLISH_TOKEN: TOKEN })
      expect(await runShapes(['shapes', 'publish', packageFile()], refused.fake), address).toBe(2)
      expect(refused.calls).toEqual([])
      expect(refused.err.join('\n')).toContain('https://')
      expect([...refused.err, ...refused.out].join('\n')).not.toContain(TOKEN)
    }
    for (const address of ['https://shapes.example', 'http://localhost:8080', 'http://127.0.0.1:8080']) {
      const sent = io(() => json(200, { ok: true, slug: 'recipes', version: '0.1.0', address: 'x' }), { HYPERSONA_PUBLISH_TOKEN: TOKEN })
      expect(await runShapes(['shapes', 'check', packageFile(), '--base', address], sent.fake), address).toBe(0)
      expect(sent.calls.map(call => [call.url, call.redirect])).toEqual([[`${address}/shapes/checks`, 'error']])
    }
    const moved = io(() => new Response(null, { status: 307, headers: { Location: 'https://elsewhere.example/shapes' } }))
    expect(await runShapes(['shapes', 'publish', packageFile()], moved.fake)).toBe(1)
    expect(moved.calls).toHaveLength(1)
    expect(moved.err.join('\n')).toContain('Cannot reach')
    expect([...moved.err, ...moved.out].join('\n')).not.toContain(TOKEN)
  })

  it('refuses wrong usage before it calls the service', async () => {
    for (const argv of [[], ['shapes'], ['shapes', 'delete', 'x.ttl'], ['shapes', 'init'], ['shapes', 'pull', 'x.json'], ['shapes', 'pull', '--bogus'], ['shapes', 'check', '--base'], ['shapes', 'check', 'x.ttl', '--bogus', '1'], ['shapes', 'check', 'x.ttl', '--base']]) {
      const { fake, calls, err } = io(() => json(200, {}))
      expect(await runShapes(argv, fake)).toBe(2)
      expect(err[0]).toMatch(/^✗ /)
      expect(err.join('\n')).toContain('hypersona help')
      expect(calls).toEqual([])
    }
    const noToken = io(() => json(200, {}), { HYPERSONA_BASE_URL: BASE })
    expect(await runShapes(['shapes', 'check', packageFile()], noToken.fake)).toBe(2)
    expect(noToken.err[0]).toBe(`✗ Set HYPERSONA_PUBLISH_TOKEN to a publish key. You make one, signed in, at ${BASE}/admin/developer/publish-keys`)
    const noFile = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'check', '/nonexistent/recipes.ttl'], noFile.fake)).toBe(2)
    expect([...noToken.calls, ...noFile.calls]).toEqual([])
  })

  it('init writes a starter package for the address and never overwrites', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'shapes-')), 'recipes.ttl')
    const { fake, out, calls } = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'init', file, '--developer', 'ruben', '--package', 'recipes'], fake)).toBe(0)
    const written = readFileSync(file, 'utf8')
    expect(written).toContain(`<${BASE}/shapes/ruben/recipes> a hsd:Package`)
    expect(written).toContain(`@prefix :       <${BASE}/shapes/ruben/recipes/0.1.0#> .`)
    expect(out).toEqual([`✓ Wrote ${file}`, '', `Next: edit it, then run hypersona check ${file}`])
    expect(await runShapes(['shapes', 'init', file, '--developer', 'ruben', '--package', 'recipes'], fake)).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(written)
    expect(await runShapes(['shapes', 'init', file + '2', '--developer', 'Ruben', '--package', 'recipes'], fake)).toBe(2)
    expect(await runShapes(['shapes', 'init', file + '3', '--developer', 'ruben'], fake)).toBe(2)
    expect(calls).toEqual([])
  })

  const BOARD = `@prefix hsd: <https://hypersona.org/sdk/domain#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix bd: <vocab#> .

<#Task> a hsd:Shape ; hsd:name "Task" ; hsd:targetClass bd:Task ; hsd:property <#Task-status> .
<#Task-status> a hsd:Property ; rdfs:label "status" ; hsd:path bd:status ; hsd:enumeration <#TaskStatus> ; hsd:minCount 1 ; hsd:maxCount 1 .
<#TaskStatus> a hsd:Enumeration ; hsd:member bd:Open, bd:Done .
`
  function project(manifest: Record<string, unknown>, files: Record<string, string> = { 'shape/board.ttl': BOARD }): string {
    const dir = mkdtempSync(join(tmpdir(), 'manifest-'))
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), text)
    }
    writeFileSync(join(dir, 'hypersona.json'), JSON.stringify({ manifestVersion: 1, ...manifest }))
    return join(dir, 'hypersona.json')
  }
  const PACKAGE = { name: 'board', version: '1.0.0', title: 'Board', icon: 'tasks', files: ['shape/board.ttl'] }
  const ACCOUNT = (developer: string) => (call: Call) => (call.body === ''
    ? json(200, { ok: false, developer, errors: [{ code: 'invalid_package', message: 'empty' }] })
    : json(200, { ok: true, slug: 'board', version: '1.0.0', address: `${BASE}/shapes/${developer}/board/1.0.0` }))

  it('check builds the package the manifest describes, under the credential\'s developer name', async () => {
    const manifest = project({ publish: PACKAGE })
    const { fake, calls, err } = io(ACCOUNT('ruben'))
    expect(await runShapes(['shapes', 'check', '--manifest', manifest], fake)).toBe(0)
    expect(err).toEqual([])
    expect(calls.map(c => c.url)).toEqual([`${BASE}/shapes/checks`, `${BASE}/shapes/checks`])
    expect(calls.every(c => c.authorization === `Bearer ${TOKEN}` && c.redirect === 'error')).toBe(true)
    const sent = calls[1]!.body
    const home = `${BASE}/shapes/ruben/board`
    expect(sent).toContain(`<${home}> a hsd:Package`)
    expect(sent).toContain('hsd:slug "board"')
    expect(sent).toContain('hsd:packageVersion "1.0.0"')
    expect(sent).toContain('hsd:icon "tasks"')
    expect(sent).toContain(`@prefix : <${home}/1.0.0#>.`)
    expect(sent).toContain(`@prefix bd: <${home}/vocab#>.`)
    expect(sent).toContain('hsd:targetClass bd:Task')
    expect(sent).not.toContain('<#')
    expect(sent).toMatch(/hsd:contains :Task, :TaskStatus/)
  })

  it('stops when the manifest names another developer than the credential publishes under', async () => {
    const manifest = project({ developer: 'laurens', publish: PACKAGE })
    const { fake, calls, err } = io(ACCOUNT('ruben'))
    expect(await runShapes(['shapes', 'publish', '--manifest', manifest], fake)).toBe(2)
    expect(calls).toHaveLength(1)
    expect(err.join('\n')).toContain('publishes under ruben')
  })

  it('build writes the package without sending anything', async () => {
    const manifest = project({ developer: 'ruben', publish: PACKAGE })
    const out = join(dirname(manifest), 'shape', 'built.ttl')
    const { fake, calls } = io(() => json(500, {}), {})
    expect(await runShapes(['shapes', 'build', '--manifest', manifest, '--out', out], fake)).toBe(0)
    expect(calls).toEqual([])
    expect(readFileSync(out, 'utf8')).toContain('<https://app.hypersona.org/shapes/ruben/board> a hsd:Package')
    expect(await runShapes(['shapes', 'build', '--manifest', manifest, '--base', BASE, '--developer', 'ana', '--out', out], fake)).toBe(0)
    expect(readFileSync(out, 'utf8')).toContain(`<${BASE}/shapes/ana/board> a hsd:Package`)
  })

  it('refuses a package file that declares its own package, or holds no shape', async () => {
    const declared = project({ developer: 'ruben', publish: PACKAGE }, { 'shape/board.ttl': `${BOARD}<> a <https://hypersona.org/sdk/domain#Package> .\n` })
    const empty = project({ developer: 'ruben', publish: PACKAGE }, { 'shape/board.ttl': '@prefix hsd: <https://hypersona.org/sdk/domain#> .\n' })
    for (const manifest of [declared, empty]) {
      const { fake, err } = io(() => json(500, {}), {})
      expect(await runShapes(['shapes', 'build', '--manifest', manifest], fake)).toBe(2)
      expect(err.join('\n')).toMatch(/hsd:Package|no hsd:Shape/)
    }
  })

  it('refuses a manifest version it does not know, and unknown fields', async () => {
    for (const manifest of [{ manifestVersion: 2 }, { manifestVersion: undefined }, { manifestVersion: 1, publishes: 'x.ttl' }, { manifestVersion: 1, publish: { ...PACKAGE, slug: 'x' } }, { manifestVersion: 1, uses: {} }, { manifestVersion: 1, generate: { kinds: { Todo: 'todo/Todo' } } }, { manifestVersion: 1, dependencies: { todo: 'https://hypersona.org/shapehub/todo/1.4.0#Todo' } }, { manifestVersion: 1, publish: PACKAGE, dependencies: { board: 'https://hypersona.org/shapehub/todo/1.4.0' } }]) {
      const dir = mkdtempSync(join(tmpdir(), 'manifest-'))
      writeFileSync(join(dir, 'hypersona.json'), JSON.stringify(manifest))
      const { fake, calls, err } = io(() => json(200, {}))
      expect(await runShapes(['shapes', 'check', '--manifest', join(dir, 'hypersona.json')], fake)).toBe(2)
      expect(calls).toEqual([])
      expect(err.join('\n')).toContain('is not a manifest')
    }
  })

  it('check without a file and without a package in the manifest names what to give', async () => {
    const manifest = project({ dependencies: { todo: 'https://hypersona.org/shapehub/todo/1.4.0' }, generate: { kinds: { Todo: 'todo/Todo' } } })
    const { fake, calls, err } = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'check', '--manifest', manifest], fake)).toBe(2)
    expect(calls).toEqual([])
    expect(err.join('\n')).toContain('"publish"')
  })

  it('publish --draft puts the package at the address of its version, and check --draft says what it would do', async () => {
    const address = `${BASE}/shapes/ruben/recipes/0.1.0`
    const draft = { ok: true, slug: 'recipes', version: '0.1.0', address, errors: [], hints: [], changes: [] }
    const saved = io(call => (call.method === 'PUT' ? json(201, { ...draft, draft: true, replacesDraft: false }) : json(200, { ...draft, replacesDraft: false })))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--draft'], saved.fake)).toBe(0)
    expect(saved.calls.map(c => `${c.method} ${c.url}`)).toEqual([`POST ${BASE}/shapes/checks`, `PUT ${address}`])
    expect(saved.calls.every(c => c.authorization === `Bearer ${TOKEN}` && c.contentType === 'text/turtle' && c.redirect === 'error')).toBe(true)
    expect(saved.calls[1]?.body).toBe(saved.calls[0]?.body)
    expect(saved.out).toEqual([
      '✓ Saved recipes 0.1.0 as a draft',
      `  ${atForm(address)}`,
      '  Only your own account can use it. Publishing it with --draft again replaces it.',
      '',
      'Next: hypersona release fixes this version for good',
    ])

    const replaced = io(call => (call.method === 'PUT' ? json(200, { ...draft, draft: true, replacesDraft: true }) : ACCOUNT('ruben')(call)))
    expect(await runShapes(['shapes', 'publish', '--draft', '--base', BASE, '--manifest', project({ publish: PACKAGE })], replaced.fake)).toBe(0)
    expect(replaced.calls.map(c => `${c.method} ${c.url}`)).toEqual([`POST ${BASE}/shapes/checks`, `POST ${BASE}/shapes/checks`, `PUT ${BASE}/shapes/ruben/board/1.0.0`])
    expect(replaced.out.slice(0, 2)).toEqual(['✓ Replaced the draft of recipes 0.1.0', `  ${atForm(address)}`])

    // A package with an error is never put, and the credential never goes to an address outside the service.
    const broken = io(() => json(200, { ...draft, ok: false, errors: [{ code: 'invalid_version', message: 'Not a version' }] }))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--draft'], broken.fake)).toBe(1)
    expect(broken.calls.map(c => c.method)).toEqual(['POST'])
    expect(broken.err.slice(0, 2)).toEqual(['✗ recipes 0.1.0 has 1 error', '  ✗ invalid_version  Not a version'])
    const elsewhere = io(() => json(200, { ...draft, address: 'https://elsewhere.example/shapes/ruben/recipes/0.1.0' }))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--draft'], elsewhere.fake)).toBe(1)
    expect(elsewhere.calls.map(c => c.url)).toEqual([`${BASE}/shapes/checks`])
    expect(elsewhere.err.join('\n')).toContain('Nothing was saved')

    const checked = io(() => json(200, { ...draft, replacesDraft: true }))
    expect(await runShapes(['shapes', 'check', packageFile(), '--draft'], checked.fake)).toBe(0)
    expect(checked.calls.map(c => `${c.method} ${c.url}`)).toEqual([`POST ${BASE}/shapes/checks`])
    expect(checked.out).toEqual(['✓ recipes 0.1.0 is fine', `  It would replace your draft at ${atForm(address)}`, '', 'Next: hypersona publish --draft saves it'])
    const fresh = io(() => json(200, { ...draft, replacesDraft: false }))
    expect(await runShapes(['shapes', 'check', packageFile(), '--draft'], fresh.fake)).toBe(0)
    expect(fresh.out.slice(0, 2)).toEqual(['✓ recipes 0.1.0 is fine', `  It would be saved as a draft at ${atForm(address)}`])

    // Without --draft, a draft at that version is fixed with the package that is sent.
    const fixed = io(() => json(201, { ...draft, draft: false, replacesDraft: true }))
    expect(await runShapes(['shapes', 'publish', packageFile()], fixed.fake)).toBe(0)
    expect(fixed.calls.map(c => `${c.method} ${c.url}`)).toEqual([`POST ${BASE}/shapes`])
    expect(fixed.out.slice(0, 2)).toEqual(['✓ Published recipes 0.1.0', `  ${atForm(address)}, in place of your draft there`])
    const wouldFix = io(() => json(200, { ...draft, draft: false, replacesDraft: true }))
    expect(await runShapes(['shapes', 'check', packageFile()], wouldFix.fake)).toBe(0)
    expect(wouldFix.out.slice(0, 2)).toEqual(['✓ recipes 0.1.0 is fine', `  It would be published at ${atForm(address)}, in place of your draft there`])
  })

  it('release patches the status of the manifest\'s package, or of the package and version named, to published', async () => {
    const address = `${BASE}/shapes/ruben/board/1.0.0`
    const version = (body: object) => (call: Call) => (call.method === 'PATCH' ? json(200, body) : ACCOUNT('ruben')(call))
    const released = io(version({ developer: 'ruben', slug: 'board', version: '1.0.0', address, status: 'published', review: 'in_review' }))
    expect(await runShapes(['shapes', 'release', '--manifest', project({ publish: PACKAGE })], released.fake)).toBe(0)
    expect(released.calls[0]).toMatchObject({ url: `${BASE}/shapes/checks`, method: 'POST', body: '' })
    expect(released.calls[1]).toEqual({ url: address, method: 'PATCH', authorization: `Bearer ${TOKEN}`, contentType: 'application/merge-patch+json', body: '{"status":"published"}', redirect: 'error' })
    expect(released.calls).toHaveLength(2)
    expect(released.out).toEqual([
      '✓ Released board 1.0.0',
      `  ${atForm(address)}`,
      '  It never changes from here. Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.',
      '',
      'Next: apps use it with hypersona add ruben/board',
    ])
    expect(released.err).toEqual([])

    const version404 = (call: Call) => (call.method === 'PATCH' ? json(404, { detail: 'You have no draft or version at ruben/board/1.0.0', code: 'no_such_version' }) : ACCOUNT('ruben')(call))
    const named = io(version({ address: `${BASE}/shapes/ruben/recipes/2.0.0`, status: 'published', review: 'reviewed' }))
    expect(await runShapes(['shapes', 'release', '--package', 'recipes', '--version', '2.0.0', '--base', BASE], named.fake)).toBe(0)
    expect(named.calls[1]?.url).toBe(`${BASE}/shapes/ruben/recipes/2.0.0`)
    expect(named.out[2]).toContain('Hypersona reviewed it')

    const missing = io(version404)
    expect(await runShapes(['shapes', 'release', '--manifest', project({ publish: PACKAGE })], missing.fake)).toBe(1)
    expect(missing.err[0]).toBe('✗ You have no draft or version at ruben/board/1.0.0 (no_such_version)')
    const unreachable = io(() => { throw new TypeError('fetch failed') })
    expect(await runShapes(['shapes', 'release', '--manifest', project({ publish: PACKAGE })], unreachable.fake)).toBe(1)
    expect(unreachable.err[0]).toContain(`Cannot reach ${BASE}`)
  })

  it('status says whether a version is a draft or published, reading it by address without the credential', async () => {
    const address = `${BASE}/shapes/ruben/board/1.0.0`
    const answer = (body: object, status = 200) => (call: Call) => (call.method === undefined || call.method === 'GET' ? json(status, body) : ACCOUNT('ruben')(call))
    const draft = io(answer({ developer: 'ruben', slug: 'board', version: '1.0.0', address, sha256: 'abc123', status: 'draft', reviewed: false }))
    expect(await runShapes(['shapes', 'status', '--manifest', project({ publish: PACKAGE })], draft.fake)).toBe(0)
    expect(draft.calls[0]).toMatchObject({ url: `${BASE}/shapes/checks`, method: 'POST' })
    expect(draft.calls[1]).toMatchObject({ url: address, authorization: null, redirect: 'error' })
    expect(draft.calls).toHaveLength(2)
    expect(draft.out).toEqual([
      '✓ board 1.0.0 is a draft',
      `  ${atForm(address)}`,
      '  Only your own account can use it, and publishing it with --draft again replaces it.',
      '',
      'Next: hypersona release --package board --version 1.0.0 fixes it for good',
    ])

    const reviewed = io(answer({ developer: 'ruben', slug: 'recipes', version: '2.0.0', address: `${BASE}/shapes/ruben/recipes/2.0.0`, sha256: 'abc123', status: 'published', reviewed: true }))
    expect(await runShapes(['shapes', 'status', '--package', 'recipes', '--version', '2.0.0'], reviewed.fake)).toBe(0)
    expect(reviewed.calls[1]?.url).toBe(`${BASE}/shapes/ruben/recipes/2.0.0`)
    expect(reviewed.out).toEqual(['✓ recipes 2.0.0 is published', `  ${BASE}/shapes/ruben/recipes@2.0.0`, '  It never changes. Hypersona reviewed it, so it is listed for everyone.'])
    const waiting = io(answer({ developer: 'ruben', slug: 'board', version: '1.0.0', address, sha256: 'abc123', status: 'published', reviewed: false }))
    expect(await runShapes(['shapes', 'status', '--manifest', project({ publish: PACKAGE })], waiting.fake)).toBe(0)
    expect(waiting.out[2]).toContain('after Hypersona reviews it')

    const missing = io(answer({ detail: 'ShapeHub holds no package ruben/board 1.0.0', code: 'not_found' }, 404))
    expect(await runShapes(['shapes', 'status', '--manifest', project({ publish: PACKAGE })], missing.fake)).toBe(1)
    expect(missing.err[0]).toContain('ShapeHub holds no package')

    for (const argv of [['shapes', 'status', 'board.ttl'], ['shapes', 'status', '--draft'], ['shapes', 'status', '--package', 'board']]) {
      const wrong = io(() => { throw new Error('nothing is sent') })
      expect(await runShapes(argv, wrong.fake)).toBe(2)
      expect(wrong.calls).toEqual([])
    }
  })

  it('release and --draft refuse wrong usage before anything is sent', async () => {
    const manifest = project({ publish: PACKAGE })
    for (const argv of [['shapes', 'release', 'recipes.ttl'], ['shapes', 'release', '--draft'], ['shapes', 'pull', '--draft'], ['shapes', 'build', '--draft'], ['shapes', 'check', 'x.ttl', '--version', '1.0.0']]) {
      const { fake, calls, err } = io(() => json(200, {}))
      expect(await runShapes(argv, fake)).toBe(2)
      expect(err[0]).toMatch(/^✗ That is not how hypersona (release|pull|build|check) is used\.$/)
      expect(err.some((line) => line.startsWith('Usage: hypersona '))).toBe(true)
      expect(calls).toEqual([])
    }
    const half = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'release', '--package', 'recipes', '--manifest', manifest], half.fake)).toBe(2)
    expect(half.err[0]).toContain('both --package and --version')
    const nothing = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'release', '--manifest', project({ dependencies: {} })], nothing.fake)).toBe(2)
    expect(nothing.err[0]).toContain('"publish"')
    expect(await runShapes(['shapes', 'release', '--manifest', '/nonexistent/hypersona.json'], nothing.fake)).toBe(2)
    const noToken = io(() => json(200, {}), { HYPERSONA_BASE_URL: BASE })
    expect(await runShapes(['shapes', 'release', '--manifest', manifest], noToken.fake)).toBe(2)
    const plain = io(() => json(200, {}), { HYPERSONA_BASE_URL: 'http://hypersona.example', HYPERSONA_PUBLISH_TOKEN: TOKEN })
    expect(await runShapes(['shapes', 'release', '--manifest', manifest], plain.fake)).toBe(2)
    expect([...half.calls, ...nothing.calls, ...noToken.calls, ...plain.calls]).toEqual([])
  })

  it('check never takes the address from the manifest, so the credential goes only where the caller says', async () => {
    const manifest = project({ service: 'https://elsewhere.example', publish: PACKAGE })
    const { fake, calls, err } = io(() => json(200, {}), { HYPERSONA_PUBLISH_TOKEN: TOKEN })
    expect(await runShapes(['shapes', 'check', '--manifest', manifest], fake)).toBe(2)
    expect(await runShapes(['shapes', 'publish', '--manifest', manifest], fake)).toBe(2)
    expect(calls).toEqual([])
    expect(await runShapes(['shapes', 'release', '--manifest', manifest], fake)).toBe(2)
    expect(await runShapes(['shapes', 'status', '--manifest', manifest], fake)).toBe(2)
    expect(calls).toEqual([])
    expect(err[0]).toBe(`✗ ${manifest} names the service https://elsewhere.example. Say where your publish key goes with --base or HYPERSONA_BASE_URL.`)
  })

  it('check, publish, release and status go to the hosted service when no address is given (THU-1235)', async () => {
    const answer = (call: Call) => (call.method === 'PATCH' ? json(200, {}) : ACCOUNT('ruben')(call))
    for (const service of [{}, { service: 'https://app.hypersona.org/' }]) {
      const manifest = project({ ...service, publish: PACKAGE })
      for (const command of ['check', 'publish', 'release', 'status']) {
        const { fake, calls } = io(answer, { HYPERSONA_PUBLISH_TOKEN: TOKEN })
        await runShapes(['shapes', command, '--manifest', manifest], fake)
        expect(calls.length).toBeGreaterThan(1)
        expect(calls.every((call) => call.url.startsWith('https://app.hypersona.org/'))).toBe(true)
      }
    }
    const { fake, calls } = io(answer, { HYPERSONA_PUBLISH_TOKEN: TOKEN })
    await runShapes(['shapes', 'check', packageFile()], fake)
    expect(calls.map((call) => call.url)).toEqual(['https://app.hypersona.org/shapes/checks'])
  })

  it('a manifest that names another service also stops a command that names its file or package', async () => {
    const manifest = project({ service: 'https://elsewhere.example', publish: PACKAGE })
    const answer = (call: Call) => (call.method === 'PATCH' ? json(200, {}) : ACCOUNT('ruben')(call))
    const went: string[] = []
    for (const args of [['check', packageFile()], ['publish', packageFile()], ['release', '--package', 'recipes', '--version', '1.0.0'], ['status', '--package', 'recipes', '--version', '1.0.0']]) {
      const { fake, calls } = io(answer, { HYPERSONA_PUBLISH_TOKEN: TOKEN })
      const code = await runShapes(['shapes', ...args, '--manifest', manifest], fake)
      went.push(`${args[0]} ${code} ${calls.map(call => `${call.method} ${call.url}`).join(', ')}`)
    }
    expect(went).toEqual(['check 2 ', 'publish 2 ', 'release 2 ', 'status 2 '])

    // One that cannot be read may name another service too.
    writeFileSync(manifest, '{')
    const { fake, calls } = io(answer, { HYPERSONA_PUBLISH_TOKEN: TOKEN })
    expect(await runShapes(['shapes', 'check', packageFile(), '--manifest', manifest], fake)).toBe(2)
    expect(calls).toEqual([])
  })

  it('init without an address names the package for the hosted service', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'shapes-')), 'recipes.ttl')
    expect(await runShapes(['shapes', 'init', file, '--developer', 'ruben', '--package', 'recipes'], io(() => json(200, {}), {}).fake)).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(starter('https://app.hypersona.org', 'ruben', 'recipes'))
  })
})

describe('ShapeHub at its own address (THU-860)', () => {
  const APP = 'https://app.hypersona.org'
  const AT_HUB = 'https://shapehub.org'
  const hosted = (answer: (call: Call) => Response) => io(answer, { HYPERSONA_BASE_URL: APP, HYPERSONA_PUBLISH_TOKEN: TOKEN })
  const file = () => {
    const path = join(mkdtempSync(join(tmpdir(), 'shapes-')), 'recipes.ttl')
    writeFileSync(path, starter(APP, 'ruben', 'recipes'))
    return path
  }

  it('starts a new package at ShapeHub\'s address on the hosted service, and under /shapes on any other', () => {
    expect(starter(APP, 'ruben', 'recipes')).toContain(`<${AT_HUB}/ruben/recipes> a hsd:Package`)
    expect(starter(APP, 'ruben', 'recipes')).toContain(`@prefix :       <${AT_HUB}/ruben/recipes/0.1.0#> .`)
    expect(starter('https://app.staging.hypersona.org', 'ruben', 'recipes')).toContain('<https://staging.shapehub.org/ruben/recipes> a hsd:Package')
    expect(starter(BASE, 'ruben', 'recipes')).toContain(`<${BASE}/shapes/ruben/recipes> a hsd:Package`)
  })

  it('saves a draft at the address the service names, at ShapeHub or under the service, and nowhere else', async () => {
    for (const address of [`${AT_HUB}/ruben/recipes/0.1.0`, `${APP}/shapes/ruben/recipes/0.1.0`]) {
      const draft = { ok: true, slug: 'recipes', version: '0.1.0', address, errors: [], hints: [], changes: [] }
      const saved = hosted(call => (call.method === 'PUT' ? json(201, { ...draft, draft: true, replacesDraft: false }) : json(200, { ...draft, replacesDraft: false })))
      expect(await runShapes(['shapes', 'publish', file(), '--draft'], saved.fake)).toBe(0)
      expect(saved.calls.map(c => `${c.method} ${c.url}`)).toEqual([`POST ${APP}/shapes/checks`, `PUT ${address}`])
      expect(saved.out.slice(0, 2)).toEqual(['✓ Saved recipes 0.1.0 as a draft', `  ${atForm(address)}`])
    }
    // The credential never goes to another host, or to the ShapeHub of another service.
    for (const address of ['https://shapehub.org.evil.example/ruben/recipes/0.1.0', 'https://staging.shapehub.org/ruben/recipes/0.1.0', 'https://shapehub.org']) {
      const elsewhere = hosted(() => json(200, { ok: true, slug: 'recipes', version: '0.1.0', address, errors: [], hints: [], changes: [] }))
      expect(await runShapes(['shapes', 'publish', file(), '--draft'], elsewhere.fake)).toBe(1)
      expect(elsewhere.calls.map(c => c.url)).toEqual([`${APP}/shapes/checks`])
      expect(elsewhere.err.join('\n')).toContain('Nothing was saved')
    }
  })

  it('reads a kind named at ShapeHub\'s address where its version is registered', () => {
    expect(shapeAddress(`${AT_HUB}/hypersona/todo@1.0.0#Todo`, APP)).toEqual({ address: `${APP}/shapes/todo/1.0.0`, slug: 'todo', version: '1.0.0', name: 'Todo' })
    expect(shapeAddress(`${AT_HUB}/ruben/recipes/1.0.0#Recipe`, APP)).toEqual({ address: `${APP}/shapes/ruben/recipes/1.0.0`, slug: 'recipes', version: '1.0.0', name: 'Recipe' })
  })
})

describe('hypersona shapes pull', () => {
  const fixture = (file: string) => readFileSync(new URL(`../fixtures/todo-1.0.0/${file}`, import.meta.url), 'utf8')
  const served = () => io(call => (call.url.endsWith('/Todo.schema.json') ? new Response(fixture('Todo.schema.json'))
    : call.url.endsWith('/Todo.context.jsonld') ? new Response(fixture('Todo.context.jsonld'))
    : new Response(null, { status: 404 })), {})
  const TODO = 'https://hypersona.org/shapehub/todo/1.0.0'
  const IRI = `${TODO}#Todo`
  const expected = generateShapeModule({ schema: JSON.parse(fixture('Todo.schema.json')), context: JSON.parse(fixture('Todo.context.jsonld')), slug: 'todo', version: '1.0.0', iri: IRI, bindingModule: '@hypersona-org/sdk' })

  function app(kinds?: Record<string, string>, extra: Record<string, unknown> = {}): { manifest: string, out: string } {
    const dir = mkdtempSync(join(tmpdir(), 'pull-'))
    const out = join(dir, 'src', 'kinds', 'Todo.ts')
    const manifest = join(dir, 'hypersona.json')
    writeFileSync(manifest, JSON.stringify({ manifestVersion: 1, service: BASE, dependencies: { todo: TODO }, generate: { kinds: kinds ?? { Todo: 'todo/Todo' } }, ...extra }))
    return { manifest, out }
  }

  it('writes each binding from what ShapeHub serves, with no credential', async () => {
    const { manifest, out } = app(undefined)
    const { fake, calls, err } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(0)
    expect(err).toEqual([])
    expect(calls.map(c => c.url)).toEqual([`${BASE}/shapes/todo/1.0.0/Todo.schema.json`, `${BASE}/shapes/todo/1.0.0/Todo.context.jsonld`])
    expect(calls.every(c => c.authorization === null && c.redirect === 'error')).toBe(true)
    expect(readFileSync(out, 'utf8')).toBe(expected)
  })

  it('--check writes nothing and fails when a binding drifted', async () => {
    const { manifest, out } = app(undefined)
    const missing = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest, '--check'], missing.fake)).toBe(1)
    expect(missing.err.join('\n')).toContain('is not what ShapeHub serves')
    await runShapes(['shapes', 'pull', '--manifest', manifest], served().fake)
    const same = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest, '--check'], same.fake)).toBe(0)
    writeFileSync(out, expected.replace('name: string', 'name: number'))
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest, '--check'], served().fake)).toBe(1)
  })

  it('waits for a version that answers 404 a moment after it was published', async () => {
    const { manifest, out } = app()
    let misses = 2
    const { fake } = io(call => {
      if (call.url.endsWith('/Todo.schema.json') && misses-- > 0) return new Response(null, { status: 404 })
      return call.url.endsWith('/Todo.schema.json') ? new Response(fixture('Todo.schema.json')) : new Response(fixture('Todo.context.jsonld'))
    }, {})
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(0)
    expect(readFileSync(out, 'utf8')).toBe(expected)
  })

  it('says which kind ShapeHub does not serve, and exits 1', async () => {
    const { manifest } = app({ Nothing: 'nothing/Nothing' }, { dependencies: { nothing: 'https://hypersona.org/shapehub/nothing/1.0.0' } })
    const { fake, err } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(1)
    expect(err.join('\n')).toContain('answered 404')
    expect(err.join('\n')).toContain('Run hypersona pull again in a moment')
  })

  it('says to save a package of your own first when it is not on ShapeHub yet (THU-1234)', async () => {
    const { manifest } = app({ Item: 'pantry/Item' }, { developer: 'noor', publish: { name: 'pantry', version: '1.0.0', files: ['shapes/pantry.ttl'] } })
    const { fake, err } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(1)
    expect(err.join('\n')).toContain('Save your own package first with hypersona publish --draft')
  })

  it('keeps two kinds with the same name apart by their package', async () => {
    const { manifest } = app({ Todo: 'todo/Todo', OtherTodo: 'other/Todo' }, { dependencies: { todo: TODO, other: `${BASE}/shapes/ruben/other/2.0.0` } })
    const { fake, calls } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(0)
    expect(calls.map(c => c.url)).toContain(`${BASE}/shapes/ruben/other/2.0.0/Todo.schema.json`)
    expect(readFileSync(join(dirname(manifest), 'src', 'kinds', 'Todo.ts'), 'utf8')).toBe(expected)
    expect(readFileSync(join(dirname(manifest), 'src', 'kinds', 'OtherTodo.ts'), 'utf8')).toContain(`${BASE}/shapes/ruben/other@2.0.0#Todo`)
  })

  it('writes a kind of the app\'s own package from its address under the manifest\'s developer', async () => {
    const board = { name: 'board', version: '1.0.0', files: ['shape/board.ttl'] }
    const { manifest } = app({ Task: 'board/Task' }, { developer: 'ruben', publish: board })
    const { fake, calls } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(1)
    expect(calls[0]?.url).toBe(`${BASE}/shapes/ruben/board/1.0.0/Task.schema.json`)
    const { manifest: nameless } = app({ Task: 'board/Task' }, { publish: board })
    const none = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', nameless], none.fake)).toBe(2)
    expect(none.calls).toEqual([])
  })

  it('names a kind of the app\'s own package in the @ form, reads it at the slash address, and --check keeps it (THU-1047)', async () => {
    const board = { name: 'board', version: '1.0.0', files: ['shape/board.ttl'] }
    const { manifest, out } = app({ Todo: 'board/Todo' }, { developer: 'ruben', publish: board })
    const { fake, calls, err } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(0)
    expect(err).toEqual([])
    expect(calls.map(c => c.url)).toEqual([`${BASE}/shapes/ruben/board/1.0.0/Todo.schema.json`, `${BASE}/shapes/ruben/board/1.0.0/Todo.context.jsonld`])
    const binding = readFileSync(out, 'utf8')
    expect(binding).toContain(`${BASE}/shapes/ruben/board@1.0.0#Todo`)
    expect(binding).not.toContain(`${BASE}/shapes/ruben/board/1.0.0#Todo`)
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest, '--check'], served().fake)).toBe(0)
  })

  it('refuses a developer shape served over plain http', async () => {
    const { manifest } = app({ Recipe: 'recipes/Recipe' }, { dependencies: { recipes: 'http://shapes.example/shapes/ruben/recipes/1.0.0' } })
    const { fake, calls } = served()
    expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(2)
    expect(calls).toEqual([])
  })

  it('refuses kinds that are not package/Kind of a known package', async () => {
    const refused: Record<string, string>[] = [{}, { 'not-a-name': 'todo/Todo' }, { Todo: '#Todo' }, { Todo: IRI }, { Task: 'board/Task' }]
    for (const kinds of refused) {
      const { manifest } = app(kinds)
      const { fake, calls } = served()
      expect(await runShapes(['shapes', 'pull', '--manifest', manifest], fake)).toBe(2)
      expect(calls).toEqual([])
    }
  })

  it('finds a shared kind under the service and a developer kind at its own address', () => {
    expect(shapeAddress(IRI, BASE)).toEqual({ address: `${BASE}/shapes/todo/1.0.0`, slug: 'todo', version: '1.0.0', name: 'Todo' })
    expect(shapeAddress(`${BASE}/shapes/ruben/recipes/1.0.0#Recipe`, 'https://other.example'))
      .toEqual({ address: `${BASE}/shapes/ruben/recipes/1.0.0`, slug: 'recipes', version: '1.0.0', name: 'Recipe' })
    expect(shapeAddress('https://hypersona.org/shapehub/todo/1.0.0', BASE)).toBeUndefined()
  })
})
