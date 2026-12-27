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
/** How often a disconnect looks again for changes that another tab was just moving. One more look is enough for one tab. */
const CLEAR_PASSES = 10
/** How long a disconnect waits, in all, for tabs that write their last changes. A tab the browser froze never ends that. */
const LEAVING_MS = 1_000
const TAB = 'tab '
/** What the executor puts before the id of a change it stores, and the SDK before the first key of a row it stored. */
const CHANGE = 'tx:'
const ADDRESS = 'address:'

/** The name of the lock, or channel, a sync's leading tab holds. */
export function leaderName(scope: string): string {
  return `hypersona-leader ${scope}`
}

/** The name of the lock a tab of the sync named `scope` holds while it writes its last changes. */
function leavingName(scope: string): string {
  return `hypersona-leaving ${scope}`
}

/** The outbox of the sync named `scope` that a stored key belongs to, or none when it is another sync's. */
export function queueOf(key: string, scope: string): string | undefined {
  if (!key.startsWith(`${scope}|`)) return undefined
  const rest = key.slice(scope.length + 1)
  return rest.startsWith(TAB) ? `${scope}|${rest.slice(0, rest.indexOf('|'))}` : scope
}

/** A new outbox of the sync named `scope` with no tab that has it, as a closed tab leaves one: an open tab takes it over. */
export function closedQueue(scope: string): string {
  return `${scope}|${TAB}${crypto.randomUUID()}`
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
  /** What is in this tab's outbox, as last read or written here. */
  private readonly kept = new Map<string, string>()
  /** The addresses of the rows and folders that the change being sent has stored. */
  private readonly stored = new Map<string, string>()
  /** What this tab wrote to the device or read there. */
  private readonly onDevice = new Set<string>()
  /** Set once another tab disconnected: from then on this one has its outbox in memory only. */
  private inMemory = false
  private readonly adapter: StorageAdapter
  private readonly queue: StorageAdapter
  private readonly scope: string
  private readonly locks: LockManager
  private readonly beforeTaking: () => Promise<unknown>
  private readonly found: Promise<unknown>
  private timer: ReturnType<typeof setInterval> | undefined
  private mine: string
  private leading = false
  private closed = false
  /** Set while this tab has the lock of the place where it leaves its changes. */
  private inPlace = false
  private looking: Promise<void> | undefined
  /** Set while changes are moved here: the addresses come first, and must stay for the changes that follow. */
  private moving = false
  private tidying: Promise<void> = Promise.resolve()

  /**
   * `beforeTaking` runs before this tab sends what another one left: the rows it changes may be new to this tab. The
   * outbox is read once `found` settles: what another version of the shape left is among the closed tabs' by then.
   */
  constructor(adapter: StorageAdapter, scope: string, locks: LockManager, beforeTaking: () => Promise<unknown>, found: Promise<unknown> = Promise.resolve()) {
    this.adapter = adapter
    this.scope = scope
    this.locks = locks
    this.beforeTaking = beforeTaking
    this.found = found
    this.mine = scope
    const queue = scoped(adapter, () => this.mine)
    this.queue = queue
    this.storage = {
      get: async (key) => {
        // Another tab that disconnects removes it a moment before this one hears of it.
        const there = this.inMemory ? null : await queue.get(key)
        if (there !== null) this.onDevice.add(key)
        const change = there ?? this.kept.get(key) ?? null
        if (change !== null) this.kept.set(key, change)
        return change
      },
      set: async (key, change) => {
        this.kept.set(key, change)
        if (this.inMemory) return
        // A change that is written again, after a failed try, but is gone from the device: another tab disconnected, and
        // this one hears of it in a moment. It must not put the change back.
        // Told while that was read, or the change is done: it stays off the device too.
        if (this.onDevice.has(key) && (await queue.get(key) === null || this.inMemory || !this.kept.has(key))) return
        const written = await this.whileMine(() => queue.set(key, change))
        // A change that is not kept anywhere yet, made just before this tab closed: left for another tab to find.
        if (!written && key.startsWith(CHANGE) && !this.onDevice.has(key)) await adapter.set(`${closedQueue(scope)}|${key}`, change)
        this.onDevice.add(key)
      },
      delete: async (key) => {
        this.kept.delete(key)
        this.onDevice.delete(key)
        if (!this.inMemory) await this.whileMine(() => queue.delete(key))
        if (key.startsWith(CHANGE)) this.stored.clear()
        // A take-over under way brings addresses before the changes that need them: after it, then.
        if (key.startsWith(CHANGE)) void (this.looking ?? Promise.resolve()).then(() => this.tidy()).catch(() => undefined)
      },
      keys: async () => this.inMemory ? [...this.kept.keys()] : queue.keys(),
      clear: async () => {
        this.kept.clear()
        this.onDevice.clear()
        await queue.clear()
      },
    }
  }

  /**
   * Writes to this tab's outbox. A closed tab still hears what became of a change it was sending, and writes only while
   * no other tab has its outbox: one that has may be sending the same change by then, with another one made on top of
   * it, and needs both to stay until it is done itself (THU-1225). Another tab may have had it for a while and closed
   * again, and left a change of a row that this one stored: the row's address goes with the write, or that change would
   * name a row nobody knows (THU-1281). False when nothing was written.
   */
  private async whileMine(write: () => Promise<void>): Promise<boolean> {
    if (!this.closed || this.inPlace) return write().then(() => true)
    return this.locks.request(leaderName(this.mine), { ifAvailable: true }, async (lock) => {
      if (lock === null) return false
      // Asked for at once, and carried out in this order. One after the other, a tab that opens meanwhile could read the
      // keys in between, find the lock taken, and leave these changes until its next look.
      await Promise.all([...[...this.stored].map(([key, address]) => this.queue.set(ADDRESS + key, address)), write()])
      return true
    })
  }

  /**
   * Closes this tab, and has `write` put its last changes in its outbox. A tab that closes before it had one writes them
   * in one place of its own, under one lock: another tab may have the shared one and not look there again, and two
   * tabs that each took a part would leave one with a change of a row it does not know (THU-1301).
   */
  leave<R>(write: () => Promise<R>): Promise<R> {
    const written = this.writeLast(write)
    // The write does not wait for this lock: the page may be gone in a moment. A disconnect does, see `clear`.
    void this.locks.request(leavingName(this.scope), () => written).catch(() => undefined)
    return written
  }

  private writeLast<R>(write: () => Promise<R>): Promise<R> {
    if (this.held.length > 0 || this.closed) {
      const written = write()
      this.releaseLeadership()
      return written
    }
    this.mine = closedQueue(this.scope)
    this.releaseLeadership()
    return this.locks.request(leaderName(this.mine), async () => {
      this.inPlace = true
      try {
        return await write()
      }
      finally {
        this.inPlace = false
      }
    })
  }

  async requestLeadership(): Promise<boolean> {
    await this.found
    const shared = !this.closed && await this.hold(this.scope)
    if (this.closed) return false
    if (!shared) {
      this.mine = closedQueue(this.scope)
      // Without a lock another tab would take this one for closed and send its changes too.
      if (!await this.hold(this.mine)) return false
    }
    // The executor reads the outbox next, so what is found now needs no telling.
    await this.takeOver().catch(() => false)
    await this.readAddresses().catch(() => undefined)
    await this.tidy().catch(() => undefined)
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
    if (!this.leading || this.closed || this.inMemory) return Promise.resolve()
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
      .then(() => this.tidy())
      .catch(() => undefined)
      .finally(() => this.looking = undefined)
    return this.looking
  }

  /** Says where a row or folder was just stored, for the changes that a tab opened since may have made to it. */
  noteStored(key: string, address: string): void {
    this.stored.set(key, address)
  }

  /**
   * Keeps the address of a row or folder that was just stored, next to the changes that may still name it by the key it
   * had before: the tab that made it can close, and the device copy is another tab's by then. Gone with the last change.
   */
  async keepAddress(key: string, address: string): Promise<void> {
    await this.storage.set(ADDRESS + key, address).catch(() => undefined)
  }

  /** The address the row or folder with this first key got, if a change still waits that may need it. */
  addressOf(key: string): string | undefined {
    return this.kept.get(ADDRESS + key)
  }

  /**
   * Looks on the device, in the outbox of every tab, for the addresses of rows and folders that this tab does not have.
   * A tab can close while its new row is being stored: the address comes after another tab took over its changes. Kept
   * in memory only, so nothing is written after a disconnect: the device has it where it was found.
   */
  async findAddresses(keys: string[]): Promise<void> {
    // Twice: another tab can move an address between the list and the read.
    for (let pass = 0; pass < 2; pass++) {
      const wanted = keys.filter(key => !this.kept.has(ADDRESS + key))
      if (wanted.length === 0 || this.inMemory) return
      const there = (await this.adapter.keys()).filter(key => queueOf(key, this.scope) !== undefined)
      await sequentially(wanted, async (key) => {
        const at = there.find(stored => stored.endsWith(`|${ADDRESS}${key}`))
        const address = at === undefined ? null : await this.adapter.get(at)
        if (address !== null) this.kept.set(ADDRESS + key, address)
      })
    }
  }

  /** Another tab disconnected: this one goes on with what it has, and keeps nothing on the device any more. */
  async letGo(): Promise<void> {
    await this.looking
    this.inMemory = true
    // Only its own: a tab opened after the disconnect may have an outbox here again.
    await sequentially([...this.kept.keys()], key => this.queue.delete(key))
  }

  /** Removes what every tab of this sync keeps here. Open tabs still have their changes in memory and must be told. */
  async clear(): Promise<void> {
    this.closed = true
    await this.looking
    const all = scoped(this.adapter, this.scope)
    const signal = AbortSignal.timeout(LEAVING_MS)
    // A tab that closed a moment ago may still write its last changes, and hears nothing any more (THU-1303).
    const tabsLeft = () => this.locks.request(leavingName(this.scope), { signal }, () => undefined).catch(() => undefined)
    await tabsLeft()
    // A tab that takes over a closed one's changes can keep its own of a change after the keys were read: look again.
    for (let pass = 0; pass < CLEAR_PASSES && (await all.keys()).length > 0; pass++) {
      await all.clear()
      await tabsLeft()
    }
  }

  /** What an earlier page kept. The executor reads the changes themselves. */
  private async readAddresses(): Promise<void> {
    await sequentially((await this.storage.keys()).filter(key => key.startsWith(ADDRESS)), async (key) => {
      await this.storage.get(key)
    })
  }

  /** Forgets the addresses once no change is left that may need them. */
  private tidy(): Promise<void> {
    this.tidying = this.tidying.then(() => this.forgetAddresses()).catch(() => undefined)
    return this.tidying
  }

  private async forgetAddresses(): Promise<void> {
    if (this.moving) return
    // In the outbox of any tab: another one may have taken over the change that needs an address kept here.
    const waits = (key: string) => key.startsWith(CHANGE, (queueOf(key, this.scope)?.length ?? key.length) + 1)
    if ((await this.adapter.keys()).some(waits)) return
    const keys = await this.storage.keys()
    if (keys.some(key => key.startsWith(CHANGE))) return
    await sequentially(keys.filter(key => key.startsWith(ADDRESS)), key => this.storage.delete(key))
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
    this.moving = true
    // One that began before must not remove an address that is moved here now.
    await this.tidying
    return this.moveHere().finally(() => { this.moving = false })
  }

  private async moveHere(): Promise<boolean> {
    let found = false
    const left = new Set((await this.adapter.keys()).flatMap(key => queueOf(key, this.scope) ?? []))
    // Moving a change onto itself would remove it.
    left.delete(this.mine)
    await sequentially([...left], async (queue) => {
      await this.locks.request(leaderName(queue), { ifAvailable: true }, async (lock) => {
        if (lock === null) return
        const all = (await this.adapter.keys()).filter(key => queueOf(key, this.scope) === queue)
        const address = (key: string) => key.startsWith(ADDRESS, queue.length + 1)
        // The addresses first: a change is never here without the address it needs.
        const keys = [...all.filter(address), ...all.filter(key => !address(key))]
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
}
