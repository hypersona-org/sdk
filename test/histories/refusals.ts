import type { Todo } from '../generated/todo-1.0.0.js'
import { todoShape } from '../generated/todo-1.0.0.js'
import { openSync } from '../../src/sync.js'
import type { Synced } from '../../src/sync.js'
import type { Outcome, World } from './world.js'
import { Page, pause, play } from './world.js'

/**
 * Three rows and two days offline: changes alone and in batches, which the server refuses or not as it likes, while
 * someone else changes and deletes the same rows. The person tries some of them again, makes others, and opens the page
 * anew. Then the newest value the person chose for each property must be stored, or listed with that value, unless
 * someone else set the same property later. In the end everything is accepted, and nothing may be left.
 */
export interface RefusalsSettings {
  /** How often the server refuses a request. */
  refuse: number
}

export const REFUSALS: RefusalsSettings = { refuse: 0.5 }

type Property = 'name' | 'endTime' | 'dateCreated'
const PROPERTIES: Property[] = ['name', 'endTime', 'dateCreated']
/** What the person chose last for a row: the values that must be there, or that it is gone. */
type Wish = Partial<Record<Property, string>> | 'gone'

const START = Date.parse('2026-11-17T10:00:00.000Z')
/** A time for each number. No time is chosen twice: a change back to what is stored would be taken for a lost one. */
const time = (n: number) => new Date(START + n * 60_000).toISOString()
const todo = (name: string): Todo => ({ name, actionStatus: 'PotentialActionStatus', dateCreated: time(0), endTime: time(0) })

export function refusals(seed: number, settings: RefusalsSettings = REFUSALS): Promise<Outcome> {
  return play(seed, (world, outcome) => new Refusals(world, outcome, settings).run())
}

class Refusals {
  private readonly world: World
  private readonly outcome: Outcome
  private refuse: number
  private tab!: Synced<Todo>
  /** The address of each row, which is its key from the first read on. */
  private keys: string[] = []
  private readonly names = new Map<string, string>()
  private readonly wish = new Map<string, Wish>()
  /** What someone else set after the person did. */
  private readonly theirs = new Map<string, Set<string>>()
  /** The names the person gave each row. */
  private readonly chosen = new Map<string, string[]>()
  /** The names the server had at some moment: a change back to one can be no change at all. */
  private readonly stored = new Set<string>()
  private readonly deletedElsewhere = new Set<string>()
  private versions = 0

  constructor(world: World, outcome: Outcome, settings: RefusalsSettings) {
    this.world = world
    this.outcome = outcome
    this.refuse = settings.refuse
  }

  async run(): Promise<void> {
    const { world } = this
    world.brief = ({ body }) => {
      if (body === '') return ''
      const { name, endTime, dateCreated } = JSON.parse(body) as Todo
      return [name, endTime, dateCreated].join(' ')
    }
    this.open()
    const made = ['a', 'b', 'c'].map(name => ({ name, key: this.tab.insert(todo(name)).key }))
    await pause(500)
    await this.tab.flush()
    made.forEach(({ name, key }) => this.names.set(this.tab.currentKey(key), name))
    this.keys = [...this.names.keys()]
    world.fault = ({ body }) => {
      if (world.chance(this.refuse)) return 'refuse'
      if (body !== '') this.stored.add((JSON.parse(body) as Todo).name)
      return undefined
    }
    for (let day = 0; day < 2; day++) await this.day()
    this.look('at rest')
    if (world.chance(0.5)) {
      await this.reload()
      this.look('after a reload')
    }
    await this.allAccepted()
    this.tab.close()
  }

  private wrong(what: string): void {
    this.outcome.wrong.push(what)
  }

  private open(): void {
    const page = new Page()
    this.tab = openSync(this.world.client(page), todoShape, { ...this.world.options(page), container: 'Todos' })
  }

  private async reload(): Promise<void> {
    this.world.say('the page opens again')
    await pause(50)
    this.tab.close()
    await pause(100)
    this.open()
    await this.tab.ready
    await pause(200)
  }

  private goes(online: boolean): void {
    this.world.say(online ? 'online' : 'offline')
    this.world.fake.offline = !online
    this.world.online = online
    if (online) this.world.tellOnline()
  }

