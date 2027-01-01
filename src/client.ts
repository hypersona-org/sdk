import { postShare, readSharedByMe, readSharedWithMe, shareRequest } from './sharing.js'
import type { ShareOptions, SharedByMe, SharedWithMe, StartedShare } from './sharing.js'
import { atHubFile, choiceNamed, kindOf, registered, sameVersion, servedBy, slashForm } from './shape-iri.js'
import { folderTitles } from './plural.js'
import type { Authors, CreateOptions, Fetched, ListingPage, Member, Storage as StorageDescription } from './lws.js'
import type { PropertyBinding, ShapeBinding } from './shape.js'
import type { Violation } from './validate.js'
import { Lws, LwsError } from './lws.js'
import { bearerFetch } from './oauth.js'
import type { TokenSource } from './oauth.js'
import { isRdf, parseRdf } from './rdf.js'
import type { ContextLoader, Term, Triple } from './rdf.js'
import { DECIMAL, ShapeMismatchError } from './shape.js'

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const DCTERMS_TITLE = 'http://purl.org/dc/terms/title'
const JSON_LD = 'application/ld+json'
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'

export interface ClientOptions {
  /**
   * The persona's storage, as `session.connection()` gives it: `createClient({ storage: connection.storage, auth: session })`.
   * The client takes the server and the persona from it. Give either `storage`, or `base` and `persona`.
   */
  storage?: string
  /** Server base URL, for example `https://hypersona.example`. Leave out when you give `storage`. */
  base?: string
  /** Persona identifier the storage lives under. Leave out when you give `storage`. */
  persona?: string
  /** Replace global `fetch`. Whatever it attaches to requests never reaches an error message. */
  fetch?: typeof fetch
  /**
   * Hypersona token source, for example an `OAuthSession`. Its token is attached as a Bearer
   * credential to requests to `base` only; any `Authorization` header the caller's own requests
   * carry is removed, so no other party's token is forwarded.
   */
  auth?: TokenSource
  /**
   * More origins a stored document may load its JSON-LD `@context` from, such as `https://schema.org`. By default a
   * context is read only from the server's own origin (ShapeHub's address included) and `https://hypersona.org`: any
   * other context is never fetched, so a document another app or agent stored cannot make the reader's browser call a
   * host of its choosing. A context is read only at the address named: one that answers with a redirect is refused too.
   * A member whose context is not allowed is skipped as unreadable. Each entry is an absolute https URL (http only on
   * loopback and `.test` names); anything else throws a `TypeError`.
   */
  contextOrigins?: string[]
}

export interface ShapeOptions<T> {
  /**
   * Title of the folder this app kept the shape in before the server made homes. The shape's home folder, as the server
   * records it, is where the app writes; that folder stays a plain collection whose documents and folders are still
   * read. Defaults to the kind's plural and the SDK 0.1.0 title, the shape name plus `s`. Against a server
   * that keeps no homes, it is the folder used, made when absent.
   */
  container?: string
  /** Optional client-side pre-check, for example from `@hypersona-org/sdk/validate`. Never replaces server validation. */
  validate?: (document: Record<string, unknown>) => Violation[]
  /**
   * Where to remember what `shape()` found, for example `localStorage`. With it, the next `shape()` for the same
   * server, persona, shape and container title answers at once, without the catalog, the storage description and the
   * container lookup. Only addresses are kept: the container, the type search service and the shape's context. When
   * a remembered container is gone, call `forget()` on the collection and `shape()` again.
   */
  remember?: Remembered
  /**
   * Reads the shape wherever the type search finds it, with no home container: `container` is the storage root, and
   * nothing is created. For a kind that other apps or agents make, which this app only reads, changes or removes.
   */
  anywhere?: boolean
  /** Phantom, keeps T inferable. */
  _type?: T
}

/** The part of the Web Storage API that `ShapeOptions.remember` uses. `localStorage` fits. */
export interface Remembered {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/**
 * What a document says beyond the shape, as expanded JSON-LD (full IRIs as keys). Another app or agent may have stored
 * it. The SDK keeps it as read and writes it back on `update`, so changing a document never drops what it does not know:
 * - the properties the shape does not name and the node's types besides its class (`@type`);
 * - `@included`: every other node the document describes, such as a person a to-do points to, as JSON-LD 1.1
 *   included nodes;
 * - `@nested`: what each nested node holds beyond its shape, its `@id`, its types and its unknown properties, matched
 *   back to the nested value it was read with. The SDK reads it; it is never written as it is.
 */
export type Rest = Record<string, unknown[]>

/** The key in `Rest` that keeps what nested nodes hold beyond the shape. The SDK never writes it to a document. */
export const NESTED = '@nested'

/** What one nested node held beyond its shape when it was read. */
interface NestedRest {
  /** The property's name in the typed data. */
  property: string
  /** The node's typed values, as `fingerprint` prints them: how a value written back is matched to the node it came from. */
  seen: string
  /** The node's IRI, when it is named (a `#fragment` of the document, say). A blank node has none. */
  id?: string
  /** Its types, the properties the shape does not name, and the same for its own nested nodes. */
  rest: Rest
}

export interface Entity<T> {
  /** IRI of the stored resource. */
  resource: string
  /**
   * IRI of the RDF node described. A document that names its node with its own resource (`"@id": ""`, what `create`
   * writes) or leaves it a blank node, as an agent may, gets `resource`: `update` then writes `"@id": ""` back, never a
   * blank node label.
   */
  id: string
  etag: string
  data: T
  /** What the document holds outside the shape, written back on `update`. Absent when it holds nothing else. */
  rest?: Rest
  /** The document exactly as the server returned it. */
  raw: { text: string, mediaType: string }
}

export class ClientViolationError extends Error {
  readonly violations: Violation[]

