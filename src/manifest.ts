// The app manifest, hypersona.json, and the shape package it describes. A package's shape files use relative IRIs
// (<#Task>, <vocab#status>); the CLI resolves them against the version's address on the Hypersona it publishes to and
// writes the hsd:Package node from the manifest, so the same files publish to staging and production.
import { shapeHubOf, slashForm } from './shape-iri.js'
import { DataFactory, Parser, Writer } from 'n3'
import type { Quad } from 'n3'
import { matcher } from './versions.js'

/** The manifest versions this SDK reads. A newer SDK may read more; an older one refuses a version it does not know. */
export const MANIFEST_VERSIONS = [1] as const

/**
 * `hypersona.json`, manifest version 1, in three parts: the package the app publishes, the packages it depends on,
 * and the kinds it generates typed bindings for.
 */
export interface Manifest {
  /** Only for editors: https://hypersona.org/schemas/hypersona.json/v1.json. The CLI never reads it. */
  $schema?: string
  manifestVersion: 1
  /** The Hypersona whose ShapeHub `pull` reads. Default https://app.hypersona.org. check and publish never use it. */
  service?: string
  /** The developer name the package is published under. The publish credential decides; a different name stops it. */
  developer?: string
  /** The one package the app owns and publishes, if any. */
  publish?: PackageSpec
  /**
   * The packages the app reuses, by short name: the address of one version, or a package and a range of versions,
   * which hypersona.lock.json pins to one version. Never published.
   */
  dependencies?: Record<string, Dependency>
  /** The kinds the app gets typed bindings for. */
  generate?: GenerateSpec
}

export interface PackageSpec {
  /** The package name, the last segment of its address: lowercase letters, digits and dashes. */
  name: string
  /** The version, MAJOR.MINOR.PATCH. A published version never changes. */
  version: string
  title?: string
  description?: string
  /** The name of an icon from the catalog's set, such as `tasks`. */
  icon?: string
  /** The Turtle files that hold the package's shapes and enumerations, relative to the manifest. */
  files: string[]
  /**
   * Where the package's IRIs are: `shapehub` names it at ShapeHub's own address, `https://shapehub.org/{developer}/{name}`
   * on the hosted service, which `hypersona init --publish` writes for a new package. Left out, the package keeps the
   * address under its Hypersona, `{service}/shapes/{developer}/{name}`. A package keeps the one it was first
   * published with: changing it would change the IRIs its files write relative to it.
   */
  address?: 'shapehub'
}

/** A dependency: the address of one version, or a package's address without a version and a range, such as ^1.4.0. */
export type Dependency = string | RangeDependency

export interface RangeDependency {
  /** The package's address without a version, such as https://hypersona.org/shapehub/todo. */
  package: string
  /** The versions the app takes, as npm reads a range: 1.4.0, ^1.4.0, ~1.4.2, 1.x or latest. */
  version: string
}

