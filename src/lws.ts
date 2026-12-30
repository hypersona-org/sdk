import { Turns, boundaryOf, partsOf } from './related.js'

const CONTAINER_TYPE = 'https://www.w3.org/ns/lws#Container'
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
/** The server-managed link from a home folder to each shape it is the home of. */
export const HOME_OF = 'https://hypersona.org/ns#homeOf'
/** The server-managed link from a collection to each shape its documents declare, at any depth. */
export const HOLDS = 'https://hypersona.org/ns#holds'
/** Server-managed links to who created a resource and who changed it last: the person, and the app or agent. */
export const CREATED_BY = 'https://hypersona.org/ns#createdBy'
export const CREATED_WITH = 'https://hypersona.org/ns#createdWith'
export const MODIFIED_BY = 'https://hypersona.org/ns#modifiedBy'
export const MODIFIED_WITH = 'https://hypersona.org/ns#modifiedWith'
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
/** Asks for a search page with its documents. A server that does not send them answers with the page as always. */
const ACCEPT_DOCUMENTS = `multipart/related, ${LWS_JSON};q=0.9, application/lws+json;q=0.8`
/** Answers with documents the server gives one app of one person at the same time. */
const DOCUMENT_PLACES = 2
/** How often a page is asked for again when the server says it has too much to do, and how long to wait at most, in seconds. */
const BUSY_TRIES = 5
const BUSY_WAIT = 60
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

/**
 * The `code` of a problem: a {@link DenialCode}, or another code the server documents, such as `quota_exceeded` on a
 * 507 or `persona_limit` on a 409. Compare it as a string; codes can be added.
 */
export type ProblemCode = DenialCode | (string & Record<never, never>)

const DENIAL_CODES: ReadonlySet<string> = new Set<DenialCode>(['consent_required', 'insufficient_scope', 'invalid_token', 'invalid_client', 'login_required', 'invalid_target'])

export interface Problem {
  status: number
  title?: string
  /** For a denial, the server's sentence for the person. Show it as it is. */
  detail?: string
  /** The code, from the problem body, or a denial code from the `WWW-Authenticate` challenge. */
  code?: ProblemCode
  /** The problem type, an address that documents the problem (RFC 9457). */
  type?: string
  /** The address of this occurrence of the problem, when the server gave one. */
  instance?: string
  /** Seconds to wait before trying again, from `Retry-After` (a 429 or 503 sets it). */
  retryAfter?: number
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
   * The code, when the server named one: a denial code, or another documented code such as `quota_exceeded`. A
   * cross-origin page cannot read `WWW-Authenticate`, so there a 404 with a code reads as a plain 404: treat it as
   * "not there, or not yours to see".
   */
  get code(): ProblemCode | undefined {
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
  /** The notification service, when it offers `WebhookSubscription`. */
  webhooks?: string
  /**
   * Where the server answers the home folder of a shape, `{storage}/types/homes`. A server without it answers
   * `404` there, and the SDK falls back to the folder's title.
   */
  homes?: string
}

/** One page of a search, with the documents of it that came along, by their address. */
export interface DocumentsPage {
  items: Member[]
  documents: Map<string, Fetched>
}

export interface DocumentSearch {
  /** Called with each page as it arrives. */
  onPage?: (page: DocumentsPage) => void
  /**
   * Only two such searches run at once, for as long as the server sends documents. Of those that wait, the one with the
   * lowest `order` goes first.
   */
  order?: number
  /** Ends the wait for a busy server. */
  signal?: AbortSignal
}

/** A subscription: its address, the topics it covers, and when the server removes it. */
export interface Subscription {
  url: string
  topic: string[]
  expires?: string
}

/** A `WebhookSubscription`: a subscription whose notifications Hypersona posts, signed, to `inbox`. */
export interface WebhookSubscription extends Subscription {
  inbox: string
}

export interface FollowOptions {
  /** Ends following: the stream closes, and the subscription `follow` made is removed. */
  signal?: AbortSignal
  /**
   * Called each time a stream opens, the first time and after every reconnect. Nothing missed while no stream was
   * open is sent again, so read what you show again here.
   */
  onOpen?: () => void
  /** The first wait before opening the stream again after it failed, in milliseconds. Default 1 second. */
  retry?: number
  /** The longest wait between attempts, in milliseconds. Default 60 seconds. */
  retryMax?: number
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
const WEBHOOK = 'WebhookSubscription'

/** Waits `ms`, or less when `signal` aborts first. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}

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
  private readonly documentTurns = new Turns(DOCUMENT_PLACES)
  /**
   * Set once the server answered without documents, or an answer with them did not come through. From then on searches
   * ask for none, so each is read by itself.
   */
  private withoutDocuments = false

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
    const hooks = types(notifying?.subscriptionType).some(type => type === WEBHOOK || type.endsWith(`#${WEBHOOK}`))
    const webhooks = hooks ? serviceEndpoint(notifying) : undefined
    return {
      root,
      homes: `${base}/p/${encodeURIComponent(persona)}/types/homes`,
      search: serviceEndpoint(service('TypeSearchService')),
      ...(notifications ? { notifications } : {}),
      ...(webhooks ? { webhooks } : {}),
    }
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
    return (await this.held(endpoint, EVENT_STREAM)).map(({ url, topic, expires }) => ({ url, topic, ...(expires ? { expires } : {}) }))
  }