  constructor(violations: Violation[]) {
    const listed = violations.map(v => `${v.path} ${v.message}`).join('; ')
    super(`The document fails the shape's JSON Schema: ${listed}`)
    this.name = 'ClientViolationError'
    this.violations = violations
  }
}

export interface ListOptions {
  /**
   * Called for each member `list` skips because it holds no node of this shape: a document of another kind, a file that
   * is not RDF, or one that cannot be parsed. Such a member never fails the listing.
   */
  skipped?: (resource: string, reason: ShapeMismatchError) => void
}

export interface Collection<T> {
  readonly container: string
  /**
   * Folders this app made before the server made homes, read as well: plain collections now, whose
   * documents stay where they are. Empty for a collection made with `in`.
   */
  readonly also: readonly string[]
  /**
   * The persona's type search service, when the storage description names one. A collection made with `in` has none,
   * since a search is not limited to one container.
   */
  readonly search?: string
  /** The persona's storage root, when `shape()` read or remembered it. */
  readonly root?: string
  /** The notification service that offers event streams, when the storage description names one. */
  readonly notifications?: string
  /**
   * The same shape in another container, for an app that keeps a shape in more than one place (a
   * to-do app with several lists). `create` writes there, and `list` reads that container's members
   * only, where the collection `shape()` returns reads the whole storage when the server can search.
   */
  in(container: string): Collection<T>
  /**
   * Reads every member. Members that hold no node of this shape's class are skipped, as are members that are not RDF
   * or cannot be parsed; `options.skipped` hears of each. A member that is of this class but invalid (missing required
   * value, text where a choice belongs) makes the call reject with a ShapeMismatchError, so stored data is never
   * silently dropped. A choice the binding does not know reads as its address (see `read`).
   * A document that is deleted while the call reads is left out.
   */
  list(options?: ListOptions): Promise<Entity<T>[]>
  /**
   * Reads one document. A choice the binding has no short name for, such as one a newer version of the shape added, reads
   * as its full address although the generated type lists the short names only. `update` writes it back unchanged.
   */
  read(resource: string): Promise<Entity<T>>
  /** Makes the entity of a document that was fetched already, such as one that came with a search. */
  readFetched(resource: string, fetched: Fetched): Promise<Entity<T>>
  /** Reads the resource again only when it changed since `etag`. */
  readIfChanged(resource: string, etag: string): Promise<Entity<T> | 'unchanged'>
  /**
   * Stores a new document. `id` is the document's `@id`. By default it is `""`, which the server resolves against the
   * new resource, so the node is the resource itself and the entity's `id` is the resource IRI. With `idempotencyKey`, sending
   * the same create again after a lost answer gives the resource the first one stored, not a second one.
   */
  create(data: T, options?: { id?: string, rest?: Rest } & CreateOptions): Promise<Entity<T>>
  /** Replaces the document with `data`, keeping the entity's `rest`: what it holds outside the shape stays. */
  update(entity: Entity<T>, data: T): Promise<Entity<T>>
  remove(entity: Entity<T>): Promise<void>
  /** The resource's metadata document, as stored. */
  metadata(resource: string): Promise<{ iri: string, text: string, mediaType: string }>
  /** Drops what `shape()` remembered for this collection, if anything, so the next `shape()` looks it up again. */
  forget(): void
}

interface Listing {
  packages: { slug: string, version: string, shapes: { iri: string, name: string, targetClass: string, context: string, schema: string }[] }[]
}

/** A container and the title its metadata gives it, when it has one. */
export interface TitledContainer {
  container: string
  title?: string
  /**
   * The shapes this folder is the home of, as the server marks it. Absent for a plain collection: a folder
   * the person or an app made, or one from before homes.
   */
  homeOf?: string[]
  /**
   * The shapes the documents in this folder declare, at any depth below it, as the server lists them. Absent
   * when it holds none. It follows the server's index, so it can be a moment behind a write.
   */
  holds?: string[]
}

/** What a container holds, read with one listing: its containers with their titles, and its other members. */
export interface Contents {
  containers: TitledContainer[]
  members: Member[]
}

export interface Client {
  /** The server base URL, without a trailing slash. */
  readonly base: string
  /** The persona the storage lives under. */
  readonly persona: string
  readonly lws: Lws
  /** The containers directly inside `parent`, each with its `dcterms:title` when it has one. */
  containers(parent: string): Promise<TitledContainer[]>
  /** The containers inside `parent` with their titles, and its other members, from one listing. */
  contents(parent: string): Promise<Contents>
  /**
   * Creates a container inside `parent` and gives it a title. The server lets a client with a grant
   * to create a shape do this; it lets that client title the container only while it is new and empty.
   */
  createContainer(parent: string, title: string, options?: CreateOptions): Promise<TitledContainer>
  /**
   * Who created a resource and who changed it last: each the person (their identifier, or that of
   * the persona the write was made in) and the app or agent
   * that wrote, read from the server's own links. A client sees them only on what it may read.
   */
  authors(resource: string): Promise<Authors>
  shape<T>(binding: ShapeBinding<T>, options?: ShapeOptions<T>): Promise<Collection<T>>
  /**
   * Asks the person to share `things` with someone (THU-1175): posts an LWS access request on the person's storage and
   * answers the page to send them to. Nothing is shared until the person confirms there; they come back to `returnTo`,
   * which `shareOutcome` reads. Needs the app's own grant token (`auth`).
   */
  share(options: ShareOptions): Promise<StartedShare>
  /**
   * What other people share with the person, as far as this app may read it, by storage and by the sharer's handle.
   * `permission` is false until the person lets the app see it, which the consent screen asks for a session with
   * `sharedWithMe: true`. Open a storage with `session.visit(storage)`.
   */
  sharedWithMe(): Promise<SharedWithMe>
  /**
   * The shares this app started, newest first, as far as its grant still reads them, each `waiting` or `accepted`.
   * A refusal is never told: it stays `waiting`. `more` is true when the oldest shares were left out.
   */
  sharedByMe(): Promise<SharedByMe>
}

export function createClient(options: ClientOptions): Client {
  const { base, persona } = whereFrom(options)
  const baseFetch: typeof fetch = options.fetch ?? ((...args) => fetch(...args))
  const doFetch: typeof fetch = options.auth ? bearerFetch(options.auth, base, baseFetch) : baseFetch
  const lws = new Lws(doFetch)
  const json = async (url: string, redirect: RequestRedirect = 'follow') => {
    const response = await doFetch(url, { cache: 'no-cache', headers: { Accept: 'application/json' }, redirect })
    // A context is read only where it is named: a redirect, even from an allowed origin, could lead anywhere, so it is
    // not followed (a browser hides where it goes) and the context is refused like one on another origin.
    if (redirect === 'manual' && (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))) {
      throw new ContextNotAllowedError(url)
    }
    if (!response.ok) {
      throw new LwsError({ status: response.status, detail: `GET ${url} answered ${response.status}` })
    }
    return response.json() as Promise<unknown>
  }
  // A context named at ShapeHub's own address (https://shapehub.org/...) is the same file on this Hypersona, which the
  // app already talks to, so every context is read here: one origin serves all the app fetches.
  const serves = (url: string) => servedBy(url, base)
  const allowed = contextOrigins(base, options.contextOrigins)
  const loadContext = cachingLoader(url => {
    const at = serves(url)
    return allowed.has(originOf(at)) ? json(at, 'manual') : Promise.reject(new ContextNotAllowedError(url))
  })

  const foldersIn = async (parent: string) => (await contents(lws, parent, loadContext)).containers

