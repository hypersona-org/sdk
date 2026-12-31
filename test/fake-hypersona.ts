import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { kindPlural } from '../src/plural.js'
import { compatibleWith, kindOf, slashForm } from '../src/shape-iri.js'

/** What the server sends since the LWS drafts of 23 Nov 2026. */
const LWS_JSON = 'application/ld+json; profile="https://www.w3.org/ns/lws/v1"'

// FIXTURE: an in-memory stand-in for a Hypersona server. It performs no authentication,
// no OAuth and no consent checks, and it is not evidence about the real server.
// A path, not `new URL(..., import.meta.url)`: a bundler that runs these tests rewrites that form.
const fixture = (name: string) => readFileSync(join(import.meta.dirname, '..', 'fixtures', 'todo-1.0.0', name), 'utf8')
const context = fixture('Todo.context.jsonld')
const docsFixture = (name: string) => readFileSync(join(import.meta.dirname, '..', 'fixtures', 'docs-1.0.0', name), 'utf8')
const schema = JSON.parse(fixture('Todo.schema.json')) as object

export const BASE = 'http://hypersona.test'
export const PERSONA = 'persona-1'
export const SHAPE = 'https://hypersona.org/shapehub/todo/1.0.0#Todo'
export const CONTEXT = `${BASE}/shapes/todo/1.0.0/Todo.context.jsonld`
const SCHEMA = `${BASE}/shapes/todo/1.0.0/Todo.schema.json`
const SEARCH = `${BASE}/p/${PERSONA}/types/search`
export const HOMES = `${BASE}/p/${PERSONA}/types/homes`
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
export const NOTIFICATIONS = `${BASE}/p/${PERSONA}/notifications`
/** The to-do kind as the hosted service lists it, which `@hypersona-org/sdk/todo` is of. */
const TODO_NOW = 'https://shapehub.org/hypersona/todo@1.6.0#Todo'
const TODO_NOW_FILES = `${BASE}/shapes/todo/1.6.0/`
export const SUGGESTION = 'https://hypersona.org/shapehub/docs/1.0.0#Suggestion'
export const DOCUMENT = 'https://hypersona.org/shapehub/docs/1.0.0#Document'
const KIND_NAMES: Record<string, string> = { [SHAPE]: 'Todo', [SUGGESTION]: 'Suggestion', [DOCUMENT]: 'Document' }
const SUGGESTION_CONTEXT = `${BASE}/shapes/docs/1.0.0/Suggestion.context.jsonld`
const SUGGESTION_SCHEMA = `${BASE}/shapes/docs/1.0.0/Suggestion.schema.json`

interface Stored {
  kind: 'container' | 'data' | 'metadata'
  parent?: string
  body: string
  mediaType: string
  version: number
  modified: number
  created: number
  conformsTo: string[]
}

export interface FakeOptions {
  search?: boolean
  pageSize?: number
  /** Lists a notification service that offers EventStreamSubscription. */
  notifications?: boolean
  /** Answers `/types/homes` as the server does since THU-759; without it that address is not found. */
  homes?: boolean
}

interface FakeSubscription {
  topic: string[]
  expires: string
}

export interface Request {
  method: string
  url: string
  headers: Headers
  body?: string
}

