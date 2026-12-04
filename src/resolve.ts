// What ShapeHub lists, and hypersona.lock.json: the exact version each dependency with a range resolved to, so that
// every checkout pulls the same bindings until someone runs hypersona update, as package-lock.json does for npm.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { withoutTrailingSlash, type Manifest, type RangeDependency } from './manifest.js'
import { atForm, samePackage, splitVersion } from './shape-iri.js'
import { compare, matcher, parseVersion } from './versions.js'

/** What the resolver reads: the network, and nothing else. */
export interface Fetcher { fetch: typeof fetch }

export const LOCK_FILE = 'hypersona.lock.json'
export const LOCK_VERSIONS = [1] as const

/** hypersona.lock.json, lock version 1. Written by the CLI; commit it with the manifest. */
export interface Lock {
  lockVersion: 1
  /** By the short name under "dependencies": the range the manifest asked for and the version it resolved to. */
  dependencies: Record<string, LockEntry>
}

export interface LockEntry {
  /** The package's address without a version, as in the manifest. */
  package: string
  /** The range the manifest asked for when this was resolved. */
  version: string
  /** The address of the version it resolved to. */
  resolved: string
}

/** One version as `GET {base}/shapes` lists it: the versions everyone may use. */
export interface Listed { iri: string, slug: string, developer?: string, version: string, shapes: { name: string }[] }

/** A package and the versions ShapeHub lists of it, newest first. */
export interface Listing { name: string, iri: string, slug: string, developer: string | null, versions: Listed[] }