  return {
    base,
    persona,
    lws,
    containers: foldersIn,
    contents(parent) {
      return contents(lws, parent, loadContext)
    },
    async createContainer(parent, title, createOptions) {
      return createTitled(lws, parent, title, createOptions, loadContext)
    },
    authors(resource) {
      return lws.authors(resource)
    },
    async share(shareOptions) {
      const storage = `${base}/p/${encodeURIComponent(persona)}/storage`
      // Only an ask that names kinds needs the storage root; the others are built without a read.
      const root = shareOptions.things.some(thing => !('item' in thing) && !('collection' in thing)) ? (await lws.storage(base, persona)).root : storage
      return postShare(doFetch, base, persona, shareRequest(storage, root, shareOptions))
    },
    sharedWithMe() {
      return readSharedWithMe(doFetch, base, persona)
    },
    sharedByMe() {
      return readSharedByMe(doFetch, base, persona)
    },
    async shape<T>(binding: ShapeBinding<T>, shapeOptions: ShapeOptions<T> = {}): Promise<Collection<T>> {
      const title = folderTitles(binding.name, shapeOptions.container)[0]!
      const memory = shapeOptions.remember
      // The slash form, so a folder remembered before the @ form (THU-782) is still found. `.2`: an entry kept before
      // 0.5.1 holds the context at the server's own address, where ShapeHub may now list it at its own (THU-860).
      const key = `hypersona.shape.home.2 ${JSON.stringify([base, persona, slashForm(binding.iri), shapeOptions.anywhere ? '' : title])}`
      const forget = () => {
        try {
          memory?.removeItem(key)
        }
        catch {
          // Nothing kept, or nothing reachable: either way the next shape() can look it up again.
        }
      }
      const wire = (found: Found) => {
        // Every document of this shape needs its context to be read. Fetch it now, beside the first listing, instead
        // of after the first document arrives. A failure here is left to the first read that needs it.
        loadContext(found.context).catch(() => undefined)
        return collection(lws, binding, { ...found, loadContext, serves, validate: shapeOptions.validate, forget })
      }
      const remembered = recall(memory, key, base)
      if (remembered) {
        return wire(remembered)
      }
      // The catalog and the storage description do not depend on each other: ask for both at once.
      const [listing, storage] = await Promise.all([
        shared(lws, 'shapes', () => json(`${base}/shapes`) as Promise<Listing>),
        storageOf(lws, base, persona),
      ])
      const listed = listing.packages
        .filter(pkg => pkg.slug === binding.package.slug && pkg.version === binding.package.version)
        .flatMap(pkg => pkg.shapes)
        .filter(shape => shape.name === binding.name)
      // The shape IRI names the developer too, so it settles two developers' packages that share a slug. A version
      // not listed yet, because it waits for review, is found by its own address.
      const named = listed.find(shape => sameVersion(shape.iri, binding.iri))?.context
        ?? ownContext(base, binding.iri, binding.name)
        ?? listed[0]?.context
      // A document names its context as ShapeHub lists it. Listed at ShapeHub's own address, that is
      // https://shapehub.org/{developer}/{package}@X.Y.Z/{Name}.context.jsonld, the address that does not name this
      // Hypersona (THU-860); the loader reads the same file here. Listed under {base}/shapes, it stays as listed.
      const context = named === undefined ? undefined : atHubFile(named, base) ?? servedBy(named, base)
      if (context === undefined) {
        throw new LwsError({ status: 404, detail: `${base}/shapes lists no ${binding.package.slug} ${binding.package.version} package with a ${binding.name} shape` })
      }
      const folder: HomeFolder = shapeOptions.anywhere ? { container: storage.root } : await homeContainer(lws, storage, binding.iri, folderTitles(binding.name, shapeOptions.container), foldersIn)
      const found: Found = {
        context,
        container: folder.container,
        ...(folder.adopt === undefined ? {} : { adopt: folder.adopt }),
        ...(folder.also === undefined ? {} : { also: folder.also }),
        root: storage.root,
        ...(storage.search === undefined ? {} : { search: storage.search }),
        ...(storage.notifications === undefined ? {} : { notifications: storage.notifications }),
      }
      try {
        memory?.setItem(key, JSON.stringify(found))
      }
      catch {
        // A full or refused store only means the next shape() looks it up again.
      }
      return wire(found)
    },
  }
}

/**
 * The context of a shape published on this server under a developer's name, from its IRI: the version at
 * `{base}/shapes/{developer}/{package}/{version}` serves `{Name}.context.jsonld` beside it, reviewed or not. The catalog
 * lists reviewed versions only, so a developer testing their own package before review finds it this way.
 */
function ownContext(base: string, address: string, name: string): string | undefined {
  // Its files are served at the slash address: notes@1.1.0#Note reads notes/1.1.0/Note.context.jsonld. A shape named
  // at ShapeHub's own address (https://shapehub.org/{developer}/...) is the same one, read here on its Hypersona.
  const iri = registered(slashForm(address))
  const hash = iri.indexOf('#')
  if (hash < 0 || iri.slice(hash + 1) !== name) return undefined
  const version = iri.slice(0, hash)
  const path = version.startsWith(`${base}/shapes/`) ? version.slice(`${base}/shapes/`.length).split('/') : []
  return path.length === 3 && path.every(part => /^[A-Za-z0-9._-]+$/u.test(part) && !/^\.+$/u.test(part)) ? `${version}/${name}.context.jsonld` : undefined
}

/** What `shape()` looks up, and all that `remember` keeps: addresses, no data. */
interface Found {
  context: string
  container: string
  search?: string
  /** Kept since 0.1.0 with the two below; an entry kept before has neither. */
  root?: string
  notifications?: string
  /** Where to claim the shape's home before the first create, when `container` is a folder from before. */
  adopt?: string
  /** Folders this app made before homes, read as well as the home: their documents and their folders. */
  also?: string[]
}

interface Wiring extends Found {
  loadContext: ContextLoader
  /** Where this Hypersona serves a context, for one named at ShapeHub's own address; any other address as it is. */
  serves: (url: string) => string
  validate?: (document: Record<string, unknown>) => Violation[]
  forget?: () => void
}

/** True for an address on the server's own origin and under its base path, so a remembered entry cannot send data elsewhere. */
function under(base: string, address: string, originOnly = false): boolean {
  let url: URL
  let root: URL
  try {
    url = new URL(address)
    root = new URL(base)
  }
  catch {
    return false
  }
  return url.origin === root.origin && (originOnly || `${url.pathname}/`.startsWith(`${root.pathname.replace(/\/$/, '')}/`))
}

function recall(memory: Remembered | undefined, key: string, base: string): Found | undefined {
  let text: string | null | undefined
  try {
    text = memory?.getItem(key)
  }
  catch {
    return undefined
  }
  if (!text) return undefined
  try {
    const value = JSON.parse(text) as Partial<Found>
    const optional = (address: unknown) => address === undefined || (typeof address === 'string' && under(base, address))
    if (typeof value.context === 'string' && typeof value.container === 'string'
      && under(base, servedBy(value.context, base), true) && under(base, value.container)
      && optional(value.search) && optional(value.root) && optional(value.notifications) && optional(value.adopt)
      && addresses(value.also, base)) {
      return {
        context: value.context,
        container: value.container,
        ...(value.search === undefined ? {} : { search: value.search }),
        ...(value.root === undefined ? {} : { root: value.root }),
        ...(value.notifications === undefined ? {} : { notifications: value.notifications }),
        ...(value.adopt === undefined ? {} : { adopt: value.adopt }),
        ...(value.also === undefined ? {} : { also: value.also }),
      }
    }
  }
  catch {
    // Not what shape() wrote: look it up again.
  }
  return undefined
}

/** True when `also` is absent or a list of addresses under `base`. */
function addresses(also: unknown, base: string): boolean {
  return also === undefined || (Array.isArray(also) && also.every(address => typeof address === 'string' && under(base, address)))
}

