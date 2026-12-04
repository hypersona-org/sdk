// The top level of the hypersona CLI: init, search, add and update work on the app's hypersona.json, the way npm init,
// npm search and npm install do on package.json. The commands that pull, check, publish, release and build live in
// shapes-cli.ts; `hypersona shapes <command>` is their older spelling and still works.
import { atForm, registered, samePackage, slashForm } from './shape-iri.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Parser } from 'n3'
import { parseManifest, withoutTrailingSlash, type Dependency, type Manifest } from './manifest.js'
import { LOCK_FILE, listings, getJson, lockFileOf, majorMove, newest, readLock, resolveDependencies, writeLock, type Listing } from './resolve.js'
import { DEFAULT_BASE, USAGE, pull, runShapes, safeAddress, type ShapesIo } from './shapes-cli.js'
import { matcher, parseVersion } from './versions.js'

export const SCHEMA_URL = 'https://hypersona.org/schemas/hypersona.json/v1.json'
const SHAPEHUB = 'https://hypersona.org/shapehub/'
const HSD_SHAPE = 'https://hypersona.org/sdk/domain#Shape'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
const BINDING = /^[A-Za-z_$][\w$]*$/
const STARTER_VERSION = '0.1.0'

/** What a command answers besides its exit code: the fields of the JSON object that --json prints. */
type Result = Record<string, unknown>
interface Done { code: number, result?: Result }

/**
 * Runs the hypersona CLI and returns the exit code: 0 when fine, 1 when refused or failed, 2 on wrong usage. With
 * --json anywhere in argv, it prints one JSON object instead of lines: `ok`, the command's own fields, the lines it
 * would have printed under `messages`, and on failure `error` with a code and the message.
 */
export async function runCli(argv: string[], io: ShapesIo): Promise<number> {
  const asJson = argv.includes('--json')
  const args = argv.filter((arg) => arg !== '--json')
  if (!asJson) return (await dispatch(args, io)).code
  const messages: string[] = []
  const errors: string[] = []
  const quiet: ShapesIo = { ...io, out: (line) => messages.push(line), err: (line) => errors.push(line) }
  const { code, result } = await dispatch(args, quiet)
  const answer: Result = { ok: code === 0, ...result, messages }
  if (code !== 0) answer['error'] = { code: code === 2 ? 'usage' : 'failed', message: errors.join('\n') }
  else if (errors.length) answer['warnings'] = errors
  io.out(JSON.stringify(answer, null, 2))
  return code
}

async function dispatch(argv: string[], io: ShapesIo): Promise<Done> {
  // The older spelling, `hypersona shapes <command>`. Its init writes a package file, as it always did.
  const legacy = argv[0] === 'shapes'
  const [command, ...rest] = legacy ? argv.slice(1) : argv
  if (legacy && command === 'init') return { code: await runShapes(argv, io) }
  if (command === 'help' || command === '--help' || command === '-h') {
    io.out(USAGE)
    return { code: 0 }
  }
  if (command === 'init' || command === 'search' || command === 'add' || command === 'update') {
    const parsed = options(rest)
    if (!parsed) return usage(io)
    if (command === 'init') return init(parsed, io)
    if (command === 'search') return search(parsed, io)
    if (command === 'add') return add(parsed, io)
    return update(parsed, io)
  }
  if (command && ['check', 'publish', 'release', 'status', 'build', 'pull'].includes(command)) {
    return { code: await runShapes(['shapes', command, ...rest], io) }
  }
  return usage(io)
}

function usage(io: ShapesIo): Done {
  io.err(USAGE)
  return { code: 2 }
}

interface Options { words: string[], flags: Record<string, string> }

const VALUED = new Set(['--base', '--manifest', '--as', '--limit', '--publish', '--developer'])
const SWITCHES = new Set(['--no-pull', '--exact'])

function options(args: string[]): Options | undefined {
  const words: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (SWITCHES.has(arg)) flags[arg.slice(2)] = 'true'
    else if (VALUED.has(arg)) {
      const value = args[++i]
      if (value === undefined || value.startsWith('--')) return undefined
      flags[arg.slice(2)] = value
    }
    else if (arg.startsWith('--')) return undefined
    else words.push(arg)
  }
  return { words, flags }
}

/** The service search, add and update read: --base, HYPERSONA_BASE_URL, the manifest's "service", or the default. */
function serviceOf(flags: Record<string, string>, io: ShapesIo, manifest?: Manifest): string {
  return withoutTrailingSlash(flags['base'] ?? io.env['HYPERSONA_BASE_URL'] ?? manifest?.service ?? DEFAULT_BASE)
}