export class FakeHypersona {
  readonly resources = new Map<string, Stored>()
  readonly requests: Request[] = []
  readonly root: string
  schema: object = schema
  /** The shape's JSON-LD context as served. */
  context = context
  private firstBody: string | undefined
  refuse: ((request: Request) => object | undefined) | undefined
  /** The kinds the token's grant gives to read in a search; every kind when unset. */
  given: string[] | undefined
  /** Status for a container POST. 201 stores the container. Any other status stores nothing. */
  containerStatus = 201
  readonly unindexed = new Set<string>()
  holdIndex = false
  /** Sends the documents along with a search that asks for them, as the server does behind `search-documents`. */
  searchDocuments = false
  /** Documents of a search answer that get no part, as one that is too large. */
  readonly leftOut = new Set<string>()
  /** Answers this many searches for documents with 429 first. */
  busy = 0
  /** Ends every answer with documents halfway, as the server does when a client takes too long over it. */
  cutOff = false
  /** While true, every request fails as a network failure does: fetch rejects with a TypeError. */
  offline = false
  /** A request this picks never answers, as one the browser dropped when the page closed. */
  stall: ((request: Request) => boolean) | undefined
  /** While true, a request reaches the fixture and is handled, but the answer is lost on the way back. */
  loseAnswers = false
  /** Shape to its home folder, as the server records it (THU-759). */
  readonly homes = new Map<string, string>()
  /** Status for a home claim when the grant gives no CREATE on the shape. */
  claimStatus: number | undefined
  /** Idempotency-Key to the Location the first create with it answered. */
  readonly keys = new Map<string, string>()
  /** Idempotency-Key to the request it came with: a key that comes with another one is refused. */
  private readonly prints = new Map<string, string>()
  private next = 0
  private clock = 0
  private readonly options: Required<FakeOptions>
  /** Subscription URL to the subscription. */
  readonly subscriptions = new Map<string, FakeSubscription>()
  /** Status for a subscription POST. 201 makes one. */
  subscribeStatus = 201
  /** Status for opening a stream, other than 200. */
  streamStatus: number | undefined
  /** How long a new subscription lasts. */
  subscriptionLifetime = 24 * 60 * 60_000
  /** Subscriptions the app may hold, as the server's limit: one more is refused with 422. */
  maxSubscriptions = Number.POSITIVE_INFINITY
  /** How many subscriptions were made. */
  subscriptionsMade = 0
  private readonly streams = new Map<ReadableStreamDefaultController<Uint8Array>, string>()
  private activities = 0

  constructor(options: FakeOptions = {}) {
    this.options = { search: true, pageSize: 100, notifications: false, homes: false, ...options }
    this.root = this.add({ kind: 'container', body: '', mediaType: '' })
  }

  add(resource: Omit<Stored, 'version' | 'modified' | 'created' | 'conformsTo'> & { conformsTo?: string[] }): string {
    const iri = `${BASE}/p/${PERSONA}/r/${++this.next}`
    this.resources.set(iri, { conformsTo: [], ...resource, version: 1, modified: ++this.clock, created: Date.now() })
    if (resource.kind !== 'metadata') {
      this.resources.set(`${iri}/meta`, { kind: 'metadata', parent: undefined, body: '', mediaType: 'text/turtle', version: 1, modified: this.clock, created: Date.now(), conformsTo: [] })
    }
    return iri
  }

  update(iri: string, body: string, mediaType = 'application/ld+json') {
    const stored = this.resources.get(iri)!
    Object.assign(stored, { body, mediaType, version: stored.version + 1, modified: ++this.clock })
  }

  index() {
    this.unindexed.clear()
  }

  indexed(): string[] {
    return [...this.resources.entries()]
      .filter(([iri, r]) => r.kind === 'data' && r.conformsTo.length > 0 && !this.unindexed.has(iri))
      .map(([iri]) => iri)
  }

  /** Open event streams. */
  get open(): number {
    return this.streams.size
  }

  /** Sends one activity to every open stream, as LWS notifications are, here split over two chunks. */
  emit(type: 'Create' | 'Update' | 'Delete', object: string, container?: string): void {
    const data = JSON.stringify({ type: 'Notification', activity: { id: `urn:uuid:activity-${++this.activities}`, type: [type], object: { id: object, type: ['DataResource'] }, ...(container === undefined ? {} : { [type === 'Delete' ? 'origin' : 'target']: { id: container } }), published: new Date().toISOString() } })
    const frame = `: keep-alive\r\nid: ${this.activities}\r\ndata: ${data}\r\n\r\n`
    const encoder = new TextEncoder()
    for (const controller of this.streams.keys()) {
      controller.enqueue(encoder.encode(frame.slice(0, 20)))
      controller.enqueue(encoder.encode(frame.slice(20)))
    }
  }

  /** Ends every open stream, as the server does after an hour. */
  endStreams(): void {
    for (const controller of this.streams.keys()) controller.close()
    this.streams.clear()
  }