function collection<T>(lws: Lws, binding: ShapeBinding<T>, wiring: Wiring): Collection<T> {
  const adopted = adopting(lws, binding.iri, wiring.container, wiring.adopt, wiring.forget)
  const document = (data: T, id: string, rest: Rest | undefined): Record<string, unknown> => {
    const fields = data as Record<string, unknown>
    const types = rest?.['@type'] ?? []
    const body: Record<string, unknown> = { '@context': wiring.context, '@id': id, '@type': types.length === 0 ? binding.name : [binding.name, ...types] }
    for (const [iri, values] of Object.entries(rest ?? {})) {
      if (iri !== '@type' && iri !== NESTED) body[iri] = values
    }
    const nested = nestedOf(rest)
    for (const [name, property] of Object.entries(binding.properties)) {
      if (fields[name] !== undefined) {
        body[name] = property.kind === 'node' ? nodesOf(property, fields[name], nested.filter(entry => entry.property === name)) : fields[name]
      }
    }
    return body
  }

  /** `before` is the data the document held: a choice it holds that the binding does not know is not refused when it is written back. */
  const write = (data: T, id: string, rest?: Rest, before?: T): { text: string } => {
    const body = document(data, id, rest)
    const unknown = unknownChoices(binding.properties, before)
    const violations = [...tooShort(binding, body), ...notDecimal(binding, body),
      ...(wiring.validate?.(body) ?? []).filter(violation => !unknown.has(valueAt(body, violation.path)))]
    if (violations.length > 0) {
      throw new ClientViolationError(violations)
    }
    return { text: JSON.stringify(body) }
  }

  /**
   * The statements of a member. A member that is not RDF holds no node of this shape (`not-this-shape`): an agent may
   * drop a note or a picture in the folder, and one such member must not stop the listing. One that cannot be
   * parsed now, broken or with a context on another site that does not load, is `unreadable`: `list` skips it too, and
   * sync keeps the row it holds for it. A context on the server's own origin that fails to load for another reason than
   * its absence (offline, a server error) is not the member's fault, so that error is thrown as it is.
   */
  const triplesOf = async (resource: string, fetched: Fetched): Promise<Triple[]> => {
    if (!isRdf(fetched.mediaType)) {
      throw new ShapeMismatchError('not-this-shape', `${resource} is ${fetched.mediaType}, not RDF`)
    }
    const own = originOf(wiring.serves(wiring.context))
    let failed: { error: unknown } | undefined
    const load: ContextLoader = url => wiring.loadContext(url).catch((error: unknown) => {
      const absent = error instanceof ContextNotAllowedError || (error instanceof LwsError && [400, 404, 410].includes(error.status))
      if (originOf(wiring.serves(url)) === own && !absent) failed ??= { error }
      throw error
    })
    try {
      return await parseRdf(fetched.text, fetched.mediaType, resource, load)
    }
    catch (error) {
      if (failed !== undefined) throw failed.error
      throw new ShapeMismatchError('unreadable', `${resource} cannot be read as RDF: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const parse = async (resource: string, fetched: Fetched): Promise<Entity<T>> => {
    const triples = await triplesOf(resource, fetched)
    const nodes = triples.filter(t => t.predicate === RDF_TYPE && t.object.value === binding.targetClass).map(t => t.subject)
    // The node that is the resource itself, when there is one; else the first. Any other stays in `rest`.
    const node = nodes.find(found => found.kind === 'iri' && found.value === resource) ?? nodes[0]
    if (!node) {
      throw new ShapeMismatchError('not-this-shape', `${resource} holds no ${binding.targetClass} node`)
    }
    const data = readNode(triples, node, binding.properties, resource)
    const rest = restOf(triples, node, binding, resource)
    return {
      resource, id: node.kind === 'blank' ? resource : node.value, etag: fetched.etag, data: data as T,
      ...(rest === undefined ? {} : { rest }),
      raw: { text: fetched.text, mediaType: fetched.mediaType },
    }
  }

  const read = async (resource: string) => parse(resource, await lws.read(resource))

  /**
   * The rest of a document just written, read from what was sent: nested nodes are matched to the values written, so
   * the next update matches them again. `before` when that text cannot be read, which does not happen for what `write`
   * makes.
   */
  const written = async (resource: string, text: string, before: Rest | undefined): Promise<Rest | undefined> => {
    try {
      return (await parse(resource, { text, mediaType: JSON_LD, etag: '' })).rest
    }
    catch {
      return before
    }
  }

  return {
    container: wiring.container,
    also: wiring.also ?? [],
    ...(wiring.search === undefined ? {} : { search: wiring.search }),
    ...(wiring.root === undefined ? {} : { root: wiring.root }),
    ...(wiring.notifications === undefined ? {} : { notifications: wiring.notifications }),
    in(container) {
      const { adopt: _home, also: _before, ...elsewhere } = wiring
      return collection(lws, binding, { ...elsewhere, container, search: undefined })
    },
    read,
    readFetched: parse,
    async readIfChanged(resource, etag) {
      const fetched = await lws.readIfChanged(resource, etag)
      return fetched === 'unchanged' ? fetched : parse(resource, fetched)
    },
    async list(listOptions = {}) {
      return readMembers(
        () => wiring.search ? lws.search(wiring.search, { [CONFORMS_TO]: [kindOf(binding.iri)] }) : lws.list(wiring.container),
        read,
        error => error.code === 'not-this-shape' || error.code === 'unreadable',
        listOptions,
      )
    },
    async create(data, createOptions = {}) {
      const { text } = write(data, createOptions.id ?? '', createOptions.rest)
      const created = await lws.create(await adopted(), text, JSON_LD, [binding.iri],
        createOptions.idempotencyKey === undefined ? {} : { idempotencyKey: createOptions.idempotencyKey })
      const id = createOptions.id === undefined || createOptions.id === '' ? created.iri : createOptions.id
      return { resource: created.iri, id, etag: created.etag, data, ...kept(await written(created.iri, text, createOptions.rest)), raw: { text, mediaType: JSON_LD } }
    },
    async update(entity, data) {
      // Nodes of this document are written as `#fragments` of it, as they would be in a new one.
      const { text } = write(data, entity.id === entity.resource ? '' : entity.id, entity.rest === undefined ? undefined : restFor(entity.rest, entity.resource), entity.data)
      const etag = await lws.replace(entity.resource, text, JSON_LD, entity.etag, [binding.iri])
      return { resource: entity.resource, id: entity.id, etag, data, ...kept(await written(entity.resource, text, entity.rest)), raw: { text, mediaType: JSON_LD } }
    },
    async remove(entity) {
      await lws.remove(entity.resource, entity.etag)
    },
    async metadata(resource) {
      const iri = await lws.describedBy(resource)
      const fetched = await lws.read(iri)
      return { iri, text: fetched.text, mediaType: fetched.mediaType }
    },
    forget() {
      wiring.forget?.()
    },
  }
}

/**
 * A nested node as JSON-LD, with its properties under their full IRIs. The shape's context defines its own terms only
 * inside a node of its type, and a nested node the SDK makes carries no type, so short names would not expand there.
 * A node read before gets back what `kept` holds for it: its `@id`, its types and the properties the shape does not
 * name.
 */
function nodesOf(property: PropertyBinding, value: unknown, kept: readonly NestedRest[] = []): unknown {
  const values = property.many && Array.isArray(value) ? value : [value]
  const matched = matchKept(property, values, kept)
  const nodes = values.map((item, index) => nodeOf(property, item, matched[index]))
  return property.many && Array.isArray(value) ? nodes : nodes[0]
}

function nodeOf(property: PropertyBinding, item: unknown, kept: NestedRest | undefined): Record<string, unknown> {
  const fields = item as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (kept?.id !== undefined) out['@id'] = kept.id
  // A binding that names the nested shape writes the node as the top-level one is written: typed with the shape's term,
  // so the context's short names for it apply, and with plain values. One generated before writes full IRIs, untyped.
  const typed = property.node
  if (typed !== undefined) out['@type'] = typeOf(typed.name, kept)
  for (const [iri, values] of Object.entries(kept?.rest ?? {})) {
    if (iri !== NESTED && (typed === undefined || iri !== '@type')) out[iri] = values
  }
  const inner = nestedOf(kept?.rest)
  for (const [name, nested] of Object.entries(property.properties ?? {})) {
    const field = fields[name]
    if (field === undefined) continue
    const [key, value] = typed === undefined ? untypedEntry(name, nested, field, inner) : typedEntry(name, nested, field, inner)
    out[key] = value
  }
  return out
}

/** The `@type` of a typed nested node: the shape's term, then any other type the stored node had. */
function typeOf(name: string, kept: NestedRest | undefined): unknown {
  const keptTypes = (kept?.rest?.['@type'] ?? [])
  return keptTypes.length === 0 ? name : [name, ...keptTypes]
}

/** A field of a typed nested node: its short name and its plain value, which the context coerces. */
function typedEntry(name: string, nested: PropertyBinding, field: unknown, inner: readonly NestedRest[]): [string, unknown] {
  if (nested.kind !== 'node') return [name, field]
  return [name, nodesOf(nested, field, inner.filter(entry => entry.property === name))]
}

/** A field of an untyped nested node: its full IRI and expanded values, as SDK 0.5.1 writes it. */
function untypedEntry(name: string, nested: PropertyBinding, field: unknown, inner: readonly NestedRest[]): [string, unknown] {
  if (nested.kind === 'node') {
    const nodes = nodesOf(nested, field, inner.filter(entry => entry.property === name))
    return [nested.iri, Array.isArray(nodes) ? nodes : [nodes]]
  }
  const values = nested.many && Array.isArray(field) ? field : [field]
  return [nested.iri, values.map(entry => expanded(nested, entry))]
}

/**
 * Which kept node each written value came from. A value equal to one read takes that node. A single-valued property
 * whose value changed keeps its node, since an edit in place is all that can mean. A changed value among several is
 * written as new: it may replace another node rather than edit it, and the replacement must not take the old node's
 * id and facts.
 */
function matchKept(property: PropertyBinding, values: readonly unknown[], kept: readonly NestedRest[]): (NestedRest | undefined)[] {
  const matched: (NestedRest | undefined)[] = values.map(() => undefined)
  const free = [...kept]
  values.forEach((value, index) => {
    const seen = fingerprint(property.properties ?? {}, value)
    const at = free.findIndex(entry => entry.seen === seen)
    if (at >= 0) {
      matched[index] = free[at]
      free.splice(at, 1)
    }
  })
  if (!property.many && values.length === 1 && matched[0] === undefined && free.length === 1) {
    matched[0] = free[0]
  }
  return matched
}

/** The typed values of a nested node as one string, the same for the node read and for that value written back unchanged. */
function fingerprint(properties: Readonly<Record<string, PropertyBinding>>, value: unknown): string {
  const fields = (value ?? {}) as Record<string, unknown>
  const entries = Object.keys(properties).sort((one, other) => one.localeCompare(other)).flatMap((name) => {
    const field = fields[name]
    const property = properties[name]!
    if (field === undefined) return []
    const one = (entry: unknown) => property.kind === 'node' ? fingerprint(property.properties ?? {}, entry) : entry
    return [[name, property.many && Array.isArray(field) ? field.map(one) : one(field)]]
  })
  return JSON.stringify(entries)
}

function nestedOf(rest: Rest | undefined): NestedRest[] {
  return (rest?.[NESTED] ?? []) as NestedRest[]
}

const XSD = 'http://www.w3.org/2001/XMLSchema#'

/** One value in expanded JSON-LD, typed as the shape says, since no context coerces it. */
function expanded(property: PropertyBinding, value: unknown): unknown {
  switch (property.kind) {
    case 'iri':
      return { '@id': value }
    case 'date':
      return { '@value': value, '@type': `${XSD}date` }
    case 'dateTime':
      return { '@value': value, '@type': `${XSD}dateTime` }
    case 'decimal':
      return { '@value': value, '@type': `${XSD}decimal` }
    case 'enum':
      return { '@id': property.values?.[value as string] ?? value }
    case 'node':
      return nodeOf(property, value, undefined)
    default:
      return { '@value': value }
  }
}

/** The values of `properties` on `node`, as the typed API shows them. */
function readNode(triples: Triple[], node: Term, properties: Readonly<Record<string, PropertyBinding>>, resource: string): Record<string, unknown> {
  const objects = (iri: string) => triples.filter(t => t.subject.kind === node.kind && t.subject.value === node.value && t.predicate === iri).map(t => t.object)
  const data: Record<string, unknown> = {}
  for (const [name, property] of Object.entries(properties)) {
    const found = objects(property.iri)
    if (found.length === 0) {
      if (property.required) {
        throw new ShapeMismatchError('missing-required', `${resource} has no value for required property ${name}`)
      }
      continue
    }
    const decoded = found.map(object => property.kind === 'node'
      ? readNode(triples, object, property.properties ?? {}, resource)
      : decode(name, property, object, resource))
    data[name] = property.many ? decoded : decoded[0]
  }
  return data
}

function kept(rest: Rest | undefined): { rest?: Rest } {
  return rest === undefined || Object.keys(rest).length === 0 ? {} : { rest }
}

/**
 * What the document says beyond the shape, as expanded JSON-LD: the properties of `node` the shape does not name, its
 * types other than the shape's class, what each nested node holds beyond its shape (`@nested`), and every other node
 * the document describes (`@included`). A blank node a node points to is kept with everything it says. So an update
 * writes back every statement it read.
 */
function restOf<T>(triples: Triple[], node: Term, binding: ShapeBinding<T>, resource: string): Rest | undefined {
  const keyOf = (term: Term) => `${term.kind} ${term.value}`
  const covered = new Set<string>()
  const bySubject = new Map<string, Triple[]>()
  for (const t of triples) {
    const key = keyOf(t.subject)
    const found = bySubject.get(key)
    if (found === undefined) bySubject.set(key, [t])
    else found.push(t)
  }
  const about = (subject: Term) => bySubject.get(keyOf(subject)) ?? []
  const value = (object: Term, seen: Set<string>): unknown => {
    switch (object.kind) {
      case 'iri':
        return { '@id': object.value }
      case 'literal':
        if (object.language !== undefined) return { '@value': object.value, '@language': object.language }
        return object.datatype === `${XSD}string` ? { '@value': object.value } : { '@value': object.value, '@type': object.datatype }
      case 'blank':
        // The document's own node is written with `"@id": ""` when it was blank, so a link to it names the resource.
        if (keyOf(object) === keyOf(node)) return { '@id': resource }
        // A blank node that points back to one it is inside cannot be embedded; it is left out rather than looped on.
        return seen.has(keyOf(object)) ? {} : described(object, {}, new Set([...seen, keyOf(object)]), undefined)
    }
  }
  /** What a nested node of the shape holds beyond it, or undefined when it holds nothing more and has no IRI. */
  const nestedRest = (object: Term, name: string, property: PropertyBinding, seen: Set<string>): NestedRest | undefined => {
    if (property.kind !== 'node' || object.kind === 'literal' || seen.has(keyOf(object))) return undefined
    const inner = property.properties ?? {}
    // The nested shape's own class is what a typed binding writes again; it is not kept, as the top-level class is not.
    const rest = described(object, inner, new Set([...seen, keyOf(object)]), property.node?.targetClass)
    const entry: NestedRest = { property: name, seen: fingerprint(inner, readNode(triples, object, inner, resource)), rest }
    if (object.kind === 'iri') entry.id = object.value
    return entry.id !== undefined || Object.keys(rest).length > 0 ? entry : undefined
  }
  const add = (out: Rest, key: string, entry: unknown) => {
    const values = out[key] ?? []
    values.push(entry)
    out[key] = values
  }
  /** What `subject` says beyond `properties`; a nested node among them gets its own entry under `@nested`. */
  const described = (subject: Term, properties: Readonly<Record<string, PropertyBinding>>, seen: Set<string>, ownClass: string | undefined): Rest => {
    covered.add(keyOf(subject))
    const named = new Map(Object.entries(properties).map(([name, property]) => [property.iri, { name, property }]))
    const out: Rest = {}
    for (const t of about(subject)) {
      const shaped = named.get(t.predicate)
      if (shaped !== undefined) {
        const entry = nestedRest(t.object, shaped.name, shaped.property, seen)
        if (entry !== undefined) add(out, NESTED, entry)
      }
      else if (t.predicate === RDF_TYPE && t.object.kind === 'iri') {
        if (t.object.value !== ownClass) add(out, '@type', t.object.value)
      }
      else {
        add(out, t.predicate, value(t.object, seen))
      }
    }
    return out
  }
  const rest = described(node, binding.properties, new Set([keyOf(node)]), binding.targetClass)

  // Every other node: a named one, and a blank one nothing points to (one something points to is embedded there).
  const subjects = [...new Map(triples.map(t => [keyOf(t.subject), t.subject])).values()]
  const pointedTo = new Set(triples.filter(t => t.object.kind === 'blank').map(t => keyOf(t.object)))
  const included: unknown[] = []
  for (const subject of subjects.filter(found => found.kind === 'iri')) {
    if (covered.has(keyOf(subject))) continue
    included.push({ '@id': subject.value, ...described(subject, {}, new Set([keyOf(subject)]), undefined) })
  }
  for (const subject of subjects.filter(found => found.kind === 'blank')) {
    if (covered.has(keyOf(subject)) || pointedTo.has(keyOf(subject))) continue
    included.push(described(subject, {}, new Set([keyOf(subject)]), undefined))
  }
  if (included.length > 0) rest['@included'] = included
  return Object.keys(rest).length === 0 ? undefined : rest
}

/**
 * `rest` read from `resource`, for a copy of that document: an address in it that is `resource` or one of its
 * `#fragments` becomes relative, so it names the copy, as it named the original (a move keeps `#alice` its own).
 */
export function restFor(rest: Rest, resource: string): Rest {
  const relative = (iri: string) => {
    if (iri === resource) return ''
    return iri.startsWith(`${resource}#`) ? iri.slice(resource.length) : iri
  }
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') return key === '@id' || key === 'id' ? relative(value) : value
    if (Array.isArray(value)) return value.map(entry => walk(entry))
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, walk(entry, name)]))
    }
    return value
  }
  return walk(rest) as Rest
}

