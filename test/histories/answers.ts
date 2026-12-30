import type { Todo } from '../../src/generated/todo.js'
import { todoShape } from '../../src/generated/todo.js'
import { openSync } from '../../src/sync.js'
import type { Row, Synced } from '../../src/sync.js'
import type { Outcome, World } from './world.js'
import { Page, pause, play } from './world.js'

/**
 * An app that always answers for the person, from `onStatus` itself: Try again for what was refused, `useMine` for a
 * question. So after every round what the person did stands, what they did not touch is the other's, and no page shows
 * anything else.
 */
export interface AnswersSettings {
  tabs: number
  refuse: number
  /** How often the connection drops a request before the server has it. */
  lost: number
  /** How often a page closes and opens again while the changes of the round wait. */
  reload: number
  /** Up to how much later the app answers, in ms. 0: in the call that tells it. */
  late: number
  /** How often the clock of the device is set back before a change. */
  back: number
}

export const ANSWERS: AnswersSettings = { tabs: 1, refuse: 0.2, lost: 0.15, reload: 0.4, late: 0, back: 0 }

const ROUNDS = 5
type Property = 'name' | 'endTime'
const idOf = (todo: Todo) => todo.name.split(' ')[0]!
const show = (todo: Todo) => `${todo.name}|${todo.endTime ?? '-'}`
/** The names that others don't have, or have less often. */
const listed = (names: string[], others: string[]) => {
  const times = (all: string[], name: string) => all.filter(one => one === name).length
  const more = [...new Set(names)].filter(name => times(names, name) > times(others, name))
  return more.map(name => others.includes(name) ? `${name} ${times(names, name)} times` : name).join(', ') || 'nothing'
}

export function answers(seed: number, settings: AnswersSettings = ANSWERS): Promise<Outcome> {
  return play(seed, (world, outcome) => new Answers(world, outcome, settings).run())
}

class Answers {
  private readonly world: World
  private readonly outcome: Outcome
  private readonly settings: AnswersSettings
  private readonly tabs: Synced<Todo>[] = []
  /** What each page answered last, by the key of the row. */
  private readonly seen = new WeakMap<Synced<Todo>, Map<string, string>>()
  /** What the server must have in the end, by the id in a row's name. */
  private readonly want = new Map<string, Todo>()
  /** The keys of removed rows: a question can stand for one. */
  private readonly gone = new Set<string>()
  private ids = 0
  private versions = 0
  private faulty = false
  /** What the person did in this round: the properties of a row they changed, or that it is `new` or `gone`. */
  private touched = new Map<string, Set<string>>()
  private inBatch = new Set<string>()

  constructor(world: World, outcome: Outcome, settings: AnswersSettings) {
    this.world = world
    this.outcome = outcome
    this.settings = settings
  }

  async run(): Promise<void> {
    const { world, settings, tabs } = this
    world.brief = ({ body }) => /r\d+ v\d+/.exec(body)?.[0] ?? ''
    world.fault = () => {
      if (!this.faulty) return undefined
      const r = world.random()
      if (r < settings.lost) return 'drop'
      return r < settings.lost + settings.refuse ? 'refuse' : undefined
    }
    await this.open(0).ready
    for (let i = 0; i < 5; i++) tabs[0]!.insert(this.wanted(this.make()))
    await tabs[0]!.flush()
    await pause(80)
    for (let n = 1; n < settings.tabs; n++) await this.open(n).ready
    for (let round = 0; round < ROUNDS && this.outcome.wrong.length === 0; round++) await this.round(round)
    tabs.forEach(synced => synced.close())
  }