  /** Makes a titled container in the root, as the server does for a home. */
  folder(title: string, parent: string = this.root): string {
    const iri = this.add({ kind: 'container', parent, body: '', mediaType: '' })
    this.resources.get(`${iri}/meta`)!.body = `<${iri}> <http://purl.org/dc/terms/title> ${JSON.stringify(title)} .\n`
    return iri
  }

  private home(request: Request): Response {
    if (request.method === 'GET') {
      // Like the server: one home per shape in either spelling, answered in the slash form (THU-782).
      const shape = slashForm(new URL(request.url).searchParams.get('shape') ?? '')
      const home = this.homes.get(shape)
      return home === undefined ? problem(404) : json({ shape, container: home })
    }
    if (request.method !== 'POST') return problem(405)
    if (this.claimStatus !== undefined) return problem(this.claimStatus)
    const asked = JSON.parse(request.body ?? '{}') as { shape: string }
    const body = { shape: slashForm(asked.shape) }
    const had = this.homes.get(body.shape)
    if (had !== undefined) return json({ shape: body.shape, container: had })
    // Like the server: a new empty folder, titled with the kind's plural. A folder from before never becomes the home.
    const home = this.folder(kindPlural(KIND_NAMES[body.shape] ?? 'Thing'))
    this.homes.set(body.shape, home)
    return json({ shape: body.shape, container: home }, 201)
  }

  /** The shapes the documents at any depth below `container` declare. */
  held(container: string): string[] {
    const shapes = new Set<string>()
    for (const member of this.members(container)) {
      const stored = this.resources.get(member)!
      if (stored.kind === 'container') this.held(member).forEach(shape => shapes.add(shape))
      else stored.conformsTo.forEach(shape => shapes.add(shape))
    }
    return [...shapes]
  }

  members(container: string): string[] {
    return [...this.resources.entries()].filter(([, r]) => r.parent === container).map(([iri]) => iri)
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const request: Request = { method: init.method ?? 'GET', url: String(input), headers: new Headers(init.headers), body: init.body as string | undefined }
    if (this.offline) {
      throw new TypeError('Failed to fetch')
    }
    if (this.stall?.(request)) return new Promise<Response>(() => undefined)
    this.requests.push(request)
    const response = this.handle(request)
    if (this.loseAnswers) {
      throw new TypeError('Failed to fetch')
    }
    return response
  }

