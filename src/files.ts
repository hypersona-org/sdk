/**
 * Files of a kind, such as Markdown documents: the body is the file itself, not RDF, and what the app knows about the
 * file (its title, the people it mentions) is in the file's metadata, about the file by its full IRI. A `FileKind`
 * names the kind and the metadata properties; `fileCollection` reads and writes both as one entity, so `openFileSync`
 * can keep them offline like any other shape.
 */
import { atForm, choiceNamed, compatibleWith, kindOf, sameVersion } from './shape-iri.js'
import { DataFactory, Parser, Writer } from 'n3'
import type { Quad, Quad_Object } from 'n3'
import { adopting, homeContainer, inParallel, storageOf, type Client, type Collection, type Entity, type HomeFolder, type ListOptions } from './client.js'
import { folderTitles } from './plural.js'
import type { CreateOptions, Fetched, Member } from './lws.js'
import { LwsError } from './lws.js'
import type { PropertyBinding } from './shape.js'
import { ShapeMismatchError } from './shape.js'

const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
const XSD = 'http://www.w3.org/2001/XMLSchema#'
const TURTLE = 'text/turtle'
// eslint-disable-next-line @typescript-eslint/unbound-method -- N3's DataFactory functions do not use this
const { namedNode, literal, quad } = DataFactory

/** A kind of file, with the properties its metadata may say about it. */
export interface FileKind<D> {
  /** The kind's shape IRI, which the file declares with `dcterms:conformsTo`, such as docs 1.0.0 `Document`. */
  readonly iri: string
  /** The kind's name. The default home container is titled with it plus `s`. */
  readonly name: string
  /** The media type of the body, such as `text/markdown`. */
  readonly mediaType: string
  /**
   * The metadata properties, by the name the app uses: IRI, kind (`string`, `iri`, `date`, `dateTime`, `boolean`, `integer`,
   * `number`, `decimal`, or `enum` with its `values`, read and written by the short name) and `many`. A nested node is
   * refused. Other statements in the metadata are kept as they are.
   */
  readonly details?: Readonly<Record<keyof D & string, PropertyBinding>>
  /** Phantom member that carries the TypeScript type. Never set at runtime. */
  readonly type?: D
}

/** A file as the app reads it: the body, and the metadata properties beside it. */
export type FileData<D> = { body: string } & Partial<D>

export interface FileCollectionOptions {
  /** Title of the home container. Created when absent. Defaults to the kind's name plus `s`. */
  container?: string
  /** Reads files of this kind wherever the type search finds them, with no home container of its own. */
  anywhere?: boolean
}

/** The versions an entity of a file was read at: the body's, and its metadata's with its address. */
interface Versions {
  body: string
  metadata?: string
  metadataEtag?: string
}

/** Reads and writes files of `kind` as entities. The `etag` of an entity covers the body and the metadata. */
export async function fileCollection<D>(client: Client, kind: FileKind<D>, options: FileCollectionOptions = {}): Promise<Collection<FileData<D>>> {
  const { lws } = client
  const storage = await storageOf(lws, client.base, client.persona)
  const folder: HomeFolder = options.anywhere ? { container: storage.root } : await homeContainer(lws, storage, kind.iri, folderTitles(kind.name, options.container), parent => client.containers(parent))
  return files(client, kind, {
    container: folder.container,
    ...(folder.adopt === undefined ? {} : { adopt: folder.adopt }),
    ...(folder.also === undefined ? {} : { also: folder.also }),
    ...(options.anywhere ? { anywhere: true } : {}),
    root: storage.root,
    ...(storage.search === undefined ? {} : { search: storage.search }),
    ...(storage.notifications === undefined ? {} : { notifications: storage.notifications }),
  })
}

interface Place {
  container: string
  /** Where to claim the kind's home before the first create, when `container` is a folder from before. */
  adopt?: string
  /** Folders from before homes, read as well. */
  also?: string[]
  /** Read wherever the type search finds them: nothing is created. */
  anywhere?: boolean
  root: string
  search?: string
  notifications?: string
}

/**
 * Refuses a kind whose details metadata cannot carry: a nested node. An enumeration is carried by the address of its
 * value, and read and written by its short name (THU-1210). Called where a collection or a sync is opened, so the app
 * learns it there and not from a write that never ends.
 */
