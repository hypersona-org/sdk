const CONTAINER_TYPE = 'https://www.w3.org/ns/lws#Container'
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
const QUERY_TYPE = 'application/lws-query+json'

/** The LWS profile (LWS core, "LWS Media Type"), the `profile` parameter of the container and notification media type. */
const LWS_PROFILE = 'https://www.w3.org/ns/lws/v1'
/** Container listings, notifications and subscriptions: JSON-LD in the LWS profile. */
const LWS_JSON = `application/ld+json; profile="${LWS_PROFILE}"`
/** The storage description: a controlled identifier document. */
const LWS_CID = 'application/cid'
/**
 * Asks for the LWS profile first, and still takes `application/lws+json`, the media type of the drafts before 23 Nov
 * 2026, from a server that has not moved yet.
 */
const ACCEPT_LWS = `${LWS_JSON}, application/lws+json;q=0.9`
const ACCEPT_CID = `${LWS_CID}, application/lws+cid;q=0.9, application/ld+json;q=0.8, application/json;q=0.7`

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
  /** The notification service, when it offers `EventStreamSubscription`. */
  notifications?: string
}

/** An `EventStreamSubscription`: its address, the topics it covers, and when the server removes it. */
export interface Subscription {
  url: string
  topic: string[]
  expires?: string
}

/** One event of a stream: an LWS notification. */
export interface StorageNotification {
  /** The activity id. The same event can come twice; this is the key to tell. */
  id: string
  /** `Create`, `Update` or `Delete`. */
  type: string[]
  /** The resource that was created, changed or deleted. */
  object: string
  /** The container a create went into, or a delete left. */
  container?: string
  published?: string
}

export interface ListenOptions {
  signal?: AbortSignal
  /** Called once the server has accepted the stream, before any event. */
  onOpen?: () => void
}

const EVENT_STREAM = 'EventStreamSubscription'

