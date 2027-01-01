const PKCE_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/u
const AS_WELL_KNOWN = ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration'] as const
const PRM_WELL_KNOWN = '/.well-known/oauth-protected-resource'
const MAX_NAME_LENGTH = 200
/** The ID token claim that holds the persona's name. `name` is the name of whoever `sub` names. */
const PERSONA_NAME_CLAIM = 'https://hypersona.org/ns/claims#persona_name'
/** The name the claim had before. A server that knows both sends both. */
const EARLIER_PERSONA_NAME_CLAIM = 'https://hypersona.app/ns/claims#persona_name'
/** A `sub` that names a person, `{issuer}/cid/o/{id}`, and so no persona. */
const PERSON_SUBJECT = /\/cid\/o\/[^/?#]+$/u
/** The server keeps a `login_hint` of at most this many characters. */
const MAX_LOGIN_HINT_LENGTH = 600
const DEFAULT_TIMEOUT_MS = 10_000
/** How long before its expiry an access token is refreshed, so a request never leaves with one about to lapse. */
const REFRESH_AHEAD_MS = 60_000
/** A visit token lives at most 5 minutes: trade for the next one 30 seconds ahead. */
const VISIT_AHEAD_MS = 30_000
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange'
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'
const OAUTH_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/u
/** Type of the service in a persona's identifier document that names the persona's storage. */
const STORAGE_SERVICE = 'https://www.w3.org/ns/lws#Storage'
/** How long after the code the server still gives the connections of the other personas of an approval. */
const OTHERS_WITHIN_MS = 600_000
/**
 * How long after a request without an answer it may be sent once more. The server answers a repeat for 30 seconds; a
 * later one looks to it as if two hold the token, and ends every connection of the approval.
 */
const REPEAT_WITHIN_MS = 20_000
/** Wait before the repeat of a request that got no answer. */
const REPEAT_AFTER_MS = 2000
/** Wait after the server said that too many requests came in (`429`). A page may not read its `Retry-After`. */
const BUSY_WAIT_MS = 10_000

export type OAuthErrorCode =
  | 'discovery_failed'
  | 'invalid_request'
  | 'state_mismatch'
  | 'no_pending_authorization'
  | 'invalid_token_response'
  | 'server_error'
  | (string & Record<never, never>)

/**
 * An OAuth failure. `code` is the server's `error` value for token endpoint and authorization
 * callback errors (for example `invalid_grant`), or one of this SDK's own codes. Messages never
 * contain authorization codes, PKCE verifiers, state values or tokens.
 */
export class OAuthError extends Error {
  readonly code: OAuthErrorCode
  readonly status?: number
  /**
   * The server's own sentence on why it refused a connect or token request (`error_description`), such as which kind it
   * does not know. The message ends with it. It is for the person building the app, on one line and at most 300
   * characters. Undefined when the server gave none, or when the sentence repeated a private value of the request.
   */
  readonly description?: string

  constructor(code: OAuthErrorCode, message: string, status?: number, description?: string) {
    super(message)
    this.name = 'OAuthError'
    this.code = code
    this.status = status
    this.description = description
  }
}

/** Same field names as `HConnectPkceMaterial` in the design system's Connect button. */
export interface PkceMaterial {
  codeVerifier: string
  codeChallenge: string
  state: string
}

/** Same field names as `HConnectAuthorizationRequest` in the design system's Connect button. */
export interface AuthorizationRequest {
  authorizationEndpoint: string
  issuer: string
  clientId: string
  redirectUri: string
  /** Absent when the request names no resource: the person's choice of persona decides the storage. */
  resource?: string
  responseType: 'code'
  codeChallenge: string
  codeChallengeMethod: 'S256'
  state: string
  codeVerifier: string
  href: string
  scope?: string
  nonce?: string
  /** The persona the request names (OIDC `login_hint`), when it names one. */
  loginHint?: string
  /** The OIDC `prompt` values the request sends, when it sends any. */
  prompt?: Prompt[]
}

/**
 * What the request asks the server to show. `select_account` always asks which persona, for a switch persona button.
 * `consent` always shows the consent screen, so the person can review what the app may do. `none` shows nothing:
 * the answer is a code or `login_required`, `consent_required` or `account_selection_required`.
 */
export type Prompt = 'none' | 'consent' | 'select_account'

export interface ProtectedResourceMetadata {
  resource: string
  authorizationServers: string[]
}

export interface IssuerMetadata {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  /** RFC 9207: the server says it adds `iss` to authorization responses. */
  issParameterSupported: boolean
  /** RFC 9126: where a client pushes an authorization request, when the server names it. */
  pushedAuthorizationRequestEndpoint?: string
  /** RFC 7009: where `disconnect()` revokes the tokens, when the server names it on its own origin. */
  revocationEndpoint?: string
  /** The server lets the person pick several personas for an app that asks (`multiplePersonas`). */
  multiplePersonasSupported?: boolean
  /** The server asks a person whether an app may use what others share with them only when the app says so (`sharedWithMe`). */
  sharedWithMeSupported?: boolean
  /** The server can ask a person whether an app may see who they share with from it (`shareRecipients`). */
  shareRecipientsSupported?: boolean
  /** RFC 9396: the types of `authorization_details` the server reads, when it lists them. */
  authorizationDetailsTypes?: string[]
}

/**
 * What an app asks for at Connect: kinds of data and what it wants to do with them. The person
 * sees this on the consent screen and decides. Asking grants nothing. To ask for different actions
 * on different kinds, pass several: the actions of each apply to its own `datatypes` only.
 */
export interface AccessRequest {
  /**
   * Shape IRIs from ShapeHub. Access is asked for and given by shape only: the server refuses a
   * request that names anything else, such as a bare `rdf:type`.
   */
  datatypes: string[]
  actions: ('read' | 'create' | 'modify' | 'delete' | 'discover')[]
  /** Why the app asks, in words the person reads on the consent screen. */
  purpose?: string
}

export interface Discovery {
  resource: ProtectedResourceMetadata
  issuer: IssuerMetadata
}

export interface DiscoverOptions {
  /** Resource the client wants to use, for example `{base}/p/{persona}` or `{base}/mcp`. */
  resource: string
  /** Metadata URL from a 401 challenge (`resource_metadata`). Defaults to the RFC 9728 well-known URL. */
  resourceMetadata?: string
  /** When set, discovery fails unless the resource names exactly this issuer. */
  issuer?: string
  fetch?: typeof fetch
  /** Per-request timeout in milliseconds. Default 10000. */
  timeoutMs?: number
}

export interface Token {
  accessToken: string
  tokenType: 'Bearer'
  /** Epoch milliseconds, absent when the server gave no `expires_in`. */
  expiresAt?: number
  /** `sub` of the ID token: the identifier of the person, or of the persona from a server that names it there. Present after an `openid` request. */
  subject?: string
  /**
   * The persona's name, when the server gave one: the ID token's persona name claim, or its `name` from a server that
   * sends no such claim. Text to show, not an identifier.
   */
  name?: string
  /**
   * The storage the token is for, when the token response names it in `authorization_details` (RFC 9396): the
   * `storage` address under the one location its `persona-data` objects give. Absent when the response has none.
   */
  storage?: string
  /**
   * The refresh token the server gave with the access token. The session trades it for the next access token when
   * this one expires; each refresh token works once.
   */
  refreshToken?: string
  /**
   * The other personas the person let the app in with the same approval, for an app that asked with
   * `multiplePersonas`. The token reaches none of them: the session asks for a connection of its own in each.
   */
  others?: OtherPersona[]
}

/** A persona beside the one a token is for: the address of its storage, and its name when it has one. */
export interface OtherPersona {
  storage: string
  name?: string
}

/** What a session that named no resource learns after sign-in. */
export interface Connection {
  /**
   * The ID token's `sub`: the identifier of the person (`{issuer}/cid/o/{id}`), the same for each of their personas, or
   * of the persona (`{issuer}/cid/{id}`) from a server that names it there. It is not the key
   * of the storage: compare `storage` to tell two connections apart.
   */
  subject: string
  /**
   * The persona's storage: from the token response's `authorization_details` when it names one, otherwise from the
   * `lws#Storage` service of the identifier document.
   */
  storage: string
  /**
   * The name of the persona whose storage this is, when the server gave one. It comes from the ID token: the claim
   * `https://hypersona.org/ns/claims#persona_name`, or `name` from a server that sends no such claim. When `subject`
   * names a person (`{issuer}/cid/o/{id}`), `name` is that person's and is never used: a persona without a name then
   * has none here. Text to show, not an identifier.
   */
  name?: string
}

export interface ExchangeOptions {
  tokenEndpoint: string
  clientId: string
  redirectUri: string
  /** Leave out only when the authorization request named no resource. */
  resource?: string
  code: string
  codeVerifier: string
  /** When set, the ID token's nonce must match. Send this only for a request that included openid. */
  nonce?: string
  /** When set with `nonce`, the ID token's `iss` must be this issuer and its `aud` must hold `clientId`. */
  issuer?: string
  fetch?: typeof fetch
  now?: () => number
  /** Timeout in milliseconds. Default 10000. */
  timeoutMs?: number
}

/** Creates a fresh S256 PKCE pair and a fresh `state` on every call. */
export async function createAuthorizationMaterial(): Promise<PkceMaterial> {
  const codeVerifier = base64Url(randomBytes(32))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
  return { codeVerifier, codeChallenge: base64Url(new Uint8Array(digest)), state: base64Url(randomBytes(16)) }
}

export function buildAuthorizationRequest(
  input: {
    authorizationEndpoint: string
    issuer: string
    clientId: string
    redirectUri: string
    resource?: string
    /** Space-separated scope. A nonce is sent only when this contains `openid`. */
    scope?: string
    /** Required when `scope` contains `openid`. Ignored otherwise. */
    nonce?: string
    /** A persona the app wants, as its storage or its own identifier (`{issuer}/cid/{id}`). A person's identifier names no persona, so the server ignores it. The server uses it only for the signed-in person's own persona. */
    loginHint?: string
    prompt?: Prompt[]
  },
  material: PkceMaterial,
): AuthorizationRequest {
  if (!PKCE_PATTERN.test(material.codeVerifier) || !PKCE_PATTERN.test(material.codeChallenge) || material.state.trim() === '' || material.state.includes(' ')) {
    throw new OAuthError('invalid_request', 'The PKCE material is malformed')
  }
  requireUrl(input.authorizationEndpoint, 'authorization endpoint')
  const url = new URL(input.authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('code_challenge', material.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', material.state)
  if (input.resource !== undefined) {
    url.searchParams.set('resource', input.resource)
  }
  const openid = scopeHas(input.scope, 'openid')
  if (openid) {
    if (input.nonce === undefined || input.nonce.trim() === '') {
      throw new OAuthError('invalid_request', 'openid requires a nonce')
    }
    url.searchParams.set('scope', input.scope ?? '')
    url.searchParams.set('nonce', input.nonce)
  } else if (input.scope !== undefined && input.scope.trim() !== '') {
    url.searchParams.set('scope', input.scope)
  }
  const loginHint = checkedLoginHint(input.loginHint)
  if (loginHint !== undefined) url.searchParams.set('login_hint', loginHint)
  const prompt = checkedPrompt(input.prompt)
  if (prompt !== undefined) url.searchParams.set('prompt', prompt.join(' '))
  return {
    authorizationEndpoint: input.authorizationEndpoint,
    issuer: input.issuer,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    ...(input.resource === undefined ? {} : { resource: input.resource }),
    responseType: 'code',
    codeChallenge: material.codeChallenge,
    codeChallengeMethod: 'S256',
    state: material.state,
    codeVerifier: material.codeVerifier,
    href: url.toString(),
    ...(openid ? { scope: input.scope, nonce: input.nonce } : {}),
    ...(!openid && input.scope !== undefined && input.scope.trim() !== '' ? { scope: input.scope } : {}),
    ...(loginHint === undefined ? {} : { loginHint }),
    ...(prompt === undefined ? {} : { prompt }),
  }
}

function checkedLoginHint(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!hintable(value)) {
    throw new OAuthError('invalid_request', 'The login hint is malformed')
  }
  return value
}

function checkedPrompt(values: Prompt[] | undefined): Prompt[] | undefined {
  if (values === undefined || values.length === 0) return undefined
  const unique = [...new Set(values)]
  if (unique.some(value => value !== 'none' && value !== 'consent' && value !== 'select_account')) {
    throw new OAuthError('invalid_request', 'The prompt value is not supported')
  }
  if (unique.includes('none') && unique.length > 1) {
    throw new OAuthError('invalid_request', 'prompt=none cannot be combined with another value')
  }
  return unique
}

/** Checks the `nonce` claim of an ID token. Used only after this client requested `openid`. */
export function verifyOpenIdNonce(idToken: string, nonce: string): void {
  const parts = idToken.split('.')
  if (parts.length < 2 || parts[1] === undefined || parts[1] === '') {
    throw new OAuthError('invalid_token_response', 'The ID token has no nonce')
  }
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(decodeBase64Url(parts[1])) as Record<string, unknown>
  } catch {
    throw new OAuthError('invalid_token_response', 'The ID token has no nonce')
  }
  if (payload.nonce !== nonce) {
    throw new OAuthError('invalid_token_response', 'The ID token nonce does not match')
  }
}

/** Extracts `resource_metadata` from a `WWW-Authenticate: Bearer` challenge (RFC 9728), if present. */
export function resourceMetadataFromChallenge(response: Pick<Response, 'headers'>): string | undefined {
  const header = response.headers.get('www-authenticate') ?? ''
  return /resource_metadata="([^"]+)"/iu.exec(header)?.[1]
}