  private async settled(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await pause(1500)
      this.world.tellOnline()
    }
    await pause(300)
    for (const { key, kind, wanted, notSent = [] } of this.tab.failures()) {
      if (kind === 'update' && wanted === undefined) this.wrong(`a failure does not say what was wanted: ${this.nameOf(key)}`)
      for (const one of notSent) {
        if (one.kind === 'update' && one.wanted === undefined) this.wrong(`notSent does not say what was wanted: ${this.nameOf(one.key)}`)
      }
    }
  }

  private nameOf(key: string): string {
    return this.names.get(key) ?? key
  }

  /** A new change of a refused row takes the place of it and of what came after it in its batch, as `retry` says. */
  private inPlaceOfRetry(key: string): void {
    const failure = this.tab.failure(key)
    failure?.notSent?.forEach(one => this.wish.delete(this.tab.currentKey(one.key)))
    if (failure !== undefined || this.tab.conflict(key) !== undefined) this.wish.delete(key)
  }

  /** A name for the row: sometimes one that the person chose before, when the server only ever refused it. */
  private newName(key: string): string {
    const { world, chosen } = this, before = chosen.get(key) ?? [], shown = this.tab.rows.get(key)?.data.name
    const again = world.chance(0.5) ? world.pick(before.filter(name => name !== shown && !this.stored.has(name))) : undefined
    const name = again ?? `${this.nameOf(key)}${++this.versions}`
    chosen.set(key, [...before, name])
    return name
  }

  private edit(key: string): void {
    const { world, tab } = this
    if (!tab.rows.has(key)) return
    const patch: Exclude<Wish, 'gone'> = {}
    if (world.chance(0.6)) patch.name = this.newName(key)
    if (world.chance(0.4) || patch.name === undefined) patch.endTime = time(++this.versions)
    if (world.chance(0.25)) patch.dateCreated = time(++this.versions)
    world.say(`edits ${this.nameOf(key)} ${JSON.stringify(patch)}`)
    this.inPlaceOfRetry(key)
    const before = this.wish.get(key)
    this.wish.set(key, { ...(before === 'gone' ? {} : before), ...patch })
    Object.keys(patch).forEach(name => this.theirs.get(key)?.delete(name))
    tab.update(key, patch)
  }

  private remove(key: string): void {
    if (!this.tab.rows.has(key)) return
    this.world.say(`removes ${this.nameOf(key)}`)
    this.inPlaceOfRetry(key)
    this.wish.set(key, 'gone')
    this.theirs.delete(key)
    this.tab.remove(key)
  }

  private change(): void {
    const key = this.world.pick(this.keys)!
    if (this.world.chance(0.12)) this.remove(key)
    else this.edit(key)
  }

  private someoneElse(): void {
    const { world, wish } = this, key = world.pick(this.keys)!
    const now = world.fake.resources.get(key)
    if (now === undefined) return
    const stored = JSON.parse(now.body) as Todo, mine = wish.get(key)
    if (world.chance(0.2)) {
      this.someoneDeletes(key, stored)
      return
    }
    const name = world.pick(PROPERTIES)!, n = ++this.versions
    const same = mine === undefined || mine === 'gone' || world.chance(0.7) ? undefined : mine[name]
    const value = same ?? (name === 'name' ? `${this.nameOf(key)}${n} of theirs` : time(n))
    world.say(`someone else sets ${name} of ${this.nameOf(key)} to ${value}`)
    world.fake.update(key, JSON.stringify({ ...stored, [name]: value }))
    if (name === 'name') this.stored.add(value)
    this.theirs.set(key, new Set([...this.theirs.get(key) ?? [], name]))
  }

  private someoneDeletes(key: string, stored: Todo): void {
    const { world, wish } = this, mine = wish.get(key)
    world.say(`someone else deletes ${this.nameOf(key)}`)
    world.fake.resources.delete(key)
    this.deletedElsewhere.add(key)
    if (mine === undefined || mine === 'gone') return
    // What was stored went with the row: only what waits must be told.
    const waits = PROPERTIES.filter(name => mine[name] !== undefined && mine[name] !== stored[name] && this.theirs.get(key)?.has(name) !== true)
    if (waits.length === 0) wish.delete(key)
    else wish.set(key, Object.fromEntries(waits.map(name => [name, mine[name]!])))
  }

  /** Changes without a connection, then the server answers, and the person tries some of it again. */
  private async day(): Promise<void> {
    const { world } = this
    this.goes(false)
    for (let i = 2 + world.whole(4); i > 0; i--) {
      if (world.chance(0.6)) {
        world.say('a batch')
        const many = 2 + world.whole(2)
        this.tab.batch(() => {
          for (let n = 0; n < many; n++) this.change()
        })
      }
      else this.change()
      await pause(5 + world.whole(30))
      if (world.chance(0.2)) this.someoneElse()
    }
    if (world.chance(0.5)) this.someoneElse()
    this.goes(true)
    await this.settled()
    if (world.chance(0.6)) {
      this.someoneElse()
      await this.tab.refresh().catch(() => undefined)
    }
    if (world.chance(0.4)) await this.reload()
    await this.triesAgain()
  }

  private async triesAgain(): Promise<void> {
    const { world } = this
    for (let i = 1 + world.whole(3); i > 0; i--) {
      const key = world.pick(this.tab.failures())?.key
      if (key !== undefined) {
        world.say(`tries ${this.nameOf(key)} again`)
        this.tab.retry(key)
        await (world.chance(0.5) ? this.settled() : pause(world.whole(60)))
      }
      if (world.chance(0.3)) this.edit(world.pick(this.keys)!)
    }
    await this.settled()
  }

  /** What the app can show of a row that is not stored as the person wants it. */
  private listed(key: string) {
    const { tab } = this, failure = tab.failure(key), question = tab.conflict(key)
    return {
      values: { ...(failure?.wanted?.data), ...(question?.mine) } as Partial<Record<Property, string>>,
      isAny: failure !== undefined || question !== undefined,
      isRemoval: failure?.kind === 'delete' || question?.kind === 'delete',
      /** In what was not sent after a refused change: Try again there sends it. */
      isNotSent: tab.failures().some(({ notSent = [] }) => notSent.some(one => tab.currentKey(one.key) === key)),
    }
  }

  private look(when: string): void {
    for (const [key, wanted] of this.wish) {
      const row = this.world.fake.resources.get(key), listed = this.listed(key), name = this.nameOf(key)
      if (listed.isNotSent) continue
      if (wanted === 'gone') {
        if (row !== undefined && !listed.isRemoval) this.wrong(`${when}: ${name} is not removed and not listed (${this.tab.status(key)})`)
      }
      else if (row === undefined && !listed.isAny) this.wrong(`${when}: ${name} is gone, and its change is not listed`)
      else this.lookAt(when, key, wanted, row === undefined ? undefined : JSON.parse(row.body) as Todo)
    }
  }

  private lookAt(when: string, key: string, wanted: Exclude<Wish, 'gone'>, stored: Todo | undefined): void {
    const { values } = this.listed(key)
    for (const property of PROPERTIES) {
      const value = wanted[property], what = `${when}: ${property} of ${this.nameOf(key)}`
      if (value === undefined || stored?.[property] === value || values[property] === value) continue
      if (this.theirs.get(key)?.has(property)) {
        if (values[property] === undefined) this.outcome.notes.push(`${what} is theirs, and nobody is asked`)
      }
      else this.wrong(`${what} is ${stored?.[property] ?? 'gone'}, listed as ${values[property] ?? 'nothing'}, and the person wanted ${value} (${this.tab.status(key)})`)
    }
  }

  /** Of all failures, not only of those to try again: such a row is gone from the server because the person removed it. */
  private calledElsewhere(): boolean {
    const { tab, wish, deletedElsewhere } = this
    const found = tab.failures().some(({ key, status }) => status === 404 && wish.get(key) === 'gone' && !deletedElsewhere.has(key))
    if (found) this.wrong('a row that the person removed is called deleted elsewhere')
    return found
  }

  private keeps(key: string): void {
    this.world.say(`keeps ${this.nameOf(key)}`)
    if (this.tab.conflict(key)!.kind === 'delete') this.wish.set(key, 'gone')
    this.tab.useMine(key)
  }

  /** The server takes everything from here on. Each question is answered with `useMine`, and the rest is tried again. */
  private async allAccepted(): Promise<void> {
    const { world, tab } = this
    world.say('-- everything is accepted')
    this.refuse = 0
    const open = () => this.keys.filter(key => tab.conflict(key) !== undefined)
    // A change of a row that is gone for good stays listed: there is nothing to write it to.
    const failed = () => tab.failures().filter(({ kind, key }) => kind !== 'update' || tab.rows.has(key) || world.fake.resources.has(key))
    for (let i = 0; i < 12 && (failed().length > 0 || open().length > 0); i++) {
      if (this.calledElsewhere()) return
      failed().forEach(({ key }) => tab.retry(key))
      await this.settled()
      open().forEach(key => this.keeps(key))
      await this.settled()
    }
    if (this.calledElsewhere()) return
    if (failed().length > 0 || open().length > 0) this.wrong('trying again never ends')
    if (this.outcome.wrong.length === 0) this.look('at the end')
    for (const key of this.keys) {
      if (['saving', 'waiting'].includes(tab.status(key))) this.wrong(`at the end: ${this.nameOf(key)} is ${tab.status(key)}`)
    }
    if (tab.pending() > 0) this.wrong(`at the end: ${tab.pending()} wait`)
  }
}