export function checkDetails(kind: Pick<FileKind<unknown>, 'name' | 'details'>): void {
  for (const [name, property] of Object.entries<PropertyBinding>(kind.details ?? {})) {
    if (property.kind === 'node') throw new RangeError(`${kind.name} detail ${name} is a nested node, which metadata does not carry`)
    if (property.kind === 'enum' && property.values === undefined) throw new RangeError(`${kind.name} detail ${name} is an enumeration without its values`)
  }
}

function files<D>(client: Client, kind: FileKind<D>, place: Place): Collection<FileData<D>> {
  const { lws } = client
  const adopted = adopting(lws, kind.iri, place.container, place.adopt)
  checkDetails(kind)
  const details = Object.entries<PropertyBinding>(kind.details ?? {})

  const metadataOf = async (resource: string, body?: Fetched): Promise<{ iri: string, fetched: Fetched }> => {
    const iri = body?.describedBy ?? await lws.describedBy(resource)
    return { iri, fetched: await lws.read(iri, TURTLE) }
  }

  const entityOf = (resource: string, body: Fetched, metadata: { iri: string, fetched: Fetched }): Entity<FileData<D>> => {
    const quads = parseTurtle(metadata.fetched, metadata.iri)
    const about = quads.filter(q => q.subject.termType === 'NamedNode' && q.subject.value === resource)
    // Any version of the same major: an app moved to a newer minor still finds the files made before (THU-803).
    if (!about.some(q => q.predicate.value === CONFORMS_TO && compatibleWith(q.object.value, kind.iri))) {
      throw new ShapeMismatchError('not-this-shape', `${resource} is not a ${kind.name}`)
    }
    const data: Record<string, unknown> = { body: body.text }
    for (const [name, property] of details) {
      const values = about.filter(q => q.predicate.value === property.iri).map(q => decode(property, q.object))
      if (values.length === 0) continue
      data[name] = property.many ? values : values[0]
    }
    const versions: Versions = { body: body.etag, metadata: metadata.iri, metadataEtag: metadata.fetched.etag }
    return { resource, id: resource, etag: JSON.stringify(versions), data: data as FileData<D>, raw: { text: body.text, mediaType: body.mediaType } }
  }

  const read = async (resource: string): Promise<Entity<FileData<D>>> => {
    const body = await lws.read(resource)
    return entityOf(resource, body, await metadataOf(resource, body))
  }

  /**
   * The statements of the metadata properties in `data` about the file, but those named in `same`. Throws a RangeError
   * for a value metadata cannot carry as it is, so a caller checks before it writes anything. A choice that is already
   * in `stored`, the file's metadata, keeps the address it has there: the file states its own version of the kind, and
   * that version can name the choice by another address than the binding's.
   */
  const detailQuads = (resource: string, data: Record<string, unknown>, same: ReadonlySet<string> = new Set(), stored: readonly Quad[] = []): Quad[] => {
    const subject = namedNode(resource)
    const held = (property: PropertyBinding, item: unknown): Quad_Object | undefined => property.kind === 'enum'
      ? stored.find(q => q.subject.value === resource && q.predicate.value === property.iri && decode(property, q.object) === item)?.object
      : undefined
    return details.filter(([name]) => !same.has(name)).flatMap(([name, property]) => {
      const value = data[name]
      if (value === undefined) return []
      const values = property.many && Array.isArray(value) ? value : [value]
      return values.map(item => quad(subject, namedNode(property.iri), held(property, item) ?? encode(kind.name, name, property, item)))
    })
  }

  /**
   * Writes the metadata properties in `data` about the file, and keeps every other statement as it is. The statements
   * of the properties named in `same` stay as they were read, so what the app did not change is written back unchanged.
   */
  const writeDetails = async (resource: string, data: Record<string, unknown>, metadata: { iri: string, fetched: Fetched }, same: ReadonlySet<string> = new Set()): Promise<string> => {
    const stored = parseTurtle(metadata.fetched, metadata.iri)
    const kept = stored
      .filter(q => !(q.subject.value === resource && details.some(([name, property]) => !same.has(name) && property.iri === q.predicate.value)))
    const subject = namedNode(resource)
    const added = detailQuads(resource, data, same, stored)
    // The file keeps its kind even when the stored metadata did not say it. A kind it states keeps its version, also one
    // other than the binding's within the major (THU-803); the binding's own version is written as the binding writes
    // it, and any other in the @ form, so an update moves a kind stated in the older slash form to the @ form (THU-782).
    const kindQuad = quad(subject, namedNode(CONFORMS_TO), namedNode(kind.iri))
    const isKind = (q: Quad) => q.subject.value === resource && q.predicate.value === CONFORMS_TO && compatibleWith(q.object.value, kind.iri)
    const respell = (q: Quad) => sameVersion(q.object.value, kind.iri) ? kindQuad : quad(subject, namedNode(CONFORMS_TO), namedNode(atForm(q.object.value)))
    const respelled = kept.map(q => isKind(q) ? respell(q) : q).filter((q, index, all) => !isKind(q) || all.findIndex(isKind) === index)
    const all = respelled.some(isKind) ? [...respelled, ...added] : [kindQuad, ...respelled, ...added]
    return lws.replace(metadata.iri, writeTurtle(all), TURTLE, metadata.fetched.etag)
  }

  const changed = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    details.some(([name]) => JSON.stringify(before[name]) !== JSON.stringify(after[name]))

  return {
    container: place.container,
    also: place.also ?? [],
    root: place.root,
    ...(place.search === undefined ? {} : { search: place.search }),
    ...(place.notifications === undefined ? {} : { notifications: place.notifications }),
    in(container) {
      const { adopt: _home, also: _before, ...elsewhere } = place
      return files(client, kind, { ...elsewhere, container, search: undefined, anywhere: false })
    },
    read,
    async readIfChanged(resource, etag) {
      const known = parseVersions(etag)
      const body = await lws.readIfChanged(resource, known.body)
      const metadata = known.metadata === undefined || known.metadataEtag === undefined
        ? 'changed' as const
        : await lws.readIfChanged(known.metadata, known.metadataEtag, TURTLE)
      if (body === 'unchanged' && metadata === 'unchanged') return 'unchanged'
      return read(resource)
    },
    async list(listOptions: ListOptions = {}) {
      const pages = place.search
        ? await lws.search(place.search, { [CONFORMS_TO]: [kindOf(kind.iri)] })
        : await lws.list(place.container)
      const members: Member[] = pages.flatMap(page => page.items).filter(item => !item.type.includes('Container'))
      const found = await inParallel(members, async (member) => {
        try {
          return await read(member.id)
        }
        catch (error) {
          if (error instanceof ShapeMismatchError && error.code === 'not-this-shape') {
            listOptions.skipped?.(member.id, error)
            return undefined
          }
          throw error
        }
      })
      return found.filter((entity): entity is Entity<FileData<D>> => entity !== undefined)
    },
    async create(data, createOptions: { id?: string } & CreateOptions = {}) {
      if (place.anywhere) throw new RangeError(`${kind.name} files are read wherever they are, so they are not created here`)
      const fields = data as Record<string, unknown>
      // Every value is checked before the file is made, so a refused one leaves nothing behind.
      detailQuads(CHECKED, fields)
      const created = await lws.create(await adopted(), bodyOf(fields), kind.mediaType, [kind.iri],
        createOptions.idempotencyKey === undefined ? {} : { idempotencyKey: createOptions.idempotencyKey })
      if (details.some(([name]) => fields[name] !== undefined)) {
        await writeDetails(created.iri, fields, await metadataOf(created.iri))
      }
      // Read back, so the entity carries both versions; a create sent again with its key lands here too.
      return read(created.iri)
    },
    async update(entity, data) {
      const versions = parseVersions(entity.etag)
      const before = entity.data as Record<string, unknown>
      const after = data as Record<string, unknown>
      const same = new Set(details.filter(([name]) => JSON.stringify(before[name]) === JSON.stringify(after[name])).map(([name]) => name))
      // Checked before the body is written, so a refused value changes nothing.
      detailQuads(CHECKED, after, same)
      if (before.body !== after.body) {
        await lws.replace(entity.resource, bodyOf(after), kind.mediaType, versions.body)
      }
      if (changed(before, after)) {
        if (versions.metadata === undefined || versions.metadataEtag === undefined) {
          throw new LwsError({ status: 412, detail: `${entity.resource} was read without its metadata` })
        }
        const metadata = { iri: versions.metadata, fetched: await lws.read(versions.metadata, TURTLE) }
        if (metadata.fetched.etag !== versions.metadataEtag) {
          // Changed since this device read it: the caller reads both again and merges.
          throw new LwsError({ status: 412, detail: `The metadata of ${entity.resource} changed` })
        }
        await writeDetails(entity.resource, after, metadata, same)
      }
      return read(entity.resource)
    },
    async remove(entity) {
      const versions = parseVersions(entity.etag)
      // The server checks the version of the body only, and the metadata goes with the file: a title someone else gave it, say.
      if (versions.metadata !== undefined && versions.metadataEtag !== undefined
        && await lws.readIfChanged(versions.metadata, versions.metadataEtag, TURTLE) !== 'unchanged') {
        throw new LwsError({ status: 412, detail: `The metadata of ${entity.resource} changed` })
      }
      await lws.remove(entity.resource, versions.body)
    },
    async metadata(resource) {
      const { iri, fetched } = await metadataOf(resource)
      return { iri, text: fetched.text, mediaType: fetched.mediaType }
    },
    forget() {
      // Nothing is remembered for files.
    },
  }
}

