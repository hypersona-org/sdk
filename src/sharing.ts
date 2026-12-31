import { LwsError } from './lws.js'
import type { Problem } from './lws.js'

// Sharing between people (THU-1175, THU-384): find someone by their handle, ask the person to share something with
// them, read where the person landed after confirming, and list what others share with the person. The app never
// shares by itself: it asks, and the person confirms on a page of Hypersona.

const DEFAULT_TIMEOUT_MS = 10_000
const WEBFINGER = '/.well-known/webfinger'
const JRD = 'application/jrd+json'
const ACCESS_REQUEST_CONTEXTS = ['https://www.w3.org/ns/lws/v1', 'https://hypersona.org/ns/v1', 'https://www.w3.org/ns/lws/odrl/v1']
const ODRL_PROFILE = 'https://www.w3.org/TR/lws10-odrl-profile/'
const SHAPE_OPERAND = 'https://hypersona.org/ns#shape'
/** The relation of the `Link` that names the page the person answers on. */
export const APPROVAL_RELATION = 'https://hypersona.org/ns#approval'
/** What the server allows in one request: 1 to 20 things, a target names at most 20 kinds, `state` at most 500 characters. */
const MOST_THINGS = 20
const MOST_KINDS = 20
const MOST_STATE = 500
/** The longest title the server gives a shared thing. */
const MOST_TITLE = 200
/** A handle's name, as the server takes it: 3 to 30 of a to z and digits, single hyphens inside. */
const NAME = /^(?=.{3,30}$)[a-z0-9]+(?:-[a-z0-9]+)*$/u
const DOMAIN = /^[a-z0-9.-]+\.[a-z]{2,}$/u

/** Someone found by their handle. */
export interface FoundHandle {
  /** The handle as it is written: `@noor`. */
  handle: string
  /** The handle's domain: `hypersona.org`. */
  domain: string
  /** The subject WebFinger answered: `acct:noor@hypersona.org`. Pass `handle` or this to `share`. */
  subject: string
  /** The address of the person's identifier document, the one alias WebFinger gives. */
  owner?: string
}

export interface FindHandleOptions {
  /** The Hypersona server: `https://app.hypersona.org`. */
  issuer: string
  /**
   * The domain in handles on this server. By default the issuer's host without a leading `app.`, so
   * `https://app.hypersona.org` reads `@noor` as `noor@hypersona.org`. A handle typed with its domain keeps it.
   */
  domain?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

/**
 * Looks a handle up with WebFinger (RFC 7033). Takes `@noor`, `noor` or `noor@hypersona.org`. Answers what the server
 * found, or `undefined` when nobody shows that handle: the server answers one way for every miss (a hidden handle, a
 * name nobody has, another domain), so neither can tell which it was. Sends no credential. A server that limits
 * lookups (30 a minute) answers `429`, which throws an `LwsError` with `retryAfter`; so does any other refusal.
 */
export async function findHandle(handle: string, options: FindHandleOptions): Promise<FoundHandle | undefined> {
  const parsed = handleParts(handle, options)
  if (parsed === undefined) return undefined
  const subject = `acct:${parsed.name}@${parsed.domain}`
  const url = `${trimSlash(options.issuer)}${WEBFINGER}?resource=${encodeURIComponent(subject)}`
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  let response: Response
  try {
    response = await doFetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: JRD },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })
  } catch {
    throw new LwsError({ status: 0, detail: 'The handle lookup could not reach the server' })
  }
  if (response.status === 404) return undefined
  if (!response.ok) throw new LwsError(refusal(response, 'The handle lookup was refused'))
  const body = await response.json().catch(() => undefined) as { subject?: unknown, aliases?: unknown, links?: unknown } | undefined
  // An answer about anyone else than the handle asked for is no answer.
  if (typeof body?.subject !== 'string' || body.subject.toLowerCase() !== subject) return undefined
  const owner = ownerOf(body)
  return { handle: `@${parsed.name}`, domain: parsed.domain, subject, ...(owner === undefined ? {} : { owner }) }
}

