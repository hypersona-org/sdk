/**
 * Live updates: one event stream for all the kinds an app keeps on a device, on one subscription. The server keeps a
 * number of subscriptions per app, so one for each kind filled them with two devices (THU-1325).
 */
import type { DeviceStore } from './sync.js'
import { LwsError } from './lws.js'
import type { Lws, StorageNotification, Subscription } from './lws.js'
import { liveName } from './earlier-versions.js'

/** Waits before opening a stream again: the first, and the longest after failures in a row. */
const LIVE_RETRY = 1_000
const LIVE_RETRY_MAX = 60_000
/** How often in a row a page tries again after another took the subscription it made room for. */
const LIVE_ROOM_TRIES = 5
/** A page whose own subscription was removed this often within `LIVE_REST` leaves the places to others for a while. */
const LIVE_PUSHED = 2
const LIVE_REST = 10 * 60_000
/** A subscription this close to its end is made anew rather than opened. */
const LIVE_RENEW = 5 * 60_000
/** The lock of the one page of a browser that holds the event stream. */
const STREAMS = 'hypersona event stream'

/** What a sync hears, and what it does with it. */
export interface Listener {
  /** The name of the sync. */
  id: string
  /** Syncs of one kind hear of the same documents. */
  kind: string
  /** Where the storage takes subscriptions. */
  endpoint: string
  /** The container it hears: everything below it. */
  topic: string
  /** The storage root, which covers every topic. */
  root: string
  /** Whether it shares what it reads with the other tabs, and so hears of events through them. */
  shares: boolean
  /** Whether the event is about something this sync holds, or in a container it keeps its documents in. */
  claims: (event: StorageNotification) => boolean
  heard: (event: StorageNotification) => void
  /** Another kind claims what happened, so it is most likely nothing for this sync. */
  passed: () => void
  /** The stream is open, or opened again: nothing is sent again for the time there was none. */
  opened: () => void
}

/** Where the stream's subscription is kept, and how the pages of a browser agree on who holds the stream. */
export interface StreamPlace {
  store: DeviceStore
  /** The store the app gave, if it did: syncs with stores of their own are devices of their own. */
  given: DeviceStore | undefined
  /** Without Web Locks the page's syncs join only while they lead. */
  locks: LockManager | undefined
  base: string
  persona: string
}

/** What the page with the stream tells the other pages of the browser. */
interface Told {
  /** Left out when the stream opened: what happened while there was none is not sent again. */
  event?: StorageNotification
  /** The kinds that claim it there. */
  kinds: string[]
  /** The syncs open there: they share what they read, so the same ones elsewhere need not read it too. */
  ids: string[]
}

const streams = new WeakMap<Lws, { given: DeviceStore | undefined, locks: LockManager | undefined, stream: LiveStream }[]>()

/** The one stream of this page for the client, on this device. */
export function liveStream(lws: Lws, place: StreamPlace): LiveStream {
  const known = streams.get(lws) ?? []
  streams.set(lws, known)
  const before = known.find(({ given, locks }) => given === place.given && locks === place.locks)
  if (before !== undefined) return before.stream
  const stream = new LiveStream(lws, place)
  known.push({ given: place.given, locks: place.locks, stream })
  return stream
}

/** How long to wait after `waited` when the last attempt failed or ended at once: twice as long, within bounds. */
export function longer(waited: number): number {
  return Math.min(Math.max(waited * 2, LIVE_RETRY), LIVE_RETRY_MAX)
}

/** Whether the server will not take what it was asked, so that asking again is of no use. */
export function refuses(error: unknown): boolean {
  return error instanceof LwsError && error.status >= 400 && error.status < 500 && ![401, 404, 406, 408, 429].includes(error.status)
}

