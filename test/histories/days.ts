import type { Todo } from '../generated/todo-1.0.0.js'
import { todoShape } from '../generated/todo-1.0.0.js'
import { openSync } from '../../src/sync.js'
import type { Row, Synced } from '../../src/sync.js'
import type { Outcome, World } from './world.js'
import { Page, pause, play } from './world.js'

/**
 * Days of a person with a bad connection: offline, offline while the browser knows it, a busy server, a slow answer.
 * After each part of a day the app calls flush(): it answers, no row says `saving`, a page that dies at that moment
 * loses nothing, `onStatus` told every status, and once the device is online the server has all of it.
 */
export interface DaysSettings {
  tabs: number
  refuse: number
  /** How often the page dies right after flush() answered. For one tab. */
  die: number
  /** Whether two changes can be made in one millisecond. */
  sameMoment: boolean
  /** How often the clock of the device is set back before a change. */
  back: number
}

export const DAYS: DaysSettings = { tabs: 1, refuse: 0.1, die: 0.3, sameMoment: true, back: 0 }

const ROUNDS = 6
type Net = 'online' | 'offline' | 'hidden' | 'busy'
const NETS: Net[] = ['online', 'offline', 'offline', 'hidden', 'busy']

interface Tab {
  page: Page
  synced: Synced<Todo>
  /** The keys this tab made or changed. */
  keys: Set<string>
  /** The last status `onStatus` told for each key. */
  heard: Map<string, string>
}