/**
 * Finds the protected-resource metadata, then the issuer's metadata it names. Sends no
 * credentials. Any failure is a `discovery_failed` OAuthError.
 */
export async function discover(options: DiscoverOptions): Promise<Discovery> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const resourceUrl = requireUrl(options.resource, 'resource')
  const metadataUrl = options.resourceMetadata ?? wellKnownFor(resourceUrl)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const prm = await getJson(doFetch, metadataUrl, 'protected-resource metadata', timeoutMs)
  const servers = Array.isArray(prm.authorization_servers) ? prm.authorization_servers.filter((s): s is string => typeof s === 'string') : []
  if (typeof prm.resource !== 'string' || sameResource(prm.resource, options.resource) === false) {
    throw discoveryFailed('The protected-resource metadata does not describe the requested resource')
  }
  const issuerUrl = servers[0]
  if (issuerUrl === undefined) {
    throw discoveryFailed('The protected-resource metadata names no authorization server')
  }
  if (options.issuer !== undefined && trimSlash(options.issuer) !== trimSlash(issuerUrl)) {
    throw discoveryFailed('The protected-resource metadata names an unexpected authorization server')
  }
  requireUrl(issuerUrl, 'issuer')
  const issuer = await issuerMetadata(doFetch, issuerUrl, timeoutMs)
  return { resource: { resource: prm.resource, authorizationServers: servers }, issuer }
}

/** Exchanges an authorization code for a Hypersona access token at the discovered token endpoint. */
export async function exchangeCode(options: ExchangeOptions): Promise<Token> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const now = options.now ?? Date.now
  requireUrl(options.tokenEndpoint, 'token endpoint')
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: options.code,
    redirect_uri: options.redirectUri,
    client_id: options.clientId,
    code_verifier: options.codeVerifier,
  })
  if (options.resource !== undefined) {
    body.set('resource', options.resource)
  }
  const payload = await postToken(options.tokenEndpoint, body, doFetch, options.timeoutMs)
  let subject: string | undefined
  let name: string | undefined
  if (options.nonce !== undefined) {
    if (typeof payload.id_token !== 'string') {
      throw new OAuthError('invalid_token_response', 'The token response has no ID token nonce to check')
    }
    verifyOpenIdNonce(payload.id_token, options.nonce)
    ;({ subject, name } = idTokenPersona(payload.id_token, options.issuer, options.clientId))
  }
  const storage = options.issuer === undefined ? undefined : grantedStorage(payload.authorization_details, options.issuer)
  const others = options.issuer === undefined ? [] : otherPersonas(payload.other_personas, options.issuer)
  return {
    ...tokenFrom(payload, now),
    ...(subject === undefined ? {} : { subject }),
    ...(name === undefined ? {} : { name }),
    ...(storage === undefined ? {} : { storage }),
    ...(others.length === 0 ? {} : { others }),
  }
}

/**
 * The storage a token response says its token is for (RFC 9396 section 7). The `persona-data` contract: every such
 * object of `authorization_details` names one location, the persona's storage root `{base}/p/{personaId}/`, and the
 * storage address is `storage` under it.
 * Undefined when the response has no such object, as with a server that does not send them. Objects that name no
 * location, more than one, different ones, or one that is not a folder on the issuer's origin are an
 * `invalid_token_response`, so a token is never pointed at another party or at a guess.
 */
function grantedStorage(details: unknown, issuer: string): string | undefined {
  const granted = (Array.isArray(details) ? details as unknown[] : [])
    .map(detail => object(detail))
    .filter(detail => detail.type === PERSONA_DATA || detail.type === EARLIER_PERSONA_DATA)
  if (granted.length === 0) return undefined
  const roots = new Set<unknown>()
  for (const detail of granted) {
    const locations = Array.isArray(detail.locations) ? detail.locations as unknown[] : []
    if (locations.length !== 1) {
      throw new OAuthError('invalid_token_response', 'The token response does not name one storage')
    }
    roots.add(locations[0])
  }
  const [root] = [...roots]
  if (roots.size !== 1) {
    throw new OAuthError('invalid_token_response', 'The token response does not name one storage')
  }
  return storageUnder(root, issuer)
}

/** The other personas of a token response (`other_personas`), each held to the same rule as the first one's storage. */
function otherPersonas(others: unknown, issuer: string): OtherPersona[] {
  return (Array.isArray(others) ? others as unknown[] : []).map((other) => {
    const { resource, name } = object(other)
    const shown = shortName(name)
    return { storage: storageUnder(resource, issuer), ...(shown === undefined ? {} : { name: shown }) }
  })
}

/** The storage address under a persona's storage root, which must be a folder on the issuer's origin. */
function storageUnder(root: unknown, issuer: string): string {
  if (typeof root !== 'string' || !root.endsWith('/')) {
    throw new OAuthError('invalid_token_response', 'The token response does not name one storage')
  }
  let location: URL
  try {
    location = requireUrl(root, 'storage')
  } catch {
    throw new OAuthError('invalid_token_response', 'The token response names a storage that is not an https address')
  }
  if (location.origin !== requireUrl(issuer, 'issuer').origin || location.search !== '' || location.hash !== '') {
    throw new OAuthError('invalid_token_response', 'The token response names a storage on another origin')
  }
  return `${location.href}storage`
}

/** The access token, its expiry and the refresh token of a token response already checked to carry a Bearer token. */
function tokenFrom(payload: Record<string, unknown>, now: () => number): Token {
  const expiresIn = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : undefined
  return {
    accessToken: payload.access_token as string,
    tokenType: 'Bearer',
    expiresAt: expiresIn === undefined ? undefined : now() + expiresIn * 1000,
    ...(text(payload.refresh_token) ? { refreshToken: payload.refresh_token } : {}),
  }
}

/** What `refreshAccess` needs: the token endpoint, the client and the refresh token to trade. */
interface RefreshOptions {
  tokenEndpoint: string
  clientId: string
  resource?: string
  refreshToken: string
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
}

/**
 * Trades a refresh token for the next access and refresh tokens (RFC 6749 section 6). The server rotates the
 * refresh token: the one sent here works once, and sending it again ends every token of the connection. The ID token
 * a refresh may return is not read; the persona of a connection does not change.
 */
async function refreshAccess(options: RefreshOptions): Promise<Token> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  requireUrl(options.tokenEndpoint, 'token endpoint')
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: options.refreshToken, client_id: options.clientId })
  if (options.resource !== undefined) body.set('resource', options.resource)
  return tokenFrom(await postToken(options.tokenEndpoint, body, doFetch, options.timeoutMs), options.now ?? Date.now)
}

/**
 * Asks for the connection in another persona of the same approval: a token exchange (RFC 8693) with the refresh token
 * of the persona the code was for. The answer has an access and a refresh token for that storage alone. The refresh
 * token sent here is not used up by it.
 */
async function exchangeForPersona(options: RefreshOptions & { resource: string }): Promise<Token> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  requireUrl(options.tokenEndpoint, 'token endpoint')
  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE,
    subject_token: options.refreshToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:refresh_token',
    resource: options.resource,
    client_id: options.clientId,
  })
  return tokenFrom(await postToken(options.tokenEndpoint, body, doFetch, options.timeoutMs), options.now ?? Date.now)
}

/**
 * Posts a form to the token endpoint and returns the answer, checked to carry a Bearer access token. The request
 * sends no cookies, follows no redirect and is never cached. A refusal throws with the server's safe error code, its
 * sentence and the HTTP status; an unreachable endpoint throws without a status.
 */
async function postToken(endpoint: string, body: URLSearchParams, doFetch: typeof fetch, timeoutMs?: number): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await doFetch(endpoint, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    })
  } catch {
    throw new OAuthError('server_error', 'The token endpoint could not be reached')
  }
  const payload = await readJson(response)
  if (!response.ok) {
    throw refusal('The token endpoint refused the request', response.status, payload, body)
  }
  const type = typeof payload?.token_type === 'string' ? payload.token_type : ''
  if (typeof payload?.access_token !== 'string' || payload.access_token === '' || type.toLowerCase() !== 'bearer') {
    throw new OAuthError('invalid_token_response', 'The token response has no Bearer access token')
  }
  return payload
}

/**
 * Finds a persona's storage from the persona's identifier (`{issuer}/cid/{id}`): fetches the identifier
 * document and takes the `serviceEndpoint` of its `lws#Storage` service. The identifier and the
 * storage must both be on the issuer's origin, so a token is never pointed at another party. Sends
 * no credentials. A person's identifier (`{issuer}/cid/o/{id}`) names no storage: take `storage` from
 * `OAuthSession.connection()` instead. Any failure is a `discovery_failed` OAuthError.
 */
export async function findStorage(subject: string, options: { issuer: string, fetch?: typeof fetch, timeoutMs?: number }): Promise<Connection> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const origin = requireUrl(options.issuer, 'issuer').origin
  if (found(subject, 'persona identifier').origin !== origin) {
    throw discoveryFailed('The persona identifier is not on the issuer')
  }
  const document = await getJson(doFetch, subject, 'persona identifier document', options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  if (document.id !== subject) {
    throw discoveryFailed('The persona identifier document describes another identifier')
  }
  const services = Array.isArray(document.service) ? document.service as unknown[] : []
  for (const service of services) {
    if (typeof service !== 'object' || service === null) continue
    const { type, serviceEndpoint } = service as { type?: unknown, serviceEndpoint?: unknown }
    const types = Array.isArray(type) ? type : [type]
    if (!types.includes(STORAGE_SERVICE) || typeof serviceEndpoint !== 'string') continue
    if (found(serviceEndpoint, 'storage').origin !== origin) {
      throw discoveryFailed('The persona identifier document names a storage on another origin')
    }
    return { subject, storage: serviceEndpoint }
  }
  throw discoveryFailed('The persona identifier document names no storage')
}

export interface CallbackExpectations {
  /** Issuer the response must come from (RFC 9207). */
  issuer?: string
  /** Fail when the response carries no `iss` (the server advertised support). */
  issuerRequired?: boolean
  /** Called once `state` (and `iss`) have been verified, before `error` or `code` are looked at. */
  onVerified?: () => void
}

