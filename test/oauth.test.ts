import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  OAuthError, OAuthSession, PERSONA_CHANGED_EVENT, bearerFetch, buildAuthorizationRequest, createAuthorizationMaterial, createClient, verifyOpenIdNonce,
  discover, exchangeCode, findStorage, parseCallback, resourceMetadataFromChallenge,
} from '../src/index.js'
import { connectProblem } from '../src/connect.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { BASE, PERSONA } from './fake-hypersona.js'
import { ACCESS_TOKEN, CLIENT_ID, FakeOp, REDIRECT_URI, RESOURCE, STORAGE, SUBJECT } from './fake-op.js'
import type { FakeOpOptions } from './fake-op.js'
import type { PersonaChangedDetail } from '../src/index.js'

// Every test here runs against test/fake-op.ts, a FAKE OP fixture. These tests prove how the SDK
// builds requests and handles responses. They are not evidence that real OAuth works.

const session = (op: FakeOp, now?: () => number) =>
  new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, now })

const connect = async (op: FakeOp, s: OAuthSession) => {
  const request = await s.start()
  await s.complete(op.authorize(request.href))
  return request
}

const failure = async (promise: Promise<unknown>): Promise<OAuthError> => {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(OAuthError)
    return error as OAuthError
  }
  throw new Error('expected the promise to reject')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('discovery (fake OP)', () => {
  it('reads protected-resource metadata, then the issuer metadata it names', async () => {
    const found = await discover({ resource: RESOURCE, issuer: BASE, fetch: new FakeOp().fetch })
    expect(found.resource).toEqual({ resource: RESOURCE, authorizationServers: [BASE] })
    expect(found.issuer).toEqual({ issuer: BASE, authorizationEndpoint: `${BASE}/authorize`, tokenEndpoint: `${BASE}/token`, issParameterSupported: false })
  })

  it('falls back to the OpenID configuration document', async () => {
    const op = new FakeOp()
    const seen: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      seen.push(url)
      if (url.endsWith('/.well-known/oauth-authorization-server')) return new Response('', { status: 404 })
      if (url.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ issuer: BASE, authorization_endpoint: `${BASE}/authorize`, token_endpoint: `${BASE}/token` }))
      }
      return op.fetch(input, init)
    }
    const found = await discover({ resource: RESOURCE, fetch: fetchImpl })
    expect(found.issuer.tokenEndpoint).toBe(`${BASE}/token`)
    expect(seen.at(-1)).toBe(`${BASE}/.well-known/openid-configuration`)
  })

  it('sends no Authorization header during discovery', async () => {
    const op = new FakeOp()
    await discover({ resource: RESOURCE, fetch: op.fetch })
    expect(op.requests.length).toBeGreaterThan(1)
    expect(op.requests.every(r => !r.headers.has('Authorization'))).toBe(true)
  })

  it('takes the metadata URL from a 401 challenge', async () => {
    const op = new FakeOp()
    const denied = await op.fetch(`${RESOURCE}/storage`)
    expect(denied.status).toBe(401)
    const metadata = resourceMetadataFromChallenge(denied)
    expect(metadata).toBe(`${BASE}/.well-known/oauth-protected-resource/p/${PERSONA}`)
    expect((await discover({ resource: RESOURCE, resourceMetadata: metadata, fetch: op.fetch })).issuer.issuer).toBe(BASE)
    expect(resourceMetadataFromChallenge(new Response('', { headers: { 'WWW-Authenticate': 'Bearer realm="x"' } }))).toBeUndefined()
  })

  it.each<[string, FakeOpOptions, string]>([
    ['missing protected-resource metadata', { noResourceMetadata: true }, 'not available'],
    ['an issuer that does not match the metadata URL', { metadataIssuer: 'https://elsewhere.test' }, 'different issuer'],
    ['an issuer without S256', { withoutS256: true }, 'S256'],
  ])('fails with discovery_failed on %s', async (_name, options, text) => {
    const error = await failure(discover({ resource: RESOURCE, fetch: new FakeOp(options).fetch }))
    expect(error.code).toBe('discovery_failed')
    expect(error.message).toContain(text)
  })

  it('fails when the resource names an unexpected authorization server or resource', async () => {
    const op = new FakeOp()
    expect((await failure(discover({ resource: RESOURCE, issuer: 'https://accounts.google.com', fetch: op.fetch }))).code).toBe('discovery_failed')
    const other: typeof fetch = async () => new Response(JSON.stringify({ resource: 'http://other.test/x', authorization_servers: [BASE] }))
    expect((await failure(discover({ resource: RESOURCE, fetch: other }))).message).toContain('does not describe')
  })

  it('fails when the network fails or the document is not JSON', async () => {
    const down: typeof fetch = async () => { throw new TypeError('offline') }
    expect((await failure(discover({ resource: RESOURCE, fetch: down }))).code).toBe('discovery_failed')
    const html: typeof fetch = async () => new Response('<html>')
    expect((await failure(discover({ resource: RESOURCE, fetch: html }))).code).toBe('discovery_failed')
  })

  it('refuses plain http to a non-local host', async () => {
    const error = await failure(discover({ resource: 'http://example.com/p/1', fetch: new FakeOp().fetch }))
    expect(error.code).toBe('invalid_request')
  })
})

describe('authorization request (code + PKCE)', () => {
  it('builds an S256 code request with the Connect button field names', async () => {
    const request = await session(new FakeOp()).start()
    const params = new URL(request.href).searchParams
    expect(request.href.startsWith(`${BASE}/authorize?`)).toBe(true)
    expect(Object.fromEntries(params)).toEqual({
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, code_challenge: request.codeChallenge,
      code_challenge_method: 'S256', state: request.state, resource: RESOURCE,
    })
    expect(request.codeChallenge).toBe(createHash('sha256').update(request.codeVerifier).digest('base64url'))
    expect(request.href).not.toContain(request.codeVerifier)
    expect(Object.keys(request).sort()).toEqual([
      'authorizationEndpoint', 'clientId', 'codeChallenge', 'codeChallengeMethod', 'codeVerifier', 'href', 'issuer',
      'redirectUri', 'resource', 'responseType', 'state',
    ])
  })

  it('creates a fresh verifier and state every time', async () => {
    const a = await createAuthorizationMaterial()
    const b = await createAuthorizationMaterial()
    expect(a.state).not.toBe(b.state)
    expect(a.codeVerifier).not.toBe(b.codeVerifier)
    expect(a.codeVerifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/u)
    const op = new FakeOp()
    const first = await session(op).start()
    const second = await session(op).start()
    expect(first.state).not.toBe(second.state)
  })

  it('sends a nonce only when openid is requested', async () => {
    const material = await createAuthorizationMaterial()
    const input = { authorizationEndpoint: `${BASE}/authorize`, issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE }
    const plain = buildAuthorizationRequest({ ...input, scope: 'storage' }, material)
    expect(new URL(plain.href).searchParams.has('nonce')).toBe(false)
    expect(new URL(plain.href).searchParams.get('scope')).toBe('storage')
    const missing = (() => {
      try {
        buildAuthorizationRequest({ ...input, scope: 'openid' }, material)
      } catch (e) {
        return e as OAuthError
      }
      return undefined
    })()
    expect(missing?.code).toBe('invalid_request')
    const openid = buildAuthorizationRequest({ ...input, scope: 'openid', nonce: 'n-1' }, material)
    expect(new URL(openid.href).searchParams.get('nonce')).toBe('n-1')
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
    const match = Buffer.from(JSON.stringify({ nonce: 'n-1' })).toString('base64url')
    const wrong = Buffer.from(JSON.stringify({ nonce: 'other' })).toString('base64url')
    verifyOpenIdNonce(`${header}.${match}.x`, 'n-1')
    expect(() => verifyOpenIdNonce(`${header}.${wrong}.x`, 'n-1')).toThrow(OAuthError)
  })

  it('rejects malformed PKCE material', () => {
    const input = { authorizationEndpoint: `${BASE}/authorize`, issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE }
    const error = (() => {
      try {
        buildAuthorizationRequest(input, { codeVerifier: 'short', codeChallenge: 'short', state: '' })
      } catch (e) {
        return e as OAuthError
      }
      return undefined
    })()
    expect(error?.code).toBe('invalid_request')
  })
})

describe('token exchange and callback (fake OP)', () => {
  it('exchanges the code with the verifier and holds the token', async () => {
    const op = new FakeOp()
    const s = session(op)
    expect(s.token()).toBeUndefined()
    const request = await connect(op, s)
    expect(s.token()).toBe(ACCESS_TOKEN)
    const exchange = op.requests.find(r => r.url === `${BASE}/token`)
    const form = new URLSearchParams(exchange?.body)
    expect(exchange?.method).toBe('POST')
    expect(exchange?.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded')
    expect(exchange?.headers.has('Authorization')).toBe(false)
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: 'authorization_code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, resource: RESOURCE, code_verifier: request.codeVerifier,
    })
  })

  it('reports invalid_grant from the token endpoint without leaking secrets', async () => {
    const op = new FakeOp({ tokenError: 'invalid_grant' })
    const s = session(op)
    const request = await s.start()
    const callback = op.authorize(request.href)
    const error = await failure(s.complete(callback))
    expect(error.code).toBe('invalid_grant')
    expect(error.status).toBe(400)
    const code = new URL(callback).searchParams.get('code') ?? ''
    for (const secret of [code, request.codeVerifier, request.state]) {
      expect(error.message).not.toContain(secret)
    }
    expect(s.token()).toBeUndefined()
  })

  it('reports invalid_grant when the code is replayed', async () => {
    const op = new FakeOp()
    const first = await session(op).start()
    const callback = op.authorize(first.href)
    const s = session(op)
    const second = await s.start()
    const replay = callback.replace(first.state, second.state)
    expect((await failure(s.complete(replay))).code).toBe('invalid_grant')
  })

  it('refuses a callback whose state does not match, before any exchange', async () => {
    const op = new FakeOp()
    const s = session(op)
    const request = await s.start()
    const callback = op.authorize(request.href).replace(request.state, 'forged-state')
    expect((await failure(s.complete(callback))).code).toBe('state_mismatch')
    expect(op.requests.some(r => r.url === `${BASE}/token`)).toBe(false)
    expect(s.token()).toBeUndefined()
  })

  it('treats a state as single use', async () => {
    const op = new FakeOp()
    const s = session(op)
    const request = await connect(op, s)
    const again = await failure(s.complete(op.authorize(request.href)))
    expect(again.code).toBe('no_pending_authorization')
  })

  it('surfaces an authorization error returned on the callback', async () => {
    const op = new FakeOp()
    const s = session(op)
    const request = await s.start()
    const error = await failure(s.complete(`${REDIRECT_URI}?error=access_denied&state=${request.state}`))
    expect(error.code).toBe('access_denied')
  })

  it('rejects a callback without a code', () => {
    expect(() => parseCallback(`${REDIRECT_URI}?state=s`, 's')).toThrow(OAuthError)
  })

  it('rejects malformed token responses and unreachable endpoints', async () => {
    const respond = (body: unknown, status = 200): typeof fetch => async () => new Response(JSON.stringify(body), { status })
    const base = { tokenEndpoint: `${BASE}/token`, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, code: 'c', codeVerifier: 'v' }
    expect((await failure(exchangeCode({ ...base, fetch: respond({ access_token: 'x', token_type: 'mac' }) }))).code).toBe('invalid_token_response')
    expect((await failure(exchangeCode({ ...base, fetch: respond({ token_type: 'Bearer' }) }))).code).toBe('invalid_token_response')
    expect((await failure(exchangeCode({ ...base, fetch: respond({}, 500) }))).code).toBe('server_error')
    const down: typeof fetch = async () => { throw new TypeError('offline') }
    expect((await failure(exchangeCode({ ...base, fetch: down }))).code).toBe('server_error')
  })

  it('stops returning an expired token and clears it on disconnect', async () => {
    let clock = 1_000_000
    const op = new FakeOp({ expiresIn: 60 })
    const s = session(op, () => clock)
    await connect(op, s)
    expect(s.token()).toBe(ACCESS_TOKEN)
    clock += 59_000
    expect(s.token()).toBe(ACCESS_TOKEN)
    clock += 2_000
    expect(s.token()).toBeUndefined()
    await connect(op, s)
    s.disconnect()
    expect(s.token()).toBeUndefined()
  })

  it('needs start() before complete()', async () => {
    expect((await failure(session(new FakeOp()).complete(`${REDIRECT_URI}?code=c&state=s`))).code).toBe('no_pending_authorization')
  })
})