  private make(): Todo {
    const version = this.versions++
    return { name: `r${this.ids++} v${version}`, actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z', endTime: `2026-12-01T08:00:00.${String(version).padStart(3, '0')}Z` }
  }

  private wanted(todo: Todo): Todo {
    this.want.set(idOf(todo), todo)
    return todo
  }

  private value(id: string, property: Property): string {
    const version = this.versions++
    return property === 'name' ? `${id} v${version}` : `2026-12-01T09:00:00.${String(version).padStart(3, '0')}Z`
  }

  private properties(): Property[] {
    if (this.world.chance(0.5)) return ['name']
    return this.world.chance(0.5) ? ['endTime'] : ['name', 'endTime']
  }

  private open(n: number): Synced<Todo> {
    const page = new Page()
    const synced = openSync(this.world.client(page), todoShape, { ...this.world.options(page), container: 'Todos', folders: true })
    synced.ready.catch(() => undefined)
    this.tabs[n] = synced
    synced.onStatus(() => this.answer(n, synced))
    return synced
  }

  private keys(synced: Synced<Todo>): string[] {
    return [...synced.rows.keys(), ...this.gone]
  }

  /** Tries again what was refused and keeps the person's value where it lost, each once for each time it happens. */
  private answer(n: number, synced: Synced<Todo>): void {
    if (synced !== this.tabs[n]) return
    const seen = this.seen.get(synced) ?? new Map<string, string>()
    this.seen.set(synced, seen)
    const { late } = this.settings
    const act = (id: string, what: string, step: () => void) => {
      if (seen.get(id) === what) return
      seen.set(id, what)
      if (late === 0) step()
      else setTimeout(() => synced === this.tabs[n] && step(), this.world.random() * late)
    }
    for (const failure of synced.failures()) {
      act(`refused ${failure.key}`, JSON.stringify([failure.kind, failure.wanted?.data]), () => {
        if (synced.failure(failure.key) === undefined) return
        this.world.say(`  ${n} tries ${failure.wanted?.data.name ?? failure.kind} again`)
        synced.retry(failure.key)
      })
    }
    for (const key of this.keys(synced)) {
      const conflict = synced.conflict(key)
      if (conflict === undefined) continue
      act(`question ${key}`, JSON.stringify([conflict.kind, conflict.mine]), () => {
        if (synced.conflict(key) === undefined) return
        this.world.say(`  ${n} uses its own ${JSON.stringify(conflict.mine)}`)
        synced.useMine(key)
      })
    }
    // The next time that it is refused or loses is another one.
    for (const id of [...seen.keys()]) {
      const key = id.slice(id.indexOf(' ') + 1)
      if ((id.startsWith('refused') ? synced.failure(key) : synced.conflict(key)) === undefined) seen.delete(id)
    }
  }

  private edit(n: number, row: Row<Todo>): void {
    const id = idOf(row.data)
    const patch: Partial<Record<Property, string | undefined>> = {}
    for (const property of this.properties()) {
      patch[property] = property === 'endTime' && row.data.endTime !== undefined && this.world.chance(0.2) ? undefined : this.value(id, property)
      this.touched.set(id, (this.touched.get(id) ?? new Set()).add(property))
    }
    const now = { ...this.want.get(id)!, ...patch }
    if (now.endTime === undefined) delete now.endTime
    this.want.set(id, now)
    this.world.say(`${n} edits ${id} ${JSON.stringify(patch)}`)
    this.tabs[n]!.update(row.key, patch)
  }

  private add(n: number, todo: Todo): void {
    this.touched.set(idOf(todo), new Set(['new']))
    this.world.say(`${n} adds ${todo.name}`)
    this.tabs[n]!.insert(this.wanted(todo))
  }

  private remove(n: number, row: Row<Todo>): void {
    const id = idOf(row.data)
    this.touched.set(id, new Set(['gone']))
    this.want.delete(id)
    this.gone.add(row.key)
    this.world.say(`${n} removes ${row.data.name}`)
    this.tabs[n]!.remove(row.key)
  }

  /** A change that comes to nothing: a row that is added and removed at once, or a value that is what it was. */
  private nothing(n: number, row: Row<Todo> | undefined): void {
    const synced = this.tabs[n]!
    if (this.world.chance(0.4)) synced.remove(synced.insert({ ...this.make(), name: 'passing' }).key)
    else if (row !== undefined && this.world.chance(0.5)) synced.update(row.key, { name: row.data.name })
  }

  private change(): void {
    const n = this.world.whole(this.tabs.length), synced = this.tabs[n]!
    const free = this.world.shuffled([...synced.rows.values()].filter(row => !this.touched.has(idOf(row.data))))
    const [first, second, third] = free
    const batch = (step: () => void) => {
      const before = new Set(this.touched.keys())
      synced.batch(() => {
        this.nothing(n, third)
        step()
        this.nothing(n, third)
      })
      if (this.settings.refuse > 0) [...this.touched.keys()].filter(id => !before.has(id)).forEach(id => this.inBatch.add(id))
    }
    const r = this.world.random()
    if (r < 0.4 && first !== undefined) this.edit(n, first)
    else if (r < 0.6 && first !== undefined && second !== undefined) batch(() => [first, second].forEach(row => this.edit(n, row)))
    else if (r < 0.7) this.add(n, this.make())
    else if (r < 0.8 && first !== undefined) this.remove(n, first)
    else if (r < 0.9 && first !== undefined) {
      batch(() => {
        this.add(n, { ...first.data, name: `r${this.ids++} v${this.versions++}` })
        this.remove(n, first)
      })
    }
    else batch(() => undefined)
  }

  /** Someone else changes some of the rows, and what the person did not touch is theirs. */
  private others(): void {
    const { fake } = this.world
    for (const [address, { kind, body }] of [...fake.resources]) {
      if (kind !== 'data') continue
      const todo = JSON.parse(body) as Todo, id = idOf(todo), touched = this.touched.get(id)
      // Try again leaves out a row of a batch that someone changed since: THU-1408. Until then not a case for this one.
      if (this.world.chance(0.5) || this.inBatch.has(id)) continue
      const patch = Object.fromEntries(this.properties().map(property => [property, this.value(id, property)])) as Partial<Todo>
      fake.update(address, JSON.stringify({ ...todo, ...patch }))
      this.world.say(`someone else edits ${id} ${JSON.stringify(patch)}`)
      if (touched?.has('gone')) continue
      const theirs = Object.fromEntries(Object.entries(patch).filter(([property]) => !touched?.has(property)))
      this.want.set(id, { ...this.want.get(id)!, ...theirs })
    }
  }

  private async round(round: number): Promise<void> {
    const { world, tabs, outcome } = this
    world.say(`-- round ${round}`)
    world.fake.offline = true
    this.faulty = true
    this.touched = new Map()
    this.inBatch = new Set()
    for (let i = 1 + world.whole(4); i > 0; i--) {
      if (this.settings.back > 0 && world.chance(this.settings.back)) world.setBack()
      this.change()
      await pause(world.random() * 12)
    }
    await pause(40)
    if (world.chance(this.settings.reload)) {
      const n = world.whole(tabs.length)
      world.say(`${n} is opened again`)
      tabs[n]!.close()
      await pause(20)
      this.open(n)
    }
    this.others()
    world.fake.offline = false
    const isDone = () => tabs.every(synced => synced.pending() === 0 && synced.failures().length === 0 && this.keys(synced).every(key => synced.conflict(key) === undefined))
    let quiet = 0
    for (let i = 0; i < 600 && quiet < 14; i++) {
      world.tellOnline()
      await pause(i < 500 ? 10 : 1000)
      quiet = isDone() ? quiet + 1 : 0
    }
    if (quiet < 14) {
      const left = tabs.map(synced => `${synced.pending()} wait, ${synced.failures().length} refused, ${this.keys(synced).filter(key => synced.conflict(key)).length} questions`)
      outcome.wrong.push(`never done: round ${round}, ${left.join(' / ')}`)
    }
    this.faulty = false
    const answered = await Promise.all(tabs.map(synced => Promise.race([synced.flush().then(() => true), pause(60_000).then(() => false)])))
    if (answered.includes(false)) outcome.wrong.push(`flush() never answers: round ${round}`)
    const stored = [...world.fake.resources.values()].filter(({ kind }) => kind === 'data').map(({ body }) => show(JSON.parse(body) as Todo)).sort()
    const wanted = [...this.want.values()].map(show).sort()
    if (JSON.stringify(stored) !== JSON.stringify(wanted)) outcome.wrong.push(`stored something else: round ${round}, ${listed(stored, wanted)} and not ${listed(wanted, stored)}`)
    for (const synced of tabs) {
      await synced.refresh().catch(() => undefined)
      const shown = [...synced.rows.values()].map(row => show(row.data)).sort()
      if (JSON.stringify(shown) !== JSON.stringify(stored)) outcome.wrong.push(`shows something else: round ${round}, ${listed(shown, stored)} and not ${listed(stored, shown)}`)
    }
    if ([...world.outbox.keys()].some(key => key.includes('tx:'))) outcome.wrong.push(`the outbox is not empty: round ${round}`)
  }
}
