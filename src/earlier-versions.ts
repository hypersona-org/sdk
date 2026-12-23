/**
 * What an app left on the device under another version of the same kind. A sync keeps its copy and its unsent changes
 * under a name that holds the version of its shape, so an app that moved from `todo@1.4.0` to `todo@1.5.0`, or to the
 * other address of the package, opened an empty sync: changes made offline just before the update were never sent, and
 * a disconnect left the older copy on the device (THU-1239). Here a sync that opens takes over what it finds under
 * another version, and a disconnect removes that too.
 */
import type { StorageAdapter } from '@tanstack/offline-transactions'
import { moveRefused, refusedName } from './refused.js'
import { compatibleWith } from './shape-iri.js'
import { closedQueue, leaderName, queueOf, scoped, sequentially } from './tab-outbox.js'

/** The parts of a sync's name: the Hypersona, the persona, the shape and the title of the container. */
export type SyncParts = [base: string, persona: string, iri: string, title: string]
/** The stores a sync uses. One that cannot list its keys only shows what the outbox names. */
interface Places {
  store: Pick<StorageAdapter, 'get' | 'set' | 'delete'> & { keys?: () => Promise<string[]> }
  outbox: StorageAdapter | undefined
  locks: LockManager | undefined
}

/** The name a sync keeps its copy, its outbox and its locks under. */
export function syncName(parts: SyncParts): string {
  return `hypersona ${JSON.stringify(parts)}`
}

/** The name the sync `name` keeps its event subscription under. */
export function liveName(name: string): string {
  return `${name} live`
}

/** The names of syncs of the same kind, persona and container that another version of the shape left something under. */
async function otherVersions(parts: SyncParts, { store, outbox }: Places): Promise<string[]> {
  const [base, persona, iri, title] = parts
  const before = `hypersona ${JSON.stringify([base, persona]).slice(0, -1)},"`
  const after = `",${JSON.stringify(title)}]`
  const nameIn = (key: string): string | undefined => {
    if (!key.startsWith(before)) return undefined
    const end = key.indexOf('"', before.length)
    if (end < 0 || !key.startsWith(after, end) || !compatibleWith(key.slice(before.length, end), iri)) return undefined
    return key.slice(0, end + after.length)
  }
  const keys = [...await store.keys?.() ?? [], ...await outbox?.keys() ?? []]
  const names = new Set(keys.flatMap(key => nameIn(key) ?? []))
  names.delete(syncName(parts))
  return [...names]
}

/** Takes over what closed tabs kept under another version. What an open tab still uses stays, until a later page opens. */
export async function takeOverOtherVersions(parts: SyncParts, places: Places): Promise<void> {
  const name = syncName(parts)
  await sequentially(await otherVersions(parts, places), async (other) => {
    // The changes first: a page that closes in between leaves the copy for the next one.
    if (places.outbox !== undefined) await takeChanges(other, name, places.outbox, places.locks)
    await whenClosed(other, places.locks, () => takeCopy(other, name, places))
  })
}

/** Runs `step` when no open tab holds the queue. Without Web Locks nothing tells, and it runs. */
async function whenClosed(queue: string, locks: LockManager | undefined, step: () => Promise<void>): Promise<void> {
  if (locks === undefined) return step()
  await locks.request(leaderName(queue), { ifAvailable: true }, async (lock) => {
    if (lock !== null) await step()
  })
}

/** Runs `step` with the lock of an open tab on the queue, whose name no other tab knows yet. */
async function holding(queue: string, locks: LockManager | undefined, step: () => Promise<void>): Promise<void> {
  if (locks === undefined) return step()
  await locks.request(leaderName(queue), step)
}

/** Moves the changes to where a closed tab of this version would have left them; from there they are sent as those are. */
async function takeChanges(other: string, name: string, outbox: StorageAdapter, locks: LockManager | undefined): Promise<void> {
  const queues = new Set((await outbox.keys()).flatMap(key => queueOf(key, other) ?? []))
  await sequentially([...queues], queue => whenClosed(queue, locks, async () => {
    const to = locks === undefined ? name : closedQueue(name)
    // Another tab that opens now takes over what no tab holds: not before all of it is there.
    await holding(to, locks, () => move(queue, to))
  }))

  async function move(queue: string, to: string): Promise<void> {
    const keys = (await outbox.keys()).filter(key => queueOf(key, other) === queue)
    const moved = await Promise.all(keys.map(async key => ({ key, text: await outbox.get(key) })))
    // The addresses first, as another tab may take the changes over while they arrive.
    moved.sort((one, two) => Number(isChange(one.text)) - Number(isChange(two.text)))
    // All are kept here before any is removed there: a page that closes in between leaves them twice, under the same
    // idempotency key, and never not at all.
    await sequentially(moved, async ({ key, text }) => {
      if (text !== null) await outbox.set(to + key.slice(queue.length), renamed(text, other, name))
    })
    await sequentially(keys, key => outbox.delete(key))
  }
}

/** Next to the changes, which are JSON, the outbox holds bare addresses. */
function isChange(text: string | null): boolean {
  return text?.startsWith('{') ?? false
}

/** A stored change, naming the collections of this version and marked as another version's. An address that is kept next to the changes stays as it is. */
function renamed(text: string, other: string, name: string): string {
  const change = isChange(text) ? parsed<{ keys?: string[], metadata?: object, mutations?: { collectionId: string, globalKey: string }[] }>(text) : undefined
  if (change === undefined) return text
  // TanStack names a row by a key that holds the collection's name as JSON.
  const inKey = (key: string) => key.replace(JSON.stringify(other).slice(1, -1), () => JSON.stringify(name).slice(1, -1))
  return JSON.stringify({
    ...change,
    metadata: { ...change.metadata, moved: true },
    ...(change.keys === undefined ? {} : { keys: change.keys.map(inKey) }),
    ...(change.mutations === undefined ? {} : {
      mutations: change.mutations.map(mutation => ({
        ...mutation,
        collectionId: mutation.collectionId.replace(other, () => name),
        globalKey: inKey(mutation.globalKey),
      })),
    }),
  })
}

/** The copy, unless this version has one. Its rows were read by another binding, so each is marked to be read again. */
async function takeCopy(other: string, name: string, { store, locks }: Places): Promise<void> {
  const text = await store.get(other)
  if (text !== null && await store.get(name) === null) {
    const copy = parsed<{ rows?: object[] }>(text)
    if (Array.isArray(copy?.rows)) await store.set(name, JSON.stringify({ ...copy, rows: copy.rows.map(row => ({ ...row, modified: '', other: true })) }))
  }
  const live = await store.get(liveName(other))
  if (live !== null && await store.get(liveName(name)) === null) await store.set(liveName(name), live)
  await moveRefused(store, other, name, locks)
  await store.delete(other)
  await store.delete(liveName(other))
}

/** Removes what every other version keeps here, as a disconnect does, and answers which there were. */
export async function forgetOtherVersions(parts: SyncParts, places: Places): Promise<string[]> {
  const others = await otherVersions(parts, places)
  await sequentially(others, async (other) => {
    if (places.outbox !== undefined) await scoped(places.outbox, other).clear()
    await places.store.delete(other)
    await places.store.delete(liveName(other))
    await places.store.delete(refusedName(other))
  })
  return others
}

function parsed<J>(text: string): J | undefined {
  try {
    return JSON.parse(text) as J
  }
  catch {
    return undefined
  }
}