describe('connecting without a resource (fake OP)', () => {
  const blind = (op: FakeOp) => new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch })

  it('asks for openid with a nonce and no resource, and reads the issuer metadata directly', async () => {
    const op = new FakeOp()
    const request = await blind(op).start()
    const params = new URL(request.href).searchParams
    expect(params.has('resource')).toBe(false)
    expect(params.get('scope')).toBe('openid')
    expect(params.get('nonce')).toBe(request.nonce)
    expect(request.resource).toBeUndefined()
    expect(op.requests.map(r => r.url)).toEqual([`${BASE}/.well-known/oauth-authorization-server`])
  })

  it('finds the persona and its storage from the ID token and the identifier document', async () => {
    const op = new FakeOp()
    const s = blind(op)
    expect(s.connection()).toBeUndefined()
    await connect(op, s)
    expect(s.token()).toBe(ACCESS_TOKEN)
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
    const form = new URLSearchParams(op.requests.find(r => r.url === `${BASE}/token`)?.body)
    expect(form.has('resource')).toBe(false)
    expect(op.requests.find(r => r.url === SUBJECT)?.headers.has('Authorization')).toBe(false)
    s.disconnect()
    expect(s.connection()).toBeUndefined()
  })

  it('takes the storage from the token response and asks for no identifier document', async () => {
    const data = 'https://hypersona.app/ns/rar#persona-data'
    const root = `${BASE}/p/${PERSONA}/`
    const op = new FakeOp({
      details: [
        { type: data, locations: [root], datatypes: ['https://shapehub.org/hypersona/todo@1#Todo'], actions: ['read'] },
        { type: 'https://example.test/other', locations: ['https://elsewhere.test/'] },
        { type: data, locations: [root], datatypes: [], actions: [] },
      ],
      // The identifier document would name another storage: it is not read.
      cid: { id: SUBJECT, service: [] },
    })
    const s = blind(op)
    await connect(op, s)
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
    expect(op.requests.some(r => r.url === SUBJECT)).toBe(false)
  })

  it('takes the storage under either name of the type, and refuses two that differ', async () => {
    const detail = (domain: string, persona = PERSONA) => ({ type: `https://hypersona.${domain}/ns/rar#persona-data`, locations: [`${BASE}/p/${persona}/`] })
    for (const details of [[detail('org')], [detail('app')], [detail('org'), detail('app')]]) {
      const op = new FakeOp({ details })
      const s = blind(op)
      await connect(op, s)
      expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
      expect(op.requests.some(r => r.url === SUBJECT)).toBe(false)
    }
    const op = new FakeOp({ details: [detail('org'), detail('app', '0a6f2f0e-6b2e-4d59-8f0f-5a0e3b7c1d22')] })
    await expect(connect(op, blind(op))).rejects.toMatchObject({ code: 'invalid_token_response' })
  })

  it('asks the identifier document when the token response names no persona data', async () => {
    for (const details of [[], 'nonsense', [{ type: 'https://example.test/other', locations: ['https://elsewhere.test/'] }], [null]]) {
      const op = new FakeOp({ details })
      const s = blind(op)
      await connect(op, s)
      expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
      expect(op.requests.some(r => r.url === SUBJECT)).toBe(true)
    }
  })

  it('holds no token when the token response names no single storage on the issuer', async () => {
    const data = 'https://hypersona.app/ns/rar#persona-data'
    const root = `${BASE}/p/${PERSONA}/`
    for (const details of [
      [{ type: data }],
      [{ type: data, locations: [] }],
      [{ type: data, locations: [root, `${BASE}/p/another/`] }],
      [{ type: data, locations: [root] }, { type: data, locations: [`${BASE}/p/another/`] }],
      [{ type: data, locations: [7] }],
      [{ type: data, locations: [`${BASE}/p/${PERSONA}`] }],
      [{ type: data, locations: ['https://elsewhere.test/p/1/'] }],
      [{ type: data, locations: ['http://storage.example/p/1/'] }],
      [{ type: data, locations: ['not an address/'] }],
      [{ type: data, locations: [`${BASE}/p/${PERSONA}/?to=elsewhere/`] }],
      [{ type: data, locations: [`${BASE}/p/${PERSONA}/#part/`] }],
    ]) {
      const op = new FakeOp({ details })
      const s = blind(op)
      expect((await failure(connect(op, s))).code).toBe('invalid_token_response')
      expect(s.token()).toBeUndefined()
      expect(s.connection()).toBeUndefined()
    }
  })

  it('holds no token when the storage cannot be found', async () => {
    for (const options of [
      { subject: 'https://elsewhere.test/cid/1' },
      { subject: 'urn:fixture:persona' },
      { cid: { id: SUBJECT, service: [{ type: 'https://www.w3.org/ns/lws#Storage', serviceEndpoint: 'http://storage.example/root' }] } },
      { cid: { id: `${BASE}/cid/another`, service: [] } },
      { cid: { id: SUBJECT, service: [{ type: 'https://www.w3.org/ns/lws#OpenIdProvider', serviceEndpoint: BASE }] } },
      { cid: { id: SUBJECT, service: [{ type: 'https://www.w3.org/ns/lws#Storage', serviceEndpoint: 'https://elsewhere.test/storage' }] } },
      { cid: { id: SUBJECT, service: ['nonsense', { type: 'https://www.w3.org/ns/lws#Storage' }] } },
    ] satisfies FakeOpOptions[]) {
      const op = new FakeOp(options)
      const s = blind(op)
      expect((await failure(connect(op, s))).code).toBe('discovery_failed')
      expect(s.token()).toBeUndefined()
      expect(s.connection()).toBeUndefined()
    }
  })

  it('accepts a service with several types and refuses an ID token without a subject', async () => {
    const op = new FakeOp({ cid: { id: SUBJECT, service: [{ type: ['https://example.test/Other', 'https://www.w3.org/ns/lws#Storage'], serviceEndpoint: STORAGE }] } })
    expect(await findStorage(SUBJECT, { issuer: BASE, fetch: op.fetch })).toEqual({ subject: SUBJECT, storage: STORAGE })
    const empty = new FakeOp({ subject: '' })
    expect((await failure(connect(empty, blind(empty)))).code).toBe('invalid_token_response')
    for (const idClaims of [{ iss: 'https://elsewhere.test' }, { aud: 'another-client' }, { aud: ['another-client'] }]) {
      const op = new FakeOp({ idClaims })
      const s = blind(op)
      expect((await failure(connect(op, s))).code).toBe('invalid_token_response')
      expect(s.token()).toBeUndefined()
    }
    const several = new FakeOp({ idClaims: { aud: ['another-client', CLIENT_ID], iss: `${BASE}/` } })
    const s = blind(several)
    await connect(several, s)
    expect(s.connection()?.storage).toBe(STORAGE)
  })

  it('takes the persona name from its own claim, and never the name of the subject in its place', async () => {
    const claim = 'https://hypersona.app/ns/claims#persona_name'
    const both = new FakeOp({ idClaims: { name: 'Noor Example', [claim]: ' Work ' } })
    const s = blind(both)
    await connect(both, s)
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Work' })
    for (const unusable of [7, '', '   ', 'x'.repeat(201), null]) {
      const op = new FakeOp({ idClaims: { name: 'Noor Example', [claim]: unusable } })
      const session = blind(op)
      await connect(op, session)
      expect(session.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
    }
  })

  it('reads the persona name under hypersona.org first, and under its earlier name from a server that sends only that', async () => {
    const now = 'https://hypersona.org/ns/claims#persona_name'
    const before = 'https://hypersona.app/ns/claims#persona_name'
    for (const [idClaims, name] of [[{ [now]: 'Work', [before]: 'Old' }, 'Work'], [{ [now]: 'Work' }, 'Work'], [{ [before]: 'Work' }, 'Work'], [{ [now]: null, [before]: 'Old' }, undefined]] as const) {
      const op = new FakeOp({ idClaims: { name: 'Noor Example', ...idClaims } })
      const s = blind(op)
      await connect(op, s)
      expect(s.connection()?.name).toBe(name)
    }
  })

  it('never takes the name of a person for the name of a persona that has none', async () => {
    const person = `${BASE}/cid/o/5d0c7a52-3f1b-4c8e-9a6d-2b7e4f1c8a90`
    const unnamed = new FakeOp({ subject: person, idClaims: { name: 'Noor Example' } })
    const s = blind(unnamed)
    await connect(unnamed, s)
    expect(s.connection()?.subject).toBe(person)
    expect(s.connection()).not.toHaveProperty('name')
    const named = new FakeOp({ subject: person, idClaims: { name: 'Noor Example', 'https://hypersona.app/ns/claims#persona_name': 'Work' } })
    const again = blind(named)
    await connect(named, again)
    expect(again.connection()).toMatchObject({ subject: person, name: 'Work' })
  })

  it('carries the persona name of the ID token, and leaves out a name that is not short text', async () => {
    const named = new FakeOp({ idClaims: { name: ' Personal ' } })
    const s = blind(named)
    await connect(named, s)
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Personal' })
    for (const name of [7, '', '   ', 'x'.repeat(201), { text: 'Personal' }]) {
      const op = new FakeOp({ idClaims: { name } })
      const unnamed = blind(op)
      await connect(op, unnamed)
      expect(unnamed.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
    }
  })
})