/** The origin of an absolute URL, or the text itself when it is not one. */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  }
  catch {
    return url
  }
}

/** The `minLength` a binding carries is checked here, so the constraint is not lost between the shape and the write. */
function tooShort<T>(binding: ShapeBinding<T>, body: Record<string, unknown>): Violation[] {
  return Object.entries(binding.properties).flatMap(([name, property]) => {
    const minLength = property.minLength
    if (minLength === undefined) return []
    // A property with several values is checked value by value.
    const values: unknown[] = Array.isArray(body[name]) ? body[name] : [body[name]]
    return values.some(value => typeof value === 'string' && [...value].length < minLength)
      ? [{ path: name, message: `must NOT have fewer than ${minLength} characters` }]
      : []
  })
}

/** A `decimal` is text such as "12.50". Anything else, a JavaScript number too, is refused here before it is sent. */
function notDecimal<T>(binding: ShapeBinding<T>, body: Record<string, unknown>): Violation[] {
  return Object.entries(binding.properties).flatMap(([name, property]) => {
    if (property.kind !== 'decimal' || body[name] === undefined) return []
    const values: unknown[] = Array.isArray(body[name]) ? body[name] : [body[name]]
    return values.every(value => typeof value === 'string' && DECIMAL.test(value))
      ? []
      : [{ path: name, message: 'must be a decimal written as text, such as "12.50"' }]
  })
}

