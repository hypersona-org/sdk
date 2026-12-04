import { registered, shapeHubOf, slashForm } from './shape-iri.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { assemblePackage, packageAddress, parseManifest, resolveKind, withoutTrailingSlash, type Manifest } from './manifest.js'
import { Parser } from 'n3'
import type { Quad, Term } from 'n3'
import { generateShapeModule } from './typegen.js'
import { LOCK_FILE, lockFileOf, majorMove, readLock, resolveDependencies, writeLock } from './resolve.js'

/** What the command reads and writes, so that a test can stand in for the network, the disk and the terminal. */
export interface ShapesIo {
  fetch: typeof fetch
  env: Record<string, string | undefined>
  out: (line: string) => void
  err: (line: string) => void
  /** Waits before a retry. Default: a timer. */
  sleep?: (ms: number) => Promise<void>
}

interface Finding { code: string, message: string }
interface Change { shape: string, property: string | null, change: string, was: string | null, now: string | null }
interface Report {
  ok: boolean
  developer?: string | null
  slug?: string | null
  version?: string | null
  address?: string | null
  previous?: string | null
  errors?: Finding[]
  hints?: Finding[]
  changes?: Change[]
  /** True when the call stores, or would store, a draft. */
  draft?: boolean
  /** True when a draft of the caller is at the address, which the call replaces. */
  replacesDraft?: boolean
}
/** A version as the service lists it after a release. */
interface Released { address?: string, status?: string, review?: string }
/** What a JSON read of a version's address answers, with no credential: a boolean `reviewed`, unlike the PATCH answer. */
interface VersionRecord { developer?: string, slug?: string, version?: string, address?: string, sha256?: string, status?: string, reviewed?: boolean }
interface Problem { detail?: string, code?: string, errors?: Finding[], hints?: Finding[] }

export const USAGE = `Usage:
  hypersona init [--publish <package>] [--developer <name>] [--base <url>] [--manifest <file>]
  hypersona search [<words>...] [--base <url>] [--limit <n>]
  hypersona add <package>[@<version>] [<Kind>...] [--as <name>] [--exact] [--manifest <file>] [--base <url>] [--no-pull]
  hypersona update [<name>[@<version>]...] [--manifest <file>] [--base <url>] [--no-pull]
  hypersona pull [--manifest <file>] [--developer <name>] [--base <url>] [--check]
  hypersona check [<file>] [--manifest <file>] [--base <url>] [--draft]
  hypersona publish [<file>] [--manifest <file>] [--base <url>] [--draft]
  hypersona release [--manifest <file>] [--package <name> --version <version>] [--base <url>]
  hypersona status [--manifest <file>] [--package <name> --version <version>] [--base <url>]
  hypersona build [--manifest <file>] [--developer <name>] [--base <url>] [--out <file>]

Every command takes --json: it then prints one JSON object, also when it fails.
The exit code is 0 when fine, 1 when refused or failed, 2 on wrong usage.

init writes hypersona.json, and with --publish a package of your own with one
shape to start from. It never asks anything and never overwrites a file.

search lists the packages ShapeHub lists for everyone whose name, title,
description or kinds match every word, with each package's newest version, its
kinds and the add command for it. Without words it lists them all.

add puts a package under "dependencies" in hypersona.json (it writes the file
when there is none), its kinds under "generate", and then pulls their bindings.
<package> is a name, such as todo, a developer's package, such as acme/recipes,
or the address of one version or one kind. A name is written as the package's
address and a range of versions, as npm reads it: the one given after @ (1.4.0,
^1.4, ~1.4.2, 1.x), or ^ and the newest version. --exact writes the newest
version that matches as one version. hypersona.lock.json pins the version each
range resolved to; commit it. An address is written as that exact address, also
for a draft. Name kinds to add only those; without, every kind of the package is
added, except kinds of file, which you read and write with fileCollection.
Adding a package again changes its range.

update resolves each range, or the ones named, again to the newest version the
range takes, and pulls again. <name>@<version> sets a new range first, and turns
a dependency pinned to one address into a range; such a dependency is otherwise
kept. Moving to another major version means other kinds for consent, and says so.

pull writes a typed binding for each kind under "generate", from the JSON Schema
and JSON-LD context ShapeHub serves, sending no credential, at the versions
hypersona.lock.json pins (it pins a range that is not pinned yet). With --check
it writes nothing and exits 1 when a binding is not what ShapeHub serves or a
range is not pinned.

search, add, update and pull read the service from --base, HYPERSONA_BASE_URL or
"service" in the manifest, default https://app.hypersona.org.

check and publish read the service address from --base or HYPERSONA_BASE_URL,
and the publish credential from HYPERSONA_PUBLISH_TOKEN. Without <file>, they
build the package under "publish" in hypersona.json (or --manifest): its files
with relative IRIs resolved against the version's address, under the developer
name of the credential.

publish --draft saves the package as a draft at the address of its version. Only
your own account can use a draft, and publishing it again replaces it. release
fixes the draft as the published version, which never changes: the package and
version under "publish" in the manifest, or --package and --version. publish
without --draft publishes at once, and fixes a draft that is at that version
with the package it sends.

status says whether that version is a draft or published, and whether Hypersona
reviewed it, and gives the release command for a draft. It reads the same
package and version as release, and the same credential, to know your developer
name. The package page under Your shapes in Hypersona shows the same, with a
Release button.

build writes that package's Turtle (to --out, or prints it) without sending it.

The older spelling hypersona shapes <command> still works.`