  /** The addresses alone of what `subscriptions` lists, in one request instead of one more for each. */
  async subscriptionUrls(endpoint: string): Promise<string[]> {
    return this.listed(endpoint, EVENT_STREAM)
  }

  /**
   * Asks Hypersona to post what happens in `topic` to `inbox`, an `https` address on a public host. Each delivery is
   * signed (RFC 9421, label `lws`) with the key in the storage description: verify it before trusting the body.
   */
  async subscribeWebhook(endpoint: string, topic: string[], inbox: string, options: { expires?: string } = {}): Promise<WebhookSubscription> {
    const response = await this.request(endpoint, {
      method: 'POST',
      headers: { 'Accept': ACCEPT_LWS, 'Content-Type': LWS_JSON },
      body: JSON.stringify({ type: WEBHOOK, topic, inbox, ...(options.expires === undefined ? {} : { expires: options.expires }) }),
    })
    const body = await response.json().catch(() => ({})) as { subscription?: unknown, topic?: unknown, expires?: unknown, inbox?: unknown }
    const expires = text(body.expires)
    return { url: text(body.subscription) ?? location(response), topic: types(body.topic ?? topic), inbox: text(body.inbox) ?? inbox, ...(expires ? { expires } : {}) }
  }

  /** The webhook subscriptions this client holds at the notification service. Remove one with `unsubscribe`. */
  async webhooks(endpoint: string): Promise<WebhookSubscription[]> {
    return (await this.held(endpoint, WEBHOOK)).flatMap(({ inbox, ...held }) => inbox === undefined ? [] : [{ ...held, inbox }])
  }

  private async listed(endpoint: string, wanted: string): Promise<string[]> {
    const response = await this.request(endpoint, { headers: { Accept: ACCEPT_LWS } })
    const body = await response.json().catch(() => ({})) as { items?: unknown }
    return (Array.isArray(body.items) ? body.items : []).flatMap((item) => {
      const { id, type } = (item ?? {}) as { id?: unknown, type?: unknown }
      const url = text(id)
      return url !== undefined && types(type).some(named => named === wanted || named.endsWith(`#${wanted}`)) ? [url] : []
    })
  }