export async function getJson(io: Fetcher, url: string): Promise<unknown> {
  // No credential: ShapeHub and the catalog serve anyone.
  let response: Response
  try {
    response = await io.fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error' })
  }
  catch (error) {
    throw new Error(`Cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.json()
}

/** The packages ShapeHub at `base` lists for everyone, each with its versions newest first. */
export async function listings(base: string, io: Fetcher): Promise<Listing[]> {
  const body = await getJson(io, `${base}/shapes`) as { packages?: Listed[] }
  const byIri = new Map<string, Listing>()
  for (const version of body.packages ?? []) {
    if (typeof version.iri !== 'string' || typeof version.slug !== 'string' || parseVersion(version.version) === undefined) continue
    const developer = typeof version.developer === 'string' ? version.developer : null
    let listing = byIri.get(version.iri)
    if (!listing) {
      listing = { name: developer ? `${developer}/${version.slug}` : version.slug, iri: version.iri, slug: version.slug, developer, versions: [] }
      byIri.set(version.iri, listing)
    }
    listing.versions.push({ ...version, shapes: Array.isArray(version.shapes) ? version.shapes : [] })
  }
  for (const listing of byIri.values()) listing.versions.sort((a, b) => compare(parseVersion(b.version)!, parseVersion(a.version)!))
  return [...byIri.values()]
}

/** The newest version of a listing that the range takes, or undefined. */
export function newest(listing: Listing | undefined, range: string): Listed | undefined {
  const takes = matcher(range)
  return takes ? listing?.versions.find((found) => takes(parseVersion(found.version)!)) : undefined
}

/** Where the lock file of a manifest lives: next to it. */
export const lockFileOf = (manifestFile: string) => join(dirname(manifestFile), LOCK_FILE)

/** The lock file, or undefined when there is none. Throws when it is there but is not a lock file this SDK reads. */
export function readLock(file: string): Lock | undefined {
  if (!existsSync(file)) return undefined
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  }
  catch (error) {
    throw new Error(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const lock = value as Partial<Lock> | null
  if (!lock || typeof lock !== 'object' || !(LOCK_VERSIONS as readonly unknown[]).includes(lock.lockVersion)) {
    throw new Error(`${file} is not a lock file of version ${LOCK_VERSIONS.join(', ')}. Delete it and run: hypersona pull`)
  }
  const entries = lock.dependencies
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error(`${file} has no "dependencies". Delete it and run: hypersona pull`)
  for (const [name, entry] of Object.entries(entries)) {
    if (!entry || typeof entry.package !== 'string' || typeof entry.version !== 'string' || typeof entry.resolved !== 'string') {
      throw new Error(`${file} has a broken entry for ${name}. Delete it and run: hypersona pull`)
    }
  }
  return lock as Lock
}

export function writeLock(file: string, lock: Lock): void {
  const sorted: Record<string, LockEntry> = {}
  for (const [name, entry] of Object.entries(lock.dependencies).sort(([a], [b]) => byteOrder(a, b))) sorted[name] = entry
  writeFileSync(file, `${JSON.stringify({ lockVersion: 1, dependencies: sorted }, null, 2)}\n`)
}

/** The order of two names by their UTF-16 code units, so the lock reads the same on every machine. */
function byteOrder(a: string, b: string): number {
  if (a < b) return -1
  return a > b ? 1 : 0
}

export interface Resolution {
  /** The address of the version of each dependency with a range. */
  resolved: Record<string, string>
  /** The dependencies this resolution moved to another major version than the lock pinned. */
  majors: { name: string, from: string, to: string }[]
  /** The lock as it should be after this resolution. */
  lock: Lock
  /** True when the lock differs from the one read. */
  changed: boolean
}

/**
 * Resolves each dependency with a range: to the version the lock pins when the lock still pins it for the same package
 * and range, else, unless `frozen`, to the newest version ShapeHub lists that the range takes. `refresh` names the
 * dependencies to resolve again whatever the lock says, as hypersona update does. Throws with a sentence to show.
 */
export async function resolveDependencies(manifest: Manifest, lock: Lock | undefined, base: string, io: Fetcher,
  { frozen = false, refresh = [] as string[] } = {}): Promise<Resolution> {
  const entries: Record<string, LockEntry> = {}
  const ranges = Object.entries(manifest.dependencies ?? {})
    .filter((entry): entry is [string, RangeDependency] => typeof entry[1] !== 'string')
  const unpinned: [string, RangeDependency][] = []
  for (const [name, dependency] of ranges) {
    const pinned = pinnedEntry(lock, name, dependency, refresh)
    if (pinned) entries[name] = pinned
    else unpinned.push([name, dependency])
  }
  if (frozen && unpinned.length) {
    const [name, dependency] = unpinned[0]!
    throw new Error(`${LOCK_FILE} does not pin ${name} ${dependency.version}. Run hypersona pull, and commit ${LOCK_FILE}.`)
  }
  // ShapeHub's list is read once, and only when a range is not pinned.
  const listed = unpinned.length ? await listings(base, io) : []
  const { majors, changed } = resolveUnpinned(unpinned, lock, listed, base, entries)
  const resolved = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.resolved]))
  // An entry for a dependency the manifest no longer has, or no longer gives a range, goes.
  const dropped = Object.keys(lock?.dependencies ?? {}).some((name) => !(name in entries))
  return { resolved, majors, lock: { lockVersion: 1, dependencies: entries }, changed: changed || dropped }
}

/** Resolves the ranges the lock does not pin into `entries`: the moves to another major, and whether the lock changed. */
function resolveUnpinned(unpinned: [string, RangeDependency][], lock: Lock | undefined, listed: Listing[], base: string,
  entries: Record<string, LockEntry>): { majors: Resolution['majors'], changed: boolean } {
  const majors: Resolution['majors'] = []
  let changed = false
  for (const [name, dependency] of unpinned) {
    const entry = { package: dependency.package, version: dependency.version, resolved: resolveRange(name, dependency, listed, base) }
    const pinned = lock && Object.hasOwn(lock.dependencies, name) ? lock.dependencies[name] : undefined
    if (pinned?.resolved !== entry.resolved || !sameRequest(pinned, dependency)) changed = true
    const was = pinned ? majorOf(pinned.resolved) : undefined
    if (was !== undefined && was !== majorOf(entry.resolved)) majors.push({ name, from: pinned!.resolved, to: entry.resolved })
    entries[name] = entry
  }
  return { majors, changed }
}

/**
 * The lock's entry for a dependency, when it still counts: it names a version of the package the manifest names that
 * the range takes, so an edit of the lock cannot point a range at another package, another host, or outside the
 * range. Undefined when it does not count, or the dependency is to be resolved again.
 */
function pinnedEntry(lock: Lock | undefined, name: string, dependency: RangeDependency, refresh: string[]): LockEntry | undefined {
  const pinned = lock && Object.hasOwn(lock.dependencies, name) ? lock.dependencies[name] : undefined
  if (!pinned || refresh.includes(name) || !sameRequest(pinned, dependency) || pinnedVersion(pinned) === undefined) return undefined
  return pinned
}

/** The address of the newest listed version a range takes. Throws with a sentence to show. */
function resolveRange(name: string, dependency: RangeDependency, listed: Listing[], base: string): string {
  const iri = withoutTrailingSlash(dependency.package)
  // ShapeHub may list a package at either of its addresses; the manifest keeps the one it names.
  const listing = listed.find((found) => samePackage(found.iri, iri))
  if (!listing) throw new Error(`"dependencies.${name}": ShapeHub at ${base} lists no package ${iri}.`)
  const version = newest(listing, dependency.version)
  if (!version) {
    throw new Error(`"dependencies.${name}": ${listing.name} has no version that matches ${dependency.version}. Its versions: ${listing.versions.map((found) => found.version).join(', ')}.`)
  }
  return atForm(`${iri}/${version.version}`)
}

/** The version a lock entry pins, when it is a version of its own package that its range takes; else undefined. */
function pinnedVersion(entry: LockEntry): string | undefined {
  // Either spelling of the address: notes@1.1.0, or notes/1.1.0 in a lock written before THU-782.
  const split = splitVersion(withoutTrailingSlash(entry.resolved))
  if (split === undefined || !samePackage(split.pkg, withoutTrailingSlash(entry.package))) return undefined
  const version = split.version
  const parsed = parseVersion(version)
  const takes = matcher(entry.version)
  return parsed && takes?.(parsed) ? version : undefined
}

const majorOf = (address: string) => splitVersion(withoutTrailingSlash(address))?.version.split('.')[0]

/**
 * The sentence for a dependency that moves to another major version. ShapeHub treats each major version of a shape as
 * its own kind: a grant covers every version with the same major and no other, and a search for a kind finds the things
 * saved under its versions of that major only. Undefined when the major stays.
 */
export function majorMove(name: string, from: string, to: string): string | undefined {
  const was = majorOf(from)
  const now = majorOf(to)
  if (was === undefined || now === undefined || was === now || !/^\d+$/.test(was) || !/^\d+$/.test(now)) return undefined
  return `${name} moves from major version ${was} to ${now}, which ShapeHub treats as other kinds: people are asked to allow them again, and things saved under ${was}.x are not found as ${now}.x.`
}

const sameRequest = (pinned: LockEntry | undefined, dependency: RangeDependency) => pinned !== undefined
  && withoutTrailingSlash(pinned.package) === withoutTrailingSlash(dependency.package) && pinned.version === dependency.version