export type { Manifest } from './manifest.js'

export const DEFAULT_BASE = 'https://app.hypersona.org'
const SHAPEHUB = 'https://hypersona.org/shapehub/'

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Runs \`hypersona shapes ...\` and returns the process exit code: 0 when fine, 1 on errors, 2 on wrong usage. */
export async function runShapes(argv: string[], io: ShapesIo): Promise<number> {
  const [group, command, ...args] = argv
  const named = args[0] !== undefined && !args[0].startsWith('--') ? args[0] : undefined
  const options = flags(named === undefined ? args : args.slice(1))
  if (group !== 'shapes' || !command || !['init', 'check', 'publish', 'release', 'status', 'pull', 'build'].includes(command) || !options
    || (command === 'init' && !named) || (['pull', 'build', 'release', 'status'].includes(command) && named)
    || (options['draft'] && command !== 'check' && command !== 'publish')
    || (options['version'] !== undefined && command !== 'release' && command !== 'status')) {
    io.err(USAGE)
    return 2
  }
  const base = withoutTrailingSlash(options['base'] ?? io.env['HYPERSONA_BASE_URL'] ?? '')
  if (command === 'init') {
    return init(named!, options, base, io)
  }
  const manifestFile = options['manifest'] ?? 'hypersona.json'
  if (command === 'pull') {
    return pull(manifestFile, base, options['developer'], options['check'] === 'true', io)
  }
  if (command === 'build') {
    return build(manifestFile, base, options['developer'], options['out'], io)
  }
  if (command === 'release') {
    return release(manifestFile, options['package'], options['version'], base, io)
  }
  if (command === 'status') {
    return status(manifestFile, options['package'], options['version'], base, io)
  }
  return send(command as 'check' | 'publish', options['draft'] === 'true', named, manifestFile, base, io)
}

/** The address to send the publish credential to and the credential, or the exit code after saying what is missing. */
function destination(base: string, io: ShapesIo): { token: string } | number {
  if (!base) {
    io.err('Give the service address with --base or HYPERSONA_BASE_URL.')
    return 2
  }
  if (!safeAddress(base)) {
    io.err(`The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
    return 2
  }
  const token = io.env['HYPERSONA_PUBLISH_TOKEN']
  if (!token) {
    io.err('Set HYPERSONA_PUBLISH_TOKEN to a publish credential. Make one in the developer area.')
    return 2
  }
  return { token }
}

/** A version of the caller's own: where it is and the credential that names its developer. */
interface Owned { slug: string, version: string, address: string, token: string }

/**
 * The version that release and status act on: the manifest's package and version, or the ones named, at the address
 * under the developer name of the publish credential. Answers the exit code after saying what is missing.
 */
