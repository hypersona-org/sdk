/**
 * What the server refused for good, and what lost to a change made elsewhere, kept on the device until the person
 * decides. The outbox lets a refused change go, so without this it was gone after a reload, and nothing said so
 * (THU-848). One list per sync, shared by all its tabs, next to the device copy and removed with it.
 */
import type { StorageAdapter } from '@tanstack/offline-transactions'
import type { Rest } from './client.js'
import type { FailedWrite, Folder, KeptConflict, Row } from './sync.js'

const VERSION = 1
/** How long to wait for another tab that changes the list. */
const LOCK_WAIT = 2_000

/** Values to set and properties to take out: JSON has no `undefined`. */
export interface Patch {
  set: Record<string, unknown>
  unset: string[]
}

/** What the person saw of a row they removed, next to the row itself: the removal may be sent much later. */
export interface Removal {
  /** The version of the row, when what was on the screen is what the server held. */
  etag?: string
  /** Set when changes of this device to the row were still under way: what it was before each, where it differs. */
  before?: Patch[]
}

/** When the person made a change. An entry of an earlier SDK does not tell. */
export interface Times {
  /** For two changes of a row that were put together: when the newest of them was made. */
  made?: number
  /** The time of each property that is from another change than that one. */
  each?: Record<string, number>
}

/**
 * How a new row or folder is sent. Every try has the same idempotency key, from every tab, so the server stores it once:
 * a refused try leaves the key free. It takes the key for one request only once that is stored (THU-1340).
 */
export interface Create<T> {
  id: string
  /** The row as earlier tries sent it, where that was something else: another tab may have stored it so. */
  earlier?: Row<T>[]
}

/** One change to make again. */
export type Redo<T> =
  /** `first` is the row as it was last sent, when it was changed since. An entry of an earlier SDK has no `create`. */
  | { type: 'insert', row: Row<T>, first?: Row<T>, create?: Create<T> }
  | { type: 'folder', folder: Folder, create?: Create<T> }
  /** `base` has what these properties were before the change. An entry of an earlier SDK has none. */
  | { type: 'update', key: string, patch: Patch, base?: Patch }
  | { type: 'delete', key: string }

/** A change of the same batch that was not sent, because one before it was refused. */
export interface Later<T> extends Times {
  redo: Redo<T>
  /** The idempotency key it had: it was not refused, and an earlier try or another tab may have stored it with this one. */
  id: string
  /** Where an earlier SDK kept the `first` of a new row. */
  first?: Row<T>
  /** For an update: the row as the person wanted it, to show when the row itself is gone. An entry of an earlier SDK has none. */
  row?: Row<T>
  /**
   * What it was made on, for a change to a stored row: the whole row for a delete, else the properties it changes.
   * `before` has what they were before earlier changes of this device that were refused, or not sent, themselves.
   */
  seen?: { data: Record<string, unknown>, rest?: Rest, before?: Patch[] }
}

/** What a question was about. One of an earlier SDK has none of it. */
export interface About<T> {
  /** The version of the row that the person was asked about. */
  etag?: string
  /** The row as this device wanted it, for a change. */
  wanted?: Row<T>
}

/**
 * A refused write, or a conflict that kept the stored value. Its times tell a later change of the row from an earlier one,
 * and sending it again leaves them as they are.
 */
export interface Kept<T> extends Times {
  id: string
  failures: FailedWrite<T>[]
  /** What `retry` does. Empty when there is nothing to send again. */
  redo: Redo<T>[]
  /** What `retry` does after that. */
  later?: Later<T>[]
  conflict?: { key: string, kind: KeptConflict<T>['kind'], mine: Patch } & About<T>
  /** The versions of the rows that `redo` removes, by key. An entry of an earlier SDK has none. */
  etags?: Record<string, string>
  /** What the person set in a row that was deleted elsewhere. It is not sent: a later change of the row is told with it. */
  told?: Patch
  /** The refused change, by its id in the outbox. */
  change?: string
  /** The addresses of the rows and folders named here by the key they had before they were stored. */
  addresses: [string, string][]
}

/** One key of one entry. */
export type KeptKey = [id: string, key: string]

type Store = Pick<StorageAdapter, 'get' | 'set' | 'delete'>

export function toPatch(values: Record<string, unknown>): Patch {
  const all = Object.entries(values)
  return { set: Object.fromEntries(all.filter(([, value]) => value !== undefined)), unset: all.filter(([, value]) => value === undefined).map(([name]) => name) }
}