/** Reads the `code` from a redirect URL after checking `state`, `iss` and any `error`. */
export function parseCallback(callbackUrl: string, expectedState: string, expectations: CallbackExpectations = {}): string {
  let params: URLSearchParams
  try {
    params = new URL(callbackUrl).searchParams
  } catch {
    throw new OAuthError('invalid_request', 'The callback is not an absolute URL')
  }
  if (!constantTimeEqual(params.get('state') ?? '', expectedState)) {
    throw new OAuthError('state_mismatch', 'The callback state does not match the authorization request')
  }
  expectations.onVerified?.()
  const iss = params.get('iss')
  if (expectations.issuer !== undefined && (iss === null ? expectations.issuerRequired === true : trimSlash(iss) !== trimSlash(expectations.issuer))) {
    throw new OAuthError('issuer_mismatch', 'The callback does not come from the expected issuer')
  }
  const error = params.get('error')
  if (error !== null) {
    const code = safeErrorCode(error)
    throw new OAuthError(code, `The authorization server returned ${code}`)
  }
  const code = params.get('code')
  if (code === null || code === '') {
    throw new OAuthError('invalid_request', 'The callback carries no authorization code')
  }
  return code
}

export interface TokenSource {
  /** The current Hypersona access token, or undefined when there is none or it expired. */
  token(): string | undefined
  /**
   * The current access token, first trading the refresh token for a new one when it expired or is about to.
   * `bearerFetch` uses it when the source has it.
   */
  fresh?(): Promise<string | undefined>
  /** Hears that a request to `url` with this token was answered `401`. `bearerFetch` calls it, and waits for nothing. */
  refused?(token: string, url: string): void
  /** The source for a request to `url`, when this one holds the tokens of several storages. `bearerFetch` asks it. */
  sourceFor?(url: string): TokenSource
}

/** The tokens for a storage that shares something with the person, as `OAuthSession.visit` gives them. */
export type VisitSource = Required<Pick<TokenSource, 'token' | 'fresh'>>

export interface SessionOptions {
  /** Hypersona issuer. Discovery fails if the resource names a different one. */
  issuer: string
  clientId: string
  redirectUri: string
  /**
   * Resource being connected to, for example `{base}/p/{persona}/storage`. Leave it out when the
   * app does not know the persona: the session then asks for `openid`, the person picks the persona
   * on the consent screen, and `connection()` names that persona and its storage afterwards.
   */
  resource?: string
  fetch?: typeof fetch
  now?: () => number
  /** Timeout in milliseconds for each discovery and token request. Default 10000. */
  timeoutMs?: number
  /**
   * What the app asks for. When set, `start` pushes the request to the server first (RFC 9126, with
   * RFC 9396 authorization details) and the address it returns carries only the client id and the
   * `request_uri`. The server must name a pushed authorization request endpoint. A list sends one
   * authorization detail per entry, for example read on one kind next to read and create on
   * another. Give the purpose on one entry, or the same purpose on each.
   */
  access?: AccessRequest | AccessRequest[]
  /**
   * True asks, next to `access`, whether the app may use what it is given on its own, while the person is away: a
   * server that runs with a `ServiceSession`. Each entry of `access` is then sent a second time with the app itself as
   * its `assignee`, and the consent screen shows a "Works while you're away" switch the person can leave on or turn
   * off. Only for an app that hosts its own client ID document and lists a key there under `authentication`: the server
   * refuses the request of any other app. Needs `access`.
   * Someone who said no is asked again, with the switch on, at every `start` that passes it, so leave it out for them.
   * Someone who allowed it and stopped it is not asked again: only they can switch it on, on the app's page in
   * Hypersona or on the page `start({ review: true })` opens.
   */
  whileAway?: boolean
  /**
   * Where the session keeps itself between page loads, for example `sessionStorage`. A browser app
   * that sends the person to the authorization endpoint in the same tab needs one: the page that
   * comes back is a new page, and `complete` there reads what `start` kept. The kept record holds
   * the PKCE verifier until the callback, and then the access and refresh tokens, so anything that can read the
   * store can use the connection until it is disconnected or the refresh token lapses. `localStorage` keeps the
   * connection when the app is closed and opened again; `sessionStorage` keeps it for one tab. Leave it out to keep
   * everything in memory only.
   */
  store?: SessionStore
  /**
   * Which persona a new connection starts with, for a session that names no resource. `remember` (the default) keeps
   * the persona of the last connection with the session record and names its storage as the `login_hint` of the next `start`:
   * after a token expires the person comes back to the same persona, with no question when it still allows the app.
   * `ask` keeps no persona and makes every `start` ask which one, for shared devices or apps where people switch often.
   */
  persona?: PersonaMode
  /**
   * True is for an app that can show the data of more than one persona. The session holds a connection of its own in
   * each, and `personas()` lists them. Needs `access` with the kinds of data the app asks for, and no `resource`.
   * A server that says it can (`IssuerMetadata.multiplePersonasSupported`) lets the person pick several on one consent
   * screen. At any other each approval is for one persona, and `start({ persona: 'ask' })` adds the next. An approval
   * by someone else on the same device adds to the list too: `disconnect()` comes before another person connects.
   */
  multiplePersonas?: boolean
  /**
   * True is for an app that shows what other people share with the person (`client.sharedWithMe()`). The consent screen
   * then asks the person whether the app may, and starts on no. Leave it out in any other app: the person is asked
   * nothing about sharing. Someone who connected before sees the question at `start({ review: true })`. Needs `access`.
   */
  sharedWithMe?: boolean
  /**
   * True is for an app that shows who the person shared with from it (`to` in `client.sharedByMe()`). Without it the app
   * knows only the handles it filled in itself. The consent screen then asks the person whether the app may see who they
   * share with from it, and starts on no. A yes counts for what they share from then on, and only for people they name
   * by handle. Someone who connected before is asked the next time the app sends them to Hypersona, as with
   * `start({ review: true })`. Needs `access`.
   */
  shareRecipients?: boolean
}

/** See `SessionOptions.persona`. */
export type PersonaMode = 'remember' | 'ask'

/** What one `start` asks for, on top of the session's options. */
export interface StartOptions {
  /** Metadata URL from a 401 challenge (`resource_metadata`), for a session with a resource. */
  resourceMetadata?: string
  /** `ask` asks which persona this time (`prompt=select_account`): a switch persona button. The persona now in use is marked, not preselected. */
  persona?: 'ask'
  /** A persona the app knows, as the `storage` of an earlier connection. It replaces the remembered one for this start. */
  loginHint?: string
  /** True shows the consent screen even when the app is already allowed (`prompt=consent`), so the person can change what it may do. */
  review?: boolean
}

/** Fired on an `OAuthSession` when a connection completes for another persona than the one before. */
export const PERSONA_CHANGED_EVENT = 'persona-changed'

/**
 * `detail` of `persona-changed`. The app clears what it kept from the previous persona's storage. The event fires
 * when the identifier or the storage differs from the connection before: one identifier can connect several storages.
 */
export interface PersonaChangedDetail {
  /** The `sub` of the connection before. It can equal the new one when only the storage changed. */
  previous: string
  /** The storage of the connection before, when the session knew it. */
  previousStorage?: string
  /** The persona now in use. */
  connection: Connection
}

/** One persona the app is connected to. It is what `createClient` takes: `createClient(persona)`. */
export interface ConnectedPersona {
  /** The persona's storage. Compare it to tell two personas apart. */
  storage: string
  /** The persona's name, when the server gave one. Text to show, for example in a selector, not an identifier. */
  name?: string
  /** The tokens for this storage, and for no other. */
  auth: TokenSource
  /**
   * As `OAuthSession.visit`, with the access the app has in this persona. People share with the person and not with one
   * persona, so every entry can list the same thing.
   */
  visit(storage: string): VisitSource
}

/** Fired on an `OAuthSession` with `multiplePersonas` when `personas()` gives other personas than before. */
export const PERSONAS_CHANGED_EVENT = 'personas-changed'

/**
 * `detail` of `personas-changed`: what is different since the last time. A persona is gone when the person turned the
 * app off there or the app signed out. The app clears what it kept from that storage.
 */
export interface PersonasChangedDetail {
  added: ConnectedPersona[]
  removed: OtherPersona[]
}

/** The part of the Web Storage API a session uses. `sessionStorage` and `localStorage` fit. */
export interface SessionStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

interface Kept {
  issuer?: IssuerMetadata
  pending?: { material: PkceMaterial, nonce?: string }
  current?: Token
  found?: Connection
  /** The `sub` of the last connection, under `persona: 'remember'`. */
  persona?: string
  /** The storage of the last connection, kept with `persona`: the same `sub` can connect another storage. */
  storage?: string
  /** The personas the app is connected to, under `multiplePersonas`. Each one's tokens are in a record of its own. */
  personas?: Connection[]
  waiting?: Waiting
}

/** The personas of an approval whose connection the app has not asked for yet. */
interface Waiting {
  /** Storage of the persona the code was for. The others are asked for with its refresh token. */
  from: string
  /** The identifier the approval signed in as. */
  subject: string
  /** Epoch milliseconds after which the server gives no more of them. */
  until: number
  personas: WaitingPersona[]
}

interface WaitingPersona extends OtherPersona {
  /** When it was asked for without an answer so far. */
  sentAt?: number
  /** It was asked for a second time without an answer. */
  repeated?: boolean
}

/**
 * One OAuth connection: discover, start (code + PKCE), complete (state check + token exchange),
 * hold the token in memory. Nothing is logged, and nothing is persisted unless the host passes a
 * `store`; the token is only reachable through `token()`, which the bearer wrapper reads.
 * It fires `persona-changed` when a connection completes for another persona than the one before.
 *
 * With `multiplePersonas` it holds one connection per persona, each with its own record in the store and its own
 * refresh, so two tabs that refresh two personas never write over each other. It then fires `personas-changed`.
 */
export class OAuthSession extends EventTarget implements TokenSource {
  private readonly options: SessionOptions
  private issuer?: IssuerMetadata
  private pending?: { material: PkceMaterial, nonce?: string }
  private current?: Token
  private found?: Connection
  private remembered?: string
  private rememberedStorage?: string
  private refreshing?: Promise<string | undefined>
  /** How often `disconnect()` ran, so `complete()` can tell that the person signed out while it waited. */
  private signOuts = 0
  /** Whether the store took the last write. One that refuses says nothing about what other tabs did. */
  private stored = true
  /** Under `multiplePersonas`: the personas connected, as the store or this page has them. */
  private several: Connection[] = []
  private waiting?: Waiting
  /** One session per persona, which holds the tokens of its storage. */
  private readonly holders = new Map<string, OAuthSession>()
  /** The personas the last `personas-changed` left the page with. */
  private announced: Connection[] = []
  private taking?: Promise<void>
  private later?: ReturnType<typeof setTimeout>
  /** Told when the server refuses this connection's refresh token, so the session it belongs to drops the persona. */
  private onRefused?: () => void

  constructor(options: SessionOptions) {
    super()
    if (options.multiplePersonas === true && options.resource !== undefined) {
      throw new TypeError('multiplePersonas and a resource, which names one storage, exclude each other')
    }
    if (options.multiplePersonas === true && options.access === undefined) {
      throw new TypeError('multiplePersonas needs access: name the kinds of data the app asks for in each persona')
    }
    this.options = options
    this.restore()
    if (options.multiplePersonas === true) {
      this.splitUp()
      this.announced = this.connected()
      this.followOtherTabs()
    }
  }

  /** The Hypersona server this session connects to: `options.issuer` as given. */
  get server(): string {
    return this.options.issuer
  }

  private remembers(): boolean {
    return this.options.resource === undefined && this.options.persona !== 'ask'
  }