describe('asking for kinds of data at Connect (fake OP)', () => {
  const TODO = 'https://hypersona.org/shapehub/todo/1.2.0#Todo'
  const asking = (op: FakeOp) => new OAuthSession({
    issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch,
    access: { datatypes: [TODO], actions: ['read', 'create', 'modify', 'delete'], purpose: 'Keep your to-dos' },
  })

  it('pushes the request with what it asks for and sends the person on with the request_uri only', async () => {
    const op = new FakeOp({ par: true })
    const s = asking(op)
    const request = await s.start()
    const href = new URL(request.href)
    expect([...href.searchParams.keys()]).toEqual(['client_id', 'request_uri'])
    expect(href.origin + href.pathname).toBe(`${BASE}/authorize`)
    const pushed = op.requests.find(r => r.url === `${BASE}/par`)
    expect(pushed?.method).toBe('POST')
    expect(pushed?.headers.has('Authorization')).toBe(false)
    const form = new URLSearchParams(pushed?.body)
    expect(JSON.parse(form.get('authorization_details') ?? '')).toEqual([{
      type: 'https://hypersona.app/ns/rar#persona-data',
      datatypes: [TODO],
      actions: ['read', 'create', 'modify', 'delete'],
      purpose: 'Keep your to-dos',
    }])
    expect(form.get('scope')).toBe('openid')
    expect(form.get('code_challenge')).toBe(request.codeChallenge)
    expect(form.get('state')).toBe(request.state)
    expect(form.has('resource')).toBe(false)
    await s.complete(op.authorize(request.href))
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
  })

  it('names the type under hypersona.org only for a server that lists it', async () => {
    const now = 'https://hypersona.org/ns/rar#persona-data'
    const before = 'https://hypersona.app/ns/rar#persona-data'
    for (const [detailsTypes, type] of [[[now, before], now], [[before], before], [undefined, before], ['nonsense', before], [[7, null], before]] as const) {
      const op = new FakeOp({ par: true, detailsTypes })
      const s = asking(op)
      await s.start()
      const form = new URLSearchParams(op.requests.find(r => r.url === `${BASE}/par`)?.body)
      expect(JSON.parse(form.get('authorization_details') ?? '')).toMatchObject([{ type, datatypes: [TODO] }])
    }
  })

  it('asks the same again for the app itself with whileAway, and needs access for it', async () => {
    const op = new FakeOp({ par: true })
    const s = new OAuthSession({
      issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, whileAway: true,
      access: { datatypes: [TODO], actions: ['read'], purpose: 'Plan your week' },
    })
    await s.start()
    const form = new URLSearchParams(op.requests.find(r => r.url === `${BASE}/par`)?.body)
    const entry = { type: 'https://hypersona.app/ns/rar#persona-data', datatypes: [TODO], actions: ['read'], purpose: 'Plan your week' }
    expect(JSON.parse(form.get('authorization_details') ?? '')).toEqual([entry, { type: entry.type, datatypes: [TODO], actions: ['read'], assignee: CLIENT_ID }])
    expect(form.get('scope')).toBe('openid')

    const bare = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, whileAway: true })
    await expect(bare.start()).rejects.toThrow(TypeError)
  })

  it('asks for what others share with sharedWithMe, only where the server knows it, and needs access for it', async () => {
    const access = { datatypes: [TODO], actions: ['read' as const], purpose: 'Plan your week' }
    const asked = async (options: { asksShared?: true }, more: { sharedWithMe?: boolean, whileAway?: boolean }) => {
      const op = new FakeOp({ par: true, ...options })
      await new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, access, ...more }).start()
      const form = new URLSearchParams(op.requests.find(r => r.url === `${BASE}/par`)?.body)
      return (JSON.parse(form.get('authorization_details') ?? '') as { shared_with_me?: boolean }[]).map(entry => entry.shared_with_me)
    }
    expect(await asked({ asksShared: true }, { sharedWithMe: true })).toEqual([true])
    // The entry for the app itself is about no person's page.
    expect(await asked({ asksShared: true }, { sharedWithMe: true, whileAway: true })).toEqual([true, undefined])
    expect(await asked({ asksShared: true }, {})).toEqual([undefined])
    expect(await asked({}, { sharedWithMe: true })).toEqual([undefined])

    const bare = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: new FakeOp({ par: true }).fetch, sharedWithMe: true })
    await expect(bare.start()).rejects.toThrow(TypeError)
  })

  it('asks to see who the person shares with through shareRecipients, apart from sharedWithMe', async () => {
    const access = { datatypes: [TODO], actions: ['read' as const], purpose: 'Plan your week' }
    const asked = async (options: { asksShared?: true, asksRecipients?: true }, more: { sharedWithMe?: boolean, shareRecipients?: boolean, whileAway?: boolean }) => {
      const op = new FakeOp({ par: true, ...options })
      await new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, access, ...more }).start()
      const form = new URLSearchParams(op.requests.find(r => r.url === `${BASE}/par`)?.body)
      return (JSON.parse(form.get('authorization_details') ?? '') as { shared_with_me?: boolean, share_recipients?: boolean }[])
        .map(entry => [entry.share_recipients, entry.shared_with_me])
    }
    const both = { asksShared: true, asksRecipients: true } as const
    expect(await asked(both, { shareRecipients: true })).toEqual([[true, undefined]])
    expect(await asked(both, { sharedWithMe: true })).toEqual([[undefined, true]])
    // The entry for the app itself is about no person's page.
    expect(await asked(both, { shareRecipients: true, sharedWithMe: true, whileAway: true })).toEqual([[true, true], [undefined, undefined]])
    // A server that does not know the field is not sent it.
    expect(await asked({ asksShared: true }, { shareRecipients: true })).toEqual([[undefined, undefined]])

    const bare = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: new FakeOp({ par: true }).fetch, shareRecipients: true })
    await expect(bare.start()).rejects.toThrow('shareRecipients needs access')
  })

  it('sends one authorization detail per entry, so each kind keeps its own actions', async () => {
    const op = new FakeOp({ par: true })
    const ENTRY = 'https://hypersona.org/shapehub/journal/1.0.0#Entry'
    const s = new OAuthSession({
      issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch,
      access: [
        { datatypes: [TODO], actions: ['read'] },
        { datatypes: [ENTRY], actions: ['read', 'create'], purpose: 'Write the day\'s entry' },
      ],
    })
    await s.start()
    const form = new URLSearchParams(op.requests.find(r => r.url === `${BASE}/par`)?.body)
    expect(JSON.parse(form.get('authorization_details') ?? '')).toEqual([
      { type: 'https://hypersona.app/ns/rar#persona-data', datatypes: [TODO], actions: ['read'] },
      { type: 'https://hypersona.app/ns/rar#persona-data', datatypes: [ENTRY], actions: ['read', 'create'], purpose: 'Write the day\'s entry' },
    ])
  })

  it('refuses an empty list before pushing anything', async () => {
    const op = new FakeOp({ par: true })
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, access: [] })
    await expect(s.start()).rejects.toThrow(TypeError)
    expect(op.requests.some(r => r.url === `${BASE}/par`)).toBe(false)
  })

  it('refuses two different purposes before pushing anything, as the server would', async () => {
    const ENTRY = 'https://hypersona.org/shapehub/journal/1.0.0#Entry'
    const twice = new FakeOp({ par: true })
    const refused = new OAuthSession({
      issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: twice.fetch,
      access: [{ datatypes: [TODO], actions: ['read'], purpose: 'Keep your to-dos' }, { datatypes: [ENTRY], actions: ['read'], purpose: 'Write the day\'s entry' }],
    })
    await expect(refused.start()).rejects.toThrow(/more than one purpose/)
    expect(twice.requests.some(r => r.url === `${BASE}/par`)).toBe(false)
    const same = new FakeOp({ par: true })
    const fine = new OAuthSession({
      issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: same.fetch,
      access: [{ datatypes: [TODO], actions: ['read'], purpose: 'Keep your days' }, { datatypes: [ENTRY], actions: ['read'], purpose: 'Keep your days' }],
    })
    await fine.start()
    expect(same.requests.some(r => r.url === `${BASE}/par`)).toBe(true)
  })

  it('starts nothing when the server names no endpoint, names one elsewhere, or refuses', async () => {
    for (const [options, code] of [
      [{}, 'discovery_failed'],
      [{ par: 'https://elsewhere.test/par' }, 'discovery_failed'],
      [{ par: 7 }, 'discovery_failed'],
      [{ par: true, parAnswer: { status: 401, body: { error: 'invalid_client' } } }, 'invalid_client'],
      [{ par: true, parAnswer: { status: 201, body: {} } }, 'server_error'],
    ] satisfies [FakeOpOptions, string][]) {
      const op = new FakeOp(options)
      const s = asking(op)
      expect((await failure(s.start())).code).toBe(code)
      expect((await failure(s.complete(`${REDIRECT_URI}?code=c&state=s`))).code).toBe('no_pending_authorization')
    }
  })
})

describe('the reason the server gives for a refusal', () => {
  const TODO = 'https://hypersona.org/shapehub/todo/1.2.0#Todo'
  const REASON = 'https://shapehub.org/hypersona/todoo@1#Todo is not a shape ShapeHub holds. Access is asked for by shape; GET /shapes lists them.'
  const refusedWith = (description: unknown) => new OAuthSession({
    issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, access: { datatypes: [TODO], actions: ['read'] },
    fetch: new FakeOp({ par: true, parAnswer: { status: 400, body: { error: 'invalid_authorization_details', error_description: description } } }).fetch,
  }).start()

  it('stands in the error of a refused connect request, which names the kind that is wrong', async () => {
    const error = await failure(refusedWith(REASON))
    expect(error).toMatchObject({ code: 'invalid_authorization_details', status: 400, description: REASON })
    expect(error.message).toBe(`The server refused the pushed authorization request (invalid_authorization_details, HTTP 400): ${REASON}`)
    expect(connectProblem(error, { page: 'http://localhost:5173' }).text).toContain(REASON)
  })

  it('stands in the error of a refused token request', async () => {
    const op = new FakeOp({ tokenError: 'invalid_grant' })
    const s = session(op)
    const error = await failure(s.complete(op.authorize((await s.start()).href)))
    expect(error).toMatchObject({ code: 'invalid_grant', status: 400, description: 'fixture refusal' })
    expect(error.message).toBe('The token endpoint refused the request (invalid_grant, HTTP 400): fixture refusal')
  })

  it('is one line without control or invisible characters, cut to 300 characters', async () => {
    expect((await failure(refusedWith('  one\r\n\u001b[31mtwo\u2028three\u202e\u200b!  '))).description).toBe('one [31mtwo three!')
    const long = (await failure(refusedWith('😀'.repeat(400)))).description ?? ''
    expect([...long]).toHaveLength(300)
    expect(long.endsWith('😀…')).toBe(true)
  })

  it('is left out when there is none, and the message is as it was', async () => {
    for (const none of [undefined, 7, { text: 'x' }, '', ' \n\u0000']) {
      const error = await failure(refusedWith(none))
      expect(error.description).toBeUndefined()
      expect(error.message).toBe('The server refused the pushed authorization request (invalid_authorization_details, HTTP 400)')
    }
  })

  // A server that repeats what it was sent, plainly, at the end of a long text, or broken up in it.
  const echoes = [
    (secret: string) => `Refused: ${secret}`,
    (secret: string) => `${'x'.repeat(290)}${secret}`,
    (secret: string) => `Refused: ${secret.slice(0, 3)}\u200b${secret.slice(3)}`,
    (secret: string) => `Refused: ${secret.slice(0, 3)}\n${secret.slice(3)}`,
    (secret: string) => `Refused: ${secret.toLowerCase()}`,
    (secret: string) => `Refused: ${secret.toUpperCase()}`,
  ]
  const repeating = (path: string, echo: (secret: string) => string, name: string, seen: string[], op: FakeOp): typeof fetch => async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== `${BASE}${path}`) return op.fetch(input, init)
    const secret = new URLSearchParams(String(init?.body)).get(name) ?? ''
    seen.push(secret)
    return new Response(JSON.stringify({ error: 'invalid_request', error_description: echo(secret) }), { status: 400 })
  }

  it.each(['state', 'nonce', 'login_hint'])('is left out when it repeats the %s of the connect request', async name => {
    for (const echo of echoes) {
      const seen: string[] = []
      const op = new FakeOp({ par: true })
      const s = new OAuthSession({
        issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, access: { datatypes: [TODO], actions: ['read'] },
        fetch: repeating('/par', echo, name, seen, op),
      })
      const error = await failure(s.start(name === 'login_hint' ? { loginHint: 'Some.One@Example.com' } : {}))
      expect(seen[0]?.length).toBeGreaterThan(8)
      expect(error.code).toBe('invalid_request')
      expect(error.description).toBeUndefined()
      expect(error.message).toBe('The server refused the pushed authorization request (invalid_request, HTTP 400)')
    }
  })

  it.each(['code', 'code_verifier'])('is left out when it repeats the %s of the token request', async name => {
    for (const echo of echoes) {
      const seen: string[] = []
      const op = new FakeOp()
      const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: repeating('/token', echo, name, seen, op) })
      const error = await failure(s.complete(op.authorize((await s.start()).href)))
      expect(seen[0]?.length).toBeGreaterThan(4)
      expect(error.description).toBeUndefined()
      expect(error.message).toBe('The token endpoint refused the request (invalid_request, HTTP 400)')
    }
  })
})

