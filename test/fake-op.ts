import { createHash } from 'node:crypto'
import { BASE, FakeHypersona, PERSONA } from './fake-hypersona.js'

// FAKE OP: an in-memory fixture that mimics the shape of an OAuth discovery, authorize and token
// exchange. It signs in nobody, shows no consent, validates no real identity and issues no real
// token. Tests that use it prove SDK request building and response handling only. They are not
// evidence that Hypersona's authorization server works or is secure.
export const RESOURCE = `${BASE}/p/${PERSONA}`
export const CLIENT_ID = 'fixture-client'
export const REDIRECT_URI = 'http://localhost:5173/callback'
export const ACCESS_TOKEN = 'fixture-access-token-not-a-real-credential'
export const SUBJECT = `${BASE}/cid/${PERSONA}`
export const STORAGE = `${BASE}/p/${PERSONA}/storage`
/** The identifier of a person, as the server names whoever approved once an app can ask for several personas. */
export const PERSON = `${BASE}/cid/o/11111111-2222-4333-8444-555555555555`
/** The access token of the fixture for one persona's storage, when the app asked for several. */
export const accessTokenFor = (persona: string) => `fixture-access-${persona}-not-a-real-credential`

interface IssuedCode {
  challenge: string
  redirectUri: string
  resource: string
  nonce: string
  used: boolean
  /** The personas the person let the app in, when the request asked for several. */
  personas: FakePersona[]
}

/** A persona of the fixture's person. */
export interface FakePersona {
  id: string
  name?: string
}

/** A persona of an approval beside the first: whether and when its connection was given, and the family it started. */
interface FakeRow {
  givenAt?: number
  repeated?: boolean
  family?: number
}

export interface FakeOpOptions {
  /** Replace the issuer value in the metadata document. */
  metadataIssuer?: string
  /** Leave PKCE S256 out of the advertised methods. */
  withoutS256?: boolean
  /** Do not serve the protected-resource metadata. */
  noResourceMetadata?: boolean
  /** Make the token endpoint answer with this OAuth error. */
  tokenError?: string
  /** Advertise RFC 9207 support and add `iss` to authorization responses. */
  issParameter?: boolean
  /** Seconds the issued token is valid. */
  expiresIn?: number
  /** The client the fixture knows, in place of `CLIENT_ID`. */
  clientId?: string
  /** Replace claims of the ID token. */
  idClaims?: Record<string, unknown>
  /** Replace the `sub` of the ID token. */
  subject?: string
  /** Replace the identifier document served at the subject. */
  cid?: unknown
  /** The `authorization_details` of the token response, as the real server sends them. None when left out. */
  details?: unknown
  /** Name a pushed authorization request endpoint in the metadata, or this value in its place. */
  par?: true | unknown
  /** The types of `authorization_details` the metadata lists. No list when left out. */
  detailsTypes?: unknown
  /** Make the pushed authorization request endpoint answer with this body and status. */
  parAnswer?: { status: number, body: unknown }
  /** Issue a refresh token with each access token, rotated once as on the real server. */
  refresh?: boolean
  /** Name a revocation endpoint (RFC 7009) in the metadata, or this value in its place. */
  revocation?: true | unknown
  /** Make the revocation endpoint answer with this status. */
  revocationStatus?: number
  /** The server's clock. With it a used refresh token is answered once more within 30 seconds, as on the real server. */
  now?: () => number
  /**
   * The personas the person leaves on when an app asks for several. The fixture then says in its metadata that it can
   * be asked, and follows the server's rules: each other one is given once, within ten minutes, with one repeat within
   * 30 seconds, and a later repeat ends every connection of the approval.
   */
  personas?: FakePersona[]
  /** False: the server has the option switched off, so its metadata does not name it and each approval gives one persona. */
  offersSeveral?: false
  /** The server asks about what others share only when the app says so (`shared_with_me_supported`). */
  asksShared?: true
  /** The server can ask who the person shares with from the app (`share_recipients_supported`). */
  asksRecipients?: true
}