  private async held(endpoint: string, wanted: string): Promise<(Subscription & { inbox?: string })[]> {
    const listed = await this.listed(endpoint, wanted)
    const read = await Promise.all(listed.map(async (url): Promise<(Subscription & { inbox?: string })[]> => {
      const one = await this.request(url, { headers: { Accept: ACCEPT_LWS } }, [404])
      if (one.status === 404) return []
      const kept = await one.json().catch(() => ({})) as { topic?: unknown, expires?: unknown, inbox?: unknown }
      const expires = text(kept.expires)
      const inbox = text(kept.inbox)
      return [{ url, topic: types(kept.topic), ...(expires ? { expires } : {}), ...(inbox ? { inbox } : {}) }]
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

  /**
   * Follows what happens in `topic` until `signal` aborts: subscribes, reads the stream, and opens it again whenever it
   * ends, as it does after an hour. A subscription that is gone or ended is made again. After a failure it waits, twice
   * as long each time in a row, up to `retryMax`. Resolves once aborted, after removing its subscription. Rejects with
   * `LwsError` when the server refuses the subscription itself (`422`: a topic it will not cover, or too many held), and
   * with the error `onEvent` throws; either way it removes the subscription it made first.
   */
  async follow(endpoint: string, topic: string[], onEvent: (event: StorageNotification) => void, options: FollowOptions = {}): Promise<void> {
    const following = new Following(this, endpoint, topic, onEvent, options)
    try {
      await following.run()
    }
    finally {
      await following.close()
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

  /**
   * Runs a type search that brings the documents along: one request for a page of them, not one for each. A document can
   * be missing, when it is large, when the page is full, or when the server does not send documents at all: read that
   * one by its address. While the server is too busy (429) it waits as long as the server asks, a few times. When it
   * stays busy, or an answer is cut off, as the server does when a slow connection takes too long over it, the pages
   * from there on come without documents.
   */
  async searchDocuments(endpoint: string, filter: Record<string, (string | string[])[]>, options: DocumentSearch = {}): Promise<Member[]> {
    const query = JSON.stringify(filter)
    const init = searchInit(query)
    return this.documentTurns.run(options.order ?? 0, async () => {
      const found: Member[] = []
      let url: string | undefined = endpoint
      while (url !== undefined) {
        options.signal?.throwIfAborted()
        const { page, next }: Found = await this.withDocuments(url, init, options.signal) ?? await this.pageAlone(url, init)
        found.push(...page.items)
        options.onPage?.(page)
        url = next
      }
      return found
    })
  }

  /** A page with its documents, or undefined when they cannot come along: the page alone is asked for then. */
  private async withDocuments(url: string, init: SearchInit, signal: AbortSignal | undefined): Promise<Found | undefined> {
    if (this.withoutDocuments) return undefined
    let response: Response
    try {
      response = await this.whenFree(url, { ...init, headers: { ...init.headers, Accept: ACCEPT_DOCUMENTS } }, signal)
    }
    catch (error) {
      if (!(error instanceof LwsError) || error.status !== 429) throw error
      this.askNoDocuments()
      return undefined
    }
    if (boundaryOf(response.headers.get('Content-Type') ?? '') === undefined) this.askNoDocuments()
    try {
      return { page: await documentsPage(response), next: links(response.headers, 'next')[0] }
    }
    catch {
      this.askNoDocuments()
      return undefined
    }
  }

  /** The turns are for answers with documents only: ordinary pages go out at once, as any other search. */
  private askNoDocuments(): void {
    this.withoutDocuments = true
    this.documentTurns.open()
  }

  private async pageAlone(url: string, init: SearchInit): Promise<Found> {
    const response = await this.request(url, init)
    return { page: { items: itemsOf(await response.json()), documents: new Map() }, next: links(response.headers, 'next')[0] }
  }

  private async whenFree(url: string, init: RequestInit, signal: AbortSignal | undefined, tries = BUSY_TRIES): Promise<Response> {
    try {
      return await this.request(url, init)
    }
    catch (error) {
      if (!(error instanceof LwsError) || error.status !== 429 || tries === 0) throw error
      await pause(Math.min(Math.max(error.problem.retryAfter ?? 5, 1), BUSY_WAIT) * 1000, signal)
      signal?.throwIfAborted()
      return this.whenFree(url, init, signal, tries - 1)
    }
  }

  /** This page and the ones its `Link: rel="next"` leads to, one after another: each names the next. */
  private async pages(url: string | undefined, init: RequestInit, query?: string): Promise<ListingPage[]> {
    if (!url) return []
    const response = await this.request(url, init)
    const page: ListingPage = { url, etag: response.headers.get('ETag') ?? '', items: itemsOf(await response.json()), ...(query === undefined ? {} : { query }) }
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
    return (await this.head(iri)).describedBy
  }

  /**
   * The resource's metadata and, for a container, the shapes it is the home folder of: the server-managed
   * `Link: rel="https://hypersona.org/ns#homeOf"`, and the shapes its documents declare at any depth,
   * `rel="https://hypersona.org/ns#holds"`. A plain collection is the home of none.
   */
  async head(iri: string): Promise<{ describedBy: string, homeOf: string[], holds: string[] }> {
    const response = await this.request(iri, { method: 'HEAD' })
    const metadata = links(response.headers, 'describedby')[0]
    if (!metadata) {
      throw new LwsError({ status: response.status, detail: `${iri} links no describedby metadata` })
    }
    return { describedBy: metadata, homeOf: links(response.headers, HOME_OF), holds: links(response.headers, HOLDS) }
  }

  /**
   * Who created the resource and who changed it last, from the server-managed links of a `HEAD`. `person` is the person's
   * identifier, or that of the persona the write was made in; `app` is the client id of the app or agent that wrote, absent
   * when the person wrote with no app. The storage's owner also gets the grant that app's token used. A resource the
   * server knows no writer for (written by the server itself, or before it kept writers) has neither.
   */
  async authors(iri: string): Promise<Authors> {
    const response = await this.request(iri, { method: 'HEAD' })
    return authorsOf(response.headers)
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
   * the same write and checks the content against it. It declares nothing on a resource of another kind. LWS lets a
   * `PUT` change content only, unless the request asks for its links with `Prefer: set-linkset`, so it does.
   */
  async replace(iri: string, body: string, contentType: string, ifMatch: string, conformsTo: string[] = []): Promise<string> {
    const headers = new Headers({ 'Content-Type': contentType, 'If-Match': ifMatch })
    conformsTo.forEach(shape => headers.append('Link', `<${shape}>; rel="${CONFORMS_TO}"`))
    if (conformsTo.length > 0) headers.set('Prefer', 'set-linkset')
    const response = await this.request(iri, { method: 'PUT', headers, body })
    return response.headers.get('ETag') ?? ''
  }

  async remove(iri: string, ifMatch: string): Promise<void> {
    await this.request(iri, { method: 'DELETE', headers: { 'If-Match': ifMatch } })
  }

  /**
   * The home folder of `shape`: the container where the server and every app keep its documents by default.
   * Undefined when the shape has none yet, when the grant does not give READ on it, or when the server keeps none.
   */
  async home(endpoint: string, shape: string): Promise<string | undefined> {
    const response = await this.request(`${endpoint}?shape=${encodeURIComponent(shape)}`, { headers: { Accept: 'application/json' } }, [403, 404, 405])
    return response.ok ? containerOf(await response.json()) : undefined
  }

  /**
   * The home folder of `shape`, made now when it has none: `container`, a folder the app used before, becomes the home,
   * or else the server makes one, titled `title` or after the shape's name. A shape that has a home keeps it.
   * Needs CREATE on the shape. Undefined when the grant does not allow it or the server keeps no homes.
   */
  async claimHome(endpoint: string, shape: string): Promise<string | undefined> {
    const body = JSON.stringify({ shape })
    const response = await this.request(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body }, [403, 404, 405])
    return response.ok ? containerOf(await response.json()) : undefined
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
  const wait = retryAfter(response.headers.get('Retry-After'))
  const fallback: Problem = { status: response.status, title: response.statusText, ...challenged(response.headers.get('WWW-Authenticate')),
    ...(wait === undefined ? {} : { retryAfter: wait }) }
  if (!(response.headers.get('Content-Type') ?? '').includes('json')) {
    return fallback
  }
  try {
    const { code: named, type, instance, retryAfter: _ignored, ...body } = await response.json() as Record<string, unknown>
    const code = typeof named === 'string' && named !== '' ? named : fallback.code
    return {
      ...fallback,
      ...body as Partial<Problem>,
      status: response.status,
      ...(code === undefined ? {} : { code }),
      ...(typeof type === 'string' ? { type } : {}),
      ...(typeof instance === 'string' ? { instance } : {}),
    }
  }
  catch {
    return fallback
  }
}

/** `Retry-After` as seconds from now: a number of seconds, or an HTTP date (RFC 9110 section 10.2.3). */
function retryAfter(header: string | null): number | undefined {
  if (header === null) return undefined
  const value = header.trim()
  if (/^\d+$/u.test(value)) return Number(value)
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000))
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

type SearchInit = ReturnType<typeof searchInit>
type Found = { page: DocumentsPage, next: string | undefined }

async function documentsPage(response: Response): Promise<DocumentsPage> {
  const boundary = boundaryOf(response.headers.get('Content-Type') ?? '')
  const documents = new Map<string, Fetched>()
  if (boundary === undefined) return { items: itemsOf(await response.json()), documents }
  const [first, ...parts] = partsOf(new Uint8Array(await response.arrayBuffer()), boundary)
  if (first === undefined) throw new LwsError({ status: response.status, detail: 'The search answer cannot be read' })
  const items = itemsOf(JSON.parse(first.text))
  const listed = new Set(items.map(item => item.id))
  for (const { headers, text: content } of parts) {
    // Only what the page lists, once: nothing else in the answer says what a part is.
    const iri = headers.get('Content-Location') ?? ''
    if (listed.delete(iri)) documents.set(iri, fetchedFrom(headers, content))
  }
  return { items, documents }
}

function itemsOf(page: unknown): Member[] {
  return members((page as { items?: unknown[] } | null)?.items)
}

async function fetched(response: Response): Promise<Fetched> {
  return fetchedFrom(response.headers, await response.text())
}

function fetchedFrom(headers: Headers, content: string): Fetched {
  const describedBy = links(headers, 'describedby')[0]
  return {
    text: content,
    mediaType: headers.get('Content-Type') ?? '',
    etag: headers.get('ETag') ?? '',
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

/** One write's author: the person, and the app or agent it went through. */
export interface Writer {
  /** The identifier of the person, `{base}/cid/o/{id}`, or of the persona the write was made in, `{base}/cid/{personaId}`. */
  person: string
  /** The client id of the app or agent, absent when the person wrote with no app. */
  app?: string
  /** The grant the app's token used. Only the storage's owner is told. */
  grant?: string
}

/** Who created a resource and who changed it last. Each is absent when the server names no writer for it. */
export interface Authors {
  created?: Writer
  modified?: Writer
}

/** Reads the `createdBy`/`createdWith` and `modifiedBy`/`modifiedWith` links of a response. */
export function authorsOf(headers: Headers): Authors {
  const created = writer(headers, CREATED_BY, CREATED_WITH)
  const modified = writer(headers, MODIFIED_BY, MODIFIED_WITH)
  return { ...(created ? { created } : {}), ...(modified ? { modified } : {}) }
}

function writer(headers: Headers, by: string, through: string): Writer | undefined {
  const person = links(headers, by)[0]
  if (!person) {
    return undefined
  }
  const header = headers.get('Link') ?? ''
  const app = linkValues(header).find(([, params]) => relsOf(params).includes(through))
  if (!app) {
    return { person }
  }
  const grant = /;\s*grant="?([^";]+)"?/i.exec(app[1])?.[1]
  return { person, app: app[0], ...(grant ? { grant } : {}) }
}

function relsOf(params: string): string[] {
  return /;\s*rel="?([^";]+)"?/i.exec(params)?.[1]?.split(/\s+/) ?? []
}

export function links(headers: Headers, rel: string): string[] {
  const header = headers.get('Link')
  if (!header) {
    return []
  }
  return linkValues(header)
    .filter(([, params]) => relsOf(params).includes(rel))
    .map(([target]) => target)
}

/**
 * Each `<target>` of a Link header with the parameters that follow it: every `;` that one or more characters other
 * than `;` and `,` follow. A scan, not a regular expression, so a long header without `>` stays linear.
 */
function linkValues(header: string): Array<[string, string]> {
  const values: Array<[string, string]> = []
  let at = header.indexOf('<')
  while (at !== -1) {
    const close = header.indexOf('>', at + 1)
    if (close === -1) {
      break
    }
    let start = close + 1
    while (start < header.length && /\s/.test(header.charAt(start))) {
      start++
    }
    let end = start
    while (header.charAt(end) === ';') {
      let next = end + 1
      while (next < header.length && header.charAt(next) !== ';' && header.charAt(next) !== ',') {
        next++
      }
      if (next === end + 1) {
        break
      }
      end = next
    }
    values.push([header.slice(at + 1, close), header.slice(start, end)])
    at = header.indexOf('<', end)
  }
  return values
}

/** One `follow`: the subscription it holds, how long it waits before the next try, and how it ended. */
class Following {
  private held: Subscription | undefined
  private wait = 0
  private ended = false
  // A throw of the app's own is not the network: it ends following instead of being retried.
  private thrown: { error: unknown } | undefined
  private readonly stopOnThrow = new AbortController()
  private readonly listening: AbortSignal
  private readonly first: number
  private readonly most: number

  private readonly lws: Lws
  private readonly endpoint: string
  private readonly topic: string[]
  private readonly onEvent: (event: StorageNotification) => void
  private readonly options: FollowOptions

  constructor(lws: Lws, endpoint: string, topic: string[], onEvent: (event: StorageNotification) => void, options: FollowOptions) {
    this.lws = lws
    this.endpoint = endpoint
    this.topic = topic
    this.onEvent = onEvent
    this.options = options
    const { signal } = options
    this.listening = signal === undefined ? this.stopOnThrow.signal : AbortSignal.any([signal, this.stopOnThrow.signal])
    this.first = options.retry ?? 1000
    this.most = Math.max(options.retryMax ?? 60_000, this.first)
  }

  private get aborted(): boolean {
    return this.options.signal?.aborted === true
  }

  async run(): Promise<void> {
    while (!this.aborted) {
      if (this.wait > 0) await pause(this.wait, this.options.signal)
      if (this.aborted) return
      try {
        await this.once()
      }
      catch (error) {
        if (this.aborted) return
        this.recover(error)
      }
    }
  }

  /** Removes the subscription once following stopped for good: aborted, refused, or the app's handler threw. */
  async close(): Promise<void> {
    if (this.held !== undefined && (this.aborted || this.ended || this.thrown)) {
      await this.lws.unsubscribe(this.held.url).catch(() => undefined)
    }
  }

  private async once(): Promise<void> {
    this.held ??= await this.lws.subscribe(this.endpoint, this.topic, {})
    const opened = Date.now()
    const onOpen = this.options.onOpen
    await this.lws.listen(this.held.url, event => this.heard(event), { signal: this.listening, ...(onOpen ? { onOpen } : {}) })
    if (this.thrown) throw this.thrown.error
    // A stream that held a while ended as streams do: open it again at once. One that ended at once may be cut short.
    this.wait = Date.now() - opened > this.most ? 0 : this.longer(this.wait)
  }

  private heard(event: StorageNotification): void {
    try {
      this.onEvent(event)
    }
    catch (error) {
      this.thrown ??= { error }
      this.stopOnThrow.abort()
    }
  }

  /**
   * After a failed subscribe or listen: subscribe anew at once when the subscription held is gone or ended (404, 406),
   * end on any other refusal of the request (a 4xx other than 408 and 429), and otherwise wait, twice as long as last
   * time up to `retryMax`, and at least half of `retryMax` after a 429. The app's own throw ends it as it is.
   */
  private recover(error: unknown): void {
    if (this.thrown) throw this.thrown.error
    if (!(error instanceof LwsError)) {
      this.wait = this.longer(this.wait)
    }
    else if (this.held !== undefined && (error.status === 404 || error.status === 406)) {
      this.held = undefined
      this.wait = 0
    }
    else if (error.status === 429) {
      this.wait = this.longer(Math.max(this.wait, this.most / 2))
    }
    else if (error.status >= 400 && error.status < 500 && error.status !== 408) {
      this.ended = true
      throw error
    }
    else {
      this.wait = this.longer(this.wait)
    }
  }

  private longer(from: number): number {
    return Math.min(Math.max(from * 2, this.first), this.most)
  }
}

function containerOf(body: unknown): string | undefined {
  const container = (body as { container?: unknown } | null)?.container
  return typeof container === 'string' ? container : undefined
}