  /** One record per issuer, client and resource, so two apps or two servers never read each other's. */
  private key(): string {
    const { issuer, clientId, resource } = this.options
    return `hypersona.oauth:${JSON.stringify([issuer, clientId, resource ?? ''])}`
  }

  private keep(): void {
    this.write({ issuer: this.issuer, pending: this.pending, current: this.current, found: this.current === undefined ? undefined : this.found, persona: this.remembered, storage: this.remembered === undefined ? undefined : this.rememberedStorage, personas: this.several.length === 0 ? undefined : this.several, waiting: this.waiting })
  }

  /**
   * Writes a change of the pending request only. The connection stays as the store has it: another tab may have renewed
   * or ended it, and this tab's older tokens must not come back over that.
   */
  private keepRequest(): void {
    const shared = this.shared()
    if (shared === undefined) this.keep()
    else this.write({ ...shared, issuer: this.issuer, pending: this.pending })
  }

  /** What the store holds, which may be newer than this tab's memory. Undefined without a store that works. */
  private shared(): Kept | undefined {
    const { store } = this.options
    if (store === undefined || !this.stored) return undefined
    try {
      return keptRecord(JSON.parse(store.getItem(this.key()) ?? 'null'))
    } catch {
      return undefined
    }
  }

  private write(kept: Kept): void {
    const { store } = this.options
    if (store === undefined) return
    try {
      if (kept.pending === undefined && kept.current === undefined && kept.persona === undefined && kept.personas === undefined) {
        store.removeItem(this.key())
      } else {
        store.setItem(this.key(), JSON.stringify(kept))
      }
      this.stored = true
    } catch {
      this.stored = false
      // A store that refuses (private mode, quota) leaves the session in memory only.
    }
  }

  private restore(): void {
    const { store } = this.options
    if (store === undefined) return
    let kept: Kept
    try {
      kept = keptRecord(JSON.parse(store.getItem(this.key()) ?? 'null'))
    } catch {
      return
    }
    if (kept.issuer !== undefined && !keptIssuerFits(kept.issuer, this.options.issuer)) {
      // Discovery runs again on the next start, and a pending request made with this record is dropped.
      delete kept.issuer
      delete kept.pending
    }
    this.issuer = kept.issuer
    this.pending = kept.pending
    this.current = kept.current
    this.found = kept.found
    this.remembered = this.remembers() ? kept.persona : undefined
    this.rememberedStorage = this.remembered === undefined ? undefined : kept.storage
    this.several = kept.personas ?? []
    this.waiting = kept.waiting
    // A persona kept under `remember` leaves the store once the session no longer remembers one.
    if (kept.persona !== undefined && this.remembered === undefined) this.keep()
  }

  /**
   * Builds the authorization request to send the person to. A string argument is the `resource_metadata` URL, as
   * before. Without a resource the request names the storage of the remembered persona as `login_hint`, or
   * its identifier when no storage is known, unless `options.loginHint` names another or the session asks every time.
   * With `multiplePersonas` it names the first one that is still connected.
   */
  async start(options: StartOptions | string = {}): Promise<AuthorizationRequest> {
    const asked = typeof options === 'string' ? { resourceMetadata: options } : options
    const { resourceMetadata } = asked
    // Another tab may have signed out, or connected another persona, since this one last read the store.
    const shared = this.shared()
    const remembered = shared === undefined || !this.remembers() ? this.remembered : shared.persona
    const storage = shared === undefined || !this.remembers() ? this.rememberedStorage : shared.storage
    // Of several personas it is the first one still connected: the last connection can be in one the app was turned off in.
    const inUse = this.options.multiplePersonas === true && this.remembers() ? this.connected()[0]?.storage : undefined
    const known = inUse ?? storage
    // The storage says which persona it is, also where the identifier is the person's and the same for all of them.
    const loginHint = asked.loginHint ?? (hintable(known) ? known : remembered)
    const prompt: Prompt[] = []
    if (asked.persona === 'ask' || (this.options.resource === undefined && this.options.persona === 'ask')) prompt.push('select_account')
    if (asked.review === true) prompt.push('consent')
    return this.begin(resourceMetadata, loginHint, prompt)
  }

  private async begin(resourceMetadata: string | undefined, loginHint: string | undefined, prompt: Prompt[]): Promise<AuthorizationRequest> {
    const { options } = this
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
    requireUrl(options.issuer, 'issuer')
    const issuer = options.resource === undefined
      ? await issuerMetadata(doFetch, options.issuer, timeoutMs)
      : (await discover({ resource: options.resource, resourceMetadata, issuer: options.issuer, fetch: options.fetch, timeoutMs: options.timeoutMs })).issuer
    this.issuer = issuer
    const material = await createAuthorizationMaterial()
    const nonce = options.resource === undefined ? base64Url(randomBytes(16)) : undefined
    const request = buildAuthorizationRequest(
      {
        authorizationEndpoint: issuer.authorizationEndpoint,
        issuer: issuer.issuer,
        clientId: options.clientId,
        redirectUri: options.redirectUri,
        resource: options.resource,
        ...(nonce === undefined ? {} : { scope: 'openid', nonce }),
        ...(loginHint === undefined ? {} : { loginHint }),
        ...(prompt.length === 0 ? {} : { prompt }),
      },
      material,
    )
    needsAccess(options)
    const href = options.access === undefined
      ? request.href
      : await pushRequest(doFetch, issuer, request, options.access, timeoutMs, {
          assignee: options.whileAway === true ? options.clientId : undefined,
          multiplePersonas: options.multiplePersonas === true && issuer.multiplePersonasSupported === true,
          sharedWithMe: options.sharedWithMe === true && issuer.sharedWithMeSupported === true,
          shareRecipients: options.shareRecipients === true && issuer.shareRecipientsSupported === true,
        })
    // `disconnect()` may have run meanwhile, and read back the details as an earlier connection kept them.
    this.issuer = issuer
    this.pending = { material, nonce }
    this.keepRequest()
    return { ...request, href }
  }

  async complete(callbackUrl: string): Promise<void> {
    const { pending, issuer, options } = this
    if (pending === undefined || issuer === undefined) {
      throw new OAuthError('no_pending_authorization', 'No authorization is in progress')
    }
    const previous = this.remembered ?? this.found?.subject
    const previousStorage = this.remembered === undefined ? this.found?.storage : this.rememberedStorage ?? this.found?.storage
    // A state is single use: it is spent once the callback proves it, whatever follows.
    const code = parseCallback(callbackUrl, pending.material.state, {
      issuer: issuer.issuer,
      issuerRequired: issuer.issParameterSupported,
      onVerified: () => {
        this.pending = undefined
        this.keepRequest()
      },
    })
    const { signOuts } = this
    const token = await exchangeCode({
      tokenEndpoint: issuer.tokenEndpoint,
      clientId: options.clientId,
      redirectUri: options.redirectUri,
      resource: options.resource,
      code,
      codeVerifier: pending.material.codeVerifier,
      nonce: pending.nonce,
      issuer: issuer.issuer,
      fetch: options.fetch,
      now: options.now,
      timeoutMs: options.timeoutMs,
    })
    this.stillConnecting(signOuts, issuer, token)
    if (options.resource === undefined) {
      // The token is held only once the storage it is for is known.
      const connection = await this.connectionOf(token, issuer)
      this.stillConnecting(signOuts, issuer, token)
      if (options.multiplePersonas === true) return this.connectSeveral(connection, token, issuer)
      this.found = connection
    }
    this.current = token
    const now = this.found?.subject
    if (this.remembers() && now !== undefined) {
      this.remembered = now
      this.rememberedStorage = this.found?.storage
    }
    this.keep()
    // The same identifier can connect another storage, so either one differing is another persona's data.
    const moved = previousStorage !== undefined && this.found !== undefined && previousStorage !== this.found.storage
    if (previous !== undefined && now !== undefined && this.found !== undefined && (previous !== now || moved)) {
      const detail: PersonaChangedDetail = { previous, ...(previousStorage === undefined ? {} : { previousStorage }), connection: this.found }
      this.dispatchEvent(new CustomEvent<PersonaChangedDetail>(PERSONA_CHANGED_EVENT, { detail }))
    }
  }

  /**
   * The persona a token is for. The token response names the storage; a server that does not say is asked through the
   * identifier document.
   */
  private async connectionOf(token: Token, issuer: IssuerMetadata): Promise<Connection> {
    const found = token.storage !== undefined && text(token.subject)
      ? { subject: token.subject, storage: token.storage }
      : await this.storageOf(token, issuer)
    return token.name === undefined ? found : { ...found, name: token.name }
  }

  /** The storage the identifier document names. Without it the token is of no use, so it is revoked. */
  private async storageOf(token: Token, issuer: IssuerMetadata): Promise<Connection> {
    try {
      return await findStorage(token.subject ?? '', { issuer: issuer.issuer, fetch: this.options.fetch, timeoutMs: this.options.timeoutMs })
    } catch (error) {
      this.revoke(issuer, token)
      throw error
    }
  }

  /** Refuses the tokens of a connection the person signed out of while `complete()` waited, and has them revoked. */
  private stillConnecting(signOuts: number, issuer: IssuerMetadata, token: Token): void {
    if (signOuts === this.signOuts) return
    this.revoke(issuer, token)
    throw new OAuthError('no_pending_authorization', 'The session was disconnected before the connection was complete')
  }

  /**
   * The personas the app is connected to, each with what `createClient` takes. Switching to another one is choosing
   * another entry, so it needs no request. With `multiplePersonas` these are the ones the person allowed, in the order
   * they were added; without it, the one of `connection()`. Empty before a connection and after signing out.
   *
   * When a page closed before the app had the connection of every persona, the first call on the next page asks for the
   * rest, and `personas-changed` says when they are there.
   */
  personas(): ConnectedPersona[] {
    if (this.options.multiplePersonas !== true) {
      const one = this.connection()
      return one === undefined ? [] : [{ storage: one.storage, ...(one.name === undefined ? {} : { name: one.name }), auth: this, visit: other => this.visit(other) }]
    }
    const connected = this.connected()
    if (this.waiting !== undefined && this.later === undefined) void this.takeOthers()
    return connected.map(connection => this.entry(connection))
  }

  private entry({ storage, name }: Connection): ConnectedPersona {
    const holder = this.holder(storage)
    return { storage, ...(name === undefined ? {} : { name }), auth: holder, visit: other => holder.visit(other) }
  }

  /**
   * The persona and storage the person connected, for a session that named no resource. With `multiplePersonas` it is
   * the first of `personas()`, and `token()` and `fresh()` are for its storage.
   */
  connection(): Connection | undefined {
    if (this.options.multiplePersonas === true) return this.connected()[0]
    if (this.token() === undefined && this.current?.refreshToken === undefined) return undefined
    return this.found
  }

  token(): string | undefined {
    if (this.options.multiplePersonas === true) return this.first()?.token()
    const current = this.current
    if (current === undefined) return undefined
    if (current.expiresAt !== undefined && current.expiresAt <= (this.options.now ?? Date.now)()) {
      // An expired token with a refresh token is kept: `fresh` trades the refresh token for the next one.
      if (current.refreshToken === undefined) {
        this.current = undefined
        this.keep()
      }
      return undefined
    }
    return current.accessToken
  }

