import type { Todo } from '../../src/generated/todo.js'
import { todoShape } from '../../src/generated/todo.js'
import { createClient } from '../../src/index.js'
import { openSync } from '../../src/sync.js'
import type { Synced, Row } from '../../src/sync.js'
import { BASE, PERSONA } from '../fake-hypersona.js'
import type { Outcome, World } from './world.js'
import { Page, pause, play } from './world.js'

/**
 * Rows move between a folder and none, as Folio and Chronicle move a page: the copy and the removal in one batch. Pages
 * edit, move, go offline, try again, put a refusal away, and close while they are busy. An item is never gone, unless a
 * person put its refusal away, and a copy is stored once.
 *
 * A row's name is `item|copy|version`. A copy is one insert, a version one edit.
 */
export interface MovesSettings {
  tabs: number
  /** How often the server refuses a change. */
  refuse: number
  /** How often a step is that a page closes and another one opens. */
  close: number
  /** Whether someone else edits rows too. */
  others: boolean
  /** Whether one batch changes and removes several rows, also ones that still wait. */
  mixed: boolean
}

export const MOVES: MovesSettings = { tabs: 2, refuse: 0, close: 0.07, others: true, mixed: false }

interface Tab {
  page: Page
  synced: Synced<Todo>
}

const base: Todo = { name: '', actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' }

const parts = (name: string) => name.split('|') as [item: string, copy: string, version: string]

export function moves(seed: number, settings: MovesSettings = MOVES): Promise<Outcome> {
  return play(seed, (world, outcome) => new Moves(world, outcome, settings).run())
}

class Moves {
  private readonly world: World
  private readonly outcome: Outcome
  private readonly settings: MovesSettings
  private readonly tabs: Tab[] = []
  private items = 0
  private copies = 0
  private versions = 0
  /** The last version of each item. */
  private readonly newest = new Map<string, number>()
  /** The items whose refusal the person put away, or that a batch removed. */
  private readonly gaveUp = new Set<string>()
  private refusing = false
  private folder = ''

  constructor(world: World, outcome: Outcome, settings: MovesSettings) {
    this.world = world
    this.outcome = outcome
    this.settings = settings
  }

  async run(): Promise<void> {
    const { world, settings, tabs } = this
    world.brief = ({ body }) => /i\d+\|c\d+\|v\d+/.exec(body)?.[0] ?? ''
    world.fault = ({ method, body }) => this.refusing && (method !== 'POST' || body.includes('|c')) && world.chance(settings.refuse) ? 'refuse' : undefined
    tabs.push(await this.open())
    const first = tabs[0]!.synced
    const folder = first.addFolder('Groceries')
    for (let i = 0; i < 4; i++) first.insert({ ...base, name: this.name(`i${this.items++}`, `c${this.copies++}`) })
    await first.flush()
    await pause(60)
    this.folder = first.folders.get(first.currentKey(folder.key))!.container!
    while (tabs.length < settings.tabs) tabs.push(await this.open())
    this.refusing = true
    for (let step = 0; step < 26; step++) await this.step()
    await this.settle()
  }

  private async open(): Promise<Tab> {
    const page = new Page()
    const synced = openSync(this.world.client(page), todoShape, { ...this.world.options(page), container: 'Todos', folders: true })
    // A page that opens offline has no rows from the server, and is used all the same.
    await Promise.race([synced.ready.catch(() => undefined), pause(400)])
    return { page, synced }
  }

  /** The name of a new version of an item. */
  private name(item: string, copy: string): string {
    const version = this.versions++
    this.newest.set(item, version)
    return `${item}|${copy}|v${version}`
  }

  private rows({ synced }: Tab): Row<Todo>[] {
    return [...synced.rows.values()].filter(row => row.data.name.includes('|'))
  }

  /** The rows with nothing under way. */
  private free(tab: Tab): Row<Todo>[] {
    return this.rows(tab).filter(row => tab.synced.status(row.key) === 'synced')
  }

  private attempt(what: string, step: () => void): void {
    try {
      step()
    }
    catch (error) {
      this.world.say(`THROWS ${what} ${String(error)}`)
      // A row that another tab moved can still be listed for a while: THU-1373.
      const known = this.settings.tabs > 1 && /there is no item in the collection|was not found in the collection/.test(String(error))
      this.outcome[known ? 'notes' : 'wrong'].push(`throws: ${what} ${String(error).slice(0, 90)}`)
    }
  }

  private move(at: number, rows: Row<Todo>[]): void {
    const { synced } = this.tabs[at]!
    if (rows.length === 0) return
    this.attempt('move', () => synced.batch(() => rows.forEach((row) => {
      const [item, , version] = parts(row.data.name)
      const name = `${item}|c${this.copies++}|${version}`
      this.world.say(`${at} moves ${row.data.name} to ${name}`)
      synced.insert({ ...row.data, name }, row.folder === undefined ? { folder: this.folder } : {})
      synced.remove(row.key)
    })))
  }

  private edit(at: number, rows: Row<Todo>[]): void {
    const { synced } = this.tabs[at]!
    const each = (row: Row<Todo>) => {
      const [item, copy] = parts(row.data.name)
      const name = this.name(item, copy)
      this.world.say(`${at} edits ${row.data.name} to ${name}`)
      synced.update(row.key, { name })
    }
    if (rows.length === 1) this.attempt('edit', () => each(rows[0]!))
    else if (rows.length > 1) this.attempt('edits', () => synced.batch(() => rows.forEach(each)))
  }

  /** Changes and one removal in a batch, also of copies that wait to be sent. */
  private mix(at: number): void {
    const tab = this.tabs[at]!
    const some = this.world.shuffled(this.rows(tab).filter(row => !['failed', 'conflict'].includes(tab.synced.status(row.key)))).slice(0, 3)
    this.attempt('mix', () => tab.synced.batch(() => some.forEach((row, index) => {
      const [item, copy] = parts(row.data.name)
      if (index === 1 && this.world.chance(0.4)) {
        this.world.say(`${at} removes ${row.data.name}`)
        this.gaveUp.add(item)
        tab.synced.remove(row.key)
        return
      }
      const name = this.name(item, copy)
      this.world.say(`${at} edits ${row.data.name} to ${name}, in a batch`)
      tab.synced.update(row.key, { name })
    })))
  }

  /** Someone else, always online, edits a row the server has. */
  private async other(): Promise<void> {
    const { fake } = this.world
    const found = this.world.pick([...fake.resources].filter(([, resource]) => resource.kind === 'data'))
    if (found === undefined) return
    const was = fake.offline
    fake.offline = false
    const todo = JSON.parse(found[1].body) as Todo
    const [item, copy] = parts(todo.name)
    const name = this.name(item, copy)
    const todos = await createClient({ base: BASE, persona: PERSONA, fetch: fake.fetch }).shape(todoShape, { container: 'Todos' })
    await todos.update(await todos.read(found[0]), { ...todo, name }).then(() => this.world.say(`someone else edits ${todo.name} to ${name}`), () => undefined)
    fake.offline = was
  }

  private retry(at: number): void {
    const one = this.world.pick(this.tabs[at]!.synced.failures())
    if (one === undefined) return
    const everywhere = this.world.chance(0.4)
    this.world.say(`${at} tries ${one.kind} of ${one.wanted?.data.name ?? one.key} again${everywhere ? ', in every tab' : ''}`)
    for (const { synced } of everywhere ? this.tabs : [this.tabs[at]!]) this.attempt('retry', () => synced.retry(one.key))
  }

  private dismiss(at: number): void {
    const { synced } = this.tabs[at]!
    const one = this.world.pick(synced.failures())
    if (one === undefined) return
    const names = [one, ...one.notSent ?? []].map(each => each.wanted?.data.name ?? synced.rows.get(each.key)?.data.name)
    // Without a name it can be any of them.
    if (names.includes(undefined)) this.newest.forEach((_, item) => this.gaveUp.add(item))
    names.forEach(name => name !== undefined && this.gaveUp.add(parts(name)[0]))
    this.world.say(`${at} puts away ${names.join(' ')}`)
    synced.dismiss(one.key)
  }

  private async step(): Promise<void> {
    const { world, settings, tabs } = this
    const at = world.whole(tabs.length), tab = tabs[at]!
    const steps: [part: number, step: () => unknown][] = [
      [0.2, () => this.move(at, world.shuffled(this.free(tab)).slice(0, 1))],
      [0.1, () => this.move(at, world.shuffled(this.free(tab)).slice(0, 2))],
      [0.06, () => this.edit(at, world.shuffled(this.free(tab)).slice(0, 2))],
      [settings.mixed ? 0.08 : 0, () => this.mix(at)],
      [0.12, () => this.edit(at, world.shuffled(this.rows(tab)).slice(0, 1))],
      [settings.others ? 0.06 : 0, () => this.other()],
      [settings.refuse > 0 ? 0.18 : 0, () => this.retry(at)],
      [settings.refuse > 0 ? 0.03 : 0, () => this.dismiss(at)],
      [0.07, () => {
        world.fake.offline = !world.fake.offline
        world.say(world.fake.offline ? 'offline' : 'online')
        if (!world.fake.offline) tabs.forEach(each => each.synced.retryNow())
      }],
      [settings.close, async () => {
        world.say(`${at} closes, another page opens`)
        tab.page.dead = true
        tab.synced.close()
        await pause(world.random() * 10)
        tabs[at] = await this.open()
      }],
      [0.07, () => pause(world.random() * 40)],
    ]
    let left = world.random() * steps.reduce((sum, [part]) => sum + part, 0)
    const chosen = steps.find(([part]) => (left -= part) < 0)
    await chosen?.[1]()
    if (world.chance(0.8)) await pause(12)
  }

  /** Every page closes, the next one that opens sends what is left, and the person tries everything again. */
  private async settle(): Promise<void> {
    const { world, outcome } = this
    world.fake.offline = false
    this.refusing = false
    for (const { page, synced } of this.tabs) {
      page.dead = true
      synced.close()
    }
    await pause(20)
    const { synced } = await this.open()
    await synced.ready
    await synced.refresh()
    // What was tried again a moment ago is in neither list until the outbox holds it.
    for (let i = 0, quiet = 0; i < 80 && (i <= 5 || quiet < 5); i++) {
      synced.retryNow()
      synced.failures().forEach(failure => this.attempt('last retry', () => synced.retry(failure.key)))
      await pause(i < 60 ? 15 : 5000)
      quiet = synced.pending() > 0 || synced.failures().length > 0 ? 0 : quiet + 1
    }
    const stored = [...world.fake.resources.values()].filter(({ kind }) => kind === 'data').map(({ body }) => (JSON.parse(body) as Todo).name).sort()
    world.say(`stored ${stored.join('  ')}`)
    const versions = new Map(stored.map(name => [parts(name)[0], parts(name)[2]]))
    const copies = stored.map(name => parts(name)[1])
    for (const [item, version] of this.newest) {
      if (this.gaveUp.has(item)) continue
      if (!versions.has(item)) outcome.wrong.push(`lost: ${item}`)
      // Two sides may have changed it, and then a question may stand: only who reads the log can tell.
      else if (versions.get(item) !== `v${version}`) outcome.notes.push(`older version: ${item} is ${versions.get(item)}, the last is v${version}`)
    }
    copies.filter((copy, index) => copies.indexOf(copy) !== index).forEach(copy => outcome.wrong.push(`twice: ${copy}`))
    if (synced.pending() > 0) outcome.wrong.push(`never done: ${synced.pending()} wait`)
    // A change of a row that is gone by now stays refused, and the person sees it.
    synced.failures().forEach(({ kind, status, detail }) => outcome.notes.push(`still refused, ${kind} ${status}: ${detail}`))
    synced.close()
  }
}
