import { describe, expect, it } from 'vitest'
import { APPROVAL_RELATION, LwsError, OAuthError, OAuthSession, bearerFetch, createClient, findHandle, handleParts, linkWith, shareOutcome, shareRequest } from '../src/index.js'
import { BASE, PERSONA } from './fake-hypersona.js'
import { CLIENT_ID, FakeOp, REDIRECT_URI, RESOURCE } from './fake-op.js'

// These tests run against stand-in fetch functions and test/fake-op.ts, a FAKE OP fixture. They prove how the SDK
// builds sharing requests and reads the answers. They are not evidence that the server shares anything correctly.

const ISSUER = 'https://app.hypersona.org'
const TODO = 'https://shapehub.org/hypersona/todo@1#Todo'
const NOTE = 'https://shapehub.org/hypersona/notes@1#Note'
const STORAGE = `${BASE}/p/${PERSONA}/storage`
const ROOT = `${BASE}/p/${PERSONA}/r/root`
const RETURN = 'https://folio.example/share/back'

const jrd = (subject: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ subject, ...extra }), { status: 200, headers: { 'Content-Type': 'application/jrd+json' } })

interface Sent { url: string, init: RequestInit }

function recording(answer: (url: string, init: RequestInit) => Response | Promise<Response>): { fetch: typeof fetch, sent: Sent[] } {
  const sent: Sent[] = []
  return {
    sent,
    fetch: async (input, init = {}) => {
      const url = String(input)
      sent.push({ url, init })
      return answer(url, init)
    },
  }
}

async function refused(promise: Promise<unknown>): Promise<LwsError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(LwsError)
    return error as LwsError
  }
  throw new Error('expected a refusal')
}

describe('findHandle', () => {
  it('asks WebFinger for the handle on the issuer, without a credential', async () => {
    const { fetch, sent } = recording(() => jrd('acct:noor@hypersona.org', { aliases: [`${ISSUER}/cid/x`] }))
    const found = await findHandle('@Noor', { issuer: ISSUER, fetch })
    expect(found).toEqual({ handle: '@noor', domain: 'hypersona.org', subject: 'acct:noor@hypersona.org', owner: `${ISSUER}/cid/x` })
    expect(sent[0]!.url).toBe(`${ISSUER}/.well-known/webfinger?resource=acct%3Anoor%40hypersona.org`)
    expect(sent[0]!.init.credentials).toBe('omit')
    expect(new Headers(sent[0]!.init.headers).get('Authorization')).toBeNull()
  })

  it('prefers the self link as the owner', async () => {
    const { fetch } = recording(() => jrd('acct:noor@hypersona.org', { aliases: ['https://other.example/a'], links: [{ rel: 'self', href: `${ISSUER}/cid/self` }] }))
    expect((await findHandle('noor', { issuer: ISSUER, fetch }))?.owner).toBe(`${ISSUER}/cid/self`)
  })

  it('keeps a domain typed with the handle, and takes a given domain', async () => {
    const { fetch, sent } = recording(url => jrd(decodeURIComponent(new URL(url).searchParams.get('resource')!)))
    expect((await findHandle('sam@staging.hypersona.org', { issuer: ISSUER, fetch }))?.domain).toBe('staging.hypersona.org')
    expect((await findHandle('sam', { issuer: 'https://app.staging.hypersona.org', fetch }))?.subject).toBe('acct:sam@staging.hypersona.org')
    expect((await findHandle('sam', { issuer: ISSUER, domain: 'Example.org', fetch }))?.subject).toBe('acct:sam@example.org')
    expect(sent).toHaveLength(3)
  })

  it('answers undefined for every miss, and asks nothing for a name that cannot be a handle', async () => {
    const { fetch, sent } = recording(() => new Response('', { status: 404 }))
    expect(await findHandle('@nobody', { issuer: ISSUER, fetch })).toBeUndefined()
    expect(await findHandle('not a handle', { issuer: ISSUER, fetch })).toBeUndefined()
    expect(await findHandle('@', { issuer: ISSUER, fetch })).toBeUndefined()
    expect(sent).toHaveLength(1)
  })

  it('takes no answer about someone else for the handle asked', async () => {
    const { fetch } = recording(() => jrd('acct:mallory@hypersona.org'))
    expect(await findHandle('@noor', { issuer: ISSUER, fetch })).toBeUndefined()
  })

  it('throws with the wait when the server limits lookups, and on no network', async () => {
    const limited = recording(() => new Response('', { status: 429, headers: { 'Retry-After': '30' } }))
    const error = await refused(findHandle('@noor', { issuer: ISSUER, fetch: limited.fetch }))
    expect(error.problem.status).toBe(429)
    expect(error.problem.retryAfter).toBe(30)
    const offline = await refused(findHandle('@noor', { issuer: ISSUER, fetch: () => Promise.reject(new TypeError('Failed to fetch')) }))
    expect(offline.problem.status).toBe(0)
  })
})