export interface Fetched {
  text: string
  mediaType: string
  etag: string
  /** The resource's metadata, from its `Link: rel="describedby"` header, when it names one. */
  describedBy?: string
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
    const response = await this.request(`${base}/p/${encodeURIComponent(persona)}/storage`, { headers: { Accept: ACCEPT_CID } })
    const description = await response.json() as { service?: Service[] }
    const service = (type: string) => description.service?.find(listed => serviceType(listed) === type)
    const root = serviceEndpoint(service('StorageRoot'))
    if (!root) {
      throw new LwsError({ status: response.status, detail: 'The storage description names no StorageRoot' })
    }
    const notifying = service('NotificationService')
    const streams = types(notifying?.subscriptionType).some(type => type === EVENT_STREAM || type.endsWith(`#${EVENT_STREAM}`))
    const notifications = streams ? serviceEndpoint(notifying) : undefined
    return { root, search: serviceEndpoint(service('TypeSearchService')), ...(notifications ? { notifications } : {}) }
  }

  /** Subscribes to what happens in `topic`: containers cover everything below them. Read the events with `listen`. */
  async subscribe(endpoint: string, topic: string[], options: { expires?: string } = {}): Promise<Subscription> {
    const response = await this.request(endpoint, {
      method: 'POST',
      headers: { 'Accept': ACCEPT_LWS, 'Content-Type': LWS_JSON },
      body: JSON.stringify({ type: EVENT_STREAM, topic, ...(options.expires === undefined ? {} : { expires: options.expires }) }),
    })
    const body = await response.json().catch(() => ({})) as { subscription?: unknown, topic?: unknown, expires?: unknown }
    const url = text(body.subscription) ?? location(response)
    const expires = text(body.expires)
    return { url, topic: types(body.topic ?? topic), ...(expires ? { expires } : {}) }
  }

  /**
   * The event stream subscriptions this client holds at the notification service, made on any device, with when each
   * ends. A subscription removed while this reads is left out.
   */
  async subscriptions(endpoint: string): Promise<Subscription[]> {
    const response = await this.request(endpoint, { headers: { Accept: ACCEPT_LWS } })
    const body = await response.json().catch(() => ({})) as { items?: unknown }
    const listed = (Array.isArray(body.items) ? body.items : []).flatMap((item) => {
      const { id, type } = (item ?? {}) as { id?: unknown, type?: unknown }
      const url = text(id)
      return url !== undefined && types(type).some(named => named === EVENT_STREAM || named.endsWith(`#${EVENT_STREAM}`)) ? [url] : []
    })
    const read = await Promise.all(listed.map(async (url): Promise<Subscription[]> => {
      const one = await this.request(url, { headers: { Accept: ACCEPT_LWS } }, [404])
      if (one.status === 404) return []
      const held = await one.json().catch(() => ({})) as { topic?: unknown, expires?: unknown }
      const expires = text(held.expires)
      return [{ url, topic: types(held.topic), ...(expires ? { expires } : {}) }]
    }))
    return read.flat()
  }

  /** Removes a subscription and ends its open streams. */
  async unsubscribe(subscription: string): Promise<void> {
    await this.request(subscription, { method: 'DELETE' }, [404])
  }

  /**
   * Reads a subscription's events as they happen. Resolves when the server ends the stream (it does after an hour) or
   * `signal` aborts it, and rejects with `LwsError` when the server refuses it. Nothing missed while no stream was open
   * is sent again: read what you hold again after opening.
   */
  async listen(subscription: string, onEvent: (event: StorageNotification) => void, options: ListenOptions = {}): Promise<void> {
    let response: Response
    try {
      response = await this.request(subscription, { headers: { Accept: 'text/event-stream' }, ...(options.signal ? { signal: options.signal } : {}) })
    }
    catch (error) {
      if (options.signal?.aborted) return
      throw error
    }
    if (!response.body) return
    options.onOpen?.()
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    const events = new EventStreamParser(data => {
      const event = notification(data)
      if (event) onEvent(event)
    })
    const stop = () => void reader.cancel().catch(() => undefined)
    options.signal?.addEventListener('abort', stop)
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        events.push(value)
      }
    }
    catch (error) {
      if (options.signal?.aborted) return
      throw error
    }
    finally {
      options.signal?.removeEventListener('abort', stop)
    }
  }

  async list(container: string): Promise<ListingPage[]> {
    return this.pages(container, { headers: { Accept: ACCEPT_LWS } })
  }

  /**
   * Runs a type search and follows its pages. The groups under a key are ANDed; a group given as an array matches a
   * resource that has any of its terms, so `{ conformsTo: [[a, b]] }` finds what conforms to `a` or to `b`.
   */
  async search(endpoint: string, filter: Record<string, (string | string[])[]>): Promise<ListingPage[]> {
    const query = JSON.stringify(filter)
    return this.pages(endpoint, searchInit(query), query)
  }

  /** This page and the ones its `Link: rel="next"` leads to, one after another: each names the next. */
  private async pages(url: string | undefined, init: RequestInit, query?: string): Promise<ListingPage[]> {
    if (!url) return []
    const response = await this.request(url, init)
    const body = await response.json() as { items?: unknown[] }
    const page: ListingPage = { url, etag: response.headers.get('ETag') ?? '', items: members(body.items), ...(query === undefined ? {} : { query }) }
    return [page, ...await this.pages(links(response.headers, 'next')[0], init, query)]
  }

  async changed(page: ListingPage): Promise<boolean> {
    const init = page.query === undefined ? { headers: {} } : searchInit(page.query)
    const response = await this.request(page.url, {
      ...init,
      headers: { 'Accept': ACCEPT_LWS, ...init.headers, 'If-None-Match': page.etag },
    }, [304])
    return response.status !== 304
  }

  /** Reads a resource. `accept` asks for a media type, such as `text/turtle` for an RDF document. */
  async read(iri: string, accept?: string): Promise<Fetched> {
    return fetched(await this.request(iri, accept === undefined ? {} : { headers: { Accept: accept } }))
  }

  async readIfChanged(iri: string, etag: string, accept?: string): Promise<Fetched | 'unchanged'> {
    const response = await this.request(iri, { headers: { 'If-None-Match': etag, ...(accept === undefined ? {} : { Accept: accept }) } }, [304])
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

  /**
   * Replaces the content. `conformsTo` names the shape version the content was written for: when the resource
   * declares an older version of the same shape at the same major version, the server moves the declaration to it in
   * the same write and checks the content against it. It declares nothing on a resource of another kind.
   */
  async replace(iri: string, body: string, contentType: string, ifMatch: string, conformsTo: string[] = []): Promise<string> {
    const headers = new Headers({ 'Content-Type': contentType, 'If-Match': ifMatch })
    conformsTo.forEach(shape => headers.append('Link', `<${shape}>; rel="${CONFORMS_TO}"`))
    const response = await this.request(iri, { method: 'PUT', headers, body })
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

interface Service {
  'type'?: unknown
  '@type'?: unknown
  'serviceEndpoint'?: unknown
  'subscriptionType'?: unknown
}

/**
 * The `text/event-stream` format of the HTML standard (section 9.2.6), cut to what a notification stream uses: `data`
 * lines joined by line feeds and sent at a blank line. Comments, `id`, `event` and `retry` are read and dropped.
 */
class EventStreamParser {
  private buffer = ''
  private data: string[] = []
  private afterCarriageReturn = false
  private readonly dispatch: (data: string) => void

  constructor(dispatch: (data: string) => void) {
    this.dispatch = dispatch
  }

  push(chunk: string): void {
    // A CRLF split over two chunks is one line end, not two.
    const input = this.afterCarriageReturn && chunk.startsWith('\n') ? chunk.slice(1) : chunk
    this.afterCarriageReturn = input.endsWith('\r')
    const lines = (this.buffer + input).split(/\r\n|\r|\n/u)
    // The last piece has no line end yet.
    this.buffer = lines.pop() ?? ''
    lines.forEach(line => this.line(line))
  }

  private line(line: string): void {
    if (line === '') {
      if (this.data.length > 0) this.dispatch(this.data.join('\n'))
      this.data = []
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    if (colon < 0) {
      // A field name alone has an empty value.
      if (line === 'data') this.data.push('')
      return
    }
    if (line.slice(0, colon) !== 'data') return
    const value = line.slice(colon + 1)
    this.data.push(value.startsWith(' ') ? value.slice(1) : value)
  }
}

function notification(data: string): StorageNotification | undefined {
  let body: { activity?: { id?: unknown, type?: unknown, object?: unknown, target?: unknown, origin?: unknown, published?: unknown } }
  try {
    body = JSON.parse(data) as typeof body
  }
  catch {
    return undefined
  }
  const activity = body?.activity
  const id = text(activity?.id)
  const object = reference(activity?.object)
  if (!id || !object) return undefined
  const container = reference(activity?.target) ?? reference(activity?.origin)
  const published = text(activity?.published)
  return { id, type: types(activity?.type), object, ...(container ? { container } : {}), ...(published ? { published } : {}) }
}

/** An IRI given as a string or as a node with `id`. */
function reference(value: unknown): string | undefined {
  if (typeof value === 'string') return text(value)
  if (value === null || typeof value !== 'object') return undefined
  const node = value as { 'id'?: unknown, '@id'?: unknown }
  return text(node.id ?? node['@id'])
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
  return { method: 'POST', headers: { 'Accept': ACCEPT_LWS, 'Content-Type': QUERY_TYPE }, body: query }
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
  const describedBy = links(response.headers, 'describedby')[0]
  return {
    text: await response.text(),
    mediaType: response.headers.get('Content-Type') ?? '',
    etag: response.headers.get('ETag') ?? '',
    ...(describedBy === undefined ? {} : { describedBy }),
  }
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
  const format = formatOf(record)
  return {
    id,
    type: types(record.type ?? record['@type']),
    modified: text(record.modified) ?? '',
    ...(format ? { format } : {}),
  }
}

/**
 * The media type of a listed data resource. The LWS drafts since 23 Nov 2026 give it per representation, as `format`
 * in each entry of `representations`, and the server lists the one the resource was last stored in first. Earlier
 * drafts put `format` on the member itself, and a server that has not moved yet still does.
 */
function formatOf(record: Record<string, unknown>): string | undefined {
  const listed = Array.isArray(record.representations) ? record.representations : []
  for (const entry of listed) {
    const format = entry !== null && typeof entry === 'object' ? text((entry as Record<string, unknown>).format) : undefined
    if (format) return format
  }
  return text(record.format)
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
