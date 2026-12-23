/**
 * What the server refused for good, and what lost to a change made elsewhere, kept on the device until the person
 * decides. The outbox lets a refused change go, so without this it was gone after a reload, and nothing said so
 * (THU-848). One list per sync, shared by all its tabs, next to the device copy and removed with it.
 */
import type { StorageAdapter } from '@tanstack/offline-transactions'
import type { FailedWrite, Folder, KeptConflict, Row } from './sync.js'

const VERSION = 1
/** How long to wait for another tab that changes the list. */
const LOCK_WAIT = 2_000

/** Values to set and properties to take out: JSON has no `undefined`. */
export interface Patch {
  set: Record<string, unknown>
  unset: string[]
}

/** One change to make again. */
export type Redo<T> =
  | { type: 'insert', row: Row<T> }
  | { type: 'folder', folder: Folder }
  | { type: 'update', key: string, patch: Patch }
  | { type: 'delete', key: string }

/** A refused write, or a conflict that kept the stored value. */
export interface Kept<T> {
  id: string
  failures: FailedWrite<T>[]
  /** What `retry` does. Empty when there is nothing to send again. */
  redo: Redo<T>[]
  conflict?: { key: string, kind: KeptConflict<T>['kind'], mine: Patch }
  /** The idempotency key of the refused request, which starts with that of its change in the outbox. */
  request?: string
  /** The addresses of the rows named here by the key they had before they were stored. */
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
  private last: Promise<void> = Promise.resolve()
  private stopped = false

  /** `changed` runs after each change that reached the store. */
  constructor(store: Store, name: string, locks: LockManager | undefined, changed: () => void) {
    this.store = store
    this.name = refusedName(name)
    this.locks = locks
    this.changed = changed
  }

  /** Every entry on the device, or nothing when it cannot be read. */
  async load(): Promise<Kept<T>[] | undefined> {
    await this.last
    if (this.stopped) return undefined
    return readList<T>(this.store, this.name).catch(() => undefined)
  }

  /** Adds an entry, in the place of the one with its id. */
  put(kept: Kept<T>): void {
    // As it is now: the caller may go on changing its own.
    const entry = JSON.parse(JSON.stringify(kept)) as Kept<T>
    this.edit(list => [...list.filter(one => one.id !== entry.id), entry])
  }

  /** Takes keys out of their entries, and an entry with none left out of the list. */
  drop(keys: KeptKey[]): void {
    if (keys.length === 0) return
    const out = new Set(keys.map(key => JSON.stringify(key)))
    const stays = (id: string, key: string) => !out.has(JSON.stringify([id, key]))
    this.edit(list => list.flatMap((entry) => {
      const { conflict, ...rest } = entry
      const failures = entry.failures.filter(failure => stays(entry.id, failure.key))
      const left = conflict !== undefined && stays(entry.id, conflict.key) ? { conflict } : {}
      return failures.length === 0 && left.conflict === undefined ? [] : [{ ...rest, ...left, failures }]
    }))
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

  private edit(change: (list: Kept<T>[]) => Kept<T>[]): void {
    if (this.stopped) return
    this.last = this.last
      .then(() => alone(this.name, this.locks, async () => {
        if (this.stopped) return
        const list = await readList<T>(this.store, this.name)
        const next = change(list)
        if (JSON.stringify(next) === JSON.stringify(list)) return
        await writeList(this.store, this.name, next)
        this.changed()
      }))
      // A full or refused store: this tab still has it in memory.
      .catch(() => undefined)
  }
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
