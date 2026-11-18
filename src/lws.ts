const CONTAINER_TYPE = 'https://www.w3.org/ns/lws#Container'
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
const QUERY_TYPE = 'application/lws-query+json'

export interface ServerViolation {
  path?: string
  kind?: string
  message: string
  value?: string
}

/**
 * The refusals a client can act on, the same on storage, MCP and OAuth. `consent_required` and `insufficient_scope`
 * mean the person has to allow something in Hypersona; `invalid_token` means connect again.
 */
export type DenialCode = 'consent_required' | 'insufficient_scope' | 'invalid_token' | 'invalid_client' | 'login_required' | 'invalid_target'

const DENIAL_CODES: ReadonlySet<string> = new Set<DenialCode>(['consent_required', 'insufficient_scope', 'invalid_token', 'invalid_client', 'login_required', 'invalid_target'])

export interface Problem {
  status: number
  title?: string
  /** For a denial, the server's sentence for the person. Show it as it is. */
  detail?: string
  /** The denial code, from the problem body or the `WWW-Authenticate` challenge. */
  code?: DenialCode
  violations?: ServerViolation[]
}

export class LwsError extends Error {
  readonly problem: Problem

  constructor(problem: Problem) {
    super(problem.detail ?? problem.title ?? `HTTP ${problem.status}`)
    this.name = 'LwsError'
    this.problem = problem
  }

  get status(): number {
    return this.problem.status
  }

  /**
   * The denial code, when the server named one. A cross-origin page cannot read `WWW-Authenticate`, so there a 404
   * with a code reads as a plain 404: treat it as "not there, or not yours to see".
   */
  get code(): DenialCode | undefined {
    return this.problem.code
  }
}

export interface Member {
  id: string
  type: string[]
  format?: string
  modified: string
}

export interface ListingPage {
  url: string
  etag: string
  items: Member[]
  query?: string
}

export interface Storage {
  root: string
  search?: string
}

export interface Fetched {
  text: string
  mediaType: string
  etag: string
}

type Fetch = typeof fetch

export interface CreateOptions {
  /**
   * Sent as `Idempotency-Key`, 1 to 255 visible ASCII characters, a new one for each resource meant. The server keeps
   * it for a day.
   */
  idempotencyKey?: string
}

