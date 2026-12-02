import { kindOf, sameVersion, slashForm } from './shape-iri.js'
import { folderTitles } from './plural.js'
import type { CreateOptions, Fetched, ListingPage, Member, Storage as StorageDescription } from './lws.js'
import type { PropertyBinding, ShapeBinding } from './shape.js'
import type { Violation } from './validate.js'
import { Lws, LwsError } from './lws.js'
import { bearerFetch } from './oauth.js'
import type { TokenSource } from './oauth.js'
import { parseRdf } from './rdf.js'
import type { ContextLoader, Term, Triple } from './rdf.js'
import { ShapeMismatchError } from './shape.js'

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const DCTERMS_TITLE = 'http://purl.org/dc/terms/title'
const JSON_LD = 'application/ld+json'
const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'

export interface ClientOptions {
  /** Server base URL, for example `https://hypersona.example`. */
  base: string
  /** Persona identifier the storage lives under. */
  persona: string
  /** Replace global `fetch`. Whatever it attaches to requests never reaches an error message. */
  fetch?: typeof fetch
  /**
   * Hypersona token source, for example an `OAuthSession`. Its token is attached as a Bearer
   * credential to requests to `base` only; any `Authorization` header the caller's own requests
   * carry is removed, so no other party's token is forwarded.
   */
  auth?: TokenSource
}