export interface GenerateSpec {
  /** The folder the bindings go to, relative to the manifest. Default `src/kinds`. */
  folder?: string
  /** Binding file name to kind, written `package/Kind`: the publish package's name or a dependency's short name. */
  kinds: Record<string, string>
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
const VERSION = /^\d+\.\d+\.\d+$/
const BINDING = /^[A-Za-z_$][\w$]*$/
const KIND = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([A-Za-z_][\w-]*)$/
const HSD = 'https://hypersona.org/sdk/domain#'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#'

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const unknownKeys = (value: Record<string, unknown>, known: string[], where: string) => {
  const extra = Object.keys(value).filter((key) => !known.includes(key))
  const names = extra.map((k) => JSON.stringify(k)).join(', ')
  if (extra.length) throw new Error(`${where} has ${names}, which manifest version 1 does not know`)
}

/** Reads and checks a manifest. Throws an Error whose message says what is wrong, for the person to fix. */
export function parseManifest(text: string): Manifest {
  let value: unknown
  try {
    value = JSON.parse(text)
  }
  catch (error) {
    throw new Error(`it is not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!isObject(value)) throw new Error('it is not a JSON object')
  checkTop(value)
  const pkg = value['publish']
  if (pkg !== undefined) checkPublish(pkg)
  const publishName = isObject(pkg) ? String(pkg['name']) : undefined
  const deps = value['dependencies']
  if (deps !== undefined) checkDependencies(deps, publishName)
  const gen = value['generate']
  if (gen !== undefined) checkGenerate(gen, [...Object.keys(isObject(deps) ? deps : {}), ...(publishName ? [publishName] : [])])
  return value as unknown as Manifest
}

function checkTop(m: Record<string, unknown>): void {
  if (m['manifestVersion'] === undefined) throw new Error('it has no "manifestVersion". Add "manifestVersion": 1')
  if (!(MANIFEST_VERSIONS as readonly unknown[]).includes(m['manifestVersion'])) {
    throw new Error(`it has "manifestVersion": ${JSON.stringify(m['manifestVersion'])}, and this SDK reads ${MANIFEST_VERSIONS.join(', ')}. Update @hypersona-org/sdk`)
  }
  unknownKeys(m, ['$schema', 'manifestVersion', 'service', 'developer', 'publish', 'dependencies', 'generate'], 'it')
  for (const key of ['$schema', 'service', 'developer']) {
    if (m[key] !== undefined && typeof m[key] !== 'string') throw new Error(`"${key}" is not a string`)
  }
  if (typeof m['developer'] === 'string' && !SLUG.test(m['developer'])) throw new Error(`"developer" is not a developer name: ${m['developer']}`)
}

function checkPublish(pkg: unknown): void {
  if (!isObject(pkg)) throw new Error('"publish" is not an object')
  if (typeof pkg['name'] !== 'string' || !SLUG.test(pkg['name'])) throw new Error('"publish.name" needs lowercase letters, digits and dashes, such as "board"')
  if (typeof pkg['version'] !== 'string' || !VERSION.test(pkg['version'])) throw new Error('"publish.version" needs MAJOR.MINOR.PATCH, such as "1.0.0"')
  for (const key of ['title', 'description', 'icon']) {
    if (pkg[key] !== undefined && typeof pkg[key] !== 'string') throw new Error(`"publish.${key}" is not a string`)
  }
  const files = pkg['files']
  if (!Array.isArray(files) || files.length === 0 || !files.every((f) => typeof f === 'string' && f !== '')) {
    throw new Error('"publish.files" needs the Turtle files of the package, such as ["shape/board.ttl"]')
  }
  if (pkg['address'] !== undefined && pkg['address'] !== 'shapehub') throw new Error('"publish.address" is "shapehub", or left out')
  unknownKeys(pkg, ['name', 'version', 'title', 'description', 'icon', 'files', 'address'], '"publish"')
}

function checkDependencies(deps: unknown, publishName: string | undefined): void {
  if (!isObject(deps)) throw new Error('"dependencies" is not an object of short names and packages')
  for (const [name, dependency] of Object.entries(deps)) {
    if (!SLUG.test(name)) throw new Error(`"dependencies" has the name "${name}". Use lowercase letters, digits and dashes`)
    if (name === publishName) throw new Error(`"dependencies.${name}" has the name of the package under "publish". Give it another short name`)
    checkDependency(name, dependency)
  }
}

/** One dependency: the address of one version, or a package and a range. */
function checkDependency(name: string, dependency: unknown): void {
  if (typeof dependency === 'string') {
    if (!dependencyAddress(dependency)) {
      throw new Error(`"dependencies.${name}" needs the address of one version of a package, such as https://hypersona.org/shapehub/todo@1.4.0, or {"package": "https://hypersona.org/shapehub/todo", "version": "^1.4.0"}`)
    }
    return
  }
  if (!isObject(dependency)) throw new Error(`"dependencies.${name}" is neither the address of a version nor {"package", "version"}`)
  unknownKeys(dependency, ['package', 'version'], `"dependencies.${name}"`)
  if (typeof dependency['package'] !== 'string' || !packageIri(dependency['package'])) {
    throw new Error(`"dependencies.${name}.package" needs the address of a package without a version, such as https://hypersona.org/shapehub/todo`)
  }
  if (typeof dependency['version'] !== 'string' || !matcher(dependency['version'])) {
    throw new Error(`"dependencies.${name}.version" needs a version or a range, such as 1.4.0, ^1.4.0, ~1.4.2 or 1.x`)
  }
}

function checkGenerate(gen: unknown, packages: string[]): void {
  if (!isObject(gen)) throw new Error('"generate" is not an object')
  unknownKeys(gen, ['folder', 'kinds'], '"generate"')
  if (gen['folder'] !== undefined && (typeof gen['folder'] !== 'string' || gen['folder'] === '')) throw new Error('"generate.folder" is not a folder name')
  if (typeof gen['folder'] === 'string' && !inside(gen['folder'])) {
    throw new Error(`"generate.folder" is ${gen['folder']}, which is not a folder inside the manifest's folder: write it relative, with / and no ..`)
  }
  const kinds = gen['kinds']
  if (!isObject(kinds) || Object.keys(kinds).length === 0) throw new Error('"generate.kinds" needs binding names and kinds, such as {"Todo": "todo/Todo"}')
  for (const [name, kind] of Object.entries(kinds)) {
    if (!BINDING.test(name)) throw new Error(`"generate.kinds" has the binding name "${name}", which is not a JavaScript identifier`)
    const match = typeof kind === 'string' ? KIND.exec(kind) : null
    if (!match) throw new Error(`"generate.kinds.${name}" needs a kind written package/Kind, such as "todo/Todo"`)
    if (!packages.includes(match[1]!)) {
      throw new Error(`"generate.kinds.${name}" is ${String(kind)}, but "${match[1]}" is neither the package under "publish" nor a name under "dependencies"`)
    }
  }
}

/**
 * True for a folder under the manifest's folder: relative, written with /, no .. segment. `pull` writes bindings
 * there, and a package from anyone can be pulled, so the manifest alone decides where files go (THU-844).
 */
function inside(folder: string): boolean {
  return !/^[A-Za-z]:/.test(folder) && !folder.startsWith('/') && !folder.includes('\\') && !folder.split('/').includes('..')
}

/** A package's address without a version: http(s), no fragment or query, ending in its name. */
function packageIri(address: string): boolean {
  if (!/^https?:\/\//.test(address) || address.includes('#') || address.includes('?')) return false
  try {
    const segments = new URL(address).pathname.split('/').filter(Boolean)
    return segments.length >= 1 && SLUG.test(segments.at(-1)!) && !VERSION.test(segments.at(-1)!)
  }
  catch {
    return false
  }
}

/** A dependency is one version of a package: an http(s) address without a fragment that ends in MAJOR.MINOR.PATCH. */
function dependencyAddress(given: string): boolean {
  if (!/^https?:\/\//.test(given) || given.includes('#') || given.includes('?')) return false
  // Either spelling: todo@1.4.0 or todo/1.4.0 (THU-782).
  const address = slashForm(withoutTrailingSlash(given))
  try {
    const segments = new URL(address).pathname.split('/').filter(Boolean)
    return segments.length >= 2 && VERSION.test(segments.at(-1)!) && SLUG.test(segments.at(-2)!)
  }
  catch {
    return false
  }
}

/** An address without the slashes it ends in. A loop, not a regular expression, so a long run of slashes costs nothing. */
export function withoutTrailingSlash(address: string): string {
  let end = address.length
  while (end > 0 && address[end - 1] === '/') end--
  return address.slice(0, end)
}

/** Where a version of a developer's package lives, and its package IRI. */
export function packageAddress(service: string, developer: string, pkg: Pick<PackageSpec, 'name' | 'version' | 'address'>): { home: string, address: string } {
  const hub = pkg.address === 'shapehub' ? shapeHubOf(service) : `${service}/shapes`
  const home = `${hub}/${developer}/${pkg.name}`
  return { home, address: `${home}/${pkg.version}` }
}

/**
 * The shape IRI of a `package/Kind` entry of `generate.kinds`: the address of the dependency's version with `#Kind`, or,
 * for the package under `publish`, its address on `service` under `developer` in the @ form, `{home}@{version}#Kind`. A dependency with a range takes the
 * version `resolved` names for it, which hypersona.lock.json pins.
 */
export function resolveKind(kind: string, manifest: Manifest, service: string, developer: string | undefined,
  resolved: Record<string, string> = {}): string {
  const match = KIND.exec(kind)
  if (!match) throw new Error(`${kind} is not written package/Kind`)
  const name = match[1]!
  const shape = match[2]!
  const dependency = manifest.dependencies && Object.hasOwn(manifest.dependencies, name) ? manifest.dependencies[name] : undefined
  if (typeof dependency === 'string') return `${withoutTrailingSlash(dependency)}#${shape}`
  if (dependency !== undefined) {
    const version = Object.hasOwn(resolved, name) ? resolved[name] : undefined
    if (!version) throw new Error(`${kind}: "dependencies.${name}" is the range ${dependency.version}, which hypersona.lock.json does not pin yet. Run: hypersona pull`)
    return `${withoutTrailingSlash(version)}#${shape}`
  }
  const own = manifest.publish
  if (own?.name !== name) throw new Error(`${kind}: "${name}" is neither the package under "publish" nor a dependency`)
  if (!developer) throw new Error(`${kind} is a kind of the app's own package: name the developer in "developer" or with --developer`)
  // The @ form, as every other shape IRI the app names (THU-782, THU-1047); shapeAddress reads its files at the slash address.
  return `${packageAddress(service, developer, own).home}@${own.version}#${shape}`
}

/** Orders strings by UTF-16 code unit, the same on every machine and locale. */
const byCodeUnit = (a: string, b: string): number => {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * Builds the Turtle of the package: the shape files with their relative IRIs resolved against the version's address,
 * and the hsd:Package node the manifest describes, which contains every shape and enumeration at that address.
 */
export function assemblePackage(pkg: PackageSpec, sources: { file: string, turtle: string }[], service: string, developer: string): string {
  const { home, address } = packageAddress(service, developer, pkg)
  const quads: Quad[] = []
  const prefixes: Record<string, string> = { hsd: HSD, rdfs: RDFS, xsd: 'http://www.w3.org/2001/XMLSchema#' }
  for (const { file, turtle } of sources) {
    let parsed: Quad[]
    try {
      parsed = new Parser({ baseIRI: address, format: 'text/turtle' }).parse(turtle, undefined, (prefix, iri) => {
        if (prefix && !(prefix in prefixes)) prefixes[prefix] = typeof iri === 'string' ? iri : iri.value
      })
    }
    catch (error) {
      throw new Error(`${file} is not Turtle: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (parsed.some((q) => q.predicate.value === RDF_TYPE && q.object.value === `${HSD}Package`)) {
      throw new Error(`${file} declares an hsd:Package. The manifest describes the package, so leave it out`)
    }
    quads.push(...parsed)
  }
  const own = (iri: string) => iri.startsWith(`${address}#`)
  const contained = [...new Set(quads
    .filter((q) => q.predicate.value === RDF_TYPE && (q.object.value === `${HSD}Shape` || q.object.value === `${HSD}Enumeration`) && own(q.subject.value))
    .map((q) => q.subject.value))].sort(byCodeUnit)
  if (contained.length === 0) throw new Error(`the package files hold no hsd:Shape or hsd:Enumeration at ${address}#. Write a shape as <#Name>`)
  // eslint-disable-next-line @typescript-eslint/unbound-method -- N3's DataFactory functions do not use this
  const { namedNode, literal, quad } = DataFactory
  const node = namedNode(home)
  const meta: Quad[] = [
    quad(node, namedNode(RDF_TYPE), namedNode(`${HSD}Package`)),
    quad(node, namedNode(`${HSD}slug`), literal(pkg.name)),
    quad(node, namedNode(`${HSD}packageVersion`), literal(pkg.version)),
  ]
  if (pkg.title) meta.push(quad(node, namedNode(`${RDFS}label`), literal(pkg.title)))
  if (pkg.description) meta.push(quad(node, namedNode(`${RDFS}comment`), literal(pkg.description)))
  if (pkg.icon) meta.push(quad(node, namedNode(`${HSD}icon`), literal(pkg.icon)))
  for (const iri of contained) meta.push(quad(node, namedNode(`${HSD}contains`), namedNode(iri)))
  prefixes[''] = `${address}#`
  const writer = new Writer({ prefixes })
  writer.addQuads([...meta, ...quads])
  let out = ''
  writer.end((error, result) => {
    if (error) throw error
    out = result ?? ''
  })
  return `# Built by hypersona shapes from hypersona.json for ${address}. Edit the package files, not this.\n${out}`
}