  private handle(request: Request): Response {
    const { method, url, headers } = request
    if (url === `${BASE}/shapes`) {
      return json({ packages: [
        { slug: 'todo', version: '1.0.0', shapes: [{ iri: SHAPE, name: 'Todo', targetClass: 'https://schema.org/Action', context: CONTEXT, schema: SCHEMA }] },
        { slug: 'todo', version: '1.6.0', shapes: [{ iri: TODO_NOW, name: 'Todo', targetClass: 'https://schema.org/Action', context: `${TODO_NOW_FILES}Todo.context.jsonld`, schema: `${TODO_NOW_FILES}Todo.schema.json` }] },
        { slug: 'docs', version: '1.0.0', shapes: [{ iri: SUGGESTION, name: 'Suggestion', targetClass: 'https://hypersona.org/ns/docs#Suggestion', context: SUGGESTION_CONTEXT, schema: SUGGESTION_SCHEMA }] },
      ] })
    }
    if (url === `${TODO_NOW_FILES}Todo.context.jsonld`) {
      return new Response(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'todo-1.6.0', 'Todo.context.jsonld'), 'utf8'), { headers: { 'Content-Type': 'application/ld+json' } })
    }
    if (url === SUGGESTION_CONTEXT) {
      return new Response(docsFixture('Suggestion.context.jsonld'), { headers: { 'Content-Type': 'application/ld+json' } })
    }
    if (url === SUGGESTION_SCHEMA) {
      return new Response(docsFixture('Suggestion.schema.json'), { headers: { 'Content-Type': 'application/json' } })
    }
    if (url === CONTEXT) {
      return new Response(this.context, { headers: { 'Content-Type': 'application/ld+json' } })
    }
    if (url === SCHEMA) {
      return json(this.schema)
    }
    if (url === `${BASE}/p/${PERSONA}/storage`) {
      return json({ service: [
        { type: 'StorageRoot', serviceEndpoint: this.root },
        ...(this.options.search ? [{ type: 'TypeSearchService', serviceEndpoint: SEARCH }] : []),
        ...(this.options.notifications ? [{ type: 'NotificationService', serviceEndpoint: NOTIFICATIONS, subscriptionType: ['EventStreamSubscription', 'WebhookSubscription'] }] : []),
      ] })
    }
    if (this.options.notifications && url === NOTIFICATIONS && method === 'POST') {
      return this.subscribe(request)
    }
    if (this.options.notifications && url === NOTIFICATIONS && method === 'GET') {
      const items = [...this.subscriptions.keys()].map(id => ({ id, type: 'EventStreamSubscription' }))
      return new Response(JSON.stringify({ id: NOTIFICATIONS, type: 'Container', totalItems: items.length, items }), { status: 200, headers: { 'Content-Type': LWS_JSON } })
    }
    if (this.options.notifications && url.startsWith(`${NOTIFICATIONS}/`)) {
      return this.subscription(request)
    }
    if (this.options.homes && url.split('?')[0] === HOMES) {
      return this.home(request)
    }
    if (url.split('?')[0] === SEARCH) {
      return this.search(request)
    }
    const stored = this.resources.get(url)
    if (!stored) {
      return problem(404)
    }
    const etag = stored.kind === 'container' ? `"listing-${this.listingVersion(url)}"` : `"${stored.version}"`
    const links = stored.kind === 'metadata' ? [] : [`<${url}/meta>; rel="describedby"`]
    // Like the server since THU-761: a home folder links each shape it is the home of.
    if (stored.kind === 'container') {
      [...this.homes].filter(([, home]) => home === url)
        .forEach(([shape]) => links.push(`<${shape}>; rel="https://hypersona.org/ns#homeOf"`))
      // And, since THU-762, each shape its documents declare at any depth below it. The root lists none.
      if (stored.parent !== undefined) {
        this.held(url).forEach(shape => links.push(`<${shape}>; rel="https://hypersona.org/ns#holds"`))
      }
    }
    const ifMatch = headers.get('If-Match')
    if (ifMatch && ifMatch !== etag) {
      return problem(412)
    }
    if ((method === 'GET' || method === 'HEAD') && headers.get('If-None-Match') === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag } })
    }
    switch (method) {
      case 'HEAD':
        return new Response(null, { headers: { 'ETag': etag, 'Link': links.join(', ') } })
      case 'GET':
        return stored.kind === 'container'
          ? new Response(JSON.stringify({ items: this.members(url).map(id => this.item(id)) }), { headers: { 'Content-Type': LWS_JSON, ETag: etag, Link: links.join(', ') } })
          : new Response(stored.body, { headers: { 'Content-Type': stored.mediaType, ETag: etag, Link: links.join(', ') } })
      case 'POST':
        return this.create(request, url)
      case 'PUT': {
        if (stored.kind === 'metadata' && !this.mayDescribe(url, stored)) {
          return problem(403)
        }
        const refusal = this.refuse?.(request)
        if (refusal) {
          return json({ status: 422, ...refusal }, (refusal as { status?: number }).status ?? 422)
        }
        this.update(url, request.body ?? '', headers.get('Content-Type') ?? '')
        return new Response(null, { status: 204, headers: { ETag: `"${stored.version}"` } })
      }
      case 'DELETE':
        this.resources.delete(url)
        this.resources.delete(`${url}/meta`)
        return new Response(null, { status: 204 })
      default:
        return problem(405)
    }
  }

  /** Like the server: an app titles a container once, in its first two minutes and while it is empty. */
  private mayDescribe(url: string, metadata: Stored): boolean {
    const container = url.slice(0, -'/meta'.length)
    return this.resources.get(container)?.kind !== 'container'
      || (metadata.body === '' && this.members(container).length === 0 && Date.now() - metadata.created < 120_000)
  }

  private subscribe(request: Request): Response {
    if (this.subscribeStatus !== 201) {
      return problem(this.subscribeStatus)
    }
    const body = JSON.parse(request.body ?? '{}') as { type?: string, topic?: string[] }
    if (body.type !== 'EventStreamSubscription' || !body.topic?.every(topic => this.resources.has(topic))) {
      return problem(422)
    }
    if (this.subscriptions.size >= this.maxSubscriptions) {
      return problem(422)
    }
    return this.made(body.topic, new Date(Date.now() + this.subscriptionLifetime).toISOString())
  }

  /** Makes a subscription, as one made by this app on another device. */
  subscribed(topic: string[], expires: string): string {
    return this.made(topic, expires).headers.get('Location')!
  }

  private made(topic: string[], expires: string): Response {
    this.subscriptionsMade += 1
    const url = `${NOTIFICATIONS}/${this.subscriptionsMade}`
    this.subscriptions.set(url, { topic, expires })
    return new Response(JSON.stringify({ type: 'EventStreamSubscription', subscription: url, topic, expires }), { status: 201, headers: { 'Content-Type': LWS_JSON, 'Location': url } })
  }

  private subscription(request: Request): Response {
    const { method, url, headers } = request
    if (!this.subscriptions.has(url)) {
      return problem(404)
    }
    if (method === 'DELETE') {
      this.subscriptions.delete(url)
      for (const [controller, of] of this.streams) {
        if (of === url) {
          controller.close()
          this.streams.delete(controller)
        }
      }
      return new Response(null, { status: 204 })
    }
    if (method === 'GET' && headers.get('Accept')?.includes(LWS_JSON)) {
      const { topic, expires } = this.subscriptions.get(url)!
      return new Response(JSON.stringify({ type: 'EventStreamSubscription', subscription: url, topic, expires }), { status: 200, headers: { 'Content-Type': LWS_JSON } })
    }
    if (method !== 'GET' || headers.get('Accept') !== 'text/event-stream') {
      return problem(405)
    }
    if (this.streamStatus !== undefined) {
      return problem(this.streamStatus)
    }
    let opened: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        opened = controller
        this.streams.set(controller, url)
      },
      cancel: () => {
        if (opened) this.streams.delete(opened)
      },
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  }

  private search(request: Request): Response {
    if (request.method !== 'POST') {
      return problem(405)
    }
    // As on the server: the groups of a key are ANDed, and an inner array is a group whose terms are ORed.
    const filter = JSON.parse(request.body ?? '{}') as Record<string, (string | string[])[]>
    const wanted = filter[CONFORMS_TO] ?? []
    // As the server answers a search that names a kind the grant does not give: not found.
    if (this.given !== undefined && wanted.flat().some(shape => !this.given!.some(given => kindOf(given) === kindOf(shape)))) {
      return problem(404)
    }
    const documents = this.searchDocuments && (request.headers.get('Accept') ?? '').startsWith('multipart/related')
    if (documents && this.busy > 0) {
      this.busy--
      return new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
    }
    const after = Number(new URL(request.url).searchParams.get('after') ?? 0)
    if (after > 0 && request.body !== this.firstBody) {
      return problem(404)
    }
    if (after === 0) {
      this.firstBody = request.body
    }
    // Unlike the server, an exact version here also finds the rest of its major: the SDK searches by major anyway (THU-782).
    const matches = this.indexed().filter(iri => wanted.every(group => [group].flat().some(shape => this.resources.get(iri)!.conformsTo.some(held => compatibleWith(shape, held)))))
    const page = matches.slice(after, after + this.options.pageSize)
    const body = JSON.stringify({ type: 'ContainerPage', totalItems: matches.length, items: page.map(iri => this.item(iri)) })
    const etag = `"search-${after}-${page.map(iri => `${iri}@${this.resources.get(iri)!.version}`).join('|')}"`
    const headers: Record<string, string> = { 'Content-Type': LWS_JSON, 'ETag': etag }
    if (after + this.options.pageSize < matches.length) {
      headers.Link = `<${SEARCH}?after=${after + this.options.pageSize}>; rel="next"`
    }
    if (documents) {
      const answer = this.related(body, page, headers.Link)
      return this.cutOff ? new Response(halfOf(answer), { headers: answer.headers }) : answer
    }
    return request.headers.get('If-None-Match') === etag ? new Response(null, { status: 304, headers }) : new Response(body, { headers })
  }

  /** A page and its documents, each a part with its length, as `RelatedParts` on the server writes them. */
  private related(page: string, documents: string[], next: string | undefined): Response {
    const boundary = '0123456789abcdef'
    const part = (headers: Record<string, string>, content: string) => {
      const lines = Object.entries({ ...headers, 'Content-Length': new TextEncoder().encode(content).length }).map(([name, value]) => `${name}: ${value}`)
      return [`--${boundary}`, ...lines, '', content, ''].join('\r\n')
    }
    const parts = documents.filter(iri => !this.leftOut.has(iri)).map((iri) => {
      const stored = this.resources.get(iri)!
      return part({ 'Content-Location': iri, 'Content-Type': stored.mediaType, 'ETag': `"${stored.version}"`, 'Link': `<${iri}/meta>; rel="describedby"` }, stored.body)
    })
    return new Response(`${part({ 'Content-Type': LWS_JSON }, page)}${parts.join('')}--${boundary}--\r\n`, {
      headers: { 'Content-Type': `multipart/related; type="application/ld+json"; boundary=${boundary}`, ...(next === undefined ? {} : { Link: next }) },
    })
  }

  private create(request: Request, container: string): Response {
    const key = request.headers.get('Idempotency-Key')
    const repeated = key === null ? undefined : this.keys.get(key)
    const print = JSON.stringify([container, request.headers.get('Content-Type'), request.headers.get('Link'), request.body])
    if (repeated !== undefined && this.prints.get(key!) !== print) {
      return json({ status: 422, detail: 'This Idempotency-Key was sent before with another request.' }, 422)
    }
    if (repeated !== undefined) {
      // As the server does: one that was removed since has an address, and no version.
      const now = this.resources.get(repeated)
      return new Response(null, { status: 201, headers: { Location: repeated, ...(now === undefined ? {} : { ETag: `"${now.version}"` }) } })
    }
    const response = this.store(request, container)
    if (key !== null && response.status === 201) {
      this.keys.set(key, response.headers.get('Location')!)
      this.prints.set(key, print)
    }
    return response
  }

  private store(request: Request, container: string): Response {
    const link = request.headers.get('Link') ?? ''
    if (link.includes('lws#Container')) {
      if (this.containerStatus !== 201) {
        return problem(this.containerStatus)
      }
      const iri = this.add({ kind: 'container', parent: container, body: '', mediaType: '' })
      return new Response(null, { status: 201, headers: { Location: iri } })
    }
    const refusal = this.refuse?.(request)
    if (refusal) {
      return json({ status: 422, ...refusal }, (refusal as { status?: number }).status ?? 422)
    }
    const conformsTo = [...link.matchAll(new RegExp(`<([^>]+)>; rel="${CONFORMS_TO}"`, 'g'))].map(m => m[1]!)
    const iri = this.add({ kind: 'data', parent: container, body: request.body ?? '', mediaType: request.headers.get('Content-Type') ?? '', conformsTo })
    // As the server does: the new resource's metadata says which kinds it declares, about it by its full IRI.
    this.resources.get(`${iri}/meta`)!.body = conformsTo.map(shape => `<${iri}> <${CONFORMS_TO}> <${shape}> .`).join('\n')
    if (this.holdIndex) {
      this.unindexed.add(iri)
    }
    return new Response(null, { status: 201, headers: { Location: iri, ETag: '"1"' } })
  }

  private item(iri: string) {
    const stored = this.resources.get(iri)!
    return { id: iri, type: [stored.kind === 'container' ? 'Container' : 'DataResource'], modified: new Date(stored.modified * 1000).toISOString() }
  }

  private listingVersion(container: string): string {
    return this.members(container).map(id => `${id}@${this.resources.get(id)!.modified}`).join('|')
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': status === 200 ? 'application/json' : 'application/problem+json' } })
}

function problem(status: number): Response {
  return json({ status, title: `HTTP ${status}` }, status)
}

/** The first half of a body, and then the error a page sees when the connection is closed. */
function halfOf(answer: Response): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream({
    async pull(controller) {
      if (sent) return controller.error(new TypeError('terminated'))
      sent = true
      const whole = new Uint8Array(await answer.arrayBuffer())
      controller.enqueue(whole.subarray(0, whole.length / 2))
    },
  })
}