export class FakeOp {
  readonly storage = new FakeHypersona()
  readonly codes = new Map<string, IssuedCode>()
  readonly requests: { url: string, method: string, headers: Headers, body?: string }[] = []
  private issued = 0
  private readonly options: FakeOpOptions
  /** Pushed requests by `request_uri`: the form the client sent. */
  readonly pushed = new Map<string, URLSearchParams>()
  /** Refresh tokens issued. Each code starts a family, and sending a used token again ends its family, as the server does. */
  readonly refreshTokens = new Map<string, { family: number, usedAt?: number, repeated?: boolean }>()
  /** The families that ended, by a revocation or a used token that came back. */
  private readonly endedFamilies = new Set<number>()
  private families = 0
  /** Per family of a code that asked for several: when it was redeemed and its other personas. */
  private readonly approvals = new Map<number, { at: number, rows: Map<string, FakeRow> }>()
  /** Which persona's storage a family's tokens open, when the app asked for several. */
  private readonly personaOf = new Map<number, string>()
  /** Answers with this status instead of giving another persona's connection, one per request. */
  readonly busy: number[] = []
  /** Set to give the next connection in another persona without its answer arriving. */
  loseAnswer = false
  /** Set to refuse every refresh token, or by a used one that came back. */
  revoked = false
  /** Visit tokens traded so far (token exchange), by the storage they were asked for. */
  readonly visits: string[] = []
  /** The access tokens those were traded for, in the same order. */
  readonly visitors: string[] = []
  /** Make the token exchange answer with this OAuth error. */
  visitError: string | undefined
  /** Set to make the token endpoint unreachable, as with no network. */
  offline = false

  constructor(options: FakeOpOptions = {}) {
    this.options = options
  }

  /** The person leaves these personas on at the next approval. */
  choose(...personas: FakePersona[]): void {
    this.options.personas = personas
  }

  /** The person turns the app off in one persona: every connection there ends. */
  turnOff(id: string): void {
    for (const [family, persona] of this.personaOf) {
      if (persona === id) this.endedFamilies.add(family)
    }
  }

  /** The refresh tokens that still work, by the persona they are for. */
  live(): string[] {
    return [...this.refreshTokens.values()].filter(t => t.usedAt === undefined && !this.endedFamilies.has(t.family)).map(t => this.personaOf.get(t.family) ?? '')
  }

