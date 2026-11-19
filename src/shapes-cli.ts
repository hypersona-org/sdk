import { existsSync, readFileSync, writeFileSync } from 'node:fs'

/** What the command reads and writes, so that a test can stand in for the network, the disk and the terminal. */
export interface ShapesIo {
  fetch: typeof fetch
  env: Record<string, string | undefined>
  out: (line: string) => void
  err: (line: string) => void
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
}
interface Problem { detail?: string, code?: string, errors?: Finding[], hints?: Finding[] }
/** What a publish came to: it waits for the person's approval (202), or it is published (201). */
interface Asked { status: 'approval_needed' | 'published', approvalUrl?: string | null, address?: string | null, report?: Report | null }

const USAGE = `Usage:
  hypersona shapes init <file> --developer <name> --package <name> [--base <url>]
  hypersona shapes check <file> [--base <url>]
  hypersona shapes publish <file> [--base <url>]

check and publish read the service address from --base or HYPERSONA_BASE_URL,
and the publish credential from HYPERSONA_PUBLISH_TOKEN.

You approve each publish. The first publish prints a link and exits 3; open it,
approve, and run the same publish again to get the address.`

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * Runs \`hypersona shapes ...\` and returns the process exit code: 0 when fine, 1 on errors, 2 on wrong usage, and 3
 * when a publish waits for the person's approval.
 */
export async function runShapes(argv: string[], io: ShapesIo): Promise<number> {
  const [group, command, file, ...rest] = argv
  if (group !== 'shapes' || !command || !['init', 'check', 'publish'].includes(command) || !file || file.startsWith('--')) {
    io.err(USAGE)
    return 2
  }
  const options = flags(rest)
  if (!options) {
    io.err(USAGE)
    return 2
  }
  let base = options['base'] ?? io.env['HYPERSONA_BASE_URL'] ?? ''
  while (base.endsWith('/')) {
    base = base.slice(0, -1)
  }
  if (command === 'init') {
    return init(file, options, base, io)
  }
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
  let turtle: string
  try {
    turtle = readFileSync(file, 'utf8')
  }
  catch {
    io.err(`Cannot read ${file}.`)
    return 2
  }
  let response: Response
  try {
    response = await io.fetch(`${base}/shapes${command === 'check' ? '/checks' : ''}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'text/turtle', 'Accept': 'application/json' },
      body: turtle,
      // The credential goes to the address that was given and nowhere else.
      redirect: 'error',
    })
  }
  catch (error) {
    io.err(`Cannot reach ${base}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  return answered(command, response, io)
}

/** Reads the service's answer to a check or a publish. */
async function answered(command: string, response: Response, io: ShapesIo): Promise<number> {
  const body = await json(response)
  if (command === 'publish' && (response.status === 201 || response.status === 202)) {
    return asked(body as Asked, io)
  }
  if (command === 'check' && response.status === 200) {
    return report(body as Report, io)
  }
  return refused(body as Problem, response.status, io)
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
function safeAddress(base: string): boolean {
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

/** A publish: published, or waiting for the person to approve it on the link. */
function asked(result: Asked, io: ShapesIo): number {
  if (result.status === 'published') {
    io.out(`Published ${result.address}`)
    io.out('Anyone with its address can use it now. It is listed for everyone after Hypersona reviews it.')
    return 0
  }
  const checked = result.report
  if (checked) {
    findings(checked.errors ?? [], checked.hints ?? [], io)
  }
  const named = checked?.slug && checked.version ? `${checked.slug} ${checked.version}` : 'The package'
  io.out(`${named} waits for your approval. Open ${result.approvalUrl}`)
  io.out('and approve it within 24 hours, then run this publish again to get its address.')
  if (checked) {
    changes(checked, io)
  }
  return 3
}

function report(result: Report, io: ShapesIo): number {
  findings(result.errors ?? [], result.hints ?? [], io)
  if (!result.ok) {
    return 1
  }
  io.out(`${result.slug} ${result.version} is fine. It would be published at ${result.address}`)
  changes(result, io)
  return 0
}

function changes(result: Report, io: ShapesIo): void {
  const listed = result.changes ?? []
  if (result.previous) {
    io.out(listed.length === 0 ? `No changes against ${result.previous}.` : `Changes against ${result.previous}:`)
  }
  for (const change of listed) {
    const what = change.property ? `${change.shape}.${change.property}` : change.shape
    const detail = change.change === 'changed' ? `: ${change.was} -> ${change.now}` : ''
    io.out(`  ${change.change} ${what}${detail}`)
  }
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
  io.out(`Wrote ${file}. Edit it, then run: hypersona shapes check ${file}`)
  return 0
}

/** A small package with one shape, written for the address it will be published at. */
export function starter(base: string, developer: string, slug: string): string {
  const home = `${base}/shapes/${developer}/${slug}`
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
    const value = rest[i + 1]
    if (!key || !['--base', '--developer', '--package'].includes(key) || value === undefined) {
      return undefined
    }
    values[key.slice(2)] = value
  }
  return values
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json()
  }
  catch {
    return {}
  }
}
