/**
 * Offline-first sync for one shape: the app reads and writes a copy kept on the device, and the SDK stores the writes
 * in the background. Built on TanStack DB (the collections the app reads) and its offline transactions (the outbox
 * and retries). The SDK adds what is Hypersona's: LWS requests with `If-Match`, safe retries with
 * `Idempotency-Key`, a merge per property on a conflict, and the device copy.
 *
 * The device copy is the person's own data in their browser. It is kept per server, persona and shape, and
 * `disconnect()` removes it with the outbox. It never holds a token.
 */
import { createCollection, getActiveTransaction } from '@tanstack/db'
import type { Collection as DbCollection, PendingMutation } from '@tanstack/db'
import { BroadcastChannelLeader, IndexedDBAdapter, LocalStorageAdapter, NonRetriableError, OfflineTransactionAPI, OutboxManager, WebLocksLeader, startOfflineExecutor } from '@tanstack/offline-transactions'
import type { CreateOfflineTransactionOptions, LeaderElection, OfflineConfig, OfflineExecutor, OfflineTransaction, OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import type { Client, Collection, Entity, Remembered, Rest, TitledContainer } from './client.js'
import { ClientViolationError, ContainerLostError, NESTED, PARALLEL, inParallel, restFor } from './client.js'
import { LwsError } from './lws.js'
import type { DocumentsPage, Fetched, Member, StorageNotification } from './lws.js'
import { Turns } from './related.js'
import type { ShapeBinding } from './shape.js'
import { ShapeMismatchError } from './shape.js'
import type { FileData, FileKind } from './files.js'
import { checkDetails, fileCollection } from './files.js'
import { kindOf, slashForm } from './shape-iri.js'
import { forgetOtherVersions, syncName, takeOverOtherVersions } from './earlier-versions.js'
import type { SyncParts } from './earlier-versions.js'
import { liveStream, longer, refuses } from './live.js'
import type { Listener } from './live.js'
import { RefusedChanges, fromPatch, joinedTimes, lessOf, namedAgain, timeOf, timesOf, toPatch } from './refused.js'
import type { About, Create, Kept, KeptKey, Later, Patch, Redo, Removal, Times } from './refused.js'
import { StoredRows } from './stored-rows.js'
import { TabOutbox, leaderName, scoped, sequentially } from './tab-outbox.js'

export type { FileData, FileKind } from './files.js'

const CONFORMS_TO = 'http://purl.org/dc/terms/conformsTo'
const MUTATION = 'hypersona'
/** Tells the other tabs that one of them disconnected; any other message says that the device copy changed. */
const DISCONNECTED = 'disconnected'
/** Each retry of a refused write makes the key of its request a little longer; past this a new one is made. */
const LONGEST_KEY = 100
/** How many earlier contents of a refused new row are kept, the latest. */
const EARLIER_KEPT = 3
/** Tells them that the list of refused changes on the device changed. */
const REFUSED = 'refused'
const SNAPSHOT_VERSION = 1
/** How many other tabs a copy names, the latest: closed ones need no place. */
const TABS_NAMED = 50
/**
 * A whole read that the next write makes necessary again waits: not the first time, then this long, and each time twice
 * as long, up to the second number. Without it, two tabs of which one keeps saving read the server all the time
 * (HYP-440).
 */
const AGAIN_NEXT = 1000
const AGAIN_MOST = 8000
const waitLonger = (wait: number): number => Math.min(Math.max(wait * 2, AGAIN_NEXT), AGAIN_MOST)
/** How many earlier ETags of a row that this tab changed are kept, to know an older copy by. */
const REPLACED_KEPT = 200
/** On a first load, how long after its start the first rows show, and at most how long between later groups of them. */
const SHOW_FIRST = 200
const SHOW_NEXT = 2_000
/** On a first load, how often the rows so far are saved, so that a page closed halfway goes on from there. */
const SAVE_PARTIAL = 5_000
/** How many syncs this page opened. */
let opened = 0
/** How long a sync waits to read after something that is most likely not for it, when it has no `refreshEvery`. */
const PASSED = 30_000

/** One document of the shape, as the app reads it. */
export interface Row<T> {
  /**
   * Stable key: the node's IRI, which for a document the SDK made is its resource, so every device keys it alike. A
   * row made on this device has a `urn:uuid:` until the server stores it and no other change is being sent, and then its
   * resource. The `urn:uuid:` keeps naming it on this device: every method that takes a key accepts it, and
   * `currentKey` gives the key it has now.
   */
  key: string
  /** The stored resource, once the server has it. */
  resource?: string
  /** The key of the folder the row is in, or undefined for the home container. */
  folder?: string
  /** Set on a row the type search found outside the home container and its folders, such as one another app made. */
  elsewhere?: true
  data: T
  /** What the stored document holds outside the shape. The SDK writes it back with every change. */
  rest?: Rest
}

/** A titled container inside the home container, such as a list in a to-do app. */
export interface Folder {
  /**
   * Stable key: the container's IRI. A folder made on this device has a `urn:uuid:` until the server has made it, which
   * keeps naming it on this device, as for a row.
   */
  key: string
  /** The container, once the server has made it. */
  container?: string
  title: string
}

/**
 * Where a row or folder stands. `saving`: a write is under way. `waiting`: it could not be stored yet (offline, the
 * server busy, the connection ended) and is retried, or it is kept behind one that waits. `failed`: the server refused it for good. `conflict`: someone else
 * changed the same property, or a row that was removed here, and the stored value is shown.
 */
export type SyncStatus = 'synced' | 'saving' | 'waiting' | 'failed' | 'conflict'

/** What a write does to a row or folder. */
export type WriteKind = 'insert' | 'update' | 'delete'

/** Passed to `onConflict` when this device and another writer changed the same property to different values. */
export interface Conflict<T> {
  key: string
  property: keyof T & string
  /** The value both sides started from. */
  base: unknown
  mine: unknown
  theirs: unknown
}

/** A conflict that kept the stored value. `useMine(key)` writes this device's values after all. */
export interface KeptConflict<T> {
  key: string
  /**
   * `update`: the stored values won over `mine`. `delete`: the row was deleted here but changed elsewhere. That one goes
   * away by itself when someone else deletes the row too.
   */
  kind: 'update' | 'delete'
  mine: Partial<Record<keyof T & string, unknown>>
}

/** A write the server refused for good. `retry(key)` sends it again, `dismiss(key)` drops it. */
export interface FailedWrite<T = unknown> {
  key: string
  kind: WriteKind
  /** The server's sentence, when it gave one. Show it as it is. */
  detail?: string
  status?: number
  /** The server's code, when it gave one, such as `quota_exceeded` when the storage is full. */
  code?: string
  /**
   * The row as this device wanted it, for an insert or an update. The rows show what is stored (a refused insert is
   * not there), so an app that keeps showing the change until the person decides shows this.
   * Not there for a refused insert whose row was removed since, while its `notSent` still waits.
   * It has what an earlier change of the row wanted too, when that was refused or in conflict: `retry` sends both.
   * Of a row that was deleted elsewhere (`404`) it has the newest value of each property that the person set.
   */
  wanted?: Row<T>
  /** The folder that was to be made, when the write was one of `addFolder`. */
  wantedFolder?: Folder
  /**
   * The writes after it in the same `batch`, which were not sent: `retry` sends them too, and `dismiss` drops them.
   * When a later change of the refused row waited already, that one decides, and they are sent after it. An insert
   * or update has its `wanted` or `wantedFolder`.
   */
  notSent?: Pick<FailedWrite<T>, 'key' | 'kind' | 'wanted' | 'wantedFolder'>[]
}

/**
 * The device copy. `IndexedDBAdapter` and `LocalStorageAdapter` from `@tanstack/offline-transactions` fit. Give a store
 * of your own `keys` too: without it the SDK sees no copy that another version of the shape left, unless a change of it
 * still waits, so such a copy is not taken over and stays on the device after a disconnect.
 */
export type DeviceStore = Pick<StorageAdapter, 'get' | 'set' | 'delete'> & Partial<Pick<StorageAdapter, 'keys'>>

export interface SyncOptions<T> {
  /** Title of the home container, as for `client.shape()`. */
  container?: string
  /** Passed to `client.shape()`, so a later open goes straight to the reads. */
  remember?: Remembered
  /**
   * Earlier versions of the shape that this app reads too. Their documents are written back as the current version.
   * When the grant does not give every one of them, the sync reads the versions it gives, and fails only when it gives
   * none.
   */
  alsoReads?: string[]
  /** Reads the titled containers inside the home container as folders, and their members. */
  folders?: boolean
  /**
   * Reads the shape wherever the type search finds it, with no home container: for a kind other apps or agents make,
   * such as suggestions an agent leaves. No container is created, and `insert` is refused.
   */
  anywhere?: boolean
  /**
   * Properties that hold the address of another row, such as a step's parent. The app sees and sets the row's key;
   * the SDK stores the resource address, also for a row that was created offline.
   */
  references?: (keyof T & string)[]
  /** The device copy. Defaults to IndexedDB, then localStorage, then memory. */
  store?: DeviceStore
  /** The outbox. Defaults to IndexedDB, then localStorage. Its keys are kept per server, persona and shape. */
  outbox?: StorageAdapter
  /** For tests and other platforms. */
  leaderElection?: LeaderElection
  onlineDetector?: OnlineDetector
  /**
   * Decides when both sides changed `property` to different values. Return `mine` or `theirs`; without an answer the
   * stored value stays and the row is marked `conflict`.
   */
  onConflict?: (conflict: Conflict<T>) => 'mine' | 'theirs' | undefined
  /**
   * The server no longer accepts the token. Writes wait in the outbox; connect again and call `retryNow()`. It is not
   * called once `close()` or `disconnect()` was called: a request sent before then and refused after is the old
   * connection's, and the app may already be connecting again.
   */
  onAuthRequired?: () => void
  /**
   * Milliseconds between freshness checks while the page is visible and no live stream is open. 0 turns them off.
   * Default 30 seconds.
   */
  refreshEvery?: number
  /**
   * Hears changes made elsewhere as they happen, over the storage's event stream (`EventStreamSubscription`), and reads
   * them at once. The syncs of one client share one stream, and one tab of the browser holds it and tells the others.
   * Of the personas an app works in side by side (`multiplePersonas`), one is live at a time.
   * While a tab holds no stream, its checks of `refreshEvery` go on. Default true; a server that offers no event stream is checked every
   * `refreshEvery`.
   */
  live?: boolean
  /** Tells other tabs of this app about changes. Default true where `BroadcastChannel` exists. */
  broadcast?: boolean
}

export interface Synced<T> {
  /**
   * The rows, for `useLiveQuery` and other TanStack DB queries. On a device with no copy yet they show as they
   * arrive, before `ready` resolves. Kinds arrive in the order the app opens them.
   */
  readonly rows: DbCollection<Row<T>, string>
  /** The folders, when `folders` is set. */
  readonly folders: DbCollection<Folder, string>
  /** Resolves when all rows are there: those of the device copy, or else of the first read. */
  readonly ready: Promise<void>
  /** True once the first read from the server finished in this tab. */
  readonly fresh: boolean
  /** True while a live stream is open, so changes made elsewhere show within a moment. */
  readonly live: boolean
  /**
   * Adds a row and returns it at once, keyed by a `urn:uuid:` until the server has it and by its resource after. The
   * server gets it in the background. With `from`, the key of a stored row, the
   * new row is a copy of it: it also gets what that row's document holds outside the shape, as a move needs.
   */
  insert(data: T, options?: { folder?: string, from?: string }): Row<T>
  /** Changes a row at once. A value of `undefined` takes the property out. */
  update(key: string, patch: Partial<Record<keyof T & string, unknown>>): void
  /** Deletes a row at once. */
  remove(key: string): void
  /**
   * Makes the inserts, updates and removes inside `change` one write: they show at once and are stored in order, and
   * a write refused for good stops the ones after it. Use it for a move: the copies first, then the removes, so the
   * original is never deleted while its copy is not stored.
   */
  batch(change: () => void): void
  /** Adds a folder and returns it at once. Rows can go in it before the server has it. */
  addFolder(title: string): Folder
  /**
   * The key a row or folder has now. A row or folder made on this device is keyed by its resource or container once
   * the server has it and no other change is being sent; given the `urn:uuid:` it had before, this answers the new key. Any other key is answered as it is.
   */
  currentKey(key: string): string
  status(key: string): SyncStatus
  conflict(key: string): KeptConflict<T> | undefined
  failure(key: string): FailedWrite<T> | undefined
  /**
   * Every write the server refused for good and the person did not decide on yet. They are kept on the
   * device, so they are here again after a reload: a refused insert is in no row, and this is where an app finds it.
   */
  failures(): FailedWrite<T>[]
  /**
   * Writes this device's values of a kept conflict after all, once the rows are read and no other change of the row waits
   * to be sent. For a change of a row that was deleted elsewhere since, `failure(key)` says so then. When someone else
   * changed the row again before the person could see it, the conflict stays. So does one about a removal while the row
   * can't be read.
   */
  useMine(key: string): void
  /**
   * Sends a failed write again, and after it the writes of its `batch` that were not sent. Of those, what only the
   * person changed is stored. A property that someone else changed too is a `conflict`, unless `onConflict` decides, and
   * so is the removal of a row that someone else changed, or that the person changed after the removal. A change of a row
   * that was deleted elsewhere is a failure of its own. When the person changed a row again after a change that was not
   * sent, only what the newer change sets is left out. A new change to
   * the row in place of a retry, its removal too, drops those writes, as `dismiss` does. Called before the rows are read, it waits for them. Does nothing when there is
   * nothing to send, as for a row that was deleted elsewhere. When someone else changed the row before the person could
   * see it, that change stays and the row is a `conflict`. A new row that the server turns out to have, because the
   * answer to an earlier try was lost or another tab stored it, is not stored a second time while the server
   * keeps its idempotency key, a day: what the person changed since is stored on it. When it was removed there since, it is stored anew.
   */
  retry(key: string): void
  /** Forgets a failed write or a kept conflict. */
  dismiss(key: string): void
  /** Called whenever a status, conflict, failure or the number of waiting writes changes. Returns a function that stops it. */
  onStatus(listener: () => void): () => void
  /** Writes of this tab not yet stored, each counted once: the one being sent counts too. */
  pending(): number
  /** Reads what changed on the server now. */
  refresh(): Promise<void>
  /** Retries waiting writes now, for example after connecting again. */
  retryNow(): void
  /**
   * Waits until every write so far is stored, failed, in conflict or `waiting`. It does not wait for the network: what is
   * `waiting` by then is kept in the outbox, when there is one, and sent later.
   */
  flush(): Promise<void>
  /**
   * Removes the device copy, the outbox, the refused changes and the remembered addresses of this persona, and stops. Other open tabs go on
   * with what they show and still have to send, but keep none of it on the device until they are loaded again.
   */
  disconnect(): Promise<void>
  /** Stops timers and listeners. The device copy stays, and so does what is not sent yet: the next page sends it. */
  close(): void
}

interface Stored<T> {
  key: string
  resource: string
  /** The node's IRI, written back as `@id`. Absent in a device copy from an SDK before 0.4.0: see {@link nodeOf}. */
  id?: string
  etag: string
  modified: string
  folder?: string
  elsewhere?: true
  /** Read by another version of the binding, which may know fewer properties: read again, also when it is unchanged. */
  other?: true
  data: T
  rest?: Rest
}

/** A tab, and the numbers of its last write and of the last row it found gone. An earlier SDK leaves the second one out. */
type Numbers = [tab: string, wrote: number, unfound?: number]

interface Snapshot<T> {
  version: number
  rows: Stored<T>[]
  folders: Folder[]
  /** The `urn:uuid:` keys of rows and folders made on this device, and the keys they have now. */
  aliases?: [string, string][]
  /** Saved before a first read was done: rows are missing. It saves reading these again, and is not a copy to go by. */
  partial?: true
  /** Per tab, what this copy includes of it: a tab sees by it whether the copy predates its own. */
  writes?: Numbers[]
}

type Handles = {
  begin: (options?: { snapshot?: boolean }) => void
  write: (message: { type: WriteKind, value: never }) => void
  /** True when the rows show, or a promise for when they will: TanStack DB holds them back while a write waits. */
  commit: () => true | Promise<void>
}

const DELETED_ELSEWHERE = 'This was deleted elsewhere.'
const STORED_OTHERWISE = 'This was stored before with other values. Try again to store it as well.'

/**
 * Server errors that the same write gets again: 501 and 505 do not change, and 507 (the storage is full) changes only
 * when the person makes room. They are failed writes the app shows, not writes retried without end (THU-842).
 */
const FINAL_5XX: ReadonlySet<number> = new Set([501, 505, 507])

class RetryableError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'RetryableError'
    this.status = status
  }
}

/**
 * Opens the offline-first copy of one shape. Returns at once: the rows come from the device copy when there is one,
 * and the server is read in the background.
 */
export function openSync<T>(client: Client, binding: ShapeBinding<T>, options: SyncOptions<T> = {}): Synced<T> {
  return syncWith(client, {
    iri: binding.iri,
    name: binding.name,
    open: title => client.shape(binding, {
      ...(title === undefined ? {} : { container: title }),
      ...(options.remember === undefined ? {} : { remember: options.remember }),
      ...(options.anywhere ? { anywhere: true } : {}),
    }),
    checkEach: false,
    details: [],
  }, options)
}

/**
 * Opens the offline-first copy of the files of one kind, such as Markdown documents. A row's data is the body and the
 * metadata properties the kind names; a change to either is stored where it belongs, the body in the file and the
 * properties in its metadata, and a conflict is merged per property, the body counting as one.
 */
export function openFileSync<D>(client: Client, kind: FileKind<D>, options: Omit<SyncOptions<FileData<D>>, 'alsoReads' | 'references' | 'remember'> = {}): Synced<FileData<D>> {
  // A detail metadata cannot carry is refused here, not in the background where reads and writes would only wait.
  checkDetails(kind)
  return syncWith(client, {
    iri: kind.iri,
    name: kind.name,
    open: title => fileCollection(client, kind, { ...(title === undefined ? {} : { container: title }), ...(options.anywhere ? { anywhere: true } : {}) }),
    // A listing's stamp is the file's; a change to its metadata leaves it as it was, so each file is asked.
    checkEach: true,
    details: Object.keys(kind.details ?? {}),
  }, options)
}

/** Where a sync reads and writes: a shape's collection, or the files of a kind. */
interface Source<T> {
  iri: string
  name: string
  open: (title: string | undefined) => Promise<Collection<T>>
  /** Asks every row with `If-None-Match` on each read, rather than trusting an unchanged listing stamp. */
  checkEach: boolean
  /** The properties that are written next to a new document after it was made, so a try can end between the two. */
  details: string[]
}