export interface ShapeOptions<T> {
  /**
   * Title of the folder this app kept the shape in before the server made homes. The shape's home folder, as the server
   * records it, is where the app writes; that folder stays a plain collection whose documents and folders are still
   * read (THU-759). Defaults to the kind's plural and the SDK 0.1.0 title, the shape name plus `s`. Against a server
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
 * What a document says about its node beyond the shape: properties the shape does not name and types besides its class,
 * as expanded JSON-LD (full IRIs as keys, `@type` for the other types). Another app or agent may have stored them. The
 * SDK keeps them as read and writes them back on `update`, so changing a document never drops what it does not know.
 */
export type Rest = Record<string, unknown[]>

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

export interface Collection<T> {
  readonly container: string
  /**
   * Folders this app made before the server made homes (THU-759), read as well: plain collections now, whose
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
   * Reads every member. Members that hold no node of this shape's class are skipped; a member that
   * is of this class but invalid (missing required value, status outside the enumeration) makes
   * the call reject with a ShapeMismatchError, so stored data is never silently dropped.
   */
  list(): Promise<Entity<T>[]>
  read(resource: string): Promise<Entity<T>>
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
   * The shapes this folder is the home of, as the server marks it (THU-761). Absent for a plain collection: a folder
   * the person or an app made, or one from before homes.
   */
  homeOf?: string[]
  /**
   * The shapes the documents in this folder declare, at any depth below it, as the server lists them (THU-762). Absent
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
  shape<T>(binding: ShapeBinding<T>, options?: ShapeOptions<T>): Promise<Collection<T>>
}

export function createClient(options: ClientOptions): Client {
  const base = trimTrailingSlashes(options.base.trim())
  const persona = options.persona.trim()
  const baseFetch: typeof fetch = options.fetch ?? ((...args) => fetch(...args))
  const doFetch: typeof fetch = options.auth ? bearerFetch(options.auth, base, baseFetch) : baseFetch
  const lws = new Lws(doFetch)
  const json = async (url: string) => {
    const response = await doFetch(url, { cache: 'no-cache', headers: { Accept: 'application/json' } })
    if (!response.ok) {
      throw new LwsError({ status: response.status, detail: `GET ${url} answered ${response.status}` })
    }
    return response.json() as Promise<unknown>
  }
  const loadContext = cachingLoader(json)

  return {
    base,
    persona,
    lws,
    async containers(parent) {
      return (await contents(lws, parent, loadContext)).containers
    },
    contents(parent) {
      return contents(lws, parent, loadContext)
    },
    async createContainer(parent, title, createOptions) {
      return { container: await createTitled(lws, parent, title, createOptions), title }
    },
    async shape<T>(binding: ShapeBinding<T>, shapeOptions: ShapeOptions<T> = {}): Promise<Collection<T>> {
      const title = folderTitles(binding.name, shapeOptions.container)[0]!
      const memory = shapeOptions.remember
      // The slash form, so a folder remembered before the @ form (THU-782) is still found.
      const key = `hypersona.shape.home ${JSON.stringify([base, persona, slashForm(binding.iri), shapeOptions.anywhere ? '' : title])}`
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
        return collection(lws, binding, { ...found, loadContext, validate: shapeOptions.validate, forget })
      }
      const remembered = recall(memory, key, base)
      if (remembered) {
        return wire(remembered)
      }
      // The catalog and the storage description do not depend on each other: ask for both at once.
      const [listing, storage] = await Promise.all([json(`${base}/shapes`) as Promise<Listing>, lws.storage(base, persona)])
      const listed = listing.packages
        .filter(pkg => pkg.slug === binding.package.slug && pkg.version === binding.package.version)
        .flatMap(pkg => pkg.shapes)
        .filter(shape => shape.name === binding.name)
      // The shape IRI names the developer too, so it settles two developers' packages that share a slug. A version
      // not listed yet, because it waits for review, is found by its own address.
      const context = listed.find(shape => sameVersion(shape.iri, binding.iri))?.context
        ?? ownContext(base, binding.iri, binding.name)
        ?? listed[0]?.context
      if (context === undefined) {
        throw new LwsError({ status: 404, detail: `${base}/shapes lists no ${binding.package.slug} ${binding.package.version} package with a ${binding.name} shape` })
      }
      const folder: HomeFolder = shapeOptions.anywhere ? { container: storage.root } : await homeContainer(lws, storage, binding.iri, folderTitles(binding.name, shapeOptions.container), loadContext)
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
  // Its files are served at the slash address: notes@1.1.0#Note reads notes/1.1.0/Note.context.jsonld.
  const iri = slashForm(address)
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
  /** Where to claim the shape's home before the first create, when `container` is a folder from before (THU-759). */
  adopt?: string
  /** Folders this app made before homes, read as well as the home: their documents and their folders. */
  also?: string[]
}

interface Wiring extends Found {
  loadContext: ContextLoader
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
      && under(base, value.context, true) && under(base, value.container)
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
      if (iri !== '@type') body[iri] = values
    }
    for (const [name, property] of Object.entries(binding.properties)) {
      if (fields[name] !== undefined) {
        body[name] = property.kind === 'node' ? nodesOf(property, fields[name]) : fields[name]
      }
    }
    return body
  }

  const write = (data: T, id: string, rest?: Rest): { text: string } => {
    const body = document(data, id, rest)
    const violations = [...tooShort(binding, body), ...(wiring.validate?.(body) ?? [])]
    if (violations.length > 0) {
      throw new ClientViolationError(violations)
    }
    return { text: JSON.stringify(body) }
  }

  const parse = async (resource: string, fetched: Fetched): Promise<Entity<T>> => {
    const triples = await parseRdf(fetched.text, fetched.mediaType, resource, wiring.loadContext)
    const node = triples.find(t => t.predicate === RDF_TYPE && t.object.value === binding.targetClass)?.subject
    if (!node) {
      throw new ShapeMismatchError('not-this-shape', `${resource} holds no ${binding.targetClass} node`)
    }
    const data = readNode(triples, node, binding.properties, resource)
    const rest = restOf(triples, node, binding)
    return {
      resource, id: node.kind === 'blank' ? resource : node.value, etag: fetched.etag, data: data as T,
      ...(rest === undefined ? {} : { rest }),
      raw: { text: fetched.text, mediaType: fetched.mediaType },
    }
  }

  const read = async (resource: string) => parse(resource, await lws.read(resource))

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
    async readIfChanged(resource, etag) {
      const fetched = await lws.readIfChanged(resource, etag)
      return fetched === 'unchanged' ? fetched : parse(resource, fetched)
    },
    async list() {
      const pages: ListingPage[] = wiring.search
        ? await lws.search(wiring.search, { [CONFORMS_TO]: [kindOf(binding.iri)] })
        : await lws.list(wiring.container)
      const members: Member[] = pages.flatMap(page => page.items).filter(item => !item.type.includes('Container'))
      const found = await inParallel(members, async (member): Promise<Entity<T> | undefined> => {
        try {
          return await read(member.id)
        }
        catch (error) {
          if (!(error instanceof ShapeMismatchError) || error.code !== 'not-this-shape') {
            throw error
          }
          return undefined
        }
      })
      return found.filter((entity): entity is Entity<T> => entity !== undefined)
    },
    async create(data, createOptions = {}) {
      const { text } = write(data, createOptions.id ?? '', createOptions.rest)
      const created = await lws.create(await adopted(), text, JSON_LD, [binding.iri],
        createOptions.idempotencyKey === undefined ? {} : { idempotencyKey: createOptions.idempotencyKey })
      const id = createOptions.id === undefined || createOptions.id === '' ? created.iri : createOptions.id
      return { resource: created.iri, id, etag: created.etag, data, ...kept(createOptions.rest), raw: { text, mediaType: JSON_LD } }
    },
    async update(entity, data) {
      const { text } = write(data, entity.id === entity.resource ? '' : entity.id, entity.rest)
      const etag = await lws.replace(entity.resource, text, JSON_LD, entity.etag, [binding.iri])
      return { resource: entity.resource, id: entity.id, etag, data, ...kept(entity.rest), raw: { text, mediaType: JSON_LD } }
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
 * inside a node of its type, and a nested node carries no type, so short names would not expand there.
 */
function nodesOf(property: PropertyBinding, value: unknown): unknown {
  const one = (item: unknown): Record<string, unknown> => {
    const fields = item as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [name, nested] of Object.entries(property.properties ?? {})) {
      const field = fields[name]
      if (field === undefined) continue
      const values = nested.many && Array.isArray(field) ? field : [field]
      out[nested.iri] = values.map(entry => expanded(nested, entry))
    }
    return out
  }
  return property.many && Array.isArray(value) ? value.map(one) : one(value)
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
    case 'enum':
      return { '@id': property.values?.[value as string] ?? value }
    case 'node':
      return nodesOf({ ...property, many: undefined }, value)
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
      : decode(name, property.kind, property.values, object.value, resource))
    data[name] = property.many ? decoded : decoded[0]
  }
  return data
}

