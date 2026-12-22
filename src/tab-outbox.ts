/**
 * The outbox of one tab. TanStack's executor gives an outbox only to the one tab that leads; a change made in another
 * tab was sent at once and dropped when that failed, so a change made offline there was lost (THU-1217). Here every tab
 * keeps an outbox of its own, held under a Web Lock for as long as the tab is open. When a tab closes with changes left
 * in it, the lock is free, and another tab, or the next page that opens, moves them into its own outbox and sends them.
 *
 * The first tab keeps its changes where the SDK always has, under the lock the SDK always took, so changes left by an
 * earlier version are found, and a tab that still runs one is left alone.
 */
import type { LeaderElection, StorageAdapter } from '@tanstack/offline-transactions'

/** How often an open tab looks for changes that a closed one left. */
const LOOK_EVERY = 10_000
const TAB = 'tab '
/** What the executor puts before the id of a change it stores. */
const CHANGE = 'tx:'

/** The name of the lock, or channel, a sync's leading tab holds. */
export function leaderName(scope: string): string {
  return `hypersona-leader ${scope}`
}

/** A view of `adapter` that only sees, and only clears, the keys under the scope. */
export function scoped(adapter: StorageAdapter, scope: string | (() => string)): StorageAdapter {
  const prefix = () => `${typeof scope === 'string' ? scope : scope()}|`
  const keys = async () => {
    const mine = prefix()
    return (await adapter.keys()).filter(key => key.startsWith(mine)).map(key => key.slice(mine.length))
  }
  return {
    get: key => adapter.get(prefix() + key),
    set: (key, value) => adapter.set(prefix() + key, value),
    delete: key => adapter.delete(prefix() + key),
    keys,
    clear: async () => {
      await sequentially(await keys(), key => adapter.delete(prefix() + key))
    },
  }
}

/** Runs `step` for each item in turn, each after the one before has finished. */
export function sequentially<I>(items: I[], step: (item: I, index: number) => Promise<void>): Promise<void> {
  return items.reduce<Promise<void>>((before, item, index) => before.then(() => step(item, index)), Promise.resolve())
}

/** To the executor, a tab with an outbox of its own is always the leader of it. */
export class TabOutbox implements LeaderElection {
  readonly storage: StorageAdapter
  private readonly listeners = new Set<(leading: boolean) => void>()
  private readonly held: (() => void)[] = []
  /** The changes in this tab's outbox, by the executor's id. */
  private readonly kept = new Set<string>()
  private readonly adapter: StorageAdapter
  private readonly scope: string
  private readonly locks: LockManager
  private readonly beforeTaking: () => Promise<unknown>
  private timer: ReturnType<typeof setInterval> | undefined
  private mine: string
  private leading = false
  private closed = false
  private looking: Promise<void> | undefined

  /** `beforeTaking` runs before this tab sends what another one left: the rows it changes may be new to this tab. */
  constructor(adapter: StorageAdapter, scope: string, locks: LockManager, beforeTaking: () => Promise<unknown>) {
    this.adapter = adapter
    this.scope = scope
    this.locks = locks
    this.beforeTaking = beforeTaking
    this.mine = scope
    const queue = scoped(adapter, () => this.mine)
    this.storage = {
      ...queue,
      keys: async () => {
        const keys = await queue.keys()
        keys.forEach(key => this.note(key, true))
        return keys
      },
      set: (key, value) => {
        this.note(key, true)
        return queue.set(key, value)
      },
      delete: async (key) => {
        await queue.delete(key)
        this.note(key, false)
      },
    }
  }

  async requestLeadership(): Promise<boolean> {
    if (!await this.hold(this.scope)) {
      this.mine = `${this.scope}|${TAB}${crypto.randomUUID()}`
      // Without a lock another tab would take this one for closed and send its changes too.
      if (!await this.hold(this.mine)) return false
    }
    // The executor reads the outbox next, so what is found now needs no telling.
    await this.takeOver().catch(() => false)
    if (this.closed) return false
    this.leading = true
    this.timer = setInterval(() => void this.look(), LOOK_EVERY)
    return true
  }

  isLeader(): boolean {
    return this.leading
  }

  onLeadershipChange(callback: (leading: boolean) => void): () => void {
    this.listeners.add(callback)
    return () => this.listeners.delete(callback)
  }

  releaseLeadership(): void {
    this.closed = true
    this.leading = false
    clearInterval(this.timer)
    this.held.splice(0).forEach(release => release())
  }

  /** Takes over what closed tabs left, now rather than at the next look. */
  look(): Promise<void> {
    if (!this.leading || this.closed) return Promise.resolve()
    this.looking ??= this.takeOver()
      .then(async (found) => {
        if (!found) return
        await this.beforeTaking()
        if (this.closed) return
        // The executor reads its outbox when it becomes the leader, and skips the changes it has already.
        this.listeners.forEach(listener => listener(false))
        this.listeners.forEach(listener => listener(true))
      })
      // The next look tries again.
      .catch(() => undefined)
      .finally(() => this.looking = undefined)
    return this.looking
  }

  /** The ids of the changes this tab still has to send, those of a take-over under way included. */
  async changes(): Promise<string[]> {
    await this.looking
    return [...this.kept]
  }

  /** Removes what every tab of this sync keeps here. Open tabs still have their changes in memory and must be told. */
  async clear(): Promise<void> {
    this.closed = true
    await this.looking
    await scoped(this.adapter, this.scope).clear()
  }

  private note(key: string, here: boolean) {
    if (!key.startsWith(CHANGE)) return
    if (here) this.kept.add(key.slice(CHANGE.length))
    else this.kept.delete(key.slice(CHANGE.length))
  }

  /** Takes a lock and keeps it until this tab stops. False when another tab has it, or none can be had. */
  private hold(queue: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.locks.request(leaderName(queue), { ifAvailable: true }, (lock) => {
        resolve(lock !== null)
        // A sync that closed before the lock came lets it go at once.
        if (lock === null || this.closed) return undefined
        return new Promise<void>((release) => {
          this.held.push(release)
        })
      }).catch(() => resolve(false))
    })
  }

  /** Moves what tabs that are gone left into this tab's outbox. True when there was something. */
  private async takeOver(): Promise<boolean> {
    let found = false
    const left = new Set((await this.adapter.keys()).flatMap(key => this.queueOf(key) ?? []))
    // Moving a change onto itself would remove it.
    left.delete(this.mine)
    await sequentially([...left], async (queue) => {
      await this.locks.request(leaderName(queue), { ifAvailable: true }, async (lock) => {
        if (lock === null) return
        const keys = (await this.adapter.keys()).filter(key => this.queueOf(key) === queue)
        await sequentially(keys, async (key) => {
          const change = await this.adapter.get(key)
          if (change === null || this.closed) return
          // Kept here before it is removed there: a page that closes in between leaves it twice, and never not at all.
          await this.storage.set(key.slice(queue.length + 1), change)
          // Under the lock only a tab that disconnected removes it: then it must not stay here either.
          if (await this.adapter.get(key) === null) {
            await this.storage.delete(key.slice(queue.length + 1))
            return
          }
          found = true
          await this.adapter.delete(key)
        })
      }).catch(() => undefined) // The next look tries this queue again; what was moved is sent now.
    })
    return found
  }

  /** The outbox a stored key belongs to, or none when it is another sync's. */
  private queueOf(key: string): string | undefined {
    if (!key.startsWith(`${this.scope}|`)) return undefined
    const rest = key.slice(this.scope.length + 1)
    return rest.startsWith(TAB) ? `${this.scope}|${rest.slice(0, rest.indexOf('|'))}` : this.scope
  }
}