describe('handleParts', () => {
  it('reads @name, name, name@domain and acct:', () => {
    const on = { issuer: ISSUER }
    expect(handleParts('@noor-2', on)).toEqual({ name: 'noor-2', domain: 'hypersona.org' })
    expect(handleParts('acct:Sam@Example.org', on)).toEqual({ name: 'sam', domain: 'example.org' })
    expect(handleParts('sam@b', on)).toBeUndefined()
    for (const name of ['ab', 'a'.repeat(31), '-sam', 'sam-', 'sa--m', 'a.b.c', 'sam_x']) expect(handleParts(name, on), name).toBeUndefined()
    expect(handleParts('a'.repeat(30), on)?.name).toBe('a'.repeat(30))
  })
})

describe('shareRequest', () => {
  it('builds an access request for one item, a collection and kinds, read only by default', () => {
    const body = shareRequest(STORAGE, ROOT, {
      things: [{ item: `${ROOT}/a` }, { collection: `${ROOT}/groceries/` }, { collection: `${ROOT}/x/`, kinds: [TODO] }, { kinds: [TODO, NOTE] }],
      to: '@sam',
      returnTo: RETURN,
      state: 'abc',
    })
    expect(body).toEqual({
      '@context': ['https://www.w3.org/ns/lws/v1', 'https://hypersona.org/ns/v1', 'https://www.w3.org/ns/lws/odrl/v1'],
      'type': ['AccessRequest'],
      'storage': STORAGE,
      'returnTo': RETURN,
      'state': 'abc',
      'access': [{
        type: ['Request'],
        profile: 'https://www.w3.org/TR/lws10-odrl-profile/',
        permission: [
          { action: ['read'], target: { type: 'Asset', uid: `${ROOT}/a` }, assignee: 'acct:sam@hypersona.test' },
          { action: ['read'], target: { type: 'AssetCollection', source: `${ROOT}/groceries/` }, assignee: 'acct:sam@hypersona.test' },
          {
            action: ['read'],
            target: { type: 'AssetCollection', source: `${ROOT}/x/`, refinement: [{ leftOperand: 'https://hypersona.org/ns#shape', operator: 'eq', rightOperand: [{ id: TODO }] }] },
            assignee: 'acct:sam@hypersona.test',
          },
          {
            action: ['read'],
            target: { type: 'AssetCollection', source: ROOT, refinement: [{ leftOperand: 'https://hypersona.org/ns#shape', operator: 'isAnyOf', rightOperand: [{ id: TODO }, { id: NOTE }] }] },
            assignee: 'acct:sam@hypersona.test',
          },
        ],
      }],
    })
  })

  it('suggests change with read and modify, and leaves the assignee out when no one is named', () => {
    const body = shareRequest(STORAGE, ROOT, { things: [{ item: `${ROOT}/a` }], change: true, returnTo: RETURN, state: 's' }) as { access: [{ permission: Record<string, unknown>[] }] }
    expect(body.access[0].permission).toEqual([{ action: ['read', 'modify'], target: { type: 'Asset', uid: `${ROOT}/a` } }])
  })

  it('refuses what the server would refuse, before asking', () => {
    const ask = (over: Partial<Parameters<typeof shareRequest>[2]>) => () => shareRequest(STORAGE, ROOT, { things: [{ item: `${ROOT}/a` }], returnTo: RETURN, state: 's', ...over })
    expect(ask({ things: [] })).toThrow(RangeError)
    expect(ask({ things: Array.from({ length: 21 }, (_, i) => ({ item: `${ROOT}/${i}` })) })).toThrow(RangeError)
    expect(ask({ things: [{ kinds: [] }] })).toThrow(RangeError)
    expect(ask({ things: [{ kinds: Array.from({ length: 21 }, (_, i) => `${TODO}${i}`) }] })).toThrow(RangeError)
    expect(ask({ state: 'x'.repeat(501) })).toThrow(RangeError)
    expect(ask({ state: '' })).toThrow(RangeError)
    expect(ask({ state: undefined })).toThrow(RangeError)
    // An app that filters its kinds down to none must not ask for the whole collection.
    expect(ask({ things: [{ collection: `${ROOT}/x/`, kinds: [] }] })).toThrow(RangeError)
    expect(ask({ returnTo: '/back' })).toThrow(TypeError)
    expect(ask({ things: [{ item: 'javascript:alert(1)' }] })).toThrow(TypeError)
    expect(ask({ to: 'noor@example.com mailto' })).toThrow(TypeError)
  })
})