  /**
   * The access token, refreshed first when it expired or expires within a minute and the server gave a refresh
   * token. One refresh runs at a time, also across the tabs of one browser when it has the Web Locks API: a refresh
   * token works once, and sending a used one again ends the connection. A refused refresh drops the connection and
   * keeps the remembered persona; an unreachable server keeps it, for the next try.
   */
  async fresh(): Promise<string | undefined> {
    if (this.options.multiplePersonas === true) return this.first()?.fresh()
    const current = this.current
    if (current?.refreshToken === undefined || !this.expiresSoon(current)) return this.token()
    this.refreshing ??= this.underLock(() => this.refresh()).finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  /**
   * For a persona of `personas()`: its storage refused this token before it expired, which is how the server answers
   * once the person turned the app off there. Asking for the next token tells. When that is refused too, the persona
   * leaves the list now and not when the token expires. A session for one persona does nothing: its app sees the `401`.
   */
  refused(token: string, url: string): void {
    const storage = this.options.resource
    if (this.onRefused === undefined || storage === undefined || !url.startsWith(folderOf(storage))) return
    this.refreshing ??= this.underLock(() => this.refresh(token)).finally(() => {
      this.refreshing = undefined
    })
  }

  private expiresSoon(token: Token): boolean {
    return token.expiresAt !== undefined && token.expiresAt - REFRESH_AHEAD_MS <= (this.options.now ?? Date.now)()
  }

  /**
   * The tokens for a request to `url`. With `multiplePersonas` those are of the persona whose storage it is in, so a
   * client made with the session itself never sends one persona's token to the storage of another, also not after the
   * person turned the app off in the first. For an address in no storage they are the first one's.
   */
  sourceFor(url: string): TokenSource {
    if (this.options.multiplePersonas !== true) return this
    const connected = this.connected()
    const own = connected.find(({ storage }) => url.startsWith(folderOf(storage)))
    if (own !== undefined) return this.holder(own.storage)
    const inAnother = connected.some(({ storage }) => url.startsWith(new URL('..', storage).href))
    return inAnother ? { token: () => undefined } : this
  }

  private async underLock<T>(work: () => Promise<T>): Promise<T> {
    const locks = this.locks()
    return locks === undefined ? work() : locks.request(`${this.key()}:refresh`, work)
  }

  /** The Web Locks of the browser, for a session whose store other tabs share. */
  private locks(): LockManager | undefined {
    if (this.options.store === undefined || typeof navigator === 'undefined') return undefined
    return (navigator as Navigator & { locks?: LockManager }).locks
  }

  /** Asks for the next token when this one expires soon, or is the one the storage refused. */
  private async refresh(refused?: string): Promise<string | undefined> {
    // Another tab may have refreshed while this one waited: its tokens are in the store, and this tab's refresh
    // token is already spent.
    this.restore()
    const current = this.current
    const issuer = this.issuer
    if (current?.refreshToken === undefined || issuer === undefined) return this.token()
    if (current.accessToken !== refused && !this.expiresSoon(current)) return current.accessToken
    let next: Token
    try {
      next = await refreshAccess({
        tokenEndpoint: issuer.tokenEndpoint,
        clientId: this.options.clientId,
        resource: this.options.resource,
        refreshToken: current.refreshToken,
        fetch: this.options.fetch,
        now: this.options.now,
        timeoutMs: this.options.timeoutMs,
      })
    } catch (error) {
      // A connection made or ended while this one waited is not this answer's to drop.
      if (this.outcome(current) !== 'unchanged') return this.token()
      // Only the token endpoint's refusal ends the connection. No network, a timeout or a server error keep the
      // refresh token for the next try, so an app opened offline is still connected once it is back online.
      if (!(error instanceof OAuthError) || error.status === undefined || error.status >= 500 || error.status === 429) return this.token()
      // The server refused the refresh token, so there is nothing left to revoke.
      this.forget(true)
      this.onRefused?.()
      return undefined
    }
    const outcome = this.outcome(current)
    if (outcome !== 'unchanged') {
      // A late answer must not bring a connection back that the person ended, and its tokens stop working at the
      // server too. Not when another tab wrote newer tokens: without Web Locks both tabs may have renewed the same
      // connection, and revoking one answer would end the other.
      if (outcome === 'ended') this.revoke(issuer, next)
      return this.token()
    }
    this.current = { ...next, ...(current.subject === undefined ? {} : { subject: current.subject }), ...(current.name === undefined ? {} : { name: current.name }) }
    this.keep()
    return next.accessToken
  }

  /**
   * A token source for another persona's storage that shares something with this person (THU-384): trades this
   * session's own access token for a short visit token (RFC 8693 token exchange, `resource` the other storage) and
   * trades again shortly before it lapses. Pass it as `auth` to `createClient({ storage, auth: session.visit(storage) })`
   * to read, and where the sharer allowed it change, add or remove, what is shared. The server checks every request
   * against the share and the app's own grant, so a stopped share closes the next read.
   *
   * `fresh()` throws an `OAuthError`: `access_denied` while the person has not let the app see what is shared with them,
   * `invalid_target` for an address that is no other persona's storage, `invalid_grant` once the app's own grant ended.
   *
   * With `multiplePersonas` it is for what is shared with the first of `personas()`. Each entry there has a `visit` of
   * its own.
   */
  visit(storage: string): VisitSource {
    const resource = requireUrl(storage, 'storage').href
    if (this.options.multiplePersonas === true) return this.visitAsFirst(resource)
    // Good only for the token it was traded for: signing out, or a connection of someone else, ends the visit at once.
    let held: { own: Token, visit: Token } | undefined
    let trading: Promise<string | undefined> | undefined
    const usable = () => held !== undefined && held.own === this.current && !this.expiresSoonBy(held.visit, VISIT_AHEAD_MS)
      ? held.visit.accessToken
      : undefined
    const trade = async (): Promise<string | undefined> => {
      const own = await this.fresh()
      const { issuer, current } = this
      if (own === undefined || issuer === undefined || current === undefined) return undefined
      const body = new URLSearchParams({
        grant_type: TOKEN_EXCHANGE,
        subject_token: own,
        subject_token_type: ACCESS_TOKEN_TYPE,
        resource,
        client_id: this.options.clientId,
      })
      const doFetch = this.options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
      const visit = tokenFrom(await postToken(issuer.tokenEndpoint, body, doFetch, this.options.timeoutMs), this.options.now ?? Date.now)
      // Signed out, connected again or refreshed while this was on its way: ask for whoever is connected now.
      if (this.current !== current) return trade()
      held = { own: current, visit }
      return visit.accessToken
    }
    return {
      token: usable,
      fresh: async () => {
        const ready = usable()
        if (ready !== undefined) return ready
        trading ??= trade().finally(() => {
          trading = undefined
        })
        return trading
      },
    }
  }

  /** A visit in the name of the first persona, whichever that is when a token is asked for. */
  private visitAsFirst(resource: string): VisitSource {
    let visitor: OAuthSession | undefined
    let visit: VisitSource | undefined
    const now = () => {
      const first = this.first()
      if (first !== visitor) {
        visitor = first
        visit = first?.visit(resource)
      }
      return visit
    }
    return { token: () => now()?.token(), fresh: async () => now()?.fresh() }
  }

  private expiresSoonBy(token: Token, ahead: number): boolean {
    return token.expiresAt !== undefined && token.expiresAt - ahead <= (this.options.now ?? Date.now)()
  }

  /**
   * What became of the connection a refresh started from. `ended`: `disconnect()` or `complete()` ran here, or another
   * tab signed out. `followed`: another tab wrote other tokens to the store both share, and this session took them.
   */
  private outcome(before: Token): 'unchanged' | 'ended' | 'followed' {
    if (this.current !== before) return 'ended'
    const { store } = this.options
    if (store === undefined) return 'unchanged'
    let kept: Kept
    try {
      kept = keptRecord(JSON.parse(store.getItem(this.key()) ?? 'null'))
    } catch {
      return 'unchanged'
    }
    if (kept.current?.refreshToken === before.refreshToken) {
      // The next write must not drop a request that another tab started meanwhile.
      if (this.stored) this.pending = kept.pending
      return 'unchanged'
    }
    this.restore()
    return kept.current === undefined ? 'ended' : 'followed'
  }

  /**
   * Signs the app out: drops the token, a pending request and the remembered persona, at once, and asks the server to
   * revoke the tokens (RFC 7009) so a copy of them stops working too. With `keepPersona`, the remembered persona stays,
   * for an app that lost its access and connects again to the same persona.
   *
   * The revocation is sent in the background, best effort, with `keepalive` so it survives the page closing; its outcome
   * changes nothing here. Without network the server's copy lapses on its own, when the refresh token does.
   *
   * It also holds against an answer still on its way: tokens of a refresh that arrive later are revoked, not kept, and
   * a `complete()` that is still waiting rejects with `no_pending_authorization`.
   *
   * With `multiplePersonas` it signs out of every persona.
   */
  disconnect(options: { keepPersona?: boolean } = {}): void {
    const { current: held, issuer: known } = this
    // Another tab may have renewed or replaced what this one holds. The store forgets that, so it ends here too.
    if (this.stored) this.restore()
    const { current, issuer = known, several } = this
    this.signOuts += 1
    this.forget(options.keepPersona === true)
    if (issuer !== undefined) {
      if (current !== undefined) this.revoke(issuer, current)
      if (held !== undefined && lasting(held) !== (current && lasting(current))) this.revoke(issuer, held)
    }
    for (const { storage } of several) this.holder(storage).disconnect()
    this.announce()
  }

  private revoke(issuer: IssuerMetadata, { accessToken, refreshToken }: { accessToken?: string, refreshToken?: string }): void {
    const endpoint = issuer.revocationEndpoint
    const token = lasting({ accessToken, refreshToken })
    if (endpoint === undefined || token === undefined) return
    // A refresh token revokes its whole family on the server, the access token with it.
    void revokeToken({
      endpoint,
      clientId: this.options.clientId,
      token,
      hint: refreshToken === undefined ? 'access_token' : 'refresh_token',
      fetch: this.options.fetch,
      timeoutMs: this.options.timeoutMs,
    })
  }

  private forget(keepPersona: boolean): void {
    this.current = undefined
    this.pending = undefined
    this.found = undefined
    this.several = []
    this.waiting = undefined
    if (!keepPersona) {
      this.remembered = undefined
      this.rememberedStorage = undefined
    }
    this.keep()
  }

  // Several personas: this session keeps the list, and one session per storage holds that storage's tokens.

  /** The session that holds the tokens of one storage. It keeps them in its own record, under its own lock. */
  private holder(storage: string): OAuthSession {
    let holder = this.holders.get(storage)
    if (holder === undefined) {
      const { issuer, clientId, redirectUri, store, fetch: doFetch, now, timeoutMs } = this.options
      holder = new OAuthSession({ issuer, clientId, redirectUri, store, fetch: doFetch, now, timeoutMs, resource: storage })
      holder.onRefused = () => this.dropPersona(storage)
      this.holders.set(storage, holder)
    }
    return holder
  }

  private first(): OAuthSession | undefined {
    const [first] = this.connected()
    return first === undefined ? undefined : this.holder(first.storage)
  }

  /** The personas of the list whose tokens are still there. */
  private connected(): Connection[] {
    this.readSeveral()
    return this.several.filter(({ storage }) => this.holder(storage).holds())
  }

  /** Whether this session has a token or can get one. Another tab may have connected since it had none. */
  private holds(): boolean {
    if (this.current === undefined && this.stored) this.restore()
    return this.token() !== undefined || this.current?.refreshToken !== undefined
  }

  /** The tokens as the store has them. It only reads: a refresh that is running compares what this session holds. */
  private newest(): Token | undefined {
    const shared = this.shared()
    return shared === undefined ? this.current : shared.current
  }

  private hold(token: Token, issuer: IssuerMetadata): void {
    this.current = token
    this.issuer = issuer
    this.keep()
  }

  /** A change of the list in another tab reaches this page as a `storage` event, when `store` is `localStorage`. */
  private followOtherTabs(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    window.addEventListener('storage', ({ key }) => {
      // `null` when the whole store was cleared.
      if (key === null || key === this.key()) this.announce()
    })
  }

  /** Takes the list as the store has it, which another tab may have changed. */
  private readSeveral(): void {
    const shared = this.shared()
    if (shared === undefined) return
    this.several = shared.personas ?? []
    this.waiting = shared.waiting
  }

  /** Writes the list, and nothing else: a request that another tab started stays. */
  private keepSeveral(): void {
    const shared = this.shared()
    if (shared === undefined) {
      this.keep()
      return
    }
    const { issuer, several, waiting, remembered } = this
    this.write({ ...shared, issuer, personas: several.length === 0 ? undefined : several, waiting, persona: remembered, storage: remembered === undefined ? undefined : this.rememberedStorage })
  }

  /** A connection from before the app set `multiplePersonas` becomes the first of the list. */
  private splitUp(): void {
    const { current, found, issuer } = this
    if (current === undefined || found === undefined || issuer === undefined) return
    this.current = undefined
    this.found = undefined
    this.holder(found.storage).hold(current, issuer)
    this.several = [found, ...this.several.filter(({ storage }) => storage !== found.storage)]
    this.keep()
  }

  /**
   * Takes in the persona the code was for, and asks for the others of the same approval. A persona that is connected
   * already gets the tokens of this approval, and one that the person left out keeps what it has. Tokens that are
   * replaced are revoked: the app no longer has them, so signing out later could not end them.
   */
  private async connectSeveral(connection: Connection, token: Token, issuer: IssuerMetadata): Promise<void> {
    const { others = [], ...own } = token
    const { signOuts } = this
    const { subject, storage: from } = connection
    this.readSeveral()
    const replaced = this.holder(from).newest()
    this.holder(from).hold(own, issuer)
    if (replaced !== undefined) this.revoke(issuer, replaced)
    this.list(connection)
    this.waiting = others.length === 0 || own.refreshToken === undefined
      ? undefined
      : { from, subject, until: this.time() + OTHERS_WITHIN_MS, personas: others }
    if (this.remembers()) {
      this.remembered = subject
      this.rememberedStorage = from
    }
    this.keepSeveral()
    clearTimeout(this.later)
    this.later = undefined
    await this.takeOthers()
    if (signOuts !== this.signOuts) {
      throw new OAuthError('no_pending_authorization', 'The session was disconnected before the connection was complete')
    }
  }

  /** Puts a persona on the list: in its own place when it is there already, otherwise at the end. */
  private list(connection: Connection): void {
    const { storage } = connection
    this.several = this.several.some(listed => listed.storage === storage)
      ? this.several.map(listed => listed.storage === storage ? connection : listed)
      : [...this.several, connection]
  }

  /** Drops a persona whose connection the server ended, for example because the person turned the app off there. */
  private dropPersona(storage: string): void {
    this.readSeveral()
    this.several = this.several.filter(listed => listed.storage !== storage)
    this.keepSeveral()
    this.announce()
  }

  /** Fires `personas-changed` when the list differs from what the page was last told. */
  private announce(): void {
    if (this.options.multiplePersonas !== true) return
    const before = this.announced
    const now = this.connected()
    this.announced = now
    const added = notIn(before, now).map(connection => this.entry(connection))
    const removed = notIn(now, before).map(({ storage, name }) => ({ storage, ...(name === undefined ? {} : { name }) }))
    if (added.length === 0 && removed.length === 0) return
    this.dispatchEvent(new CustomEvent<PersonasChangedDetail>(PERSONAS_CHANGED_EVENT, { detail: { added, removed } }))
  }

  private time(): number {
    return (this.options.now ?? Date.now)()
  }

  /** Asks for the connection of every persona that waits, one pass at a time in this page. It never rejects. */
  private takeOthers(): Promise<void> {
    this.taking ??= this.takeEach().finally(() => {
      this.taking = undefined
    })
    return this.taking
  }

  private async takeEach(): Promise<void> {
    let wait: number | undefined
    while (wait === undefined) {
      this.readSeveral()
      if (this.waiting === undefined) break
      // The lock of the first persona: no other tab trades its refresh token meanwhile, or asks for the same persona.
      wait = await this.holder(this.waiting.from).underLock(() => this.takeNext()).catch(() => BUSY_WAIT_MS)
    }
    if (wait !== undefined) this.takeLater(wait)
    this.announce()
  }

  private takeLater(wait: number): void {
    const timer = setTimeout(() => {
      this.later = undefined
      void this.takeOthers()
    }, wait)
    this.later = timer
    // In Node a timer keeps the process alive. What is left is asked for at the next start.
    if (typeof timer === 'object') timer.unref()
  }

  /** Asks for the next persona that waits. Answers how long to wait before going on, or undefined to go on at once. */
  private async takeNext(): Promise<number | undefined> {
    this.readSeveral()
    const { waiting, issuer } = this
    const next = waiting?.personas[0]
    if (waiting === undefined || next === undefined) return undefined
    const refreshToken = this.holder(waiting.from).newest()?.refreshToken
    const now = this.time()
    if (issuer === undefined || refreshToken === undefined || now >= waiting.until) {
      this.wait(waiting, [])
      return undefined
    }
    const rest = waiting.personas.slice(1)
    if (next.sentAt !== undefined && (next.repeated === true || now - next.sentAt > REPEAT_WITHIN_MS)) {
      // The answer is lost. Asking again could end every connection, so the person adds this one with a new start().
      this.wait(waiting, rest)
      return undefined
    }
    // While this persona waits, what the app holds for it is of an earlier approval.
    const replaces = this.holder(next.storage).newest()?.refreshToken
    this.wait(waiting, [next.sentAt === undefined ? { ...next, sentAt: now } : { ...next, repeated: true }, ...rest])
    let token: Token
    try {
      token = await exchangeForPersona({
        tokenEndpoint: issuer.tokenEndpoint,
        clientId: this.options.clientId,
        resource: next.storage,
        refreshToken,
        fetch: this.options.fetch,
        now: this.options.now,
        timeoutMs: this.options.timeoutMs,
      })
    } catch (error) {
      return this.notTaken(waiting, refreshToken, error)
    }
    if (!this.stillWaits(waiting)) {
      // The person signed out meanwhile, here or in another tab. Not when another tab took this persona with the
      // repeat, which only happens without Web Locks: both answers are one connection at the server.
      const held = this.holder(next.storage).newest()?.refreshToken
      if (held === undefined || held === replaces) this.revoke(issuer, token)
      return undefined
    }
    this.holder(next.storage).hold(token, issuer)
    this.revoke(issuer, { refreshToken: replaces })
    this.list({ subject: waiting.subject, storage: next.storage, ...(next.name === undefined ? {} : { name: next.name }) })
    // As the store has the others now: without Web Locks another tab may have asked for one of them meanwhile.
    this.wait(waiting, (this.waiting?.personas ?? []).filter(({ storage }) => storage !== next.storage))
    return undefined
  }

  /** What to do after a request for the first persona of `waiting` that gave no connection. */
  private async notTaken(waiting: Waiting, sent: string, error: unknown): Promise<number | undefined> {
    const status = error instanceof OAuthError ? error.status : undefined
    // No answer, so the server may have given the connection: one repeat, soon.
    if (status === undefined || status >= 500) return REPEAT_AFTER_MS
    if (!this.stillWaits(waiting)) return undefined
    if (status === 429) {
      this.wait(waiting, waiting.personas)
      return BUSY_WAIT_MS
    }
    // Without Web Locks a refresh can cross this request. Then it asks again with the newest refresh token. With them
    // a refresh waits for the lock that is held here, so it must not be waited for.
    const first = this.holder(waiting.from)
    if (first.locks() === undefined) await first.refreshing
    const newest = first.newest()?.refreshToken
    if (!this.stillWaits(waiting)) return undefined
    this.wait(waiting, newest === undefined || newest === sent ? waiting.personas.slice(1) : waiting.personas)
    return undefined
  }

  /** Whether the approval that a request was sent for is still the one that waits, here and in the store. */
  private stillWaits({ from, until }: Waiting): boolean {
    this.readSeveral()
    return this.waiting?.from === from && this.waiting.until === until
  }

  /** Writes which personas of an approval still wait. */
  private wait(waiting: Waiting, personas: WaitingPersona[]): void {
    this.waiting = personas.length === 0 ? undefined : { ...waiting, personas }
    this.keepSeveral()
  }
}

/** The token to end a connection with: a refresh token ends its whole family at the server. */
function lasting({ accessToken, refreshToken }: { accessToken?: string, refreshToken?: string }): string | undefined {
  return refreshToken ?? accessToken
}

/** The folder of a storage, which every address in that storage starts with. */
function folderOf(storage: string): string {
  return new URL('.', storage).href
}

/** The connections of `list` whose storage `other` does not have. */
function notIn(other: Connection[], list: Connection[]): Connection[] {
  const storages = new Set(other.map(({ storage }) => storage))
  return list.filter(({ storage }) => !storages.has(storage))
}

/** Whether an absolute address is on the origin. A relative address has no origin to match. */
function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

/** A service's own JWT as a token exchange subject (LWS SSI-CID authentication, lws10-authn-ssi-cid). */
export const SERVICE_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:jwt'
/** How long a service's own JWT lives. Hypersona refuses one that lives longer than 10 minutes. */
const SERVICE_TOKEN_SECONDS = 60
/** A token this close to its expiry is replaced before it is used. */
const SERVICE_TOKEN_MARGIN_MS = 30_000

export interface ServiceSessionOptions {
  /** Hypersona issuer, for example `https://app.hypersona.org`. */
  issuer: string
  /**
   * The service's client id: the `https` address of its client ID document, which is also its controlled identifier
   * document: its `id` is the same address and it lists the public half of `key` under `authentication`. It is the
   * signed token's `iss` and `sub`.
   */
  clientId: string
  /**
   * The storage of the persona whose person let the service work while they are away, for example
   * `https://app.hypersona.org/p/{personaId}/storage`. The token is for that persona only. Take it from
   * `OAuthSession.connection()` of a connection your server completed itself, never from a browser: the service would
   * work on the data of whoever's address it was given.
   */
  storage: string
  /**
   * The private key, a P-256 (ES256) or P-384 (ES384) ECDSA key: a `CryptoKey` that may sign, or a private JSON Web
   * Key. Keep it on the server: never ship it to a browser.
   */
  key: CryptoKey | JsonWebKey
  /** The `kid`: the fragment of the verification method in the identifier document (`key-1` for `{clientId}#key-1`). */
  keyId: string
  fetch?: typeof fetch
  now?: () => number
  /** Timeout in milliseconds. Default 10000. */
  timeoutMs?: number
}

/**
 * A server-side session for a service that acts on a person's grant while they are away (LWS SSI-CID authentication).
 * It signs a short JWT with the service's own key, exchanges it at Hypersona's token endpoint for a 5-minute access
 * token to one persona's storage, and does that again when the token is about to expire. Each signed JWT is used
 * once. Pass it as `auth` to `createClient`, or to `bearerFetch`.
 *
 * A refusal is an `OAuthError`: `invalid_grant` when the person has not let the service work while they are away,
 * stopped it, disconnected the app or their access ended, or when the key does not match the document;
 * `invalid_request` when the signed token itself is wrong. A `status` of 429 means too many token requests: Hypersona
 * takes 60 a minute from one network address, and each person takes one. Wait, then try the same person again.
 */
export class ServiceSession implements TokenSource {
  // Private at runtime too, so that a logged or serialized session never shows the key or a token.
  readonly #options: ServiceSessionOptions
  #current: Token | undefined
  #pending: Promise<string> | undefined
  #signing: Promise<{ key: CryptoKey, alg: 'ES256' | 'ES384' }> | undefined
  #endpoint: Promise<string> | undefined