const idOf = (todo: Todo) => todo.name.split(' ')[0]!
const todo = (name: string): Todo => ({ name, actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' })

export function days(seed: number, settings: DaysSettings = DAYS): Promise<Outcome> {
  return play(seed, (world, outcome) => new Days(world, outcome, settings).run())
}

class Days {
  private readonly world: World
  private readonly outcome: Outcome
  private readonly settings: DaysSettings
  private readonly tabs: Tab[] = []
  private net: Net = 'online'
  private refusing = false
  /** What the server must have in the end, by the id in the name. */
  private readonly want = new Map<string, string>()
  private readonly refused = new Set<string>()
  /** Rows another tab may not have heard of yet: one row, one tab, for as long as a round lasts. */
  private busy = new Set<string>()
  /** Rows with a change that was listed as not sent, and that is not sent any more. */
  private readonly dropped = new Set<string>()
  /** Rows that the person removed. A page that died before its copy had that shows them again. */
  private readonly removed = new Set<string>()
  private ids = 0
  private versions = 0

  constructor(world: World, outcome: Outcome, settings: DaysSettings) {
    this.world = world
    this.outcome = outcome
    this.settings = settings
  }

  async run(): Promise<void> {
    const { world, tabs, settings } = this
    world.slow = () => world.chance(0.1) ? world.random() * 60 : world.random() * 5
    world.brief = ({ body }) => /r\d+ v\d+/.exec(body)?.[0] ?? ''
    world.fault = ({ body }) => {
      if (this.net === 'busy') return 'busy'
      return this.refusing && body.includes(' no"') ? 'refuse' : undefined
    }
    while (tabs.length < settings.tabs) {
      tabs.push(this.open())
      await tabs.at(-1)!.synced.ready
    }
    this.refusing = settings.refuse > 0
    for (let round = 0; round < ROUNDS && this.outcome.wrong.length === 0; round++) {
      await this.round(round)
      if (world.chance(0.5)) await this.evening(round)
    }
    tabs.forEach(({ synced }) => synced.close())
  }

  private open(): Tab {
    const page = new Page()
    const synced = openSync(this.world.client(page), todoShape, { ...this.world.options(page), container: 'Todos', folders: true })
    synced.ready.catch(() => undefined)
    const tab: Tab = { page, synced, keys: new Set(), heard: new Map() }
    synced.onStatus(() => {
      this.keys(tab).forEach(key => tab.heard.set(key, synced.status(key)))
    })
    return tab
  }

  private keys({ keys, synced }: Tab): string[] {
    return [...new Set([...keys, ...synced.rows.keys()])]
  }

  private goes(net: Net): void {
    const was = this.net
    this.net = net
    this.world.say(net)
    this.world.fake.offline = net === 'offline' || net === 'hidden'
    this.world.online = net !== 'hidden'
    // The browser tells when it knew: a connection that was only bad comes back in silence, sometimes.
    if (net === 'online' && this.world.chance(0.7) || was === 'hidden' && net !== 'hidden') this.world.tellOnline()
  }

  private moment(): void {
    if (!this.settings.sameMoment) this.world.clock.pass(2)
  }

  private add({ synced, keys }: Tab, folder?: string): void {
    const id = `r${this.ids++}`, no = this.world.chance(this.settings.refuse), name = `${id} v${this.versions++}${no ? ' no' : ''}`
    if (no) this.refused.add(id)
    else this.want.set(id, name)
    this.busy.add(id)
    this.world.say(`adds ${name}`)
    this.moment()
    keys.add(synced.insert(todo(name), folder === undefined ? {} : { folder }).key)
  }

  private edit({ synced, keys }: Tab, row: Row<Todo>): void {
    const id = idOf(row.data), name = `${id} v${this.versions++}`
    if (this.settings.tabs > 1) this.busy.add(id)
    this.want.set(id, name)
    this.world.say(`edits ${name}`)
    this.moment()
    keys.add(row.key)
    this.inPlaceOfRetry(synced, row.key)
    this.dropped.delete(id)
    synced.update(row.key, { name })
  }

  private remove({ synced, keys }: Tab, row: Row<Todo>): void {
    const id = idOf(row.data)
    this.busy.add(id)
    this.want.delete(id)
    this.removed.add(id)
    this.world.say(`removes ${id}`)
    this.moment()
    keys.add(row.key)
    this.inPlaceOfRetry(synced, row.key)
    synced.remove(row.key)
  }

  /**
   * A new change to a refused row, its removal too, takes the place of trying again, and drops what came after it in its
   * batch, as `retry` says.
   */
  private inPlaceOfRetry(synced: Tab['synced'], key: string): void {
    this.notSent(synced, key).forEach(one => this.dropped.add(one))
  }

  /** The rows, by the id in the name, with a change that was not sent after a refused one: of this row, or of any. */
  private notSent(synced: Tab['synced'], after?: string): string[] {
    return synced.failures().filter(({ key }) => after === undefined || key === after)
      .flatMap(({ notSent = [] }) => notSent)
      .flatMap(({ key }) => synced.rows.get(synced.currentKey(key))?.data.name.split(' ')[0] ?? [])
  }

  private change(tab: Tab): void {
    const { world } = this, { synced } = tab
    const rows = world.shuffled([...synced.rows.values()].filter(({ data }) => /^r\d/.test(data.name) && !this.busy.has(idOf(data)) && !this.refused.has(idOf(data))))
    const [first] = rows
    const r = world.random()
    if (r < 0.6 && r >= 0.35 && first !== undefined) this.edit(tab, first)
    else if (r < 0.7 && r >= 0.6 && first !== undefined) this.remove(tab, first)
    else if (r < 0.8 && r >= 0.7) synced.batch(() => rows.slice(0, 2).forEach(row => this.edit(tab, row)))
    else if (r < 0.85 && r >= 0.8) {
      synced.batch(() => undefined)
      // Not a row with a question or a refusal: this would answer it.
      if (first !== undefined && synced.conflict(first.key) === undefined && synced.failure(first.key) === undefined) synced.update(first.key, { name: first.data.name })
    }
    else if (r < 0.9 && r >= 0.85) synced.batch(() => synced.remove(synced.insert(todo('passing')).key))
    else if (r < 0.95 && r >= 0.9) {
      this.moment()
      const folder = synced.addFolder(`Folder ${this.versions++}`)
      tab.keys.add(folder.key)
      this.add(tab, folder.key)
    }
    else if (r >= 0.95) {
      this.moment()
      const { key } = synced.insert(todo('passing'))
      this.moment()
      synced.remove(key)
    }
    else this.add(tab)
  }

  /** Part of a day: a few changes while the connection comes and goes, then flush(). */
  private async round(round: number): Promise<void> {
    const { world, tabs, outcome } = this
    world.say(`-- round ${round}`)
    if (this.settings.tabs > 1) this.busy = new Set()
    for (let i = 1 + world.whole(6); i > 0; i--) {
      if (world.chance(0.35)) this.goes(world.pick(NETS)!)
      if (this.settings.back > 0 && world.chance(this.settings.back)) world.setBack()
      this.change(world.pick(tabs)!)
      if (world.chance(0.6)) await pause(world.random() * 25)
    }
    const n = world.whole(tabs.length), tab = tabs[n]!
    const answered = await Promise.race([tab.synced.flush().then(() => true), pause(60_000).then(() => false)])
    // What is on the device at this moment is what a page that opens next has.
    const device = new Map(world.device), outbox = new Map(world.outbox)
    const saving = this.keys(tab).filter(key => tab.synced.status(key) === 'saving')
    world.say(`flush() ${answered ? 'answers' : 'does not answer'}, ${this.net}`)
    if (!answered) outcome.wrong.push(`flush() never answers: round ${round}, ${this.net}, ${tab.synced.pending()} wait`)
    else if (saving.length > 0) outcome.wrong.push(`says saving after flush(): round ${round}, ${this.net}, ${saving.length}`)
    if (tabs.length === 1 && world.chance(this.settings.die)) {
      world.say('the page dies')
      world.crash(tab.page)
      world.device = device
      world.outbox = outbox
      tabs[0] = this.open()
      if (world.chance(0.5)) this.goes('online')
      await Promise.race([tabs[0].synced.ready.catch(() => undefined), pause(300)])
      return
    }
    await pause(40)
    if (this.net !== 'online' || tab.synced.pending() === 0) this.heard(tab, `round ${round}, ${this.net}`)
  }

  private heard(tab: Tab, when: string): void {
    for (const key of this.keys(tab)) {
      const is = tab.synced.status(key), heard = tab.heard.get(key) ?? 'synced'
      if (is !== heard) this.outcome.wrong.push(`onStatus did not tell: ${when}, a row is ${is} and was told as ${heard}`)
    }
  }

  /** The device is online and stays so: everything is sent. */
  private async evening(round: number): Promise<void> {
    const { world, tabs, outcome } = this
    this.goes('online')
    const sent = async () => {
      for (let i = 0; i < 600 && tabs.some(({ synced }) => synced.pending() > 0); i++) {
        world.tellOnline()
        await pause(i < 500 ? 10 : 1000)
      }
      const done = await Promise.race([Promise.all(tabs.map(({ synced }) => synced.flush())).then(() => true), pause(60_000).then(() => false)])
      if (!done) outcome.wrong.push(`flush() never answers: the evening of round ${round}`)
      await pause(60)
    }
    await sent()
    // A page that died before it saved what it heard, or that did not hear of another tab's change yet, can ask about
    // the person's own change. Both values are the person's: one of them has to stand.
    const asked = new Set<string>()
    for (let i = 0; i < 4; i++) {
      for (const { synced } of tabs) {
        for (const [key, row] of synced.rows) {
          if (synced.conflict(key) === undefined) continue
          outcome.notes.push(`question about the person's own change${i === 0 ? '' : ', again'}: round ${round}, ${row.data.name}`)
          world.say(`keeps ${JSON.stringify(synced.conflict(key))}`)
          asked.add(idOf(row.data))
          synced.useMine(key)
        }
      }
      await sent()
    }
    for (const tab of tabs) {
      for (const key of this.keys(tab)) {
        const is = tab.synced.status(key)
        if (is !== 'synced' && is !== 'failed') outcome.wrong.push(`at rest and not synced: round ${round}, a row is ${is}`)
      }
      this.heard(tab, `the evening of round ${round}`)
    }
    const stored = [...world.fake.resources.values()].filter(({ kind }) => kind === 'data').map(({ body }) => (JSON.parse(body) as Todo).name).sort()
    for (const name of stored) {
      const [id] = name.split(' ')
      if (asked.has(id!)) this.want.set(id!, name)
    }
    for (const id of asked) {
      if (!stored.some(name => name.startsWith(`${id} `))) this.want.delete(id)
    }
    // A row that is changed in one tab and removed in another, or by a page that died: the removal stands, and the
    // change that lost is listed, with what was wanted.
    for (const { synced } of tabs) {
      for (const { kind, status, wanted } of synced.failures()) {
        if (kind !== 'update' || status === 422 || wanted === undefined) continue
        const id = idOf(wanted.data)
        outcome.notes.push(`changed and removed: round ${round}, ${wanted.data.name}`)
        if (this.want.get(id) === wanted.data.name) this.want.delete(id)
      }
    }
    // After a change of a row that was deleted elsewhere, the rest of its batch is not sent. It must be listed for that,
    // and with what was wanted when its own row is gone too.
    for (const { wanted } of tabs.flatMap(({ synced }) => synced.failures()).flatMap(({ notSent = [] }) => notSent)) {
      const id = wanted === undefined ? undefined : idOf(wanted.data)
      if (id === undefined || this.want.get(id) !== wanted!.data.name || stored.some(name => name.startsWith(`${id} `))) continue
      outcome.notes.push(`listed as not sent, and removed: round ${round}, ${wanted!.data.name}`)
      this.want.delete(id)
    }
    // Dropped as well, and of a row that an earlier page had removed: the removal stands.
    for (const id of this.dropped) {
      if (!this.removed.has(id) || !this.want.has(id) || stored.some(name => name.startsWith(`${id} `))) continue
      outcome.notes.push(`dropped, and removed: round ${round}, ${this.want.get(id)}`)
      this.want.delete(id)
    }
    for (const { synced } of tabs) this.notSent(synced).forEach(id => this.dropped.add(id))
    for (const name of stored) {
      const id = name.split(' ')[0]!, last = this.want.get(id)
      if (last === undefined || !this.dropped.has(id)) continue
      if (last !== name) outcome.notes.push(`listed as not sent, or dropped with that: round ${round}, ${last}`)
      this.want.set(id, name)
    }
    const wanted = [...this.want.values()].sort()
    if (JSON.stringify(stored) !== JSON.stringify(wanted)) outcome.wrong.push(`stored something else: round ${round}, ${stored.filter(name => !wanted.includes(name)).join(', ') || 'nothing'} and not ${wanted.filter(name => !stored.includes(name)).join(', ') || 'nothing'}`)
    this.busy = new Set()
  }
}