/** `Idempotency-Key` is a Structured Field string (IETF HTTPAPI draft), so the key goes in quotes. */
function idempotent(headers: Headers, key: string | undefined): void {
  if (key === undefined) return
  if (!/^[\x21-\x7e]{1,255}$/u.test(key)) {
    throw new RangeError('An idempotency key holds 1 to 255 visible ASCII characters')
  }
  const escaped = key.replace(/["\\]/gu, match => '\\' + match)
  headers.set('Idempotency-Key', `"${escaped}"`)
}

export class Lws {
  private readonly fetch: Fetch

  constructor(fetchImpl: Fetch = (...args) => fetch(...args)) {
    this.fetch = fetchImpl
  }

  async storage(base: string, persona: string): Promise<Storage> {
    const response = await this.request(`${base}/p/${encodeURIComponent(persona)}/storage`)
    const description = await response.json() as { service?: { type?: unknown, '@type'?: unknown, serviceEndpoint?: unknown }[] }
    const endpoint = (type: string) => serviceEndpoint(description.service?.find(service => serviceType(service) === type))
    const root = endpoint('StorageRoot')
    if (!root) {
      throw new LwsError({ status: response.status, detail: 'The storage description names no StorageRoot' })
    }
    return { root, search: endpoint('TypeSearchService') }
  }

  async list(container: string): Promise<ListingPage[]> {
    const pages: ListingPage[] = []
    let url: string | undefined = container
    while (url) {
      const response: Response = await this.request(url, { headers: { Accept: 'application/lws+json' } })
      const body = await response.json() as { items?: unknown[] }
      pages.push({ url, etag: response.headers.get('ETag') ?? '', items: members(body.items) })
      url = links(response.headers, 'next')[0]
    }
    return pages
  }

  /**
   * Runs a type search and follows its pages. The groups under a key are ANDed; a group given as an array matches a
   * resource that has any of its terms, so `{ conformsTo: [[a, b]] }` finds what conforms to `a` or to `b`.
   */
  async search(endpoint: string, filter: Record<string, (string | string[])[]>): Promise<ListingPage[]> {
    const query = JSON.stringify(filter)
    const pages: ListingPage[] = []
    let url: string | undefined = endpoint
    while (url) {
      const response: Response = await this.request(url, searchInit(query))
      const body = await response.json() as { items?: unknown[] }
      pages.push({ url, etag: response.headers.get('ETag') ?? '', items: members(body.items), query })
      url = links(response.headers, 'next')[0]
    }
    return pages
  }

  async changed(page: ListingPage): Promise<boolean> {
    const init = page.query === undefined ? { headers: {} } : searchInit(page.query)
    const response = await this.request(page.url, {
      ...init,
      headers: { 'Accept': 'application/lws+json', ...init.headers, 'If-None-Match': page.etag },
    }, [304])
    return response.status !== 304
  }

  async read(iri: string): Promise<Fetched> {
    return fetched(await this.request(iri))
  }

  async readIfChanged(iri: string, etag: string): Promise<Fetched | 'unchanged'> {
    const response = await this.request(iri, { headers: { 'If-None-Match': etag } }, [304])
    return response.status === 304 ? 'unchanged' : fetched(response)
  }

  async describedBy(iri: string): Promise<string> {
    const response = await this.request(iri, { method: 'HEAD' })
    const metadata = links(response.headers, 'describedby')[0]
    if (!metadata) {
      throw new LwsError({ status: response.status, detail: `${iri} links no describedby metadata` })
    }
    return metadata
  }

  /**
   * Creates a container in `parent`. With `idempotencyKey`, sending the same create again (after a lost answer) gives
   * the container the first one made, not a second one.
   */
  async createContainer(parent: string, options: CreateOptions = {}): Promise<string> {
    const headers = new Headers({ Link: `<${CONTAINER_TYPE}>; rel="type"` })
    idempotent(headers, options.idempotencyKey)
    const response = await this.request(parent, { method: 'POST', headers })
    return location(response)
  }

  /**
   * Stores `body` in `container`. With `idempotencyKey`, sending the same create again (after a lost answer) gives the
   * resource the first one stored, not a second one.
   */
  async create(container: string, body: string, contentType: string, conformsTo: string[] = [], options: CreateOptions = {}): Promise<{ iri: string, etag: string }> {
    const headers = new Headers({ 'Content-Type': contentType })
    conformsTo.forEach(shape => headers.append('Link', `<${shape}>; rel="${CONFORMS_TO}"`))
    idempotent(headers, options.idempotencyKey)
    const response = await this.request(container, { method: 'POST', headers, body })
    return { iri: location(response), etag: response.headers.get('ETag') ?? '' }
  }

  async replace(iri: string, body: string, contentType: string, ifMatch: string): Promise<string> {
    const response = await this.request(iri, { method: 'PUT', headers: { 'Content-Type': contentType, 'If-Match': ifMatch }, body })
    return response.headers.get('ETag') ?? ''
  }

  async remove(iri: string, ifMatch: string): Promise<void> {
    await this.request(iri, { method: 'DELETE', headers: { 'If-Match': ifMatch } })
  }

  private async request(url: string, init: RequestInit = {}, accepted: number[] = []): Promise<Response> {
    const response = await this.fetch(url, { cache: 'no-store', credentials: 'omit', ...init })
    if (!response.ok && !accepted.includes(response.status)) {
      throw new LwsError(await problem(response))
    }
    return response
  }
}

function serviceType(service: { type?: unknown, '@type'?: unknown } | undefined): string | undefined {
  const named = service?.type ?? service?.['@type']
  return typeof named === 'string' && named.length > 0 ? named : undefined
}

function serviceEndpoint(service: { serviceEndpoint?: unknown } | undefined): string | undefined {
  const endpoint = service?.serviceEndpoint
  return typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : undefined
}

/** A search goes as POST: some hosting front ends refuse the QUERY method, and the server answers both alike. */
function searchInit(query: string): RequestInit & { headers: Record<string, string> } {
  return { method: 'POST', headers: { 'Accept': 'application/lws+json', 'Content-Type': QUERY_TYPE }, body: query }
}

async function problem(response: Response): Promise<Problem> {
  const fallback: Problem = { status: response.status, title: response.statusText, ...challenged(response.headers.get('WWW-Authenticate')) }
  if (!(response.headers.get('Content-Type') ?? '').includes('json')) {
    return fallback
  }
  try {
    const { code: named, ...body } = await response.json() as Omit<Partial<Problem>, 'code'> & { code?: unknown }
    const code = denialCode(named) ?? fallback.code
    return { ...fallback, ...body, status: response.status, ...(code === undefined ? {} : { code }) }
  }
  catch {
    return fallback
  }
}

function denialCode(value: unknown): DenialCode | undefined {
  return typeof value === 'string' && DENIAL_CODES.has(value) ? value as DenialCode : undefined
}

/** `error` and `error_description` of a Bearer challenge (RFC 6750 section 3). Unknown codes are left out. */
function challenged(header: string | null): Pick<Problem, 'code' | 'detail'> {
  if (header === null) return {}
  const param = (name: string): string | undefined => {
    const match = new RegExp(String.raw`(?:^|[\s,])${name}="((?:[^"\\]|\\.)*)"`, 'u').exec(header)
    return match?.[1]?.replace(/\\(.)/gu, '$1')
  }
  const code = denialCode(param('error'))
  if (code === undefined) return {}
  const detail = param('error_description')
  return { code, ...(detail === undefined ? {} : { detail }) }
}

async function fetched(response: Response): Promise<Fetched> {
  return { text: await response.text(), mediaType: response.headers.get('Content-Type') ?? '', etag: response.headers.get('ETag') ?? '' }
}

function location(response: Response): string {
  const value = response.headers.get('Location')
  if (!value) {
    throw new LwsError({ status: response.status, detail: 'The server created a resource without a Location' })
  }
  return new URL(value, response.url || undefined).toString()
}

export function members(items: unknown[] | undefined): Member[] {
  return (items ?? []).flatMap(item => {
    const member = listingMember(item)
    return member ? [member] : []
  })
}

export function listingMember(raw: unknown): Member | null {
  if (raw === null || typeof raw !== 'object') {
    return null
  }
  const record = raw as Record<string, unknown>
  const id = text(record.id ?? record['@id'])
  if (!id) {
    return null
  }
  const format = text(record.format)
  return {
    id,
    type: types(record.type ?? record['@type']),
    modified: text(record.modified) ?? '',
    ...(format ? { format } : {}),
  }
}

function types(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(item => {
      const type = text(item)
      return type ? [type] : []
    })
  }
  const type = text(value)
  return type ? [type] : []
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function links(headers: Headers, rel: string): string[] {
  const header = headers.get('Link')
  if (!header) {
    return []
  }
  return [...header.matchAll(/<([^>]*)>\s*((?:;\s*[^;,]+)*)/g)]
    .filter(([, , params]) => /;\s*rel="?([^";]+)"?/i.exec(params ?? '')?.[1]?.split(/\s+/).includes(rel))
    .map(([, target]) => target!)
}