function kept(rest: Rest | undefined): { rest?: Rest } {
  return rest === undefined || Object.keys(rest).length === 0 ? {} : { rest }
}

/**
 * What `node` says beyond the shape, as expanded JSON-LD: the properties the shape does not name, and its types other
 * than the shape's class. A blank node it points to is kept with everything it says, so nested data survives as well.
 */
function restOf<T>(triples: Triple[], node: Term, binding: ShapeBinding<T>): Rest | undefined {
  const named = new Set(Object.values(binding.properties).map(property => property.iri))
  const about = (subject: Term) => triples.filter(t => t.subject.kind === subject.kind && t.subject.value === subject.value)
  const value = (object: Term, seen: Set<string>): unknown => {
    switch (object.kind) {
      case 'iri':
        return { '@id': object.value }
      case 'literal':
        if (object.language !== undefined) return { '@value': object.value, '@language': object.language }
        return object.datatype === `${XSD}string` ? { '@value': object.value } : { '@value': object.value, '@type': object.datatype }
      case 'blank':
        // A blank node that points back to one it is inside cannot be embedded; it is left out rather than looped on.
        return seen.has(object.value) ? {} : described(object, new Set([...seen, object.value]), false)
    }
  }
  const described = (subject: Term, seen: Set<string>, top: boolean): Rest => {
    const out: Rest = {}
    for (const t of about(subject)) {
      if (top && named.has(t.predicate)) continue
      if (t.predicate === RDF_TYPE && t.object.kind === 'iri') {
        if (!(top && t.object.value === binding.targetClass)) {
          const types = out['@type'] ?? []
          types.push(t.object.value)
          out['@type'] = types
        }
        continue
      }
      const values = out[t.predicate] ?? []
      values.push(value(t.object, seen))
      out[t.predicate] = values
    }
    return out
  }
  const rest = described(node, new Set(node.kind === 'blank' ? [node.value] : []), true)
  return Object.keys(rest).length === 0 ? undefined : rest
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

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') {
    end--
  }
  return value.slice(0, end)
}

