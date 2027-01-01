import { inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { OAuthError, SERVICE_TOKEN_TYPE, ServiceSession, bearerFetch } from '../src/index.js'

// A fake Hypersona issuer and token endpoint. These tests prove how the SDK signs and exchanges a service's token,
// not that the real server accepts it (the server's own tests do that).

const ISSUER = 'https://hypersona.test'
const CLIENT_ID = 'https://service.test/cid'
const STORAGE = `${ISSUER}/p/persona-1/storage`

interface Seen { form: URLSearchParams, header: Record<string, unknown>, claims: Record<string, unknown> }

async function keyPair(curve: 'P-256' | 'P-384' = 'P-256'): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, true, ['sign', 'verify'])
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>
}

function fakeIssuer(publicKey: CryptoKey, answer?: () => Response) {
  const seen: Seen[] = []
  let metadataReads = 0
  const doFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
      metadataReads++
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth/authorize`, token_endpoint: `${ISSUER}/oauth/token` })
    }
    if (url === `${ISSUER}/oauth/token`) {
      const form = new URLSearchParams(String(init?.body))
      const [header = '', claims = '', signature = ''] = (form.get('subject_token') ?? '').split('.')
      const hash = decode(header).alg === 'ES384' ? 'SHA-384' : 'SHA-256'
      const valid = await crypto.subtle.verify({ name: 'ECDSA', hash }, publicKey, new Uint8Array(Buffer.from(signature, 'base64url')),
        new TextEncoder().encode(`${header}.${claims}`))
      seen.push({ form, header: decode(header), claims: decode(claims) })
      if (answer) return answer()
      if (!valid) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      return Response.json({ access_token: `at-${seen.length}`, token_type: 'Bearer', expires_in: 300, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' })
    }
    return new Response('', { status: 404 })
  }
  const at = (index: number): Seen => {
    const found = seen[index]
    if (found === undefined) throw new Error(`no exchange ${index}`)
    return found
  }
  return { doFetch, seen, at, metadataReads: () => metadataReads }
}

describe('ServiceSession', () => {
  it('signs a one-minute token with the service key and exchanges it for the persona storage', async () => {
    const keys = await keyPair()
    const issuer = fakeIssuer(keys.publicKey)
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: keys.privateKey, keyId: 'key-1', fetch: issuer.doFetch })
    expect(session.token()).toBeUndefined()
    expect(await session.fresh()).toBe('at-1')
    expect(session.token()).toBe('at-1')
    const { form, header, claims } = issuer.at(0)
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange')
    expect(form.get('subject_token_type')).toBe(SERVICE_TOKEN_TYPE)
    expect(form.get('resource')).toBe(STORAGE)
    expect(form.get('client_id')).toBe(CLIENT_ID)
    expect(header).toEqual({ alg: 'ES256', typ: 'JWT', kid: 'key-1' })
    expect(claims.iss).toBe(CLIENT_ID)
    expect(claims.sub).toBe(CLIENT_ID)
    expect(claims.aud).toBe(ISSUER)
    expect((claims.exp as number) - (claims.iat as number)).toBe(60)
    expect(typeof claims.jti).toBe('string')
  })

  it('keeps the token until it is about to expire, then signs a new one', async () => {
    const keys = await keyPair()
    const issuer = fakeIssuer(keys.publicKey)
    let now = 1_000_000
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: keys.privateKey, keyId: 'key-1', fetch: issuer.doFetch, now: () => now })
    const [first, second] = await Promise.all([session.fresh(), session.fresh()])
    expect([first, second]).toEqual(['at-1', 'at-1'])
    now += 200_000
    expect(await session.fresh()).toBe('at-1')
    now += 80_000
    expect(await session.fresh()).toBe('at-2')
    expect(issuer.at(0).claims.jti).not.toBe(issuer.at(1).claims.jti)
    expect(issuer.metadataReads()).toBe(1)
  })

  it('signs ES384 with a P-384 private JSON Web Key', async () => {
    const keys = await keyPair('P-384')
    const issuer = fakeIssuer(keys.publicKey)
    const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey)
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: jwk, keyId: 'key-2', fetch: issuer.doFetch })
    expect(await session.fresh()).toBe('at-1')
    expect(issuer.at(0).header.alg).toBe('ES384')
  })

  it('gives the server refusal as an OAuthError and never puts the token in the message', async () => {
    const keys = await keyPair()
    const issuer = fakeIssuer(keys.publicKey, () => Response.json({ error: 'invalid_grant' }, { status: 400 }))
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: keys.privateKey, keyId: 'key-1', fetch: issuer.doFetch })
    const error = await session.fresh().then(() => undefined, (failed: unknown) => failed)
    expect(error).toBeInstanceOf(OAuthError)
    expect((error as OAuthError).code).toBe('invalid_grant')
    expect((error as OAuthError).message).not.toContain(issuer.at(0).form.get('subject_token') ?? 'none')
    expect(session.token()).toBeUndefined()
  })

  it('says why the server refused, unless the server repeats the signed token', async () => {
    const keys = await keyPair()
    let reason = (): string => 'The person stopped this app'
    const issuer = fakeIssuer(keys.publicKey, () => Response.json({ error: 'invalid_grant', error_description: reason() }, { status: 400 }))
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: keys.privateKey, keyId: 'key-1', fetch: issuer.doFetch })
    await expect(session.fresh()).rejects.toMatchObject({ description: 'The person stopped this app', message: expect.stringMatching(/: The person stopped this app$/) as string })
    reason = () => `Expired: ${issuer.seen.at(-1)?.form.get('subject_token') ?? ''}`
    await expect(session.fresh()).rejects.toMatchObject({ description: undefined, message: 'The token endpoint refused the request (invalid_grant, HTTP 400)' })
    expect(issuer.seen).toHaveLength(2)
  })

  it('never shows the private key or the token when a session is logged or serialized', async () => {
    const keys = await keyPair()
    const issuer = fakeIssuer(keys.publicKey)
    const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey)
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: jwk, keyId: 'key-1', fetch: issuer.doFetch })
    expect(await session.fresh()).toBe('at-1')
    for (const shown of [JSON.stringify(session), JSON.stringify({ ...session }), inspect(session, { depth: null, showHidden: true })]) {
      expect(shown).not.toContain(jwk.d)
      expect(shown).not.toContain('at-1')
    }
  })

  it('gives a token that still works when renewing it fails for a passing reason, and no longer than that', async () => {
    const keys = await keyPair()
    let answer: (() => Response) | undefined
    const working = () => Response.json({ access_token: 'at-held', token_type: 'Bearer', expires_in: 300 })
    const issuer = fakeIssuer(keys.publicKey, () => (answer ?? working)())
    let now = 1_000_000
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: keys.privateKey, keyId: 'key-1', fetch: issuer.doFetch, now: () => now })
    expect(await session.fresh()).toBe('at-held')
    now += 280_000
    for (const passing of [() => new Response('', { status: 429 }), () => new Response('', { status: 503 }), () => { throw new TypeError('no network') }]) {
      answer = passing
      expect(await session.fresh()).toBe('at-held')
    }
    answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
    await expect(session.fresh()).rejects.toMatchObject({ code: 'invalid_grant' })
    now += 30_000
    answer = () => new Response('', { status: 429 })
    await expect(session.fresh()).rejects.toMatchObject({ code: 'server_error', status: 429 })
  })

  it('refuses a key it cannot sign ES256 or ES384 with, and a client id that is not an https document', async () => {
    const keys = await keyPair()
    const publicJwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
    const issuer = fakeIssuer(keys.publicKey)
    const options = { issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, keyId: 'key-1', fetch: issuer.doFetch }
    await expect(new ServiceSession({ ...options, key: publicJwk }).fresh()).rejects.toThrow(OAuthError)
    await expect(new ServiceSession({ ...options, key: keys.publicKey }).fresh()).rejects.toThrow(OAuthError)
    const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign'])
    await expect(new ServiceSession({ ...options, key: rsa.privateKey }).fresh()).rejects.toThrow(OAuthError)
    expect(issuer.seen).toHaveLength(0)
    expect(() => new ServiceSession({ ...options, key: keys.privateKey, clientId: 'http://service.test/cid' })).toThrow(OAuthError)
    expect(() => new ServiceSession({ ...options, key: keys.privateKey, clientId: `${CLIENT_ID}#key-1` })).toThrow(OAuthError)
    expect(() => new ServiceSession({ ...options, key: keys.privateKey, keyId: ' ' })).toThrow(OAuthError)
  })

  it('reads the key again on the next call after it could not be read once', async () => {
    const keys = await keyPair()
    const issuer = fakeIssuer(keys.publicKey)
    const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey)
    const importKey = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('not now'))
    try {
      const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: jwk, keyId: 'key-1', fetch: issuer.doFetch })
      await expect(session.fresh()).rejects.toThrow('The service key could not be read')
      expect(issuer.seen).toHaveLength(0)
      expect(await session.fresh()).toBe('at-1')
      expect(importKey).toHaveBeenCalledTimes(2)
    } finally {
      importKey.mockRestore()
    }
  })

  it('works as the token source of bearerFetch', async () => {
    const keys = await keyPair()
    const issuer = fakeIssuer(keys.publicKey)
    const session = new ServiceSession({ issuer: ISSUER, clientId: CLIENT_ID, storage: STORAGE, key: keys.privateKey, keyId: 'key-1', fetch: issuer.doFetch })
    let authorization: string | null = null
    const authed = bearerFetch(session, ISSUER, async (_input, init) => {
      authorization = new Headers(init?.headers).get('Authorization')
      return new Response('{}')
    })
    await authed(`${STORAGE}`)
    expect(authorization).toBe('Bearer at-1')
  })
})