function syncWith<T>(client: Client, binding: Source<T>, options: SyncOptions<T>): Synced<T> {
  // The device copy's key keeps the SDK 0.1.0 title, so an upgrade finds the copy and the writes it still holds.
  const title = options.container ?? binding.name + 's'
  // The slash form of the shape IRI too (THU-782): an upgrade to the @ form still finds the copy.
  const parts: SyncParts = [client.base, client.persona, slashForm(binding.iri), title]
  const id = syncName(parts)
  const store = options.store ?? defaultStore()
  const references = new Set<string>(options.references ?? [])
  // The whole kind, every version with the same major, as a grant covers it (THU-782): todo@1.4.0 searches todo@1.
  const shapes = [...new Set([kindOf(binding.iri), ...(options.alsoReads ?? [])])]

  /** What the server holds, as last read or written. The merge base. */
  const stored = new StoredRows<Stored<T>>()
  const folderRows = new Map<string, Folder>()
  const statuses = new Map<string, SyncStatus>()
  /** Writes of a row that are queued or under way: the row is not stored until the last of them is. */
  const queued = new Map<string, number>()
  /** Counts the writes made to each row, so a refused one is not put back over a newer one. */
  const made = new Map<string, number>()
  /** What each row was before the changes to it that are queued: a removal after one of them that is refused finds it so. */
  const shownBefore = new Map<string, Record<string, unknown>[]>()
  const noteShown = (key: string, data: T | undefined) => {
    const known = queued.has(key) || batched !== undefined ? shownBefore.get(key) ?? [] : []
    if (data !== undefined) shownBefore.set(key, [...known, data as Record<string, unknown>])
  }
  /** Rows whose earlier change was refused before it was sent: the next change to them builds on what is stored. */
  const rebase = new Set<string>()
  /** The rows of a change of this page that were done, stored or a question, before a later row of it failed, by its id. */
  const doneBefore = new Map<string, Set<string>>()
  const countQueued = (keys: string[], by: 1 | -1) => {
    for (const key of keys) {
      const left = (queued.get(key) ?? 0) + by
      if (left > 0) queued.set(key, left)
      else {
        queued.delete(key)
        shownBefore.delete(key)
      }
    }
    // Once the write that ended is off the screen too.
    if (by === -1 && again.size > 0) queueMicrotask(retryAgain)
    if (queued.size > 0) return
    // What waited until TanStack DB shows synced rows again.
    toRekey.forEach(rekeySoon)
  }

  /**
   * The keys rows and folders made on this device had before the server stored them, and the keys they have now: their
   * resource or container, as on every other device. Kept in the device copy, so a key the app saved goes on
   * naming the row.
   */
  const aliases = new Map<string, string>()
  /** A key that is still in use here is the current one: another tab's copy can name the new key first (THU-1233). */
  const current = (key: string): string => (stored.has(key) || folderRows.has(key) ? key : aliases.get(key) ?? key)
  /** The addresses that changes in the outbox, and refused ones, carry for the first keys they name. */
  const firstKeys = new Map<string, string>()
  const addressOf = (key: string): string | undefined => firstKeys.get(key) ?? tabOutbox?.addressOf(key)
  /** The changes of earlier pages and closed tabs that this one sends, by where the outbox has them, with the keys they name. */
  const others = new Map<string, string[]>()
  /** The addresses such changes name their rows by. */
  const addressed = new Set<string>()
  const isTaken = (key: string) => [...others.values()].some(keys => keys.includes(key))
  /** Rows and folders the server stored since they were made here, keyed anew once no write of theirs is left. */
  const toRekey = new Set<string>()

  /** A question; `at` is where the device has it. */
  type Asked = KeptConflict<T> & Times & { at: KeptKey, about: About<T> }
  /** By the key the row has here. */
  const conflicts = new Map<string, Asked>()
  const failures = new Map<string, { failure: FailedWrite<T>, kept: Kept<T> }>()
  const listeners = new Set<() => void>()
  let rowHandles: Handles | undefined
  let folderHandles: Handles | undefined
  let home: Promise<Collection<T>> | undefined
  let writesDone = 0
  let running = 0
  /** Whether a read waits for the writes under way. */
  let readsAfter = false
  /** How long the next read after a write waits when it only settles two tabs, and its timer. */
  let afterNext = 0
  let afterTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether a read that the app, a live event or the page asked for has not ended well yet. */
  let owed = false
  let closed = false
  /** Aborted when the sync closes. */
  const closing = new AbortController()
  /** Kinds load in the order the app opened them, as far as they wait for each other. */
  const order = ++opened
  /** Set by `disconnect()`, which runs a moment before it closes the sync. */
  let disconnecting = false
  /** Says the token was refused, unless the app has closed or disconnected this sync since. */
  const authRequired = () => {
    if (!closed && !disconnecting) options.onAuthRequired?.()
  }
  /**
   * Settles once the device copy is read into `stored`, or found missing. The outbox starts sending what an earlier
   * page left in it as soon as the executor starts, before the device copy is read; a change or a delete then waits
   * here, or it would find its row unknown and be dropped.
   */
  let markKnown: () => void = () => undefined
  const known = new Promise<void>(resolve => {
    markKnown = resolve
  })
  let fresh = false
  /** Whether `stored` holds the whole kind, as last read here or by an earlier page. */
  let haveAll = false
  /** Addresses of rows taken out since the read under way began: what that read still brings of them is not shown. */
  let takenOut = new Set<string>()
  let reading: Promise<void> | undefined

  /** The number of waiting writes at the last notice. */
  let told = 0
  const notify = () => {
    told = executor.getPendingCount()
    listeners.forEach(listener => {
      try {
        listener()
      }
      catch {
        // A listener's failure is the app's; the sync goes on.
      }
    })
  }

  /**
   * Tells the listeners once the outbox has let a write go that is done. It does so a moment after the write, once its
   * storage has taken it out, and says nothing of it, so this looks (THU-1212).
   */
  const tellOnceGone = (looks = 100) => {
    setTimeout(() => {
      if (closed || looks === 0) return
      if (executor.getPendingCount() !== told) notify()
      // The next write that is sent looks again when it is done.
      else if (running === 0) tellOnceGone(looks - 1)
    }, 20)
  }

  const setStatus = (keys: string[], status: SyncStatus | undefined) => {
    for (const key of keys) {
      if ((status === undefined || status === 'synced') && queued.get(key) !== undefined && (queued.get(key) ?? 0) > 1) statuses.set(key, 'saving')
      else if (status === undefined || status === 'synced') statuses.delete(key)
      else statuses.set(key, status)
      if (!statuses.has(key)) rekeySoon(key)
    }
    notify()
  }

  /** Whether the last change that was sent could not be stored yet: the outbox keeps the ones after it until it is. */
  let isPaused = false
  const setPaused = (paused: boolean) => {
    if (isPaused === paused) return
    isPaused = paused
    notify()
  }
  /** Changes made here that the outbox does not hold yet: a page that closes now can lose them. */
  const unheld = new Set<string>()
  /** Whether the outbox sends nothing for now. Without an outbox each change is sent at once, whatever became of another. */
  const isHolding = () => executor.isOfflineEnabled && (isPaused || !executor.isOnline())
  /**
   * A change behind one that waits, or made while the device is offline, waits too, though it was never tried
   * (THU-1346). So does one that an earlier page left, which has no status of its own until it is tried (THU-1363).
   */
  const statusOf = (key: string): SyncStatus => {
    const status = statuses.get(key) ?? (isTaken(key) ? 'saving' : 'synced')
    return status === 'saving' && (queued.has(key) || isTaken(key)) && isHolding() ? 'waiting' : status
  }

  let markRowsReady: () => void = () => undefined
  let markFoldersReady: () => void = () => undefined
  const rowsReady = new Promise<void>(resolve => markRowsReady = resolve)

  const rows = createCollection<Row<T>, string>({
    id: `${id} rows`,
    getKey: row => row.key,
    startSync: true,
    gcTime: Number.POSITIVE_INFINITY,
    sync: {
      rowUpdateMode: 'full',
      sync: ({ begin, write, commit, markReady }) => {
        rowHandles = { begin, write: write as Handles['write'], commit }
        markRowsReady = () => {
          markReady()
        }
        return () => {
          rowHandles = undefined
        }
      },
    },
  })

  const folders = createCollection<Folder, string>({
    id: `${id} folders`,
    getKey: folder => folder.key,
    startSync: true,
    gcTime: Number.POSITIVE_INFINITY,
    sync: {
      rowUpdateMode: 'full',
      sync: ({ begin, write, commit, markReady }) => {
        folderHandles = { begin, write: write as Handles['write'], commit }
        markFoldersReady = () => markReady()
        return () => {
          folderHandles = undefined
        }
      },
    },
  })
  // Keep both collections syncing while this object is open, whether or not a query watches them.
  const unsubscribeRows = rows.subscribeChanges(() => undefined)
  const unsubscribeFolders = folders.subscribeChanges(() => undefined)

  /** What to do once the outbox holds a change, by the key it has there. */
  const onceKept = new Map<string, () => Promise<void>>()
  /** The changes the outbox has not been asked to write yet, by where it will have them: what `close()` leaves there. */
  const unwritten = new Map<string, OfflineTransaction>()
  const tellingWhenKept = (storage: StorageAdapter | undefined): StorageAdapter | undefined => storage && {
    ...storage,
    // The executor sorts the changes by the millisecond and shows them on top of each other: those of the same one in
    // the order they are listed, which in a browser is that of their random ids (THU-1343).
    // One that cannot be read is still listed, so that a disconnect removes it with the others.
    keys: async () => {
      const keys = await storage.keys()
      const places = new Map(await Promise.all(keys.map(async (key): Promise<[string, number]> => [key, key.startsWith('tx:') ? placeOf(await storage.get(key).catch(() => null)) : 0])))
      return keys.toSorted((one, two) => places.get(one)! - places.get(two)!)
    },
    set: async (key, change) => {
      unwritten.delete(key)
      await storage.set(key, change)
      await onceKept.get(key)?.()
    },
    delete: async (key) => {
      await storage.delete(key)
      // Once the change is off the screen too.
      if (others.has(key)) {
        setTimeout(() => {
          others.delete(key)
          notify()
          toRekey.forEach(rekeySoon)
        }, 0)
      }
    },
  }

  /** The changes made on this page, by where the outbox has them. */
  const ownChanges = new Set<string>()

  /**
   * The latest change this page made or read from the outbox. The executor sends the changes in the order of their
   * times, so the next one is later than every one that waits, also when the device's clock was set back (THU-1407).
   * When none waits it starts from the clock again: another tab goes by the clock alone.
   */
  let lastCreated = 0
  /** How many changes are on their way into the outbox: the executor counts one only once it is written. */
  let arriving = 0
  const createLast = (change: OfflineTransaction) => {
    if (started && unwritten.size + arriving === 0 && executor.getPendingCount() === 0) lastCreated = 0
    lastCreated = Math.max(change.createdAt.getTime(), lastCreated + 1)
    change.createdAt = new Date(lastCreated)
    // Its first try is now. The executor would wait until the clock says again what it said when the change was made.
    change.nextAttemptAt = 0
    // Nor should it wait for one before it that failed, whose next try is now as far away as the clock went back.
    if (isSetBack()) executor.getOnlineDetector().notifyOnline()
  }
  /** How far the clock of the device is ahead of the time that passed since the page opened. */
  let ahead = Date.now() - performance.now()
  /** Whether the clock was set back since this was last asked. */
  const isSetBack = () => {
    const was = ahead
    ahead = Date.now() - performance.now()
    return ahead < was - 1000
  }
  /** The latest that the clock said when a change came on the screen, made here or read from the outbox. */
  let lastShown = 0
  const clockNow = () => lastShown = Math.max(lastShown, Date.now())
  /** TanStack DB shows the changes that wait on top of each other by their times: this one on top of every one there is. */
  const showOnTop = () => {
    const shown = getActiveTransaction()
    if (shown !== undefined) shown.createdAt = new Date(clockNow())
  }
  /** The latest time a person's change has here: what they change next is newer, whatever the clock says. */
  let lastMade = 0
  const madeNow = () => lastMade = Math.max(Date.now(), lastMade + 1)
  const noteMade = ({ made = 0 }: Times) => {
    lastMade = Math.max(lastMade, made)
  }

  /** Notes the times of the changes the outbox holds. A row shows once they are read, so what is made here comes after. */
  const noteTimes = (changes: OfflineTransaction[]) => {
    changes.forEach(({ createdAt, metadata }) => {
      const { mades = [] } = (metadata ?? {}) as { mades?: number[] }
      lastCreated = Math.max(lastCreated, createdAt.getTime())
      mades.forEach(made => noteMade({ made }))
    })
    // The executor puts them on the screen right after this.
    clockNow()
    queueMicrotask(clockNow)
  }

  /**
   * The changes the outbox holds, as this page shows them. One that an earlier page or a closed tab made can name a row
   * by the key it had before it was stored. When this page has the row by its address, it would show twice: the change
   * names it that way too. Not while its create waits as well: that one makes the row under its first key here.
   * The outbox gets the change as it is named here when a try fails, so a later page can meet it by either key: the
   * change keeps the pair of them.
   */
  const takenOver = (changes: OfflineTransaction[]): OfflineTransaction[] => {
    noteTimes(changes)
    const isUnder = (change: OfflineTransaction) => `tx:${change.id}`
    const made = new Set(changes.flatMap(change => change.mutations.filter(mutation => mutation.type === 'insert').map(mutation => String(mutation.key))))
    return inOrder(changes).map((change) => {
      if (ownChanges.has(isUnder(change)) || others.has(isUnder(change))) return change
      const addresses = new Map((change.metadata as { addresses?: [string, string][] } | undefined)?.addresses)
      const firstOf = new Map([...addresses].map(([key, address]) => [address, key]))
      const mutations = change.mutations.map((mutation) => {
        const key = String(mutation.key)
        if (mutation.type === 'insert') return mutation
        const isFirst = key.startsWith('urn:uuid:')
        const first = isFirst ? key : firstOf.get(key)
        const address = isFirst ? addresses.get(key) ?? addressOf(key) ?? aliases.get(key) : key
        if (address === undefined) return mutation
        if (first !== undefined) addresses.set(first, address)
        const here = first !== undefined && (made.has(first) || stored.has(first)) ? first : stored.keyAt(address) ?? address
        if (here === address) addressed.add(address)
        if (first !== undefined && here !== first) aliases.set(first, here)
        if (here === key) return mutation
        const named = (row: unknown) => ({ ...(row as Row<T>), key: here, resource: address })
        return { ...mutation, key: here, globalKey: mutation.globalKey.replace(key, here), modified: named(mutation.modified), original: named(mutation.original) } as typeof mutation
      })
      others.set(isUnder(change), mutations.map(mutation => String(mutation.key)))
      return { ...change, mutations, metadata: { ...change.metadata, addresses: [...addresses] } }
    })
  }

  /** Set by the live updates below; leadership can change before they are wired. */
  let leadershipChanged: (leader: boolean) => void = () => undefined
  // Which page holds the event stream is elected apart from the outbox, once for all the syncs of the app's origin
  // (`LiveStream`).
  const locks = options.leaderElection === undefined ? webLocks() : undefined
  const ownStream = locks !== undefined
  const adapter = options.outbox ?? defaultOutbox()
  // With Web Locks every tab keeps an outbox of its own. Without them one tab leads and has the outbox, and a change
  // another tab cannot send is reported as failed.
  const places = { store, outbox: adapter, locks }
  // What an earlier page left under another version of the shape, before the copy and the outbox are read.
  const found = takeOverOtherVersions(parts, places).catch(() => undefined)
  const tabOutbox = locks === undefined || adapter === undefined ? undefined : new TabOutbox(adapter, id, locks, () => loadSnapshot(), found)
  const mutate: OfflineConfig['mutationFns'][string] = async ({ transaction, idempotencyKey }) => {
    const { addresses, moved, ids, creates, removals, mades, eaches } = transaction.metadata as { creates?: Record<string, Create<T>>, mades?: number[], eaches?: [number, Record<string, number>][], addresses?: [string, string][], moved?: true, ids?: Record<string, string>, removals?: [number, Removal][] }
    addresses?.forEach(([key, address]) => firstKeys.set(key, address))
    return persist(transaction.mutations as PendingMutation[], { id: transaction.id, idempotencyKey, ...(moved === undefined ? {} : { moved }), ...(ids === undefined ? {} : { ids }), ...(creates === undefined ? {} : { creates }), ...(removals === undefined ? {} : { removals }), ...(mades === undefined ? {} : { mades }), ...(eaches === undefined ? {} : { eaches }) })
  }
  const collections: OfflineConfig['collections'] = { [`${id} rows`]: rows, [`${id} folders`]: folders }
  const outboxStorage = tellingWhenKept(tabOutbox?.storage ?? (adapter === undefined ? undefined : scoped(adapter, id)))
  const executor: OfflineExecutor = startOfflineExecutor({
    collections,
    mutationFns: { [MUTATION]: mutate },
    // The outbox is scoped to this sync, so disconnecting one persona or shape leaves the others' writes alone.
    ...withOutbox(outboxStorage),
    // One leader per sync, not one per page: TanStack's default lock name is shared by every executor of the origin, so
    // a second sync in the same page never led, and its writes ran beside each other with no outbox (THU-547).
    ...withLeader(tabOutbox ?? leadsAfter(found, options.leaderElection ?? defaultLeader(id))),
    ...(options.onlineDetector === undefined ? {} : { onlineDetector: options.onlineDetector }),
    shouldRetry: error => error instanceof RetryableError ? true : undefined,
    beforeRetry: takenOver,
    onLeadershipChange: (leader) => {
      if (!ownStream) leadershipChanged(leader)
    },
  })

  const forgetHome = () => {
    home = undefined
  }

  const collection = (): Promise<Collection<T>> => {
    home ??= binding.open(options.container)
      .catch(error => {
        home = undefined
        throw error
      })
    return home
  }

  // ---- The synced state -------------------------------------------------------------------------------------------

  const rowOf = (entry: Stored<T>): Row<T> => ({
    key: entry.key,
    resource: entry.resource,
    ...(entry.folder === undefined ? {} : { folder: entry.folder }),
    ...(entry.elsewhere ? { elsewhere: true as const } : {}),
    data: toKeys(entry.data),
    ...(entry.rest === undefined ? {} : { rest: entry.rest }),
  })

  /** A row of the collection without the fields that the collection adds to it. */
  const plainRow = (row: Row<T>): Row<T> => Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith('$'))) as unknown as Row<T>

  /** Reference values as the app sees them: the key of the row a stored address names. */
  const toKeys = (data: T): T => {
    if (references.size === 0) return data
    const out = { ...data } as Record<string, unknown>
    for (const name of references) {
      const value = out[name]
      if (typeof value === 'string') out[name] = stored.keyAt(value) ?? value
    }
    return out as T
  }

  /** Reference values as the server stores them: the address of the row a key names. */
  const toAddresses = (data: Record<string, unknown>): Record<string, unknown> => {
    if (references.size === 0) return data
    const out = { ...data }
    for (const name of references) {
      const value = out[name]
      if (typeof value === 'string') out[name] = stored.get(current(value))?.resource ?? addressOf(current(value)) ?? value
    }
    return out
  }

  const applyRows = (changes: { type: WriteKind, row: Row<T> }[]) => {
    if (changes.length === 0 || rowHandles === undefined) return
    rowHandles.begin()
    for (const change of changes) rowHandles.write({ type: change.type, value: change.row as never })
    noteHeld(heldRows, rowHandles.commit())
  }

  const applyFolders = (changes: { type: WriteKind, folder: Folder }[]) => {
    if (changes.length === 0 || folderHandles === undefined) return
    folderHandles.begin()
    for (const change of changes) folderHandles.write({ type: change.type, value: change.folder as never })
    noteHeld(heldFolders, folderHandles.commit())
  }

  /** What was applied and does not show yet. */
  const heldRows = new Set<Promise<void>>()
  const heldFolders = new Set<Promise<void>>()

  const noteHeld = (held: Set<Promise<void>>, receipt: true | Promise<void>) => {
    if (receipt === true) return
    held.add(receipt)
    const shown = () => held.delete(receipt)
    receipt.then(shown, shown)
    showHeldSoon()
  }

  /**
   * Shows what TanStack DB holds back. It does so while a write is not stored, which can take hours when that write
   * waits for its next try (THU-1221). A snapshot of all rows shows at once, with the changes made here on top. A write
   * that is being sent is almost done, so nothing is done for that one.
   */
  const showHeld = () => {
    if (closed || running > 0) return
    if (heldFolders.size > 0 && folderHandles !== undefined) {
      heldFolders.clear()
      folderHandles.begin({ snapshot: true })
      for (const folder of folderRows.values()) if (folder.container !== undefined) folderHandles.write({ type: 'insert', value: folder as never })
      void folderHandles.commit()
    }
    if (heldRows.size > 0 && rowHandles !== undefined) {
      heldRows.clear()
      rowHandles.begin({ snapshot: true })
      for (const entry of stored.values()) rowHandles.write({ type: 'insert', value: rowOf(entry) as never })
      void rowHandles.commit()
    }
  }
  const showHeldSoon = () => {
    setTimeout(showHeld, 0)
  }

  /**
   * Stored rows that look like one made here that still waits: the server may have that one already, when only its
   * answer was lost. They do not show here until the write is over, and the copy has them, since other tabs show them.
   */
  let twins: Stored<T>[] = []

  /** Every stored row this tab knows: those on screen, and those kept out of it for now. */
  const storedHere = (): Stored<T>[] => {
    const shown = new Set([...stored.values()].map(entry => entry.resource))
    return [...stored.values(), ...twins.filter(twin => !shown.has(twin.resource))]
  }

  /** Reads again once the write that kept rows out is over: they are shown, or are the row itself. */
  const showTwins = () => {
    if (twins.length > 0) setTimeout(() => void refresh().catch(() => undefined), 0)
  }

  /** Names this tab in the copies it saves, and counts its writes. */
  const tab = crypto.randomUUID()
  let wrote = 0
  /** What this tab wrote or removed: the address of the row or folder, and the number of its latest write. */
  const own = new Map<string, number>()
  /** The last numbers of each other tab that the rows here include. */
  let theirs: Numbers[] = []
  /** The last numbers of each other tab that any copy named. The server has them all, so a read that starts now includes them. */
  const named = new Map<string, [wrote: number, unfound: number]>()
  let unfound = 0
  /**
   * The rows that a read of this tab no longer found, or found new or changed (HYP-479), with a number of their own: a
   * copy that does not include it does not know of that read. They are no writes, since the server is known to have them
   * so. Counted as writes, they would make the tabs read the server again and again for as long as one of them keeps
   * saving (HYP-439).
   */
  const foundOther = new Map<string, number>()
  /** Of those, the rows that were new, with the number of the read that found them so: a later one can find them changed. */
  const foundNew = new Map<string, number>()
  /** By the address of a row, the ETags that were replaced here, by a write or a read: a copy with one has an older row. */
  const replaced = new Map<string, Set<string>>()
  const noteReplaced = (address: string, etag: string) => {
    const before = replaced.get(address) ?? new Set()
    replaced.set(address, before.add(etag))
    if (before.size > REPLACED_KEPT) before.delete(before.values().next().value!)
  }
  const noteWrite = (address: string) => {
    foundOther.delete(address)
    own.set(address, ++wrote)
  }

  /**
   * Notes the rows that a read found otherwise than they are here: gone, changed or new. One that is not in `had` came in
   * after the read began, so the read can't tell that it is gone.
   */
  const noteFound = (found: Stored<T>[], had: Set<string>) => {
    const before = new Map(storedHere().map(entry => [entry.resource, entry.etag]))
    const here = new Set(found.map(entry => entry.resource))
    for (const resource of before.keys()) {
      if (here.has(resource) || !had.has(resource)) continue
      own.delete(resource)
      foundNew.delete(resource)
      foundOther.set(resource, ++unfound)
    }
    for (const { resource, etag } of found) {
      const was = before.get(resource)
      if (was === etag) continue
      if (was !== undefined) noteReplaced(resource, was)
      // On a first load every row is new, and no copy of another tab has less.
      if (haveAll) foundOther.set(resource, ++unfound)
      else foundOther.delete(resource)
      if (haveAll && was === undefined) foundNew.set(resource, unfound)
    }
  }

  /** Puts one stored entry in place, in the merge base and in the synced rows. */
  const keep = (entry: Stored<T>) => {
    noteWrite(entry.resource)
    const before = stored.get(entry.key)
    const had = before !== undefined
    if (had && before.resource === entry.resource && before.etag !== entry.etag) noteReplaced(entry.resource, before.etag)
    stored.set(entry.key, entry)
    applyRows([{ type: had ? 'update' : 'insert', row: rowOf(entry) }])
    saveSoon()
  }

  const drop = (key: string) => {
    const entry = stored.get(key)
    if (entry === undefined) return
    takenOut.add(entry.resource)
    noteWrite(entry.resource)
    stored.delete(key)
    applyRows([{ type: 'delete', row: rowOf(entry) }])
    saveSoon()
  }

  // ---- New keys once stored (THU-802) -----------------------------------------------------------------------------

  /**
   * Keys a row or folder made here anew, by its resource or container, once its write is done. After the moment
   * TanStack DB drops the write's optimistic copy, so the row is never shown twice; and only once nothing at all is
   * queued: a queued change still names the old key on screen, and while any write is sent or waits for the network,
   * TanStack DB holds synced rows back, so the row would be asked for by a key it does not show yet (THU-1221).
   */
  const rekeySoon = (key: string) => {
    if (!toRekey.has(key)) return
    setTimeout(() => {
      if (closed || !toRekey.has(key) || queued.size > 0 || isTaken(key) || statuses.has(key)) return
      toRekey.delete(key)
      const entry = stored.get(key)
      if (entry !== undefined) rekeyRow(key, entry)
      const folder = folderRows.get(key)
      if (folder?.container !== undefined) rekeyFolder(key, folder)
    }, 0)
  }

  const rekeyRow = (from: string, entry: Stored<T>) => {
    const to = entry.resource
    if (to === from || stored.has(to)) return
    const moved: Stored<T> = { ...entry, key: to }
    stored.delete(from)
    stored.set(to, moved)
    // The row may have been here under its resource before, when only the answer to its insert was lost.
    aliases.delete(to)
    aliases.set(from, to)
    // A read under way keyed what it found by the old key: it is set aside, as after a write.
    writesDone++
    if (made.has(from)) {
      made.set(to, made.get(from)!)
      made.delete(from)
    }
    if (rebase.delete(from)) rebase.add(to)
    // Rows that point at it show its new key too.
    const pointing = references.size === 0
      ? []
      : [...stored.values()].filter(other => other !== moved && [...references].some(name => (other.data as Record<string, unknown>)[name] === to))
    applyRows([
      { type: 'delete', row: rowOf(entry) },
      { type: 'insert', row: rowOf(moved) },
      ...pointing.map(other => ({ type: 'update' as const, row: rowOf(other) })),
    ])
    notify()
    saveSoon()
  }

  const rekeyFolder = (from: string, folder: Folder) => {
    const to = folder.container!
    if (to === from || folderRows.has(to)) return
    const moved: Folder = { ...folder, key: to }
    folderRows.delete(from)
    folderRows.set(to, moved)
    aliases.set(from, to)
    writesDone++
    applyFolders([{ type: 'delete', folder }, { type: 'insert', folder: moved }])
    const inside = [...stored.values()].filter(entry => entry.folder === from).map(entry => ({ ...entry, folder: to }))
    inside.forEach(entry => stored.set(entry.key, entry))
    applyRows(inside.map(entry => ({ type: 'update' as const, row: rowOf(entry) })))
    notify()
    saveSoon()
  }

  // ---- The device copy and other tabs -----------------------------------------------------------------------------

  const channel = (options.broadcast ?? true) && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(id) : undefined
  let saving: ReturnType<typeof setTimeout> | undefined
  /** Whether this tab knows which waiting changes are its own. */
  let outboxRead = false
  const refused = new RefusedChanges<T>(store, id, webLocks(), () => {
    if (!closed) channel?.postMessage(REFUSED)
  })

  /** Whether a row or folder is stored and only waits for its new key. */
  const awaitsKey = (key: string) => toRekey.has(key) && !queued.has(key) && !isTaken(key) && !statuses.has(key)

  /** The rows, folders and aliases to save: what waits for its new key has it in the copy, for a later page or another tab. */
  const copied = (): Pick<Snapshot<T>, 'rows' | 'folders' | 'aliases' | 'writes'> => {
    const renamed = new Map<string, string>()
    for (const [key, entry] of stored) if (awaitsKey(key) && !stored.has(entry.resource)) renamed.set(key, entry.resource)
    for (const [key, folder] of folderRows) if (folder.container !== undefined && awaitsKey(key) && !folderRows.has(folder.container)) renamed.set(key, folder.container)
    const now = (key: string) => renamed.get(key) ?? key
    return {
      rows: storedHere().map(entry => ({ ...entry, key: now(entry.key), ...(entry.folder === undefined ? {} : { folder: now(entry.folder) }) })),
      folders: [...folderRows.values()].filter(folder => folder.container !== undefined).map(folder => ({ ...folder, key: now(folder.key) })),
      aliases: [...aliases, ...renamed],
      writes: [...theirs, [tab, wrote, unfound]],
    }
  }

  /** Another tab disconnected: this one keeps no copy on the device any more. */
  let left = false

  const save = async () => {
    saving = undefined
    if (closed || left) return
    const snapshot: Snapshot<T> = {
      version: SNAPSHOT_VERSION,
      ...copied(),
      ...(haveAll ? {} : { partial: true as const }),
    }
    try {
      await store.set(id, JSON.stringify(snapshot))
      channel?.postMessage('changed')
    }
    catch {
      // A full or refused store only means the next open reads the server first.
    }
  }

  const saveSoon = () => {
    saving ??= setTimeout(() => void save(), 200)
  }

  /** A copy as it is keyed here: what still waits for its new key on this screen keeps the old one until then. */
  const withKeysHere = (copy: Snapshot<T>): Snapshot<T> => {
    const waiting = new Map<string, string>()
    for (const key of toRekey) {
      const address = stored.get(key)?.resource ?? folderRows.get(key)?.container
      if (address !== undefined) waiting.set(address, key)
    }
    const aliased: [string, string][] = []
    // Another tab that made the row can still have it under its first key: here it has the one that the waiting changes name.
    for (const [key, address] of [...copy.rows.map(entry => [entry.key, entry.resource]), ...copy.folders.map(folder => [folder.key, folder.container])]) {
      if (address === undefined || !key!.startsWith('urn:uuid:') || toRekey.has(key!) || stored.has(key!) || folderRows.has(key!)) continue
      if (isTaken(key!)) toRekey.add(key!)
      else if (addressed.has(address)) {
        waiting.set(key!, address)
        aliased.push([key!, address])
      }
    }
    if (waiting.size === 0) return copy
    const here = (key: string) => waiting.get(key) ?? key
    return {
      ...copy,
      rows: copy.rows.map(entry => ({ ...entry, key: here(entry.key), ...(entry.folder === undefined ? {} : { folder: here(entry.folder) }) })),
      folders: copy.folders.map(folder => ({ ...folder, key: here(folder.key) })),
      aliases: [...(copy.aliases ?? []).filter(([from]) => !toRekey.has(from)), ...aliased],
    }
  }

  /** Brings the synced state to a snapshot: the device copy at start, or what another tab saved. */
  const adopt = (copy: Snapshot<T>) => {
    const snapshot = withKeysHere(copy)
    if (Array.isArray(snapshot.aliases)) for (const [from, to] of snapshot.aliases) aliases.set(from, to)
    const nextFolders = new Map(snapshot.folders.map(folder => [folder.key, folder]))
    applyFolders([
      ...[...folderRows.values()].filter(folder => folder.container !== undefined && !nextFolders.has(folder.key)).map(folder => ({ type: 'delete' as const, folder })),
      ...[...nextFolders.values()].map(folder => ({ type: folderRows.has(folder.key) ? 'update' as const : 'insert' as const, folder })),
    ])
    for (const folder of folderRows.values()) if (folder.container !== undefined && !nextFolders.has(folder.key)) folderRows.delete(folder.key)
    nextFolders.forEach((folder, key) => folderRows.set(key, folder))
    const waiting = notStored()
    const here = new Set([...stored.values()].map(entry => entry.resource))
    const isTwin = (entry: Stored<T>) => !here.has(entry.resource) && waiting.some(row => alike(row, entry.data))
    twins = snapshot.rows.filter(isTwin)
    const next = new Map(snapshot.rows.filter(entry => !isTwin(entry)).map(entry => [entry.key, entry]))
    const gone = [...stored.values()].filter(entry => !next.has(entry.key))
    const changed = [...next.values()].filter(entry => JSON.stringify(stored.get(entry.key)) !== JSON.stringify(entry))
    const types = new Map(changed.map(entry => [entry.key, stored.has(entry.key) ? 'update' as const : 'insert' as const]))
    gone.forEach(entry => stored.delete(entry.key))
    changed.forEach(entry => stored.set(entry.key, entry))
    applyRows([
      ...gone.map(entry => ({ type: 'delete' as const, row: rowOf(entry) })),
      ...changed.map(entry => ({ type: types.get(entry.key)!, row: rowOf(entry) })),
    ])
    showHeld()
  }

  /** The read that settles what two tabs wrote at once, while it waits, and how long the next one waits. */
  let settling: ReturnType<typeof setTimeout> | undefined
  let settleNext = 0
  const settleSoon = () => {
    if (settling !== undefined) return
    settling = setTimeout(() => {
      const readAgain = () => {
        settling = undefined
        if (!closed) void startRead().catch(() => undefined)
      }
      // A read that is under way may have begun too early to tell.
      if (reading === undefined) readAgain()
      else void reading.then(readAgain, readAgain)
    }, settleNext)
    settleNext = waitLonger(settleNext)
  }

  const etagsIn = (entries: Iterable<Stored<T>>) => new Map([...entries].map(entry => [entry.resource, entry.etag]))

  /** The rows of which it was not plain whether a copy or the read here is the newer one. */
  const doubted = new Set<string>()
  let doubting: ReturnType<typeof setTimeout> | undefined
  let doubtNext = 0
  const readDoubted = () => {
    doubting = undefined
    doubtNext = waitLonger(doubtNext)
    doubted.forEach(address => heardChanges.add(address))
    doubted.clear()
    readSoon()
  }

  /**
   * Which of `addresses`, that a read of this tab found otherwise, a copy has as they were before. `included` is the
   * last number of such a read that the copy knows. A row it lacks was removed since, unless the read that found it new
   * has a later number. Two cases are not plain, so such a row is read once more when these copies stop coming. A row
   * that is new for the copy stays: mostly the other tab does not know it yet, but it can also be removed there. A row that the copy has in a way not seen here is taken over: mostly it was written since, but
   * the read here can also have come after that write.
   */
  const olderIn = (copy: Snapshot<T>, addresses: string[], included: number): string[] => {
    if (addresses.length === 0) {
      doubtNext = 0
      return []
    }
    const there = etagsIn(copy.rows)
    const here = etagsIn(storedHere())
    return addresses.filter((address) => {
      const etag = there.get(address)
      if (!here.has(address)) return true
      if (etag === undefined ? (foundNew.get(address) ?? 0) <= included : etag === here.get(address)) return false
      if (etag !== undefined && replaced.get(address)?.has(etag)) return true
      doubted.add(address)
      clearTimeout(doubting)
      doubting = setTimeout(readDoubted, waitLonger(doubtNext))
      return etag === undefined
    })
  }

  /**
   * Whether a copy has each row at `addresses`, which this tab wrote, as it was before that write, and leaves out
   * nothing of a third tab that is known here. Then those rows are the newer ones here, and all others there.
   */
  const isFromBefore = (copy: Snapshot<T>, addresses: string[], others: Numbers[]): boolean => {
    const there = etagsIn(copy.rows)
    const here = etagsIn(stored.values())
    const numbers = new Map(others.map(([name, number]) => [name, number]))
    return theirs.every(([name, number]) => (numbers.get(name) ?? 0) >= number)
      && addresses.every(address => here.has(address) && replaced.get(address)?.has(there.get(address) ?? ''))
  }

  /**
   * A copy of another tab with what this tab wrote and the copy does not include yet: it was saved before the other tab
   * knew. A copy that does include the write is the newer one, so a row it lacks was removed there (THU-1222).
   * Nothing when neither copy is the newer one: it is not taken over, and the server is read instead.
   */
  const withOwnWrites = (copy: Snapshot<T>): Snapshot<T> | undefined => {
    const writes = Array.isArray(copy.writes) ? copy.writes : []
    const [, included = 0, includedUnfound = 0] = writes.find(([name]) => name === tab) ?? []
    const others = writes.filter(([name]) => name !== tab)
    for (const [name, number, unfoundThere = 0] of others) {
      const [last, lastUnfound] = named.get(name) ?? [0, 0]
      named.delete(name)
      named.set(name, [Math.max(number, last), Math.max(unfoundThere, lastUnfound)])
    }
    const after = (numbered: Map<string, number>, last: number) => [...numbered].filter(([, number]) => number > last).map(([address]) => address)
    const written = after(own, included)
    const missing = new Set([...written, ...olderIn(copy, after(foundOther, includedUnfound), includedUnfound)])
    const knew = new Map(theirs.map(([name, number]) => [name, number]))
    if (written.length > 0 && others.some(([name, number]) => number > (knew.get(name) ?? 0))) {
      // Both tabs wrote without knowing of the other: only the server knows all of it. Until it is read, the copy is
      // taken over when it is plain which of the two has each row that was written here as it was last.
      settleSoon()
      if (!isFromBefore(copy, written, others)) return undefined
    }
    if (written.length === 0) settleNext = 0
    theirs = others.slice(-TABS_NAMED)
    if (missing.size === 0) return copy
    // The other tabs, and the next page, get them too.
    saveSoon()
    return {
      ...copy,
      rows: [...copy.rows.filter(entry => !missing.has(entry.resource)), ...storedHere().filter(entry => missing.has(entry.resource))],
      folders: [
        ...copy.folders.filter(folder => !missing.has(folder.container!)),
        ...[...folderRows.values()].filter(folder => folder.container !== undefined && missing.has(folder.container)),
      ],
    }
  }

  /** Shows the device copy and answers whether it is a whole one. A partial one is taken only when `orPartial`. */
  const loadSnapshot = async (orPartial = false): Promise<boolean> => {
    let text: string | null
    try {
      text = await store.get(id)
    }
    catch {
      return false
    }
    if (!text) return false
    try {
      const snapshot = JSON.parse(text) as Snapshot<T>
      if (snapshot.version !== SNAPSHOT_VERSION || !Array.isArray(snapshot.rows) || !Array.isArray(snapshot.folders)) return false
      // The new keys hold also when the copy itself is not taken: a change taken over may name a row by its first key.
      if (Array.isArray(snapshot.aliases)) for (const [from, to] of snapshot.aliases) if (!stored.has(from)) aliases.set(from, to)
      if (snapshot.partial && !orPartial) return false
      const taken = withOwnWrites(snapshot)
      if (taken === undefined) return false
      adopt(taken)
      haveAll ||= !snapshot.partial
      return !snapshot.partial
    }
    catch {
      return false
    }
  }

  /** Another tab disconnected and removed what this sync kept on the device: this one keeps nothing there again. */
  const letGo = async () => {
    left = true
    // What another version left may be on its way here.
    await found
    await tabOutbox?.letGo().catch(() => undefined)
    // A copy that was being saved when the other tab removed it.
    await Promise.all([store.delete(id), refused.stop()]).catch(() => undefined)
  }

  channel?.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.data === DISCONNECTED) {
      void letGo()
      return
    }
    if (event.data === REFUSED) {
      // Before that, whose outbox a change is in cannot be told, and the list is read then anyway.
      if (outboxRead) void loadRefused().catch(() => undefined)
      return
    }
    // Another tab wrote or read: take its copy instead of asking the server again.
    if (running === 0) void loadSnapshot()
  })

  // ---- Reading the server -----------------------------------------------------------------------------------------

  /** How Hypersona answers a search naming a kind the grant does not give to read. */
  const notGiven = (error: unknown) => error instanceof LwsError && (error.status === 404 || error.status === 403)

  /** The kinds the grant gave on the last search that had to read them one by one; searched together from then on. */
  let given: string[] | undefined

  /** Every document of the kind. With `onPage`, the search brings the documents themselves along. */
  const search = async (endpoint: string, onPage?: (page: DocumentsPage) => void): Promise<Member[]> => {
    const { lws } = client
    const asked = given ?? shapes
    const ask = async (kinds: string[]): Promise<Member[]> => onPage === undefined
      ? (await lws.search(endpoint, { [CONFORMS_TO]: [kinds] })).flatMap(page => page.items)
      : lws.searchDocuments(endpoint, { [CONFORMS_TO]: [kinds] }, { onPage, order, signal: closing.signal })
    try {
      return await ask(asked)
    }
    catch (error) {
      if (asked.length === 1 && given !== undefined && notGiven(error)) given = undefined
      if (asked.length === 1 || !notGiven(error)) throw error
      // Hypersona answers not found when the grant does not give every kind named. A connection made before the app
      // asked for a newer version gives the earlier ones only, and one made later may not give the earlier ones: read
      // each kind on its own and keep what the grant gives. Only when it gives none does the read fail.
      // One search per kind, once: the kinds that answer are remembered and searched together on the next read.
      const each = await Promise.allSettled(shapes.map(shape => ask([shape])))
      const found = new Map<string, Member>()
      const answered: string[] = []
      each.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          answered.push(shapes[index]!)
          for (const member of result.value) found.set(member.id, member)
        }
        else if (!notGiven(result.reason)) throw result.reason
      })
      if (answered.length === 0) throw error
      given = answered
      return [...found.values()]
    }
  }

  // The home and the app's folders from before homes, read as one (THU-759): their documents, and their folders.
  const readAll = async (containers: string[]): Promise<Awaited<ReturnType<Client['contents']>>> => {
    const all = await inParallel(containers, container => client.contents(container))
    return { containers: all.flatMap(one => one.containers), members: all.flatMap(one => one.members) }
  }

  /**
   * Shows the rows of a first load while the rest is still read: a kind of thousands of documents takes a minute, one
   * request each (THU-1209). The first after a moment, then in ever larger groups, since an app draws again for each.
   * It only adds rows, and waits while a write runs: a row that write makes is not shown twice.
   */
  const arrivals = (titled: TitledContainer[]) => {
    let held: Stored<T>[] = []
    let wait = SHOW_FIRST
    let shown = Date.now()
    let savedAt = shown
    let ended = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const showSoon = () => {
      timer ??= setTimeout(() => {
        timer = undefined
        show()
        if (held.length > 0 && !ended) showSoon()
      }, Math.max(shown + wait - Date.now(), 50))
    }
    const show = () => {
      // Another tab may have read the whole kind meanwhile: its copy, taken over here, is the newer one.
      if (closed || disconnecting || haveAll) held = []
      if (running > 0 || held.length === 0) return
      const known = new Set([...folderRows.values()].map(folder => folder.container))
      const newFolders = titled.filter(folder => !known.has(folder.container))
        .map((folder): Folder => ({ key: folder.container, container: folder.container, title: folder.title! }))
      newFolders.forEach(folder => folderRows.set(folder.key, folder))
      applyFolders(newFolders.map(folder => ({ type: 'insert', folder })))
      const added: Stored<T>[] = []
      const here = new Set([...takenOut, ...[...stored.values()].map(entry => entry.resource)])
      for (const entry of held) {
        if (here.has(entry.resource)) continue
        // Two resources with one @id keep apart by their address. The read's own entry gets the key too.
        if (stored.has(entry.key)) entry.key = entry.resource
        stored.set(entry.key, entry)
        added.push(entry)
      }
      held = []
      applyRows([...added.map(entry => ({ type: 'insert' as const, row: rowOf(entry) })), ...pointingAt(added)])
      shown = Date.now()
      wait = Math.min(wait * 2, SHOW_NEXT)
      if (shown - savedAt < SAVE_PARTIAL) return
      savedAt = shown
      saveSoon()
    }
    return {
      add: (entry: Stored<T>) => {
        if (ended) return
        held.push(entry)
        showSoon()
      },
      /** The read is over, done or failed: shows what is left, and nothing after, since a later read knows better. */
      end: () => {
        ended = true
        clearTimeout(timer)
        show()
      },
    }
  }

  /** Waits until no write is being sent. One that waits for the network is not. */
  const written = async (): Promise<void> => {
    if (running === 0 || closed) return
    await lastWrite
    return written()
  }

  /**
   * Reads again once the writes under way are done. A read that ends while one is being sent is set aside, so reading
   * at once would ask the server for everything over and over for as long as that write takes. One write after another
   * sets the next reads aside too, so each that only settles two tabs waits longer than the one before. One that was
   * asked for does not: it shows what someone else changed.
   */
  const readAfterWrites = (): void => {
    if (readsAfter && (afterTimer === undefined || !owed)) return
    clearTimeout(afterTimer)
    afterTimer = undefined
    readsAfter = true
    void written().then(() => {
      if (closed) return
      const wait = haveAll && !owed ? afterNext : 0
      if (!owed) afterNext = waitLonger(wait)
      // Not before the read that asked for this one has ended: until then, a new one is that same one.
      afterTimer = setTimeout(() => {
        readsAfter = false
        afterTimer = undefined
        void startRead().catch(() => undefined)
      }, wait)
    })
  }

  /** Rows shown before `added` whose references name one of them, to show its key where they had its address. */
  const pointingAt = (added: Stored<T>[]): { type: 'update', row: Row<T> }[] => {
    const rekeyed = new Set(added.filter(entry => entry.key !== entry.resource).map(entry => entry.resource))
    if (references.size === 0 || rekeyed.size === 0) return []
    const own = new Set(added)
    return [...stored.values()]
      .filter(entry => !own.has(entry) && [...references].some(name => rekeyed.has((entry.data as Record<string, unknown>)[name] as string)))
      .map(entry => ({ type: 'update', row: rowOf(entry) }))
  }

  /** The rows made here that wait for a new try. The server may have one already, when only its answer was lost. */
  const notStored = (): Row<T>[] =>
    [...statuses].flatMap(([key, status]) => status === 'waiting' && key.startsWith('urn:uuid:') && !stored.has(key) ? rows.get(key) ?? [] : [])

  const alike = (row: Row<T>, data: T): boolean =>
    Object.keys(changedFrom(row.data as Record<string, unknown>, toKeys(data) as Record<string, unknown>)).length === 0

  type Reading = Entity<T> | 'unchanged' | 'gone' | 'unreadable'

  /** What a document is, or what stopped its reading: `gone` when it left or is not of this shape, `unreadable` for now. */
  const readable = async (entity: Promise<Entity<T> | 'unchanged'>): Promise<Reading> => {
    try {
      return await entity
    }
    catch (error) {
      if (error instanceof ShapeMismatchError && error.code === 'unreadable') return 'unreadable'
      if (error instanceof ShapeMismatchError || (error instanceof LwsError && error.status === 404)) return 'gone'
      throw error
    }
  }

  /** Whether a read of this page got the documents with the search. After that only what is missing is read, one by one. */
  let brought = false

  /**
   * The documents that come along with the search of a first load, so that they need no request each (THU-1209). They
   * show at once, unless the app keeps folders: a row's folder is known once those are listed.
   */
  const comingAlong = (home: Collection<T>, arriving: ReturnType<typeof arrivals> | undefined) => {
    const readings = new Map<string, Promise<Reading>>()
    /** The rows that were given to be shown, which keep the key they get there. */
    const entries = new Map<string, Stored<T>>()
    // A document can still need a request, as a file does for its metadata: over all pages no more at once than elsewhere.
    const turns = new Turns(PARALLEL)
    const stopped = new AbortController()
    const inTurn = (entity: () => Promise<Entity<T> | 'unchanged'>): Promise<Reading> => readable(turns.run(0, () => {
      stopped.signal.throwIfAborted()
      closing.signal.throwIfAborted()
      return entity()
    }))
    const take = async (member: Member, fetched: Fetched) => {
      const reading = inTurn(() => home.readFetched(member.id, fetched))
      readings.set(member.id, reading)
      const entity = await reading
      if (arriving === undefined || typeof entity === 'string') return
      if (stored.keyAt(member.id) !== undefined || notStored().some(row => alike(row, entity.data))) return
      const entry: Stored<T> = { key: entity.id, resource: member.id, id: entity.id, etag: entity.etag, modified: member.modified, folder: undefined, elsewhere: undefined, data: entity.data, rest: entity.rest }
      entries.set(member.id, entry)
      arriving.add(entry)
    }
    const onPage = ({ items, documents }: DocumentsPage) => {
      for (const member of items) {
        const fetched = documents.get(member.id)
        // What stops a reading for good stops the read, which waits for it too.
        if (fetched !== undefined) take(member, fetched).catch(() => undefined)
      }
    }
    return { readings, entries, onPage, inTurn, stop: () => stopped.abort() }
  }

  const read = async (lookAgain = true): Promise<void> => {
    const writes = writesDone
    takenOut = new Set()
    const had = new Set(storedHere().map(entry => entry.resource))
    const included = [...named].slice(-TABS_NAMED).map(([name, numbers]): Numbers => [name, ...numbers])
    const home = await collection()
    const { lws } = client
    let contents: Awaited<ReturnType<Client['contents']>>
    let found: Member[]
    const early = haveAll || options.folders ? undefined : arrivals([])
    const along = comingAlong(home, early)
    const onPage = haveAll || brought ? undefined : along.onPage
    try {
      [contents, found] = await Promise.all([
        options.anywhere ? Promise.resolve({ containers: [], members: [] }) : readAll([home.container, ...home.also]),
        home.search === undefined ? Promise.resolve([] as Member[]) : search(home.search, onPage),
      ])
    }
    catch (error) {
      early?.end()
      along.stop()
      // A remembered home that is gone: forget it and look it up once more.
      if (!lookAgain || options.remember === undefined || !(error instanceof LwsError) || error.status !== 404) throw error
      home.forget()
      forgetHome()
      return read(false)
    }
    const titled: TitledContainer[] = options.folders ? contents.containers.filter(container => container.title !== undefined) : []
    const listed = await inParallel(titled, async folder => ({ folder, pages: await lws.list(folder.container) }))
    const place = new Map<string, string | undefined>()
    const modified = new Map<string, string>()
    const members = [
      ...contents.members.map(member => ({ member, folder: undefined as string | undefined })),
      ...listed.flatMap(({ folder, pages }) => pages.flatMap(page => page.items).map(member => ({ member, folder: folder.container }))),
    ]
    for (const { member, folder } of members.filter(({ member }) => !member.type.includes('Container'))) {
      place.set(member.id, folder)
      modified.set(member.id, member.modified)
    }
    found.forEach(member => modified.set(member.id, member.modified))

    const byResource = new Map([...stored.values()].map(entry => [entry.resource, entry]))
    const folderKey = (container: string | undefined): string | undefined => {
      if (container === undefined) return undefined
      return [...folderRows.values()].find(folder => folder.container === container)?.key ?? container
    }
    /** The member as it came with the search, or read again. */
    const readMember = async (resource: string, known: Stored<T> | undefined): Promise<Reading> => along.readings.get(resource)
      ?? along.inTurn(() => known === undefined || known.other ? home.read(resource) : home.readIfChanged(resource, known.etag))
    const elsewhereOf = (resource: string): Pick<Stored<T>, 'elsewhere'> => !options.anywhere && !place.has(resource) ? { elsewhere: true } : { elsewhere: undefined }
    const unsent = notStored()
    const arriving = haveAll ? undefined : early ?? arrivals(titled)
    // On a first load the newest come first: they are shown as they arrive, and are what a person looks for.
    const order = arriving === undefined ? [...modified] : [...modified].sort(([, a], [, b]) => (Date.parse(b) || 0) - (Date.parse(a) || 0))
    const fetched = await inParallel(order, async ([resource, stamp]): Promise<Stored<T> | undefined> => {
      const known = byResource.get(resource)
      const folder = folderKey(place.get(resource))
      const elsewhere = elsewhereOf(resource)
      const asItWas = (entry: Stored<T>): Stored<T> => ({ ...entry, ...(folder === undefined ? { folder: undefined } : { folder }), ...elsewhere })
      if (!binding.checkEach && known !== undefined && stamp !== '' && known.modified === stamp) return asItWas(known)
      const entity = await readMember(resource, known)
      // Not readable now: the row stays as it was, so a passing failure removes nothing; a new one waits.
      if (entity === 'unreadable') return known === undefined ? undefined : asItWas(known)
      if (entity === 'gone') return undefined
      const shown = along.entries.get(resource)
      if (shown !== undefined) return shown
      if (entity === 'unchanged') return { ...known!, modified: stamp, folder, ...elsewhere }
      const entry: Stored<T> = { key: known?.key ?? entity.id, resource, id: entity.id, etag: entity.etag, modified: stamp, folder, ...elsewhere, data: entity.data, rest: entity.rest }
      if (known === undefined && !unsent.some(row => alike(row, entity.data))) arriving?.add(entry)
      return entry
    }).catch((error: unknown) => {
      arriving?.end()
      throw error
    })
    // On a first load what is left is shown once the write under way is done, not dropped and read again.
    brought = true
    if (arriving !== undefined) await written()
    if (writes !== writesDone || running > 0) {
      // A write landed while this read ran, so the read may predate it. The next read shows what is stored. Rows of a
      // first load that no write can have touched yet stay, so the next read does not start over.
      arriving?.end()
      readAfterWrites()
      return
    }
    // What is left goes in the same way, so that every row keeps the key it was first shown with.
    arriving?.end()
    // Two resources with one @id keep apart by their address.
    const seen = new Set<string>()
    const next: Stored<T>[] = []
    for (const entry of fetched) {
      if (entry === undefined) continue
      const key = seen.has(entry.key) ? entry.resource : entry.key
      seen.add(key)
      // One that came with the search was shown before the folder was listed.
      next.push({ ...entry, key, ...elsewhereOf(entry.resource) })
    }
    // A copy saved before this read, by this tab or another, still has them, and would show them again (HYP-439).
    noteFound(next, had)
    const nextFolders: Folder[] = titled.map(folder => {
      const known = [...folderRows.values()].find(row => row.container === folder.container)
      return { key: known?.key ?? folder.container, container: folder.container, title: folder.title! }
    })
    adopt({ version: SNAPSHOT_VERSION, rows: next, folders: nextFolders })
    haveAll = true
    // Made here and stored, and never keyed anew: the page closed before that, and the copy still had the first key.
    for (const entry of stored.values()) {
      if (entry.key.startsWith('urn:uuid:') && entry.key !== nodeOf(entry)) toRekey.add(entry.key)
    }
    toRekey.forEach(rekeySoon)
    // A copy taken over while it ran may include writes this read came too early for.
    theirs = included
    fresh = true
    owed = false
    afterNext = 0
    endGoneRemovals(new Set(modified.keys()))
    if (again.size > 0) queueMicrotask(retryAgain)
    saveSoon()
  }

  const startRead = async (): Promise<void> => {
    if (closed) return
    reading ??= read()
      .catch((error: unknown) => {
        // Nobody waits for what stopped because the sync closed.
        if (closed) return
        if (error instanceof LwsError && error.status === 401) authRequired()
        throw error
      })
      .finally(() => reading = undefined)
    return reading
  }

  /** Reads everything because the app, a live event or the page asks for it, not to settle two tabs. */
  const refresh = (): Promise<void> => {
    owed = true
    return startRead()
  }

  // ---- Writing ----------------------------------------------------------------------------------------------------

  /** A change that is being sent. */
  interface Change extends Times {
    /** Its id in the outbox. */
    id: string
    idempotencyKey: string
    /** Set for one that another version of the binding made. */
    moved?: true
    /** The idempotency keys of its new rows and folders, by key, where they do not follow from their places in it. */
    ids?: Record<string, string>
    /** How its new rows and folders were sent before, by key, for one that is made again. */
    creates?: Record<string, Create<T>>
    /** For one new row or folder: how it is sent. */
    create?: Create<T>
    /** What the person saw of the rows it removes, by the place of each removal in it. */
    removals?: [number, Removal][]
    /** In a whole transaction: when the person made each of its changes, and those times of properties, by its place. */
    mades?: number[]
    eaches?: [number, Record<string, number>][]
    /** The changes after it in the same batch, which are not sent when it is refused. */
    after?: NotSent[]
  }

  interface NotSent extends Times {
    mutation: PendingMutation
    /** Its own idempotency key. */
    id: string
    /** For a new row or folder. */
    create?: Create<T>
  }

  /** What was sent, to record it when it is refused. */
  interface Sent {
    /** What the app sees of it. */
    write: FailedWrite<T>
    redo: Redo<T>
    change: Change
  }

  const classify = (error: unknown, { write, redo, change }: Sent): never => {
    const keys = [write.key]
    if (error instanceof LwsError) {
      const status = error.status
      if (status === 401) {
        authRequired()
        setStatus(keys, 'waiting')
        throw new RetryableError('The connection to Hypersona has ended', status)
      }
      // 409 on a create is the server still working on the same Idempotency-Key; any other 409 is a real conflict.
      const inFlight = status === 409 && write.kind === 'insert'
      if (status === 408 || inFlight || status === 425 || status === 429 || (status >= 500 && !FINAL_5XX.has(status))) {
        setStatus(keys, 'waiting')
        throw new RetryableError(error.message, status)
      }
      refuse({ ...write, status, ...(error.problem.detail === undefined ? {} : { detail: error.problem.detail }),
        ...(error.code === undefined ? {} : { code: error.code }) }, [redo], change)
      throw new NonRetriableError(error.message)
    }
    if (error instanceof ClientViolationError || error instanceof ShapeMismatchError || error instanceof RangeError) {
      refuse({ ...write, detail: error.message }, [redo], change)
      throw new NonRetriableError(error.message)
    }
    // A network failure: fetch rejects with a TypeError, and other errors are treated alike.
    setStatus(keys, 'waiting')
    throw new RetryableError(error instanceof Error ? error.message : String(error))
  }

  // ---- What was refused -------------------------------------------------------------------------------------------

  const addressesOf = (keys: string[]): [string, string][] => keys.flatMap((key) => {
    const address = stored.get(key)?.resource
    return address === undefined || address === key ? [] : [[key, address]]
  })

  /**
   * What an entry keeps of the changes that were not sent, because one before them in the batch was refused. A change to
   * a new row that is not stored either goes into the insert that an entry has of it.
   */
  const laterOf = (after: NotSent[]): Later<T>[] => after.filter(({ mutation, ...times }) => !intoInsert(mutation, times)).map(({ mutation, id, create, ...times }) => {
    const redo = redoOf(mutation, create)
    const when = timesOf(times)
    if (redo.type !== 'update' && redo.type !== 'delete') return { redo, id, ...when }
    const { data, rest } = mutation.original as Row<T>
    const seen = toAddresses(data as Record<string, unknown>)
    const names = redo.type === 'delete' ? undefined : [...Object.keys(redo.patch.set), ...redo.patch.unset]
    const before = beforeRefused(redo.key, data as Record<string, unknown>, names).map(toPatch)
    return { redo, id, ...when, ...(redo.type === 'delete' ? {} : { row: plainRow(mutation.modified as unknown as Row<T>) }), seen: {
      data: names === undefined ? seen : Object.fromEntries(names.map(name => [name, seen[name]])),
      ...(names === undefined && rest !== undefined ? { rest } : {}),
      ...(before.length === 0 ? {} : { before }),
    } }
  })

  /**
   * What properties of a row were before each earlier change of this device that was refused, or not sent after a refused
   * one. The person can try such a change again later than this one, or drop it, and nobody else changed the row then
   * (THU-1348).
   */
  const beforeRefused = (key: string, row: Record<string, unknown>, names?: string[]): Record<string, unknown>[] => {
    const steps: Record<string, unknown>[] = []
    let shown = row
    for (const { wanted, base } of refusedUnder(current(key))) {
      const undone = Object.keys(wanted).filter(name => (names?.includes(name) ?? true) && same(shown[name], wanted[name]))
      if (undone.length === 0) continue
      const step = Object.fromEntries(undone.map(name => [name, base[name]]))
      steps.push(toAddresses(step))
      shown = { ...shown, ...step }
    }
    return steps
  }

  /** What waits for the person in a row, a refused change or a question, as far as it is known property by property. */
  const openOf = (key: string): { times: Times, names: string[] | undefined } | undefined => {
    const failed = failures.get(key)?.kept
    const asked = conflicts.get(key)
    if (failed === undefined && asked === undefined) return undefined
    const refusal = updateIn(failed)
    const names = [...refusal === undefined ? [] : Object.keys(fromPatch(refusal.patch)), ...asked?.kind === 'update' ? Object.keys(asked.mine) : []]
    return { times: timesOf(failed ?? asked!), names: names.length === 0 ? undefined : names }
  }

  /** Whether a change was made before another. One of an earlier SDK does not tell. */
  const isBefore = (one?: number, other?: number): boolean => one !== undefined && other !== undefined && one < other

  /** Of what the row still waits for the person to decide, the properties that are newer than those of this change. */
  const newerOpen = (key: string, names: string[], times: Times): string[] => {
    const open = openOf(key)
    return names.filter(name => open?.names?.includes(name) && isBefore(timeOf(times, name), timeOf(open.times, name)))
  }

  /** The times of a question about these properties of a change and those that waited for the person already. */
  const joinedWith = (key: string, names: string[], times: Times): Times => {
    const open = openOf(key)
    return joinedTimes([[names, times], ...(open === undefined ? [] : [[(open.names ?? []).filter(name => !names.includes(name)), open.times] as [string[], Times]])])
  }

  /**
   * What is still to make of the changes that were not sent. A newer change of such a row can have been refused too, or
   * wait for the person: the row does not show it. What that one sets is for it to decide, the rest is still made
   * (THU-1369).
   */
  const stillToMake = (later: Later<T>[]): Later<T>[] => later.flatMap((one) => {
    const { redo } = one
    if (redo.type === 'insert') return [sinceMade(one)]
    if (redo.type === 'folder') return [one]
    const open = openOf(current(redo.key))
    if (open === undefined) return [one]
    if (redo.type === 'delete' || open.names === undefined) return isBefore(open.times.made, one.made) ? [one] : []
    const newer = Object.keys(fromPatch(redo.patch)).filter(name => open.names!.includes(name) && !isBefore(timeOf(open.times, name), timeOf(one, name)))
    const patch = lessOf(redo.patch, newer)
    return Object.keys(fromPatch(patch)).length === 0 ? [] : [{ ...one, redo: { ...redo, patch } }]
  })

  /** A new row that was not sent, and that another tab stored since: what is left of it is what was changed on it. */
  const sinceMade = (one: Later<T>): Later<T> => {
    const redo = asChange(one.redo, one.first)
    if (redo === one.redo || redo.type !== 'update') return one
    return { ...one, redo, seen: { data: toAddresses(fromPatch(redo.base!)) } }
  }

  /** Whether the row is still as it was when a change that was not sent was made on it. */
  const isAsSeen = ({ redo, seen }: Later<T>): boolean => {
    if (redo.type !== 'update' && redo.type !== 'delete') return true
    const key = current(redo.key)
    const row = rows.get(key) as Row<T> | undefined
    if (row === undefined || seen === undefined) return false
    if (redo.type === 'delete') return changedSince(seen, row).length === 0 && same(seen.rest, row.rest)
    return changedSince(seen, row, [...Object.keys(redo.patch.set), ...redo.patch.unset]).length === 0
  }

  /** Which of these properties, or of all, are not as they were when a change that was not sent was made. */
  const changedSince = (seen: NonNullable<Later<T>['seen']>, row: Row<T>, names?: string[]): string[] => {
    const now = toAddresses(row.data as Record<string, unknown>)
    const earlier = (seen.before ?? []).map(fromPatch)
    return (names ?? Object.keys(changedFrom(seen.data, now)))
      .filter(name => !same(seen.data[name], now[name]) && !earlier.some(values => name in values && same(values[name], now[name])))
  }

  /**
   * Of a change that was not sent, what is made again and what the person is asked: as for any other change, only what
   * someone else changed too is a question (THU-1408). Nothing is left to do for
   * what is `agreed`: they chose the same, or `onConflict` chose theirs.
   */
  const splitChange = (one: Later<T>): { make?: Later<T> | undefined, ask?: Later<T> | undefined, agreed?: Later<T> | undefined } => {
    if (isAsSeen(one)) return { make: one }
    const { redo, seen } = one
    const row = redo.type === 'update' ? rows.get(current(redo.key)) as Row<T> | undefined : undefined
    if (redo.type !== 'update' || row === undefined || seen === undefined) return { ask: one }
    const wanted = fromPatch(redo.patch)
    const names = changedSince(seen, row, Object.keys(wanted))
    const base = toKeys(seen.data as T) as Record<string, unknown>
    const theirs = row.data as Record<string, unknown>
    // As when a change is stored: the app answers, else the person.
    const answers = new Map(names.filter(name => !same(asRead(wanted[name]), asRead(theirs[name]))).map(name => [name,
      options.onConflict?.({ key: row.key, property: name as keyof T & string, base: base[name], mine: wanted[name], theirs: theirs[name] }) ?? 'ask']))
    const part = (some: string[]): Later<T> | undefined => some.length === 0
      ? undefined
      : { ...one, redo: { ...redo, patch: lessOf(redo.patch, Object.keys(wanted).filter(name => !some.includes(name))) } }
    return {
      make: part(Object.keys(wanted).filter(name => !names.includes(name) || answers.get(name) === 'mine')),
      ask: part(names.filter(name => answers.get(name) === 'ask')),
      agreed: part(names.filter(name => (answers.get(name) ?? 'theirs') === 'theirs')),
    }
  }

  /**
   * The row as a change that was not sent wanted it. The row can be gone by now, so without what the change kept of it
   * nothing would say what the person wanted (HYP-439).
   */
  const wantedIn = (redo: Extract<Redo<T>, { type: 'update' | 'delete' }>, made?: Row<T>): Pick<FailedWrite<T>, 'wanted'> => {
    const key = current(redo.key), row = rows.get(key) as Row<T> | undefined ?? made
    return redo.type === 'delete' || row === undefined ? {} : { wanted: { ...plainRow(row), key, data: toKeys(withValues(row.data, fromPatch(redo.patch))) } }
  }

  /** A failure as the app sees it. */
  const shownFailure = (key: string, { failure, kept }: { failure: FailedWrite<T>, kept: Kept<T> }): FailedWrite<T> => {
    const notSent = kept.later?.map(({ redo, row: made }) => {
      if (redo.type === 'insert') return { key: redo.row.key, kind: redo.type, wanted: redo.row }
      if (redo.type === 'folder') return { key: redo.folder.key, kind: 'insert' as const, wantedFolder: redo.folder }
      return { key: current(redo.key), kind: redo.type, ...wantedIn(redo, made) }
    })
    return { ...failure, key, ...(notSent === undefined || notSent.length === 0 ? {} : { notSent }) }
  }

  const mutationsOf = (after: NotSent[] = []) => after.map(({ mutation }) => mutation)

  /** The versions of the rows these removals are about, to tell after a reload whether one changed since. */
  const etagsOf = (redo: Redo<T>[]): Pick<Kept<T>, 'etags'> => {
    const etags = redo.flatMap((one) => {
      const etag = one.type === 'delete' ? stored.get(current(one.key))?.etag : undefined
      return one.type === 'delete' && etag !== undefined ? [[one.key, etag] as const] : []
    })
    return etags.length === 0 ? {} : { etags: Object.fromEntries(etags) }
  }

  /**
   * Keeps the address of a row or folder that was just stored with the refused changes that name it by the key it had
   * before. The page can close before the device copy has it, and the next one would not find it (THU-1372).
   */
  const keepInRefused = async (key: string, address: string): Promise<void> => {
    const names = ({ redo, later = [], addresses }: Kept<T>) => namedAgain([...redo, ...later.map(one => one.redo)]).includes(key) && !addresses.some(([known]) => known === key)
    const here = [...[...failures.values()].map(({ kept }) => kept), ...[...hidden.values()].flat().flatMap(({ failed }) => (failed === undefined ? [] : [failed.kept]))]
    const entries = new Set(here.filter(names))
    if (entries.size === 0) return
    entries.forEach((kept) => {
      kept.addresses = [...kept.addresses, [key, address]]
      refused.change(kept.id, entry => (names(entry) ? { ...entry, addresses: [...entry.addresses, [key, address]] } : entry))
    })
    await refused.settled()
  }

  /** Marks writes as failed and keeps them on the device, with what `retry` sends for them together. */
  const record = (writes: FailedWrite<T>[], redo: Redo<T>[], change?: Change, later = laterOf(change?.after ?? []), times = timesOf(change ?? {}), told?: Patch) => {
    const keys = writes.map(write => write.key)
    const replaced = keys.flatMap(forget)
    // Two tabs that were refused the same request keep one entry, and a retry of it is again the same request.
    const id = change === undefined || change.idempotencyKey.length > LONGEST_KEY ? crypto.randomUUID() : change.idempotencyKey
    keys.forEach(key => ending.delete(key))
    const kept: Kept<T> = { id, failures: writes, redo, ...(later.length === 0 ? {} : { later }), addresses: [...addressesOf(keys), ...addressesIn(mutationsOf(change?.after)), ...namedAgain(redo).flatMap(knownAddress)],
      ...(change === undefined ? {} : { change: change.id }), ...times, ...etagsOf(redo), ...(told === undefined ? {} : { told }) }
    writes.forEach(failure => failures.set(failure.key, { failure, kept }))
    refused.put(kept, replaced)
    setStatus(keys, 'failed')
  }

  /**
   * What a question about a change of the row has, as a change to make again. A refusal of a later change takes it along,
   * as a question takes along what was refused (THU-1348).
   */
  const askedOf = (key: string): Extract<Redo<T>, { type: 'update' }> | undefined => {
    const asked = conflicts.get(key)
    const now = stored.get(key)
    if (asked?.kind !== 'update') return undefined
    const patch = { type: 'update' as const, key, patch: toPatch(asked.mine) }
    if (now === undefined || now.etag !== asked.about.etag) return patch
    const theirs = toKeys(now.data) as Record<string, unknown>
    return { ...patch, base: toPatch(Object.fromEntries(Object.keys(asked.mine).map(name => [name, theirs[name]]))) }
  }

  /** The entry of a new row that has it as the person made it after `times`, in another tab (THU-1371). */
  const newerInsert = (key: string, times: Times) => {
    const kept = refusedBefore(key)
    const [redo, more] = kept?.redo ?? []
    return kept !== undefined && redo?.type === 'insert' && more === undefined && current(redo.row.key) === key && isBefore(times.made, kept.made) ? { kept, redo } : undefined
  }

  /**
   * The changes that an entry has kept and those that were not sent now. Another tab that was refused the same batch kept
   * the same ones, and of a new row that was changed there since, the newer one stays.
   */
  const joinedLater = (kept: Later<T>[] = [], later: Later<T>[]): Later<T>[] => {
    const isSameRow = (one: Later<T>, other: Later<T>) => one.redo.type === 'insert' && isInsertOf(other.redo, one.redo.row.key)
    const left = later.filter(one => !kept.some(other => isSameRow(one, other) && isBefore(one.made, other.made)))
    return [...kept.filter(one => !left.some(other => same(other.redo, one.redo) || isSameRow(one, other))), ...left]
  }

  /**
   * Refuses a change that is sent now. What an earlier refusal of the row, or a question about it, kept stays with it.
   * `told` is what the change set in a row that is gone: nothing is sent again, and the person reads it with the rest.
   */
  const refuse = (write: FailedWrite<T>, given: Redo<T>[], change: Change, told?: Patch) => {
    if (waitsForRemoval(write.key, change)) {
      leaveToRemoval(write.key, change, told !== undefined)
      return
    }
    const before = refusedBefore(write.key)
    const made = given.length === 1 && given[0]!.type === 'insert' ? newerInsert(write.key, change) : undefined
    if (made !== undefined) {
      const { row } = made.redo
      const { later, addresses } = made.kept
      record([{ ...write, wanted: row }], given.map(one => ({ first: (one as typeof made.redo).row, ...one, row }) as Redo<T>), change, joinedLater(later, laterOf(change.after ?? [])), timesOf(made.kept))
      addAddresses(failures.get(write.key)!.kept, addresses)
      return
    }
    const earlier = updateIn(before) ?? askedOf(write.key)
    const [sent] = given
    const set = sent?.type === 'update' ? sent.patch : told
    const names = set === undefined ? [] : Object.keys(fromPatch(set))
    // Of a property that both set, the last one that the person made.
    const newer = newerOpen(write.key, names, change)
    // A removal, a new row and what sets no property keep their own time.
    const times = names.length === 0 ? timesOf(change) : joinedWith(write.key, names.filter(name => !newer.includes(name)), change)
    const joined = set === undefined || earlier === undefined ? set : toPatch({ ...fromPatch(earlier.patch), ...fromPatch(lessOf(set, newer)) })
    const redo = given.map((one): Redo<T> => one.type !== 'update' || earlier === undefined ? one : {
      ...one,
      patch: joined!,
      ...(one.base === undefined || earlier.base === undefined ? {} : { base: toPatch({ ...fromPatch(one.base), ...fromPatch(earlier.base) }) }),
    })
    const later = joinedLater(before?.later, laterOf(change.after ?? []))
    const wanted = write.wanted === undefined || earlier === undefined || joined === undefined ? {} : { wanted: { ...write.wanted, data: withValues(write.wanted.data, fromPatch(joined)) } }
    record([{ ...write, ...wanted }], redo, change, later, times, told && joined)
    if (before !== undefined) addAddresses(failures.get(write.key)!.kept, before.addresses)
  }

  /**
   * A change was refused of a row that the person removed after it: the removal, which still waits for them, decides on
   * the row (HYP-468). What was not sent after the change is kept with a refused removal, and sent next to a question.
   * When someone else deleted the row (`isGone`), nothing is left to decide.
   */
  const leaveToRemoval = (key: string, change: Change, isGone: boolean) => {
    const { times } = openOf(key)!
    const isOver = ({ redo, made }: Later<T>) => (redo.type === 'update' || redo.type === 'delete') && current(redo.key) === key && isBefore(made, times.made)
    const later = laterOf(change.after ?? []).filter(one => !isOver(one))
    const kept = failures.get(key)?.kept
    if (kept !== undefined && later.length > 0) {
      kept.later = joinedLater(kept.later, later)
      addAddresses(kept, addressesIn(mutationsOf(change.after)))
    }
    setOpen(key)
    if (!isGone && (kept !== undefined || later.length === 0)) return
    if (kept === undefined && later.length > 0) record([{ key, kind: 'delete' }], [{ type: 'delete', key }], change, later, times)
    if (isGone) endsLater(key, () => cleared(key))
    else endsLater(key, () => recordConflict(key, 'delete', {}, times), { type: 'delete', key }, times)
  }

  const addAddresses = (kept: Kept<T>, addresses: [string, string][]) => {
    kept.addresses = [...kept.addresses, ...addresses]
    refused.put(kept)
  }

  /** A row's data with these values on it. `undefined` takes one out. */
  const withValues = (data: T, values: Record<string, unknown>): T =>
    Object.fromEntries(Object.entries({ ...data as Record<string, unknown>, ...values }).filter(([, value]) => value !== undefined)) as T

  /** A stored row with these values of this device on it. */
  const wantedOf = (entry: Stored<T>, mine: Record<string, unknown>): Row<T> => {
    const row = rowOf(entry)
    return { ...row, data: withValues(row.data, mine) }
  }

  const recordConflict = (key: string, kind: KeptConflict<T>['kind'], mine: Record<string, unknown>, times: Times = {}, made?: Row<T>) => {
    if (kind === 'update' && !rows.has(key) && !stored.has(key)) {
      // A question is about a row that is there. What waited in the row already is told in the same failure (HYP-466).
      const row = failures.get(key)?.failure.wanted ?? conflicts.get(key)?.about.wanted ?? made
      const wanted = row === undefined ? {} : { wanted: { ...row, key, data: toKeys(withValues(row.data, mine)) } }
      record([{ key, kind, status: 404, detail: DELETED_ELSEWHERE, ...wanted }], [], undefined, [], times, toPatch(mine))
      return
    }
    const when = timesOf(times)
    const replaced = forget(key)
    const now = stored.get(key)
    const about: About<T> = now === undefined ? {} : { etag: now.etag, ...(kind === 'delete' ? {} : { wanted: wantedOf(now, mine) }) }
    // Where the row was, also when it leaves the list, as the next page has it from the entry.
    if (now !== undefined && now.resource !== key) firstKeys.set(key, now.resource)
    const kept: Kept<T> = { id: crypto.randomUUID(), failures: [], redo: [], conflict: { key, kind, mine: toPatch(mine), ...about }, ...when, addresses: addressesOf([key]) }
    conflicts.set(key, { key, kind, mine: mine as KeptConflict<T>['mine'], about, at: [kept.id, key], ...when })
    refused.put(kept, replaced)
    setStatus([key], 'conflict')
  }

  /** What the device has of a row that this tab is still sending: how that ends decides on it. */
  const hidden = new Map<string, { at: KeptKey, failed?: { failure: FailedWrite<T>, kept: Kept<T> }, asked?: Asked }[]>()

  /** Takes a row's failure and conflict out of memory, and answers where the device has them. */
  const forget = (key: string): KeptKey[] => {
    const failed = failures.get(key)
    const conflict = conflicts.get(key)
    failures.delete(key)
    conflicts.delete(key)
    const others = (hidden.get(key) ?? []).map(({ at }) => at)
    hidden.delete(key)
    return [...(failed === undefined ? [] : [[failed.kept.id, failed.failure.key] as KeptKey]), ...(conflict === undefined ? [] : [conflict.at]), ...others]
  }

  /**
   * The change of a row that was refused before the one that is sent now, also one that an earlier page left. A question
   * that such a page left is there again too.
   */
  const refusedBefore = (key: string) => {
    const left = hidden.get(key) ?? []
    const last = left.findLast(({ failed, asked }) => failed !== undefined || asked !== undefined)
    if (last !== undefined && !failures.has(key) && !conflicts.has(key)) {
      if (last.failed !== undefined) failures.set(key, last.failed)
      if (last.asked !== undefined) conflicts.set(key, last.asked)
      hidden.set(key, left.filter(one => one !== last))
    }
    return failures.get(key)?.kept
  }

  /** How a row stands of which nothing is sent any more: what waits for the person stays. */
  const setLeft = (key: string) => {
    refusedBefore(key)
    const left = conflicts.has(key) ? 'conflict' : 'synced'
    setStatus([key], failures.has(key) ? 'failed' : left)
  }

  /** The one property change that an entry sends again, or tells of in a row that is gone, if that is what it has. */
  const updateIn = (kept?: Kept<T>): Extract<Redo<T>, { type: 'update' }> | undefined => {
    if (kept?.told !== undefined) return { type: 'update', key: kept.failures[0]!.key, patch: kept.told }
    const [redo, more] = kept?.redo ?? []
    return redo?.type === 'update' && more === undefined ? redo : undefined
  }

  /** The row is stored as this device wants it: nothing of it is refused or in conflict any more. */
  const cleared = (key: string) => {
    refused.drop(forget(key))
    setStatus([key], 'synced')
  }

  /**
   * Takes back the questions about removals of rows that someone else deleted meanwhile: they are as the person wants them.
   * One that is still `listed` and that no longer fits its kind was not deleted, and comes back when it fits again.
   */
  const endGoneRemovals = (listed: Set<string>) => {
    for (const [key, { kind }] of conflicts) {
      if (kind === 'delete' && !stored.has(key) && !queued.has(key) && !listed.has(addressOf(key) ?? key)) cleared(key)
    }
  }

  /** Whether an earlier change of the row still waits for the person, when these properties of it are stored. */
  const leavesSome = (key: string, names: string[]): boolean => {
    const redo = updateIn(refusedBefore(key))
    const failed = redo && Object.keys(fromPatch(redo.patch))
    if ([...failed ?? [], ...Object.keys(conflicts.get(key)?.mine ?? {})].some(name => !names.includes(name))) return true
    return failed === undefined && failures.has(key) && !ending.has(key)
  }

  /**
   * The key a row has here, which the device may name by an earlier one, or by its address while this tab, which made the
   * row, still has it under its first key (THU-1371).
   */
  const keptKeyHere = (key: string, addresses: Map<string, string>): string => {
    const now = current(key)
    if (now !== key || stored.has(key)) return now
    const address = addresses.get(key)
    const here = stored.keyAt(address ?? key) ?? address
    if (here === undefined) return now
    aliases.set(key, here)
    return here
  }

  /**
   * Whether the outbox still has the refused change, or already the one that takes its place: what it sends decides.
   * One marked as refused is only taken out, not sent: a page can close between the mark and that.
   */
  const inOutbox = (waiting: OfflineTransaction[], entry: Kept<T>, key: string): boolean => waiting.some((change) => {
    if (change.outboxPhase === 'rejection-pending') return false
    const { replaces } = change.metadata as { replaces?: KeptKey[] }
    return entry.change === change.id || replaces?.some(([id, name]) => id === entry.id && name === key)
  })

  const showKept = (entry: Kept<T>, waiting: OfflineTransaction[]) => {
    const addresses = new Map(entry.addresses)
    entry.later?.forEach(noteMade)
    // Where to find a row or folder that what is made again names.
    addresses.forEach((address, key) => firstKeys.set(key, address))
    // Those of the changes that were not sent name rows that are on no list of failures. A row that this tab is still
    // storing itself is on the screen by its first key, and keeps that until it is.
    const { later = [] } = entry
    if (later.length > 0) addresses.forEach((_, key) => rows.has(key) || folders.has(key) || keptKeyHere(key, addresses))
    later.forEach(({ redo }) => (redo.type === 'update' || redo.type === 'delete') && keptKeyHere(redo.key, addresses))
    // One that is shown already may have changed in the tab that has it.
    const known = (key: string) => failures.get(key)?.kept.id === entry.id || conflicts.get(key)?.at[0] === entry.id
    const free = (key: string) => known(key) || (!failures.has(key) && !conflicts.has(key) && !statuses.has(key) && !queued.has(key))
    for (const failure of entry.failures) {
      const key = keptKeyHere(failure.key, addresses)
      if (ending.has(key)) continue
      if (!known(key) && inOutbox(waiting, entry, failure.key)) refused.drop([[entry.id, failure.key]])
      else if (free(key)) {
        failures.set(key, { failure, kept: entry })
        setStatus([key], 'failed')
      }
      else hidden.set(key, [...hidden.get(key) ?? [], { at: [entry.id, failure.key], failed: { failure, kept: entry } }])
    }
    if (entry.conflict === undefined) return
    const { key: was, kind, mine, etag, wanted } = entry.conflict
    const key = keptKeyHere(was, addresses)
    const asked: Asked = { key, kind, mine: fromPatch(mine) as KeptConflict<T>['mine'],
      about: { ...(etag === undefined ? {} : { etag }), ...(wanted === undefined ? {} : { wanted }) }, at: [entry.id, was], ...timesOf(entry) }
    if (!known(key) && inOutbox(waiting, entry, was)) refused.drop([[entry.id, was]])
    else if (free(key)) {
      conflicts.set(key, asked)
      setStatus([key], 'conflict')
    }
    else hidden.set(key, [...hidden.get(key) ?? [], { at: [entry.id, was], asked }])
  }

  /** Shows what an earlier page or another tab left refused, and forgets what another tab decided on. */
  const loadRefused = async (): Promise<void> => {
    // The outbox first: a change that is sent while the list is read counts as waiting, and is not shown as refused.
    const waiting = await executor.peekOutbox().catch(() => [])
    const list = await refused.load()
    if (list === undefined || closed) return
    const { entries, decided } = list
    const over = [
      ...[...failures].filter(([, { failure, kept }]) => decided([kept.id, failure.key])),
      ...[...conflicts].filter(([, { at }]) => decided(at)),
    ].map(([key]) => key)
    over.forEach(forget)
    setStatus(over.filter(key => ['failed', 'conflict'].includes(statuses.get(key) ?? '')), 'synced')
    hidden.clear()
    entries.forEach(entry => showKept(entry, waiting))
  }

  /** Whether the executor has read its outbox, or found that it has none. */
  let started = false
  const starting = executor.waitForInit().catch(() => undefined).then(() => {
    started = true
  })

  /**
   * A transaction that the outbox holds until it is sent. Until the executor has read its outbox, it would send a change
   * at once and undo it when that fails, with every later change of the same row (THU-1278). Such a change waits for the
   * outbox, and is sent at once only where there is none. TanStack has no public way in: where a version of it lacks
   * `persistTransaction`, a change made that early is sent at once.
   *
   * The executor takes a change a moment after it is made, and refuses it once the sync is closed. `leaveUnwritten`
   * leaves such a change on the device, for the next page to send (THU-1301).
   */
  const offlineTransaction = (given: Omit<CreateOfflineTransactionOptions, 'mutationFnName' | 'autoCommit'>) => {
    const whole = { ...given, mutationFnName: MUTATION, autoCommit: false }
    const inside = executor as unknown as { persistTransaction?: (change: OfflineTransaction) => Promise<void> }
    if ((started && !executor.isOfflineEnabled) || typeof inside.persistTransaction !== 'function') return executor.createOfflineTransaction(whole)
    return new OfflineTransactionAPI(whole, mutate, async (change) => {
      createLast(change)
      unwritten.set(`tx:${change.id}`, change)
      if (!started) await starting
      // The outbox may be cleared already: the change would stay in it.
      if (disconnecting) throw new NonRetriableError('This sync is disconnected')
      if (executor.isOfflineEnabled) {
        arriving += 1
        try {
          return await inside.persistTransaction?.(change)
        } finally {
          arriving -= 1
        }
      }
      if (await leaving.get(change.id)) throw new NonRetriableError('This sync is closed')
      // Sent from here on: a later close must not leave it in an outbox as well.
      unwritten.delete(`tx:${change.id}`)
      const { id, mutations, metadata, idempotencyKey } = change
      await mutate({ transaction: { id, mutations, metadata } as unknown as Parameters<typeof mutate>[0]['transaction'], idempotencyKey })
      executor.resolveTransaction(id, undefined)
    }, executor)
  }

  /** The changes that `close()` left on the device, by id, and whether they are there. */
  const leaving = new Map<string, Promise<boolean>>()
  const leaveUnwritten = () => {
    if (outboxStorage === undefined || disconnecting || unwritten.size === 0) return
    const outbox = new OutboxManager(outboxStorage, collections)
    const left = [...unwritten.values()]
    const write = () => Promise.all(left.map(change => outbox.add(change).then(() => true, () => false)))
    const written = (tabOutbox === undefined ? write() : tabOutbox.leave(write)).catch((): boolean[] => [])
    left.forEach((change, index) => leaving.set(change.id, written.then(kept => kept[index] === true)))
  }

  const updateOf = (key: string, mine: Record<string, unknown>, original: Record<string, unknown>): Redo<T> =>
    ({ type: 'update', key, patch: toPatch(mine), base: toPatch(Object.fromEntries(Object.keys(mine).map(name => [name, original[name]]))) })

  const redoOf = (mutation: PendingMutation, create?: Create<T>): Redo<T> => {
    const sent = create === undefined ? {} : { create }
    if ((mutation.collection as unknown) === folders) return { type: 'folder', folder: mutation.modified as unknown as Folder, ...sent }
    const change = mutation as unknown as PendingMutation<Row<T>>
    const key = String(change.key)
    if (change.type === 'insert') return { type: 'insert', row: change.modified, ...sent }
    if (change.type === 'delete') return { type: 'delete', key }
    return updateOf(key, changesOf(change), ((change.original as Row<T>).data ?? {}))
  }

  /** A write as the app sees it when it failed. */
  const writeOf = (mutation: PendingMutation): FailedWrite<T> => {
    const write = { key: String(mutation.key), kind: mutation.type }
    if (mutation.type === 'delete') return write
    return (mutation.collection as unknown) === folders
      ? { ...write, wantedFolder: mutation.modified as unknown as Folder }
      : { ...write, wanted: mutation.modified as unknown as Row<T> }
  }

  const makeAgain = (redo: Redo<T>, again?: Again) => {
    if (redo.type === 'insert') insertAgain(redo.row, again)
    else if (redo.type === 'folder') addFolderAgain(redo.folder, again)
    else if (redo.type === 'update') update(redo.key, fromPatch(redo.patch) as Partial<Record<keyof T & string, unknown>>)
    else remove(redo.key)
  }

  /**
   * One of several. Two tabs can have left the same change in one entry, each by another key of the row: what the one
   * before it did already is not made twice, as that would throw and leave all of them undone.
   */
  const makeAgainInBatch = (redo: Redo<T>) => {
    if (redo.type === 'folder') {
      if (!folders.has(current(redo.folder.key))) makeAgain(redo)
      return
    }
    const key = current(redo.type === 'insert' ? redo.row.key : redo.key)
    const shown = rows.get(key) as Row<T> | undefined
    if ((redo.type === 'insert') === (shown === undefined)) makeAgain(redo)
    else if (redo.type === 'insert') update(key, changedFrom(shown!.data as Record<string, unknown>, redo.row.data as Record<string, unknown>))
  }

  /** What to do for rows once nothing of them is being sent, by the key the app gave. */
  const again = new Map<string, () => void>()
  /** One timer for all of them: a timer for each would start as many again for every row that waits. */
  let asking: ReturnType<typeof setTimeout> | undefined
  const retryAgain = () => {
    const all = [...again.values()]
    again.clear()
    if (!closed) all.forEach(one => one())
  }
  /** For a change of an earlier page or another tab, which is not counted as queued here. */
  const askAgain = () => {
    asking ??= setTimeout(() => {
      asking = undefined
      retryAgain()
    }, 100)
  }

  /** Whether what was to be made is stored, as when another tab sent it again. */
  const isMade = (redo: Redo<T>): boolean => {
    if (redo.type === 'insert') return stored.has(current(redo.row.key))
    return redo.type === 'folder' && folderRows.get(current(redo.folder.key))?.container !== undefined
  }

  /** What was changed on a new row since it was sent, once another tab stored it as it was. Anything else as it is. */
  const asChange = (redo: Redo<T>, first = redo.type === 'insert' ? redo.first : undefined): Redo<T> => {
    if (redo.type !== 'insert' || first === undefined || !isMade(redo)) return redo
    const was = first.data as Record<string, unknown>
    const mine = changedFrom(was, redo.row.data as Record<string, unknown>)
    return Object.keys(mine).length === 0 ? redo : updateOf(redo.row.key, mine, was)
  }

  /** How a new row or folder of an entry is sent again: `id` when the entry does not say. */
  const createOf = (redo: Extract<Redo<T>, { type: 'insert' | 'folder' }>, id: string, first = redo.type === 'insert' ? redo.first : undefined): Create<T> => {
    const earlier = [...redo.create?.earlier ?? [], ...(first === undefined ? [] : [first])].slice(-EARLIER_KEPT)
    return { id: redo.create?.id ?? id, ...(earlier.length === 0 ? {} : { earlier }) }
  }

  /** Whether a new row or folder is on the screen, but not stored: a change that this tab took over makes it. */
  const isBeingSent = (redo: Redo<T>): boolean => {
    if (isMade(redo)) return false
    if (redo.type === 'insert') return rows.has(current(redo.row.key))
    return redo.type === 'folder' && folders.has(current(redo.folder.key))
  }

  /** Whether the refused change of an earlier page is still on the screen: made again now, it would change nothing (THU-1339). */
  const isLeaving = ({ change }: Kept<T>): boolean => change !== undefined && others.has(`tx:${change}`)

  /** Whether a row that is not on the screen may still be on the server, or was read and is about to show. */
  const isUnread = (key: string) => !rows.has(key) && (!fresh || stored.has(key))

  /**
   * Does this for a row once every row is read: until then a row that is missing was not deleted elsewhere (THU-1345).
   * The answer starts one read at most. When that fails, the next one is for what reads anyway.
   */
  const onceRead = (given: string, isFirst: boolean, what: () => void) => {
    again.set(given, what)
    if (fresh) askAgain()
    else if (isFirst && reading === undefined) void refresh().catch(() => undefined)
  }

  /** The person answers for these rows now: an answer of before that still waits is over. */
  const answered = (keys: string[]) => {
    for (const given of again.keys()) if (keys.includes(current(given))) again.delete(given)
  }

  /**
   * Whether someone changed a row since this change of it was refused. An entry of an earlier version of this package
   * does not tell for a removal: then it counts as changed, and the person decides.
   */
  const isChangedSince = (redo: Redo<T>, etags: Kept<T>['etags']): boolean => {
    if (redo.type !== 'update' && redo.type !== 'delete') return false
    const key = current(redo.key)
    if (redo.type === 'delete') return stored.get(key)?.etag !== etags?.[redo.key]
    const now = (rows.get(key)?.data ?? {}) as Record<string, unknown>
    const base = redo.base && fromPatch(redo.base)
    return Object.entries(fromPatch(redo.patch)).some(([name, value]) =>
      !same(asRead(value), asRead(now[name])) && (base === undefined || !same(asRead(base[name]), asRead(now[name]))))
  }

  /**
   * `wasUnseen`: the row was not on the screen when the person answered. `isOther`: it was, and another version of it
   * came since, while the answer waited for its turn.
   */
  const retry = (given: string, wasUnseen = false, isOther = false) => {
    const kept = failures.get(current(given))?.kept
    if (kept === undefined) return
    const { later = [] } = kept
    const redo = kept.redo.map(one => asChange(one))
    if (redo.length + later.length === 0) return
    const keys = [...failures].filter(([, failed]) => failed.kept === kept).map(([key]) => key)
    answered(keys)
    // A row can be older on the device than the one that a change was made on: only a read tells whether it changed.
    const isWaiting = [...redo, ...later.map(one => one.redo)].some(one => (one.type === 'update' || one.type === 'delete') && isUnread(current(one.key)))
      || (!fresh && stillToMake(later).some(one => !isAsSeen(one)))
    const unseen = wasUnseen || isWaiting
    const versions = () => redo.map(one => one.type === 'update' || one.type === 'delete' ? stored.get(current(one.key))?.etag : undefined)
    const seen = versions()
    const answerAgain = () => retry(given, unseen, isOther || !same(seen, versions()))
    // `onStatus` tells of a refusal a moment before the refused change is off the screen.
    if (keys.some(key => ending.has(key))) return
    if (keys.some(key => queued.has(key))) {
      again.set(given, answerAgain)
      return
    }
    // Likewise one of an earlier page, and a later change that such a page left: it goes into what is sent here.
    if (isLeaving(kept) || keys.some(isTaken) || redo.some(isBeingSent) || isRestBusy(kept)) {
      again.set(given, answerAgain)
      askAgain()
      return
    }
    if (isWaiting) {
      onceRead(given, !wasUnseen, answerAgain)
      return
    }
    const left = redo.filter(one => !isDone(one))
    if (left.some(isGone)) {
      record(keys.map((key) => {
        const { code: _code, ...failure } = failures.get(key)!.failure
        return { ...failure, key, status: 404, detail: DELETED_ELSEWHERE }
      }), [], undefined, later, timesOf(kept), updateIn(kept)?.patch)
      return
    }
    // What someone changed since is a question, as when the row was on the screen. The rest is made.
    const changed = unseen || isOther ? left.filter(one => isChangedSince(one, kept.etags)) : []
    makeAll(kept, left.filter(one => !changed.includes(one)))
    changed.forEach((one) => {
      if (one.type === 'update') recordConflict(current(one.key), 'update', fromPatch(one.patch), kept)
      else if (one.type === 'delete') recordConflict(current(one.key), 'delete', {}, kept)
    })
    const over = keys.filter(key => failures.get(key)?.kept === kept)
    // A row that was deleted elsewhere has nothing to send: the person is still told, now without what was sent (THU-1422).
    const gone = over.filter(key => kept.redo.length === 0 && failures.get(key)!.failure.status === 404 && !rows.has(key))
    if (gone.length > 0) record(gone.map(key => failures.get(key)!.failure), [], undefined, [], timesOf(kept), kept.told)
    // What needed no sending.
    over.filter(key => !gone.includes(key)).forEach(cleared)
  }

  /** As this device wants it already: also a row to remove that was deleted elsewhere since. */
  const isDone = (redo: Redo<T>) => isMade(redo) || (redo.type === 'delete' && isGone(redo))
  const isGone = (redo: Redo<T>) => (redo.type === 'update' || redo.type === 'delete') && !rows.has(current(redo.key))

  /** Makes these changes of an entry again, with what was not sent after them. */
  const makeAll = (kept: Kept<T>, first: Redo<T>[], replaces: KeptKey[] = []) => {
    const { redo, later = [] } = kept
    // The same request from every tab that sends this entry again, so the server stores a new row once.
    // What was not sent keeps the key it had, so one that is stored after all is not stored again either.
    const parts = stillToMake(later).filter(one => !isDone(one.redo)).map(splitChange)
    const leaveOver = beforeAgreed(parts.flatMap(({ agreed }) => agreed ?? []))
    const left = first.flatMap(one => leaveOver({ redo: one, id: kept.id, ...timesOf(kept) })).map(one => one.redo)
    const rest = parts.flatMap(({ make }) => make === undefined ? [] : leaveOver(make))
    // Of another change of such a row, what this one does not change waits for the person as before.
    const besides = rest.flatMap(({ redo: one }) => (one.type === 'update' || one.type === 'delete') && openOf(current(one.key)) !== undefined ? [current(one.key)] : [])
      .filter(key => failures.get(key)?.kept !== kept)
    const all = [...left, ...rest.map(one => one.redo)]
    const keyed: Later<T>[] = [...redo.map((one, index) => ({ redo: one, id: `${kept.id}.${index}`, ...timesOf(kept) })), ...later]
    const made = keyed.flatMap(({ redo: one, id, first }) => one.type === 'insert' || one.type === 'folder'
      ? [{ key: one.type === 'insert' ? one.row.key : one.folder.key, id, create: createOf(one, id, first) }]
      : [])
    const ids = Object.fromEntries(made.map(({ key, id }) => [key, id]))
    const creates = Object.fromEntries(made.map(({ key, create }) => [key, create]))
    const mades = new Map(keyed.flatMap(({ redo: one, ...times }) => times.made === undefined || one.type === 'folder' ? [] : [[current(one.type === 'insert' ? one.row.key : one.key), timesOf(times)]]))
    // Several changes of a row are sent as one: each property has the time of the change that set it (THU-1422).
    const changes = [...left.map(one => ({ redo: one, ...timesOf(kept) })), ...rest]
    const setIn = new Map<string, [string[], Times][]>()
    changes.forEach(({ redo: one, ...times }) => {
      if (one.type !== 'update' || times.made === undefined) return
      const key = current(one.key)
      setIn.set(key, [...setIn.get(key) ?? [], [Object.keys(fromPatch(one.patch)), timesOf(times)]])
    })
    // A removal after them keeps its own time: what the person changed before it is over once the row is removed.
    const hasOwnTime = (key: string) => made.some(one => current(one.key) === key) || rest.some(({ redo: one }) => one.type === 'delete' && current(one.key) === key)
    setIn.forEach((of, key) => hasOwnTime(key) || mades.set(key, joinedTimes(of)))
    const sameRequest = { idempotencyKey: kept.id, ids, creates, replaces, mades, besides }
    if (all.length === 0) refused.drop(replaces)
    const [only, more] = all
    if (only !== undefined && more === undefined && (only.type === 'insert' || only.type === 'folder')) makeAgain(only, sameRequest)
    else if (all.length > 0) batch(() => all.forEach(makeAgainInBatch), sameRequest)
    // Stored as such a change wants it already: nothing is sent, and it is still newer than what was not sent before it.
    changes.forEach(({ redo: one, ...times }) => {
      if (one.type !== 'update') return
      const key = current(one.key), isSent = queued.has(key)
      const held = stored.get(key)
      const now = held && toKeys(held.data) as Record<string, unknown>
      // Of a change that is sent, the properties that needed no sending (THU-1422).
      const mine = Object.fromEntries(Object.entries(fromPatch(one.patch)).filter(([name, value]) => !isSent || (now !== undefined && same(asRead(value), asRead(now[name])))))
      if (Object.keys(mine).length === 0) return
      storedNextTo(key, mine, {}, times)
      if (besides.includes(key)) settle(key, {}, Object.keys(mine), times)
      if (isSent) setStatus([key], 'saving')
    })
    parts.forEach(({ agreed, ask }) => {
      if (agreed !== undefined) agreedLater(agreed)
      if (ask !== undefined) askLater(ask)
    })
  }

  /**
   * Leaves out of a change what a newer one of the row wants as it is stored already: made, the older value would take
   * its place (THU-1422).
   */
  const beforeAgreed = (agreed: Later<T>[]) => (one: Later<T>): Later<T>[] => {
    const { redo } = one
    if (redo.type !== 'update') return [one]
    const names = Object.keys(fromPatch(redo.patch))
    const over = names.filter(name => agreed.some(newer => newer.redo.type === 'update' && current(newer.redo.key) === current(redo.key)
      && name in fromPatch(newer.redo.patch) && isBefore(timeOf(one, name), timeOf(newer, name))))
    return over.length === names.length ? [] : [{ ...one, redo: { ...redo, patch: lessOf(redo.patch, over) } }]
  }

  /** What a change that was not sent wanted, and what is stored instead stays: what an earlier change wanted there is over. */
  const agreedLater = ({ redo, ...times }: Later<T>) => {
    if (redo.type !== 'update') return
    const key = current(redo.key)
    const mine = fromPatch(redo.patch)
    storedNextTo(key, mine, {}, times)
    const open = openOf(key)
    const over = Object.keys(mine).filter(name => open?.names?.includes(name) && isBefore(timeOf(open.times, name), timeOf(times, name)))
    if (over.length === 0) return
    if (leavesSome(key, over)) leaveToStored(key, over)
    // While the rest of the change is on its way, that says how the row is.
    else endsLater(key, () => queued.has(key) ? refused.drop(forget(key)) : cleared(key))
  }

  /**
   * A change that was not sent, and that someone else's change met: the person decides. When another change of the row
   * waits for them, they are asked about both, each property as they last set it.
   */
  const askLater = ({ redo, ...later }: Later<T>) => {
    if (redo.type !== 'update' && redo.type !== 'delete') return
    const key = current(redo.key)
    if (openOf(key) === undefined && isGone(redo)) {
      record([{ key, kind: redo.type, status: 404, detail: DELETED_ELSEWHERE, ...wantedIn(redo, later.row) }], [], undefined, [], later, redo.type === 'update' ? redo.patch : undefined)
      return
    }
    if (redo.type === 'delete') {
      endsLater(key, () => recordConflict(key, 'delete', {}, later), { type: 'delete', key }, later)
      return
    }
    const mine = { ...leftOther(key, []), ...fromPatch(redo.patch) }
    const times = joinedWith(key, Object.keys(fromPatch(redo.patch)), later)
    endsLater(key, (left = mine) => recordConflict(key, 'update', left, times, later.row), { type: 'update', key, patch: toPatch(mine) }, times)
  }

  /**
   * How rows end whose refused change was followed by a later one that already waited. The person can't choose any more
   * what becomes of the changes that were not sent after the refused one, so they are sent (THU-1344). Until they can
   * be, the row is not over: the entry stays, for the later changes of their rows and for the next page.
   */
  const ending = new Map<string, { kept: Kept<T>, end: (left?: Record<string, unknown>) => void }>()
  let askingEnds: ReturnType<typeof setTimeout> | undefined
  /** Whether the last read for them failed: they wait for the network then. */
  let unread = false

  /**
   * Ends a row with `end`. `question` is what the person is asked then: until that, the entry has it for the next page,
   * and `end` gets what is `left` of it: a newer change of the row can be stored first (HYP-468).
   */
  const endsLater = (key: string, end: (left?: Record<string, unknown>) => void, question?: Redo<T>, times: Times = {}) => {
    const kept = refusedBefore(key)
    if (kept?.later === undefined || [...failures.values()].some(({ failure, kept: one }) => one === kept && failure !== failures.get(key)?.failure)) {
      end()
      return
    }
    kept.redo = question === undefined ? [] : [question]
    delete kept.told
    if (times.made !== undefined) {
      delete kept.each
      Object.assign(kept, timesOf(times))
    }
    refused.put(kept)
    ending.set(key, { kept, end })
    endRows()
  }

  const endRows = () => {
    clearTimeout(askingEnds)
    askingEnds = undefined
    if (closed) return
    // A row can be older on the device than the one that was changed: only the row as it is now tells whether it changed.
    if (!fresh && reading === undefined) {
      refresh().then(() => {
        unread = false
      }, () => {
        unread = true
      })
    }
    for (const [given, { kept, end }] of ending) {
      const key = current(given)
      const failed = failures.get(key)
      if (failed?.kept !== kept) {
        // Dismissed, or decided on in another tab.
        ending.delete(given)
        end()
      }
      else if (fresh && !isLeaving(kept) && !isRestBusy(kept)) {
        ending.delete(given)
        makeAll(kept, [], [[kept.id, failed.failure.key]])
        failures.delete(key)
        const asked = updateIn(kept)
        end(asked && fromPatch(asked.patch))
      }
      else {
        const status = (unread && !fresh) || restKeys(kept).some(one => statusOf(one) === 'waiting') ? 'waiting' : 'saving'
        if (statuses.get(key) !== status) setStatus([key], status)
      }
    }
    if (ending.size > 0) askingEnds = setTimeout(endRows, unread && !fresh ? 5_000 : 100)
  }

  /** The rows and folders of the changes that were not sent. */
  const restKeys = ({ later = [] }: Kept<T>) => later.map(({ redo }) => {
    if (redo.type === 'insert') return current(redo.row.key)
    return current(redo.type === 'folder' ? redo.folder.key : redo.key)
  })

  /** Whether later changes of those rows are still to be sent: they take the change along, or go into the insert. */
  const isRestBusy = (kept: Kept<T>) =>
    restKeys(kept).some(key => queued.has(key) || isTaken(key)) || (kept.later ?? []).some(({ redo }) => isBeingSent(redo))

  /** The write before this one, so writes are stored one after the other even when no outbox orders them. */
  let lastWrite: Promise<void> = Promise.resolve()

  /**
   * Stores one transaction, after every transaction before it. The outbox runs one at a time, but a sync without
   * one (no Web Locks and another tab leads, or no storage) gets plain transactions, which run at once: an update could
   * then be sent before the insert it changes was stored, find the row unknown and be dropped.
   */
  const persist = (mutations: PendingMutation[], change: Change): Promise<void> => {
    const turn = lastWrite.then(() => persistNow(mutations, change))
    lastWrite = turn.catch(() => undefined)
    return turn
  }

  const persistNow = async (mutations: PendingMutation[], change: Change): Promise<void> => {
    // Before counting as running: a read that finds a write running sets its result aside, and this waits for a read.
    await known
    running++
    try {
      const unknown = unknownIn(mutations)
      if (unknown.length > 0) await tabOutbox?.findAddresses(unknown).catch(() => undefined)
      // One after the other: a folder is made before the rows that go in it.
      let reached = 0
      const all = mutations.map((mutation, index): NotSent => {
        const id = change.ids?.[String(mutation.key)] ?? `${change.idempotencyKey}.${index}`
        return { mutation, id, ...(mutation.type === 'insert' ? { create: change.creates?.[String(mutation.key)] ?? { id } } : {}), ...(change.mades === undefined ? {} : { made: change.mades[index]! }),
          ...timesOf({ each: change.eaches?.find(([place]) => place === index)?.[1] }) }
      })
      await sequentially(all, ({ mutation, id, ...when }, index) => {
        reached = index
        const part = { ...change, ...when, idempotencyKey: id, after: all.slice(index + 1) }
        return (mutation.collection as unknown) === folders
          ? persistFolder(mutation as unknown as PendingMutation<Folder>, part)
          : persistRow(mutation as unknown as PendingMutation<Row<T>>, part, change.removals?.find(([place]) => place === index)?.[1])
      }).catch(async (error: unknown) => {
        if (ownChanges.has(`tx:${change.id}`)) doneBefore.set(change.id, new Set(mutations.slice(0, reached).map(mutation => String(mutation.key))))
        // A write refused for good stops the ones after it, and TanStack DB undoes them on screen: they are as stored.
        // But for one with a refusal or a question of its own.
        if (error instanceof NonRetriableError) mutations.slice(reached + 1).forEach(mutation => setLeft(String(mutation.key)))
        if (!(error instanceof RetryableError)) {
          // On the device before the outbox lets the change go: a page that closes in between loses neither.
          await refused.settled()
          tellOnceGone()
          showTwins()
        }
        setPaused(error instanceof RetryableError)
        throw error
      })
      setPaused(false)
      // A conflict, likewise.
      await refused.settled()
      tellOnceGone()
    }
    finally {
      running--
      writesDone++
      if (heldRows.size > 0 || heldFolders.size > 0) showHeldSoon()
    }
  }

  const persistFolder = async (mutation: PendingMutation<Folder>, change: Change) => {
    if (mutation.type !== 'insert') return
    const folder = mutation.modified
    const sent: Sent = { write: writeOf(mutation as unknown as PendingMutation), redo: redoOf(mutation as unknown as PendingMutation, change.create), change }
    const home = await collection().catch(error => classify(error, sent))
    const id = change.create?.id ?? change.idempotencyKey
    const first = neverSent.delete(folder.key)
    const create = (as: string): ReturnType<Client['createContainer']> => client.createContainer(home.container, folder.title, { idempotencyKey: as })
    // The server lets a new folder get its title for two minutes only, so one that an earlier try made can be too old for
    // it. One that was removed since is made anew when the person asked for it again, as a row is.
    const isLost = (error: unknown) => error instanceof ContainerLostError && (error.status === 403 || change.creates !== undefined)
    let made: TitledContainer
    try {
      made = await create(id).catch((error: unknown) => {
        if (first || !isLost(error)) throw error
        return create(`${id}.anew`).catch((again: unknown) => {
          // This one gets too old as well: the next time the person tries, it goes on from there.
          if (isLost(again)) sent.redo = { type: 'folder', folder, create: { id: `${id}.anew` } }
          throw again
        })
      })
    }
    catch (error) {
      return classify(error, sent)
    }
    const done: Folder = { key: folder.key, container: made.container, title: made.title ?? folder.title }
    noteWrite(made.container)
    folderRows.set(folder.key, done)
    applyFolders([{ type: 'insert', folder: done }])
    toRekey.add(folder.key)
    cleared(folder.key)
    saveSoon()
    tabOutbox?.noteStored(folder.key, made.container)
    await keepInRefused(folder.key, made.container)
    if (queued.size > 1 || executor.getPendingCount() > 1) await tabOutbox?.keepAddress(folder.key, made.container)
  }

  const containerOf = (home: Collection<T>, folder: string | undefined): string => {
    if (folder === undefined) return home.container
    const key = current(folder)
    const known = folderRows.get(key)
    if (known?.container !== undefined) return known.container
    if (key.startsWith('urn:uuid:')) {
      // The folder's own write runs first; if it failed, this one cannot go anywhere.
      throw new ClientViolationError([{ path: 'folder', message: 'is a folder that was not stored' }])
    }
    return key
  }

  const persistRow = async (mutation: PendingMutation<Row<T>>, given: Change, removal: Removal = {}) => {
    let change = given
    // A write the outbox kept from before the row was keyed anew names its old key.
    let key = current(mutation.key as string)
    /** What is sent of a change, when that is more than the change itself: `retry` sends all of it again. */
    let whole: { mine: Partial<Record<keyof T & string, unknown>>, original: Record<string, unknown> } | undefined
    const sent = (): Sent => ({
      write: { ...writeOf(mutation as unknown as PendingMutation), key },
      redo: whole === undefined ? redoOf(mutation as unknown as PendingMutation, change.create) : updateOf(key, whole.mine, whole.original),
      change,
    })
    const home = await collection().catch(error => classify(error, sent()))
    try {
      if (mutation.type === 'insert') {
        const { folder } = mutation.modified
        if (folder !== undefined && !folderRows.has(current(folder))) {
          const container = addressOf(current(folder))
          if (container !== undefined) aliases.set(folder, container)
        }
        // Stored by an earlier try that ended before the rest of it was: only that is still sent.
        const here = neverSent.has(key) || change.moved ? key : await keyHere(home, key, mutation.modified)
        const known = change.moved ? undefined : stored.get(here)
        if (known !== undefined) return await restStored(home, here, mutation.modified, known.data, change)
        return await insertStored(home, key, mutation.modified, change)
      }
      key = await keyHere(home, key, mutation.original as Row<T>)
      // Taken here for a removal too: one that becomes a question leaves the row, and its next change is an ordinary one.
      const isRebased = rebase.delete(key)
      if (!stored.has(key) && mutation.type === 'delete') dropLater(key)
      if (mutation.type === 'delete') return await removeStored(home, key, asRemoved(mutation.original as Row<T>, removal, change.moved), change)
      if (!stored.has(key)) refuseWithInsert(mutation, change)
      const under = refusedUnder(key)
      if (isRebased && under.length === 0 && stored.has(key)) {
        const now = toKeys(stored.get(key)!.data) as Record<string, unknown>
        // The row as this device wants it, with the earlier change that could not be sent: nothing says what that was.
        whole = { mine: changedFrom(now, (mutation.modified.data ?? {})), original: now }
        return await updateStored(home, key, whole.mine, now, sent(), true)
      }
      const { times, ...all } = onRefused(mutation, under, change)
      whole = all
      const { made: _made, each: _each, ...rest } = change
      change = { ...rest, ...times }
      await updateStored(home, key, whole.mine, whole.original, sent())
    }
    catch (error) {
      if (error instanceof RetryableError || error instanceof NonRetriableError) throw error
      // Stored with this key as nobody here knows it: when the person tries again, it goes as another row.
      if (isKeyTaken(error)) {
        const { write, redo } = sent()
        refuse({ ...write, status: 422, detail: STORED_OTHERWISE }, [redo.type === 'insert' ? { type: 'insert', row: redo.row } : redo], change)
        throw new NonRetriableError(STORED_OTHERWISE)
      }
      return classify(error, sent())
    }
  }

  /** The changes of the row that were refused, or not sent after a refused one, the last one first. */
  const refusedUnder = (key: string) => {
    const before = refusedBefore(key)
    return [{ ...timesOf(before ?? {}), redo: updateIn(before) }, ...[...failures.values()].flatMap(({ kept }) => kept.later ?? [])]
      .flatMap(({ redo, ...times }) => redo?.type === 'update' && redo.base !== undefined && current(redo.key) === key
        ? [{ wanted: fromPatch(redo.patch), base: fromPatch(redo.base), times: timesOf(times) }]
        : [])
      .reverse()
  }

  /**
   * A change that was made on top of one that was then refused or not sent. It takes that one along, and is compared
   * with the row before it: what someone else changed meanwhile stays, or is a question. What an earlier change took
   * along is stored already, and is no part of this one.
   */
  const onRefused = (mutation: PendingMutation<Row<T>>, under: ReturnType<typeof refusedUnder>, change: Change) => {
    let mine: Record<string, unknown> = changesOf(mutation)
    let original = ((mutation.original as Row<T>).data ?? {}) as Record<string, unknown>
    const held = stored.get(current(String(mutation.key)))
    const now = held === undefined ? undefined : toKeys(held.data) as Record<string, unknown>
    const parts: [string[], Times][] = [[Object.keys(mine), change]]
    for (const { wanted, base, times } of under) {
      const names = Object.keys(wanted).filter(name => same(original[name], wanted[name]) && (now === undefined || !same(now[name], wanted[name])))
      parts.push([names.filter(name => !(name in mine)), times])
      mine = { ...Object.fromEntries(names.map(name => [name, wanted[name]])), ...mine }
      original = { ...original, ...Object.fromEntries(names.map(name => [name, base[name]])) }
    }
    return { mine: mine as Partial<Record<keyof T & string, unknown>>, original, times: Object.keys(mine).length === 0 ? timesOf(change) : joinedTimes(parts) }
  }

  /** The entry that has the insert of a new row that is not stored: one that was refused, or not sent after one. */
  const entryOfInsert = (key: string): Kept<T> | undefined =>
    [...failures.values()].find(({ kept }) => [...kept.redo, ...redoAfter(kept)].some(redo => isInsertOf(redo, key)))?.kept
  const redoAfter = (kept: Kept<T>): Redo<T>[] => (kept.later ?? []).map(({ redo }) => redo)
  const isInsertOf = (redo: Redo<T>, key: string): boolean => redo.type === 'insert' && redo.row.key === key

  /** A new row that was not sent, and that was removed since, is not made any more. */
  const dropLater = (key: string): boolean => {
    const kept = entryOfInsert(key)
    if (kept?.later === undefined || !redoAfter(kept).some(redo => isInsertOf(redo, key))) return false
    kept.later = kept.later.filter(({ redo }) => !isInsertOf(redo, key))
    refused.put(kept)
    return true
  }

  /**
   * Gives an entry another id, now that the person changed what it has: another tab may be trying it again as it was,
   * and takes only that one off the list when it is done (THU-1371). A new row or folder keeps its idempotency key.
   */
  const renew = (kept: Kept<T>) => {
    kept.redo = kept.redo.map((one, index) => (one.type === 'insert' || one.type === 'folder') && one.create === undefined
      ? { ...one, create: { id: `${kept.id}.${index}` } }
      : one)
    kept.id = crypto.randomUUID()
  }

  /** Puts the new row as it is now in the insert that an entry has of it. */
  const changeInsert = (kept: Kept<T>, row: Row<T>, made: Times['made']) => {
    const { key } = row
    // The insert has the whole row from here on. Left there, the mark would make a later change write all of it.
    rebase.delete(key)
    const withRow = (redo: Redo<T>): Redo<T> => redo.type === 'insert' && isInsertOf(redo, key) ? { first: redo.row, ...redo, row } : redo
    // Newer than what it changes, also when the clock of the device went back since.
    const since = (before: Times) => (made === undefined ? {} : { made: Math.max(made, (before.made ?? 0) + 1) })
    if (kept.redo.length === 1 && kept.redo.some(redo => isInsertOf(redo, key))) Object.assign(kept, since(kept))
    kept.redo = kept.redo.map(withRow)
    if (kept.later !== undefined) kept.later = kept.later.map(one => ({ ...one, ...(isInsertOf(one.redo, key) ? since(one) : {}), redo: withRow(one.redo) }))
    renew(kept)
  }

  /** Puts a change to a new row that is not stored in the insert that `retry` sends, and answers whether there is one. */
  const intoInsert = (mutation: PendingMutation, { made }: Times = {}): boolean => {
    const row = (mutation as unknown as PendingMutation<Row<T>>).modified
    const key = String(mutation.key)
    const kept = mutation.type === 'insert' ? undefined : entryOfInsert(key)
    if (kept === undefined) return false
    if (mutation.type === 'delete') {
      if (dropLater(key)) return true
      // The refused row itself: what came after it in its batch still waits for the person.
      kept.redo = kept.redo.filter(redo => !isInsertOf(redo, key))
      if (kept.redo.length + redoAfter(kept).length === 0) {
        cleared(key)
        return true
      }
    }
    else {
      changeInsert(kept, row, made)
    }
    const failed = failures.get(key)
    if (failed?.kept === kept) {
      const { wanted: _wanted, ...failure } = failed.failure
      const now: FailedWrite<T> = mutation.type === 'delete' ? failure : { ...failure, wanted: row }
      kept.failures = kept.failures.map(one => one === failed.failure ? now : one)
      failures.set(key, { failure: now, kept })
    }
    refused.put(kept)
    return true
  }

  /** Refuses a change to a new row that is not stored: its insert holds the change from now on, and its entry what came after. */
  const refuseWithInsert = (mutation: PendingMutation<Row<T>>, { after = [], ...times }: Change) => {
    const key = String(mutation.key)
    const kept = entryOfInsert(key)
    if (kept === undefined) return
    intoInsert(mutation as unknown as PendingMutation, times)
    const more = laterOf(after)
    if (more.length > 0) kept.later = [...kept.later ?? [], ...more]
    kept.addresses = [...kept.addresses, ...addressesIn(mutationsOf(after))]
    refused.put(kept)
    setLeft(key)
    throw new NonRetriableError(`${key} is not stored`)
  }

  /**
   * The key this tab has the changed row under. A row it does not have is read first: another tab may have stored it and
   * closed before this one heard of it, and a change of an unknown row would be dropped (THU-1217).
   */
  const keyHere = async (home: Collection<T>, key: string, row: Row<T>): Promise<string> => {
    if (stored.has(key)) return key
    // A change made before the row had its new key knows only its first one; the outbox has the address it got.
    const resource = row.resource ?? addressOf(key)
    if (resource === undefined) return key
    let here = [...stored.values()].find(entry => entry.resource === resource)?.key
    if (here === undefined) {
      try {
        const now = await home.read(resource)
        // A change of an earlier page shows the row under its first key here, until it is stored.
        here = isTaken(key) ? key : now.id
        if (here === key) toRekey.add(key)
        keep({ key: here, resource, id: now.id, etag: now.etag, modified: '', ...(row.folder === undefined ? {} : { folder: current(row.folder) }), data: now.data, rest: now.rest })
      }
      catch (error) {
        if (error instanceof LwsError && error.status === 404) return key
        throw error
      }
    }
    if (here !== key) aliases.set(key, here)
    return here
  }

  /**
   * Creates a row that another version of the binding made. This one writes it a little differently, so when that
   * version stored it already, the server refuses the key: it saw another request with it. A row whose address is known
   * is read; one whose answer was lost is looked for. One that was changed since is not recognised, and is made once
   * more.
   */
  const createMoved = async (into: Collection<T>, key: string, row: Row<T>, create: (idempotencyKey: string) => Promise<Entity<T>>, idempotencyKey: string): Promise<Entity<T>> => {
    // Stored by an earlier try, which stopped at a later row of the same change.
    const address = stored.get(current(key))?.resource ?? addressOf(key)
    const known = address === undefined ? undefined : await readUnlessGone(into, address)
    if (known !== undefined) return known
    try {
      return await create(idempotencyKey)
    }
    catch (error) {
      // A document the shape refuses is a 422 too, and says what is wrong with it.
      if (!(error instanceof LwsError) || error.status !== 422 || (error.problem.violations ?? []).length > 0) throw error
      const waiting = await executor.peekOutbox()
      const others = otherRows(waiting)
      const alikes = (await into.list()).filter(entity => !others.has(entity.resource) && alike(row, entity.data))
      // One that a waiting change names is more likely another row. It can be this one too: another tab may have read
      // it from the server and changed or removed it there.
      const named = namedBy(waiting, key)
      return alikes.find(entity => !named.has(entity.resource)) ?? alikes[0] ?? create(`${idempotencyKey}.moved`)
    }
  }

  const readUnlessGone = (from: Collection<T>, resource: string): Promise<Entity<T> | undefined> =>
    from.read(resource).catch((error: unknown) => {
      if (error instanceof LwsError && error.status === 404) return undefined
      throw error
    })

  /** The addresses of rows made here whose address is known: none of them is a row that is looked for. */
  const otherRows = (waiting: OfflineTransaction[]): Set<string> => new Set([
    ...aliases.values(),
    ...[...stored.values()].filter(entry => entry.key.startsWith('urn:uuid:')).map(entry => entry.resource),
    ...waiting.flatMap(change => (change.metadata as { addresses?: [string, string][] } | undefined)?.addresses ?? []).map(([, address]) => address),
  ])

  /** The addresses of the rows that waiting changes are about, other than the row with this key. */
  const namedBy = (waiting: OfflineTransaction[], key: string): Set<string | undefined> => new Set(waiting
    .flatMap(change => change.mutations.filter(mutation => mutation.key !== key))
    .map(mutation => stored.get(current(String(mutation.key)))?.resource ?? (mutation.original as Partial<Row<T>>).resource))

  /** Whether the server has this idempotency key with another request, which it stored. */
  const isKeyTaken = (error: unknown): boolean => error instanceof LwsError && error.status === 422 && /idempotency-key/i.test(error.problem.detail ?? '')

  /**
   * Finds a new row that was stored with its key as it was before it was changed here: an earlier try, or another tab, sent
   * it so. The same request with the same key answers where it is.
   */
  const storedBefore = async ([was, ...others]: Row<T>[], create: (as: Row<T>) => Promise<Entity<T>>): Promise<{ entity: Entity<T>, was: Row<T> } | undefined> => {
    if (was === undefined) return undefined
    try {
      return { entity: await create(was), was }
    }
    catch (error) {
      if (!isRefusal(error)) throw error
      return storedBefore(others, create)
    }
  }
  const isRefusal = (error: unknown) => (error instanceof LwsError && error.status === 422) || error instanceof ClientViolationError || error instanceof ShapeMismatchError

  /** The new rows that this page stored with all their properties: a try again of their batch leaves them as they are. */
  const wholeRows = new Set<string>()

  /** Stores a new row, and keys it anew by its resource once nothing else of it is queued. */
  const insertStored = async (home: Collection<T>, key: string, row: Row<T>, change: Change) => {
    const into = home.in(containerOf(home, row.folder))
    const first = neverSent.delete(key)
    const { id, earlier = [] } = change.create ?? { id: change.idempotencyKey }
    const gone = new Set<Entity<T>>()
    const create = async (as: string, { data, rest }: Row<T> = row) => {
      const values = toAddresses(data as Record<string, unknown>)
      // An earlier try may have written the details, and someone may have changed them since: see asSentBefore.
      const sent = first ? values : Object.fromEntries(Object.entries(values).filter(([name]) => !binding.details.includes(name)))
      const created = await into.create(sent as T, { idempotencyKey: as, ...(rest === undefined ? {} : { rest }) })
      if (first) return created
      // An earlier try may have stored it, and someone may have changed it since: the answer then has the ETag of now,
      // but not the values. Kept with the values sent here, a later change would write over the other person's.
      const now = await readUnlessGone(into, created.resource)
      if (now === undefined) gone.add(created)
      return now ?? created
    }
    const store = async (as: string): Promise<{ entity: Entity<T>, was: Row<T> }> => {
      const made = (change.moved ? createMoved(into, key, row, create, as) : create(as)).then(entity => ({ entity, was: row }))
      const found = await made.catch(async (error: unknown) => {
        const before = isKeyTaken(error) ? await storedBefore(earlier, was => create(as, was)) : undefined
        if (before === undefined) throw error
        return before
      })
      // Stored by an earlier try and removed since. The person asked for it again after that, so it is made anew, by
      // every tab with the same next key. Without that, the next read takes the row away.
      return gone.has(found.entity) && change.creates !== undefined ? store(`${as}.anew`) : found
    }
    const { entity, was } = await store(id)
    const folder = row.folder === undefined ? undefined : current(row.folder)
    // The answer to an earlier try was lost, and a read brought the row meanwhile: it is this one.
    const twin = [...stored.values()].find(entry => entry.resource === entity.resource && entry.key !== key)
    if (twin !== undefined) {
      stored.delete(twin.key)
      applyRows([{ type: 'delete', row: rowOf(twin) }])
    }
    keep({ key, resource: entity.resource, id: entity.id, etag: entity.etag, modified: '', folder, data: entity.data, rest: entity.rest })
    toRekey.add(key)
    // As the person changed it since in another tab, it still waits for them.
    if (newerInsert(key, change) === undefined) cleared(key)
    else setStatus([key], 'failed')
    showTwins()
    tabOutbox?.noteStored(key, entity.resource)
    await keepInRefused(key, entity.resource)
    if (first || gone.has(entity)) wholeRows.add(key)
    // With the rest still to send, a later page has to know that it is stored: its try can be refused.
    if (!wholeRows.has(key) || queued.size > 1 || (queued.get(key) ?? 0) > 1 || executor.getPendingCount() > 1) await tabOutbox?.keepAddress(key, entity.resource)
    await restStored(home, key, row, entity.data, change, was)
  }

  /** Stores what is not there yet of a new row that an earlier try stored: what was changed since, and its details. */
  const restStored = async (home: Collection<T>, key: string, row: Row<T>, now: T, change: Change, was = change.create?.earlier?.[0] ?? row) => {
    if (wholeRows.has(key)) return
    await changeStored(home, key, row, asSentBefore(now, was, [row, ...change.create?.earlier ?? []]), change)
    wholeRows.add(key)
  }

  /**
   * What an earlier try stored of a new row, to compare the row with. A value that one of the tries sent is from this
   * device. Any other is from someone else: it took the place of what `was` stored. Whether a try got to the details is
   * not known, so before such a detail there was nothing.
   */
  const asSentBefore = (entity: T, was: Row<T>, tries: Row<T>[]): Record<string, unknown> => {
    const now = toKeys(entity) as Record<string, unknown>
    const names = new Set([...Object.keys(now), ...tries.flatMap(({ data }) => Object.keys(data as Record<string, unknown>))])
    return Object.fromEntries([...names].map((name) => {
      const sent = tries.map(({ data }) => (data as Record<string, unknown>)[name])
      const place = sent.findIndex(value => same(asRead(value), asRead(now[name])))
      if (place === -1) return [name, binding.details.includes(name) ? undefined : (was.data as Record<string, unknown>)[name]]
      return [name, place === 0 ? sent[0] : now[name]]
    }))
  }

  /** Stores what this device wants else in a new row that turned out to be stored as `original`. */
  const changeStored = async (home: Collection<T>, key: string, row: Row<T>, original: Record<string, unknown>, change: Change) => {
    const mine = changedFrom(original, row.data as Record<string, unknown>)
    if (Object.keys(mine).length === 0) return
    const sent: Sent = { write: { key, kind: 'update', wanted: row }, redo: updateOf(key, mine, original), change }
    try {
      await updateStored(home, key, mine, original, sent)
    }
    catch (error) {
      if (error instanceof RetryableError || error instanceof NonRetriableError) throw error
      classify(error, sent)
    }
  }

  /** The properties that differ from `before` to `after`. `undefined` removes one. */
  const changedFrom = (before: Record<string, unknown>, after: Record<string, unknown>): Partial<Record<keyof T & string, unknown>> => {
    const changes: Record<string, unknown> = {}
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!same(before[name], after[name])) changes[name] = after[name]
    }
    return changes as Partial<Record<keyof T & string, unknown>>
  }

  /** The properties this mutation changed, from the row before it to the row after. */
  const changesOf = (mutation: PendingMutation<Row<T>>): Partial<Record<keyof T & string, unknown>> =>
    changedFrom(((mutation.original as Row<T>).data ?? {}), (mutation.modified.data ?? {}))

  /** This device's changes on top of what is stored now. A property both sides changed stays stored unless `onConflict` says mine. */
  const mergeMine = (key: string, original: Record<string, unknown>, theirs: Record<string, unknown>,
    mine: Partial<Record<keyof T & string, unknown>>, kept: Record<string, unknown>): Record<string, unknown> => {
    const merged: Record<string, unknown> = { ...theirs }
    for (const [name, value] of Object.entries(mine)) {
      const changedThere = !same(original[name], theirs[name])
      if (changedThere && !same(value, theirs[name])) {
        const answer = options.onConflict?.({ key, property: name as keyof T & string, base: original[name], mine: value, theirs: theirs[name] })
        // Without an answer the stored value stays and the row is marked; 'theirs' keeps it without a mark.
        if (answer === undefined) kept[name] = value
        if (answer !== 'mine') continue
      }
      if (value === undefined) delete merged[name]
      else merged[name] = value
    }
    return merged
  }

  /**
   * Stores this device's changes. `original` is the row as this device saw it when the change was made: the base of
   * the merge, so a value another writer stored in the meantime is a conflict and is never overwritten silently.
   */
  const updateStored = async (home: Collection<T>, key: string, mine: Partial<Record<keyof T & string, unknown>>, original: Record<string, unknown>, { write, change }: Sent, whole = false) => {
    const base = stored.get(key)
    const refuseGone = (): never => {
      drop(key)
      refuse({ ...write, status: 404, detail: DELETED_ELSEWHERE }, [], change, toPatch(mine))
      throw new NonRetriableError(`${key} was deleted`)
    }
    if (base === undefined) {
      // A row with an address was just read, and is not there: an earlier change of it can have been told that already.
      if ((write.wanted?.resource ?? addressOf(key)) !== undefined) return refuseGone()
      refuse({ ...write, detail: 'This was not stored, so it cannot be changed.' }, [], change)
      throw new NonRetriableError(`${key} is not stored`)
    }
    const kept: Record<string, unknown> = {}
    const attempt = async (latest: Stored<T>, left: number): Promise<void> => {
      if (left === 0) {
        setStatus([key], 'waiting')
        throw new RetryableError(`${key} kept changing while it was saved`)
      }
      const theirs = toKeys(latest.data) as Record<string, unknown>
      const merged = mergeMine(key, original, theirs, mine, kept)
      if (same(merged, theirs)) {
        // Nothing left to write: either the server already holds it, or the stored values won.
        keep(latest)
        storedNextTo(key, mine, kept, change)
        settle(key, kept, whole ? 'whole row' : Object.keys(mine), change)
        return
      }
      try {
        const entity = await home.update(entityOf(latest), toAddresses(merged) as T)
        // The rest as written: nested nodes now match the values just stored (THU-800).
        const { rest: _before, ...stays } = latest
        keep({ ...stays, etag: entity.etag, modified: '', data: entity.data, ...(entity.rest === undefined ? {} : { rest: entity.rest }) })
        storedNextTo(key, mine, kept, change)
        settle(key, kept, whole ? 'whole row' : Object.keys(mine), change)
      }
      catch (error) {
        if (error instanceof LwsError && error.status === 412) {
          // Someone stored it first. Read what is there and merge again.
          const now = await home.read(latest.resource)
          const next = { ...latest, id: now.id, etag: now.etag, modified: '', data: now.data, rest: now.rest }
          keep(next)
          return attempt(next, left - 1)
        }
        if (error instanceof LwsError && error.status === 404) return refuseGone()
        throw error
      }
    }
    if (base.other) {
      // Another version of the binding read it, so a property this one names may still be in its rest.
      const { other: _other, ...row } = base
      const now = await readUnlessGone(home, base.resource)
      // Not left to the write: when both sides changed the same, there is none, and the change would be gone (THU-1422).
      if (now === undefined) return refuseGone()
      const next = { ...row, id: now.id, etag: now.etag, data: now.data, rest: now.rest }
      keep(next)
      return attempt(next, 4)
    }
    // Another tab, or this page before it was opened again, may have made the change on a newer row than this one has:
    // that is no change by someone else. Nor is it stored already when it puts back what the older row has (THU-1361).
    const held = toKeys(base.data) as Record<string, unknown>
    const differs = Object.keys(mine).some(name => !same(original[name], held[name]))
    if (!differs) return attempt(base, 4)
    const now = await home.readIfChanged(base.resource, base.etag).catch((error: unknown) => {
      // As above.
      if (error instanceof LwsError && error.status === 404) return refuseGone()
      throw error
    })
    if (now === 'unchanged') return attempt(base, 4)
    const next = { ...base, id: now.id, etag: now.etag, modified: '', data: now.data, rest: now.rest }
    keep(next)
    return attempt(next, 4)
  }

  /**
   * Answers whether a stored version of a row is the one the person removed. A property may also be as it was before a
   * change of this device that was refused: nobody else changed it. What the binding does not know (`rest`) counts too,
   * but for what it says of nested nodes after a change of this device, which may have altered that, and for a row that
   * was not stored yet. A row that another version of the binding removed was on the screen without the properties that
   * only this one knows (`moved`).
   */
  const asRemoved = (row: Row<T>, { etag, before }: Removal, moved?: true) => (now: { etag: string, data: T, rest?: Rest }): boolean => {
    if (now.etag === etag) return true
    const outside = (rest: Rest = {}) => Object.entries(rest).filter(([name]) => before === undefined || name !== NESTED)
    if (row.resource !== undefined && !moved && !same(outside(row.rest), outside(now.rest))) return false
    const seen = toAddresses((row.data ?? {}))
    const earlier = (before ?? []).map(patch => toAddresses(fromPatch(patch)))
    return Object.entries(changedFrom(seen, now.data as Record<string, unknown>)).every(([name, value]) =>
      (moved && !(name in seen)) || [seen, ...earlier.filter(values => name in values)].some(values => same(asRead(values[name]), asRead(value))))
  }

  /**
   * A value as it compares after it was stored: an empty one is read back as nothing, or the other way round. A file's
   * metadata keeps no order in a list and no value twice.
   */
  const asRead = (value: unknown): unknown => {
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return undefined
    return binding.checkEach && Array.isArray(value) ? [...new Set(value.map(String))].sort((one, other) => one.localeCompare(other, 'en')) : value
  }

  /** Removes the row while it is as the person saw it. One that someone changed since stays, and the person decides. */
  const removeStored = async (home: Collection<T>, key: string, isAsSeen: ReturnType<typeof asRemoved>, times: Times, tries = 3): Promise<void> => {
    const latest = stored.get(key)
    const removed = () => {
      drop(key)
      removedAfter(key, times)
      endsLater(key, () => cleared(key))
    }
    if (latest === undefined) return removed()
    /** The row as the server has it now. */
    const readAgain = async (): Promise<Stored<T>> => {
      const now = await home.read(latest.resource)
      const next = { ...latest, id: now.id, etag: now.etag, modified: '', data: now.data, rest: now.rest }
      keep(next)
      return next
    }
    try {
      // Read again first: another tab may have made the change and the removal, on a newer row than this tab has.
      if (!isAsSeen(latest) && !isAsSeen(await readAgain())) {
        endsLater(key, () => recordConflict(key, 'delete', {}, times), { type: 'delete', key }, times)
        return
      }
      await home.remove(entityOf(stored.get(key) ?? latest))
      removed()
    }
    catch (error) {
      if (error instanceof LwsError && error.status === 404) return removed()
      if (error instanceof LwsError && error.status === 412) {
        // Changed after this device last read it.
        if (isAsSeen(await readAgain()) && tries > 0) return removeStored(home, key, isAsSeen, times, tries - 1)
        endsLater(key, () => recordConflict(key, 'delete', {}, times), { type: 'delete', key }, times)
        return
      }
      throw error
    }
  }

  /**
   * Tells the other changes of the row that were not sent, because one before them in their batch was refused, that this
   * one is stored. To a later one nobody else changed the row: it was made before this one could be sent again
   * (THU-1361). An earlier one leaves out what this one set, and keeps the rest (THU-1369).
   */
  const storedNextTo = (key: string, mine: Record<string, unknown>, kept: Record<string, unknown>, times: Times) => {
    const names = Object.keys(mine)
    tellLater(key, (one, redo) => {
      const { seen } = one
      const when = (name: string) => redo.type === 'delete' ? one.made : timeOf(one, name)
      const before = Object.entries(mine).filter(([name]) => !(name in kept) && isBefore(timeOf(times, name), when(name)))
      const newer = names.filter(name => isBefore(when(name), timeOf(times, name)))
      // What the person changed since is what they want: `row` tells it when the row itself is gone.
      const shown = one.row === undefined || newer.length === 0 ? one
        : { ...one, row: { ...one.row, data: withValues(one.row.data, Object.fromEntries(newer.map(name => [name, mine[name]]))) } }
      const next = seen === undefined || before.length === 0 ? shown : { ...shown, seen: { ...seen, before: [...seen.before ?? [], toPatch(toAddresses(Object.fromEntries(before)))] } }
      if (redo.type === 'delete') {
        // Changed after the removal, maybe to what the row showed then: the person decides, as about any other change.
        const { seen: _seen, ...changed } = next
        return [newer.length === 0 ? next : changed]
      }
      const patch = lessOf(redo.patch, newer)
      return Object.keys(fromPatch(patch)).length === 0 ? [] : [{ ...next, redo: { ...redo, patch } }]
    })
  }

  /** The person removed the row: what they changed on it before that, and that was not sent, is over (THU-1422). */
  const removedAfter = (key: string, times: Times) => tellLater(key, one => isBefore(times.made, one.made) ? [one] : [])

  /** Changes what is left of the changes of a row that were not sent, here and on the device. */
  const tellLater = (key: string, tell: (one: Later<T>, redo: Extract<Redo<T>, { type: 'update' | 'delete' }>) => Later<T>[]) => {
    const isOfRow = ({ redo }: Later<T>) => (redo.type === 'update' || redo.type === 'delete') && current(redo.key) === key
    const told = (one: Later<T>): Later<T>[] => isOfRow(one) ? tell(one, one.redo as Extract<Redo<T>, { type: 'update' | 'delete' }>) : [one]
    const entries = [...failures.values(), ...[...hidden.values()].flat().flatMap(({ failed }) => failed ?? [])].map(({ kept: entry }) => entry)
    for (const entry of new Set(entries)) {
      if (!entry.later?.some(isOfRow)) continue
      entry.later = entry.later.flatMap(told)
      refused.change(entry.id, one => one.later === undefined ? one : { ...one, later: one.later.flatMap(told) })
    }
  }

  /**
   * Takes out of an earlier change of the row, which still waits for the person, what a newer one stored: trying the
   * earlier one again would put the older value back (THU-1369).
   */
  const leaveToStored = (key: string, names: string[]) => {
    const now = stored.get(key)
    if (now === undefined) return
    const theirs = toKeys(now.data) as Record<string, unknown>
    const values = Object.fromEntries(names.map(name => [name, theirs[name]]))
    const shown = (row: Row<T>): Row<T> => ({ ...row, data: withValues(row.data, values) })
    const failed = failures.get(key)
    if (failed !== undefined && updateIn(failed.kept) !== undefined) {
      const { kept } = failed
      const rest = (entry: Kept<T>) => ({
        redo: entry.redo.map(one => one.type !== 'update' ? one : { ...one, patch: lessOf(one.patch, names), ...(one.base === undefined ? {} : { base: lessOf(one.base, names) }) }),
        failures: entry.failures.map(failure => failure.wanted === undefined ? failure : { ...failure, wanted: shown(failure.wanted) }),
      })
      Object.assign(kept, rest(kept))
      failures.set(key, { failure: kept.failures.find(failure => failure.key === failed.failure.key) ?? failed.failure, kept })
      refused.change(kept.id, entry => ({ ...entry, ...rest(entry) }))
    }
    const asked = conflicts.get(key)
    if (asked?.kind !== 'update') return
    const mine = fromPatch(lessOf(toPatch(asked.mine), names)) as KeptConflict<T>['mine']
    const wanted = asked.about.wanted === undefined ? {} : { wanted: shown(asked.about.wanted) }
    conflicts.set(key, { ...asked, mine, about: { ...asked.about, ...wanted } })
    refused.change(asked.at[0], entry => entry.conflict === undefined ? entry : { ...entry, conflict: { ...entry.conflict, mine: toPatch(mine), ...wanted } })
  }

  /** The row still waits for the person. */
  const setOpen = (key: string) => setStatus([key], failures.has(key) ? 'failed' : 'conflict')

  /** Whether the person is still to decide on a removal of the row that is newer than this change of it. */
  const waitsForRemoval = (key: string, times: Times): boolean => {
    const [refusedRemoval] = refusedBefore(key)?.redo.filter(redo => redo.type === 'delete' && current(redo.key) === key) ?? []
    return (refusedRemoval !== undefined || conflicts.get(key)?.kind === 'delete') && isBefore(times.made, openOf(key)?.times.made)
  }

  const settle = (key: string, kept: Record<string, unknown>, stores: string[] | 'whole row', times: Times) => {
    // The removal decides on all of the row: nothing of an earlier change is asked next to it (THU-1422).
    if (waitsForRemoval(key, times)) {
      setOpen(key)
      return
    }
    // What the person set again since is still theirs to decide on.
    const newer = stores === 'whole row' ? [] : newerOpen(key, stores, times)
    const over = stores === 'whole row' ? stores : stores.filter(name => !newer.includes(name))
    const lost = Object.fromEntries(Object.entries(kept).filter(([name]) => !newer.includes(name)))
    if (Object.keys(lost).length > 0) {
      const left = over === 'whole row' ? {} : leftOther(key, over)
      const mine = { ...left, ...lost }
      const open = openOf(key)
      const joined = joinedTimes([[Object.keys(lost), times], ...(open === undefined ? [] : [[Object.keys(left), open.times] as [string[], Times]])])
      endsLater(key, (left = mine) => recordConflict(key, 'update', left, joined), { type: 'update', key, patch: toPatch(mine) }, joined)
    }
    else if (over === 'whole row' || !leavesSome(key, over)) endsLater(key, () => cleared(key))
    else {
      const open = openOf(key)
      const older = over.filter(name => open !== undefined && isBefore(timeOf(open.times, name), timeOf(times, name)))
      if (older.length > 0) leaveToStored(key, older)
      setOpen(key)
    }
  }

  /** What an earlier change of the row, refused or in conflict, wanted for other properties than these: a new question takes it along. */
  const leftOther = (key: string, names: string[]) => {
    const patch = updateIn(refusedBefore(key))?.patch
    const left = { ...conflicts.get(key)?.mine, ...(patch === undefined ? {} : fromPatch(patch)) }
    return Object.fromEntries(Object.entries(left).filter(([name]) => !names.includes(name)))
  }

  const entityOf = (entry: Stored<T>): Entity<T> => ({
    resource: entry.resource, id: nodeOf(entry), etag: entry.etag, data: entry.data,
    ...(entry.rest === undefined ? {} : { rest: entry.rest }),
    raw: { text: '', mediaType: '' },
  })

  /**
   * The addresses of the stored rows and folders these changes name by the key they had before. Another tab may send
   * the changes, after this one closed, and does not know those keys.
   */
  const addressesIn = (mutations: PendingMutation[]): [string, string][] => namedIn(mutations).flatMap(knownAddress)
  const knownAddress = (key: string): [string, string][] => {
    const address = stored.get(current(key))?.resource ?? folderRows.get(current(key))?.container ?? addressOf(key)
    return address === undefined ? [] : [[key, address]]
  }

  /** The rows and folders these changes name by the key they had before they were stored. */
  const namedIn = (mutations: PendingMutation[]): string[] => {
    const values = mutations.flatMap((mutation) => {
      const { folder, data } = mutation.modified as { folder?: string, data?: Record<string, unknown> }
      return [mutation.key as string, folder, ...[...references].map(name => data?.[name])]
    })
    return [...new Set(values)].filter((key): key is string => typeof key === 'string' && key.startsWith('urn:uuid:'))
  }

  /** The first keys of rows and folders that these changes name, and that this tab does not know: not those they make. */
  const unknownIn = (mutations: PendingMutation[]): string[] => {
    const made = new Set(mutations.filter(mutation => mutation.type === 'insert').map(mutation => String(mutation.key)))
    return namedIn(mutations)
      .filter(key => !made.has(key) && !stored.has(current(key)) && !folderRows.has(current(key)) && addressOf(key) === undefined)
  }

  /** Rows made on this page whose create was not sent yet. One from an earlier page may have been. */
  const neverSent = new Set<string>()

  /** How many changes this sync made: the place of the next one among those of the same millisecond. */
  let ordered = 0

  /** The keys of a `batch` under way: its writes join its one transaction. */
  let batched: string[] | undefined

  /** What a transaction has from the one it takes the place of. */
  interface Again {
    /** How many times it is still put back when it could not be sent. */
    retries?: number
    replaces?: KeptKey[]
    /** Given when another tab may send the same change. */
    idempotencyKey?: string
    /** The idempotency key of each new row and folder in it, by key. */
    ids?: Record<string, string>
    /** How each new row and folder in it was sent before, by key. */
    creates?: Record<string, Create<T>>
    /** When the person made the change of each row, by key, for one that is made again. */
    mades?: Map<string, Times>
    /** The rows of which something from before waits for the person, which this does not decide on. */
    besides?: string[]
    /** Given when the person removes a row after they heard that it changed: the stored version is what they decided on. */
    decided?: true
  }

  /** What the person sees of a row at the moment they remove it. */
  const removalOf = (mutation: PendingMutation, decided?: true): Removal => {
    const key = String(mutation.key)
    const shown = (mutation.original as Row<T>).data as Record<string, unknown>
    const held = stored.get(key)
    const isStored = held !== undefined && Object.keys(changedFrom(toAddresses(shown), held.data as Record<string, unknown>)).length === 0
    const before = shownBefore.get(key)?.map(data => changedFrom(shown, data)).filter(changes => Object.keys(changes).length > 0).map(toPatch)
    return { ...(held !== undefined && (isStored || decided) ? { etag: held.etag } : {}), ...(before === undefined ? {} : { before }) }
  }

  const transact = (given: string[], change: (keys: string[]) => void, { retries = 1, replaces = [], idempotencyKey, ids, creates, mades, besides = [], decided }: Again = {}) => {
    if (closed) throw new Error('This sync is closed')
    if (batched !== undefined) {
      batched.push(...given)
      change(batched)
      return
    }
    // A batch fills the list while it runs; a put-back starts it from an empty list again.
    const isBatch = given.length === 0
    const addresses: [string, string][] = []
    const removals: [number, Removal][] = []
    const places: number[] = []
    const eaches: [number, Record<string, number>][] = []
    const transaction = offlineTransaction({ metadata: { addresses, replaces, removals, mades: places, eaches, order: ordered++, ...(ids === undefined ? {} : { ids }), ...(creates === undefined ? {} : { creates }) }, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) })
    const { mutations } = transaction.mutate(() => {
      showOnTop()
      change(given)
    })
    const changed = new Set(mutations.map(mutation => String(mutation.key)))
    // Not a row that a batch adds and removes again, or one that stays as it was: nothing of it is sent (THU-1342).
    // A batch can name a row more than once, and still sends one change of it.
    const keys = [...new Set(given)].filter(key => changed.has(key))
    const untouched = given.filter(key => !changed.has(key))
    untouched.filter(key => !queued.has(key)).forEach(key => shownBefore.delete(key))
    addresses.push(...addressesIn(mutations))
    const now = madeNow()
    const madesHere = new Map(mutations.map(mutation => [String(mutation.key), mades?.get(String(mutation.key)) ?? { made: now }]))
    mutations.forEach((mutation, place) => {
      const { made: at = now, each } = madesHere.get(String(mutation.key))!
      places.push(at)
      if (each !== undefined) eaches.push([place, each])
      if (mutation.type === 'delete') removals.push([place, removalOf(mutation, decided)])
    })
    // One with a key of an earlier try may have been sent, by another tab as well.
    const inserted = mutations.filter(mutation => mutation.type === 'insert').map(mutation => String(mutation.key))
    inserted.forEach(key => idempotencyKey === undefined ? neverSent.add(key) : neverSent.delete(key))
    const mine = new Map(keys.map(key => [key, (made.get(key) ?? 0) + 1]))
    mine.forEach((count, key) => made.set(key, count))
    countQueued(keys, 1)
    setStatus(keys, 'saving')
    // What was refused before stays on the device until the outbox holds this change, which takes its place.
    // But for a new row that was refused while an earlier change of it waits: its insert takes this change too (THU-1422).
    const changesNew = new Set(mutations.filter(({ type }) => type === 'update').map(({ key }) => String(key)).filter(key => !stored.has(key) && failures.get(key)?.kept.redo.some(redo => isInsertOf(redo, key))))
    replaces.push(...given.filter(key => !ending.has(key) && !besides.includes(key) && !changesNew.has(key)).flatMap(forget))
    setStatus(untouched.filter(key => !besides.includes(key) && ['failed', 'conflict'].includes(statuses.get(key) ?? '')), 'synced')
    const kept = `tx:${transaction.id}`
    ownChanges.add(kept)
    unheld.add(kept)
    const replaced = () => {
      onceKept.delete(kept)
      refused.drop(replaces.splice(0))
    }
    onceKept.set(kept, async () => {
      replaced()
      unheld.delete(kept)
      // A row or folder that was stored while this was written: nothing was seen to need its address then.
      const known = new Set(addresses.map(([key]) => key))
      const since = addressesIn(mutations).filter(([key]) => !known.has(key))
      await sequentially(since, async ([key, address]) => tabOutbox?.keepAddress(key, address))
    })
    void transaction.commit().then(() => {
      doneBefore.delete(transaction.id)
      replaced()
      unheld.delete(kept)
      countQueued(keys, -1)
      // An earlier write of the row ended while this one waited: it left the row 'saving'. Or the row got its new key in
      // between, and an earlier attempt left 'waiting' there.
      const now = [...new Set(keys.flatMap(key => [key, current(key)]))]
      setStatus(now.filter(key => !queued.has(key) && !ending.has(key) && ['saving', 'waiting'].includes(statuses.get(key) ?? '')), 'synced')
      keys.forEach(rekeySoon)
    }, (error: unknown) => {
      const done = doneBefore.get(transaction.id)
      doneBefore.delete(transaction.id)
      unheld.delete(kept)
      countQueued(keys, -1)
      // A row of this change that was not sent, with nothing more on its way: a later change of it is compared as any other.
      keys.filter(key => !queued.has(key)).forEach(key => rebase.delete(key))
      // A write that failed after it was sent has its reason on the row's status already. One that never reached the
      // sender (the outbox could not keep it, or the executor stopped) left the row 'saving' with nothing under way,
      // and TanStack DB took the change off the screen: put it back once, and otherwise say it was not saved.
      // Not a row written to since: its later change decides how the row ends, and putting this one back would store
      // the older value after the newer.
      // Without an outbox (a tab that does not lead, or no storage) a write that could not be sent now is not kept
      // either: the row must not go on saying it waits, or that it is saved (THU-1217).
      const unkept = error instanceof RetryableError
      const lost = (status: SyncStatus | undefined) => status === 'saving' || (unkept && status === 'waiting')
      // Nor one that waits for the rest of an earlier batch, which this did not decide on: it is stored, or not sent
      // after the refused one.
      const isEnding = (key: string) => ending.has(key) && (done?.has(key) || (done !== undefined && error instanceof NonRetriableError))
      const stuck = keys.filter(key => lost(statuses.get(key)) && made.get(key) === mine.get(key) && !isEnding(key))
      if (closed) return
      // The later change was made on top of this one, which will never be stored: it is stored on top of the row as it is.
      // Not of a row that was done before another one failed: its later change is compared as any other (THU-1347).
      keys.filter(key => !done?.has(key) && made.get(key) !== mine.get(key) && queued.has(key)).forEach(key => rebase.add(key))
      if (stuck.length === 0) {
        unwritten.delete(kept)
        replaced()
        return
      }
      const failed = (detail: string, redo: Redo<T>[]) => {
        unwritten.delete(kept)
        const lostWrites = new Set(stuck)
        record(mutations.filter(mutation => lostWrites.has(String(mutation.key))).map(mutation => ({ ...writeOf(mutation), detail })), redo, undefined, [], madesHere.get(stuck[0]!) ?? {})
        replaced()
      }
      // This relies on the outbox keeping the order of writes of a row: a later write is sent only after this one ended.
      // A batch is put back whole or not at all: replaying it would write an older value over a row changed since.
      if (isBatch && stuck.length !== keys.length) {
        failed(`${errorText(error)}. Make the change again.`, [])
        return
      }
      if (retries === 0) {
        failed(errorText(error), mutations.map(mutation => redoOf(mutation, creates?.[String(mutation.key)])))
        return
      }
      setTimeout(() => {
        // Until here a close leaves the change itself; from here on it is another one.
        if (closed) return
        unwritten.delete(kept)
        // A batch runs anew and makes its new rows under new keys: the earlier keys name nothing any more.
        if (isBatch) setStatus(stuck, undefined)
        try {
          transact(isBatch ? [] : [...stuck], change, { retries: retries - 1, replaces, ...(idempotencyKey === undefined ? {} : { idempotencyKey }), ...(ids === undefined ? {} : { ids }), ...(creates === undefined ? {} : { creates }), ...(decided === undefined ? {} : { decided }),
            besides, mades: madesHere })
        }
        catch {
          failed(errorText(error), mutations.map(mutation => redoOf(mutation, creates?.[String(mutation.key)])))
        }
      }, 250)
    })
  }

  const batch = (change: () => void, again?: Again) => {
    if (batched !== undefined) {
      change()
      return
    }
    transact([], (keys) => {
      batched = keys
      try {
        change()
      }
      finally {
        batched = undefined
      }
    }, again)
  }

  const insertAgain = (row: Row<T>, again?: Again) => transact([row.key], () => {
    rows.insert(row)
    noteShown(row.key, row.data)
  }, again)
  const addFolderAgain = (folder: Folder, again?: Again) => transact([folder.key], () => folders.insert(folder), again)

  const insert = (data: T, insertOptions: { folder?: string, from?: string } = {}): Row<T> => {
    if (options.anywhere) throw new Error(`This sync reads ${binding.name} wherever it is and has no home to add to`)
    const source = insertOptions.from === undefined ? undefined : stored.get(current(insertOptions.from))
    const rest = source?.rest === undefined ? undefined : restFor(source.rest, source.resource)
    const row: Row<T> = {
      key: `urn:uuid:${crypto.randomUUID()}`,
      ...(insertOptions.folder === undefined ? {} : { folder: current(insertOptions.folder) }),
      data,
      ...(rest === undefined ? {} : { rest }),
    }
    insertAgain(row)
    return row
  }

  const update = (given: string, patch: Partial<Record<keyof T & string, unknown>>, again?: Again) => {
    const key = current(given)
    transact([key], () => {
      noteShown(key, rows.get(key)?.data)
      rows.update(key, draft => {
        const data = draft.data as Record<string, unknown>
        for (const [name, value] of Object.entries(patch)) {
          if (value === undefined) delete data[name]
          else data[name] = value
        }
      })
    }, again)
  }

  const remove = (given: string, again?: Again) => {
    const key = current(given)
    transact([key], () => rows.delete(key), again)
  }

  /** `unseen`: the version the question was about, when the row was not on the screen as the person answered. */
  const useMine = (given: string, unseen?: { etag?: string }) => {
    const key = current(given)
    const kept = conflicts.get(key)
    if (kept === undefined) return
    answered([key])
    const { kind, mine, about } = kept
    const shown = rows.get(key)?.data as Record<string, unknown> | undefined
    const held = stored.get(key)
    const isRemoved = kind === 'delete' && shown === undefined
    const isWaiting = held === undefined && isUnread(key)
    const before = unseen ?? (isWaiting ? { ...(about.etag === undefined ? {} : { etag: about.etag }) } : undefined)
    const answerAgain = () => {
      // Not a later question, which the person has not seen. The same one can be noted anew: a batch is sent again.
      const now = conflicts.get(current(given))
      if (now?.kind === kind && same(now.mine, mine)) useMine(given, before)
    }
    if (isWaiting) {
      onceRead(given, unseen === undefined, answerAgain)
      return
    }
    // Deleted meanwhile, or still there and not fitting its kind: a read tells, and ends the question of a deleted one.
    if (isRemoved && held === undefined) {
      void refresh().catch(() => undefined)
      return
    }
    // Nothing is left to write it to. The app shows that, as for a refused change of such a row.
    if (held === undefined && shown === undefined) {
      record([{ key, kind, status: 404, detail: DELETED_ELSEWHERE, ...(about.wanted === undefined ? {} : { wanted: { ...about.wanted, key } }) }], [], undefined, [], timesOf(kept), kind === 'update' ? toPatch(mine) : undefined)
      return
    }
    // The value still shows for a moment after its change ended: made again then, it would change nothing, and be lost.
    const theirs = held === undefined ? {} : toKeys(held.data) as Record<string, unknown>
    const isShown = isRemoved || (shown !== undefined && Object.entries(mine).some(([name, value]) => same(shown[name], value) && !same(theirs[name], value)))
    // An answer sent behind a waiting change of the row would lose to it, and be asked again without end (THU-1339).
    if (queued.has(key) || isTaken(key) || isShown) {
      again.set(given, answerAgain)
      if (!queued.has(key)) askAgain()
      return
    }
    // Someone changed the row since the question was asked: it stays, now that the person can see the row.
    if (before !== undefined && held?.etag !== before.etag) return
    const mades = kept.made === undefined ? {} : { mades: new Map([[key, timesOf(kept)]]) }
    if (kept.kind === 'delete') remove(key, { decided: true, ...mades })
    else update(key, kept.mine, mades)
  }

  // ---- Freshness --------------------------------------------------------------------------------------------------

  const every = options.refreshEvery ?? 30_000
  const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible'
  let listener: Listener | undefined
  const listening = () => events.live(listener)
  const timer = every > 0 ? setInterval(() => {
    if (visible() && !listening()) void refresh().catch(() => undefined)
  }, every) : undefined

  // ---- Live updates -----------------------------------------------------------------------------------------------

  const events = liveStream(client.lws, { store, given: options.store, locks, base: client.base, persona: client.persona })
  let liveTimer: ReturnType<typeof setTimeout> | undefined
  let soon: ReturnType<typeof setTimeout> | undefined
  let later: ReturnType<typeof setTimeout> | undefined

  /** Changes to rows this device holds, read one by one; anything else waits for a whole read. */
  const heardChanges = new Set<string>()
  let heardOther = false

  const readHeard = async (): Promise<void> => {
    const whole = heardOther || !fresh
    const resources = [...heardChanges]
    heardChanges.clear()
    heardOther = false
    if (whole) {
      clearTimeout(later)
      later = undefined
    }
    // A read under way can have listed the home before this happened, so it does not stand for one that starts now.
    if (reading !== undefined) await reading.catch(() => undefined)
    return whole ? refresh() : readChanged(resources)
  }

  /** Several events in a row are one read. */
  const readSoon = () => {
    if (closed || soon !== undefined) return
    soon = setTimeout(() => {
      soon = undefined
      void readHeard().catch(() => undefined)
    }, 100)
  }

  const holdsResource = (resource: string) => [...stored.values()].some(entry => entry.resource === resource)

  const heard = (event: StorageNotification) => {
    if (holdsResource(event.object) && event.type.length === 1 && event.type[0] === 'Update') heardChanges.add(event.object)
    else heardOther = true
    readSoon()
  }

  const readWholeSoon = () => {
    heardOther = true
    readSoon()
  }

  /** Something of another kind happened. It can still be for this one, so it is read as late as without a stream. */
  const passed = () => {
    if (closed || later !== undefined) return
    later = setTimeout(() => {
      later = undefined
      // A hidden page reads when it shows again.
      if (visible()) readWholeSoon()
    }, every > 0 ? every : PASSED)
  }

  /** Reads only the resources an event named, with `If-None-Match`. A row gone or no longer of this shape leaves. */
  const readChanged = async (resources: string[]): Promise<void> => {
    if (closed || resources.length === 0) return
    const writes = writesDone
    const home = await collection()
    const byResource = new Map([...stored.values()].map(entry => [entry.resource, entry]))
    const read = await inParallel(resources, async (resource): Promise<[string, Stored<T> | 'gone' | undefined]> => {
      const known = byResource.get(resource)
      if (known === undefined) return [resource, undefined]
      try {
        const entity = await home.readIfChanged(resource, known.etag)
        // The listing's stamp is unknown here; the next whole read fills it in with a conditional read.
        return [resource, entity === 'unchanged' ? undefined : { ...known, etag: entity.etag, modified: '', data: entity.data, rest: entity.rest }]
      }
      catch (error) {
        if (error instanceof ShapeMismatchError && error.code === 'unreadable') return [resource, undefined]
        if (error instanceof ShapeMismatchError || (error instanceof LwsError && error.status === 404)) return [resource, 'gone']
        throw error
      }
    })
    const changed = new Map(read.filter(([, entry]) => entry !== undefined) as [string, Stored<T> | 'gone'][])
    if (changed.size === 0 || closed) return
    if (writes !== writesDone || running > 0) {
      owed = true
      return readAfterWrites()
    }
    const rowsNow = [...stored.values()].flatMap(entry => {
      const next = changed.get(entry.resource)
      if (next === 'gone') return []
      return [next ?? entry]
    })
    noteFound(rowsNow, new Set(byResource.keys()))
    adopt({ version: SNAPSHOT_VERSION, rows: [...rowsNow, ...twins], folders: [...folderRows.values()].filter(folder => folder.container !== undefined) })
    saveSoon()
  }

  /**
   * One tab of a browser hears the stream: the one with the page's lock, or without Web Locks the one TanStack elects
   * to send the outbox. It shares what it reads with the others through the device copy. Without a channel to share
   * over, every tab listens.
   */
  let leading: boolean | undefined
  const follows = () => !ownStream && channel !== undefined && leading === false
  let joining = false

  /**
   * Hears the home container, and the whole storage when the type search also finds rows elsewhere. The server only
   * sends what the grant may read.
   */
  const join = async (waited: number): Promise<void> => {
    liveTimer = undefined
    joining = true
    try {
      const home = await collection()
      // A home looked up or remembered with this SDK knows both addresses; one remembered by an earlier one does not.
      const { root, notifications } = home.root === undefined ? await client.lws.storage(client.base, client.persona) : home
      if (closed || follows() || root === undefined || notifications === undefined) return
      const holds = (container: string) => (!options.anywhere && container === home.container) || [...folderRows.values()].some(folder => folder.container === container)
      listener = {
        id,
        kind: slashForm(binding.iri),
        endpoint: notifications,
        topic: home.search === undefined ? home.container : root,
        root,
        shares: channel !== undefined,
        claims: event => holds(event.object) || (event.container !== undefined && holds(event.container)) || holdsResource(event.object),
        heard,
        passed,
        opened: readWholeSoon,
      }
      events.join(listener)
    }
    catch (error) {
      if (closed || follows() || refuses(error)) return
      const next = longer(waited)
      liveTimer = setTimeout(() => void join(next), next)
    }
    finally {
      joining = false
    }
  }
  const leave = () => {
    if (listener !== undefined) events.leave(listener)
    listener = undefined
  }
  const live = options.live ?? true
  const joinSoon = () => {
    if (listener === undefined && liveTimer === undefined && !joining) liveTimer = setTimeout(() => void join(0), 0)
  }
  leadershipChanged = (leader) => {
    leading = leader
    if (!live || closed) return
    if (leader) joinSoon()
    else leave()
  }
  if (live) joinSoon()
  const onVisible = () => {
    if (!visible()) return
    void tabOutbox?.look()
    void refresh().catch(() => undefined)
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  if (typeof window !== 'undefined') window.addEventListener('online', onVisible)

  /** Reads until every row is in: a read that a write crossed is set aside, and the next one has only the rest to do. */
  const readWhole = async (): Promise<void> => {
    if (haveAll || closed) return
    await refresh()
    return readWhole()
  }

  const ready = (async () => {
    await executor.waitForInit().catch(() => undefined)
    await found
    const fromDevice = await loadSnapshot(true)
    outboxRead = true
    await loadRefused().catch(() => undefined)
    markRowsReady()
    markFoldersReady()
    // Without a device copy there is nothing to wait for: the rows come from the server, as before.
    markKnown()
    if (fromDevice) refresh().catch(() => undefined)
    else await readWhole()
  })()
  void rowsReady

  const close = () => {
    if (closed) return
    closed = true
    closing.abort()
    if (timer !== undefined) clearInterval(timer)
    if (liveTimer !== undefined) clearTimeout(liveTimer)
    if (soon !== undefined) clearTimeout(soon)
    if (later !== undefined) clearTimeout(later)
    clearTimeout(settling)
    clearTimeout(afterTimer)
    clearTimeout(doubting)
    leave()
    if (saving !== undefined) clearTimeout(saving)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
    if (typeof window !== 'undefined') window.removeEventListener('online', onVisible)
    channel?.close()
    unsubscribeRows.unsubscribe()
    unsubscribeFolders.unsubscribe()
    // Before the outbox is let go of, so before the next page reads it.
    leaveUnwritten()
    executor.dispose()
  }

  let gone: Promise<void> | undefined
  const disconnect = async (): Promise<void> => {
    disconnecting = true
    await found
    await Promise.all(leaving.values())
    // Where the shape lives is remembered per persona; a disconnect forgets it with the copy.
    await home?.then(found => found.forget()).catch(() => undefined)
    // The outbox before stopping, while the executor still runs, so no pending write is sent after this.
    await executor.clearOutbox().catch(() => undefined)
    await tabOutbox?.clear().catch(() => undefined)
    // The executor has no outbox when the sync was closed before it had one.
    if (outboxStorage !== undefined && leaving.size > 0) await new OutboxManager(outboxStorage, collections).clear().catch(() => undefined)
    // An app that left its page first has closed this sync and its channel: the other tabs hear it over a new one then.
    if (closed && channel !== undefined) {
      sayDisconnected(id)
    }
    else channel?.postMessage(DISCONNECTED)
    close()
    await events.forget(id)
    await Promise.all([store.delete(id), refused.stop()]).catch(() => undefined)
    const others = await forgetOtherVersions(parts, places).catch(() => [])
    // A tab that still runs an earlier version of the app keeps its copy under that version, and hears it there.
    if (channel !== undefined) others.forEach(sayDisconnected)
    stored.clear()
  }

  return {
    rows,
    folders,
    ready,
    get fresh() {
      return fresh
    },
    get live() {
      return listening()
    },
    insert,
    update,
    remove: key => remove(key),
    batch: change => batch(change),
    addFolder(folderTitle) {
      const folder: Folder = { key: `urn:uuid:${crypto.randomUUID()}`, title: folderTitle.trim() }
      folderRows.set(folder.key, folder)
      addFolderAgain(folder)
      return folder
    },
    currentKey: current,
    status: key => statusOf(current(key)),
    conflict(given) {
      const kept = conflicts.get(current(given))
      return kept && { key: kept.key, kind: kept.kind, mine: kept.mine }
    },
    failure(given) {
      const key = current(given)
      const failed = failures.get(key)
      return failed && shownFailure(key, failed)
    },
    failures: () => [...failures].map(([key, failed]) => shownFailure(key, failed)),
    useMine: given => useMine(given),
    retry: given => retry(given),
    dismiss: (given) => {
      const key = current(given)
      answered([key])
      cleared(key)
    },
    onStatus(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    // The scheduler keeps the write it is sending in its pending list, so the running one is already counted (THU-845).
    pending: () => executor.getPendingCount() + ending.size,
    refresh,
    retryNow() {
      void tabOutbox?.look()
      executor.getOnlineDetector().notifyOnline()
    },
    async flush() {
      // Settled means stored, failed, in conflict or waiting for the network: nothing is still being sent.
      const busy = () => running > 0 || unheld.size > 0 || [...statuses.keys()].some(key => statusOf(key) === 'saving')
        || [...others.values()].flat().some(key => statusOf(key) === 'saving') || executor.getRunningCount() > 0
      const settled = async (): Promise<void> => {
        if (closed || !busy()) return
        await new Promise(resolve => setTimeout(resolve, 10))
        return settled()
      }
      await settled()
    },
    // A second call answers with the first: by then a tab opened since may keep a copy of its own.
    disconnect: () => gone ??= disconnect(),
    close,
  }
}

/** Tells the open tabs of a sync that it is disconnected, over a channel of its own. */
function sayDisconnected(name: string): void {
  const channel = new BroadcastChannel(name)
  channel.postMessage(DISCONNECTED)
  channel.close()
}

/** The same election, held once `found` settles: the leader reads the outbox at once. */
function leadsAfter(found: Promise<unknown>, election: LeaderElection | undefined): LeaderElection | undefined {
  return election && {
    requestLeadership: () => found.then(() => election.requestLeadership()),
    releaseLeadership: () => election.releaseLeadership(),
    isLeader: () => election.isLeader(),
    onLeadershipChange: callback => election.onLeadershipChange(callback),
  }
}

/** The leader election to use, or none (TanStack's own pick, where neither Web Locks nor BroadcastChannel exists). */
function withLeader(election: LeaderElection | undefined): { leaderElection?: LeaderElection } {
  return election === undefined ? {} : { leaderElection: election }
}

/** The page's Web Locks, if it has them. Some environments, happy-dom among them, define `navigator.locks` as null. */
function webLocks(): LockManager | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { locks?: LockManager | null }).locks ?? undefined
}