/**
 * The server and the persona a client talks to: from `storage`, the address `connection()` gives
 * (`{base}/p/{persona}/storage`), or from `base` and `persona`.
 */
function whereFrom(options: ClientOptions): { base: string, persona: string } {
  const storage = options.storage?.trim()
  if (storage) {
    if (options.base !== undefined || options.persona !== undefined) {
      throw new TypeError('createClient takes storage, or base and persona, not both')
    }
    return fromStorage(storage)
  }
  if (options.base === undefined || options.persona === undefined) {
    throw new TypeError('createClient needs storage, or base and persona')
  }
  return { base: trimTrailingSlashes(options.base.trim()), persona: options.persona.trim() }
}

const STORAGE_PATH = /^(.*)\/p\/([^/]+)\/storage\/?$/

function fromStorage(storage: string): { base: string, persona: string } {
  let url: URL
  try {
    url = new URL(storage)
  }
  catch {
    throw new TypeError(`createClient: storage is not an absolute URL: ${storage}`)
  }
  const found = STORAGE_PATH.exec(url.pathname)
  if (!found || url.search || url.hash) {
    throw new TypeError(`createClient: storage is not a Hypersona storage address ({base}/p/{persona}/storage): ${storage}`)
  }
  let persona: string
  try {
    persona = decodeURIComponent(found[2]!)
  }
  catch {
    persona = ''
  }
  if (!persona || persona.includes('/')) {
    throw new TypeError(`createClient: storage names no valid persona: ${storage}`)
  }
  return { base: trimTrailingSlashes(url.origin + found[1]), persona }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') {
    end--
  }
  return value.slice(0, end)
}

