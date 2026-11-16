const PKCE_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/u
const AS_WELL_KNOWN = ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration'] as const
const PRM_WELL_KNOWN = '/.well-known/oauth-protected-resource'
const MAX_NAME_LENGTH = 200
const DEFAULT_TIMEOUT_MS = 10_000
const OAUTH_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/u
/** Type of the service in a persona's identifier document that names the persona's storage. */
const STORAGE_SERVICE = 'https://www.w3.org/ns/lws#Storage'

export type OAuthErrorCode =
  | 'discovery_failed'
  | 'invalid_request'
  | 'state_mismatch'
  | 'no_pending_authorization'
  | 'invalid_token_response'
  | 'server_error'
  | string

/**
 * An OAuth failure. `code` is the server's `error` value for token endpoint and authorization
 * callback errors (for example `invalid_grant`), or one of this SDK's own codes. Messages never
 * contain authorization codes, PKCE verifiers, state values or tokens.
 */
export class OAuthError extends Error {
  readonly code: OAuthErrorCode
  readonly status?: number

  constructor(code: OAuthErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'OAuthError'
    this.code = code
    this.status = status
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
}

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
  /** `sub` of the ID token, the address of the persona's identifier document. Present after an `openid` request. */
  subject?: string
  /** `name` of the ID token, the persona's name, when the server gave one. Text to show, not an identifier. */
  name?: string
}

/** What a session that named no resource learns after sign-in. */
export interface Connection {
  /** The persona's identifier, the ID token's `sub`. */
  subject: string
  /** The persona's storage, from the `lws#Storage` service of the identifier document. */
  storage: string
  /** The persona's name, from the ID token's `name`, when the server gave one. Text to show, not an identifier. */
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
  }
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
  let response: Response
  try {
    response = await doFetch(options.tokenEndpoint, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    })
  } catch {
    throw new OAuthError('server_error', 'The token endpoint could not be reached')
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const code = safeErrorCode(payload?.error)
    throw new OAuthError(code, `The token endpoint refused the request (${code}, HTTP ${response.status})`, response.status)
  }
  const type = typeof payload?.token_type === 'string' ? payload.token_type : ''
  if (typeof payload?.access_token !== 'string' || payload.access_token === '' || type.toLowerCase() !== 'bearer') {
    throw new OAuthError('invalid_token_response', 'The token response has no Bearer access token')
  }
  let subject: string | undefined
  let name: string | undefined
  if (options.nonce !== undefined) {
    if (typeof payload.id_token !== 'string') {
      throw new OAuthError('invalid_token_response', 'The token response has no ID token nonce to check')
    }
    verifyOpenIdNonce(payload.id_token, options.nonce)
    ;({ subject, name } = idTokenPersona(payload.id_token, options.issuer, options.clientId))
  }
  const expiresIn = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : undefined
  return {
    accessToken: payload.access_token,
    tokenType: 'Bearer',
    expiresAt: expiresIn === undefined ? undefined : now() + expiresIn * 1000,
    ...(subject === undefined ? {} : { subject }),
    ...(name === undefined ? {} : { name }),
  }
}

/**
 * Finds a persona's storage from its identifier (the ID token's `sub`): fetches the identifier
 * document and takes the `serviceEndpoint` of its `lws#Storage` service. The identifier and the
 * storage must both be on the issuer's origin, so a token is never pointed at another party. Sends
 * no credentials. Any failure is a `discovery_failed` OAuthError.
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
}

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
}

/**
 * One OAuth connection: discover, start (code + PKCE), complete (state check + token exchange),
 * hold the token in memory. Nothing is persisted or logged; the token is only reachable through
 * `token()`, which the bearer wrapper reads.
 */
export class OAuthSession implements TokenSource {
  private readonly options: SessionOptions
  private issuer?: IssuerMetadata
  private pending?: { material: PkceMaterial, nonce?: string }
  private current?: Token
  private found?: Connection

  constructor(options: SessionOptions) {
    this.options = options
  }

  async start(resourceMetadata?: string): Promise<AuthorizationRequest> {
    const { options } = this
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
    requireUrl(options.issuer, 'issuer')
    this.issuer = options.resource === undefined
      ? await issuerMetadata(doFetch, options.issuer, timeoutMs)
      : (await discover({ resource: options.resource, resourceMetadata, issuer: options.issuer, fetch: options.fetch, timeoutMs: options.timeoutMs })).issuer
    const material = await createAuthorizationMaterial()
    const nonce = options.resource === undefined ? base64Url(randomBytes(16)) : undefined
    this.pending = { material, nonce }
    return buildAuthorizationRequest(
      {
        authorizationEndpoint: this.issuer.authorizationEndpoint,
        issuer: this.issuer.issuer,
        clientId: options.clientId,
        redirectUri: options.redirectUri,
        resource: options.resource,
        ...(nonce === undefined ? {} : { scope: 'openid', nonce }),
      },
      material,
    )
  }

  async complete(callbackUrl: string): Promise<void> {
    const { pending, issuer, options } = this
    if (pending === undefined || issuer === undefined) {
      throw new OAuthError('no_pending_authorization', 'No authorization is in progress')
    }
    // A state is single use: it is spent once the callback proves it, whatever follows.
    const code = parseCallback(callbackUrl, pending.material.state, {
      issuer: issuer.issuer,
      issuerRequired: issuer.issParameterSupported,
      onVerified: () => { this.pending = undefined },
    })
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
    if (options.resource === undefined) {
      // The token is held only once the storage it is for is known.
      const found = await findStorage(token.subject ?? '', { issuer: issuer.issuer, fetch: options.fetch, timeoutMs: options.timeoutMs })
      this.found = token.name === undefined ? found : { ...found, name: token.name }
    }
    this.current = token
  }

  /** The persona and storage the person connected, for a session that named no resource. */
  connection(): Connection | undefined {
    return this.token() === undefined ? undefined : this.found
  }

  token(): string | undefined {
    const current = this.current
    if (current === undefined) return undefined
    if (current.expiresAt !== undefined && current.expiresAt <= (this.options.now ?? Date.now)()) {
      this.current = undefined
      return undefined
    }
    return current.accessToken
  }

  disconnect(): void {
    this.current = undefined
    this.pending = undefined
    this.found = undefined
  }
}

/**
 * Wraps `fetch` so that requests to `origin` carry the source's Hypersona token as a Bearer
 * credential. Any `Authorization` header the caller supplied is removed first, on every origin,
 * so a token from another party (for example an upstream Google token) is never forwarded.
 * Requests to other origins get no credential at all.
 */
export function bearerFetch(source: TokenSource, origin: string, inner: typeof fetch = (...args) => fetch(...args)): typeof fetch {
  const target = new URL(origin).origin
  return (input, init) => {
    const wrapped = input instanceof Request
    const url = wrapped ? input.url : String(input)
    const headers = new Headers(init?.headers ?? (wrapped ? input.headers : undefined))
    headers.delete('Authorization')
    const token = source.token()
    if (token !== undefined && new URL(url).origin === target) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    return wrapped ? inner(new Request(input, { ...init, headers })) : inner(url, { ...init, headers })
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
  return {
    issuer: metadata.issuer,
    authorizationEndpoint: authorization,
    tokenEndpoint: token,
    issParameterSupported: metadata.authorization_response_iss_parameter_supported === true,
  }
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
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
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
 * `sub` and `name` of an ID token that, when `issuer` is given, must be from that issuer and for
 * this client. A `name` that is not a short non-empty string is left out.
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
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  return { subject: payload.sub, ...(name === '' || name.length > MAX_NAME_LENGTH ? {} : { name }) }
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

function base64Url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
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
