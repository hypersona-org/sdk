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

interface IssuedCode {
  challenge: string
  redirectUri: string
  resource: string
  nonce: string
  used: boolean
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
  /** Replace claims of the ID token. */
  idClaims?: Record<string, unknown>
  /** Replace the `sub` of the ID token. */
  subject?: string
  /** Replace the identifier document served at the subject. */
  cid?: unknown
}

export class FakeOp {
  readonly storage = new FakeHypersona()
  readonly codes = new Map<string, IssuedCode>()
  readonly requests: { url: string, method: string, headers: Headers, body?: string }[] = []
  private issued = 0
  private readonly options: FakeOpOptions

  constructor(options: FakeOpOptions = {}) {
    this.options = options
  }

  /** Stands in for the browser round trip: no sign-in, no consent, returns the redirect with a code. */
  authorize(href: string): string {
    const params = new URL(href).searchParams
    const code = `fixture-code-${++this.issued}`
    this.codes.set(code, {
      challenge: params.get('code_challenge') ?? '',
      redirectUri: params.get('redirect_uri') ?? '',
      resource: params.get('resource') ?? '',
      nonce: params.get('nonce') ?? '',
      used: false,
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
        code_challenge_methods_supported: this.options.withoutS256 ? ['plain'] : ['S256'],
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
      return this.token(new URLSearchParams(body))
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
      && form.get('grant_type') === 'authorization_code' && form.get('client_id') === CLIENT_ID
    if (!valid) {
      return json({ error: 'invalid_grant' }, 400)
    }
    issued.used = true
    // An unsigned fixture ID token: the SDK reads its claims, it does not verify a signature.
    const claims = Buffer.from(JSON.stringify({ iss: BASE, aud: CLIENT_ID, sub: this.options.subject ?? SUBJECT, nonce: issued.nonce, ...this.options.idClaims })).toString('base64url')
    return json({
      access_token: ACCESS_TOKEN,
      token_type: 'Bearer',
      expires_in: this.options.expiresIn ?? 3600,
      ...(issued.nonce === '' ? {} : { id_token: `fixture.${claims}.unsigned` }),
    })
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}