describe('a session with a store (fake OP)', () => {
  const memory = () => {
    const items = new Map<string, string>()
    return {
      items,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value) },
      removeItem: (key: string) => { items.delete(key) },
    }
  }
  const stored = (op: FakeOp, store: ReturnType<typeof memory>, now?: () => number) =>
    new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store, now })

  it('completes on a new page what another page started, and stays connected on the page after', async () => {
    const op = new FakeOp({ idClaims: { name: 'Personal' } })
    const store = memory()
    const request = await stored(op, store).start()
    const callback = op.authorize(request.href)

    const returned = stored(op, store)
    await returned.complete(callback)
    expect(returned.connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Personal' })

    const reloaded = stored(op, store)
    expect(reloaded.token()).toBe(ACCESS_TOKEN)
    expect(reloaded.connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Personal' })
    // The state was spent: the same callback starts nothing a second time.
    expect((await failure(stored(op, store).complete(callback))).code).toBe('no_pending_authorization')
  })

  it('keeps only the remembered persona and its storage address once the token expired, and nothing after a disconnect', async () => {
    const op = new FakeOp()
    const store = memory()
    let time = 1_000
    const s = stored(op, store, () => time)
    await connect(op, s)
    expect(store.items.size).toBe(1)
    time += 3_600_001
    expect(s.token()).toBeUndefined()
    const [record] = [...store.items.values()]
    // The token and the connection are gone; the remembered persona and its storage address stay for the next start.
    expect(Object.keys(JSON.parse(record!) as object).filter(key => key !== 'issuer')).toEqual(['persona', 'storage'])
    expect(stored(op, store).connection()).toBeUndefined()

    const shared = memory()
    const asking = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store: shared, now: () => time, persona: 'ask' })
    await connect(op, asking)
    time += 3_600_001
    expect(asking.token()).toBeUndefined()
    expect(shared.items.size).toBe(0)

    const again = stored(op, store)
    await connect(op, again)
    again.disconnect()
    expect(store.items.size).toBe(0)
    expect(stored(op, store).token()).toBeUndefined()
  })

  it('keeps one record per issuer, client and resource', async () => {
    const op = new FakeOp()
    const store = memory()
    await connect(op, stored(op, store))
    const other = new OAuthSession({ issuer: BASE, clientId: 'https://other.example/client.json', redirectUri: REDIRECT_URI, fetch: op.fetch, store })
    expect(other.token()).toBeUndefined()
    const named = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, store })
    expect(named.token()).toBeUndefined()
  })

  it('drops a pending request whose kept issuer is not the configured one or has its token endpoint elsewhere', async () => {
    const op = new FakeOp()
    for (const change of [{ tokenEndpoint: 'https://elsewhere.example/token' }, { issuer: 'https://elsewhere.example' }, { tokenEndpoint: 'not an address' }]) {
      const store = memory()
      const request = await stored(op, store).start()
      const [key] = [...store.items.keys()]
      const record = JSON.parse(store.items.get(key!)!) as { issuer: Record<string, unknown> }
      store.items.set(key!, JSON.stringify({ ...record, issuer: { ...record.issuer, ...change } }))
      const returned = stored(op, store)
      expect((await failure(returned.complete(op.authorize(request.href)))).code).toBe('no_pending_authorization')
      expect(returned.token()).toBeUndefined()
    }
  })

  it('ignores a record that is not a session, and works when the store refuses', async () => {
    const op = new FakeOp()
    for (const raw of ['not json', '7', '{"current":{"accessToken":7,"tokenType":"Bearer"}}', '{"current":{"accessToken":"t","tokenType":"mac"}}', '{"pending":{"material":{"codeVerifier":"v","codeChallenge":"c","state":"s"}}}']) {
      const store = memory()
      const probe = stored(op, store)
      probe.disconnect()
      await probe.start()
      const [key] = [...store.items.keys()]
      store.items.set(key!, raw)
      const s = stored(op, store)
      expect(s.token()).toBeUndefined()
      expect((await failure(s.complete(`${REDIRECT_URI}?code=c&state=s`))).code).toBe('no_pending_authorization')
    }
    const refusing = { getItem: () => { throw new Error('refused') }, setItem: () => { throw new Error('refused') }, removeItem: () => { throw new Error('refused') } }
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store: refusing })
    await connect(op, s)
    expect(s.token()).toBe(ACCESS_TOKEN)
    s.disconnect()
    expect(s.token()).toBeUndefined()
  })
})

describe('choosing a persona (fake OP)', () => {
  const WORK = `${BASE}/cid/0b6f2c1e-5a3d-4f7e-9c21-8d4e6a1b2c3f`
  const blind = (op: FakeOp, extra: Partial<ConstructorParameters<typeof OAuthSession>[0]> = {}) =>
    new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, ...extra })
  const params = (request: { href: string }) => new URL(request.href).searchParams

  it('adds login_hint and prompt to a built request, and refuses malformed ones', async () => {
    const material = await createAuthorizationMaterial()
    const base = { authorizationEndpoint: `${BASE}/authorize`, issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }
    const request = buildAuthorizationRequest({ ...base, loginHint: SUBJECT, prompt: ['select_account', 'consent', 'consent'] }, material)
    expect(params(request).get('login_hint')).toBe(SUBJECT)
    expect(params(request).get('prompt')).toBe('select_account consent')
    expect(request.loginHint).toBe(SUBJECT)
    expect(request.prompt).toEqual(['select_account', 'consent'])
    const plain = buildAuthorizationRequest({ ...base, prompt: [] }, material)
    expect(params(plain).has('prompt')).toBe(false)
    expect(params(plain).has('login_hint')).toBe(false)
    for (const loginHint of ['', 'two words', 'x'.repeat(601)]) {
      expect(() => buildAuthorizationRequest({ ...base, loginHint }, material)).toThrow(OAuthError)
    }
    for (const prompt of [['login'], ['none', 'consent']] as never[]) {
      expect(() => buildAuthorizationRequest({ ...base, prompt }, material)).toThrow(OAuthError)
    }
  })

  it('remembers the persona and names it as the hint of the next start', async () => {
    const op = new FakeOp()
    const s = blind(op)
    expect(params(await s.start()).has('login_hint')).toBe(false)
    await connect(op, s)
    const next = params(await s.start())
    expect(next.get('login_hint')).toBe(STORAGE)
    expect(next.has('prompt')).toBe(false)
    s.disconnect({ keepPersona: true })
    expect(s.token()).toBeUndefined()
    expect(params(await s.start()).get('login_hint')).toBe(STORAGE)
    s.disconnect()
    expect(params(await s.start()).has('login_hint')).toBe(false)
  })

  it('keeps the remembered persona across pages and after the token expired', async () => {
    const op = new FakeOp()
    const items = new Map<string, string>()
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
    let time = 1_000
    await connect(op, blind(op, { store, now: () => time }))
    time += 3_600_001
    const later = blind(op, { store, now: () => time })
    expect(later.token()).toBeUndefined()
    expect(params(await later.start()).get('login_hint')).toBe(STORAGE)
  })

  it('drops a kept persona that is not a hint', async () => {
    const op = new FakeOp()
    for (const persona of [7, '', 'two words', 'x'.repeat(601)]) {
      const items = new Map<string, string>()
      const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
      await blind(op, { store }).start()
      const [key] = [...items.keys()]
      items.set(key!, JSON.stringify({ persona }))
      expect(params(await blind(op, { store }).start()).has('login_hint')).toBe(false)
    }
  })

  it('asks which persona on a switch, marking the current one, and shows consent on a review', async () => {
    const op = new FakeOp()
    const s = blind(op)
    await connect(op, s)
    const sw = params(await s.start({ persona: 'ask' }))
    expect(sw.get('prompt')).toBe('select_account')
    expect(sw.get('login_hint')).toBe(STORAGE)
    expect(params(await s.start({ review: true })).get('prompt')).toBe('consent')
    expect(params(await s.start({ loginHint: WORK })).get('login_hint')).toBe(WORK)
  })

  it('removes a remembered persona from the store once the session asks instead', async () => {
    const op = new FakeOp()
    const items = new Map<string, string>()
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
    let time = 1_000
    const s = blind(op, { store, now: () => time })
    await connect(op, s)
    time += 3_600_001
    expect(s.token()).toBeUndefined()
    expect(items.size).toBe(1)
    blind(op, { store, persona: 'ask' })
    expect(items.size).toBe(0)
  })

  it('asks every time and remembers nothing with persona: ask', async () => {
    const op = new FakeOp()
    const s = blind(op, { persona: 'ask' })
    await connect(op, s)
    const next = params(await s.start())
    expect(next.get('prompt')).toBe('select_account')
    expect(next.has('login_hint')).toBe(false)
  })

  it('sends no remembered hint and no prompt for a session with a resource', async () => {
    const op = new FakeOp()
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, persona: 'ask' })
    await connect(op, s)
    const next = params(await s.start())
    expect(next.has('login_hint')).toBe(false)
    expect(next.has('prompt')).toBe(false)
    expect(params(await s.start({ persona: 'ask' })).get('prompt')).toBe('select_account')
  })

  it('pushes the hint and the prompt with a pushed request', async () => {
    const op = new FakeOp({ par: true })
    const s = blind(op, { access: { datatypes: ['https://hypersona.org/shapehub/todo/1.2.0#Todo'], actions: ['read'] } })
    await connect(op, s)
    const request = await s.start({ persona: 'ask' })
    expect(params(request).has('login_hint')).toBe(false)
    const pushed = op.pushed.get(params(request).get('request_uri') ?? '')
    expect(pushed?.get('login_hint')).toBe(STORAGE)
    expect(pushed?.get('prompt')).toBe('select_account')
  })

  it('fires persona-changed when a connection completes for another persona, and not before', async () => {
    const first = new FakeOp()
    const items = new Map<string, string>()
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
    const changes: PersonaChangedDetail[] = []
    const watch = (s: OAuthSession) => {
      s.addEventListener(PERSONA_CHANGED_EVENT, event => changes.push((event as CustomEvent<PersonaChangedDetail>).detail))
      return s
    }
    await connect(first, watch(blind(first, { store })))
    await connect(first, watch(blind(first, { store })))
    expect(changes).toEqual([])

    const work = new FakeOp({ subject: WORK, idClaims: { name: 'Work' } })
    const s = watch(blind(work, { store }))
    await s.complete(work.authorize((await s.start({ persona: 'ask' })).href))
    const connection = { subject: WORK, storage: `${BASE}/p/0b6f2c1e-5a3d-4f7e-9c21-8d4e6a1b2c3f/storage`, name: 'Work' }
    expect(changes).toEqual([{ previous: SUBJECT, previousStorage: STORAGE, connection }])
    expect(s.connection()).toEqual(connection)
    expect(params(await s.start()).get('login_hint')).toBe(connection.storage)
  })
})

