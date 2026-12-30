import type { OnlineDetector, StorageAdapter } from '@tanstack/offline-transactions'
import { createClient } from '../../src/index.js'
import type { Client } from '../../src/client.js'
import { BASE, FakeHypersona, PERSONA } from '../fake-hypersona.js'
import { webLocks } from '../web-locks.js'
import type { Clock } from './clock.js'
import { inItsOwnTime, randomFrom } from './clock.js'

// Every history runs against test/fake-hypersona.ts: a fixture with no authentication, OAuth, tokens or consent.

/** What came of one history. */
export interface Outcome {
  /** What must never be: a change that is gone, one stored twice, a flush() that never answers. */
  wrong: string[]
  /** What is known and allowed, for who reads a long run. */
  notes: string[]
  /** What happened, a line each. */
  log: string[]
}

export const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export const problem = (status: number, detail = 'No') => new Response(JSON.stringify({ status, detail }), { status, headers: { 'Content-Type': 'application/problem+json' } })

/** What a page that is gone gets: no answer, ever. */
const never = () => new Promise<never>(() => undefined)

/** One page of the app. A dead one stops at once, as a page the browser throws away: nothing it still does counts. */
export class Page {
  dead = false
}

/** What the connection does with one request, besides passing it on. */
export type Fault = 'refuse' | 'drop' | 'lose answer' | 'busy' | undefined

export interface Sent {
  method: string
  url: string
  body: string
  /** The key the SDK gives a change: a try again carries the same one. */
  id: string
}

export class World {
  readonly clock: Clock
  readonly random: () => number
  readonly fake = new FakeHypersona({ homes: true })
  readonly log: string[] = []
  device = new Map<string, string>()
  outbox = new Map<string, string>()
  private readonly listeners = new Set<() => void>()
  /** What `navigator.onLine` says. */
  online = true
  /** Decides about each request that changes something. */
  fault: (sent: Sent) => Fault = () => undefined
  /** How long a request takes to reach the server. */
  slow: () => number = () => this.random() * 4
  /** What the server took: it does not refuse the same request later. */
  private readonly taken = new Set<string>()
  /** Names a body in the log. */
  brief: (sent: Sent) => string = sent => sent.body.slice(0, 80)

  constructor(clock: Clock, seed: number) {
    this.clock = clock
    this.random = randomFrom(seed)
    webLocks()
  }

  say(line: string): void {
    this.log.push(line)
  }

  chance(part: number): boolean {
    return this.random() < part
  }

  whole(below: number): number {
    return Math.floor(this.random() * below)
  }

  pick<V>(list: readonly V[]): V | undefined {
    return list[this.whole(list.length)]
  }

  shuffled<V>(list: readonly V[]): V[] {
    return list.map(value => ({ value, place: this.random() })).sort((a, b) => a.place - b.place).map(({ value }) => value)
  }

  /** The device is online again, as the browser says it. */
  tellOnline(): void {
    this.listeners.forEach(listener => listener())
  }

  /** The device sets its clock back: a few ms, seconds, or up to an hour. */
  setBack(): void {
    const ms = Math.round(this.random() ** 4 * 3_600_000)
    this.say(`the clock is set back ${ms} ms`)
    this.clock.setBack(ms)
    // The time comes from the network, so the device was just online. Without this a try that waits for its next turn
    // waits longer by as much: the outbox library compares that moment with the clock.
    this.tellOnline()
  }

  /** As IndexedDB: keys come sorted, and what a page asks happens in the order it asked, a moment later. */
  store(values: Map<string, string>, page: Page): StorageAdapter {
    let line: Promise<unknown> = Promise.resolve()
    const next = <V>(step: () => V): Promise<V> => {
      const done = line.then(async () => {
        await pause(this.chance(0.15) ? 1 + this.random() * 6 : 0)
        return page.dead ? never() : step()
      })
      line = done
      return done
    }
    return {
      get: key => next(() => values.get(key) ?? null),
      set: (key, value) => next(() => void values.set(key, value)),
      delete: key => next(() => void values.delete(key)),
      keys: () => next(() => [...values.keys()].sort()),
      clear: () => next(() => values.clear()),
    }
  }

  client(page: Page): Client {
    return createClient({ base: BASE, persona: PERSONA, fetch: async (input, init) => {
      if (page.dead) return never()
      await pause(this.slow())
      if (page.dead) return never()
      const sent: Sent = { method: init?.method ?? 'GET', url: String(input), body: String(init?.body ?? ''), id: new Headers(init?.headers).get('Idempotency-Key') ?? '' }
      const changes = sent.method !== 'GET' && sent.method !== 'HEAD' && !sent.url.includes('/types/')
      const fault = changes && !this.fake.offline ? this.fault(sent) : undefined
      const what = `${sent.method} ${sent.url.split('/r/')[1] ?? sent.url} ${this.brief(sent)}`
      if (fault === 'drop') {
        this.say(`   lost ${what}`)
        throw new TypeError('no connection')
      }
      if (fault === 'busy') return problem(503, 'Busy')
      if (fault === 'refuse' && !this.taken.has(sent.id)) {
        this.say(`   refused ${what}`)
        return problem(422)
      }
      const answer = await this.fake.fetch(input, init)
      if (changes) this.say(`   ${answer.status} ${what}`)
      if (sent.id !== '' && answer.ok) this.taken.add(sent.id)
      await pause(this.slow())
      if (page.dead) return never()
      if (fault === 'lose answer') {
        this.say('   and its answer is lost')
        throw new TypeError('the answer was lost')
      }
      return answer
    } })
  }

  /** The options every page opens its sync with. */
  options(page: Page) {
    const onlineDetector: OnlineDetector = {
      subscribe: (listener) => {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      },
      notifyOnline: () => this.tellOnline(),
      isOnline: () => this.online,
      dispose: () => undefined,
    }
    return { store: this.store(this.device, page), outbox: this.store(this.outbox, page), onlineDetector, refreshEvery: 0, live: false } as const
  }

  /** The only page dies: what it held on the device is as it was, and its locks are free. */
  crash(page: Page): void {
    page.dead = true
    this.listeners.clear()
    webLocks()
  }
}

/** Runs one history of this seed in a world of its own. What nobody catches makes it wrong. */
export async function play(seed: number, history: (world: World, outcome: Outcome) => Promise<void>): Promise<Outcome> {
  const outcome: Outcome = { wrong: [], notes: [], log: [] }
  const uncaught = (error: unknown) => outcome.wrong.push(`uncaught ${String(error).slice(0, 200)}`)
  process.on('uncaughtException', uncaught)
  process.on('unhandledRejection', uncaught)
  // The outbox library writes a line for each refusal, and a history has many.
  const { warn, error } = console
  console.warn = () => undefined
  console.error = () => undefined
  try {
    await inItsOwnTime(seed, async (clock) => {
      const world = new World(clock, seed)
      outcome.log = world.log
      await history(world, outcome)
    })
    return outcome
  }
  finally {
    Object.assign(console, { warn, error })
    process.off('uncaughtException', uncaught)
    process.off('unhandledRejection', uncaught)
    Reflect.deleteProperty(navigator, 'locks')
  }
}
