import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Parser } from 'n3'
import type { FileKind } from '../../src/files.js'
import { todoShape } from '../../src/generated/todo.js'
import type { ShapeBinding } from '../../src/shape.js'
import { openFileSync, openSync } from '../../src/sync.js'
import type { Synced } from '../../src/sync.js'
import { DOCUMENT } from '../fake-hypersona.js'
import type { Outcome, World } from './world.js'
import { Page, pause, play } from './world.js'

/**
 * A person changes three rows a few times while offline, some of the changes in batches. Someone else changes some of
 * the same rows. Some requests are refused, and the person tries those again. In the end every property of every row
 * holds the person's last value where only the person changed it, the other's where only the other did, and there was a
 * question where both did.
 */
export interface PropertiesSettings {
  /** To-dos, or pages: a file with a title and mentions in its metadata. */
  kind: 'rows' | 'pages'
  tabs: number
  /** How often a change goes in one batch with another. */
  batch: number
  /** How often the server refuses a change, and how often in all at most. */
  refuse: number
  refusals: number
  /** How often the connection drops a request, or loses its answer. */
  lost: number
  /** How often the page closes and opens again before the device is online. */
  reload: number
  /** How often someone else changes a row. */
  others: number
}

export const PROPERTIES: PropertiesSettings = { kind: 'rows', tabs: 1, batch: 0.5, refuse: 0, refusals: 99, lost: 0.15, reload: 0.5, others: 0.6 }

type Values = Record<string, unknown>
type Synchronized = Synced<Record<string, unknown>>

/** What a history needs to know of to-dos, or of pages. */
interface Kind {
  names: string[]
  /** The property that every row has. */
  always: string
  prepare: (world: World) => void
  open: (world: World, page: Page) => Synchronized
  /** The values of a new row. */
  first: (n: number, value: (name: string, who: string) => unknown) => Values
  read: (world: World, address: string) => Values
  /** Someone else, who has the newest version, stores these values. */
  write: (world: World, address: string, values: Values) => void
}

const fixture = (name: string) => readFileSync(join(import.meta.dirname, '..', '..', 'fixtures', 'todo-1.6.0', name), 'utf8')
const shape = { ...todoShape, properties: {
  ...todoShape.properties,
  due: { iri: 'https://schema.org/scheduledTime', kind: 'dateTime', required: false },
  description: { iri: 'https://schema.org/description', kind: 'string', required: false },
  tags: { iri: 'https://schema.org/keywords', kind: 'string', required: false, many: true },
} } as unknown as ShapeBinding<Record<string, unknown>>

const rows: Kind = {
  names: ['name', 'due', 'description', 'tags'],
  always: 'name',
  prepare: ({ fake }) => {
    fake.context = fixture('Todo.context.jsonld')
    fake.schema = JSON.parse(fixture('Todo.schema.json')) as object
  },
  open: (world, page) => openSync(world.client(page), shape, { ...world.options(page), container: 'Todos' }),
  first: (n, value) => ({ name: `start${n}`, description: `d${n}`, tags: [`t${n}`, 'x'], due: value('due', 'start'), actionStatus: 'PotentialActionStatus', dateCreated: '2026-11-17T16:00:00.000Z' }),
  read: ({ fake }, address) => JSON.parse(fake.resources.get(address)!.body) as Values,
  write: ({ fake }, address, values) => fake.update(address, JSON.stringify({ ...JSON.parse(fake.resources.get(address)!.body) as Values, ...values })),
}

const TITLE = 'http://purl.org/dc/terms/title'
const MENTIONS = 'https://schema.org/mentions'
const documentKind: FileKind<Record<string, unknown>> = { iri: DOCUMENT, name: 'Document', mediaType: 'text/markdown', details: {
  title: { iri: TITLE, kind: 'string', required: false },
  mentions: { iri: MENTIONS, kind: 'iri', required: false, many: true },
} }