  constructor(options: ServiceSessionOptions) {
    requireUrl(options.issuer, 'issuer')
    const client = requireUrl(options.clientId, 'client id')
    if (client.protocol !== 'https:' || client.hash !== '' || client.search !== '') {
      throw new OAuthError('invalid_request', 'The client id is the https address of the identifier document, without a query or fragment')
    }
    requireUrl(options.storage, 'storage')
    if (!options.keyId || options.keyId.trim() === '') {
      throw new OAuthError('invalid_request', 'A key id names the verification method')
    }
    this.#options = options
  }

  /** The current access token, or undefined when there is none yet or it expired. */
  token(): string | undefined {
    const current = this.#current
    if (current === undefined) return undefined
    if (current.expiresAt !== undefined && current.expiresAt <= this.now()) return undefined
    return current.accessToken
  }

  /**
   * The current access token, after a new exchange when there is none or it expires within 30 seconds. When that
   * exchange fails for a passing reason, a token that has not expired yet is given once more.
   */
  async fresh(): Promise<string> {
    const current = this.#current
    if (current !== undefined && (current.expiresAt === undefined || current.expiresAt - SERVICE_TOKEN_MARGIN_MS > this.now())) {
      return current.accessToken
    }
    this.#pending ??= this.exchange().finally(() => { this.#pending = undefined })
    try {
      return await this.#pending
    } catch (error) {
      // A passing failure (no network, a rate limit, a server error) does not take away a token that still works.
      const held = this.token()
      if (held !== undefined && error instanceof OAuthError && passing(error)) return held
      throw error
    }
  }