export function fromPatch(patch: Patch): Record<string, unknown> {
  return { ...patch.set, ...Object.fromEntries(patch.unset.map(name => [name, undefined])) }
}

/** When a property of a change was made. */
export function timeOf({ made, each }: Times, name: string): number | undefined {
  return each?.[name] ?? made
}

/** Only the times of something that has more. */
export function timesOf({ made, each }: Times): Times {
  return { ...(made === undefined ? {} : { made }), ...(each === undefined ? {} : { each }) }
}

/** The times of a change that is put together from the properties of others. */
export function joinedTimes(parts: [names: string[], times: Times][]): Times {
  const all = parts.flatMap(([names, times]) => names.map(name => timeOf(times, name))).filter(time => time !== undefined)
  if (all.length === 0) return {}
  const made = Math.max(...all)
  const each = new Map<string, number>()
  parts.forEach(([names, times]) => names.forEach((name) => {
    const time = timeOf(times, name)
    if (time !== undefined) each.set(name, Math.max(time, each.get(name) ?? time))
  }))
  const other = [...each].filter(([, time]) => time !== made)
  return { made, ...(other.length === 0 ? {} : { each: Object.fromEntries(other) }) }
}

/**
 * The first keys of rows and folders that changes to make again name, and any other `urn:uuid:` in them. Not the rows and
 * folders that they make: where one of these is stored, the tab that still sends it has to find out by its own request.
 */
export function namedAgain<T>(changes: Redo<T>[]): string[] {
  const made = changes.flatMap(one => (one.type === 'insert' ? [one.row.key] : one.type === 'folder' ? [one.folder.key] : []))
  const named = [...JSON.stringify(changes).matchAll(/"(urn:uuid:[^"\\]+)"/g)].map(([, key]) => key!)
  return [...new Set(named)].filter(key => !made.includes(key))
}

/** A patch without these properties. */
export function lessOf(patch: Patch, names: string[]): Patch {
  return {
    set: Object.fromEntries(Object.entries(patch.set).filter(([name]) => !names.includes(name))),
    unset: patch.unset.filter(name => !names.includes(name)),
  }
}

/** Whether `one` has the new row that `other` is about as the person made it later. */
function isNewer<T>(one: Kept<T>, other: Kept<T>): boolean {
  const [mine, theirs] = [one, other].map(({ redo }) => (redo.length === 1 && redo[0]!.type === 'insert' ? redo[0]!.row.key : undefined))
  return mine !== undefined && mine === theirs && (one.made ?? 0) > (other.made ?? 0)
}

/** The name the sync `name` keeps its refused changes under. */
export function refusedName(name: string): string {
  return `${name} refused`
}

/** The refused changes of one sync, as one tab reads and writes them. */
export class RefusedChanges<T> {
  private readonly store: Store
  private readonly name: string
  private readonly locks: LockManager | undefined
  private readonly changed: () => void
  /** The entries this tab saw on the device or put there: one of these that is gone was decided on in another tab. */
  private readonly known = new Set<string>()
  private last: Promise<void> = Promise.resolve()
  private stopped = false

  /** `changed` runs after each change that reached the store. */
  constructor(store: Store, name: string, locks: LockManager | undefined, changed: () => void) {
    this.store = store
    this.name = refusedName(name)
    this.locks = locks
    this.changed = changed
  }

  /**
   * Every entry on the device, and whether another tab decided on a key that this one still has. Nothing when it
   * cannot be read.
   */
  async load(): Promise<{ entries: Kept<T>[], decided: (key: KeptKey) => boolean } | undefined> {
    const before = this.last
    await before
    if (this.stopped) return undefined
    const entries = await readList<T>(this.store, this.name).catch(() => undefined)
    // This tab changed the list while it was read: what was read is not how it is now.
    if (this.last !== before) return this.load()
    if (entries === undefined) return undefined
    const there = new Set(entries.flatMap(keysOf).map(key => JSON.stringify(key)))
    entries.forEach(entry => this.known.add(entry.id))
    return { entries, decided: key => this.known.has(key[0]) && !there.has(JSON.stringify(key)) }
  }

  /**
   * Adds an entry, in the place of the one with its id and of what other entries, also of other tabs, say of its rows.
   * `replaced` goes out in the same write: a page that closes between two writes would lose what the person has to
   * decide on (THU-1348). A new row that the person changed since in another tab stays as it is there, and the entry with
   * the older one is not kept (THU-1371).
   */
  put(kept: Kept<T>, replaced: KeptKey[] = []): void {
    // As it is now: the caller may go on changing its own.
    const entry = JSON.parse(JSON.stringify(kept)) as Kept<T>
    const rows = new Set(keysOf(entry).map(([, key]) => key))
    const out = new Set(replaced.map(key => JSON.stringify(key)))
    this.edit((list) => {
      const others = list.filter(one => one.id !== entry.id)
      if (others.some(one => isNewer(one, entry))) return without(others, key => out.has(JSON.stringify(key)))
      return [...without(others, key => rows.has(key[1]) || out.has(JSON.stringify(key))), entry]
    }, () => this.known.add(entry.id))
  }