async function ownVersion(command: string, manifestFile: string, named: string | undefined, version: string | undefined, base: string, io: ShapesIo): Promise<Owned | number> {
  if ((named === undefined) !== (version === undefined)) {
    io.err(`Give both --package and --version, or neither to ${command} the package under "publish" in the manifest.`)
    return 2
  }
  let slug = named
  if (slug === undefined) {
    // As for check and publish, the manifest names the package and never the address the credential goes to.
    const manifest = readManifest(manifestFile, io)
    if (!manifest) return 2
    if (!manifest.publish) {
      io.err(`Give --package and --version, or describe the package under "publish" in ${manifestFile}.`)
      return 2
    }
    slug = manifest.publish.name
    version = manifest.publish.version
  }
  const to = destination(base, io)
  if (typeof to === 'number') return to
  // The version's address holds the developer name, which the service tells for the publish credential.
  const developer = await developerOf(base, to.token, io)
  if (!developer) return 1
  const address = `${base}/shapes/${encodeURIComponent(developer)}/${encodeURIComponent(slug)}/${encodeURIComponent(version!)}`
  return { slug, version: version!, address, token: to.token }
}

/** Fixes a draft as the published version: the manifest's package and version, or the ones named. */
async function release(manifestFile: string, named: string | undefined, version: string | undefined, base: string, io: ShapesIo): Promise<number> {
  const owned = await ownVersion('release', manifestFile, named, version, base, io)
  if (typeof owned === 'number') return owned
  let response: Response
  try {
    response = await io.fetch(owned.address, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${owned.token}`, 'Content-Type': 'application/merge-patch+json', 'Accept': 'application/json' },
      body: JSON.stringify({ status: 'published' }),
      redirect: 'error',
    })
  }
  catch (error) {
    io.err(`Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const body = await json(response) as Released & Problem
  if (response.status !== 200) {
    return refused(body, response.status, io)
  }
  io.out(`Released ${body.address}`)
  io.out(body.review === 'reviewed'
    ? 'It never changes from here. Hypersona reviewed it, so it is listed for everyone.'
    : 'It never changes from here. Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.')
  return 0
}

/** Says whether a version of the caller's is a draft or published, and how to release a draft. */
async function status(manifestFile: string, named: string | undefined, version: string | undefined, base: string, io: ShapesIo): Promise<number> {
  const owned = await ownVersion('show', manifestFile, named, version, base, io)
  if (typeof owned === 'number') return owned
  let response: Response
  try {
    // The version's record is read by address like its files: no credential goes with it.
    response = await io.fetch(owned.address, { headers: { 'Accept': 'application/json' }, redirect: 'error' })
  }
  catch (error) {
    io.err(`Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const body = await json(response) as VersionRecord & Problem
  if (response.status !== 200) {
    return refused(body, response.status, io)
  }
  const name = `${owned.slug} ${owned.version}`
  if (body.status === 'draft') {
    io.out(`${name} is a draft at ${body.address ?? owned.address}`)
    io.out('Only your own account can use it, and publishing it with --draft again replaces it.')
    io.out(`Release it with: hypersona release --package ${owned.slug} --version ${owned.version}`)
    return 0
  }
  io.out(`${name} is published at ${body.address ?? owned.address}`)
  io.out(body.reviewed === true
    ? 'It never changes. Hypersona reviewed it, so it is listed for everyone.'
    : 'It never changes. Anyone with its address can use it. It is listed for everyone after Hypersona reviews it.')
  return 0
}

/** Checks or publishes the package in `file`, or the one the manifest describes when no file is given. */
async function send(command: 'check' | 'publish', draft: boolean, file: string | undefined, manifestFile: string, base: string, io: ShapesIo): Promise<number> {
  // The address comes from --base or HYPERSONA_BASE_URL only, never from the manifest: check and publish send the
  // publish credential, and a repository's hypersona.json must not decide where it goes.
  let manifest: Manifest | undefined
  if (file === undefined) {
    manifest = readManifest(manifestFile, io)
    if (!manifest) return 2
    if (!manifest.publish) {
      io.err(`Give the package file, or describe the package under "publish" in ${manifestFile}.`)
      return 2
    }
  }
  const to = destination(base, io)
  if (typeof to === 'number') return to
  const turtle = manifest ? await manifestTurtle(manifestFile, manifest, base, to.token, io) : fileTurtle(file!, io)
  if (typeof turtle === 'number') return turtle
  return post(command, draft, base, to.token, turtle, io)
}

/**
 * Sends the package to the service, with the credential, and prints what it answered. A check and a publish are a
 * POST. A draft is a PUT to the address of its version, which a check names first.
 */
async function post(command: 'check' | 'publish', draft: boolean, base: string, token: string, turtle: string, io: ShapesIo): Promise<number> {
  const saves = command === 'publish' && draft
  let response: Response
  let body: Report & Problem
  try {
    response = await deliver(`${base}/shapes${saves || command === 'check' ? '/checks' : ''}`, 'POST', token, turtle, io)
    body = await json(response) as Report & Problem
    if (saves && response.status === 200 && body.ok) {
      const address = body.address
      if (typeof address !== 'string' || !ownAddress(address, base)) {
        io.err(`The service named no address under ${base}/shapes/ or ${shapeHubOf(base)}/ for this version. Nothing was saved.`)
        return 1
      }
      response = await deliver(address, 'PUT', token, turtle, io)
      body = await json(response) as Report & Problem
    }
  }
  catch (error) {
    io.err(`Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  if (onlyVersionExists(body)) {
    return (await alreadyPublished(turtle, base, io)) ?? refused(body, response.status, io)
  }
  if (response.status === 200 || response.status === 201) {
    // The words are those of what was asked: a check never stores, so the service does not say draft for one.
    return report({ ...body, draft }, command === 'publish', io)
  }
  return refused(body, response.status, io)
}

function deliver(url: string, method: 'POST' | 'PUT', token: string, turtle: string, io: ShapesIo): Promise<Response> {
  return io.fetch(url, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'text/turtle', 'Accept': 'application/json' },
    body: turtle,
    // The credential goes to the address that was given and nowhere else.
    redirect: 'error',
  })
}

/** True when the one thing the service holds against the package is that its version is already published. */
function onlyVersionExists(body: Report & Problem): boolean {
  const errors = body.errors ?? []
  return errors.length === 0 ? body.code === 'version_exists' : errors.length === 1 && errors[0]!.code === 'version_exists'
}

/**
 * A version that is already published is fine when it holds the same statements as the package: running check or
 * publish again then does nothing. Undefined when that cannot be told, so the service's refusal is printed.
 */
async function alreadyPublished(turtle: string, base: string, io: ShapesIo): Promise<number | undefined> {
  const local = statements(turtle)
  const address = local && versionAddress(local)
  if (!local || !address || !ownAddress(address, base)) return undefined
  let served: Set<string> | undefined
  try {
    // No credential: a published version is public.
    // Read where the version is registered: the same file as at ShapeHub's own address, on this Hypersona.
    const response = await io.fetch(registered(address), { headers: { Accept: 'text/turtle' }, redirect: 'error' })
    served = response.ok ? statements(await response.text()) : undefined
  }
  catch {
    served = undefined
  }
  if (!served) return undefined
  if (served.size === local.size && [...local].every((statement) => served.has(statement))) {
    io.out(`${address} is already published with the same package. Nothing to do.`)
    return 0
  }
  io.err(`${address} is already published, and this package differs from it. A published version never changes: raise the version.`)
  return 1
}

/** The statements of a Turtle document, one string each, or undefined when it has blank nodes or does not parse. */
function statements(turtle: string): Set<string> | undefined {
  let quads: Quad[]
  try {
    quads = new Parser({ format: 'text/turtle' }).parse(turtle)
  }
  catch {
    return undefined
  }
  const term = (t: Term): string | undefined => {
    if (t.termType === 'NamedNode') return `<${t.value}>`
    if (t.termType === 'Literal') return `${JSON.stringify(t.value)}^^<${t.datatype.value}>@${t.language}`
    return undefined
  }
  const keys = new Set<string>()
  for (const q of quads) {
    const parts = [term(q.subject), term(q.predicate), term(q.object)]
    if (parts.includes(undefined)) return undefined
    keys.add(parts.join(' '))
  }
  return keys
}

/** The address of the version a package describes: its hsd:Package node and hsd:packageVersion. */
function versionAddress(keys: Set<string>): string | undefined {
  const PACKAGE = ' <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://hypersona.org/sdk/domain#Package>'
  const homes = [...keys].filter((k) => k.endsWith(PACKAGE)).map((k) => k.slice(1, k.indexOf('>')))
  if (homes.length !== 1) return undefined
  const prefix = `<${homes[0]}> <https://hypersona.org/sdk/domain#packageVersion> "`
  const version = [...keys].find((k) => k.startsWith(prefix))
  if (!version) return undefined
  return `${homes[0]}/${JSON.parse(version.slice(prefix.length - 1, version.indexOf('^^')))}`
}

/** The manifest's package, built under the developer name of the publish credential, or the exit code. */
async function manifestTurtle(manifestFile: string, manifest: Manifest, base: string, token: string, io: ShapesIo): Promise<string | number> {
  const developer = await developerOf(base, token, io)
  if (!developer) return 1
  if (manifest.developer && manifest.developer !== developer) {
    io.err(`${manifestFile} names the developer ${manifest.developer}, but this publish credential publishes under ${developer}. Nothing was sent.`)
    return 2
  }
  return assemble(manifestFile, manifest, base, developer, io) ?? 2
}

function fileTurtle(file: string, io: ShapesIo): string | number {
  try {
    return readFileSync(file, 'utf8')
  }
  catch {
    io.err(`Cannot read ${file}.`)
    return 2
  }
}

/** Prints why the service refused: its findings, or its sentence and code. */
function refused(problem: Problem, status: number, io: ShapesIo): number {
  const errors = problem.errors ?? []
  if (errors.length === 0) {
    const detail = problem.detail ?? 'The service answered ' + status + '.'
    io.err(problem.code ? `${detail} (${problem.code})` : detail)
  }
  findings(errors, problem.hints ?? [], io)
  return 1
}

/** The publish credential travels in a header, so the address is https, or http on this computer. */
export function safeAddress(base: string): boolean {
  let url: URL
  try {
    url = new URL(base)
  }
  catch {
    return false
  }
  if (url.username !== '' || url.password !== '') {
    return false
  }
  return url.protocol === 'https:' || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))
}