  /** Stands in for the browser round trip: no sign-in, no consent, returns the redirect with a code. */
  authorize(href: string): string {
    const sent = new URL(href).searchParams
    // A pushed request stands for the parameters the client pushed, as on the real server.
    const params = this.pushed.get(sent.get('request_uri') ?? '') ?? sent
    const code = `fixture-code-${++this.issued}`
    this.codes.set(code, {
      challenge: params.get('code_challenge') ?? '',
      redirectUri: params.get('redirect_uri') ?? '',
      resource: params.get('resource') ?? '',
      nonce: params.get('nonce') ?? '',
      used: false,
      personas: /"multiple_personas":true/u.test(params.get('authorization_details') ?? '') ? this.options.personas ?? [] : (this.options.personas ?? []).slice(0, 1),
    })
    const redirect = new URL(params.get('redirect_uri') ?? REDIRECT_URI)
    redirect.searchParams.set('code', code)
    redirect.searchParams.set('state', params.get('state') ?? '')
    if (this.options.issParameter) redirect.searchParams.set('iss', BASE)
    return redirect.toString()
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = String(input)
    const headers = new Headers(init.headers)
    const body = typeof init.body === 'string' ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : undefined
    this.requests.push({ url, method: init.method ?? 'GET', headers, body })
    if (url === `${BASE}/.well-known/oauth-protected-resource/p/${PERSONA}`) {
      return this.options.noResourceMetadata ? new Response('', { status: 404 }) : json({ resource: RESOURCE, authorization_servers: [BASE] })
    }
    if (url === `${BASE}/.well-known/oauth-authorization-server`) {
      return json({
        issuer: this.options.metadataIssuer ?? BASE,
        authorization_endpoint: `${BASE}/authorize`,
        token_endpoint: `${BASE}/token`,
        ...(this.options.issParameter ? { authorization_response_iss_parameter_supported: true } : {}),
        ...(this.options.par === undefined ? {} : { pushed_authorization_request_endpoint: this.options.par === true ? `${BASE}/par` : this.options.par }),
        ...(this.options.detailsTypes === undefined ? {} : { authorization_details_types_supported: this.options.detailsTypes }),
        ...(this.options.revocation === undefined ? {} : { revocation_endpoint: this.options.revocation === true ? `${BASE}/revoke` : this.options.revocation }),
        ...(this.options.personas === undefined || this.options.offersSeveral === false ? {} : { multiple_personas_supported: true }),
        ...(this.options.asksShared ? { shared_with_me_supported: true } : {}),
        ...(this.options.asksRecipients ? { share_recipients_supported: true } : {}),
        code_challenge_methods_supported: this.options.withoutS256 ? ['plain'] : ['S256'],
      })
    }
    const other = this.options.subject
    if (other !== undefined && other !== SUBJECT && other.startsWith(`${BASE}/cid/`) && url === other) {
      // Another persona of the fixture, for switching: its storage is beside the first one's.
      const id = other.slice(`${BASE}/cid/`.length)
      return json({
        '@context': ['https://www.w3.org/ns/cid/v1', 'https://www.w3.org/ns/lws/v1'],
        id: other,
        service: [{ type: 'https://www.w3.org/ns/lws#Storage', serviceEndpoint: `${BASE}/p/${id}/storage` }],
      })
    }
    if (url === SUBJECT) {
      return json(this.options.cid ?? {
        '@context': ['https://www.w3.org/ns/cid/v1', 'https://www.w3.org/ns/lws/v1'],
        id: SUBJECT,
        service: [
          { type: 'https://www.w3.org/ns/lws#OpenIdProvider', serviceEndpoint: BASE },
          { type: 'https://www.w3.org/ns/lws#Storage', serviceEndpoint: STORAGE },
        ],
      })
    }
    if (url === `${BASE}/token`) {
      if (this.offline) throw new TypeError('Failed to fetch')
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        return form.get('subject_token_type') === 'urn:ietf:params:oauth:token-type:access_token' ? this.exchanged(form) : this.otherPersona(form)
      }
      return form.get('grant_type') === 'refresh_token' ? this.refreshed(form) : this.token(form)
    }
    if (url === `${BASE}/revoke`) {
      if (this.offline) throw new TypeError('Failed to fetch')
      const status = this.options.revocationStatus ?? 200
      const sent = this.refreshTokens.get(new URLSearchParams(body).get('token') ?? '')
      if (status === 200 && sent !== undefined) this.endedFamilies.add(sent.family)
      return new Response('', { status })
    }
    if (url === `${BASE}/par`) {
      if (this.options.parAnswer) {
        return json(this.options.parAnswer.body, this.options.parAnswer.status)
      }
      const requestUri = `urn:ietf:params:oauth:request_uri:fixture-${this.pushed.size + 1}`
      this.pushed.set(requestUri, new URLSearchParams(body))
      return json({ request_uri: requestUri, expires_in: 90 }, 201)
    }
    const several = /\/p\/([^/]+)\//u.exec(url)?.[1] ?? ''
    if (this.options.personas !== undefined && url.startsWith(`${BASE}/p/`)) {
      // A connection that ended is refused on its next request, however long its token still lives.
      const opens = headers.get('Authorization') === `Bearer ${accessTokenFor(several)}` && this.live().includes(several)
      return opens ? json({ persona: several }) : new Response('', { status: 401 })
    }
    if (url.startsWith(`${BASE}/p/`) && headers.get('Authorization') !== `Bearer ${ACCESS_TOKEN}`) {
      return new Response('', {
        status: 401,
        headers: { 'WWW-Authenticate': `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/p/${PERSONA}"` },
      })
    }
    return this.storage.fetch(input, init)
  }

  private token(form: URLSearchParams): Response {
    if (this.options.tokenError) {
      return json({ error: this.options.tokenError, error_description: 'fixture refusal' }, 400)
    }
    const issued = this.codes.get(form.get('code') ?? '')
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
    const valid = issued !== undefined && !issued.used && issued.challenge === challenge
      && issued.redirectUri === form.get('redirect_uri') && issued.resource === (form.get('resource') ?? '')
      && form.get('grant_type') === 'authorization_code' && form.get('client_id') === (this.options.clientId ?? CLIENT_ID)
    if (!valid) {
      return json({ error: 'invalid_grant' }, 400)
    }
    issued.used = true
    const [first, ...others] = issued.personas
    if (first !== undefined) return this.severalTokens(issued.nonce, first, others)
    // An unsigned fixture ID token: the SDK reads its claims, it does not verify a signature.
    const claims = Buffer.from(JSON.stringify({ iss: BASE, aud: this.options.clientId ?? CLIENT_ID, sub: this.options.subject ?? SUBJECT, nonce: issued.nonce, ...this.options.idClaims })).toString('base64url')
    return json({
      access_token: ACCESS_TOKEN,
      token_type: 'Bearer',
      expires_in: this.options.expiresIn ?? 3600,
      ...(issued.nonce === '' ? {} : { id_token: `fixture.${claims}.unsigned` }),
      ...(this.options.details === undefined ? {} : { authorization_details: this.options.details }),
      ...this.nextRefresh(++this.families),
    })
  }

  // Token exchange (RFC 8693) for a visit token: checks only the request's form, as the fixture checks nothing real.
  private exchanged(form: URLSearchParams): Response {
    if (this.visitError !== undefined) return json({ error: this.visitError }, 400)
    const own = form.get('subject_token') ?? ''
    const valid = (own === ACCESS_TOKEN || this.live().some(id => own === accessTokenFor(id)))
      && form.get('subject_token_type') === 'urn:ietf:params:oauth:token-type:access_token'
      && form.get('client_id') === (this.options.clientId ?? CLIENT_ID)
      && (form.get('resource') ?? '') !== ''
    if (!valid) return json({ error: 'invalid_grant' }, 400)
    this.visits.push(form.get('resource')!)
    this.visitors.push(own)
    return json({ access_token: `fixture-visit-${this.visits.length}-not-a-real-credential`, token_type: 'Bearer', expires_in: 300, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' })
  }

  /** The answer for a code of a person with several personas: the tokens of the first, and the names of the others. */
  private severalTokens(nonce: string, first: FakePersona, others: FakePersona[]): Response {
    const family = ++this.families
    this.personaOf.set(family, first.id)
    this.approvals.set(family, { at: this.options.now?.() ?? 0, rows: new Map(others.map(other => [other.id, {}])) })
    const claims = Buffer.from(JSON.stringify({ iss: BASE, aud: CLIENT_ID, sub: PERSON, name: 'Noor Peeters', nonce, 'https://hypersona.app/ns/claims#persona_name': first.name })).toString('base64url')
    return json({
      access_token: accessTokenFor(first.id),
      token_type: 'Bearer',
      expires_in: this.options.expiresIn ?? 3600,
      id_token: `fixture.${claims}.unsigned`,
      authorization_details: [{ type: 'https://hypersona.app/ns/rar#persona-data', locations: [`${BASE}/p/${first.id}/`] }],
      ...(others.length === 0 ? {} : { other_personas: others.map(other => ({ resource: `${BASE}/p/${other.id}/`, name: other.name ?? '' })) }),
      ...this.nextRefresh(family),
    })
  }

  /** The connection in another persona of an approval, for the refresh token of the first one. */
  private otherPersona(form: URLSearchParams): Response {
    const status = this.busy.shift()
    if (status !== undefined) return new Response('', { status })
    const refused = (error: string) => json({ error }, 400)
    const sent = this.refreshTokens.get(form.get('subject_token') ?? '')
    if (form.get('subject_token_type') !== 'urn:ietf:params:oauth:token-type:refresh_token' || form.get('client_id') !== CLIENT_ID) return refused('invalid_request')
    if (sent === undefined || this.endedFamilies.has(sent.family)) return refused('invalid_grant')
    const now = this.options.now?.() ?? 0
    const approval = this.approvals.get(sent.family)
    const endAll = () => {
      this.endedFamilies.add(sent.family)
      for (const row of approval?.rows.values() ?? []) if (row.family !== undefined) this.endedFamilies.add(row.family)
      return refused('invalid_grant')
    }
    if (sent.usedAt !== undefined) return now - sent.usedAt > 30_000 ? endAll() : refused('invalid_grant')
    const id = /\/p\/([^/]+)\//u.exec(form.get('resource') ?? '')?.[1] ?? ''
    const row = approval?.rows.get(id)
    if (approval === undefined || row === undefined) return refused('invalid_target')
    if (row.givenAt === undefined) {
      if (now - approval.at > 600_000) return refused('invalid_grant')
      row.givenAt = now
      row.family = ++this.families
      this.personaOf.set(row.family, id)
    } else {
      if (row.repeated === true || now - row.givenAt > 30_000) return endAll()
      row.repeated = true
    }
    const answer = json({ access_token: accessTokenFor(id), token_type: 'Bearer', expires_in: this.options.expiresIn ?? 3600, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', ...this.nextRefresh(row.family!) })
    if (this.loseAnswer) {
      this.loseAnswer = false
      throw new TypeError('Failed to fetch')
    }
    return answer
  }

  /** Whether the family of a refresh token has ended, so that none of its tokens works any more. */
  ended(token: string | undefined): boolean {
    const sent = this.refreshTokens.get(token ?? '')
    return sent !== undefined && this.endedFamilies.has(sent.family)
  }

  private nextRefresh(family: number): { refresh_token?: string } {
    if (this.options.refresh !== true) return {}
    const token = `fixture-refresh-${this.refreshTokens.size + 1}-not-a-real-credential`
    this.refreshTokens.set(token, { family })
    return { refresh_token: token }
  }

  private refreshed(form: URLSearchParams): Response {
    const sent = this.refreshTokens.get(form.get('refresh_token') ?? '')
    if (sent === undefined || this.revoked || this.endedFamilies.has(sent.family) || form.get('client_id') !== (this.options.clientId ?? CLIENT_ID)) {
      return json({ error: 'invalid_grant' }, 400)
    }
    const now = this.options.now?.()
    if (sent.usedAt !== undefined) {
      if (now === undefined || sent.repeated === true || now - sent.usedAt > 30_000) {
        this.revoked = true
        this.endedFamilies.add(sent.family)
        return json({ error: 'invalid_grant' }, 400)
      }
      sent.repeated = true
    }
    sent.usedAt ??= now ?? 0
    const persona = this.personaOf.get(sent.family)
    return json({ access_token: persona === undefined ? ACCESS_TOKEN : accessTokenFor(persona), token_type: 'Bearer', expires_in: this.options.expiresIn ?? 3600, ...this.nextRefresh(sent.family) })
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}
