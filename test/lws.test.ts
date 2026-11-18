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

describe('notifications', () => {
  const encoder = new TextEncoder()

  function streaming(chunks: string[], status = 200): { fetch: typeof fetch, requests: { url: string, init: RequestInit }[] } {
    const requests: { url: string, init: RequestInit }[] = []
    return {
      requests,
      fetch: async (input, init = {}) => {
        requests.push({ url: String(input), init })
        if (status !== 200) {
          return new Response(JSON.stringify({ status, title: 'No' }), { status, headers: { 'Content-Type': 'application/problem+json' } })
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            chunks.forEach(chunk => controller.enqueue(encoder.encode(chunk)))
            controller.close()
          },
        })
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    }
  }

  const event = (id: string, object: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'Notification', activity: { id, type: ['Update'], object, ...extra } })

  it('lists the notification service only when it offers event streams', async () => {
    const offered = new Lws(responding({ service: [
      { type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' },
      { type: 'NotificationService', serviceEndpoint: 'http://storage.example/n', subscriptionType: ['EventStreamSubscription', 'WebhookSubscription'] },
    ] }))
    await expect(offered.storage('http://storage.example', 'ada')).resolves.toMatchObject({ notifications: 'http://storage.example/n' })

    const webhooksOnly = new Lws(responding({ service: [
      { type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' },
      { type: 'NotificationService', serviceEndpoint: 'http://storage.example/n', subscriptionType: 'WebhookSubscription' },
    ] }))
    expect(await webhooksOnly.storage('http://storage.example', 'ada')).not.toHaveProperty('notifications')
  })

  it('subscribes with an EventStreamSubscription and reads the answer', async () => {
    const requests: RequestInit[] = []
    const lws = new Lws(async (_input, init = {}) => {
      requests.push(init)
      return new Response(JSON.stringify({ type: 'EventStreamSubscription', subscription: 'http://s.example/n/1', topic: ['http://s.example/r/1'], expires: '2026-11-19T07:00:00Z' }), { status: 201, headers: { 'Content-Type': 'application/lws+json', 'Location': 'http://s.example/n/1' } })
    })
    await expect(lws.subscribe('http://s.example/n', ['http://s.example/r/1'])).resolves.toEqual({ url: 'http://s.example/n/1', topic: ['http://s.example/r/1'], expires: '2026-11-19T07:00:00Z' })
    expect(requests[0]!.method).toBe('POST')
    expect(new Headers(requests[0]!.headers).get('Content-Type')).toBe('application/lws+json')
    expect(JSON.parse(requests[0]!.body as string)).toEqual({ type: 'EventStreamSubscription', topic: ['http://s.example/r/1'] })
  })

  it('treats a subscription already gone as removed', async () => {
    const lws = new Lws(async () => new Response(null, { status: 404 }))
    await expect(lws.unsubscribe('http://s.example/n/1')).resolves.toBeUndefined()
  })

  it('reads events split anywhere, with CRLF, comments and data over several lines, and skips what is not a notification', async () => {
    const first = event('urn:a1', { id: 'http://s.example/r/1', type: ['DataResource'] }, { published: '2026-11-18T07:00:00Z' })
    const second = event('urn:a2', 'http://s.example/r/2', { type: ['Create'], target: { id: 'http://s.example/r/' } })
    const text = `: keep-alive\r\n\r\nid: 1\r\ndata: ${first}\r\n\r\n`
      + 'data: not json\n\n'
      + 'event: other\ndata: {"activity": {"id": "urn:a3"}}\n\n'
      + `retry: 10\rdata:${second.slice(0, 30)}\rdata:${second.slice(30)}\r\r`
    const chunks = [text.slice(0, 7), text.slice(7, 40), text.slice(40, text.indexOf('\r\n\r\nid') + 1), text.slice(text.indexOf('\r\n\r\nid') + 1)]
    const { fetch: streamed, requests } = streaming(chunks)
    const seen: unknown[] = []
    let opened = false
    await new Lws(streamed).listen('http://s.example/n/1', notification => seen.push(notification), { onOpen: () => opened = true })
    expect(opened).toBe(true)
    expect(new Headers(requests[0]!.init.headers).get('Accept')).toBe('text/event-stream')
    expect(seen).toEqual([
      { id: 'urn:a1', type: ['Update'], object: 'http://s.example/r/1', published: '2026-11-18T07:00:00Z' },
    ])
    // The second event's data spans two data lines joined by a line feed, so it is not JSON and is skipped too.
    const whole = streaming([`data: ${second}\n\n`])
    await new Lws(whole.fetch).listen('http://s.example/n/1', notification => seen.push(notification))
    expect(seen[1]).toEqual({ id: 'urn:a2', type: ['Create'], object: 'http://s.example/r/2', container: 'http://s.example/r/' })
  })

  it('rejects a refused stream with LwsError, and ends quietly when aborted', async () => {
    await expect(new Lws(streaming([], 406).fetch).listen('http://s.example/n/1', () => undefined)).rejects.toMatchObject({ status: 406 })

    const stop = new AbortController()
    const lws = new Lws(async (_input, init = {}) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': keep-alive\n\n'))
        init.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')))
      },
    })))
    const listening = lws.listen('http://s.example/n/1', () => undefined, { signal: stop.signal })
    stop.abort()
    await expect(listening).resolves.toBeUndefined()

    const refusedFetch = new Lws(async (_input, init = {}) => {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      return new Response(null)
    })
    const stopped = new AbortController()
    stopped.abort()
    await expect(refusedFetch.listen('http://s.example/n/1', () => undefined, { signal: stopped.signal })).resolves.toBeUndefined()
  })
})