/** A page's body is the file; its title and mentions stand in its metadata, stored with a request of their own. */
const pages: Kind = {
  names: ['body', 'title', 'mentions'],
  always: 'body',
  prepare: () => undefined,
  open: (world, page) => openFileSync(world.client(page), documentKind, { ...world.options(page), container: 'Docs', folders: true }) as unknown as Synchronized,
  first: n => ({ body: `# Start ${n}`, title: `start${n}`, mentions: [`https://example.org/start${n}`] }),
  read: ({ fake }, address) => {
    const triples = new Parser({ baseIRI: address }).parse(fake.resources.get(`${address}/meta`)!.body)
    const of = (property: string) => triples.filter(({ predicate }) => predicate.value === property).map(({ object }) => object.value).sort()
    const mentions = of(MENTIONS)
    return { body: fake.resources.get(address)!.body, title: of(TITLE)[0], mentions: mentions.length === 0 ? undefined : mentions }
  },
  write: (world, address, values) => {
    if ('body' in values) world.fake.update(address, values.body as string, 'text/markdown')
    if (!('title' in values) && !('mentions' in values)) return
    const kept = world.fake.resources.get(`${address}/meta`)!.body.split('\n').filter(line => !('title' in values && line.includes(TITLE)) && !('mentions' in values && line.includes(MENTIONS)))
    if ('title' in values) kept.push(`<${address}> <${TITLE}> ${JSON.stringify(values.title)} .`)
    for (const iri of values.mentions as string[] | undefined ?? []) kept.push(`<${address}> <${MENTIONS}> <${iri}> .`)
    world.fake.update(`${address}/meta`, kept.join('\n'), 'text/turtle')
  },
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const show = (value: unknown) => value === undefined ? '-' : JSON.stringify(value)
const brief = (values: Values) => JSON.stringify(values, (_, value: unknown) => value === undefined ? 'none' : value)

/** One row: what it began with, and what each side made of it last. */
interface Subject {
  key: string
  address: string
  start: Values
  mine: Map<string, unknown>
  theirs: Map<string, unknown>
  asked: Set<string>
  /** What the person saw and sent again with Try again. */
  pressed: Map<string, unknown>
}

export function properties(seed: number, settings: PropertiesSettings = PROPERTIES): Promise<Outcome> {
  return play(seed, async (world, outcome) => {
    const { fake } = world
    const kind = settings.kind === 'rows' ? rows : pages, { names } = kind
    kind.prepare(world)
    let count = 0
    const day = () => {
      count += 1
      return `2026-12-${String(1 + count % 27).padStart(2, '0')}T08:${String(count % 60).padStart(2, '0')}:00.000Z`
    }
    const value = (name: string, who: string): unknown => {
      if (name === 'due') return day()
      count += 1
      if (name === 'mentions') return [`https://example.org/${who}${count}`]
      return name === 'tags' ? [`${who}${count}`, 'x'] : `${who}${count}`
    }
    const open = (): { synced: Synchronized } => {
      const synced = kind.open(world, new Page())
      synced.ready.catch(() => undefined)
      return { synced }
    }
    const tabs = [open()]
    const first = tabs[0]!.synced
    await first.ready
    const made = [0, 1, 2].map(n => first.insert(kind.first(n, value)).key)
    await first.flush()
    await pause(300)
    while (tabs.length < settings.tabs) {
      tabs.push(open())
      await tabs.at(-1)!.synced.ready
    }
    const stored = (address: string) => kind.read(world, address)
    const subjects: Subject[] = made.map((key) => {
      const address = first.rows.get(first.currentKey(key))!.resource!
      return { key: first.currentKey(key), address, start: stored(address), mine: new Map(), theirs: new Map(), asked: new Set(), pressed: new Map() }
    })
    faults(world, settings)
    fake.offline = true

    const some = () => {
      const chosen = names.filter(() => world.chance(0.45))
      return chosen.length > 0 ? chosen : [world.pick(names)!]
    }
    const edit = (subject: Subject) => {
      const patch: Values = {}
      for (const name of some()) {
        patch[name] = name !== kind.always && world.chance(0.15) ? undefined : value(name, 'me')
        subject.mine.set(name, patch[name])
      }
      world.say(`edit ${subject.address.split('/').at(-1)} ${brief(patch)}`)
      first.update(subject.key, patch)
    }
    const changes = 2 + world.whole(4)
    for (let i = 0; i < changes; i++) {
      if (world.chance(settings.batch)) {
        world.say('batch')
        first.batch(() => world.shuffled(subjects).slice(0, 2).forEach(edit))
      }
      else edit(subjects[world.whole(2)]!)
      await pause(3)
    }
    await pause(200)
    for (const subject of subjects) {
      if (!world.chance(settings.others)) continue
      const patch = Object.fromEntries(some().map(name => [name, value(name, 'they')]))
      names.forEach(name => name in patch && subject.theirs.set(name, patch[name]))
      world.say(`they ${subject.address.split('/').at(-1)} ${brief(patch)}`)
      kind.write(world, subject.address, patch)
    }
    if (world.chance(settings.reload)) {
      world.say('opened again')
      first.close()
      await pause(20)
      tabs[0] = open()
    }
    const look = () => tabs.forEach(({ synced }) => subjects.forEach((subject) => {
      Object.keys(synced.conflict(subject.key)?.mine ?? {}).filter(name => !subject.asked.has(name)).forEach((name) => {
        subject.asked.add(name)
        world.say(`question about ${name} of ${subject.address.split('/').at(-1)}`)
      })
    }))
    tabs.forEach(({ synced }) => synced.onStatus(look))
    fake.offline = false
    if (world.chance(0.7)) {
      world.say('reads first')
      await tabs[0]!.synced.refresh().catch(() => undefined)
    }
    tabs.forEach(({ synced }) => synced.retryNow())
    const calm = async () => {
      for (let quiet = 0, i = 0; quiet < 30 && i < 2500; i++) {
        await pause(10)
        if (i % 100 === 99) tabs.forEach(({ synced }) => synced.retryNow())
        quiet = tabs.every(({ synced }) => synced.pending() === 0) ? quiet + 1 : 0
      }
    }
    await calm()
    const { synced } = tabs[0]!
    for (let i = 0; i < 12 && synced.failures().length > 0; i++) {
      for (const failure of synced.failures()) {
        const subject = subjects.find(one => synced.currentKey(one.key) === failure.key || one.key === failure.key)
        const wanted = failure.wanted?.data
        names.forEach(name => subject?.pressed.set(name, wanted?.[name]))
        world.say(`try again ${failure.key.split('/').at(-1)}`)
        synced.retry(failure.key)
      }
      await calm()
    }
    look()
    subjects.forEach(subject => judge(subject, stored(subject.address), names, outcome))
    if (synced.failures().length > 0) outcome.wrong.push(`still refused: ${synced.failures().length}`)
    if (tabs.some(tab => tab.synced.pending() > 0)) outcome.wrong.push('changes still wait')
    tabs.forEach(tab => tab.synced.close())
  })
}

function faults(world: World, settings: PropertiesSettings): void {
  let refusals = 0
  const each = new Map<string, number>()
  world.brief = ({ body }) => {
    if (!body.startsWith('{')) return JSON.stringify(body)
    const values = JSON.parse(body) as Values
    delete values['@context']
    return brief(values)
  }
  world.fault = ({ method, url }) => {
    if (method !== 'PUT') return undefined
    const r = world.random()
    if (r < settings.lost) return world.chance(0.5) ? 'drop' : 'lose answer'
    const count = each.get(url) ?? 0
    if (r >= settings.lost + settings.refuse || count >= 3 || refusals >= settings.refusals) return undefined
    refusals += 1
    each.set(url, count + 1)
    return 'refuse'
  }
}

/** Whether the person pressed Try again on a value of their own for this property. */
const isAnswered = ({ pressed, start, theirs }: Subject, name: string) =>
  pressed.has(name) && !same(pressed.get(name), start[name]) && !same(pressed.get(name), theirs.get(name))

function judge(subject: Subject, now: Values, names: string[], outcome: Outcome): void {
  const at = subject.address.split('/').at(-1)
  for (const name of names) {
    const value = now[name], what = `${name} of ${at} is ${show(value)}`
    const byMe = subject.mine.has(name), byThem = subject.theirs.has(name), asked = subject.asked.has(name)
    const mine = subject.mine.get(name), theirs = subject.theirs.get(name)
    if (!byMe && !byThem && !same(value, subject.start[name])) outcome.wrong.push(`nobody changed it: ${what}, was ${show(subject.start[name])}`)
    if (!byMe && byThem && !same(value, theirs)) outcome.wrong.push(`theirs is gone: ${what}, not ${show(theirs)}`)
    if (byMe && !byThem && !asked && !same(value, mine)) outcome.wrong.push(`mine is gone: ${what}, not ${show(mine)}`)
    if (byMe && !byThem && asked) outcome.notes.push(`needless question: ${what}`)
    if (!byMe || !byThem) continue
    if (same(value, theirs)) {
      if (!asked) outcome.wrong.push(`both changed it, mine is gone and nobody asked: ${what}`)
    }
    else if (asked) outcome.notes.push(`asked, and theirs was overwritten: ${what}, not ${show(theirs)}`)
    // Try again writes what the person saw as refused: that is an answer, also for what they made of it later.
    else (isAnswered(subject, name) && same(value, mine) || subject.pressed.has(name) && same(subject.pressed.get(name), value) ? outcome.notes : outcome.wrong).push(`both changed it, theirs is gone and nobody asked: ${what}, not ${show(theirs)}`)
  }
}