describe('client.share', () => {
  const answered = (status: number, headers: Record<string, string>, body: unknown = {}) =>
    recording(() => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }))

  it('posts the access request and answers the approval page from the Link header', async () => {
    const { fetch, sent } = answered(201, {
      'Location': `${STORAGE}/access/requests/r1`,
      'Link': `<${BASE}/admin/share-requests/v1>; rel="${APPROVAL_RELATION}"`,
    }, { code: 'confirmation_required', expires: '2026-12-21T12:10:00Z' })
    const client = createClient({ base: BASE, persona: PERSONA, fetch })
    const started = await client.share({ things: [{ item: `${ROOT}/a` }], to: '@sam', returnTo: RETURN, state: 's' })
    expect(started).toEqual({ approval: `${BASE}/admin/share-requests/v1`, request: `${STORAGE}/access/requests/r1`, expires: '2026-12-21T12:10:00Z' })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe(`${BASE}/p/${PERSONA}/access/requests`)
    expect(sent[0]!.init.method).toBe('POST')
    expect(new Headers(sent[0]!.init.headers).get('Content-Type')).toBe('application/ld+json')
    expect(JSON.parse(String(sent[0]!.init.body))).toMatchObject({ storage: STORAGE, returnTo: RETURN, state: 's' })
  })

  it('refuses an approval page on another server', async () => {
    const { fetch } = answered(201, { Link: `<https://evil.example/approve>; rel="${APPROVAL_RELATION}"` })
    const client = createClient({ base: BASE, persona: PERSONA, fetch })
    expect((await refused(client.share({ things: [{ item: `${ROOT}/a` }], returnTo: RETURN, state: 's' }))).problem.status).toBe(201)
  })

  it('throws the server refusal with its code and wait', async () => {
    const { fetch } = answered(429, { 'Retry-After': '60' }, { code: 'too_many_requests', detail: 'Wait a minute' })
    const client = createClient({ base: BASE, persona: PERSONA, fetch })
    const error = await refused(client.share({ things: [{ item: `${ROOT}/a` }], returnTo: RETURN, state: 's' }))
    expect(error.problem).toMatchObject({ status: 429, retryAfter: 60, code: 'too_many_requests', detail: 'Wait a minute' })
  })
})

describe('shareOutcome', () => {
  it('reads sent and cancelled, with the state the app sent', () => {
    expect(shareOutcome(`${RETURN}?outcome=sent&state=s1&iss=${encodeURIComponent(ISSUER)}`, { issuer: ISSUER, state: 's1' })).toEqual({ outcome: 'sent', state: 's1' })
    expect(shareOutcome(`${RETURN}?outcome=cancelled&state=s2&iss=${encodeURIComponent(`${ISSUER}/`)}`, { issuer: ISSUER, state: 's2' })).toEqual({ outcome: 'cancelled', state: 's2' })
  })

  it('answers undefined for an address that is no way back', () => {
    expect(shareOutcome(`${RETURN}?code=x`, { issuer: ISSUER, state: 's1' })).toBeUndefined()
    expect(shareOutcome(`${RETURN}?outcome=accepted&iss=${ISSUER}`, { issuer: ISSUER, state: 's1' })).toBeUndefined()
  })

  it('throws on another server or another state', () => {
    expect(() => shareOutcome(`${RETURN}?outcome=sent&state=s1&iss=https://evil.example`, { issuer: ISSUER, state: 's1' })).toThrow(TypeError)
    expect(() => shareOutcome(`${RETURN}?outcome=sent&iss=${ISSUER}&state=other`, { issuer: ISSUER, state: 's1' })).toThrow(TypeError)
    expect(() => shareOutcome(`${RETURN}?outcome=sent&iss=${ISSUER}`, { issuer: ISSUER, state: 's1' })).toThrow(TypeError)
  })

  it('takes no way back while no share is going on, so a made-up link is never the person answer', () => {
    for (const state of [undefined, null, '']) {
      expect(() => shareOutcome(`${RETURN}?outcome=sent&iss=${ISSUER}`, { issuer: ISSUER, state })).toThrow(TypeError)
      expect(() => shareOutcome(`${RETURN}?outcome=sent&state=&iss=${ISSUER}`, { issuer: ISSUER, state })).toThrow(TypeError)
    }
  })
})