function decode(name: string, property: PropertyBinding, object: Term, resource: string): unknown {
  const { value } = object
  switch (property.kind) {
    case 'string':
    case 'date':
    case 'dateTime':
    case 'decimal':
    case 'iri':
      return value
    case 'boolean':
      return value === 'true' || value === '1'
    case 'integer':
    case 'number':
      return Number(value)
    case 'enum': {
      const short = choiceNamed(property.values ?? {}, value)
      if (short !== undefined) return short
      // An address the binding does not know may be a choice of a newer version: the item stays, with the address as its value.
      if (object.kind !== 'iri') {
        throw new ShapeMismatchError('outside-enumeration', `${resource} holds ${value} for ${name}, which is no choice of the shape's enumeration`)
      }
      return value
    }
    default:
      throw new Error(`${name} has unknown kind ${property.kind}`)
  }
}

/** The choices in `data` that the binding has no short name for, so `decode` gave their address. */
function unknownChoices(properties: Readonly<Record<string, PropertyBinding>>, data: unknown): Set<unknown> {
  const fields = (data ?? {}) as Record<string, unknown>
  return new Set(Object.entries(properties).flatMap(([name, property]) => {
    const values = [fields[name]].flat().filter(value => value !== undefined)
    if (property.kind === 'node') return values.flatMap(value => [...unknownChoices(property.properties ?? {}, value)])
    return property.kind === 'enum' ? values.filter(value => !Object.hasOwn(property.values ?? {}, value as string)) : []
  }))
}

/** The value a violation's `path` points at, such as `actionStatus` or `steps/0/unit`. */
function valueAt(body: Record<string, unknown>, path: string): unknown {
  return path.split('/').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], body)
}

/** What each client is asking the server now, for the kinds that are opened meanwhile. */
const lookups = new WeakMap<Lws, Map<string, Promise<unknown>>>()

/**
 * One answer for every kind that asks the same while the question is out. An app opens all its kinds at once, and each
 * needs the catalog, the storage description and the folders of the storage: asked per kind, that is several hundred
 * requests before the first row (THU-1209). Nothing is kept once the answer is in, so a later look asks again.
 */
function shared<T>(lws: Lws, question: string, ask: () => Promise<T>): Promise<T> {
  const asking = lookups.get(lws) ?? new Map<string, Promise<unknown>>()
  lookups.set(lws, asking)
  const under = asking.get(question)
  if (under !== undefined) return under as Promise<T>
  const answer = ask().finally(() => {
    if (asking.get(question) === answer) asking.delete(question)
  })
  asking.set(question, answer)
  return answer
}

/** The storage description, asked once for all kinds opened together. */
export function storageOf(lws: Lws, base: string, persona: string): Promise<StorageDescription> {
  return shared(lws, 'storage', () => lws.storage(base, persona))
}

/** The folder an app keeps a shape in, and what it still owes the server before it writes there. */
export interface HomeFolder {
  container: string
  /**
   * The home-folder address to claim the shape's home at before the first document goes in. Set when the shape had no
   * home yet and `container` is the app's own folder from before: opening writes nothing, the first create makes the
   * server's home and writes there.
   */
  adopt?: string
  /** The app's folders from before homes, other than `container`: plain collections, read as well. */
  also?: string[]
}

/**
 * The shape's home folder for this app. The server's record wins, and only the server makes a home: an empty
 * folder titled with the kind's plural. A folder this app made before, found once by one of `titles`, stays a plain
 * collection that is still read. With no home yet, the app reads that folder and the first create claims the home.
 * A grant without CREATE on the shape, or a server that keeps no homes, falls back to the folder titled `titles[0]`
 * (or an earlier title), made when absent.
 *
 * `foldersIn` is the client's own `containers`: kinds that open together share the listing, so it cannot read titles
 * with less than any of them needs.
 */
export async function homeContainer(lws: Lws, storage: StorageDescription, shape: string, titles: string[], foldersIn: Client['containers']): Promise<HomeFolder> {
  // The folders from before: those titled as the app named them, and every collection the server says holds the kind.
  const before = (containers: TitledContainer[]): string[] => [...new Set([
    ...titles.flatMap(title => containers.filter(container => container.title === title).map(container => container.container)),
    ...containers.filter(container => container.holds?.some(held => sameKind(held, shape))).map(container => container.container),
  ])]
  // The folder the server marks as the home (THU-761): the home even where the homes endpoint does not answer.
  const marked = (containers: TitledContainer[]): string | undefined =>
    containers.find(container => container.homeOf?.some(held => sameVersion(held, shape)))?.container
  const listing = shared(lws, `folders ${storage.root}`, () => foldersIn(storage.root))
  if (storage.homes === undefined) {
    const containers = await listing
    return { container: marked(containers) ?? before(containers)[0] ?? (await createTitled(lws, storage.root, titles[0]!)).container }
  }
  const [answered, containers] = await Promise.all([lws.home(storage.homes, shape), listing])
  const home = answered ?? marked(containers)
  const earlier = before(containers)
  if (home !== undefined) {
    const also = earlier.filter(container => container !== home)
    return { container: home, ...(also.length === 0 ? {} : { also }) }
  }
  if (earlier.length > 0) {
    const [first, ...rest] = earlier
    return { container: first!, adopt: storage.homes, ...(rest.length === 0 ? {} : { also: rest }) }
  }
  const claimed = await lws.claimHome(storage.homes, shape)
  return { container: claimed ?? (await createTitled(lws, storage.root, titles[0]!)).container }
}