describe('one identifier, several storages (fake OP)', () => {
  const data = 'https://hypersona.app/ns/rar#persona-data'
  const other = `${BASE}/p/0b6f2c1e-5a3d-4f7e-9c21-8d4e6a1b2c3f/`
  const memory = () => {
    const items = new Map<string, string>()
    return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
  }
  const session = (op: FakeOp, store: ReturnType<typeof memory>, changes: PersonaChangedDetail[]) => {
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store })
    s.addEventListener(PERSONA_CHANGED_EVENT, event => changes.push((event as CustomEvent<PersonaChangedDetail>).detail))
    return s
  }
  const connectTo = async (op: FakeOp, s: OAuthSession) => s.complete(op.authorize((await s.start()).href))

  it('fires persona-changed when the subject stays and the storage changes', async () => {
    const store = memory()
    const changes: PersonaChangedDetail[] = []
    const first = new FakeOp({ details: [{ type: data, locations: [`${BASE}/p/${PERSONA}/`] }] })
    await connectTo(first, session(first, store, changes))
    await connectTo(first, session(first, store, changes))
    expect(changes).toEqual([])

    const second = new FakeOp({ details: [{ type: data, locations: [other] }] })
    const s = session(second, store, changes)
    await connectTo(second, s)
    const connection = { subject: SUBJECT, storage: `${other}storage` }
    expect(changes).toEqual([{ previous: SUBJECT, previousStorage: STORAGE, connection }])
    expect(s.connection()).toEqual(connection)
  })

  it('names the storage in use on a reconnect and on a switch, since the identifier names no persona', async () => {
    const store = memory()
    const op = new FakeOp({ details: [{ type: data, locations: [other] }] })
    const s = session(op, store, [])
    await connectTo(op, s)
    expect(s.connection()?.subject).toBe(SUBJECT)
    const hint = async (from: OAuthSession, options = {}) => new URL((await from.start(options)).href).searchParams.get('login_hint')
    expect(await hint(s)).toBe(`${other}storage`)
    expect(await hint(s, { persona: 'ask' })).toBe(`${other}storage`)
    // Another page of the app, and a session that lost its access.
    const later = session(op, store, [])
    expect(await hint(later)).toBe(`${other}storage`)
    later.disconnect({ keepPersona: true })
    expect(await hint(later, { persona: 'ask' })).toBe(`${other}storage`)
    expect(await hint(later, { loginHint: SUBJECT })).toBe(SUBJECT)
  })

  it('names the identifier when the record of an older version holds no storage', async () => {
    const items = new Map<string, string>()
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
    const op = new FakeOp({})
    await session(op, store, []).start()
    const [key] = [...items.keys()]
    for (const storage of [undefined, 'two words', 'x'.repeat(601)]) {
      items.set(key!, JSON.stringify({ persona: SUBJECT, storage }))
      const request = await session(op, store, []).start()
      expect(new URL(request.href).searchParams.get('login_hint')).toBe(SUBJECT)
    }
  })

  it('still knows the storage before after a disconnect that keeps the persona', async () => {
    const store = memory()
    const changes: PersonaChangedDetail[] = []
    const first = new FakeOp({ details: [{ type: data, locations: [`${BASE}/p/${PERSONA}/`] }] })
    const s = session(first, store, changes)
    await connectTo(first, s)
    s.disconnect({ keepPersona: true })
    const second = new FakeOp({ details: [{ type: data, locations: [other] }] })
    await connectTo(second, session(second, store, changes))
    expect(changes.map(change => change.previousStorage)).toEqual([STORAGE])

    const again = session(second, store, changes)
    again.disconnect()
    await connectTo(first, session(first, store, changes))
    expect(changes).toHaveLength(1)
  })
})

// A read of the old connection can come back refused after the person pressed Connect again: the app then ends the
// session once more (THU-1370).
describe('a session that is ended while a new connection starts (fake OP)', () => {
  /** Connects, disconnects and starts again. The session ends once more, `turns` turns after the server's details came. */
  async function endedAfter(turns: number) {
    const items = new Map<string, string>()
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
    const op = new FakeOp({ par: true })
    let again = false
    let pushed = false
    let ended = false
    const end = async () => {
      for (let turn = 0; turn < turns; turn++) await Promise.resolve()
      if (pushed) return
      ended = true
      s.disconnect({ keepPersona: true })
    }
    const doFetch: typeof fetch = async (input, init) => {
      if (init?.method === 'POST') pushed = again
      const answer = await op.fetch(input, init)
      if (again && init?.method !== 'POST') void end()
      return answer
    }
    const open = () => new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: doFetch, store, access: { datatypes: [`${BASE}/shapes/todo/1.4.0#Todo`], actions: ['read'] } })
    const s = open()
    await s.complete(op.authorize((await s.start()).href))
    s.disconnect({ keepPersona: true })
    again = true
    const { href } = await s.start()
    again = false
    // Hypersona sends the person back to a new page of the app.
    const back = open()
    await back.complete(op.authorize(href))
    return { ended, connection: back.connection() }
  }

  it('starts and completes whenever that happens before the request is pushed', async () => {
    let moments = 0
    for (let turns = 0; turns < 60; turns++) {
      const { ended, connection } = await endedAfter(turns)
      expect(connection).toBeDefined()
      if (ended) moments++
    }
    // Before, between and after the steps of a start.
    expect(moments).toBeGreaterThan(5)
  })
})

describe('refresh tokens (fake OP)', () => {
  const memory = () => {
    const items = new Map<string, string>()
    return {
      items,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value) },
      removeItem: (key: string) => { items.delete(key) },
    }
  }
  const stored = (op: FakeOp, store: ReturnType<typeof memory>, now?: () => number) =>
    new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store, now })
  const refreshes = (op: FakeOp) => op.requests.filter(r => r.url === `${BASE}/token` && new URLSearchParams(r.body).get('grant_type') === 'refresh_token')
  const kept = (store: ReturnType<typeof memory>) => JSON.parse([...store.items.values()][0]!) as { current?: { refreshToken?: string }, persona?: string }

  it('keeps the refresh token in the store, and trades it once the access token expired', async () => {
    const op = new FakeOp({ refresh: true, idClaims: { name: 'Personal' } })
    const store = memory()
    let time = 1_000
    const s = stored(op, store, () => time)
    await connect(op, s)
    expect(kept(store).current?.refreshToken).toBe('fixture-refresh-1-not-a-real-credential')
    expect(await s.fresh()).toBe(ACCESS_TOKEN)
    expect(refreshes(op)).toHaveLength(0)

    time += 3_600_001
    expect(s.token()).toBeUndefined()
    // Expired but refreshable: the app is still connected, to the same persona.
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Personal' })
    // Reopened later, the app is connected from the store alone.
    expect(stored(op, store, () => time).connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Personal' })

    expect(await s.fresh()).toBe(ACCESS_TOKEN)
    const [sent] = refreshes(op)
    const form = new URLSearchParams(sent!.body)
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'refresh_token', refresh_token: 'fixture-refresh-1-not-a-real-credential', client_id: CLIENT_ID })
    expect(kept(store).current?.refreshToken).toBe('fixture-refresh-2-not-a-real-credential')
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE, name: 'Personal' })
    expect(s.token()).toBe(ACCESS_TOKEN)
  })

  it('refreshes a minute ahead of expiry, and sends the resource of a session that names one', async () => {
    const op = new FakeOp({ refresh: true })
    let time = 1_000
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, now: () => time })
    await connect(op, s)
    time += 3_600_000 - 59_000
    expect(s.token()).toBe(ACCESS_TOKEN)
    expect(await s.fresh()).toBe(ACCESS_TOKEN)
    expect(new URLSearchParams(refreshes(op)[0]!.body).get('resource')).toBe(RESOURCE)
  })

  it('sends one refresh for many requests at once', async () => {
    const op = new FakeOp({ refresh: true })
    let time = 1_000
    const s = stored(op, memory(), () => time)
    await connect(op, s)
    time += 3_600_001
    expect(await Promise.all([s.fresh(), s.fresh(), s.fresh()])).toEqual([ACCESS_TOKEN, ACCESS_TOKEN, ACCESS_TOKEN])
    expect(refreshes(op)).toHaveLength(1)
    expect(op.revoked).toBe(false)
  })

  it('uses the token another page already refreshed, instead of sending the spent refresh token', async () => {
    const op = new FakeOp({ refresh: true })
    const store = memory()
    let time = 1_000
    const first = stored(op, store, () => time)
    await connect(op, first)
    const second = stored(op, store, () => time)
    time += 3_600_001
    expect(await first.fresh()).toBe(ACCESS_TOKEN)
    expect(await second.fresh()).toBe(ACCESS_TOKEN)
    expect(refreshes(op)).toHaveLength(1)
    expect(op.revoked).toBe(false)
  })

  it('takes one refresh at a time across pages through the Web Locks API', async () => {
    const op = new FakeOp({ refresh: true })
    const store = memory()
    let time = 1_000
    const first = stored(op, store, () => time)
    await connect(op, first)
    const second = stored(op, store, () => time)
    time += 3_600_001
    const names: string[] = []
    let tail: Promise<unknown> = Promise.resolve()
    const locks = {
      request: (name: string, work: () => Promise<unknown>) => {
        names.push(name)
        const run = tail.then(work)
        tail = run.catch(() => undefined)
        return run
      },
    }
    vi.stubGlobal('navigator', { locks })
    try {
      expect(await Promise.all([first.fresh(), second.fresh()])).toEqual([ACCESS_TOKEN, ACCESS_TOKEN])
    } finally {
      vi.unstubAllGlobals()
    }
    expect(names).toHaveLength(2)
    expect(names[0]).toBe(names[1])
    expect(names[0]).toMatch(/:refresh$/u)
    expect(refreshes(op)).toHaveLength(1)
    expect(op.revoked).toBe(false)
  })

  it('stays connected while the server cannot be reached or fails, and refreshes once it is back', async () => {
    for (const fail of ['offline', 500, 429] as const) {
      const op = new FakeOp({ refresh: true })
      const store = memory()
      let time = 1_000
      const s = stored(op, store, () => time)
      await connect(op, s)
      time += 3_600_001
      const inner = op.fetch
      const failing: typeof fetch = async (input, init) => (String(input) === `${BASE}/token` && fail !== 'offline'
        ? new Response(JSON.stringify({ error: 'server_error' }), { status: fail, headers: { 'Content-Type': 'application/json' } })
        : inner(input, init))
      op.offline = fail === 'offline'
      const reopened = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: failing, store, now: () => time })
      expect(await reopened.fresh()).toBeUndefined()
      expect(reopened.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
      expect(kept(store).current?.refreshToken).toBe('fixture-refresh-1-not-a-real-credential')
      op.offline = false
      expect(await stored(op, store, () => time).fresh()).toBe(ACCESS_TOKEN)
    }
  })

  it('drops the connection and keeps the remembered persona when the server refuses the refresh', async () => {
    const op = new FakeOp({ refresh: true })
    const store = memory()
    let time = 1_000
    const s = stored(op, store, () => time)
    await connect(op, s)
    time += 3_600_001
    // A used refresh token came back elsewhere: the server ended every token of the connection.
    op.revoked = true
    expect(await s.fresh()).toBeUndefined()
    expect(s.connection()).toBeUndefined()
    expect(kept(store).current).toBeUndefined()
    expect(kept(store).persona).toBe(SUBJECT)
    expect(stored(op, store, () => time).connection()).toBeUndefined()
  })

  it('refreshes before a request to storage, and only for the storage origin', async () => {
    const op = new FakeOp({ refresh: true })
    let time = 1_000
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, now: () => time })
    await connect(op, s)
    time += 3_600_001
    const client = createClient({ base: BASE, persona: PERSONA, fetch: op.fetch, auth: s })
    const todos = await client.shape(todoShape, { container: 'Todos' })
    await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-08T08:00:00.000Z' })
    expect(refreshes(op)).toHaveLength(1)
    expect(op.requests.filter(r => r.url.startsWith(`${BASE}/p/`)).at(-1)?.headers.get('Authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)

    const seen: string[] = []
    const wrapped = bearerFetch({ token: () => undefined, fresh: async () => { seen.push('fresh'); return 'x' } }, BASE, async () => new Response('{}'))
    await wrapped('https://other.example/data')
    await wrapped('/relative')
    expect(seen).toEqual([])
  })
})