  private async exchange(): Promise<string> {
    const doFetch = this.#options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
    this.#endpoint ??= issuerMetadata(doFetch, this.#options.issuer, this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      .then(found => found.tokenEndpoint)
      .catch((error: unknown) => {
        this.#endpoint = undefined
        throw error
      })
    const endpoint = await this.#endpoint
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE,
      subject_token: await this.signed(),
      subject_token_type: SERVICE_TOKEN_TYPE,
      resource: this.#options.storage,
      client_id: this.#options.clientId,
    })
    this.#current = tokenFrom(await postToken(endpoint, body, doFetch, this.#options.timeoutMs), this.#options.now ?? Date.now)
    return this.#current.accessToken
  }

  /** A fresh JWT: `iss` and `sub` the client id, `aud` the issuer, a new `jti`, valid for one minute. */
  private async signed(): Promise<string> {
    this.#signing ??= signingKey(this.#options.key).catch((error: unknown) => {
      this.#signing = undefined
      throw error
    })
    const { key, alg } = await this.#signing
    const issued = Math.floor(this.now() / 1000)
    const encoder = new TextEncoder()
    const header = base64Url(encoder.encode(JSON.stringify({ alg, typ: 'JWT', kid: this.#options.keyId })))
    const claims = base64Url(encoder.encode(JSON.stringify({
      iss: this.#options.clientId,
      sub: this.#options.clientId,
      aud: trimSlash(this.#options.issuer),
      iat: issued,
      exp: issued + SERVICE_TOKEN_SECONDS,
      jti: base64Url(randomBytes(16)),
    })))
    const input = encoder.encode(`${header}.${claims}`)
    const hash = alg === 'ES256' ? 'SHA-256' : 'SHA-384'
    const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash }, key, input))
    return `${header}.${claims}.${base64Url(signature)}`
  }

  private now(): number {
    return (this.#options.now ?? Date.now)()
  }
}

/** Whether a failed token request may succeed later: no answer, a rate limit or a server error. */
function passing(error: OAuthError): boolean {
  if (error.status === undefined) return error.code === 'server_error'
  return error.status === 429 || error.status >= 500
}

/** The key to sign with and its algorithm. Only ECDSA on P-256 or P-384 is accepted. */
async function signingKey(key: CryptoKey | JsonWebKey): Promise<{ key: CryptoKey, alg: 'ES256' | 'ES384' }> {
  const curve = isCryptoKey(key) ? (key.algorithm as EcKeyAlgorithm).namedCurve : key.crv
  const alg = curve === 'P-256' ? 'ES256' : curve === 'P-384' ? 'ES384' : undefined
  if (alg === undefined || (isCryptoKey(key) ? key.algorithm.name !== 'ECDSA' : key.kty !== 'EC')) {
    throw new OAuthError('invalid_request', 'The service key is an ECDSA key on P-256 or P-384')
  }
  if (isCryptoKey(key)) {
    if (key.type !== 'private' || !key.usages.includes('sign')) {
      throw new OAuthError('invalid_request', 'The service key is a private key that may sign')
    }
    return { key, alg }
  }
  if (typeof key.d !== 'string') {
    throw new OAuthError('invalid_request', 'The service key is a private key that may sign')
  }
  try {
    const imported = await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: curve as string }, false, ['sign'])
    return { key: imported, alg }
  } catch {
    throw new OAuthError('invalid_request', 'The service key could not be read')
  }
}

function isCryptoKey(key: CryptoKey | JsonWebKey): key is CryptoKey {
  return typeof CryptoKey !== 'undefined' && key instanceof CryptoKey
}

/**
 * Wraps `fetch` so that requests to `origin` carry the source's Hypersona token as a Bearer
 * credential. Any `Authorization` header the caller supplied is removed first, on every origin,
 * so a token from another party (for example an upstream Google token) is never forwarded.
 * Requests to other origins get no credential at all.
 */
export function bearerFetch(source: TokenSource, origin: string, inner: typeof fetch = (...args) => fetch(...args)): typeof fetch {
  const target = new URL(origin).origin
  return async (input, init) => {
    const wrapped = input instanceof Request
    const url = wrapped ? input.url : String(input)
    const headers = new Headers(init?.headers ?? (wrapped ? input.headers : undefined))
    headers.delete('Authorization')
    const ours = sameOrigin(url, target)
    // The address as it is sent: without `..`, and with the origin in lower case.
    const address = ours ? new URL(url).href : url
    const holder = source.sourceFor?.(address) ?? source
    const token = ours && holder.fresh !== undefined ? await holder.fresh() : holder.token()
    if (token !== undefined && ours) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    const answer = await (wrapped ? inner(new Request(input, { ...init, headers })) : inner(url, { ...init, headers }))
    if (answer.status === 401 && token !== undefined && ours) holder.refused?.(token, address)
    return answer
  }
}

async function issuerMetadata(doFetch: typeof fetch, issuerUrl: string, timeoutMs: number): Promise<IssuerMetadata> {
  const parsed = new URL(issuerUrl)
  const path = parsed.pathname === '/' ? '' : trimSlash(parsed.pathname)
  const candidates = [
    `${parsed.origin}${AS_WELL_KNOWN[0]}${path}`,
    `${trimSlash(issuerUrl)}${AS_WELL_KNOWN[1]}`,
  ]
  let failure: OAuthError | undefined
  for (const candidate of candidates) {
    try {
      const metadata = await getJson(doFetch, candidate, 'issuer metadata', timeoutMs)
      return checkIssuer(metadata, issuerUrl)
    } catch (error) {
      failure ??= error instanceof OAuthError ? error : discoveryFailed('The issuer metadata could not be read')
    }
  }
  throw failure ?? discoveryFailed('The issuer metadata could not be read')
}

function checkIssuer(metadata: Record<string, unknown>, issuerUrl: string): IssuerMetadata {
  if (typeof metadata.issuer !== 'string' || trimSlash(metadata.issuer) !== trimSlash(issuerUrl)) {
    throw discoveryFailed('The issuer metadata names a different issuer')
  }
  const { authorization_endpoint: authorization, token_endpoint: token, code_challenge_methods_supported: methods } = metadata
  if (typeof authorization !== 'string' || typeof token !== 'string') {
    throw discoveryFailed('The issuer metadata lacks an authorization or token endpoint')
  }
  requireUrl(authorization, 'authorization endpoint')
  requireUrl(token, 'token endpoint')
  if (Array.isArray(methods) && !methods.includes('S256')) {
    throw discoveryFailed('The issuer does not support PKCE S256')
  }
  const pushed = metadata.pushed_authorization_request_endpoint
  if (pushed !== undefined) {
    if (typeof pushed !== 'string') {
      throw discoveryFailed('The issuer metadata names a pushed request endpoint that is not an address')
    }
    requireUrl(pushed, 'pushed authorization request endpoint')
  }
  const revocation = revocationEndpoint(metadata.revocation_endpoint, metadata.issuer)
  const types = metadata.authorization_details_types_supported
  return {
    issuer: metadata.issuer,
    authorizationEndpoint: authorization,
    tokenEndpoint: token,
    issParameterSupported: metadata.authorization_response_iss_parameter_supported === true,
    ...(typeof pushed === 'string' ? { pushedAuthorizationRequestEndpoint: pushed } : {}),
    ...(revocation === undefined ? {} : { revocationEndpoint: revocation }),
    ...(metadata.multiple_personas_supported === true ? { multiplePersonasSupported: true } : {}),
    ...(metadata.shared_with_me_supported === true ? { sharedWithMeSupported: true } : {}),
    ...(metadata.share_recipients_supported === true ? { shareRecipientsSupported: true } : {}),
    ...(Array.isArray(types) ? { authorizationDetailsTypes: types.filter(text) } : {}),
  }
}

/**
 * The revocation endpoint, only when it is an address on the issuer's own origin: `disconnect()` sends it a refresh
 * token, which must never go anywhere else. Anything else is left out, and a disconnect then revokes nothing.
 */
function revocationEndpoint(value: unknown, issuer: string): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return requireUrl(value, 'revocation endpoint').origin === new URL(issuer).origin ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Asks the server to revoke a token (RFC 7009 section 2.1), best effort: no cookies, no redirect, `keepalive` so a page
 * that closes right after still sends it. Any answer or failure resolves; the outcome changes nothing here.
 */
async function revokeToken(options: { endpoint: string, clientId: string, token: string, hint: 'refresh_token' | 'access_token', fetch?: typeof fetch, timeoutMs?: number }): Promise<void> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  try {
    await doFetch(options.endpoint, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      keepalive: true,
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: options.token, token_type_hint: options.hint, client_id: options.clientId }),
    })
  } catch {
    // Offline or refused: the session is signed out here either way.
  }
}

/** What an app asks about beside its kinds of data goes on the entries of `access`, so without `access` it would be lost. */
function needsAccess(options: SessionOptions): void {
  if (options.access !== undefined) {
    return
  }
  if (options.whileAway === true) {
    throw new TypeError('whileAway needs access: say what the app asks for')
  }
  for (const name of ['sharedWithMe', 'shareRecipients'] as const) {
    if (options[name] === true) {
      throw new TypeError(`${name} needs access: name the kinds of data the app uses`)
    }
  }
}

const PERSONA_DATA = 'https://hypersona.org/ns/rar#persona-data'
/** The name the type had before. A server that does not list the new one reads only this. */
const EARLIER_PERSONA_DATA = 'https://hypersona.app/ns/rar#persona-data'

/**
 * Pushes the request (RFC 9126) with what the app asks for, and returns the address to send the
 * person to: the authorization endpoint with the client id and the `request_uri` only.
 */