/** The name and domain of a typed handle, lower case, or undefined when it cannot be one. */
export function handleParts(handle: string, options: Pick<FindHandleOptions, 'issuer' | 'domain'>): { name: string, domain: string } | undefined {
  let typed = handle.trim().toLowerCase()
  if (typed.startsWith('acct:')) typed = typed.slice(5)
  if (typed.startsWith('@')) typed = typed.slice(1)
  const at = typed.indexOf('@')
  const name = at < 0 ? typed : typed.slice(0, at)
  const domain = at < 0 ? handleDomain(options) : typed.slice(at + 1)
  if (!NAME.test(name) || !DOMAIN.test(domain)) return undefined
  return { name, domain }
}

/** The domain handles have on a server: the one given, else the issuer's host without a leading `app.`. */
export function handleDomain(options: Pick<FindHandleOptions, 'issuer' | 'domain'>): string {
  if (options.domain !== undefined) return options.domain.trim().toLowerCase()
  const host = new URL(options.issuer).hostname.toLowerCase()
  return host.startsWith('app.') ? host.slice(4) : host
}

function ownerOf(body: { aliases?: unknown, links?: unknown }): string | undefined {
  const self = Array.isArray(body.links)
    ? body.links.find((link: { rel?: unknown, href?: unknown }) => link?.rel === 'self' && typeof link.href === 'string') as { href: string } | undefined
    : undefined
  if (self !== undefined) return self.href
  return Array.isArray(body.aliases) && typeof body.aliases[0] === 'string' ? body.aliases[0] : undefined
}

/**
 * One thing to share: a single document by its address, a collection (a container of the persona's storage, whole or
 * only its documents of some kinds), or kinds wherever the persona keeps them. Kinds are shape IRIs, best by major
 * version (`https://shapehub.org/hypersona/todo@1#Todo`).
 */
export type ShareThing =
  | { item: string }
  | { collection: string, kinds?: string[] }
  | { kinds: string[] }

export interface ShareOptions {
  /** What to share, 1 to 20 things. The app may name only what its own grant reads; anything else refuses the whole ask. */
  things: ShareThing[]
  /**
   * Who to share with: a handle (`@noor`, `noor@hypersona.org`) or the subject `findHandle` gave. Leave it out to let
   * the person type it on the confirm page. Never an email address: Hypersona writes to nobody an app picks.
   */
  to?: string
  /**
   * Suggests that they may change what they see; the person decides on the confirm page, which may offer looking only
   * (then everything is shared to look at). Adding and removing only the person switches on.
   */
  change?: boolean
  /** Where the person comes back to after Share or Cancel: one of the app's registered redirect addresses, spelled exactly so. */
  returnTo: string
  /**
   * The app's own value, 1 to 500 characters, given back on the way back. Required: `shareOutcome` takes no way back
   * without it, so a link someone made up is never taken for the person's answer. Use a new random value per share.
   */
  state: string
  /** The domain in handles, when it is not the server's host without `app.` (see `findHandle`). */
  domain?: string
}

/** A started share: send the person to `approval`. */
export interface StartedShare {
  /** The page on which the person checks and confirms. Open it in the same window; it leads back to `returnTo`. */
  approval: string
  /** The request's address, readable with the app's token while it waits. */
  request?: string
  /** When the confirm page stops working, about 10 minutes after the ask. */
  expires?: string
}

/**
 * Builds the LWS `AccessRequest` an app posts to ask its person to share `things` (THU-1175). Exported for apps and
 * tests that post it themselves; `client.share` posts it.
 */
export function shareRequest(storage: string, root: string, options: ShareOptions): Record<string, unknown> {
  const { things } = options
  if (things.length < 1 || things.length > MOST_THINGS) throw new RangeError(`A share names 1 to ${MOST_THINGS} things`)
  if (typeof options.state !== 'string' || options.state === '' || options.state.length > MOST_STATE) throw new RangeError(`state holds 1 to ${MOST_STATE} characters`)
  requireHttp(options.returnTo, 'returnTo')
  const assignee = options.to === undefined ? undefined : assigneeOf(options.to, storage, options.domain)
  const action = options.change === true ? ['read', 'modify'] : ['read']
  const permission = things.map(thing => ({
    action,
    target: targetOf(thing, root),
    ...(assignee === undefined ? {} : { assignee }),
  }))
  return {
    '@context': ACCESS_REQUEST_CONTEXTS,
    'type': ['AccessRequest'],
    'storage': storage,
    'returnTo': options.returnTo,
    'state': options.state,
    'access': [{ type: ['Request'], profile: ODRL_PROFILE, permission }],
  }
}