describe('bearer attach (fake OP)', () => {
  it('is refused with a 401 pointing at the metadata before connecting, and works after', async () => {
    const op = new FakeOp()
    const s = session(op)
    const anonymous = createClient({ base: BASE, persona: PERSONA, fetch: op.fetch, auth: s })
    await expect(anonymous.shape(todoShape, { container: 'Todos' })).rejects.toMatchObject({ status: 401 })
    await connect(op, s)
    const todos = await anonymous.shape(todoShape, { container: 'Todos' })
    const created = await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-08T08:00:00.000Z' })
    expect((await todos.read(created.resource)).data.name).toBe('Water the plants')
    const stored = op.requests.filter(r => r.url.startsWith(`${BASE}/p/`))
    expect(stored.at(-1)?.headers.get('Authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
  })

  it('attaches the token only to the target origin', async () => {
    const seen: Headers[] = []
    const inner: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers))
      return new Response('{}')
    }
    const wrapped = bearerFetch({ token: () => 'hypersona-token' }, BASE, inner)
    await wrapped(`${BASE}/p/x`)
    await wrapped('https://other.example/data')
    expect(seen[0]?.get('Authorization')).toBe('Bearer hypersona-token')
    expect(seen[1]?.has('Authorization')).toBe(false)
  })

  it('never forwards a caller-supplied (for example Google) token', async () => {
    const seen: (string | null)[] = []
    const inner: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers).get('Authorization'))
      return new Response('{}')
    }
    const google = { Authorization: 'Bearer ya29.google-access-token' }
    const withSession = bearerFetch({ token: () => 'hypersona-token' }, BASE, inner)
    const withoutSession = bearerFetch({ token: () => undefined }, BASE, inner)
    await withSession(`${BASE}/p/x`, { headers: google })
    await withSession('https://other.example/', { headers: google })
    await withoutSession(`${BASE}/p/x`, { headers: google })
    await withoutSession(new Request(`${BASE}/p/x`, { headers: google }))
    expect(seen).toEqual(['Bearer hypersona-token', null, null, null])
  })

  it('refuses an issuer other than the configured Hypersona issuer', async () => {
    const op = new FakeOp({ metadataIssuer: 'https://accounts.google.com' })
    const error = await failure(session(op).start())
    expect(error.code).toBe('discovery_failed')
  })
})

describe('secrets stay out of logs', () => {
  it('writes nothing to the console during a full flow, including failures', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method => vi.spyOn(console, method).mockImplementation(() => undefined))
    const op = new FakeOp()
    const s = session(op)
    await connect(op, s)
    await failure(session(new FakeOp({ tokenError: 'invalid_grant' })).complete('x://y'))
    const bad = session(op)
    await bad.start()
    await failure(bad.complete(`${REDIRECT_URI}?code=c&state=wrong`))
    expect(spies.flatMap(spy => spy.mock.calls)).toEqual([])
  })

  it('keeps the token out of error messages from storage calls', async () => {
    const op = new FakeOp()
    const s = session(op)
    await connect(op, s)
    const client = createClient({ base: BASE, persona: PERSONA, fetch: op.fetch, auth: s })
    const error = await client.lws.read(`${BASE}/p/${PERSONA}/r/missing`).catch((e: unknown) => e as Error)
    expect(String((error as Error).message)).not.toContain(ACCESS_TOKEN)
  })
})

const listen = (handler: Parameters<typeof createServer>[1]): Promise<{ server: Server, url: string }> =>
  new Promise(resolve => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }))
  })

const hangs: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error))
  })

describe('redirects (real local servers)', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      server.close()
    }
  })

  it('does not follow a redirect on the token POST, so code and verifier never reach another origin', async () => {
    let received = ''
    const target = await listen((req, res) => {
      req.on('data', chunk => { received += String(chunk) })
      req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{"access_token":"minted-elsewhere","token_type":"Bearer"}') })
    })
    const origin = await listen((_req, res) => { res.writeHead(307, { Location: `${target.url}/token` }); res.end() })
    servers.push(target.server, origin.server)
    const error = await failure(exchangeCode({
      tokenEndpoint: `${origin.url}/token`, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, code: 'secret-code', codeVerifier: 'secret-verifier',
    }))
    expect(error.code).toBe('server_error')
    expect(received).toBe('')
  })

  it('does not follow a redirect during discovery', async () => {
    let hits = 0
    const target = await listen((_req, res) => { hits++; res.end('{}') })
    const origin = await listen((_req, res) => { res.writeHead(302, { Location: target.url }); res.end() })
    servers.push(target.server, origin.server)
    const error = await failure(discover({ resource: `${origin.url}/p/1` }))
    expect(error.code).toBe('discovery_failed')
    expect(hits).toBe(0)
  })

  it('times out a token endpoint that never answers', async () => {
    const origin = await listen(() => undefined)
    servers.push(origin.server)
    const error = await failure(exchangeCode({
      tokenEndpoint: `${origin.url}/token`, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, code: 'c', codeVerifier: 'v', timeoutMs: 50,
    }))
    expect(error.code).toBe('server_error')
  })
})

describe('request hardening (fake OP)', () => {
  it('sends discovery and token requests with redirect error, no credentials and a timeout signal', async () => {
    const op = new FakeOp()
    const inits: RequestInit[] = []
    const spy: typeof fetch = (input, init) => {
      inits.push(init ?? {})
      return op.fetch(input, init)
    }
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: spy })
    await s.complete(op.authorize((await s.start()).href))
    expect(inits).toHaveLength(3)
    for (const init of inits) {
      expect(init.redirect).toBe('error')
      expect(init.credentials).toBe('omit')
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
  })

  it('bounds discovery with a configurable timeout', async () => {
    const error = await failure(discover({ resource: RESOURCE, fetch: hangs, timeoutMs: 20 }))
    expect(error.code).toBe('discovery_failed')
  })

  it('bounds the token exchange with a configurable timeout', async () => {
    const error = await failure(exchangeCode({
      tokenEndpoint: `${BASE}/token`, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, code: 'c', codeVerifier: 'v', fetch: hangs, timeoutMs: 20,
    }))
    expect(error.code).toBe('server_error')
  })

  it('passes the session timeout to discovery', async () => {
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: hangs, timeoutMs: 20 })
    expect((await failure(s.start())).code).toBe('discovery_failed')
  })

  it('passes the pinned issuer to discovery', async () => {
    const s = new OAuthSession({ issuer: 'https://pinned.test', clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: new FakeOp().fetch })
    expect((await failure(s.start())).message).toContain('unexpected authorization server')
  })

  it('looks for OpenID configuration under an issuer path', async () => {
    const issuer = 'https://op.test/tenant'
    const seen: string[] = []
    const fetchImpl: typeof fetch = async input => {
      const url = String(input)
      seen.push(url)
      if (url === 'https://op.test/.well-known/oauth-protected-resource/p/1') {
        return new Response(JSON.stringify({ resource: 'https://op.test/p/1', authorization_servers: [issuer] }))
      }
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }))
      }
      return new Response('', { status: 404 })
    }
    const found = await discover({ resource: 'https://op.test/p/1', issuer, fetch: fetchImpl })
    expect(found.issuer.tokenEndpoint).toBe(`${issuer}/token`)
    expect(seen).toContain('https://op.test/.well-known/oauth-authorization-server/tenant')
  })
})

