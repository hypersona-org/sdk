import { describe, expect, it } from 'vitest'
import { Lws, LwsError } from '../src/lws.js'

function responding(body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

describe('LwsError', () => {
  it('reports LwsError rather than Error', () => {
    const error = new LwsError({ status: 401, detail: 'no' })
    expect(error.name).toBe('LwsError')
    expect(String(error)).toBe('LwsError: no')
    expect(error).toBeInstanceOf(Error)
  })
})

describe('storage description', () => {
  it('reads StorageRoot when the server sends type', async () => {
    const lws = new Lws(responding({
      service: [{ type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' }],
    }))
    await expect(lws.storage('http://storage.example', 'ada')).resolves.toEqual({
      root: 'http://storage.example/root',
      search: undefined,
    })
  })

  it('reads StorageRoot when a fixture sends @type', async () => {
    const lws = new Lws(responding({
      service: [
        { '@type': 'StorageRoot', serviceEndpoint: 'http://storage.example/root' },
        { '@type': 'TypeSearchService', serviceEndpoint: 'http://storage.example/search' },
      ],
    }))
    await expect(lws.storage('http://storage.example', 'ada')).resolves.toEqual({
      root: 'http://storage.example/root',
      search: 'http://storage.example/search',
    })
  })

  it('rejects a description that names no StorageRoot', async () => {
    const lws = new Lws(responding({ service: [] }))
    const failed = lws.storage('http://storage.example', 'ada')
    await expect(failed).rejects.toBeInstanceOf(LwsError)
    await expect(failed).rejects.toThrow('The storage description names no StorageRoot')
  })
})

describe('credentials', () => {
  it('never sends or stores a browser cookie: the token is the only credential', async () => {
    const sent: RequestInit[] = []
    const lws = new Lws(async (_url, init) => {
      sent.push(init ?? {})
      return new Response(JSON.stringify({ service: [{ type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e"', Location: 'http://storage.example/root/1' },
      })
    })
    await lws.storage('http://storage.example', 'ada')
    await lws.create('http://storage.example/root', '{}', 'application/ld+json')
    await lws.remove('http://storage.example/root/1', '"e"')
    expect(sent.map(init => init.credentials)).toEqual(['omit', 'omit', 'omit'])
  })
})

describe('denial codes', () => {
  function refusing(status: number, headers: Record<string, string>, body?: unknown): Lws {
    return new Lws(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers }))
  }

  it('reads the code and the sentence from a 403 problem body', async () => {
    const lws = refusing(403, { 'Content-Type': 'application/problem+json' }, {
      title: 'Forbidden', status: 403, code: 'insufficient_scope', detail: 'This app may use this data, but needs your OK for what it tried to do with it.',
    })
    const error = await lws.read('http://storage.example/root/1').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(LwsError)
    expect((error as LwsError).code).toBe('insufficient_scope')
    expect((error as LwsError).message).toBe('This app may use this data, but needs your OK for what it tried to do with it.')
  })

  it('reads the code and the sentence from the challenge of a 404 without a body', async () => {
    const lws = refusing(404, {
      'WWW-Authenticate': 'Bearer realm="hypersona", resource_metadata="http://storage.example/.well-known/oauth-protected-resource/p/ada/storage", error="consent_required", error_description="This app needs your OK before it can use this kind of data.", error_uri="http://storage.example/errors#consent_required"',
    })
    const error = await lws.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(error.status).toBe(404)
    expect(error.code).toBe('consent_required')
    expect(error.message).toBe('This app needs your OK before it can use this kind of data.')
  })

  it('unescapes a quoted sentence', async () => {
    const lws = refusing(401, { 'WWW-Authenticate': 'Bearer realm="hypersona", error="invalid_token", error_description="Say \\"again\\"."' })
    const error = await lws.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(error.code).toBe('invalid_token')
    expect(error.message).toBe('Say "again".')
  })

  it('leaves out a code it does not know, and a 404 with no challenge has none', async () => {
    const unknown = refusing(403, { 'Content-Type': 'application/problem+json', 'WWW-Authenticate': 'Bearer error="made_up"' }, { status: 403, code: 'made_up', detail: 'x' })
    const first = await unknown.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(first.code).toBeUndefined()
    const plain = refusing(404, {})
    const second = await plain.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(second.code).toBeUndefined()
    expect(second.status).toBe(404)
  })

  it('takes the challenge code when the body names none', async () => {
    const lws = refusing(403, { 'Content-Type': 'application/problem+json', 'WWW-Authenticate': 'Bearer realm="hypersona", error="consent_required"' }, { status: 403, detail: 'Body sentence' })
    const error = await lws.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(error.code).toBe('consent_required')
    expect(error.message).toBe('Body sentence')
  })
})