function assigneeOf(to: string, storage: string, domain: string | undefined): string {
  const issuer = new URL(storage).origin
  const parts = handleParts(to, { issuer, ...(domain === undefined ? {} : { domain }) })
  if (parts === undefined) throw new TypeError('to is not a handle')
  return `acct:${parts.name}@${parts.domain}`
}

function targetOf(thing: ShareThing, root: string): Record<string, unknown> {
  if ('item' in thing) {
    requireHttp(thing.item, 'item')
    return { type: 'Asset', uid: thing.item }
  }
  if ('collection' in thing) {
    requireHttp(thing.collection, 'collection')
    if (thing.kinds?.length === 0) throw new RangeError('Name at least one kind, or leave kinds out to share the whole collection')
    return { type: 'AssetCollection', source: thing.collection, ...refinement(thing.kinds) }
  }
  if (thing.kinds.length === 0) throw new RangeError('Name at least one kind: the whole persona cannot be shared')
  return { type: 'AssetCollection', source: root, ...refinement(thing.kinds) }
}

function refinement(kinds: string[] | undefined): Record<string, unknown> {
  if (kinds === undefined || kinds.length === 0) return {}
  if (kinds.length > MOST_KINDS) throw new RangeError(`A thing names at most ${MOST_KINDS} kinds`)
  for (const kind of kinds) requireHttp(kind, 'kind')
  return {
    refinement: [{
      leftOperand: SHAPE_OPERAND,
      operator: kinds.length === 1 ? 'eq' : 'isAnyOf',
      rightOperand: kinds.map(id => ({ id })),
    }],
  }
}

/**
 * Posts the ask and reads the answer: `201` with the approval page in a `Link` header. A refusal throws an
 * `LwsError`: `400` for a request the server does not take, `404` for a thing the app may not read (one answer for every
 * reason), `403` when sharing is off on the server or the token is not the app's own grant, `429` over the limits (5
 * open, 30 an hour), with `retryAfter`.
 */