export class LiveStream {
  private readonly lws: Lws
  private readonly place: StreamPlace
  /** The name the device keeps the subscription under. */
  private readonly key: string
  private readonly listeners = new Set<Listener>()
  /** Whether this page may hold the stream. */
  private holds = false
  private letGo: (() => void) | undefined
  private open = false
  /** To the other pages of the browser. */
  private channel: BroadcastChannel | undefined
  /** Set once the server refused the subscription for good: every sync checks for itself. */
  private refused = false
  /** The topics of the subscription that is open or being made. */
  private asked: string[] | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private stop: AbortController | undefined
  private running: Promise<void> | undefined
  /** What earlier versions kept, looked at one after the other. */
  private settling: Promise<void> = Promise.resolve()
  /** When this page's own subscription was found removed, the times of the last `LIVE_REST`. */
  private pushedOut: number[] = []
  /** How often in a row another page took the subscription this one made room for. */
  private taken = 0
  /** Whether this page has had a stream on the subscription it holds, so that its end is news. */
  private wasLive = false

  constructor(lws: Lws, place: StreamPlace) {
    this.lws = lws
    this.place = place
    this.key = liveName(`hypersona ${JSON.stringify([place.base, place.persona])}`)
  }

  /** Whether the sync hears what happens. */
  live(listener: Listener | undefined): boolean {
    return this.open && listener !== undefined && this.listeners.has(listener)
  }

  join(listener: Listener): void {
    this.listeners.add(listener)
    if (this.listeners.size === 1) {
      this.connect()
      this.take()
    }
    if (!this.holds) return
    this.settle(listener)
    // Opened again at once, for a subscription that covers this one too.
    if (this.asked !== undefined && !this.covers(this.asked, listener)) this.stop?.abort()
    else if (this.open) listener.opened()
    this.schedule(0)
  }

  /** The last to leave closes the stream. The subscription stays, for the next time the app opens. */
  leave(listener: Listener): void {
    if (!this.listeners.delete(listener) || this.listeners.size > 0) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.stop?.abort()
    this.channel?.close()
    this.channel = undefined
    this.refused = false
    this.taken = 0
    this.holds = false
    this.letGo?.()
    this.letGo = undefined
  }

  /** For a sync that disconnected: removes the subscription, unless other syncs of the page hear with it. */
  async forget(id: string): Promise<void> {
    if (this.listeners.size === 0) await this.running
    await this.settling
    await this.remove(liveName(id))
    if (this.listeners.size === 0) await this.remove(this.key)
  }

  private async remove(key: string): Promise<void> {
    const kept = await this.kept(key)
    if (kept !== undefined) await this.lws.unsubscribe(kept.url).catch(() => undefined)
    await this.place.store.delete(key).catch(() => undefined)
  }

  // ---- Which page -------------------------------------------------------------------------------------------------

  /**
   * Takes the stream lock and keeps it until the last sync leaves. Each stream keeps a connection open, and a browser
   * opens six to one host, so one page holds it and the others check every `refreshEvery` until it is theirs.
   */
  private take(): void {
    const { locks } = this.place
    if (locks === undefined) {
      this.hold()
      return
    }
    const waiting = new AbortController()
    let release: () => void = () => undefined
    this.letGo = () => {
      waiting.abort()
      release()
    }
    locks.request(STREAMS, { signal: waiting.signal }, () => {
      // Syncs that left before the lock came take it only to let it go, or it would stay held for good.
      if (waiting.signal.aborted) return undefined
      this.hold()
      return new Promise<void>((resolve) => { release = resolve })
    }).catch(() => undefined)
  }

  /** Without the lock each sync has a leading page with a stream of its own, so there is nothing to tell. */
  private connect(): void {
    if (this.place.locks === undefined || typeof BroadcastChannel === 'undefined') return
    this.channel = new BroadcastChannel(`${this.key} events`)
    this.channel.onmessage = ({ data }: MessageEvent<Told>) => this.told(data)
  }

  private hold(): void {
    this.holds = true
    this.listeners.forEach(listener => this.settle(listener))
    this.schedule(0)
  }

  // ---- The subscription -------------------------------------------------------------------------------------------

  private covers(topics: string[], { topic, root }: Listener): boolean {
    return topics.includes(topic) || topics.includes(root)
  }