function report(result: Report, published: boolean, io: ShapesIo): number {
  findings(result.errors ?? [], result.hints ?? [], io)
  if (!result.ok) {
    return 1
  }
  for (const line of outcome(result, published)) io.out(line)
  const changes = result.changes ?? []
  if (result.previous) {
    io.out(changes.length === 0 ? `No changes against ${result.previous}.` : `Changes against ${result.previous}:`)
  }
  for (const change of changes) {
    const what = change.property ? `${change.shape}.${change.property}` : change.shape
    const detail = change.change === 'changed' ? `: ${change.was} -> ${change.now}` : ''
    io.out(`  ${change.change} ${what}${detail}`)
  }
  return 0
}

/** What a check would do, or what a publish did, in the words of a draft or of a published version. */
function outcome(result: Report, published: boolean): string[] {
  const { address, draft, replacesDraft } = result
  if (!published) {
    const fine = `${result.slug} ${result.version} is fine.`
    if (draft) return [`${fine} It would ${replacesDraft ? 'replace your draft' : 'be saved as a draft'} at ${address}`]
    return [`${fine} It would be published at ${address}${replacesDraft ? ', in place of your draft there' : ''}`]
  }
  if (draft) {
    return [
      `${replacesDraft ? 'Replaced' : 'Saved'} the draft ${address}`,
      'Only your own account can use it. Publish it with --draft again to replace it, or fix it with: hypersona shapes release',
    ]
  }
  return [
    `Published ${address}${replacesDraft ? ', in place of your draft there' : ''}`,
    'Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.',
  ]
}