  /**
   * Changes what an entry keeps, while the device has the entry: one that another tab dropped or sent in the meantime
   * stays gone.
   */
  change(id: string, change: (entry: Kept<T>) => Kept<T>): void {
    this.edit(list => list.map(entry => entry.id === id ? change(entry) : entry))
  }

  /** Takes keys out of their entries, and an entry with none left out of the list. */
  drop(keys: KeptKey[]): void {
    if (keys.length === 0) return
    const out = new Set(keys.map(key => JSON.stringify(key)))
    this.edit(list => without(list, key => out.has(JSON.stringify(key))))
  }

  /** Settles once every change so far reached the store, or could not. */
  settled(): Promise<void> {
    return this.last
  }

  /** Removes the list, and keeps nothing on the device from then on. */
  async stop(): Promise<void> {
    this.stopped = true
    await this.last
    await this.store.delete(this.name)
  }

  /** `done` runs once the list on the device is as `change` made it. */
  private edit(change: (list: Kept<T>[]) => Kept<T>[], done: () => void = () => undefined): void {
    if (this.stopped) return
    this.last = this.last
      .then(() => alone(this.name, this.locks, async () => {
        if (this.stopped) return
        const list = await readList<T>(this.store, this.name)
        const next = change(list)
        const same = JSON.stringify(next) === JSON.stringify(list)
        if (!same) await writeList(this.store, this.name, next)
        done()
        if (!same) this.changed()
      }))
      // A full or refused store: this tab still has it in memory.
      .catch(() => undefined)
  }
}

/** Every key an entry names. */
function keysOf<T>({ id, failures, conflict }: Kept<T>): KeptKey[] {
  return [...failures.map(({ key }) => key), ...(conflict === undefined ? [] : [conflict.key])].map(key => [id, key])
}

/** The list without these keys, and without the entries that have none left. */
function without<T>(list: Kept<T>[], out: (key: KeptKey) => boolean): Kept<T>[] {
  return list.flatMap((entry) => {
    const { conflict, ...rest } = entry
    const failures = entry.failures.filter(failure => !out([entry.id, failure.key]))
    const left = conflict !== undefined && !out([entry.id, conflict.key]) ? { conflict } : {}
    return failures.length === 0 && left.conflict === undefined ? [] : [{ ...rest, ...left, failures }]
  })
}

/** Moves what the sync `from` kept to the list of the sync `to`. */
export async function moveRefused(store: Store, from: string, to: string, locks: LockManager | undefined): Promise<void> {
  const left = await readList(store, refusedName(from))
  if (left.length > 0) {
    await alone(refusedName(to), locks, async () => {
      const list = await readList(store, refusedName(to))
      const here = new Set(list.map(entry => entry.id))
      await writeList(store, refusedName(to), [...left.filter(entry => !here.has(entry.id)), ...list])
    })
  }
  await store.delete(refusedName(from))
}

/**
 * Runs `step` while no other tab changes the same list. Without Web Locks nothing keeps two tabs apart, and a tab that
 * keeps the lock too long, as a suspended one may, is not waited for: the outbox waits for this.
 */
async function alone(name: string, locks: LockManager | undefined, step: () => Promise<void>): Promise<void> {
  if (locks === undefined) return step()
  let began = false
  try {
    await locks.request(name, { signal: AbortSignal.timeout(LOCK_WAIT) }, () => {
      began = true
      return step()
    })
  }
  catch (error) {
    if (began) throw error
    await step()
  }
}

async function readList<T>(store: Store, name: string): Promise<Kept<T>[]> {
  const text = await store.get(name)
  if (text === null) return []
  try {
    const { version, refused } = JSON.parse(text) as { version?: number, refused?: Kept<T>[] }
    return version === VERSION && Array.isArray(refused) ? refused : []
  }
  catch {
    return []
  }
}

async function writeList<T>(store: Store, name: string, refused: Kept<T>[]): Promise<void> {
  if (refused.length === 0) return store.delete(name)
  await store.set(name, JSON.stringify({ version: VERSION, refused }))
}