describe('client.sharedWithMe', () => {
  it('reads the list, keeping only entries it understands', async () => {
    const { fetch, sent } = recording(() => new Response(JSON.stringify({
      permission: true,
      shared: [
        {
          storage: `${BASE}/p/other/storage`,
          from: { handle: '@anna' },
          things: [
            { scope: 'collection', collection: `${BASE}/p/other/r/groceries/`, title: 'Groceries' },
            { scope: 'kinds', kinds: [TODO, 7], title: 'ignored' },
            { scope: 'item', item: `${BASE}/p/other/r/a`, title: 'x'.repeat(250) },
            { scope: 'item', item: `${BASE}/p/other/r/b`, title: 3, kinds: [NOTE] },
            { scope: 'unknown' },
          ],
        },
        { storage: `${BASE}/p/hidden/storage`, things: [] },
        { nothing: true },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const answer = await createClient({ base: BASE, persona: PERSONA, fetch }).sharedWithMe()
    expect(sent[0]!.url).toBe(`${BASE}/p/${PERSONA}/shared-with-me`)
    expect(answer).toEqual({
      permission: true,
      shared: [
        {
          storage: `${BASE}/p/other/storage`,
          from: { handle: '@anna' },
          things: [
            { scope: 'collection', collection: `${BASE}/p/other/r/groceries/`, title: 'Groceries' },
            { scope: 'kinds', kinds: [TODO] },
            { scope: 'item', item: `${BASE}/p/other/r/a`, title: 'x'.repeat(200) },
            { scope: 'item', item: `${BASE}/p/other/r/b`, kinds: [NOTE] },
          ],
        },
        { storage: `${BASE}/p/hidden/storage`, things: [] },
      ],
    })
  })

  it('reads permission off as an empty list', async () => {
    const { fetch } = recording(() => new Response(JSON.stringify({ permission: false, shared: [] }), { status: 200 }))
    expect(await createClient({ base: BASE, persona: PERSONA, fetch }).sharedWithMe()).toEqual({ permission: false, shared: [] })
  })

  it('throws a refusal', async () => {
    const { fetch } = recording(() => new Response('', { status: 403 }))
    expect((await refused(createClient({ base: BASE, persona: PERSONA, fetch }).sharedWithMe())).problem.status).toBe(403)
  })
})

describe('titles', () => {
  it('cuts a long title at 200 characters, never inside one', async () => {
    const title = `${'x'.repeat(199)}🎄 and more`
    const { fetch } = recording(() => new Response(JSON.stringify({ permission: true, shared: [{ storage: `${BASE}/p/other/storage`, things: [{ scope: 'item', item: `${BASE}/p/other/r/a`, title }] }] }), { status: 200 }))
    const read = await createClient({ base: BASE, persona: PERSONA, fetch }).sharedWithMe()
    expect((read.shared[0]!.things[0] as { title: string }).title).toBe(`${'x'.repeat(199)}🎄`)
  })
})

describe('client.sharedByMe', () => {
  it('reads the shares the app started, with rights, and the handle only when given', async () => {
    const { fetch, sent } = recording(() => new Response(JSON.stringify({
      permission: true,
      shared: [
        { to: { handle: 'sam' }, state: 'accepted', things: [{ scope: 'collection', collection: `${ROOT}/groceries/`, rights: ['look', 'change', 'add', 'remove', 'own'] }] },
        { state: 'waiting', things: [{ scope: 'item', item: `${ROOT}/a`, rights: ['look'] }, { scope: 'nope' }] },
        7,
      ],
    }), { status: 200 }))
    expect(await createClient({ base: BASE, persona: PERSONA, fetch }).sharedByMe()).toStrictEqual({
      permission: true,
      shared: [
        { to: { handle: 'sam' }, state: 'accepted', things: [{ scope: 'collection', collection: `${ROOT}/groceries/`, rights: ['look', 'change', 'add', 'remove'] }] },
        { state: 'waiting', things: [{ scope: 'item', item: `${ROOT}/a`, rights: ['look'] }] },
      ],
      more: false,
    })
    expect(sent[0]!.url).toBe(`${BASE}/p/${PERSONA}/shared-by-me`)
  })

  it('leaves out a state it does not know, and says when the oldest shares were left out', async () => {
    const { fetch } = recording(() => new Response(JSON.stringify({ shared: [{ things: [] }, { state: 'refused', things: [] }], more: true }), { status: 200 }))
    expect(await createClient({ base: BASE, persona: PERSONA, fetch }).sharedByMe()).toStrictEqual({ permission: false, shared: [{ things: [] }, { things: [] }], more: true })
  })

  it('throws a refusal, such as 404 while sharing is off', async () => {
    const { fetch } = recording(() => new Response('', { status: 404 }))
    expect((await refused(createClient({ base: BASE, persona: PERSONA, fetch }).sharedByMe())).problem.status).toBe(404)
  })
})

describe('linkWith', () => {
  it('finds the link by relation among several', () => {
    const header = `<https://a.example/x>; rel="next", <https://a.example/y>; rel="other ${APPROVAL_RELATION}"`
    expect(linkWith(header, APPROVAL_RELATION)).toBe('https://a.example/y')
    expect(linkWith(header, 'prev')).toBeUndefined()
    expect(linkWith(null, 'next')).toBeUndefined()
  })
})

describe('session.visit (fake OP)', () => {
  const OTHER = `${BASE}/p/other/storage`

  async function connected(now: () => number = Date.now): Promise<{ op: FakeOp, session: OAuthSession }> {
    const op = new FakeOp()
    const session = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, now })
    await session.complete(op.authorize((await session.start()).href))
    return { op, session }
  }

  it('trades the own token for a visit token to the other storage, and keeps it while it lasts', async () => {
    let clock = 1_000_000
    const { op, session } = await connected(() => clock)
    const visit = session.visit(OTHER)
    expect(visit.token()).toBeUndefined()
    const [one, two] = await Promise.all([visit.fresh(), visit.fresh()])
    expect(one).toBe('fixture-visit-1-not-a-real-credential')
    expect(two).toBe(one)
    expect(op.visits).toEqual([OTHER])
    expect(visit.token()).toBe(one)
    clock += 271_000
    expect(visit.token()).toBeUndefined()
    expect(await visit.fresh()).toBe('fixture-visit-2-not-a-real-credential')
    expect(op.visits).toEqual([OTHER, OTHER])
  })

  it('throws the OAuth error when the person has not allowed it', async () => {
    const { op, session } = await connected()
    op.visitError = 'access_denied'
    try {
      await session.visit(OTHER).fresh()
      throw new Error('expected a refusal')
    } catch (error) {
      expect(error).toBeInstanceOf(OAuthError)
      expect((error as OAuthError).code).toBe('access_denied')
    }
  })

  it('refuses an address that is no URL', async () => {
    const { session } = await connected()
    expect(() => session.visit('not a url')).toThrow()
  })

  it('ends with signing out: no token is answered or sent', async () => {
    const { session } = await connected()
    const visit = session.visit(OTHER)
    await visit.fresh()
    session.disconnect()
    const sent: (string | null)[] = []
    await bearerFetch(visit, BASE, async (_url, init) => {
      sent.push(new Headers(init?.headers).get('Authorization'))
      return new Response('')
    })(`${BASE}/p/other/r/x`)
    expect({ token: visit.token(), fresh: await visit.fresh(), sent }).toEqual({ token: undefined, fresh: undefined, sent: [null] })
  })

  it('keeps nothing of a trade that was on its way when the person signed out', async () => {
    const op = new FakeOp()
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const session = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: async (input, init) => {
      if (String(init?.body ?? '').includes('token-exchange')) await gate
      return op.fetch(input, init)
    } })
    await session.complete(op.authorize((await session.start()).href))
    const visit = session.visit(OTHER)
    const going = visit.fresh()
    await new Promise(resolve => setTimeout(resolve, 5))
    session.disconnect()
    release()
    expect(await going).toBeUndefined()
    expect(visit.token()).toBeUndefined()
  })

  it('never serves the visit of the person before to whoever connects next on the same session', async () => {
    const { op, session } = await connected()
    const visit = session.visit(OTHER)
    const first = await visit.fresh()
    session.disconnect()
    await session.complete(op.authorize((await session.start()).href))
    expect(visit.token()).toBeUndefined()
    const second = await visit.fresh()
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
  })
})