function findings(errors: Finding[], hints: Finding[], io: ShapesIo): void {
  for (const error of errors) {
    io.err(`error ${error.code}: ${error.message}`)
  }
  for (const hint of hints) {
    io.err(`hint ${hint.code}: ${hint.message}`)
  }
}

function init(file: string, options: Record<string, string>, base: string, io: ShapesIo): number {
  const developer = options['developer']
  const slug = options['package']
  if (!developer || !slug || !SLUG.test(developer) || !SLUG.test(slug)) {
    io.err('Give --developer and --package, in lowercase letters, numbers and hyphens.')
    return 2
  }
  if (!base) {
    io.err('Give the service address with --base or HYPERSONA_BASE_URL. Package addresses start with it.')
    return 2
  }
  if (existsSync(file)) {
    io.err(`${file} exists. Nothing was written.`)
    return 1
  }
  writeFileSync(file, starter(base, developer, slug))
  io.out(`Wrote ${file}. Edit it, then run: hypersona check ${file}`)
  return 0
}

/** A small package with one shape, written for the address it will be published at. */
export function starter(base: string, developer: string, slug: string): string {
  // A new package is named at ShapeHub's own address: https://shapehub.org/{developer}/{slug} on the hosted service.
  const home = `${shapeHubOf(base)}/${developer}/${slug}`
  return `@prefix hsd:    <https://hypersona.org/sdk/domain#> .
@prefix rdfs:   <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd:    <http://www.w3.org/2001/XMLSchema#> .
@prefix schema: <https://schema.org/> .
@prefix :       <${home}/0.1.0#> .

# The package. Its address is ${home}/0.1.0.
# A published version never changes: to change something, raise hsd:packageVersion
# and the version in the ":" prefix above, then publish again.
<${home}> a hsd:Package ;
    hsd:slug "${slug}" ;
    hsd:packageVersion "0.1.0" ;
    hsd:contains :Thing .

# One kind of document. Rename Thing, and give it the class your documents have.
:Thing a hsd:Shape ;
    hsd:name "Thing" ;
    rdfs:label "Thing" ;
    hsd:targetClass schema:Thing ;
    hsd:property :Thing-name .

:Thing-name a hsd:Property ;
    rdfs:label "name" ;
    hsd:path schema:name ;
    hsd:datatype xsd:string ;
    hsd:minCount 1 ;
    hsd:maxCount 1 .
`
}

