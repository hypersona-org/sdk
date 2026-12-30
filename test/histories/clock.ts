/**
 * Runs one history on a clock of its own. No timer waits for real time: the clock jumps to the next timer as soon as
 * all work of the one before is done. Random numbers, new ids and messages between tabs come from the seed too, so the
 * same seed always gives the same history, on every machine, and a history of minutes takes milliseconds.
 */

interface Timer {
  id: number
  at: number
  run: () => void
  every?: number
}

const START = Date.parse('2026-12-01T08:00:00.000Z')
/** What a history may leave behind (a collection cleaned up after five minutes) gets this long to happen. */
const LAST_TIMERS = 6 * 60_000

/** A stream of numbers between 0 and 1 that the seed decides (mulberry32). */
export function randomFrom(seed: number): () => number {
  let state = Math.imul(seed, 2_654_435_761) >>> 0
  return () => {
    state = (state + 1_831_565_813) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const realImmediate = globalThis.setImmediate
/** Every promise that can settle without a timer has settled. */
const settled = () => new Promise<void>((resolve) => { realImmediate(resolve) })

export class Clock {
  private readonly timers = new Map<number, Timer>()
  private next = 1
  private time = START
  /** How far the clock of the device was set back. Timers do not notice. */
  private back = 0

  get now(): number {
    return Math.floor(this.time) - this.back
  }

  /** Time that passed, whatever the clock of the device says. */
  get passed(): number {
    return this.time - START
  }

  /** The device corrects its clock, which ran ahead. */
  setBack(ms: number): void {
    this.back += ms
  }

  /** Sets the clock of the device on, as time that passes while a page is busy. */
  pass(ms: number): void {
    this.time += ms
  }

  add(run: () => void, ms = 0, repeats = false): number {
    // As in Node: a timer of 0 ms is one of 1 ms.
    const wait = Math.max(Number.isFinite(ms) ? ms : 0, 1)
    const id = this.next++
    this.timers.set(id, { id, at: this.time + wait, run, ...(repeats ? { every: wait } : {}) })
    return id
  }

  remove(id: number): void {
    this.timers.delete(id)
  }

  /** Runs timers until `done`, or until no timer is left before `end`. */
  async run(done: () => boolean, end = Number.POSITIVE_INFINITY): Promise<void> {
    for (;;) {
      await settled()
      if (done()) return
      let first: Timer | undefined
      for (const timer of this.timers.values()) {
        if (first === undefined || timer.at < first.at) first = timer
      }
      if (first === undefined || first.at > end) return
      this.time = Math.max(this.time, first.at)
      if (first.every === undefined) this.timers.delete(first.id)
      else first.at = this.time + first.every
      first.run()
    }
  }
}

/** Messages between tabs, each a moment later, in the order they were sent. */
function channels(clock: Clock) {
  const open = new Set<Channel>()
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null
    private readonly listeners = new Set<(event: { data: unknown }) => void>()
    readonly name: string
    constructor(name: string) {
      this.name = name
      open.add(this)
    }

    postMessage(data: unknown): void {
      const copy = structuredClone(data)
      for (const other of open) {
        if (other !== this && other.name === this.name) clock.add(() => other.hear(copy), 1)
      }
    }

    private hear(data: unknown): void {
      if (!open.has(this)) return
      this.onmessage?.({ data })
      this.listeners.forEach(listener => listener({ data }))
    }

    addEventListener(_type: string, listener: (event: { data: unknown }) => void): void {
      this.listeners.add(listener)
    }

    removeEventListener(_type: string, listener: (event: { data: unknown }) => void): void {
      this.listeners.delete(listener)
    }

    close(): void {
      open.delete(this)
    }
  }
  return Channel
}

/** A timer as Node gives one: an object that can be told not to keep the process alive. */
const handle = (id: number) => ({ id, ref: () => undefined, unref: () => undefined, [Symbol.toPrimitive]: () => id })

/** Runs `history` with the clock, the random numbers and the ids of this seed, and gives the real ones back after it. */
export async function inItsOwnTime<R>(seed: number, history: (clock: Clock) => Promise<R>): Promise<R> {
  const clock = new Clock()
  const random = randomFrom(seed ^ 1_575_931_494)
  const hex = (count: number) => Array.from({ length: count }, () => Math.floor(random() * 16).toString(16)).join('')
  const stop = (timer: unknown) => {
    if (timer !== undefined && timer !== null) clock.remove(Number(timer))
  }
  const start = (repeats: boolean) => (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => handle(clock.add(() => run(...args), ms, repeats))
  const RealDate = globalThis.Date
  const own: [object, string, unknown][] = [
    [globalThis, 'setTimeout', start(false)],
    [globalThis, 'setInterval', start(true)],
    [globalThis, 'setImmediate', (run: (...args: unknown[]) => void, ...args: unknown[]) => start(false)(run, 0, ...args)],
    [globalThis, 'clearTimeout', stop],
    [globalThis, 'clearInterval', stop],
    [globalThis, 'clearImmediate', stop],
    [globalThis, 'BroadcastChannel', channels(clock)],
    [globalThis, 'Date', new Proxy(RealDate, {
      construct: (target, args: [], newTarget) => Reflect.construct(target, args.length === 0 ? [clock.now] : args, newTarget) as Date,
      get: (target, name) => name === 'now' ? () => clock.now : Reflect.get(target, name) as unknown,
    })],
    [performance, 'now', () => clock.passed],
    [Math, 'random', random],
    [crypto, 'randomUUID', () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`],
    [AbortSignal, 'timeout', (ms: number) => {
      const controller = new AbortController()
      clock.add(() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')), ms)
      return controller.signal
    }],
  ]
  const before = own.map(([on, name]) => Object.getOwnPropertyDescriptor(on, name))
  own.forEach(([on, name, value]) => Object.defineProperty(on, name, { value, configurable: true, writable: true }))
  try {
    let outcome: { value: R } | { error: unknown } | undefined
    history(clock).then(value => outcome = { value }, (error: unknown) => outcome = { error })
    await clock.run(() => outcome !== undefined)
    if (outcome === undefined) throw new Error('The history waits for something that never comes')
    await clock.run(() => false, START + clock.passed + LAST_TIMERS)
    if ('error' in outcome) throw outcome.error
    return outcome.value
  }
  finally {
    own.forEach(([on, name], index) => {
      const was = before[index]
      if (was === undefined) Reflect.deleteProperty(on, name)
      else Object.defineProperty(on, name, was)
    })
  }
}