function parseVersions(etag: string): Versions {
  try {
    const value = JSON.parse(etag) as Partial<Versions>
    if (typeof value.body === 'string') return value as Versions
  }
  catch {
    // A plain entity tag: the body's only.
  }
  return { body: etag }
}

/** The body as text. A file's body is always text here. */
function bodyOf(fields: Record<string, unknown>): string {
  const body = fields.body
  if (body === undefined || body === null) return ''
  if (typeof body !== 'string') throw new TypeError('A file body is text')
  return body
}

function parseTurtle(fetched: Fetched, base: string): Quad[] {
  const type = fetched.mediaType.split(';')[0]!.trim().toLowerCase()
  if (fetched.text.trim() === '') return []
  if (type !== TURTLE && type !== 'application/n-triples') {
    throw new LwsError({ status: 415, detail: `Metadata came as ${type}, not Turtle` })
  }
  return new Parser({ baseIRI: base, format: type }).parse(fetched.text)
}

function writeTurtle(quads: Quad[]): string {
  const writer = new Writer({ format: 'N-Triples' })
  writer.addQuads(quads)
  let out = ''
  writer.end((error, result: string) => {
    if (error) throw error
    out = result
  })
  return out
}

/** The subject values are checked with before the file's own address is known. */
const CHECKED = 'urn:hypersona:checked'