  private async kept(key: string): Promise<Subscription | undefined> {
    try {
      const kept = JSON.parse((await this.place.store.get(key)) ?? 'null') as Partial<Subscription> | null
      return typeof kept?.url === 'string' && Array.isArray(kept.topic) ? kept as Subscription : undefined
    }
    catch {
      return undefined
    }
  }

  /** An SDK before this kept a subscription for each kind: the first becomes the one of all, and the others go. */
  private settle({ id }: Listener): void {
    const { store } = this.place
    this.settling = this.settling.then(async () => {
      const earlier = await this.kept(liveName(id))
      if (earlier === undefined) return
      const kept = await this.kept(this.key)
      if (kept === undefined) await store.set(this.key, JSON.stringify(earlier))
      await store.delete(liveName(id))
      if (kept !== undefined && kept.url !== earlier.url) await this.lws.unsubscribe(earlier.url)
    }).catch(() => undefined)
  }

  private resting(): boolean {
    this.pushedOut = this.pushedOut.filter(at => at > Date.now() - LIVE_REST)
    return this.pushedOut.length >= LIVE_PUSHED
  }

  /**
   * Subscribes. The server keeps a number of subscriptions per app, and every device that opens the app makes one, so
   * devices that are gone fill them until theirs end. When the server refuses, this removes the app's subscription
   * that ends first, most likely one such device left, or this device's own earlier one, and tries once more. A device
   * whose subscription is removed while it is open makes a new one when its stream ends.
   *
   * Two pages that do this at the same moment can remove the same subscription, and then there is room for one of
   * them. `taken` says that this page was the other: the server holds one that was not there before.
   *
   * With more pages open than the server keeps places for, each would push out the next for good. A page that was
   * pushed out itself a moment ago removes nothing, and `full` says that no place was free.
   */
  private async subscribeMakingRoom(endpoint: string, topic: string[], before: Subscription | undefined): Promise<Subscription | 'taken' | 'full'> {
    try {
      return await this.lws.subscribe(endpoint, topic)
    }
    catch (error) {
      if (!(error instanceof LwsError) || error.status !== 422) throw error
      if (this.resting()) return 'full'
      const held = await this.lws.subscriptions(endpoint).catch(() => [])
      const ends = (subscription: Subscription) => before?.url === subscription.url ? Number.NEGATIVE_INFINITY : Date.parse(subscription.expires ?? '') || Number.POSITIVE_INFINITY
      const first = [...held].sort((a, b) => ends(a) - ends(b))[0]
      // Holding none, the refusal is for something else: the caller polls instead.
      if (first === undefined) throw error
      await this.lws.unsubscribe(first.url)
      try {
        return await this.lws.subscribe(endpoint, topic)
      }
      catch (again) {
        if (!(again instanceof LwsError) || again.status !== 422) throw again
        const now = await this.lws.subscriptionUrls(endpoint).catch(() => [])
        // Nobody took the place, so the refusal is for something else: the caller polls instead.
        if (now.every(url => held.some(earlier => earlier.url === url))) throw again
        return 'taken'
      }
    }
  }

  /** The subscription this device made before, while it covers every sync and has a while to go, or else a new one. */
  private async subscription(): Promise<Subscription | 'taken' | 'full'> {
    await this.settling
    const before = await this.kept(this.key)
    const listeners = [...this.listeners]
    if (listeners.length === 0) return 'full'
    const ends = before?.expires === undefined ? Number.NaN : Date.parse(before.expires)
    if (before !== undefined && ends - Date.now() > LIVE_RENEW && listeners.every(listener => this.covers(before.topic, listener))) {
      this.asked = before.topic
      return before
    }
    const wanted = [...new Set(listeners.map(({ topic }) => topic))]
    const root = listeners[0]!.root
    const topic = wanted.includes(root) ? [root] : wanted
    this.asked = topic
    const made = await this.subscribeMakingRoom(listeners[0]!.endpoint, topic, before)
    if (typeof made === 'string') return made
    const kept = { ...made, topic }
    await this.place.store.set(this.key, JSON.stringify(kept)).catch(() => undefined)
    // The one it replaces would only lapse later.
    if (before !== undefined && before.url !== made.url) await this.lws.unsubscribe(before.url).catch(() => undefined)
    return kept
  }