function unsafe(base: string, io: ShapesIo): Done | undefined {
  if (safeAddress(base)) return undefined
  io.err(`The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
  return { code: 2 }
}

// ---- init ----

function init({ words, flags }: Options, io: ShapesIo): Done {
  if (words.length) return usage(io)
  const file = flags['manifest'] ?? 'hypersona.json'
  const publish = flags['publish']
  const developer = flags['developer']
  const refused = badSlug('--publish', publish, 'pantry', io) ?? badSlug('--developer', developer, 'noor', io)
  if (refused) return refused
  const base = flags['base'] === undefined ? undefined : withoutTrailingSlash(flags['base'])
  const unsafeBase = base === undefined ? undefined : unsafe(base, io)
  if (unsafeBase) return unsafeBase
  if (existsSync(file)) {
    io.err(`${file} exists. Nothing was written. Add packages to it with: hypersona add <package>`)
    return { code: 1 }
  }
  const manifest: Manifest = { $schema: SCHEMA_URL, manifestVersion: 1 }
  if (base !== undefined) manifest.service = base
  if (developer !== undefined) manifest.developer = developer
  const written = [file]
  if (publish !== undefined) {
    manifest.publish = { name: publish, version: STARTER_VERSION, files: [`shapes/${publish}.ttl`], address: 'shapehub' }
    const starter = writeStarter(file, publish, io)
    if (starter) written.push(starter)
  }
  writeManifest(file, manifest)
  for (const path of written) io.out(`Wrote ${path}`)
  io.out(publish === undefined
    ? 'Next: hypersona search <words>, then hypersona add <package>'
    : `Next: describe your kinds in shapes/${publish}.ttl, then run hypersona check`)
  return { code: 0, result: { manifest: file, written, manifestContent: manifest } }
}

/** The usage answer for a --publish or --developer that is not a slug, or undefined when it is one or absent. */
function badSlug(flag: string, value: string | undefined, example: string, io: ShapesIo): Done | undefined {
  if (value === undefined || SLUG.test(value)) return undefined
  io.err(`Give ${flag} in lowercase letters, digits and dashes, such as ${example}.`)
  return { code: 2 }
}

/** Writes shapes/<name>.ttl next to the manifest, unless it exists. The path written, or undefined. */
function writeStarter(file: string, name: string, io: ShapesIo): string | undefined {
  const shapes = `shapes/${name}.ttl`
  const path = join(dirname(resolve(file)), shapes)
  if (existsSync(path)) {
    io.err(`${shapes} exists, so it was kept as it is.`)
    return undefined
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, relativeStarter())
  return join(dirname(file), shapes)
}

/** One shape to start a package of your own from, written with relative IRIs as the manifest's files are. */
export function relativeStarter(): string {
  return `@prefix hsd:    <https://hypersona.org/sdk/domain#> .
@prefix rdfs:   <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd:    <http://www.w3.org/2001/XMLSchema#> .
@prefix schema: <https://schema.org/> .

# One kind of document. Rename Thing, and give it the class your documents have.
# hypersona build, check and publish add the package from hypersona.json and give
# <#Thing> the address of the version they publish.
<#Thing> a hsd:Shape ;
    hsd:name "Thing" ;
    rdfs:label "Thing" ;
    hsd:targetClass schema:Thing ;
    hsd:property <#Thing-name> .

<#Thing-name> a hsd:Property ;
    rdfs:label "name" ;
    hsd:path schema:name ;
    hsd:datatype xsd:string ;
    hsd:minCount 1 ;
    hsd:maxCount 1 .
`
}

// ---- what ShapeHub lists ----

/** A package as the catalog shows it, for the words a search matches. */
interface Card { address: string, title?: string, description?: string, shapes?: string[] }

/** The catalog's cards by package name. A catalog that does not answer only makes the search match on less. */
async function cards(base: string, io: ShapesIo): Promise<Map<string, Card>> {
  const found = new Map<string, Card>()
  try {
    const home = await getJson(io, `${base}/api/catalog`) as { packagePicks?: Card[], categories?: { packages?: Card[] }[] }
    for (const card of [...(home.packagePicks ?? []), ...(home.categories ?? []).flatMap((category) => category.packages ?? [])]) {
      if (typeof card.address === 'string') found.set(card.address, card)
    }
  }
  catch {
    // Search on names alone.
  }
  return found
}

// ---- search ----

async function search({ words, flags }: Options, io: ShapesIo): Promise<Done> {
  const limit = flags['limit'] === undefined ? 20 : Number(flags['limit'])
  if (!Number.isInteger(limit) || limit < 1) {
    io.err('Give --limit as a whole number of 1 or more.')
    return { code: 2 }
  }
  const base = serviceOf(flags, io, manifestIfAny(flags['manifest'] ?? 'hypersona.json'))
  const refused = unsafe(base, io)
  if (refused) return refused
  let listed: Listing[]
  let catalog: Map<string, Card>
  try {
    [listed, catalog] = await Promise.all([listings(base, io), cards(base, io)])
  }
  catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
    return { code: 1 }
  }
  const wanted = words.map((word) => word.toLowerCase())
  const matches = matching(listed, catalog, wanted)
  const results = matches.slice(0, limit).map(({ listing, latest, card, kinds }) => ({
    package: listing.name,
    developer: listing.developer,
    title: card?.title ?? null,
    description: card?.description ?? null,
    latest: latest.version,
    address: atForm(`${listing.iri}/${latest.version}`),
    kinds,
    add: `hypersona add ${listing.name}`,
  }))
  printResults(results, words, matches.length, io)
  return { code: 0, result: { service: base, total: matches.length, results } }
}

/** The packages every word is found in, by name, title, description or kind; a package named by a word first. */
function matching(listed: Listing[], catalog: Map<string, Card>, wanted: string[]) {
  const matches = listed.map((listing) => {
    const latest = listing.versions[0]!
    const card = catalog.get(listing.name)
    const kinds = latest.shapes.map((shape) => shape.name)
    const haystack = [listing.name, card?.title, card?.description, ...(card?.shapes ?? []), ...kinds]
      .filter((text): text is string => typeof text === 'string').join('\n').toLowerCase()
    return { listing, latest, card, kinds, hit: wanted.every((word) => haystack.includes(word)) }
  }).filter((match) => match.hit)
  matches.sort((a, b) => Number(wanted.includes(b.listing.slug)) - Number(wanted.includes(a.listing.slug)) || a.listing.name.localeCompare(b.listing.name))
  return matches
}

interface SearchResult { package: string, latest: string, title: string | null, description: string | null, kinds: string[], add: string }

function printResults(results: SearchResult[], words: string[], total: number, io: ShapesIo): void {
  if (results.length === 0) io.out(words.length ? `ShapeHub lists no package that matches ${words.join(' ')}.` : 'ShapeHub lists no packages.')
  for (const result of results) {
    const title = result.title ? `  ${result.title}` : ''
    const description = result.description ? `: ${result.description}` : ''
    io.out(`${result.package} ${result.latest}${title}${description}`)
    io.out(`  kinds: ${result.kinds.join(', ') || 'none'}`)
    io.out(`  ${result.add}`)
  }
  if (total > results.length) io.out(`${total - results.length} more. Add words, or raise --limit.`)
}

// ---- add ----

/** What add settled on: the dependency to write, the version it resolves to now, and the kinds that version holds. */
interface Chosen { name: string, slug: string, dependency: Dependency, version: string, address: string, kinds: string[], kind?: string }

async function add({ words, flags }: Options, io: ShapesIo): Promise<Done> {
  const [spec, ...picked] = words
  if (!spec) return usage(io)
  const file = flags['manifest'] ?? 'hypersona.json'
  const read = loadManifest(file, io)
  if (!read) return { code: 2 }
  const manifest = read.manifest
  const base = safeBase(flags, io, manifest)
  if (typeof base !== 'string') return base
  const chosen = await choose(spec, flags, base, io)
  if (typeof chosen === 'string') {
    io.err(chosen)
    return { code: 1 }
  }
  const short = flags['as'] ?? chosen.slug
  const wrong = wrongKinds(spec, chosen, picked, io) ?? wrongName(short, manifest, io)
  if (wrong) return wrong
  const dependencies = manifest.dependencies ?? {}
  const before = Object.hasOwn(dependencies, short) ? dependencies[short] : undefined
  if (otherPackage(short, before, chosen, io)) return { code: 1 }
  dependencies[short] = chosen.dependency
  manifest.dependencies = dependencies
  const picks = await kindsToBind(base, chosen, picked, io)
  if ('code' in picks) return picks
  const bindings = addKinds(manifest, short, picks.kinds)
  const done = await save({ file, manifest, text: read.text, base, flags }, bindings.all, [short], io)
  if (done.code !== 0 && done.code !== 3) return { code: done.code }
  reportAdd(short, before, chosen, done, bindings.added, picks.skipped, io)
  return {
    code: done.code === 3 ? 1 : 0,
    result: {
      manifest: file, name: short, package: chosen.name, dependency: chosen.dependency, version: chosen.version, resolved: chosen.address,
      previous: before ?? null, kinds: bindings.added, files: picks.skipped, lock: done.lock, pulled: done.pulled,
    },
  }
}

/** True when the short name already names another package, after saying so. */
function otherPackage(short: string, before: Dependency | undefined, chosen: Chosen, io: ShapesIo): boolean {
  if (before === undefined || packageOf(before) === packageOf(chosen.dependency)) return false
  io.err(`"dependencies.${short}" is already ${describe(before)}. Give this package another short name with --as.`)
  return true
}

/** What add says it did: a move to another major version, the dependency, and the kinds it bound or left out. */
function reportAdd(short: string, before: Dependency | undefined, chosen: Chosen, done: { before?: Record<string, string> },
  added: Record<string, string>, skipped: string[], io: ShapesIo): void {
  const was = typeof before === 'string' ? before : before && done.before?.[short]
  if (was) warnMajor(short, was, chosen.address, io)
  io.out(`${addVerb(before, chosen.dependency)} ${short}: ${describe(chosen.dependency)}, now ${chosen.address}`)
  for (const [binding, kind] of Object.entries(added)) io.out(`  ${binding}: ${kind}`)
  if (skipped.length) io.out(`  ${skipped.join(', ')}: kinds of file, read and written with fileCollection, so no binding`)
}

/** The service to use, or the refusal of one that is not safe to send to. */
function safeBase(flags: Record<string, string>, io: ShapesIo, manifest: Manifest): string | Done {
  const base = serviceOf(flags, io, manifest)
  return unsafe(base, io) ?? base
}

/** What add was asked for, by address or by name, or the sentence that says why it is not there. */
async function choose(spec: string, flags: Record<string, string>, base: string, io: ShapesIo): Promise<Chosen | string> {
  try {
    return spec.startsWith('http://') || spec.startsWith('https://')
      ? await byAddress(spec, base, io)
      : await byName(spec, flags['exact'] === 'true', base, io)
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** The refusal of kinds named after the package that it does not hold, or after the address of one kind. */
function wrongKinds(spec: string, chosen: Chosen, picked: string[], io: ShapesIo): Done | undefined {
  if (chosen.kind !== undefined && picked.length) {
    io.err(`${spec} names one kind already. Give either the address of a kind or kinds after the package.`)
    return { code: 2 }
  }
  const missing = picked.filter((kind) => !chosen.kinds.includes(kind))
  if (missing.length === 0) return undefined
  io.err(`${chosen.name} ${chosen.version} has no kind ${missing.join(', ')}. Its kinds: ${chosen.kinds.join(', ') || 'none'}.`)
  return { code: 1 }
}

/** The refusal of a short name that is no slug or is the package under "publish". */
function wrongName(short: string, manifest: Manifest, io: ShapesIo): Done | undefined {
  if (!SLUG.test(short)) {
    io.err('Give --as in lowercase letters, digits and dashes, such as todo.')
    return { code: 2 }
  }
  if (manifest.publish?.name !== short) return undefined
  io.err(`"${short}" is the package under "publish". Give the dependency another short name with --as.`)
  return { code: 1 }
}

/**
 * The kinds to bind and the kinds of file left out. A kind of file is read and written as a file, with
 * fileCollection: it gets no binding, its details kind does. Naming one is refused.
 */
async function kindsToBind(base: string, chosen: Chosen, picked: string[], io: ShapesIo): Promise<{ kinds: string[], skipped: string[] } | Done> {
  const files = await fileKinds(base, chosen.name, io)
  const asked = chosen.kind === undefined ? picked : [chosen.kind]
  const named = asked.filter((kind) => files.has(kind))
  if (named.length) {
    const one = named.length === 1
    io.err(`${named.join(', ')} ${one ? 'is a kind' : 'are kinds'} of file, which get no binding: read and write ${one ? 'it' : 'them'} with fileCollection. Add the kind of ${one ? 'its' : 'their'} details instead, if there is one.`)
    return { code: 1 }
  }
  if (asked.length) return { kinds: asked, skipped: [] }
  return { kinds: chosen.kinds.filter((kind) => !files.has(kind)), skipped: chosen.kinds.filter((kind) => files.has(kind)) }
}

function addVerb(before: Dependency | undefined, now: Dependency): string {
  if (before === undefined) return 'Added'
  return describe(before) === describe(now) ? 'Kept' : 'Changed'
}

/**
 * A package by name, `todo` or `acme/recipes`, with an optional `@<version>`. The manifest gets the package's address
 * and a range: the one given, or ^ and the newest version, as npm writes it. With --exact, or `@1.4.0`, one version.
 */
async function byName(spec: string, exact: boolean, base: string, io: ShapesIo): Promise<Chosen | string> {
  const at = spec.lastIndexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  const asked = at > 0 ? spec.slice(at + 1) : ''
  const parts = name.split('/')
  if (parts.length > 2 || !parts.every((part) => SLUG.test(part))) {
    return `${spec} is not a package. Give a name such as todo, a developer's package such as acme/recipes, or the address of one version.`
  }
  if (!matcher(asked)) return `${asked} is not a version. Give 1.4.0, ^1.4, ~1.4.2, 1.x or latest.`
  const listing = (await listings(base, io)).find((found) => found.name === name)
  if (!listing) return `ShapeHub at ${base} lists no package ${name}. Look with: hypersona search ${parts.at(-1)}`
  const version = newest(listing, asked)
  if (!version) return `${name} has no version that matches ${asked}. Its versions: ${listing.versions.map((found) => found.version).join(', ')}.`
  const range = exact ? version.version : rangeFor(asked, version.version)
  return {
    name, slug: listing.slug, dependency: { package: listing.iri, version: range }, version: version.version,
    address: atForm(`${listing.iri}/${version.version}`), kinds: version.shapes.map((shape) => shape.name),
  }
}