async function pushRequest(doFetch: typeof fetch, issuer: IssuerMetadata, request: AuthorizationRequest, access: AccessRequest | AccessRequest[], timeoutMs: number, { assignee, multiplePersonas, sharedWithMe, shareRecipients }: { assignee?: string, multiplePersonas: boolean, sharedWithMe: boolean, shareRecipients: boolean }): Promise<string> {
  const endpoint = issuer.pushedAuthorizationRequestEndpoint
  if (endpoint === undefined) {
    throw discoveryFailed('The issuer names no pushed authorization request endpoint')
  }
  if (new URL(endpoint).origin !== new URL(issuer.issuer).origin) {
    throw discoveryFailed('The pushed authorization request endpoint is not on the issuer')
  }
  const body = new URLSearchParams(new URL(request.href).search)
  const asked = Array.isArray(access) ? access : [access]
  if (asked.length === 0) {
    throw new TypeError('access names no kinds of data: leave it out to ask for none')
  }
  // The consent page shows one purpose for the whole request, and the server refuses two different ones.
  if (new Set(asked.map(item => item.purpose).filter(p => p !== undefined)).size > 1) {
    throw new TypeError('access gives more than one purpose: give the purpose on one entry, or the same purpose on each')
  }
  const type = issuer.authorizationDetailsTypes?.includes(PERSONA_DATA) === true ? PERSONA_DATA : EARLIER_PERSONA_DATA
  const details = asked.map(item => ({
    type,
    datatypes: item.datatypes,
    actions: item.actions,
    ...(item.purpose === undefined ? {} : { purpose: item.purpose }),
    ...(multiplePersonas ? { multiple_personas: true } : {}),
    ...(sharedWithMe ? { shared_with_me: true } : {}),
    ...(shareRecipients ? { share_recipients: true } : {}),
  }))
  // The same entries again for the app itself: the server takes one answer for all of it, so they ask the same. The
  // purpose is said once, because the server limits how long the request may be, and so are the fields about the app.
  const forItself = assignee === undefined ? [] : details.map(({ type, datatypes, actions }) => ({ type, datatypes, actions, assignee }))
  body.set('authorization_details', JSON.stringify([...details, ...forItself]))
  let response: Response
  try {
    response = await doFetch(endpoint, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    })
  } catch {
    throw new OAuthError('server_error', 'The pushed authorization request endpoint could not be reached')
  }
  const payload = await readJson(response)
  if (!response.ok) {
    throw refusal('The server refused the pushed authorization request', response.status, payload, body)
  }
  const requestUri = payload?.request_uri
  if (typeof requestUri !== 'string' || requestUri === '' || requestUri.length > 512) {
    throw new OAuthError('server_error', 'The pushed authorization request answer names no request_uri')
  }
  const url = new URL(issuer.authorizationEndpoint)
  url.searchParams.set('client_id', request.clientId)
  url.searchParams.set('request_uri', requestUri)
  return url.toString()
}

async function getJson(doFetch: typeof fetch, url: string, what: string, timeoutMs: number): Promise<Record<string, unknown>> {
  requireUrl(url, what)
  let response: Response
  try {
    response = await doFetch(url, {
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json' },
    })
  } catch {
    throw discoveryFailed(`The ${what} could not be fetched`)
  }
  const payload = response.ok ? await readJson(response) : undefined
  if (payload === undefined) {
    throw discoveryFailed(`The ${what} is not available (HTTP ${response.status})`)
  }
  return payload
}

async function readJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = await response.json()
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** The error for an answer that refused `sent`: the server's safe code, the status, and its sentence when it gave one. */
function refusal(what: string, status: number, payload: Record<string, unknown> | undefined, sent: URLSearchParams): OAuthError {
  const code = safeErrorCode(payload?.error)
  const description = safeDescription(payload?.error_description, sent)
  const message = `${what} (${code}, HTTP ${status})`
  return new OAuthError(code, description === undefined ? message : `${message}: ${description}`, status, description)
}

/** Parameters whose value must not come back in an error, which apps log: secrets, and what names a person. */
const PRIVATE_PARAMETERS = ['code', 'code_verifier', 'state', 'nonce', 'refresh_token', 'subject_token', 'login_hint']
/** The longest sentence of the server an error holds, in characters. */
const DESCRIPTION_LENGTH = 300

/**
 * The server's `error_description` on one line, without control or invisible formatting characters, and cut to a fixed
 * length. Left out whole when it repeats a private value of the request, in capitals or not: that is looked for before
 * the text is cut, so no half of one stays.
 */
function safeDescription(value: unknown, sent: URLSearchParams): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value.replaceAll(/\p{Cf}/gu, '').replaceAll(/[\p{Cc}\s]+/gu, ' ').trim()
  if (line === '') return undefined
  const said = value.toLowerCase()
  const unbroken = said.replaceAll(/[\p{Cf}\p{Cc}\s]+/gu, '')
  const secrets = PRIVATE_PARAMETERS.flatMap(name => sent.getAll(name)).filter(secret => secret !== '').map(secret => secret.toLowerCase())
  const repeats = secrets.some(secret => said.includes(secret) || unbroken.includes(secret))
  if (repeats) return undefined
  const characters = [...line]
  return characters.length <= DESCRIPTION_LENGTH ? line : `${characters.slice(0, DESCRIPTION_LENGTH - 1).join('')}…`
}

function wellKnownFor(resource: URL): string {
  const path = resource.pathname === '/' ? '' : trimSlash(resource.pathname)
  return `${resource.origin}${PRM_WELL_KNOWN}${path}`
}

function sameResource(declared: string, requested: string): boolean {
  return trimSlash(declared) === trimSlash(requested)
}

function trimSlash(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') end--
  return value.slice(0, end)
}

function discoveryFailed(message: string): OAuthError {
  return new OAuthError('discovery_failed', message)
}

/** https, or http on loopback and the reserved `.test` names used by fixtures. */
function requireUrl(value: string, what: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new OAuthError('invalid_request', `The ${what} is not an absolute URL`)
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname.endsWith('.test')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new OAuthError('invalid_request', `The ${what} must use https`)
  }
  return url
}

function scopeHas(value: string | undefined, name: string): boolean {
  if (value === undefined) return false
  return value.split(' ').includes(name)
}

function decodeBase64Url(value: string): string {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = Uint8Array.from(binary, char => char.codePointAt(0) ?? 0)
  return new TextDecoder().decode(bytes)
}

/** An address read from a server's answer: a bad one is a failed discovery, not a bad request by the app. */
function found(value: string, what: string): URL {
  try {
    return requireUrl(value, what)
  } catch {
    throw discoveryFailed(`The ${what} is not an https address`)
  }
}

/**
 * `sub` and the persona's name of an ID token that, when `issuer` is given, must be from that issuer and for this
 * client. The name is the persona name claim when the token has one, even one that cannot be shown: `name` then
 * names whoever `sub` is, which need not be the persona. A token without the claim gives its `name`, unless `sub`
 * names a person: the server leaves the claim out for a persona without a name, and `name` is then the person's. A
 * name that is not a short non-empty string is left out.
 */
function idTokenPersona(idToken: string, issuer: string | undefined, clientId: string): { subject: string, name?: string } {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(decodeBase64Url(idToken.split('.')[1] ?? '')) as Record<string, unknown>
  } catch {
    throw new OAuthError('invalid_token_response', 'The ID token names no subject')
  }
  if (issuer !== undefined) {
    const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    if (typeof payload.iss !== 'string' || trimSlash(payload.iss) !== trimSlash(issuer) || !audience.includes(clientId)) {
      throw new OAuthError('invalid_token_response', 'The ID token is not from this issuer for this client')
    }
  }
  if (typeof payload.sub !== 'string' || payload.sub === '') {
    throw new OAuthError('invalid_token_response', 'The ID token names no subject')
  }
  // Without the claim, `name` is the persona's only when the subject is the persona: a person's `name` is their own.
  const fallback = PERSON_SUBJECT.test(payload.sub) ? undefined : payload.name
  const claim = [PERSONA_NAME_CLAIM, EARLIER_PERSONA_NAME_CLAIM].find(one => one in payload)
  const given = claim === undefined ? fallback : payload[claim]
  const name = shortName(given)
  return { subject: payload.sub, ...(name === undefined ? {} : { name }) }
}

/** A name that is short text, trimmed. Anything else is no name. */
function shortName(value: unknown): string | undefined {
  const name = typeof value === 'string' ? value.trim() : ''
  return name === '' || name.length > MAX_NAME_LENGTH ? undefined : name
}

/** Reads a kept session record, taking only fields of the expected type. Anything else is dropped. */
function keptRecord(raw: unknown): Kept {
  const record = object(raw)
  const kept: Kept = {}
  const issuer = keptIssuer(object(record.issuer))
  if (issuer !== undefined) {
    kept.issuer = issuer
    const pending = keptPending(object(record.pending))
    if (pending !== undefined) kept.pending = pending
  }
  const current = keptToken(object(record.current))
  if (current !== undefined) {
    kept.current = current
    const found = keptConnection(record.found)
    if (found !== undefined) kept.found = found
  }
  const personas = keptList(record.personas).map(keptConnection).filter(persona => persona !== undefined)
  if (personas.length > 0) kept.personas = personas
  const waiting = keptWaiting(object(record.waiting))
  if (waiting !== undefined) kept.waiting = waiting
  if (hintable(record.persona)) {
    kept.persona = record.persona
    if (hintable(record.storage)) kept.storage = record.storage
  }
  return kept
}

/** Whether the server takes the value as a `login_hint`. */
function hintable(value: unknown): value is string {
  return text(value) && value.length <= MAX_LOGIN_HINT_LENGTH && !/\s/u.test(value)
}

function keptList(value: unknown): unknown[] {
  return Array.isArray(value) ? value as unknown[] : []
}

function keptConnection(value: unknown): Connection | undefined {
  const { subject, storage, name } = object(value)
  if (!text(subject) || !text(storage)) return undefined
  return { subject, storage, ...(text(name) ? { name } : {}) }
}

function keptWaiting({ from, subject, until, personas }: Record<string, unknown>): Waiting | undefined {
  const others = keptList(personas).map(object).flatMap(({ storage, name, sentAt, repeated }): WaitingPersona[] => text(storage)
    ? [{ storage, ...(text(name) ? { name } : {}), ...(typeof sentAt === 'number' ? { sentAt } : {}), ...(repeated === true ? { repeated } : {}) }]
    : [])
  if (!text(from) || !text(subject) || typeof until !== 'number' || others.length === 0) return undefined
  return { from, subject, until, personas: others }
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function keptIssuer(issuer: Record<string, unknown>): IssuerMetadata | undefined {
  if (!text(issuer.issuer) || !text(issuer.authorizationEndpoint) || !text(issuer.tokenEndpoint)) return undefined
  const revocation = revocationEndpoint(issuer.revocationEndpoint, issuer.issuer)
  return {
    issuer: issuer.issuer,
    authorizationEndpoint: issuer.authorizationEndpoint,
    tokenEndpoint: issuer.tokenEndpoint,
    issParameterSupported: issuer.issParameterSupported === true,
    ...(revocation === undefined ? {} : { revocationEndpoint: revocation }),
  }
}

function keptPending(pending: Record<string, unknown>): Kept['pending'] {
  const material = object(pending.material)
  if (!text(material.codeVerifier) || !text(material.codeChallenge) || !text(material.state)) return undefined
  return {
    material: { codeVerifier: material.codeVerifier, codeChallenge: material.codeChallenge, state: material.state },
    ...(text(pending.nonce) ? { nonce: pending.nonce } : {}),
  }
}

function keptToken(current: Record<string, unknown>): Token | undefined {
  if (!text(current.accessToken) || current.tokenType !== 'Bearer') return undefined
  return {
    accessToken: current.accessToken,
    tokenType: 'Bearer',
    ...(typeof current.expiresAt === 'number' ? { expiresAt: current.expiresAt } : {}),
    ...(text(current.subject) ? { subject: current.subject } : {}),
    ...(text(current.name) ? { name: current.name } : {}),
    ...(text(current.refreshToken) ? { refreshToken: current.refreshToken } : {}),
  }
}

/**
 * Whether a kept issuer record is the configured issuer with its token endpoint on the same origin.
 * The verifier of a pending request goes to that endpoint, so a record that says otherwise is not used.
 */
function keptIssuerFits(kept: IssuerMetadata, configured: string): boolean {
  try {
    return trimSlash(kept.issuer) === trimSlash(configured) && new URL(kept.tokenEndpoint).origin === new URL(configured).origin
  } catch {
    return false
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

function base64Url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCodePoint(byte)).join('')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function safeErrorCode(value: unknown): string {
  return typeof value === 'string' && OAUTH_ERROR_CODE.test(value) ? value : 'server_error'
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  let difference = left.length ^ right.length
  for (let i = 0; i < left.length; i++) {
    difference |= left[i]! ^ (right[i % Math.max(right.length, 1)] ?? 0)
  }
  return difference === 0
}