describe('callback hardening', () => {
  it.each(['<img src=x onerror=alert(1)>', 'a'.repeat(65), 'bad value', ''])('does not echo the error value %j', async value => {
    const op = new FakeOp()
    const s = session(op)
    const request = await s.start()
    const error = await failure(s.complete(`${REDIRECT_URI}?error=${encodeURIComponent(value)}&state=${request.state}`))
    expect(error.code).toBe('server_error')
    if (value !== '') expect(error.message).not.toContain(value)
  })

  it('does not echo an unsafe error from the token endpoint', async () => {
    const respond: typeof fetch = async () => new Response(JSON.stringify({ error: '<script>x</script>' }), { status: 400 })
    const error = await failure(exchangeCode({ tokenEndpoint: `${BASE}/token`, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, code: 'c', codeVerifier: 'v', fetch: respond }))
    expect(error.code).toBe('server_error')
    expect(error.message).not.toContain('script')
  })

  it('reports a malformed callback URL as invalid_request without exposing it', async () => {
    const op = new FakeOp()
    const s = session(op)
    await s.start()
    const error = await failure(s.complete('code=SECRET-CODE&state=x'))
    expect(error.code).toBe('invalid_request')
    expect(error).not.toHaveProperty('input')
    expect(error.message).not.toContain('SECRET-CODE')
    expect(error.cause).toBeUndefined()
  })

  it('spends the state when the callback carries an error or no code', async () => {
    const op = new FakeOp()
    const s = session(op)
    const request = await s.start()
    expect((await failure(s.complete(`${REDIRECT_URI}?error=access_denied&state=${request.state}`))).code).toBe('access_denied')
    expect((await failure(s.complete(op.authorize(request.href)))).code).toBe('no_pending_authorization')
    const second = await s.start()
    expect((await failure(s.complete(`${REDIRECT_URI}?state=${second.state}`))).code).toBe('invalid_request')
    expect((await failure(s.complete(op.authorize(second.href)))).code).toBe('no_pending_authorization')
  })

  it('keeps the state when the callback state is wrong', async () => {
    const op = new FakeOp()
    const s = session(op)
    const request = await s.start()
    expect((await failure(s.complete(`${REDIRECT_URI}?code=c&state=wrong`))).code).toBe('state_mismatch')
    await s.complete(op.authorize(request.href))
    expect(s.token()).toBe(ACCESS_TOKEN)
  })

  it.each([
    ['a prefix', (state: string) => state.slice(0, -1)],
    ['an extension', (state: string) => `${state}x`],
    ['empty', () => ''],
    ['the same length, last character changed', (state: string) => `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`],
  ])('rejects state that is %s', (_name, mutate) => {
    expect(() => parseCallback(`${REDIRECT_URI}?code=c&state=${mutate('abcdefgh')}`, 'abcdefgh')).toThrow(expect.objectContaining({ code: 'state_mismatch' }))
    expect(parseCallback(`${REDIRECT_URI}?code=c&state=abcdefgh`, 'abcdefgh')).toBe('c')
  })
})

describe('issuer identification (RFC 9207)', () => {
  it('accepts a matching iss and requires it when the server advertises support', async () => {
    const op = new FakeOp({ issParameter: true })
    const s = session(op)
    await connect(op, s)
    expect(s.token()).toBe(ACCESS_TOKEN)
    const missing = session(op)
    const request = await missing.start()
    const withoutIss = op.authorize(request.href).replace(/[?&]iss=[^&]*/u, '')
    expect((await failure(missing.complete(withoutIss))).code).toBe('issuer_mismatch')
  })

  it('rejects a callback from a different issuer', async () => {
    const op = new FakeOp()
    const s = session(op)
    const request = await s.start()
    const callback = `${op.authorize(request.href)}&iss=${encodeURIComponent('https://evil.test')}`
    const error = await failure(s.complete(callback))
    expect(error.code).toBe('issuer_mismatch')
    expect(op.requests.some(r => r.url === `${BASE}/token`)).toBe(false)
  })

  it('does not require iss when the server does not advertise it', async () => {
    const op = new FakeOp()
    const s = session(op)
    await connect(op, s)
    expect(s.token()).toBe(ACCESS_TOKEN)
  })
})

describe('bearer origin matching', () => {
  const attached = async (url: string): Promise<boolean> => {
    let header: string | null = null
    const inner: typeof fetch = async (_input, init) => {
      header = new Headers(init?.headers).get('Authorization')
      return new Response('{}')
    }
    await bearerFetch({ token: () => 't' }, 'https://hypersona.example', inner)(url)
    return header !== null
  }

  it.each([
    ['https://hypersona.example/p/1', true],
    ['https://HYPERSONA.example:443/p/1', true],
    ['https://hypersona.example@evil.test/p/1', false],
    ['https://hypersona.example.evil.test/p/1', false],
    ['https://evil.test/https://hypersona.example/p/1', false],
    ['https://evil.test/?u=https://hypersona.example', false],
    ['https://hypersona.example:8443/p/1', false],
    ['http://hypersona.example/p/1', false],
    ['https://sub.hypersona.example/p/1', false],
    ['https://hypersona.examples/p/1', false],
  ])('%s -> attached: %s', async (url, expected) => {
    expect(await attached(url)).toBe(expected)
  })
})

describe('disconnect revokes the tokens (fake OP, RFC 7009)', () => {
  const inits: { url: string, init: RequestInit }[] = []
  const watched = (op: FakeOp): typeof fetch => async (input, init = {}) => {
    inits.push({ url: String(input), init })
    return op.fetch(input, init)
  }
  const revoking = (op: FakeOp, now?: () => number) =>
    new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: watched(op), now })
  const revocations = (op: FakeOp) => op.requests.filter(r => r.url === `${BASE}/revoke`)
  /** The revocation runs in the background: let it reach the fixture. */
  const settled = () => new Promise(resolve => setTimeout(resolve, 0))

  afterEach(() => {
    inits.length = 0
  })

  it('reads the revocation endpoint only on the issuer origin over https', async () => {
    expect((await discover({ resource: RESOURCE, fetch: new FakeOp({ revocation: true }).fetch })).issuer.revocationEndpoint).toBe(`${BASE}/revoke`)
    for (const elsewhere of ['https://attacker.example/revoke', 'http://hypersona.test.evil/revoke', 42, 'not an address']) {
      const found = await discover({ resource: RESOURCE, fetch: new FakeOp({ revocation: elsewhere }).fetch })
      expect(found.issuer.revocationEndpoint).toBeUndefined()
    }
  })

  it('signs out at once and sends the refresh token to the revocation endpoint, without cookies or redirects', async () => {
    const op = new FakeOp({ refresh: true, revocation: true })
    const s = revoking(op)
    await connect(op, s)
    const refreshToken = [...op.refreshTokens.keys()].at(-1)
    expect(refreshToken).toBeDefined()
    s.disconnect()
    expect(s.token()).toBeUndefined()
    await settled()
    const sent = revocations(op)
    expect(sent).toHaveLength(1)
    const form = new URLSearchParams(sent[0]!.body)
    expect(form.get('token')).toBe(refreshToken)
    expect(form.get('token_type_hint')).toBe('refresh_token')
    expect(form.get('client_id')).toBe(CLIENT_ID)
    expect(sent[0]!.headers.has('Authorization')).toBe(false)
    const init = inits.find(i => i.url === `${BASE}/revoke`)!.init
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', keepalive: true, cache: 'no-store' })
    expect(op.ended(refreshToken)).toBe(true)
  })

  it('sends the access token when the connection has no refresh token', async () => {
    const op = new FakeOp({ revocation: true })
    const s = revoking(op)
    await connect(op, s)
    s.disconnect()
    await settled()
    const form = new URLSearchParams(revocations(op)[0]!.body)
    expect(form.get('token')).toBe(ACCESS_TOKEN)
    expect(form.get('token_type_hint')).toBe('access_token')
  })

  it.each([
    ['a refusal', { revocationStatus: 503 }, false],
    ['no network', {}, true],
  ])('signs out and throws nothing on %s', async (_, options, offline) => {
    const op = new FakeOp({ refresh: true, revocation: true, ...options })
    const s = revoking(op)
    await connect(op, s)
    op.offline = offline
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      expect(() => s.disconnect()).not.toThrow()
      await settled()
      expect(s.token()).toBeUndefined()
      expect(revocations(op)).toHaveLength(1)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('sends nothing when the server names no revocation endpoint or nothing is connected', async () => {
    const op = new FakeOp({ refresh: true })
    const s = revoking(op)
    await connect(op, s)
    s.disconnect()
    s.disconnect()
    await settled()
    expect(revocations(op)).toHaveLength(0)
    const other = new FakeOp({ revocation: true })
    revoking(other).disconnect()
    await settled()
    expect(revocations(other)).toHaveLength(0)
  })

  it('revokes nothing when the server already refused the refresh token', async () => {
    const op = new FakeOp({ refresh: true, revocation: true })
    let time = 1_000
    const s = revoking(op, () => time)
    await connect(op, s)
    op.revoked = true
    time += 3_600_001
    expect(await s.fresh()).toBeUndefined()
    expect(revocations(op)).toHaveLength(0)
  })

  it('keeps the revocation endpoint in the store, but not one a changed record points elsewhere', async () => {
    const items = new Map<string, string>()
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
    const op = new FakeOp({ refresh: true, revocation: true })
    const make = () => new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: RESOURCE, fetch: op.fetch, store })
    await connect(op, make())
    make().disconnect()
    await settled()
    expect(revocations(op)).toHaveLength(1)

    await connect(op, make())
    const [key, value] = [...items.entries()][0]!
    const kept = JSON.parse(value)
    kept.issuer.revocationEndpoint = 'https://attacker.example/revoke'
    items.set(key, JSON.stringify(kept))
    make().disconnect()
    await settled()
    expect(revocations(op)).toHaveLength(1)
    expect(op.requests.some(r => r.url.startsWith('https://attacker.example'))).toBe(false)
  })
})