/** The range add writes: the one asked for, or ^ and the newest version for none or latest, as npm does. */
function rangeFor(asked: string, newestVersion: string): string {
  return asked === '' || asked === 'latest' ? `^${newestVersion}` : asked
}

/**
 * A package by the address of one version, or a kind by its IRI. The manifest then holds that exact address, also for a
 * draft or a version waiting for review, which ShapeHub does not list; its kinds then come from the version's Turtle.
 */
async function byAddress(spec: string, base: string, io: ShapesIo): Promise<Chosen | string> {
  const hash = spec.indexOf('#')
  // Either spelling: todo@1.5.0 or todo/1.5.0. The manifest gets the @ form (THU-782).
  const address = slashForm(withoutTrailingSlash(hash < 0 ? spec : spec.slice(0, hash)))
  const kind = hash < 0 ? undefined : spec.slice(hash + 1)
  const segments = safePath(address)
  const version = segments?.at(-1)
  const slug = segments?.at(-2)
  if (!segments || !slug || !version || !SLUG.test(slug) || parseVersion(version) === undefined || (kind !== undefined && !kind)) {
    return `${spec} is not the address of one version of a package, such as ${SHAPEHUB}todo@1.5.0, or of a kind, such as ${SHAPEHUB}todo@1.5.0#Todo.`
  }
  const iri = address.slice(0, address.length - version.length - 1)
  const listing = (await listings(base, io)).find((found) => samePackage(found.iri, iri))
  const listed = listing?.versions.find((found) => found.version === version)
  const kinds = listed ? listed.shapes.map((shape) => shape.name) : await kindsInTurtle(address, base, io)
  if (kind !== undefined && !kinds.includes(kind)) return `${address} has no kind ${kind}. Its kinds: ${kinds.join(', ') || 'none'}.`
  return { name: listing?.name ?? slug, slug, dependency: atForm(address), version, address: atForm(address), kinds, ...(kind === undefined ? {} : { kind }) }
}