export async function postShare(doFetch: typeof fetch, base: string, persona: string, body: Record<string, unknown>): Promise<StartedShare> {
  const url = `${base}/p/${encodeURIComponent(persona)}/access/requests`
  const response = await doFetch(url, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/ld+json', 'Accept': 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.status !== 201) throw new LwsError(await problemOf(response, 'The share was not started'))
  const approval = linkWith(response.headers.get('Link'), APPROVAL_RELATION)
  if (approval === undefined || !sameOrigin(approval, base)) {
    throw new LwsError({ status: response.status, detail: 'The answer names no approval page on this server' })
  }
  const location = response.headers.get('Location') ?? undefined
  const answer = await response.json().catch(() => undefined) as { expires?: unknown } | undefined
  return {
    approval,
    ...(location === undefined ? {} : { request: new URL(location, url).href }),
    ...(typeof answer?.expires === 'string' ? { expires: answer.expires } : {}),
  }
}

/** Where the person landed after the confirm page: they shared it, or cancelled. */
export interface ShareOutcome {
  outcome: 'sent' | 'cancelled'
  state: string
}

/**
 * Reads the way back from the confirm page: `returnTo?outcome=sent|cancelled&state=…&iss=…`. Returns undefined for an
 * address that is no such way back, and throws a `TypeError` when `iss` is not `issuer` or `state` is not the one the app
 * sent, so a way back made up by another page is never taken for the person's answer. The way back says only the
 * outcome: who it went to and what was shared stay on Hypersona.
 */
export function shareOutcome(url: string, expected: { issuer: string, state: string | null | undefined }): ShareOutcome | undefined {
  const params = new URL(url).searchParams
  const outcome = params.get('outcome')
  if (outcome !== 'sent' && outcome !== 'cancelled') return undefined
  const iss = params.get('iss')
  if (iss === null || trimSlash(iss) !== trimSlash(expected.issuer)) throw new TypeError('The way back names another server')
  const state = params.get('state')
  // Without a state of the app's own nothing tells the person's answer from a link somebody made up.
  if (state === null || state === '' || state !== expected.state) throw new TypeError('The way back carries another state')
  return { outcome, state }
}

/**
 * One thing shared with the person, as far as the app may read it. Kinds are shape IRIs by major version. A collection
 * or item may carry the sharer's `title` for it, at most 200 characters: another person's words, so show them as text
 * only. It is often absent (no name, nothing in it the app may read): have a fallback.
 */
export type SharedThing =
  | { scope: 'kinds', kinds: string[] }
  | { scope: 'collection', collection: string, kinds?: string[], title?: string }
  | { scope: 'item', item: string, kinds?: string[], title?: string }

/** What one other persona shares with the person. */
export interface SharedStorage {
  /** That persona's storage: open it with `createClient({ storage, auth: session.visit(storage) })`. */
  storage: string
  /** Who shares, by the handle they show now; absent when they hide it. A name to show, not to tell people apart. */
  from?: { handle: string }
  things: SharedThing[]
}

export interface SharedWithMe {
  /** False until the person lets the app see what people share with them; the list is then empty. */
  permission: boolean
  shared: SharedStorage[]
}

/** Reads `GET {base}/p/{persona}/shared-with-me` with the app's own token. */
export async function readSharedWithMe(doFetch: typeof fetch, base: string, persona: string): Promise<SharedWithMe> {
  const response = await doFetch(`${base}/p/${encodeURIComponent(persona)}/shared-with-me`, { cache: 'no-store', headers: { Accept: 'application/json' } })
  if (!response.ok) throw new LwsError(await problemOf(response, 'What is shared with the person could not be read'))
  const body = await response.json() as { permission?: unknown, shared?: unknown }
  const shared = Array.isArray(body.shared) ? body.shared.flatMap(sharedStorage) : []
  return { permission: body.permission === true, shared }
}

function sharedStorage(value: unknown): SharedStorage[] {
  const entry = value as { storage?: unknown, from?: { handle?: unknown }, things?: unknown }
  if (typeof entry?.storage !== 'string') return []
  const things = Array.isArray(entry.things) ? entry.things.flatMap(sharedThing) : []
  const handle = typeof entry.from?.handle === 'string' ? entry.from.handle : undefined
  return [{ storage: entry.storage, ...(handle === undefined ? {} : { from: { handle } }), things }]
}

function sharedThing(value: unknown): SharedThing[] {
  const thing = value as { scope?: unknown, kinds?: unknown, collection?: unknown, item?: unknown, title?: unknown }
  const kinds = Array.isArray(thing?.kinds) ? thing.kinds.filter((kind): kind is string => typeof kind === 'string') : undefined
  const titled = typeof thing?.title === 'string' && thing.title.trim() !== '' ? { title: [...thing.title].slice(0, MOST_TITLE).join('') } : {}
  if (thing?.scope === 'item' && typeof thing.item === 'string') return [{ scope: 'item', item: thing.item, ...(kinds === undefined ? {} : { kinds }), ...titled }]
  if (thing?.scope === 'collection' && typeof thing.collection === 'string') {
    return [{ scope: 'collection', collection: thing.collection, ...(kinds === undefined ? {} : { kinds }), ...titled }]
  }
  if (thing?.scope === 'kinds' && kinds !== undefined) return [{ scope: 'kinds', kinds }]
  return []
}

/** What the other person may do with a shared thing: `add` and `remove` only in a collection shared whole. */
export type ShareRight = 'look' | 'change' | 'add' | 'remove'

const RIGHTS: readonly unknown[] = ['look', 'change', 'add', 'remove'] satisfies ShareRight[]

/** One share the app started, as far as its grant still reads what it shares. */
export interface SharedByMeEntry {
  /**
   * The handle the person shared with: present when they kept the one the app filled in (see also `permission` of
   * `SharedByMe`). Never there for a share sent to an email address, and gone once the other person hides their handle:
   * have words for a share without it, such as "Shared with someone else".
   */
  to?: { handle: string }
  /**
   * Whether the other person accepted. Someone who said "Not now" stays `waiting`, so never show that as "not seen
   * yet". Absent when the server does not say.
   */
  state?: ShareState
  things: (SharedThing & { rights: ShareRight[] })[]
}

/** How far a share the app started is. */
export type ShareState = 'waiting' | 'accepted'

export interface SharedByMe {
  /**
   * Whether the person lets the app see who they share with, so that `to` is there for the shares sent since. Hypersona
   * offers that only to an app that asked for it when it connected (`share_recipients`), which this SDK can't do yet:
   * until it can, this is false. Don't send people to Hypersona to turn it on.
   */
  permission: boolean
  /** The shares, newest first. */
  shared: SharedByMeEntry[]
  /** True when the oldest shares were left out: a share that is missing here is then not one that was stopped. */
  more: boolean
}

/**
 * Reads `GET {base}/p/{persona}/shared-by-me` with the app's own token: the shares this app started, newest first. A
 * share nobody accepted leaves the list 14 days after it was sent, an accepted one stays until it is stopped.
 */
export async function readSharedByMe(doFetch: typeof fetch, base: string, persona: string): Promise<SharedByMe> {
  const response = await doFetch(`${base}/p/${encodeURIComponent(persona)}/shared-by-me`, { cache: 'no-store', headers: { Accept: 'application/json' } })
  if (!response.ok) throw new LwsError(await problemOf(response, 'The shares this app started could not be read'))
  const body = await response.json() as { permission?: unknown, shared?: unknown, more?: unknown }
  const shared = Array.isArray(body.shared) ? body.shared.flatMap(startedShare) : []
  return { permission: body.permission === true, shared, more: body.more === true }
}

function startedShare(value: unknown): SharedByMeEntry[] {
  const entry = value as { to?: { handle?: unknown }, state?: unknown, things?: unknown }
  if (entry === null || typeof entry !== 'object') return []
  const things = Array.isArray(entry.things)
    ? entry.things.flatMap((thing: { rights?: unknown }) => {
        const rights = Array.isArray(thing?.rights) ? thing.rights.filter((right): right is ShareRight => RIGHTS.includes(right)) : []
        return sharedThing(thing).map(read => ({ ...read, rights }))
      })
    : []
  const handle = typeof entry.to?.handle === 'string' ? entry.to.handle : undefined
  const state = entry.state === 'waiting' || entry.state === 'accepted' ? entry.state : undefined
  return [{ ...(handle === undefined ? {} : { to: { handle } }), ...(state === undefined ? {} : { state }), things }]
}

/** The target of the `Link` with relation `rel`, from one `Link` header. */
export function linkWith(header: string | null, rel: string): string | undefined {
  if (header === null) return undefined
  for (const part of header.split(/,\s*(?=<)/u)) {
    const end = part.indexOf('>')
    if (!part.startsWith('<') || end < 0) continue
    const params = part.slice(end + 1).split(';').map(param => param.trim())
    const named = params.some((param) => {
      const [key, raw] = param.split('=')
      return key?.trim().toLowerCase() === 'rel' && (raw ?? '').replace(/^"|"$/gu, '').split(/\s+/u).includes(rel)
    })
    if (named) return part.slice(1, end)
  }
  return undefined
}

async function problemOf(response: Response, detail: string): Promise<Problem> {
  const base = refusal(response, detail)
  if (!(response.headers.get('Content-Type') ?? '').includes('json')) return base
  const body = await response.json().catch(() => undefined) as { code?: unknown, detail?: unknown, title?: unknown } | undefined
  return {
    ...base,
    ...(typeof body?.code === 'string' ? { code: body.code } : {}),
    ...(typeof body?.title === 'string' ? { title: body.title } : {}),
    ...(typeof body?.detail === 'string' ? { detail: body.detail } : {}),
  }
}

function refusal(response: Response, detail: string): Problem {
  const wait = Number(response.headers.get('Retry-After'))
  return { status: response.status, detail: `${detail} (HTTP ${response.status})`, ...(Number.isFinite(wait) && wait > 0 ? { retryAfter: wait } : {}) }
}

function requireHttp(value: string, name: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new TypeError(`${name} is not an absolute URL`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError(`${name} is not an http(s) URL`)
}

function sameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin
  } catch {
    return false
  }
}

function trimSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}
