import { describe, expect, it, vi } from 'vitest'
import { Lws, LwsError, authorsOf, links } from '../src/lws.js'
import type { DocumentsPage } from '../src/lws.js'

const BASE = 'https://hypersona.test'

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
      homes: 'http://storage.example/p/ada/types/homes',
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
      homes: 'http://storage.example/p/ada/types/homes',
      search: 'http://storage.example/search',
    })
  })

  it('asks for application/cid, and still takes application/lws+cid', async () => {
    let accept: string | null = null
    const lws = new Lws(async (_input, init = {}) => {
      accept = new Headers(init.headers).get('Accept')
      return new Response(JSON.stringify({ service: [{ type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' }] }), { headers: { 'Content-Type': 'application/lws+cid' } })
    })
    await expect(lws.storage('http://storage.example', 'ada')).resolves.toMatchObject({ root: 'http://storage.example/root' })
    expect(accept).toBe('application/cid, application/lws+cid;q=0.9, application/ld+json;q=0.8, application/json;q=0.7')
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

  it('leaves out a challenge code it does not know, and a 404 with no challenge has none', async () => {
    const unknown = refusing(403, { 'WWW-Authenticate': 'Bearer error="made_up"' })
    const first = await unknown.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(first.code).toBeUndefined()
    const plain = refusing(404, {})
    const second = await plain.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(second.code).toBeUndefined()
    expect(second.status).toBe(404)
  })

  it('keeps any code of a problem body, with its type, instance and Retry-After (THU-842)', async () => {
    const full = refusing(507, { 'Content-Type': 'application/problem+json' }, {
      type: 'https://developer.hypersona.org/reference/errors/#quota_exceeded', status: 507, code: 'quota_exceeded',
      instance: '/p/ada/r/1', limit: 'bytes', allowed: 1000, detail: 'This storage is full.',
    })
    const error = await full.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(error.code).toBe('quota_exceeded')
    expect(error.problem).toMatchObject({ status: 507, type: 'https://developer.hypersona.org/reference/errors/#quota_exceeded',
      instance: '/p/ada/r/1', detail: 'This storage is full.' })
    expect(error.problem.retryAfter).toBeUndefined()

    const busy = refusing(429, { 'Content-Type': 'application/problem+json', 'Retry-After': '30' }, { status: 429, code: 7, type: ['x'], retryAfter: 'soon' })
    const limited = await busy.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(limited.problem.retryAfter).toBe(30)
    expect(limited.code).toBeUndefined()
    expect(limited.problem.type).toBeUndefined()

    const later = new Date(Date.now() + 90_000).toUTCString()
    const dated = refusing(503, { 'Retry-After': later })
    const waiting = await dated.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(waiting.problem.retryAfter).toBeGreaterThanOrEqual(88)
    expect(waiting.problem.retryAfter).toBeLessThanOrEqual(90)
    const past = await refusing(503, { 'Retry-After': 'Thu, 01 Jan 2026 00:00:00 GMT' }).read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(past.problem.retryAfter).toBe(0)
    const garbled = await refusing(503, { 'Retry-After': 'later' }).read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(garbled.problem.retryAfter).toBeUndefined()
  })

  it('takes the challenge code when the body names none', async () => {
    const lws = refusing(403, { 'Content-Type': 'application/problem+json', 'WWW-Authenticate': 'Bearer realm="hypersona", error="consent_required"' }, { status: 403, detail: 'Body sentence' })
    const error = await lws.read('http://storage.example/root/1').catch((caught: unknown) => caught) as LwsError
    expect(error.code).toBe('consent_required')
    expect(error.message).toBe('Body sentence')
  })
})

describe('a replace', () => {
  it('asks for its links only when it has any, since a PUT otherwise changes content alone', async () => {
    const sent: Headers[] = []
    const lws = new Lws(async (_input, init = {}) => {
      sent.push(new Headers(init.headers))
      return new Response(null, { status: 204, headers: { ETag: '"2"' } })
    })
    await lws.replace('http://storage.example/doc', 'text', 'text/plain', '"1"')
    await lws.replace('http://storage.example/doc', '{}', 'application/ld+json', '"1"', ['http://hub.example/todo@1.5.0#Todo'])
    expect(sent.map(headers => headers.get('Prefer'))).toEqual([null, 'set-linkset'])
  })
})

describe('container listings', () => {
  const LWS_JSON = 'application/ld+json; profile="https://www.w3.org/ns/lws/v1"'

  it('asks for the LWS profile and reads format from representations', async () => {
    let accept: string | null = null
    const lws = new Lws(async (_input, init = {}) => {
      accept = new Headers(init.headers).get('Accept')
      return new Response(JSON.stringify({
        '@context': 'https://www.w3.org/ns/lws/v1',
        'id': 'http://s.example/c/',
        'type': 'Container',
        'totalItems': 2,
        'items': [
          { id: 'http://s.example/c/a', type: 'DataResource', representations: [{ format: 'text/turtle', size: 47 }, { format: 'application/ld+json' }], modified: '2026-11-23T12:00:00Z' },
          { id: 'http://s.example/c/d/', type: 'Container', modified: '2026-11-23T13:00:00Z' },
        ],
      }), { headers: { 'Content-Type': LWS_JSON, 'ETag': '"p1"' } })
    })
    const [page] = await lws.list('http://s.example/c/')
    expect(accept).toBe(`${LWS_JSON}, application/lws+json;q=0.9`)
    expect(page!.items).toEqual([
      { id: 'http://s.example/c/a', type: ['DataResource'], format: 'text/turtle', modified: '2026-11-23T12:00:00Z' },
      { id: 'http://s.example/c/d/', type: ['Container'], modified: '2026-11-23T13:00:00Z' },
    ])
  })

  it('still reads format from a member of an application/lws+json listing', async () => {
    const lws = new Lws(async () => new Response(JSON.stringify({
      items: [{ id: 'http://s.example/c/a', type: 'DataResource', format: 'text/markdown', size: 12, modified: '2026-11-20T09:00:00Z' }],
    }), { headers: { 'Content-Type': 'application/lws+json' } }))
    const [page] = await lws.list('http://s.example/c/')
    expect(page!.items).toEqual([{ id: 'http://s.example/c/a', type: ['DataResource'], format: 'text/markdown', modified: '2026-11-20T09:00:00Z' }])
  })

  it('skips a representation without a format', async () => {
    const lws = new Lws(async () => new Response(JSON.stringify({
      items: [{ id: 'http://s.example/c/a', type: 'DataResource', representations: [{ size: 3 }, { format: 'text/plain' }], modified: '' }],
    }), { headers: { 'Content-Type': LWS_JSON } }))
    const [page] = await lws.list('http://s.example/c/')
    expect(page!.items[0]!.format).toBe('text/plain')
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
      return new Response(JSON.stringify({ type: 'EventStreamSubscription', subscription: 'http://s.example/n/1', topic: ['http://s.example/r/1'], expires: '2026-11-19T07:00:00Z' }), { status: 201, headers: { 'Content-Type': 'application/ld+json; profile="https://www.w3.org/ns/lws/v1"', 'Location': 'http://s.example/n/1' } })
    })
    await expect(lws.subscribe('http://s.example/n', ['http://s.example/r/1'])).resolves.toEqual({ url: 'http://s.example/n/1', topic: ['http://s.example/r/1'], expires: '2026-11-19T07:00:00Z' })
    expect(requests[0]!.method).toBe('POST')
    expect(new Headers(requests[0]!.headers).get('Content-Type')).toBe('application/ld+json; profile="https://www.w3.org/ns/lws/v1"')
    expect(new Headers(requests[0]!.headers).get('Accept')).toBe('application/ld+json; profile="https://www.w3.org/ns/lws/v1", application/lws+json;q=0.9')
    expect(JSON.parse(requests[0]!.body as string)).toEqual({ type: 'EventStreamSubscription', topic: ['http://s.example/r/1'] })
  })

  it('names the notification service for webhooks when it offers them', async () => {
    const lws = new Lws(responding({ service: [
      { type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' },
      { type: 'NotificationService', serviceEndpoint: 'http://storage.example/n', subscriptionType: 'WebhookSubscription' },
    ] }))
    await expect(lws.storage('http://storage.example', 'ada')).resolves.toMatchObject({ webhooks: 'http://storage.example/n' })
  })

  it('subscribes a webhook inbox, lists only webhook subscriptions, and removes one', async () => {
    const requests: { url: string, init: RequestInit }[] = []
    const lws = new Lws(async (input, init = {}) => {
      const url = String(input)
      requests.push({ url, init })
      const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/ld+json; profile="https://www.w3.org/ns/lws/v1"', 'Location': 'http://s.example/n/2' } })
      if (init.method === 'POST') return answer({ type: 'WebhookSubscription', subscription: 'http://s.example/n/2', topic: ['http://s.example/r/1'], inbox: 'https://app.example/hooks', expires: '2026-11-25T07:00:00Z' }, 201)
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      if (url === 'http://s.example/n') return answer({ items: [{ id: 'http://s.example/n/1', type: 'EventStreamSubscription' }, { id: 'http://s.example/n/2', type: 'WebhookSubscription' }, { id: 'http://s.example/n/3', type: 'WebhookSubscription' }] })
      if (url === 'http://s.example/n/2') return answer({ type: 'WebhookSubscription', topic: ['http://s.example/r/1'], inbox: 'https://app.example/hooks', expires: '2026-11-25T07:00:00Z' })
      // Removed while the list was read.
      return new Response(null, { status: 404 })
    })
    const made = await lws.subscribeWebhook('http://s.example/n', ['http://s.example/r/1'], 'https://app.example/hooks')
    expect(made).toEqual({ url: 'http://s.example/n/2', topic: ['http://s.example/r/1'], inbox: 'https://app.example/hooks', expires: '2026-11-25T07:00:00Z' })
    expect(JSON.parse(requests[0]!.init.body as string)).toEqual({ type: 'WebhookSubscription', topic: ['http://s.example/r/1'], inbox: 'https://app.example/hooks' })
    expect(new Headers(requests[0]!.init.headers).get('Content-Type')).toBe('application/ld+json; profile="https://www.w3.org/ns/lws/v1"')

    await expect(lws.webhooks('http://s.example/n')).resolves.toEqual([made])
    expect(requests.some(({ url }) => url === 'http://s.example/n/1')).toBe(false)

    await lws.unsubscribe(made.url)
    expect(requests.at(-1)).toMatchObject({ url: 'http://s.example/n/2', init: { method: 'DELETE' } })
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

describe('links', () => {
  // The expression the scan replaced, kept here as the reference it must agree with.
  function reference(header: string, rel: string): string[] {
    return [...header.matchAll(/<([^>]*)>\s*((?:;[^;,]+)*)/g)]
      .filter(([, , params]) => /;\s*rel="?([^";]+)"?/i.exec(params ?? '')?.[1]?.split(/\s+/).includes(rel))
      .map(([, target]) => target!)
  }

  const headers = [
    '<https://a.example/m>; rel="describedby"',
    '<a>; rel=next, <b>; rel="prev next"',
    '<a,b>;rel="next";type="text/turtle", <c> ; rel=next',
    '<a>;;rel=next, <b>;rel=next',
    '<a>; rel=next;',
    '<a<b>; rel=next',
    '<a>rel=next, <b>\t;\trel="next"',
    '<a>; title="x, y"; rel=next',
    '<unclosed; rel=next',
    'no links at all',
    '',
  ]

  it.each(headers)('agrees with the regular expression for %j', (header) => {
    for (const rel of ['next', 'describedby', 'prev']) {
      expect(links(new Headers({ Link: header }), rel)).toEqual(reference(header, rel))
    }
  })

  it('returns nothing without a Link header', () => {
    expect(links(new Headers(), 'next')).toEqual([])
  })

  it('stays fast on a long header without a closing bracket', () => {
    const started = performance.now()
    links(new Headers({ Link: '<'.repeat(50_000) }), 'next')
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('authors', () => {
  const resource = 'http://storage.example/p/ada/r/1'
  function heading(link: string): typeof fetch {
    return async (_input, init) => {
      expect(init?.method).toBe('HEAD')
      return new Response(null, { status: 200, headers: { Link: link } })
    }
  }

  it('reads who created and who changed a resource, with the app and the grant', async () => {
    const lws = new Lws(heading([
      '<http://storage.example/p/ada/r/1.meta>; rel="describedby"',
      '<http://storage.example/cid/ada>; rel="https://hypersona.org/ns#createdBy"',
      '<https://folio.example/client.json>; rel="https://hypersona.org/ns#createdWith"; grant="g_1"',
      '<http://storage.example/cid/ada>; rel="https://hypersona.org/ns#modifiedBy"',
    ].join(', ')))
    await expect(lws.authors(resource)).resolves.toEqual({
      created: { person: 'http://storage.example/cid/ada', app: 'https://folio.example/client.json', grant: 'g_1' },
      modified: { person: 'http://storage.example/cid/ada' },
    })
  })

  it('reads an app without a grant, as a client is told', async () => {
    const lws = new Lws(heading([
      '<http://storage.example/cid/ada>; rel="https://hypersona.org/ns#modifiedBy"',
      '<https://agent.example/client.json>; rel="https://hypersona.org/ns#modifiedWith"',
    ].join(', ')))
    await expect(lws.authors(resource)).resolves.toEqual({
      modified: { person: 'http://storage.example/cid/ada', app: 'https://agent.example/client.json' },
    })
  })

  it('has neither when the server names no writer', async () => {
    const lws = new Lws(heading('<http://storage.example/p/ada/r/1.meta>; rel="describedby"'))
    await expect(lws.authors(resource)).resolves.toEqual({})
  })

  it('reads the links from any response', () => {
    const headers = new Headers({ Link: '<p>; rel="https://hypersona.org/ns#createdBy", <a>; rel="https://hypersona.org/ns#createdWith"' })
    expect(authorsOf(headers)).toEqual({ created: { person: 'p', app: 'a' } })
  })

  it('takes from a search answer only the documents its page lists, and each once', async () => {
    const page = JSON.stringify({ items: [{ id: `${BASE}/r/1`, type: 'DataResource' }] })
    const part = (address: string, content: string) => `--b\r\nContent-Location: ${address}\r\nContent-Type: text/plain\r\nETag: "1"\r\nContent-Length: ${content.length}\r\n\r\n${content}\r\n`
    const body = `${part('', page)}${part(`${BASE}/r/2`, 'not listed')}${part(`${BASE}/r/1`, 'first')}${part(`${BASE}/r/1`, 'again')}--b--\r\n`
    const lws = new Lws(async () => new Response(body, { headers: { 'Content-Type': 'multipart/related; boundary=b' } }))
    const pages: DocumentsPage[] = []
    const found = await lws.searchDocuments(`${BASE}/search`, {}, { onPage: each => pages.push(each) })
    expect(found.map(member => member.id)).toEqual([`${BASE}/r/1`])
    expect([...pages[0]!.documents].map(([address, document]) => [address, document.text, document.etag])).toEqual([[`${BASE}/r/1`, 'first', '"1"']])
  })

  it('lets no search wait for another once the server answers without documents', async () => {
    const answers: (() => void)[] = []
    const asked: string[] = []
    const lws = new Lws(async (input, init) => {
      asked.push(`${new URL(String(input)).search} ${(new Headers(init?.headers).get('Accept') ?? '').startsWith('multipart/related') ? 'documents' : 'page'}`)
      await new Promise<void>(resolve => answers.push(resolve))
      return Response.json({ items: [] })
    })
    const all = [1, 2, 3, 4, 5].map(kind => lws.searchDocuments(`${BASE}/search?${kind}`, {}, { order: kind }))
    await vi.waitFor(() => expect(asked).toEqual(['?1 documents', '?2 documents']))
    answers[0]!()
    await vi.waitFor(() => expect(asked.slice(2)).toEqual(['?3 page', '?4 page', '?5 page']))
    answers.forEach(answer => answer())
    await Promise.all(all)
  })

  it('asks for the page alone when an answer with documents cannot be read or the server stays busy, from then on', async () => {
    const page = { items: [{ id: `${BASE}/r/1`, type: 'DataResource' }] }
    const unreadable = () => new Response('--b\r\nContent-Length: 900\r\n\r\n{', { headers: { 'Content-Type': 'multipart/related; boundary=b' } })
    const busy = () => new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
    vi.useFakeTimers()
    try {
      for (const [answer, tries] of [[unreadable, 1], [busy, 6]] as const) {
        const asked: boolean[] = []
        const lws = new Lws(async (_, init) => {
          const documents = (new Headers(init?.headers).get('Accept') ?? '').startsWith('multipart/related')
          asked.push(documents)
          return documents ? answer() : Response.json(page)
        })
        const search = async () => {
          const found = lws.searchDocuments(`${BASE}/search`, {})
          await vi.advanceTimersByTimeAsync(5000)
          return (await found).map(member => member.id)
        }
        await expect(search()).resolves.toEqual([`${BASE}/r/1`])
        await expect(search()).resolves.toEqual([`${BASE}/r/1`])
        expect(asked).toEqual([...Array<boolean>(tries).fill(true), false, false])
      }
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('refuses a search answer that is not a page, and gives up on a server that stays busy', async () => {
    const cut = new Lws(async () => new Response('--b\r\nContent-Length: 900\r\n\r\n{', { headers: { 'Content-Type': 'multipart/related; boundary=b' } }))
    await expect(cut.searchDocuments(`${BASE}/search`, {})).rejects.toThrow()
    vi.useFakeTimers()
    try {
      let asked = 0
      const busy = new Lws(async () => {
        asked++
        return new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
      })
      const failed = expect(busy.searchDocuments(`${BASE}/search`, {})).rejects.toMatchObject({ status: 429 })
      await vi.advanceTimersByTimeAsync(5000)
      await failed
      expect(asked).toBe(7)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
