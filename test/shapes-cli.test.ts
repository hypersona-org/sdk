import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runShapes, starter, type ShapesIo } from '../src/shapes-cli.js'

const BASE = 'https://hypersona.example'
const TOKEN = 'hsp_synthetic'

interface Call { url: string, authorization: string | null, contentType: string | null, body: string, redirect: string | undefined }

function io(answer: (call: Call) => Response, env: Record<string, string | undefined> = { HYPERSONA_BASE_URL: `${BASE}/`, HYPERSONA_PUBLISH_TOKEN: TOKEN }) {
  const calls: Call[] = []
  const out: string[] = []
  const err: string[] = []
  const fake: ShapesIo = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const call = { url: String(input), authorization: headers.get('Authorization'), contentType: headers.get('Content-Type'), body: String(init?.body), redirect: init?.redirect }
      calls.push(call)
      const response = answer(call)
      if (init?.redirect === 'error' && response.status >= 300 && response.status < 400) {
        // What fetch does with redirect: 'error'.
        throw new TypeError('fetch failed')
      }
      return response
    }) as typeof fetch,
    env,
    out: line => out.push(line),
    err: line => err.push(line),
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
    expect(calls).toEqual([{ url: `${BASE}/shapes/checks`, authorization: `Bearer ${TOKEN}`, contentType: 'text/turtle', body: readFileSync(file, 'utf8'), redirect: 'error' }])
    expect(out[0]).toContain(`${BASE}/shapes/ruben/recipes/0.1.0`)
    expect(err).toEqual([])
  })

  it('check prints every error and hint and exits 1', async () => {
    const { fake, err } = io(() => json(200, {
      ok: false,
      errors: [{ code: 'wrong_package_iri', message: 'The package IRI must be X.' }, { code: 'invalid_version', message: 'Three numbers.' }],
      hints: [{ code: 'no_target_class', message: 'Shape Thing has no class.' }],
    }))
    expect(await runShapes(['shapes', 'check', packageFile()], fake)).toBe(1)
    expect(err).toEqual(['error wrong_package_iri: The package IRI must be X.', 'error invalid_version: Three numbers.', 'hint no_target_class: Shape Thing has no class.'])
  })

  it('publish waits for the approval, prints the link and what changed, and exits 3', async () => {
    const { fake, calls, out } = io(() => json(202, {
      status: 'approval_needed', approvalUrl: `${BASE}/admin/developer/publishes/pub_1`, address: `${BASE}/shapes/ruben/recipes/1.1.0`,
      report: {
        ok: true, slug: 'recipes', version: '1.1.0', address: `${BASE}/shapes/ruben/recipes/1.1.0`, previous: '1.0.0', errors: [], hints: [],
        changes: [{ shape: 'Recipe', property: 'servings', change: 'added', was: null, now: 'integer' }, { shape: 'Recipe', property: 'name', change: 'changed', was: 'a', now: 'b' }, { shape: 'Old', property: null, change: 'removed', was: null, now: null }],
      },
    }))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--base', BASE], fake)).toBe(3)
    expect(calls[0]?.url).toBe(`${BASE}/shapes`)
    expect(out).toEqual([`recipes 1.1.0 waits for your approval. Open ${BASE}/admin/developer/publishes/pub_1`, 'and approve it within 24 hours, then run this publish again to get its address.', 'Changes against 1.0.0:', '  added Recipe.servings', '  changed Recipe.name: a -> b', '  removed Old'])
  })

  it('publish prints the address once the person approved it', async () => {
    const { fake, out } = io(() => json(201, { status: 'published', address: `${BASE}/shapes/ruben/recipes/1.1.0` }))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--base', BASE], fake)).toBe(0)
    expect(out).toEqual([`Published ${BASE}/shapes/ruben/recipes/1.1.0`, 'Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.'])
  })

  it('publish says when the waiting answer has no report', async () => {
    const { fake, out } = io(() => json(202, { status: 'approval_needed', approvalUrl: `${BASE}/admin/developer/publishes/pub_2` }))
    expect(await runShapes(['shapes', 'publish', packageFile(), '--base', BASE], fake)).toBe(3)
    expect(out[0]).toBe(`The package waits for your approval. Open ${BASE}/admin/developer/publishes/pub_2`)
  })

  it('publish reports a refusal with its findings, or its sentence and code', async () => {
    const refused = io(() => json(422, { detail: 'The package has 1 error.', code: 'kind_changed', errors: [{ code: 'kind_changed', message: 'Shape Recipe changed its class.' }], hints: [] }))
    expect(await runShapes(['shapes', 'publish', packageFile()], refused.fake)).toBe(1)
    expect(refused.err).toEqual(['error kind_changed: Shape Recipe changed its class.'])

    const exists = io(() => json(409, { detail: '1.0.0 is already published. Use 1.0.1 or later.', code: 'version_exists' }))
    expect(await runShapes(['shapes', 'publish', packageFile()], exists.fake)).toBe(1)
    expect(exists.err).toEqual(['1.0.0 is already published. Use 1.0.1 or later. (version_exists)'])

    const plain = io(() => new Response('nope', { status: 502 }))
    expect(await runShapes(['shapes', 'publish', packageFile()], plain.fake)).toBe(1)
    expect(plain.err).toEqual(['The service answered 502.'])

    const down = io(() => { throw new Error('connect refused') })
    expect(await runShapes(['shapes', 'check', packageFile()], down.fake)).toBe(1)
    expect(down.err[0]).toContain('connect refused')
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
    for (const argv of [[], ['shapes'], ['shapes', 'delete', 'x.ttl'], ['shapes', 'check'], ['shapes', 'check', '--base'], ['shapes', 'check', 'x.ttl', '--bogus', '1'], ['shapes', 'check', 'x.ttl', '--base']]) {
      const { fake, calls, err } = io(() => json(200, {}))
      expect(await runShapes(argv, fake)).toBe(2)
      expect(err[0]).toContain('Usage')
      expect(calls).toEqual([])
    }
    const noBase = io(() => json(200, {}), { HYPERSONA_PUBLISH_TOKEN: TOKEN })
    expect(await runShapes(['shapes', 'check', packageFile()], noBase.fake)).toBe(2)
    const noToken = io(() => json(200, {}), { HYPERSONA_BASE_URL: BASE })
    expect(await runShapes(['shapes', 'check', packageFile()], noToken.fake)).toBe(2)
    expect(noToken.err[0]).toContain('HYPERSONA_PUBLISH_TOKEN')
    const noFile = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'check', '/nonexistent/recipes.ttl'], noFile.fake)).toBe(2)
    expect([...noBase.calls, ...noToken.calls, ...noFile.calls]).toEqual([])
  })

  it('init writes a starter package for the address and never overwrites', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'shapes-')), 'recipes.ttl')
    const { fake, out, calls } = io(() => json(200, {}))
    expect(await runShapes(['shapes', 'init', file, '--developer', 'ruben', '--package', 'recipes'], fake)).toBe(0)
    const written = readFileSync(file, 'utf8')
    expect(written).toContain(`<${BASE}/shapes/ruben/recipes> a hsd:Package`)
    expect(written).toContain(`@prefix :       <${BASE}/shapes/ruben/recipes/0.1.0#> .`)
    expect(out[0]).toContain('hypersona shapes check')
    expect(await runShapes(['shapes', 'init', file, '--developer', 'ruben', '--package', 'recipes'], fake)).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(written)
    expect(await runShapes(['shapes', 'init', file + '2', '--developer', 'Ruben', '--package', 'recipes'], fake)).toBe(2)
    expect(await runShapes(['shapes', 'init', file + '3', '--developer', 'ruben'], fake)).toBe(2)
    expect(await runShapes(['shapes', 'init', file + '4', '--developer', 'ruben', '--package', 'recipes'], { ...fake, env: {} })).toBe(2)
    expect(calls).toEqual([])
  })
})