  // ---- The stream -------------------------------------------------------------------------------------------------

  private schedule(wait: number): void {
    if (!this.holds || this.refused || this.listeners.size === 0 || this.timer !== undefined || this.running !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.listen(wait).then((next) => {
        this.running = undefined
        this.schedule(next)
      })
    }, wait)
  }

  /** Opens the stream and hears it to its end. Resolves with how long to wait before the next: not when it was stopped. */
  private async listen(waited: number): Promise<number> {
    let next = longer(waited)
    const stop = new AbortController()
    this.stop = stop
    try {
      const found = await this.subscription()
      if (stop.signal.aborted) return 0
      if (found === 'taken') {
        this.taken += 1
        this.refused = this.taken > LIVE_ROOM_TRIES
        // Not at the same moment as the other page again.
        return next * (0.5 + crypto.getRandomValues(new Uint8Array(1))[0]! / 510)
      }
      if (found === 'full') return LIVE_RETRY_MAX
      const opened = Date.now()
      await this.lws.listen(found.url, event => this.heard(event), {
        signal: stop.signal,
        onOpen: () => {
          this.open = true
          this.taken = 0
          this.wasLive = true
          this.tell()
          this.listeners.forEach(listener => listener.opened())
        },
      })
      if (stop.signal.aborted) return 0
      // A stream that held for a while ended as streams do; one that ended at once may have been cut short.
      if (Date.now() - opened > LIVE_RETRY_MAX) next = LIVE_RETRY
    }
    catch (error) {
      if (stop.signal.aborted) return 0
      next = await this.failed(error, next)
    }
    finally {
      this.open = false
      this.stop = undefined
      this.asked = undefined
    }
    return next
  }

  private async failed(error: unknown, next: number): Promise<number> {
    // The server will not take a subscription (too many, a topic it refuses, another media type): poll instead.
    this.refused = refuses(error)
    if (!(error instanceof LwsError)) return next
    // Gone, or made for another grant or app: subscribe anew.
    if (error.status === 404 || error.status === 406) {
      if (error.status === 404 && this.wasLive) this.pushedOut.push(Date.now())
      this.wasLive = false
      await this.place.store.delete(this.key).catch(() => undefined)
    }
    return error.status === 429 ? Math.max(next, LIVE_RETRY_MAX / 2) : next
  }

  /** Tells the kinds an event is for, and the others that something happened. One that nobody claims is for all. */
  private heard(event: StorageNotification): void {
    const kinds = this.claiming(event)
    this.tell(event, kinds)
    this.listeners.forEach((listener) => {
      if (kinds.size === 0 || kinds.has(listener.kind)) listener.heard(event)
      else listener.passed()
    })
  }
  private tell(event?: StorageNotification, kinds = new Set<string>()): void {
    const ids = [...this.listeners].filter(({ shares }) => shares).map(({ id }) => id)
    this.channel?.postMessage({ event, kinds: [...kinds], ids } satisfies Told)
  }

  private claiming(event: StorageNotification): Set<string> {
    return new Set([...this.listeners].filter(listener => listener.claims(event)).map(({ kind }) => kind))
  }

  /**
   * What the page with the stream heard, or that its stream opened. A kind it is not for does nothing: without a stream of its own this page
   * still checks every `refreshEvery`, which also covers what no page told. A hidden page reads when it shows again.
   */
  private told({ event, kinds, ids }: Told): void {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    const others = [...this.listeners].filter(({ id, shares }) => shares && !ids.includes(id))
    if (event === undefined) {
      others.forEach(listener => listener.opened())
      return
    }
    const claimed = new Set([...this.claiming(event), ...kinds])
    others.filter(({ kind }) => claimed.size === 0 || claimed.has(kind)).forEach(listener => listener.heard(event))
  }
}