describe('signing out while an answer is on its way (fake OP)', () => {
  const memory = () => {
    const items = new Map<string, string>()
    return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
  }
  const settled = () => new Promise(resolve => setTimeout(resolve, 0))
  const revoked = (op: FakeOp) => op.requests.filter(r => r.url === `${BASE}/revoke`).map(r => new URLSearchParams(r.body).get('token'))

  /** Holds the answers to one address back until `release`, after the server has already given them. */
  const held = (op: FakeOp) => {
    let release = () => {}
    let arrived = () => {}
    let address: string | undefined
    let gate: Promise<void> = Promise.resolve()
    let answered: Promise<void> = Promise.resolve()
    const hold = (url: string) => {
      address = url
      gate = new Promise(resolve => { release = resolve })
      answered = new Promise(resolve => { arrived = resolve })
    }
    const doFetch: typeof fetch = async (input, init) => {
      const wait = gate
      const response = await op.fetch(input, init)
      if (String(input) === address) {
        address = undefined
        arrived()
        await wait
      }
      return response
    }
    return { fetch: doFetch, hold, answered: () => answered, release: () => release() }
  }

  const setup = (options: { resource?: string } = {}) => {
    const clock = { time: 1_000 }
    const op = new FakeOp({ refresh: true, revocation: true, now: () => clock.time })
    const store = memory()
    const wire = held(op)
    const session = () => new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, ...options, fetch: wire.fetch, store, now: () => clock.time })
    return { op, store, wire, clock, session }
  }
  const lastRefreshToken = (op: FakeOp) => [...op.refreshTokens.keys()].at(-1)

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stays signed out when the refresh answers after disconnect, and revokes the late tokens', async () => {
    const { op, store, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    const before = lastRefreshToken(op)
    clock.time += 3_600_001
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    s.disconnect()
    wire.release()
    expect(await refreshing).toBeUndefined()
    await settled()
    expect(s.token()).toBeUndefined()
    expect(s.connection()).toBeUndefined()
    expect(store.items.size).toBe(0)
    expect(lastRefreshToken(op)).not.toBe(before)
    expect(revoked(op)).toEqual([before, lastRefreshToken(op)])
    expect(session().connection()).toBeUndefined()
  })

  it('ends both connections when another tab connected again, since the store then has neither', async () => {
    const { op, store, session } = setup()
    const [s, other] = [session(), session()]
    await connect(op, s)
    await connect(op, other)
    const [first, second] = [...op.refreshTokens.keys()]
    s.disconnect()
    await settled()
    expect(revoked(op).sort()).toEqual([first, second].sort())
    expect(store.items.size).toBe(0)
  })

  it('ends what another tab connected when this one was opened before it', async () => {
    const { op, session } = setup()
    const s = session()
    await connect(op, session())
    s.disconnect()
    await settled()
    expect(revoked(op)).toEqual([lastRefreshToken(op)])
  })

  it('stays signed out when another tab signed out during the refresh', async () => {
    const { op, store, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    const other = session()
    clock.time += 3_600_001
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    other.disconnect()
    wire.release()
    expect(await refreshing).toBeUndefined()
    await settled()
    expect(s.connection()).toBeUndefined()
    expect(store.items.size).toBe(0)
    expect(revoked(op)).toContain(lastRefreshToken(op))
  })

  it.each(['here', 'in another tab'])('keeps a connection made %s after signing out during the refresh', async (where) => {
    const { op, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    clock.time += 3_600_001
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    const late = lastRefreshToken(op)
    const next = where === 'here' ? s : session()
    next.disconnect()
    await settled()
    await connect(op, next)
    const kept = lastRefreshToken(op)
    wire.release()
    expect(await refreshing).toBe(ACCESS_TOKEN)
    await settled()
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
    expect(op.ended(late)).toBe(true)
    expect(op.ended(kept)).toBe(false)
    clock.time += 3_600_001
    expect(await session().fresh()).toBe(ACCESS_TOKEN)
  })

  it('keeps both tabs connected when they refresh at the same moment without Web Locks', async () => {
    // Node 24 has Web Locks of its own.
    vi.stubGlobal('navigator', {})
    const { op, clock, session } = setup()
    const first = session()
    await connect(op, first)
    const second = session()
    clock.time += 3_600_001
    expect(await Promise.all([first.fresh(), second.fresh()])).toEqual([ACCESS_TOKEN, ACCESS_TOKEN])
    await settled()
    expect(revoked(op)).toEqual([])
    clock.time += 3_600_001
    expect(await first.fresh()).toBe(ACCESS_TOKEN)
    expect(await second.fresh()).toBe(ACCESS_TOKEN)
  })

  it('keeps both tabs connected when one refreshes while the answer to the other is slow, without Web Locks', async () => {
    // Node 24 has Web Locks of its own.
    vi.stubGlobal('navigator', {})
    const { op, wire, clock, session } = setup()
    const slow = session()
    await connect(op, slow)
    const quick = session()
    clock.time += 3_600_001
    wire.hold(`${BASE}/token`)
    const refreshing = slow.fresh()
    await wire.answered()
    expect(await quick.fresh()).toBe(ACCESS_TOKEN)
    wire.release()
    expect(await refreshing).toBe(ACCESS_TOKEN)
    await settled()
    expect(revoked(op)).toEqual([])
    clock.time += 3_600_001
    expect(await slow.fresh()).toBe(ACCESS_TOKEN)
    expect(await quick.fresh()).toBe(ACCESS_TOKEN)
  })

  it('revokes the tokens of a connection whose identifier document names no storage', async () => {
    const clock = () => 1_000
    const op = new FakeOp({ refresh: true, revocation: true, cid: {}, now: clock })
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, now: clock })
    await failure(connect(op, s))
    await settled()
    expect(s.connection()).toBeUndefined()
    expect(op.ended(lastRefreshToken(op))).toBe(true)
  })

  it('does not drop a new connection when the refresh of the old one is refused', async () => {
    const { op, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    clock.time += 3_600_001
    op.revoked = true
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    s.disconnect()
    await settled()
    op.revoked = false
    await connect(op, s)
    wire.release()
    expect(await refreshing).toBe(ACCESS_TOKEN)
    expect(session().connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
  })

  it.each([
    ['the code exchange', {}, `${BASE}/token`],
    ['the code exchange for a named storage', { resource: RESOURCE }, `${BASE}/token`],
    ['the identifier document', {}, SUBJECT],
  ])('connects nothing when disconnect runs while complete() waits for %s', async (_, options, address) => {
    const { op, store, wire, session } = setup(options)
    const s = session()
    const changed = vi.fn()
    s.addEventListener('persona-changed', changed)
    const request = await s.start()
    wire.hold(address)
    const completing = failure(s.complete(op.authorize(request.href)))
    await wire.answered()
    s.disconnect()
    wire.release()
    expect((await completing).code).toBe('no_pending_authorization')
    await settled()
    expect(s.token()).toBeUndefined()
    expect(s.connection()).toBeUndefined()
    expect(store.items.size).toBe(0)
    expect(revoked(op)).toEqual([lastRefreshToken(op)])
    expect(changed).not.toHaveBeenCalled()
  })

  it.each(['start', 'complete'])('does not put spent tokens back when %s runs in a tab that sat idle', async (step) => {
    const { op, clock, session } = setup()
    const active = session()
    await connect(op, active)
    const idle = session()
    const early = step === 'complete' ? await idle.start() : undefined
    clock.time += 3_600_001
    expect(await active.fresh()).toBe(ACCESS_TOKEN)
    if (early === undefined) await idle.start()
    else await failure(idle.complete(op.authorize(early.href).replace('code=', 'code=wrong-')))
    clock.time += 3_600_001
    expect(await active.fresh()).toBe(ACCESS_TOKEN)
    expect(await session().fresh()).toBe(ACCESS_TOKEN)
  })

  it('keeps a renewal that another tab wrote while start() waited for the server', async () => {
    const { op, wire, clock, session } = setup()
    const active = session()
    await connect(op, active)
    const idle = session()
    clock.time += 3_600_001
    wire.hold(`${BASE}/.well-known/oauth-authorization-server`)
    const starting = idle.start()
    await wire.answered()
    expect(await active.fresh()).toBe(ACCESS_TOKEN)
    wire.release()
    await starting
    clock.time += 3_600_001
    expect(await active.fresh()).toBe(ACCESS_TOKEN)
  })

  it('does not bring back a connection or name a persona that another tab signed out of when start() runs', async () => {
    const { op, session } = setup()
    const active = session()
    await connect(op, active)
    const idle = session()
    active.disconnect()
    const request = await idle.start()
    expect(new URL(request.href).searchParams.has('login_hint')).toBe(false)
    expect(session().connection()).toBeUndefined()
  })

  it.each([
    ['refuses writes', { getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem: () => {} }],
    ['refuses everything', { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }],
  ])('keeps its connection through start() when the store %s', async (_, store) => {
    const op = new FakeOp({ refresh: true })
    const s = new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store })
    await connect(op, s)
    await s.start()
    expect(s.connection()).toEqual({ subject: SUBJECT, storage: STORAGE })
  })

  it.each([
    ['start() runs', async (s: OAuthSession) => { await s.start() }],
    ['a refused connection returns', async (s: OAuthSession, state: string) => {
      const answer = await failure(s.complete(`${REDIRECT_URI}?error=access_denied&state=${state}`))
      expect(answer.code).toBe('access_denied')
    }],
  ])('keeps the connection when %s in the page while it refreshes', async (what, step) => {
    const { op, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    const state = what === 'start() runs' ? '' : (await s.start()).state
    clock.time += 3_600_001
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    await step(s, state)
    wire.release()
    expect(await refreshing).toBe(ACCESS_TOKEN)
    await settled()
    expect(revoked(op)).toEqual([])
    clock.time += 3_600_001
    expect(await s.fresh()).toBe(ACCESS_TOKEN)
  })

  it('keeps the connection when a refresh begins while start() waits, and the request still completes', async () => {
    const { op, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    clock.time += 3_600_001
    wire.hold(`${BASE}/.well-known/oauth-authorization-server`)
    const starting = s.start()
    await wire.answered()
    wire.release()
    const [request, token] = await Promise.all([starting, s.fresh()])
    expect(token).toBe(ACCESS_TOKEN)
    await settled()
    expect(revoked(op)).toEqual([])
    clock.time += 3_600_001
    expect(await s.fresh()).toBe(ACCESS_TOKEN)
    await s.complete(op.authorize(request.href))
    expect(s.token()).toBe(ACCESS_TOKEN)
  })

  it('keeps both tabs connected when start() runs during a refresh that another tab did too, without Web Locks', async () => {
    vi.stubGlobal('navigator', {})
    const { op, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    const other = session()
    clock.time += 3_600_001
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    expect(await other.fresh()).toBe(ACCESS_TOKEN)
    await s.start()
    wire.release()
    expect(await refreshing).toBe(ACCESS_TOKEN)
    await settled()
    expect(revoked(op)).toEqual([])
    clock.time += 3_600_001
    expect(await s.fresh()).toBe(ACCESS_TOKEN)
    expect(await other.fresh()).toBe(ACCESS_TOKEN)
  })

  it.each([false, true])('does not drop a request another tab started during a refresh (tab that sat idle: %s)', async (idled) => {
    const { op, wire, clock, session } = setup()
    const s = session()
    await connect(op, s)
    const other = session()
    clock.time += 3_600_001
    if (idled) {
      expect(await s.fresh()).toBe(ACCESS_TOKEN)
      clock.time += 3_600_001
    }
    wire.hold(`${BASE}/token`)
    const refreshing = s.fresh()
    await wire.answered()
    const request = await other.start()
    wire.release()
    expect(await refreshing).toBe(ACCESS_TOKEN)
    const returned = session()
    await returned.complete(op.authorize(request.href))
    expect(returned.token()).toBe(ACCESS_TOKEN)
  })

  it('tells an open page that the persona changed when another tab had already switched to it', async () => {
    const store = memory()
    const as = (id: string) => {
      const op = new FakeOp({ refresh: true, subject: id })
      return { op, session: new OAuthSession({ issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: op.fetch, store }) }
    }
    const two = `${BASE}/cid/44444444-4444-4444-8444-444444444444`
    const first = as(SUBJECT)
    await connect(first.op, first.session)
    // The open page of persona one: the server now signs in persona two, here and in the other tab.
    const other = as(two)
    const open = as(two)
    const changed = vi.fn()
    // Both tabs opened while persona one was connected.
    expect(open.session.connection()?.subject).toBe(SUBJECT)
    open.session.addEventListener('persona-changed', event => changed((event as CustomEvent<{ previous: string, connection: { subject: string } }>).detail))
    await connect(other.op, other.session)
    await connect(open.op, open.session)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(changed.mock.calls[0]![0]).toMatchObject({ previous: SUBJECT, connection: { subject: two } })
  })
})