/** Elects a leading tab for this sync alone, under a lock or channel named after it. */
function defaultLeader(scope: string): LeaderElection | undefined {
  const name = leaderName(scope)
  if (webLocks() !== undefined && WebLocksLeader.isSupported()) return new WebLocksLeader(name)
  if (BroadcastChannelLeader.isSupported()) return new BroadcastChannelLeader(name)
  return undefined
}

/** The outbox to use, or none (TanStack's own pick). */
function withOutbox(storage: StorageAdapter | undefined): { storage?: StorageAdapter } {
  return storage === undefined ? {} : { storage }
}

function defaultOutbox(): StorageAdapter | undefined {
  if (typeof indexedDB !== 'undefined') return new IndexedDBAdapter('hypersona-outbox', 'transactions')
  if (typeof localStorage !== 'undefined') return new LocalStorageAdapter('hypersona-outbox:')
  return undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The changes an outbox held, each at a time of its own, in the order they were made. The executor sorts them by the
 * millisecond, and those of the same one come back in any order: a change to a new row was then sent before the row,
 * and lost (THU-1242). One that an SDK before this stored has no place among them, and keeps the one it is read in.
 *
 * Times only move back, never forward: a change made later may build on these, and keeps the time it has.
 */
function inOrder(changes: OfflineTransaction[]): OfflineTransaction[] {
  const place = (change: OfflineTransaction) => (change.metadata as { order?: number } | undefined)?.order ?? 0
  let next = Infinity
  return changes
    .toSorted((one, two) => one.createdAt.getTime() - two.createdAt.getTime() || place(one) - place(two))
    .reduceRight<OfflineTransaction[]>((later, change) => {
      next = Math.min(change.createdAt.getTime(), next - 1)
      later.push({ ...change, createdAt: new Date(next) })
      return later
    }, [])
    .reverse()
}

/** The place of a change the outbox holds, as `inOrder` reads it; 0 for anything else that is kept there. */
function placeOf(kept: string | null): number {
  try {
    return (JSON.parse(kept ?? '{}') as { metadata?: { order?: number } }).metadata?.order ?? 0
  } catch {
    return 0
  }
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function defaultStore(): DeviceStore {
  if (typeof indexedDB !== 'undefined') return new IndexedDBAdapter('hypersona-sync', 'copies')
  if (typeof localStorage !== 'undefined') return new LocalStorageAdapter('hypersona-sync:')
  const memory = new Map<string, string>()
  return {
    get: key => Promise.resolve(memory.get(key) ?? null),
    set: (key, value) => {
      memory.set(key, value)
      return Promise.resolve()
    },
    delete: (key) => {
      memory.delete(key)
      return Promise.resolve()
    },
  }
}

/**
 * The node a stored row describes. A device copy made before rows kept their `id` has only the key: an absolute IRI
 * key (a `urn:uuid:` or the resource) is the node, and anything else is a blank node label (`b0`) that named nothing,
 * so the node is the resource itself.
 */
function nodeOf(entry: { key: string, resource: string, id?: string }): string {
  if (entry.id !== undefined) return entry.id
  return /^[a-z][a-z0-9+.-]*:/i.test(entry.key) ? entry.key : entry.resource
}