/**
 * An absolute IRI that Turtle can carry between `<` and `>`: no space, control character or `<>"{}|^`\` in it. Turtle
 * escapes none of them in an IRI, so one would end the IRI early and the rest would read as more statements.
 */
const ABSOLUTE = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|^`\\]+$/

/** The address an app gives as it is, when it is one; otherwise a RangeError that names the detail. */
function address(kindName: string, name: string, value: unknown): string {
  const text = String(value)
  if (!ABSOLUTE.test(text) || [...text].some(letter => letter.charCodeAt(0) <= 0x20)) throw new RangeError(`${kindName} detail ${name} must be an absolute address without spaces or <>"{}|^\`\\, not ${JSON.stringify(text.slice(0, 80))}`)
  return text
}

function encode(kindName: string, name: string, property: PropertyBinding, value: unknown): Quad_Object {
  switch (property.kind) {
    case 'iri':
      return namedNode(address(kindName, name, value))
    case 'enum': {
      // A short name is written as the address it stands for, and an address as it is, such as a value newer than the
      // binding. A value read from the metadata that the app leaves alone is written back as it was read (see update).
      const text = String(value)
      const values = property.values ?? {}
      return namedNode(address(kindName, name, Object.hasOwn(values, text) ? values[text] : text))
    }
    case 'date':
      return literal(String(value), namedNode(`${XSD}date`))
    case 'dateTime':
      return literal(String(value), namedNode(`${XSD}dateTime`))
    case 'boolean':
      return literal(String(value), namedNode(`${XSD}boolean`))
    case 'integer':
      return literal(String(value), namedNode(`${XSD}integer`))
    case 'number':
      return literal(String(value), namedNode(`${XSD}double`))
    case 'decimal':
      return literal(String(value), namedNode(`${XSD}decimal`))
    default:
      return literal(String(value))
  }
}

function decode(property: PropertyBinding, object: Quad_Object): unknown {
  switch (property.kind) {
    case 'enum': {
      // The short name of the address. Anything else, such as an address the binding does not know (a newer value
      // of the enumeration) or a literal, reads as it is, and an update writes it back.
      return choiceNamed(property.values ?? {}, object.value) ?? object.value
    }
    case 'boolean':
      return object.value === 'true' || object.value === '1'
    case 'integer':
    case 'number':
      return Number(object.value)
    default:
      return object.value
  }
}