function flags(rest: string[]): Record<string, string> | undefined {
  const values: Record<string, string> = {}
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]
    if (key === '--check' || key === '--draft') {
      values[key.slice(2)] = 'true'
      i -= 1
      continue
    }
    const value = rest[i + 1]
    if (!key || !['--base', '--developer', '--package', '--manifest', '--out', '--version'].includes(key) || value === undefined) {
      return undefined
    }
    values[key.slice(2)] = value
  }
  return values
}

function readManifest(file: string, io: ShapesIo): Manifest | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  }
  catch {
    io.err(`Cannot read ${file}. It starts with {"manifestVersion": 1}, such as {"manifestVersion": 1, "dependencies": {"todo": "${SHAPEHUB}todo/1.4.0"}, "generate": {"kinds": {"Todo": "todo/Todo"}}}.`)
    return undefined
  }
  try {
    return parseManifest(text)
  }
  catch (error) {
    io.err(`${file} is not a manifest: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** Reads the package files, relative to the manifest, and builds the package for one service and developer. */
function assemble(manifestFile: string, manifest: Manifest, base: string, developer: string, io: ShapesIo): string | undefined {
  const pkg = manifest.publish!
  const root = dirname(resolve(manifestFile))
  const sources: { file: string, turtle: string }[] = []
  for (const file of pkg.files) {
    try {
      sources.push({ file, turtle: readFileSync(join(root, file), 'utf8') })
    }
    catch {
      io.err(`Cannot read ${file}, which ${manifestFile} lists under "publish.files".`)
      return undefined
    }
  }
  try {
    return assemblePackage(pkg, sources, base, developer)
  }
  catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
    return undefined
  }
}

/** Asks the service which developer name the publish credential publishes under. A check of nothing names it. */
async function developerOf(base: string, token: string, io: ShapesIo): Promise<string | undefined> {
  let response: Response
  try {
    response = await io.fetch(`${base}/shapes/checks`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'text/turtle', 'Accept': 'application/json' },
      body: '',
      redirect: 'error',
    })
  }
  catch (error) {
    io.err(`Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  const body = await json(response) as Report & Problem
  if (response.status === 200 && typeof body.developer === 'string' && SLUG.test(body.developer)) return body.developer
  refused(body, response.status, io)
  return undefined
}

function build(manifestFile: string, given: string, developerFlag: string | undefined, out: string | undefined, io: ShapesIo): number {
  const manifest = readManifest(manifestFile, io)
  if (!manifest) return 2
  if (!manifest.publish) {
    io.err(`${manifestFile} has no "publish" package to build.`)
    return 2
  }
  const developer = developerFlag ?? manifest.developer
  if (!developer || !SLUG.test(developer)) {
    io.err(`Name the developer with --developer or "developer" in ${manifestFile}: the package address holds it.`)
    return 2
  }
  const base = given || withoutTrailingSlash(manifest.service ?? '') || DEFAULT_BASE
  if (!safeAddress(base)) {
    io.err(`The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
    return 2
  }
  const turtle = assemble(manifestFile, manifest, base, developer, io)
  if (turtle === undefined) return 2
  if (out) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, turtle)
    io.out(`Wrote ${out} for ${packageAddress(base, developer, manifest.publish).address}`)
  }
  else {
    io.out(turtle)
  }
  return 0
}

/**
 * True for an address of this Hypersona's ShapeHub: under `{base}/shapes/`, or under ShapeHub's own address for it
 * (`https://shapehub.org/` for `https://app.hypersona.org`). The publish credential goes to no other address.
 */
function ownAddress(address: string, base: string): boolean {
  return address.startsWith(`${base}/shapes/`) || address.startsWith(`${shapeHubOf(base)}/`)
}

/** Where ShapeHub serves a shape, from its IRI: a shared kind under {base}/shapes, a developer's at its own address. */
export function shapeAddress(given: string, base: string): { address: string, slug: string, version: string, name: string } | undefined {
  // The files are read at the slash address, which every Hypersona serves; the @ form is its alias (THU-782).
  // A shape named at ShapeHub's own address is read where it is registered, which is the same file.
  const iri = registered(slashForm(given))
  const hash = iri.indexOf('#')
  if (hash < 0) return undefined
  const name = iri.slice(hash + 1)
  const path = iri.slice(0, hash)
  const address = path.startsWith(SHAPEHUB) ? `${base}/shapes/${path.slice(SHAPEHUB.length)}` : path
  const segments = new URL(address).pathname.split('/').filter(Boolean)
  const [slug, version] = segments.slice(-2)
  if (!name || !slug || !version || !/^\d+\.\d+\.\d+/.test(version)) return undefined
  return { address, slug, version, name }
}

/**
 * Writes, or with check compares, the binding of each kind under "generate". `only` keeps the bindings named, so
 * add and update pull what they changed and nothing else. `written` collects the files written.
 */
export async function pull(file: string, given: string, developerFlag: string | undefined, check: boolean, io: ShapesIo,
  only?: string[], written?: string[]): Promise<number> {
  const manifest = readManifest(file, io)
  if (!manifest) return 2
  const base = given || withoutTrailingSlash(manifest.service ?? '') || DEFAULT_BASE
  if (!safeAddress(base)) {
    io.err(`The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
    return 2
  }
  const kinds = Object.entries(manifest.generate?.kinds ?? {}).filter(([name]) => !only || only.includes(name))
  if (kinds.length === 0) {
    if (only) return 0
    io.err(`${file} lists no kinds under "generate".`)
    return 2
  }
  const developer = developerFlag ?? manifest.developer
  const folder = manifest.generate?.folder ?? 'src/kinds'
  const resolved = await pinned(file, manifest, base, check, io)
  if (!resolved) return check ? 1 : 2
  const targets: Target[] = []
  for (const [name, kind] of kinds) {
    const target = targetOf(name, kind, { manifest, base, developer, resolved }, join(dirname(file), folder, `${name}.ts`), io)
    if (!target) return 2
    targets.push(target)
  }
  // Every kind is fetched at once; what each gave is then written, or compared, in the manifest's order.
  const modules = await Promise.all(targets.map((target) => moduleOf(target, io)))
  let failed = 0
  targets.forEach((target, i) => {
    const generated = modules[i]
    if (generated === undefined || !settle(target, generated, check, io)) failed++
    else if (!check) written?.push(target.out)
  })
  if (check && failed === 0) io.out(`Every binding matches what ShapeHub serves.`)
  return failed === 0 ? 0 : 1
}

interface Target { shape: string, out: string, where: NonNullable<ReturnType<typeof shapeAddress>> }

/**
 * The version each dependency with a range resolves to, from hypersona.lock.json, which it writes when a range is not
 * pinned yet. With check it writes nothing and fails when the lock does not pin every range.
 */
async function pinned(file: string, manifest: Manifest, base: string, check: boolean, io: ShapesIo): Promise<Record<string, string> | undefined> {
  const lockFile = lockFileOf(file)
  try {
    const lock = readLock(lockFile)
    const resolution = await resolveDependencies(manifest, lock, base, io, { frozen: check })
    if (resolution.changed && check) {
      io.err(`${lockFile} pins dependencies the manifest no longer asks for. Run hypersona pull, and commit ${LOCK_FILE}.`)
      return undefined
    }
    if (resolution.changed) {
      writeLock(lockFile, resolution.lock)
      io.out(`Wrote ${lockFile}`)
    }
    for (const move of resolution.majors) io.err(majorMove(move.name, move.from, move.to)!)
    return resolution.resolved
  }
  catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
    return undefined
  }
}

/** Where one `generate.kinds` entry is served and where its binding goes, or undefined after saying what is wrong. */
/** What a kind of the manifest is read against: the manifest, the service, the developer and the resolved ranges. */
interface KindContext { manifest: Manifest, base: string, developer: string | undefined, resolved: Record<string, string> }

function targetOf(name: string, kind: string, { manifest, base, developer, resolved }: KindContext, out: string,
  io: ShapesIo): Target | undefined {
  let shape: string
  try {
    shape = resolveKind(kind, manifest, base, developer, resolved)
  }
  catch (error) {
    io.err(`"generate.kinds.${name}": ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  const where = shapeAddress(shape, base)
  if (!where) {
    io.err(`"generate.kinds.${name}" is ${kind}, whose package address has no version.`)
    return undefined
  }
  if (!safeAddress(where.address)) {
    io.err(`${shape}: ShapeHub addresses must start with https://. Plain http is only for localhost and 127.0.0.1.`)
    return undefined
  }
  return { shape, out, where }
}

/** The binding module of one kind, from the schema and context ShapeHub serves, or undefined after saying why not. */
async function moduleOf({ shape, where }: Target, io: ShapesIo): Promise<string | undefined> {
  try {
    const [schema, context] = await Promise.all([
      fetchJson(io, `${where.address}/${where.name}.schema.json`),
      fetchJson(io, `${where.address}/${where.name}.context.jsonld`),
    ])
    return generateShapeModule({ schema, context, slug: where.slug, version: where.version, iri: shape, bindingModule: '@hypersona-org/sdk' })
  }
  catch (error) {
    io.err(`${shape}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** Writes the binding, or with --check compares it with the file. False when the file is not what ShapeHub serves. */
function settle({ shape, out, where }: Target, generated: string, check: boolean, io: ShapesIo): boolean {
  if (check) {
    const current = existsSync(out) ? readFileSync(out, 'utf8') : undefined
    if (current === generated) return true
    io.err(`${out} is not what ShapeHub serves for ${shape}. Run: hypersona pull`)
    return false
  }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, generated)
  io.out(`Wrote ${out} from ${where.address}`)
  return true
}

/** Waits before each retry of a shape file that answered 404: a version published a moment ago can still be on its way. */
const RETRIES_MS = [2000, 4000, 8000]

async function fetchJson(io: ShapesIo, url: string, attempt = 0): Promise<unknown> {
  // No credential: ShapeHub serves shapes to anyone.
  const response = await io.fetch(url, { headers: { Accept: 'application/json, application/ld+json, application/schema+json' }, redirect: 'error' })
  if (response.ok) return response.json()
  const wait = RETRIES_MS[attempt]
  if (response.status !== 404 || wait === undefined) throw new Error(`${url} answered ${response.status}`)
  await (io.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(wait)
  return fetchJson(io, url, attempt + 1)
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json()
  }
  catch {
    return {}
  }
}