function decode(name: string, kind: string, values: Readonly<Record<string, string>> | undefined, value: string, resource: string): unknown {
  switch (kind) {
    case 'string':
    case 'date':
    case 'dateTime':
    case 'iri':
      return value
    case 'boolean':
      return value === 'true' || value === '1'
    case 'integer':
    case 'number':
      return Number(value)
    case 'enum': {
      const short = Object.entries(values ?? {}).find(([, iri]) => iri === value)?.[0]
      if (short === undefined) {
        throw new ShapeMismatchError('outside-enumeration', `${resource} holds ${value} for ${name}, which is outside the shape's enumeration`)
      }
      return short
    }
    default:
      throw new Error(`${name} has unknown kind ${kind}`)
  }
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
 * The shape's home folder for this app (THU-759). The server's record wins, and only the server makes a home: an empty
 * folder titled with the kind's plural. A folder this app made before, found once by one of `titles`, stays a plain
 * collection that is still read. With no home yet, the app reads that folder and the first create claims the home.
 * A grant without CREATE on the shape, or a server that keeps no homes, falls back to the folder titled `titles[0]`
 * (or an earlier title), made when absent.
 */
export async function homeContainer(lws: Lws, storage: StorageDescription, shape: string, titles: string[], loadContext: ContextLoader): Promise<HomeFolder> {
  // The folders from before: those titled as the app named them, and every collection the server says holds the kind.
  const before = (containers: TitledContainer[]): string[] => [...new Set([
    ...titles.flatMap(title => containers.filter(container => container.title === title).map(container => container.container)),
    ...containers.filter(container => container.holds?.some(held => sameKind(held, shape))).map(container => container.container),
  ])]
  // The folder the server marks as the home (THU-761): the home even where the homes endpoint does not answer.
  const marked = (containers: TitledContainer[]): string | undefined =>
    containers.find(container => container.homeOf?.some(held => sameVersion(held, shape)))?.container
  const listing = contents(lws, storage.root, loadContext).then(found => found.containers)
  if (storage.homes === undefined) {
    const containers = await listing
    return { container: marked(containers) ?? before(containers)[0] ?? await createTitled(lws, storage.root, titles[0]!) }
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
  return { container: claimed ?? await createTitled(lws, storage.root, titles[0]!) }
}

/** True when two shape IRIs name the same kind: the same IRI, or versions of one shape that share a major version. */
function sameKind(one: string, other: string): boolean {
  // Either spelling: todo@1.5.0#Todo or todo/1.5.0#Todo (THU-782).
  const major = (iri: string) => slashForm(iri).replace(/\/(\d+)\.\d+\.\d+(?=#|$)/, '/$1')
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
  return found?.container ?? createTitled(lws, root, title)
}

/** At most this many requests of one batch are in flight at once, so a long listing does not flood the server. */
const PARALLEL = 6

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

async function createTitled(lws: Lws, parent: string, title: string, options: CreateOptions = {}): Promise<string> {
  const container = await lws.createContainer(parent, options)
  const metadata = await lws.describedBy(container)
  const current = await lws.read(metadata)
  await lws.replace(metadata, `<${container}> <${DCTERMS_TITLE}> ${JSON.stringify(title)} .\n`, 'text/turtle', current.etag)
  return container
}

async function titleOf(lws: Lws, container: string, metadata: string, loadContext: ContextLoader): Promise<string | undefined> {
  const fetched = await lws.read(metadata)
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