/** True when two shape IRIs name the same kind: the same IRI, or versions of one shape that share a major version. */
function sameKind(one: string, other: string): boolean {
  // Either spelling: todo@1.5.0#Todo or todo/1.5.0#Todo (THU-782).
  // Either address of the package: https://shapehub.org/hypersona/todo or https://hypersona.org/shapehub/todo.
  const major = (iri: string) => registered(slashForm(iri)).replace(/\/(\d+)\.\d+\.\d+(?=#|$)/, '/$1')
  return one === other || major(one) === major(other)
}

/**
 * Claims the shape's home once, before the first document goes in, and answers where that document goes: the home the
 * server answers, or `container` when the claim is refused. `moved` hears of the new home, so a remembered entry is
 * looked up again and the folder from before becomes one of the folders read as well.
 */
export function adopting(lws: Lws, shape: string, container: string, adopt: string | undefined, moved?: () => void): () => Promise<string> {
  let claimed: Promise<string> | undefined
  return () => {
    if (adopt === undefined) return Promise.resolve(container)
    claimed ??= lws.claimHome(adopt, shape).then(home => {
      if (home !== undefined && home !== container) moved?.()
      return home ?? container
    }, () => container)
    return claimed
  }
}

export async function findOrCreateContainer(lws: Lws, root: string, title: string, loadContext: ContextLoader): Promise<string> {
  const found = (await contents(lws, root, loadContext)).containers.find(container => container.title === title)
  return found?.container ?? (await createTitled(lws, root, title)).container
}

/** At most this many requests of one batch are in flight at once, so a long listing does not flood the server. */
export const PARALLEL = 6

/**
 * Reads each document the listing or search `look` finds, without the ones `skips` leaves out. A document that answers
 * `404` can be deleted between the two, or be kept from the app: `look` is asked once more, and one it no longer names is
 * left out. One it still names makes the call fail, so stored data is never silently dropped.
 */
export async function readMembers<E>(
  look: () => Promise<ListingPage[]>,
  read: (resource: string) => Promise<E>,
  skips: (error: ShapeMismatchError) => boolean,
  options: ListOptions,
): Promise<E[]> {
  const named = async (): Promise<Member[]> => (await look()).flatMap(page => page.items).filter(item => !item.type.includes('Container'))
  const missing = new Map<string, LwsError>()
  const found = await inParallel(await named(), async (member): Promise<{ entity: E } | undefined> => {
    try {
      return { entity: await read(member.id) }
    }
    catch (error) {
      if (error instanceof ShapeMismatchError && skips(error)) {
        options.skipped?.(member.id, error)
        return undefined
      }
      if (!(error instanceof LwsError) || (error.status !== 404 && error.status !== 410)) throw error
      missing.set(member.id, error)
      return undefined
    }
  })
  if (missing.size > 0) {
    const kept = (await named()).map(member => missing.get(member.id)).find(error => error !== undefined)
    if (kept !== undefined) throw kept
  }
  return found.flatMap(each => each === undefined ? [] : [each.entity])
}

/**
 * Maps every item with at most `PARALLEL` calls in flight, and keeps the order of `items`. Each request waits a full
 * round trip, so reading a listing's members one after another makes a page wait for the sum of them.
 */
export async function inParallel<I, O>(items: readonly I[], map: (item: I) => Promise<O>): Promise<O[]> {
  const results: O[] = Array.from({ length: items.length })
  let next = 0
  // Each worker takes the next item when its last one is done, until none are left.
  const worker = async (): Promise<void> => {
    if (next >= items.length) return
    const index = next++
    results[index] = await map(items[index]!)
    return worker()
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker))
  return results
}

async function contents(lws: Lws, parent: string, loadContext: ContextLoader): Promise<Contents> {
  const items = (await lws.list(parent)).flatMap(page => page.items)
  const containers = await inParallel(items.filter(item => item.type.includes('Container')), async (member): Promise<TitledContainer> => {
    const { describedBy, homeOf, holds } = await lws.head(member.id)
    const title = await titleOf(lws, member.id, describedBy, loadContext)
    return {
      container: member.id,
      ...(title === undefined ? {} : { title }),
      ...(homeOf.length === 0 ? {} : { homeOf }),
      ...(holds.length === 0 ? {} : { holds }),
    }
  })
  return { containers, members: items.filter(item => !item.type.includes('Container')) }
}

/** The server made or found the container of a create, and refuses its title, or the container was removed since. */
export class ContainerLostError extends LwsError {}

/** For a container that was made just now: its metadata is empty, so there is no context to load. */
const noContext: ContextLoader = iri => Promise.reject(new ContextNotAllowedError(iri))

/**
 * Creates a container and titles it. The server takes the title once, while the container is new and empty. With an
 * `idempotencyKey` it can be one that an earlier try made: a title it has by now stays, whoever gave it.
 */
async function createTitled(lws: Lws, parent: string, title: string, options: CreateOptions = {}, loadContext: ContextLoader = noContext): Promise<{ container: string, title: string }> {
  const container = await lws.createContainer(parent, options)
  const given = await giveTitle(lws, container, title, loadContext).catch((error: unknown) => {
    if (error instanceof LwsError && (error.status === 403 || error.status === 404)) throw new ContainerLostError(error.problem)
    throw error
  })
  // A listing still under way may have missed this folder: whoever looks from here on asks again.
  lookups.delete(lws)
  return { container, title: given }
}

/** Titles a container that has no title, and answers the title it has then. */
async function giveTitle(lws: Lws, container: string, title: string, loadContext: ContextLoader): Promise<string> {
  const metadata = await lws.describedBy(container)
  const current = await lws.read(metadata)
  const known = await titleIn(current, container, metadata, loadContext)
  if (known !== undefined) return known
  try {
    await lws.replace(metadata, `<${container}> <${DCTERMS_TITLE}> ${JSON.stringify(title)} .\n`, 'text/turtle', current.etag)
    return title
  }
  catch (error) {
    // Another tab can have titled it in between.
    const now = error instanceof LwsError ? await titleOf(lws, container, metadata, loadContext).catch(() => undefined) : undefined
    if (now === undefined) throw error
    return now
  }
}

async function titleOf(lws: Lws, container: string, metadata: string, loadContext: ContextLoader): Promise<string | undefined> {
  return titleIn(await lws.read(metadata), container, metadata, loadContext)
}

async function titleIn(fetched: Fetched, container: string, metadata: string, loadContext: ContextLoader): Promise<string | undefined> {
  if (fetched.text.trim() === '') {
    return undefined
  }
  try {
    const triples = await parseRdf(fetched.text, fetched.mediaType, metadata, loadContext)
    return triples.find(t => t.subject.value === container && t.predicate === DCTERMS_TITLE)?.object.value
  }
  catch {
    return undefined
  }
}

/**
 * The origins a JSON-LD context may be read from: the server's own, Hypersona's site, and those the app adds. An added
 * entry must be an absolute https URL (http only on loopback and `.test` names), or it throws a `TypeError`.
 */
export function contextOrigins(base: string, more: string[] = []): Set<string> {
  return new Set([base, HYPERSONA_SITE, ...more.map(contextOrigin)].map(originOf))
}

function contextOrigin(entry: string): string {
  let url: URL
  try {
    url = new URL(entry)
  }
  catch {
    throw new TypeError(`contextOrigins takes absolute URLs, such as https://schema.org, not ${JSON.stringify(entry)}`)
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname.endsWith('.test')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new TypeError(`contextOrigins takes https origins, not ${JSON.stringify(entry)}`)
  }
  return url.origin
}

const HYPERSONA_SITE = 'https://hypersona.org'

/** A document names a JSON-LD context on an origin the client does not read contexts from; it was not fetched. */
export class ContextNotAllowedError extends Error {
  readonly url: string

  constructor(url: string) {
    super(`The context ${url} is not on an origin this client reads contexts from`)
    this.name = 'ContextNotAllowedError'
    this.url = url
  }
}

function cachingLoader(json: (url: string) => Promise<unknown>): ContextLoader {
  const cache = new Map<string, Promise<unknown>>()
  return url => {
    if (!cache.has(url)) {
      cache.set(url, json(url).catch(error => {
        cache.delete(url)
        throw error
      }))
    }
    return cache.get(url)!
  }
}
