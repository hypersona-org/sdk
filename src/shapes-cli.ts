import { atForm, registered, shapeHubOf, slashForm } from './shape-iri.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { assemblePackage, packageAddress, parseManifest, resolveKind, withoutTrailingSlash, type Manifest } from './manifest.js'
import { Parser } from 'n3'
import type { Quad, Term } from 'n3'
import { generateShapeModule } from './typegen.js'
import { LOCK_FILE, lockFileOf, majorMove, readLock, resolveDependencies, writeLock } from './resolve.js'
import { count, detail, docs, done, failed, fix, item, next, refuse, short, warning } from './say.js'
import { command, commandHelp, USAGE as USAGE_TEXT } from './help.js'
import type { Terminal } from './term.js'

/** What the command reads and writes, so that a test can stand in for the network, the disk and the terminal. */
export interface ShapesIo {
  fetch: typeof fetch
  env: Record<string, string | undefined>
  out: (line: string) => void
  err: (line: string) => void
  /** Waits before a retry. Default: a timer. */
  sleep?: (ms: number) => Promise<void>
  /** The terminal the output goes to, which sets its look (term.ts). None: quiet, no colour, no time. */
  term?: Terminal
  /** Takes the fields a command answers besides its exit code, for --json. */
  record?: (fields: Record<string, unknown>) => void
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

export { USAGE_TEXT as USAGE }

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
    return wrongUsage(io, command)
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

/**
 * Says that a command was used wrongly and shows how that command is used, or for no known command the closest one.
 * Answers exit code 2.
 */
export function wrongUsage(io: ShapesIo, name: string | undefined): number {
  const help = command(name)
  if (help) {
    refuse(io, `That is not how \`hypersona ${help.name}\` is used.`)
    io.err('')
    io.err(`Usage: ${help.usage}`)
    fix(io, `See \`hypersona help ${help.name}\` for what it does.`, help.docs)
    return 2
  }
  refuse(io, name ? `hypersona has no command ${name}.` : 'Give a command.')
  fix(io, 'See every command with `hypersona help`.')
  return 2
}

/** The help of one command, or of all, on stdout. */
export function showHelp(io: ShapesIo, name: string | undefined): number {
  const help = name === undefined ? undefined : commandHelp(name)
  if (name !== undefined && !help) return wrongUsage(io, name)
  io.out(help ?? USAGE_TEXT)
  const page = command(name)?.docs
  if (page) docs(io, page)
  return 0
}

/**
 * The address to send the publish credential to and the credential, or the exit code after saying what is missing.
 * The address is the one given with --base or HYPERSONA_BASE_URL, or the hosted service. A repository's hypersona.json
 * never decides where the credential goes: one that names another service stops the command until the caller says so,
 * also when the command names its file or package and needs nothing else from the manifest.
 */
function destination(given: string, manifestFile: string, io: ShapesIo): { base: string, token: string } | number {
  if (!given && existsSync(manifestFile)) {
    const manifest = readManifest(manifestFile, io)
    if (!manifest) return 2
    const service = withoutTrailingSlash(manifest.service ?? '')
    if (service && service !== DEFAULT_BASE) {
      refuse(io, `${manifestFile} names the service ${service}. Say where your publish key goes with --base or HYPERSONA_BASE_URL.`)
      return 2
    }
  }
  const base = given || DEFAULT_BASE
  if (!safeAddress(base)) {
    refuse(io, `The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
    return 2
  }
  const token = io.env['HYPERSONA_PUBLISH_TOKEN']
  if (!token) {
    refuse(io, `Set HYPERSONA_PUBLISH_TOKEN to a publish key. You make one, signed in, at ${base}/admin/developer/publish-keys`)
    return 2
  }
  return { base, token }
}

/** A version of the caller's own: where it is and the credential that names its developer. */
interface Owned { developer: string, slug: string, version: string, base: string, address: string, token: string }

/**
 * The version that release and status act on: the manifest's package and version, or the ones named, at the address
 * under the developer name of the publish credential. Answers the exit code after saying what is missing.
 */
async function ownVersion(command: string, manifestFile: string, named: string | undefined, version: string | undefined, given: string, io: ShapesIo): Promise<Owned | number> {
  if ((named === undefined) !== (version === undefined)) {
    refuse(io, `Give both --package and --version, or neither to ${command} the package under "publish" in the manifest.`)
    return 2
  }
  let slug = named
  if (slug === undefined) {
    // As for check and publish, the manifest names the package and never the address the credential goes to.
    const manifest = readManifest(manifestFile, io)
    if (!manifest) return 2
    if (!manifest.publish) {
      refuse(io, `Give --package and --version, or describe the package under "publish" in ${manifestFile}.`)
      return 2
    }
    slug = manifest.publish.name
    version = manifest.publish.version
  }
  const to = destination(given, manifestFile, io)
  if (typeof to === 'number') return to
  const { base } = to
  // The version's address holds the developer name, which the service tells for the publish credential.
  const developer = await developerOf(base, to.token, io)
  if (!developer) return 1
  const address = `${base}/shapes/${encodeURIComponent(developer)}/${encodeURIComponent(slug)}/${encodeURIComponent(version!)}`
  return { developer, slug, version: version!, base, address, token: to.token }
}

/** Fixes a draft as the published version: the manifest's package and version, or the ones named. */
async function release(manifestFile: string, named: string | undefined, version: string | undefined, given: string, io: ShapesIo): Promise<number> {
  const owned = await ownVersion('release', manifestFile, named, version, given, io)
  if (typeof owned === 'number') return owned
  const { base } = owned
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
    refuse(io, `Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const body = await json(response) as Released & Problem
  if (response.status !== 200) {
    return refused(body, response.status, io)
  }
  const address = body.address ?? owned.address
  io.record?.({ package: owned.slug, version: owned.version, address, status: 'published', reviewed: body.review === 'reviewed' })
  done(io, `Released ${owned.slug} ${owned.version}`)
  detail(io, atForm(address))
  detail(io, body.review === 'reviewed'
    ? 'It never changes from here. Hypersona reviewed it, so it is listed for everyone.'
    : 'It never changes from here. Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.')
  next(io, `apps use it with \`hypersona add ${owned.developer}/${owned.slug}\``, 'shapes/versions/')
  return 0
}

/** Says whether a version of the caller's is a draft or published, and how to release a draft. */
async function status(manifestFile: string, named: string | undefined, version: string | undefined, given: string, io: ShapesIo): Promise<number> {
  const owned = await ownVersion('show', manifestFile, named, version, given, io)
  if (typeof owned === 'number') return owned
  const { base } = owned
  let response: Response
  try {
    // The version's record is read by address like its files: no credential goes with it.
    response = await io.fetch(owned.address, { headers: { 'Accept': 'application/json' }, redirect: 'error' })
  }
  catch (error) {
    refuse(io, `Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const body = await json(response) as VersionRecord & Problem
  if (response.status !== 200) {
    return refused(body, response.status, io)
  }
  const name = `${owned.slug} ${owned.version}`
  const address = body.address ?? owned.address
  io.record?.({ package: owned.slug, version: owned.version, address, status: body.status ?? null, reviewed: body.reviewed === true })
  if (body.status === 'draft') {
    done(io, `${name} is a draft`)
    detail(io, atForm(address))
    detail(io, 'Only your own account can use it, and publishing it with --draft again replaces it.')
    next(io, `\`hypersona release --package ${owned.slug} --version ${owned.version}\` fixes it for good`, 'shapes/versions/')
    return 0
  }
  done(io, `${name} is published`)
  detail(io, atForm(address))
  detail(io, body.reviewed === true
    ? 'It never changes. Hypersona reviewed it, so it is listed for everyone.'
    : 'It never changes. Anyone with its address can use it. It is listed for everyone after Hypersona reviews it.')
  docs(io, 'shapes/versions/')
  return 0
}

/** Checks or publishes the package in `file`, or the one the manifest describes when no file is given. */
async function send(command: 'check' | 'publish', draft: boolean, file: string | undefined, manifestFile: string, given: string, io: ShapesIo): Promise<number> {
  let manifest: Manifest | undefined
  if (file === undefined) {
    manifest = readManifest(manifestFile, io)
    if (!manifest) return 2
    if (!manifest.publish) {
      refuse(io, `Give the package file, or describe the package under "publish" in ${manifestFile}.`)
      return 2
    }
  }
  const to = destination(given, manifestFile, io)
  if (typeof to === 'number') return to
  const { base } = to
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
        refuse(io, `The service named no address under ${base}/shapes/ or ${shapeHubOf(base)}/ for this version. Nothing was saved.`)
        return 1
      }
      response = await deliver(address, 'PUT', token, turtle, io)
      body = await json(response) as Report & Problem
    }
  }
  catch (error) {
    refuse(io, `Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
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
    io.record?.({ address, status: 'published', unchanged: true })
    done(io, `${short(address)} is already published with the same package`)
    detail(io, 'Nothing to do.')
    return 0
  }
  io.record?.({ address, status: 'published', unchanged: false })
  failed(io, `${short(address)} is already published, and this package differs from it`)
  fix(io, 'A published version never changes: raise the version in hypersona.json and the package, then publish again.', 'shapes/new-version/')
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
    refuse(io, `${manifestFile} names the developer ${manifest.developer}, but this publish credential publishes under ${developer}. Nothing was sent.`)
    return 2
  }
  return assemble(manifestFile, manifest, base, developer, io) ?? 2
}

function fileTurtle(file: string, io: ShapesIo): string | number {
  try {
    return readFileSync(file, 'utf8')
  }
  catch {
    refuse(io, `Cannot read ${file}.`)
    return 2
  }
}

/** Prints why the service refused: its findings, or its sentence and code. */
function refused(problem: Problem, status: number, io: ShapesIo): number {
  const errors = problem.errors ?? []
  io.record?.({ errors, hints: problem.hints ?? [], ...(problem.code ? { code: problem.code } : {}) })
  if (errors.length === 0) {
    const sentence = problem.detail ?? 'The service answered ' + status + '.'
    refuse(io, problem.code ? `${sentence} (${problem.code})` : sentence)
    if (problem.hints?.length) findings([], problem.hints, io)
    if (problem.code) fix(io, `See what ${problem.code} means.`, 'reference/errors/')
    return 1
  }
  failed(io, `The service refused the package: ${count(errors.length, 'error')}`)
  findings(errors, problem.hints ?? [], io)
  fix(io, 'Fix the errors, then run `hypersona check` again.', 'shapes/package-terms/')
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
  const errors = result.errors ?? []
  const hints = result.hints ?? []
  const name = result.slug && result.version ? `${result.slug} ${result.version}` : 'The package'
  io.record?.({
    developer: result.developer ?? null, package: result.slug ?? null, version: result.version ?? null, address: result.address ?? null,
    previous: result.previous ?? null, draft: result.draft === true, replacesDraft: result.replacesDraft === true,
    status: statusOf(result, published), errors, hints, changes: result.changes ?? [],
  })
  if (!result.ok) {
    failed(io, `${name} has ${[count(errors.length, 'error'), ...(hints.length ? [count(hints.length, 'hint')] : [])].join(' and ')}`)
    findings(errors, hints, io)
    fix(io, 'Fix the errors, then run `hypersona check` again.', 'shapes/package-terms/')
    return 1
  }
  const [title, ...lines] = outcome(result, published, name)
  done(io, title!)
  for (const line of lines) detail(io, line)
  changes(result, io)
  if (hints.length) findings([], hints, io)
  if (!published) next(io, result.draft ? '`hypersona publish --draft` saves it' : '`hypersona publish` publishes it', 'shapes/publish/')
  else if (result.draft) next(io, '`hypersona release` fixes this version for good', 'shapes/versions/')
  else next(io, `apps use it with \`hypersona add ${addName(result)}\``, 'shapes/versions/')
  return 0
}

/** What a check or publish left the version as: checked, a draft or published, or null when refused. */
function statusOf(result: Report, published: boolean): string | null {
  if (!result.ok) return null
  if (!published) return 'checked'
  return result.draft ? 'draft' : 'published'
}

/** The name an app adds a published package by: developer/package, or the package alone when the developer is unknown. */
function addName(result: Report): string {
  if (result.developer && result.slug) return result.developer + '/' + result.slug
  return result.slug ?? '<package>'
}

const CHANGE_MARKS: Record<string, 'add' | 'remove'> = { added: 'add', removed: 'remove' }

/** What changed against the version before, as a diff under the answer. */
function changes(result: Report, io: ShapesIo): void {
  if (!result.previous) return
  const list = result.changes ?? []
  const previous = short(result.previous)
  if (list.length === 0) {
    detail(io, `No changes against ${previous}.`)
    return
  }
  detail(io, `Against ${previous}:`)
  const names = list.map((change) => (change.property ? `${change.shape}.${change.property}` : change.shape))
  const width = Math.max(...names.map((what) => what.length))
  list.forEach((change, i) => {
    const which = CHANGE_MARKS[change.change] ?? 'change'
    const note = change.change === 'changed' ? `${change.was} → ${change.now}` : ''
    item(io, which, names[i]!, note, { width, depth: 2 })
  })
}

/** What a check would do, or what a publish did: the first line, then the lines under it. */
function outcome(result: Report, published: boolean, name: string): string[] {
  const { draft, replacesDraft } = result
  const address = atForm(result.address ?? '')
  if (!published) {
    if (draft) return [`${name} is fine`, `It would ${replacesDraft ? 'replace your draft' : 'be saved as a draft'} at ${address}`]
    return [`${name} is fine`, `It would be published at ${address}${replacesDraft ? ', in place of your draft there' : ''}`]
  }
  if (draft) {
    return [
      replacesDraft ? `Replaced the draft of ${name}` : `Saved ${name} as a draft`,
      `${address}`,
      'Only your own account can use it. Publishing it with --draft again replaces it.',
    ]
  }
  return [
    `Published ${name}`,
    `${address}${replacesDraft ? ', in place of your draft there' : ''}`,
    'Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.',
  ]
}

/** The service's findings, errors first, codes in one column, on stderr. */
function findings(errors: Finding[], hints: Finding[], io: ShapesIo): void {
  const width = Math.max(0, ...[...errors, ...hints].map((finding) => finding.code.length))
  for (const error of errors) item(io, 'fail', error.code, error.message, { width, toErr: true })
  for (const hint of hints) item(io, 'warn', hint.code, hint.message, { width, toErr: true })
}

function init(file: string, options: Record<string, string>, base: string, io: ShapesIo): number {
  const developer = options['developer']
  const slug = options['package']
  if (!developer || !slug || !SLUG.test(developer) || !SLUG.test(slug)) {
    refuse(io, 'Give --developer and --package, in lowercase letters, numbers and hyphens.')
    return 2
  }
  if (existsSync(file)) {
    refuse(io, `${file} exists. Nothing was written.`)
    return 1
  }
  writeFileSync(file, starter(base || DEFAULT_BASE, developer, slug))
  done(io, `Wrote ${file}`)
  next(io, `edit it, then run \`hypersona check ${file}\``, 'shapes/first-package/')
  return 0
}

/** The first version of a new package. ShapeHub and a grant take a whole major version as one kind, 0.x too. */
export const STARTER_VERSION = '1.0.0'

/** A small package with one shape, written for the address it will be published at. */
export function starter(base: string, developer: string, slug: string): string {
  // A new package is named at ShapeHub's own address: https://shapehub.org/{developer}/{slug} on the hosted service.
  const home = `${shapeHubOf(base)}/${developer}/${slug}`
  return `@prefix hsd:    <https://hypersona.org/sdk/domain#> .
@prefix rdfs:   <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd:    <http://www.w3.org/2001/XMLSchema#> .
@prefix schema: <https://schema.org/> .
@prefix :       <${home}/${STARTER_VERSION}#> .

# The package. Its address is ${home}/${STARTER_VERSION}.
# A published version never changes: to change something, raise hsd:packageVersion
# and the version in the ":" prefix above, then publish again.
<${home}> a hsd:Package ;
    hsd:slug "${slug}" ;
    hsd:packageVersion "${STARTER_VERSION}" ;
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
    refuse(io, `Cannot read ${file}. It starts with {"manifestVersion": 1}, such as {"manifestVersion": 1, "dependencies": {"todo": "${SHAPEHUB}todo/1.4.0"}, "generate": {"kinds": {"Todo": "todo/Todo"}}}.`)
    return undefined
  }
  try {
    return parseManifest(text)
  }
  catch (error) {
    refuse(io, `${file} is not a manifest: ${error instanceof Error ? error.message : String(error)}`)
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
      refuse(io, `Cannot read ${file}, which ${manifestFile} lists under "publish.files".`)
      return undefined
    }
  }
  try {
    return assemblePackage(pkg, sources, base, developer)
  }
  catch (error) {
    refuse(io, error instanceof Error ? error.message : String(error))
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
    refuse(io, `Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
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
    refuse(io, `${manifestFile} has no "publish" package to build.`)
    return 2
  }
  const developer = developerFlag ?? manifest.developer
  if (!developer || !SLUG.test(developer)) {
    refuse(io, `Name the developer with --developer or "developer" in ${manifestFile}: the package address holds it.`)
    return 2
  }
  const base = given || withoutTrailingSlash(manifest.service ?? '') || DEFAULT_BASE
  if (!safeAddress(base)) {
    refuse(io, `The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
    return 2
  }
  const turtle = assemble(manifestFile, manifest, base, developer, io)
  if (turtle === undefined) return 2
  if (out) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, turtle)
    done(io, `Wrote ${out}`)
    detail(io, `for ${atForm(packageAddress(base, developer, manifest.publish).address)}`)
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

/** A binding pull wrote: the file, its name under "generate", and whether the file is new. */
export interface Pulled { path: string, binding: string, created: boolean }

/**
 * Writes, or with check compares, the binding of each kind under "generate". `only` keeps the bindings named, so
 * add and update pull what they changed and nothing else, and say so themselves. `written` collects what was written.
 */
export async function pull(file: string, given: string, developerFlag: string | undefined, check: boolean, io: ShapesIo,
  only?: string[], written: Pulled[] = []): Promise<number> {
  const manifest = readManifest(file, io)
  if (!manifest) return 2
  const base = given || withoutTrailingSlash(manifest.service ?? '') || DEFAULT_BASE
  if (!safeAddress(base)) {
    refuse(io, `The service address must start with https://. Plain http is only for localhost and 127.0.0.1. Got ${base}`)
    return 2
  }
  const kinds = Object.entries(manifest.generate?.kinds ?? {}).filter(([name]) => !only || only.includes(name))
  if (kinds.length === 0) {
    if (only) return 0
    refuse(io, `${file} lists no kinds under "generate". Add a package with \`hypersona add <package>\`.`)
    return 2
  }
  const developer = developerFlag ?? manifest.developer
  const folder = manifest.generate?.folder ?? 'src/kinds'
  const lockWritten: string[] = []
  const resolved = await pinned(file, manifest, base, check, io, lockWritten)
  if (!resolved) return check ? 1 : 2
  const targets: Target[] = []
  for (const [name, kind] of kinds) {
    const target = targetOf(name, kind, { manifest, base, developer, resolved }, join(dirname(file), folder, `${name}.ts`), io)
    if (!target) return 2
    targets.push(target)
  }
  // Every kind is fetched at once; what each gave is then written, or compared, in the manifest's order.
  const modules = await Promise.all(targets.map((target) => moduleOf(target, io)))
  const outdated: Target[] = []
  const unread: Target[] = []
  targets.forEach((target, i) => {
    const generated = modules[i]
    if (generated === undefined) unread.push(target)
    else if (check) {
      if (!same(target, generated)) outdated.push(target)
    }
    else written.push(write(target, generated))
  })
  if (only === undefined) {
    io.record?.({ service: base, pulled: written.map((one) => one.path), outdated: outdated.map((target) => target.out), lock: resolved })
    pulled({ check, targets, written, outdated, unread, lockWritten }, io)
  }
  return unread.length + outdated.length === 0 ? 0 : 1
}

interface Target {
  binding: string
  shape: string
  out: string
  where: NonNullable<ReturnType<typeof shapeAddress>>
  /** True for a kind of the package under "publish", which ShapeHub holds only once it is saved or published. */
  own: boolean
}

/** What pull says when run on its own: what it wrote, or what does not match, and the next step. */
function pulled({ check, targets, written, outdated, unread, lockWritten }: { check: boolean, targets: Target[], written: Pulled[],
  outdated: Target[], unread: Target[], lockWritten: string[] }, io: ShapesIo): void {
  const total = targets.length
  if (unread.length > 0) {
    failed(io, `${unread.length} of ${count(total, 'binding')} could not be read from ShapeHub`)
    if (unread.some((target) => target.own)) {
      fix(io, 'Save your own package first with `hypersona publish --draft`: its bindings come from the draft. If you just did, run `hypersona pull` again in a moment.', 'shapes/publish/')
      return
    }
    fix(io, 'Run `hypersona pull` again in a moment: a version released a moment ago can take a minute to reach every server.', 'apps/read-and-write/')
    return
  }
  if (check) {
    if (outdated.length === 0) {
      done(io, `Every binding matches what ShapeHub serves`)
      detail(io, count(total, 'binding'))
      return
    }
    failed(io, `${outdated.length} of ${count(total, 'binding')} ${outdated.length === 1 ? 'is' : 'are'} not what ShapeHub serves`)
    const width = Math.max(...outdated.map((target) => target.out.length))
    for (const target of outdated) item(io, 'change', target.out, short(target.shape), { width, toErr: true })
    fix(io, 'Run `hypersona pull` and commit the result.', 'apps/read-and-write/')
    return
  }
  done(io, `Pulled ${count(written.length, 'binding')}`)
  const width = Math.max(...written.map((one) => one.binding.length))
  written.forEach((one, i) => item(io, one.created ? 'add' : 'change', one.binding, `${one.path}  ${short(targets[i]!.shape)}`, { width }))
  for (const lock of lockWritten) item(io, 'add', lock, 'commit it')
  docs(io, 'apps/read-and-write/')
}

/**
 * The version each dependency with a range resolves to, from hypersona.lock.json, which it writes when a range is not
 * pinned yet. With check it writes nothing and fails when the lock does not pin every range.
 */
async function pinned(file: string, manifest: Manifest, base: string, check: boolean, io: ShapesIo, lockWritten: string[]): Promise<Record<string, string> | undefined> {
  const lockFile = lockFileOf(file)
  try {
    const lock = readLock(lockFile)
    const resolution = await resolveDependencies(manifest, lock, base, io, { frozen: check })
    if (resolution.changed && check) {
      refuse(io, `${lockFile} pins dependencies the manifest no longer asks for. Run \`hypersona pull\`, and commit ${LOCK_FILE}.`)
      return undefined
    }
    if (resolution.changed) {
      writeLock(lockFile, resolution.lock)
      lockWritten.push(lockFile)
    }
    for (const move of resolution.majors) warning(io, majorMove(move.name, move.from, move.to)!)
    return resolution.resolved
  }
  catch (error) {
    refuse(io, error instanceof Error ? error.message : String(error))
    return undefined
  }
}

/** What a kind of the manifest is read against: the manifest, the service, the developer and the resolved ranges. */
interface KindContext { manifest: Manifest, base: string, developer: string | undefined, resolved: Record<string, string> }

/** Where one `generate.kinds` entry is served and where its binding goes, or undefined after saying what is wrong. */
function targetOf(name: string, kind: string, { manifest, base, developer, resolved }: KindContext, out: string,
  io: ShapesIo): Target | undefined {
  let shape: string
  try {
    shape = resolveKind(kind, manifest, base, developer, resolved)
  }
  catch (error) {
    refuse(io, `"generate.kinds.${name}": ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  const where = shapeAddress(shape, base)
  if (!where) {
    refuse(io, `"generate.kinds.${name}" is ${kind}, whose package address has no version.`)
    return undefined
  }
  if (!safeAddress(where.address)) {
    refuse(io, `${shape}: ShapeHub addresses must start with https://. Plain http is only for localhost and 127.0.0.1.`)
    return undefined
  }
  const [pkg] = kind.split('/')
  const own = manifest.publish?.name === pkg && !Object.hasOwn(manifest.dependencies ?? {}, pkg!)
  return { binding: name, shape, out, where, own }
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
    refuse(io, `${short(shape)}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** True when the binding on disk is what ShapeHub serves. */
function same({ out }: Target, generated: string): boolean {
  return existsSync(out) && readFileSync(out, 'utf8') === generated
}

function write({ binding, out }: Target, generated: string): Pulled {
  const created = !existsSync(out)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, generated)
  return { path: out, binding, created }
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