function safePath(address: string): string[] | undefined {
  try {
    return new URL(address).pathname.split('/').filter(Boolean)
  }
  catch {
    return undefined
  }
}

/** The shapes a version's Turtle declares at its address, for a version ShapeHub does not list. */
async function kindsInTurtle(address: string, base: string, io: ShapesIo): Promise<string[]> {
  // Read where the version is registered, which every Hypersona serves, whichever of its addresses was given.
  const known = registered(address)
  const url = known.startsWith(SHAPEHUB) ? `${base}/shapes/${known.slice(SHAPEHUB.length)}` : known
  if (!safeAddress(url)) throw new Error(`${address}: ShapeHub addresses must start with https://. Plain http is only for localhost and 127.0.0.1.`)
  let response: Response
  try {
    response = await io.fetch(url, { headers: { Accept: 'text/turtle' }, redirect: 'error' })
  }
  catch (error) {
    throw new Error(`Cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}: ShapeHub holds no such version`)
  const kinds: string[] = []
  for (const quad of new Parser({ format: 'text/turtle' }).parse(await response.text())) {
    const subject = registered(quad.subject.value)
    if (quad.predicate.value === RDF_TYPE && quad.object.value === HSD_SHAPE && subject.startsWith(`${known}#`)) {
      kinds.push(subject.slice(known.length + 1))
    }
  }
  return kinds
}

/** The kinds of file of a package, from its catalog page. None when the catalog does not show the package. */
async function fileKinds(base: string, name: string, io: ShapesIo): Promise<Set<string>> {
  try {
    const page = await getJson(io, `${base}/api/catalog/packages/${name}`) as { shapes?: { name?: string, content?: string }[] }
    return new Set((page.shapes ?? []).filter((shape) => shape.content === 'file' && typeof shape.name === 'string').map((shape) => shape.name!))
  }
  catch {
    return new Set()
  }
}

/** The address of a dependency's package, without a version. */
const packageOf = (dependency: Dependency) => typeof dependency === 'string'
  ? withoutTrailingSlash(slashForm(withoutTrailingSlash(dependency))).replace(/\/[^/]+$/, '')
  : withoutTrailingSlash(dependency.package)

/** A dependency in words: its address, or its package and range. */
const describe = (dependency: Dependency) => typeof dependency === 'string' ? dependency : `${withoutTrailingSlash(dependency.package)} ${dependency.version}`

/**
 * Puts each kind under "generate", named after the kind, or after the package and the kind when another package's kind
 * has that name. A kind already there keeps its name. Answers the bindings added and every binding of the package.
 */
function addKinds(manifest: Manifest, short: string, kinds: string[]): { added: Record<string, string>, all: string[] } {
  const generate = manifest.generate ?? { kinds: {} }
  const added: Record<string, string> = {}
  for (const kind of kinds) {
    const value = `${short}/${kind}`
    if (Object.values(generate.kinds).includes(value)) continue
    const plain = kind.replace(/[^\w$]/g, '_')
    const name = BINDING.test(plain) && !Object.hasOwn(generate.kinds, plain) ? plain : `${pascal(short)}${pascal(plain)}`
    generate.kinds[name] = value
    added[name] = value
  }
  if (Object.keys(generate.kinds).length) manifest.generate = generate
  const all = Object.entries(generate.kinds).filter(([, kind]) => kind.startsWith(`${short}/`)).map(([name]) => name)
  return { added, all }
}

const pascal = (text: string) => text.split(/[-_]/).filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join('')

// ---- update ----

/**
 * Resolves the dependencies with a range again, all or the ones named, to the newest version their range takes, as npm
 * update does. `name@<range>` sets a new range first; for a dependency pinned to one address it makes it a range.
 */
async function update({ words, flags }: Options, io: ShapesIo): Promise<Done> {
  const file = flags['manifest'] ?? 'hypersona.json'
  if (flags['as'] !== undefined || flags['exact'] !== undefined) return usage(io)
  const read = existingManifest(file, io)
  if (!read) return { code: 2 }
  const manifest = read.manifest
  const dependencies = manifest.dependencies ?? {}
  const asked = askedRanges(words, dependencies, io)
  if (!(asked instanceof Map)) return asked
  const base = safeBase(flags, io, manifest)
  if (typeof base !== 'string') return base
  const names = words.length ? [...asked.keys()] : Object.keys(dependencies)
  // A dependency pinned to one address that update turns into a range: where it was.
  const pinnedBefore = pinnedAddresses(names, dependencies)
  const kept = await setRanges(names, asked, dependencies, base, io)
  const refresh = names.filter((name) => typeof dependencies[name] !== 'string')
  const done = await save({ file, manifest, text: read.text, base, flags }, [], refresh, io)
  if (done.code !== 0 && done.code !== 3) return { code: done.code }
  const updated = movesOf(refresh, done, pinnedBefore, dependencies, kept, io)
  const pulled: string[] = []
  const code = done.code === 3 || !(await pullUnless(flags, file, base, manifest, updated, pulled, io)) ? 1 : 0
  for (const change of updated) io.out(`Moved ${change.name} to ${change.to}${was(change.from)}`)
  for (const stay of kept) io.out(`Kept ${stay.name}: ${stay.reason}`)
  return { code, result: { manifest: file, updated, kept, lock: done.lock, pulled } }
}

const was = (from: string | null) => (from ? ` (was ${from})` : '')

/** The manifest at `file`, or undefined after saying there is none or what is wrong with it. */
function existingManifest(file: string, io: ShapesIo): ReturnType<typeof loadManifest> {
  if (existsSync(file)) return loadManifest(file, io)
  io.err(`There is no ${file}. Make one with: hypersona init`)
  return undefined
}

/** The dependencies among `names` pinned to one address, by name: where update finds them before it sets a range. */
function pinnedAddresses(names: string[], dependencies: Record<string, Dependency>): Map<string, string> {
  return new Map(names.flatMap((name) => (typeof dependencies[name] === 'string' ? [[name, dependencies[name] as string]] : [])))
}

/** Pulls what moved unless --no-pull. False when a binding did not pull. */
async function pullUnless(flags: Record<string, string>, file: string, base: string, manifest: Manifest,
  updated: { name: string }[], pulled: string[], io: ShapesIo): Promise<boolean> {
  return flags['no-pull'] === 'true' || await pullMoved(file, base, manifest, updated, pulled, io)
}

/** The dependencies the lock moved, after warning of a move to another major version; the rest go to `kept`. */
function movesOf(refresh: string[], done: { lock?: Record<string, string>, before?: Record<string, string> }, pinnedBefore: Map<string, string>,
  dependencies: Record<string, Dependency>, kept: { name: string, reason: string }[], io: ShapesIo): { name: string, from: string | null, to: string }[] {
  const updated: { name: string, from: string | null, to: string }[] = []
  for (const name of refresh) {
    const to = done.lock?.[name]
    const from = done.before?.[name] ?? pinnedBefore.get(name)
    if (to && to !== from) {
      updated.push({ name, from: from ?? null, to })
      if (from) warnMajor(name, from, to, io)
    }
    else if (to) kept.push({ name, reason: `newest that ${describe(dependencies[name]!)} takes` })
  }
  return updated
}

/** The ranges `name@<range>` asks for by name, '' for a name alone, or the refusal of a name or range. */
function askedRanges(words: string[], dependencies: Record<string, Dependency>, io: ShapesIo): Map<string, string> | Done {
  const asked = new Map<string, string>()
  for (const word of words) {
    const at = word.indexOf('@')
    const name = at < 0 ? word : word.slice(0, at)
    const range = at < 0 ? '' : word.slice(at + 1)
    if (!Object.hasOwn(dependencies, name)) {
      io.err(`"dependencies" has no ${name}. Add it with: hypersona add ${name}`)
      return { code: 1 }
    }
    if (range && !matcher(range)) {
      io.err(`${range} is not a version. Give 1.4.0, ^1.4, ~1.4.2, 1.x or latest.`)
      return { code: 2 }
    }
    asked.set(name, range)
  }
  return asked
}

/**
 * Sets the ranges asked for in `dependencies`, and says which dependencies stay as they are and why. ShapeHub's list is
 * read once, and only when a pinned address becomes a range or a range becomes latest.
 */
async function setRanges(names: string[], asked: Map<string, string>, dependencies: Record<string, Dependency>, base: string,
  io: ShapesIo): Promise<{ name: string, reason: string }[]> {
  const kept: { name: string, reason: string }[] = []
  const needsList = names.some((name) => asked.get(name) && (typeof dependencies[name] === 'string' || asked.get(name) === 'latest'))
  const listed = needsList ? await listingsOrNothing(base, io) : []
  for (const name of names) {
    const reason = setRange(name, asked.get(name), dependencies, listed)
    if (reason) kept.push({ name, reason })
  }
  return kept
}

/** Sets the range asked for one dependency; the reason it stays as it is, or undefined when it was set or needs none. */
function setRange(name: string, range: string | undefined, dependencies: Record<string, Dependency>, listed: Listing[]): string | undefined {
  const dependency = dependencies[name]!
  if (!range) return typeof dependency === 'string' ? `pinned to ${dependency}. Give ${name}@<range> to move it` : undefined
  const newestListed = listed.find((found) => samePackage(found.iri, packageOf(dependency)))?.versions[0]
  if (typeof dependency === 'string') {
    if (!newestListed) return `ShapeHub does not list ${packageOf(dependency)}, so it stays at ${dependency}`
    dependencies[name] = { package: packageOf(dependency), version: range === 'latest' ? `^${newestListed.version}` : range }
  }
  // As add writes it: ^ and the newest version, so a later update stays within that major.
  else if (range === 'latest') dependency.version = newestListed ? `^${newestListed.version}` : 'latest'
  else dependency.version = range
  return undefined
}

/** Pulls the bindings of the dependencies that moved. False when a binding did not pull, after saying so. */
async function pullMoved(file: string, base: string, manifest: Manifest, updated: { name: string }[], pulled: string[],
  io: ShapesIo): Promise<boolean> {
  const moved = Object.entries(manifest.generate?.kinds ?? {})
    .filter(([, kind]) => updated.some((change) => kind.startsWith(`${change.name}/`))).map(([binding]) => binding)
  if (moved.length === 0) return true
  if (await pull(file, base, undefined, false, io, moved, pulled) === 0) return true
  io.err(`${file} and ${LOCK_FILE} are saved. Pull the bindings again with: hypersona pull`)
  return false
}

function warnMajor(name: string, from: string, to: string, io: ShapesIo): void {
  const sentence = majorMove(name, from, to)
  if (sentence) io.err(sentence)
}

async function listingsOrNothing(base: string, io: ShapesIo): Promise<Listing[]> {
  try {
    return await listings(base, io)
  }
  catch {
    return []
  }
}

// ---- the manifest on disk ----

function manifestIfAny(file: string): Manifest | undefined {
  try {
    return parseManifest(readFileSync(file, 'utf8'))
  }
  catch {
    return undefined
  }
}

/** The manifest and its text, a new one when the file is not there, or undefined after saying what is wrong. */
function loadManifest(file: string, io: ShapesIo): { manifest: Manifest, text: string | undefined } | undefined {
  if (!existsSync(file)) return { manifest: { $schema: SCHEMA_URL, manifestVersion: 1 }, text: undefined }
  const text = readFileSync(file, 'utf8')
  try {
    return { manifest: parseManifest(text), text }
  }
  catch (error) {
    io.err(`${file} is not a manifest: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function writeManifest(file: string, manifest: Manifest): void {
  mkdirSync(dirname(resolve(file)), { recursive: true })
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
}

/**
 * Checks the manifest, resolves its ranges into the lock (again for the dependencies in `refresh`), writes both, then
 * pulls the bindings named unless --no-pull. Code 0 when all is done, 1 when a range did not resolve and 2 when the
 * manifest would not be valid (nothing is written then), and 3 when both were written but a binding did not pull.
 */
/** The manifest save writes, where, against which service, and with which flags. */
interface Saving { file: string, manifest: Manifest, text: string | undefined, base: string, flags: Record<string, string> }

async function save({ file, manifest, text, base, flags }: Saving, bindings: string[], refresh: string[],
  io: ShapesIo): Promise<{ code: number, pulled: string[], lock?: Record<string, string>, before?: Record<string, string> }> {
  try {
    parseManifest(JSON.stringify(manifest))
  }
  catch (error) {
    io.err(`Nothing was written: the manifest would not be valid, because ${error instanceof Error ? error.message : String(error)}`)
    return { code: 2, pulled: [] }
  }
  const lockFile = lockFileOf(file)
  let resolution
  let before: Record<string, string> = {}
  try {
    const lock = readLock(lockFile)
    before = Object.fromEntries(Object.entries(lock?.dependencies ?? {}).map(([name, entry]) => [name, entry.resolved]))
    resolution = await resolveDependencies(manifest, lock, base, io, { refresh })
  }
  catch (error) {
    io.err(`Nothing was written: ${error instanceof Error ? error.message : String(error)}`)
    return { code: 1, pulled: [] }
  }
  writeManifest(file, manifest)
  io.out(`${text === undefined ? 'Wrote' : 'Updated'} ${file}`)
  if (resolution.changed) {
    writeLock(lockFile, resolution.lock)
    io.out(`Wrote ${lockFile}`)
  }
  const pulled: string[] = []
  if (flags['no-pull'] === 'true' || bindings.length === 0) return { code: 0, pulled, lock: resolution.resolved, before }
  const code = await pull(file, base, undefined, false, io, bindings, pulled)
  if (code !== 0) io.err(`${file} is saved. Pull the bindings again with: hypersona pull`)
  return { code: code === 0 ? 0 : 3, pulled, lock: resolution.resolved, before }
}
