import type { StorageAdapter } from '@tanstack/offline-transactions'
import { TabOutbox } from '../../src/tab-outbox.js'
import type { Outcome, World } from './world.js'
import { Page, pause, play } from './world.js'

/**
 * The outboxes of a few tabs, without the rest of the sync: one tab makes a row, changes it and closes while the server
 * stores it, and others open, look, close or disconnect meanwhile. Every storage call and every lock takes a time that
 * the seed decides, so the steps of the tabs fall in every order. No change is sent without the address of its row, and
 * nothing stays behind.
 */
export interface TabOrderSettings {
  /** What the other tabs do, besides opening and looking for changes that a closed tab left. */
  others: 'stay' | 'close' | 'disconnect'
}

export const TAB_ORDER: TabOrderSettings = { others: 'stay' }

const SCOPE = 'outbox'
const ROW = 'urn:uuid:row'
const ADDRESS = 'https://hypersona.test/row'

export function tabOrder(seed: number, settings: TabOrderSettings = TAB_ORDER): Promise<Outcome> {
  return play(seed, (world, outcome) => new TabOrder(world, outcome, settings).run())
}

/** A tab that sends what is in its outbox, as TanStack's executor does: a new row first, then the changes of it. */
class Tab {
  readonly name: string
  readonly box: TabOutbox
  open = true
  /** Another tab disconnected, and this one heard it. */
  told = false
  /** The addresses this tab heard itself. */
  readonly heard = new Map<string, string>()
  private readonly order: TabOrder
  private readonly queue: string[] = []
  private readonly seen = new Set<string>()
  private busy = false

  constructor(order: TabOrder, name: string) {
    this.order = order
    this.name = name
    this.box = new TabOutbox(order.storage(), SCOPE, order.locks(), () => order.steps(1))
    this.box.onLeadershipChange((leading) => {
      if (leading) void this.load()
    })
  }

  async start(): Promise<void> {
    if (await this.box.requestLeadership()) await this.load()
  }

  /** Reads the outbox, and sends what is new in it. */
  private async load(): Promise<void> {
    for (const key of (await this.box.storage.keys()).filter(each => each.startsWith('tx:'))) {
      if (await this.box.storage.get(key) === null || this.seen.has(key)) continue
      this.seen.add(key)
      this.queue.push(key)
    }
    await this.send()
  }

  /** A change of a row of its own. */
  async change(id: string): Promise<void> {
    this.seen.add(`tx:${id}`)
    await this.box.storage.set(`tx:${id}`, id)
    this.queue.push(`tx:${id}`)
    await this.send()
  }

  private async send(): Promise<void> {
    if (this.busy) return
    this.busy = true
    while (this.queue.length > 0 && this.open) {
      const next = this.queue.indexOf('tx:create')
      const [key] = this.queue.splice(Math.max(next, 0), 1) as [string]
      if (key === 'tx:create') {
        await this.order.steps(6)
        this.heard.set(ROW, ADDRESS)
        if (this.queue.length > 0) await this.box.keepAddress(ROW, ADDRESS)
        this.order.world.say(`${this.name} hears that the row is stored`)
      }
      else if (key.startsWith('tx:edit')) {
        if (!this.heard.has(ROW) && this.box.addressOf(ROW) === undefined) await this.box.findAddresses([ROW])
        const address = this.heard.get(ROW) ?? this.box.addressOf(ROW)
        this.order.world.say(`${this.name} sends ${key} to ${address}`)
        if (address === undefined) this.order.nowhere(`${this.name} ${key}`)
        await this.order.steps(4)
      }
      else await this.order.steps(12)
      await this.box.storage.delete(key)
    }
    this.busy = false
    if (this.queue.length > 0 && this.open) await this.send()
  }

  close(): void {
    this.open = false
    this.box.releaseLeadership()
    this.order.world.say(`${this.name} closes`)
  }
}

class TabOrder {
  readonly world: World
  private readonly outcome: Outcome
  private readonly settings: TabOrderSettings
  private readonly tabs: Tab[] = []
  private disconnected = false

  constructor(world: World, outcome: Outcome, settings: TabOrderSettings) {
    this.world = world
    this.outcome = outcome
    this.settings = settings
  }

  /** Waits for a time that lets up to so many steps of other tabs go first, about. */
  steps(most: number): Promise<void> {
    return pause((1 + this.world.whole(most)) * (1 + this.world.random() * 4))
  }

  storage(): StorageAdapter {
    const store = this.world.store(this.world.outbox, new Page())
    const slowly = <A extends unknown[], R>(step: (...given: A) => Promise<R>) => (...given: A): Promise<R> => {
      const answer = step(...given)
      return pause(this.world.random() * 5).then(() => answer)
    }
    return { get: slowly(store.get), set: slowly(store.set), delete: slowly(store.delete), keys: slowly(store.keys), clear: slowly(store.clear) }
  }

  /** The page's locks, each asked for a moment later. */
  locks(): LockManager {
    const { world } = this
    return { request: async (...given: Parameters<LockManager['request']>) => {
      await pause(world.random() * 5)
      return await (navigator.locks.request as (...all: unknown[]) => Promise<unknown>)(...given)
    } } as unknown as LockManager
  }

  nowhere(change: string): void {
    // After a disconnect nothing is kept, on purpose.
    if (!this.disconnected) this.outcome.wrong.push(`sent to a row nobody knows: ${change}`)
  }

  private tab(name: string): Tab {
    const tab = new Tab(this, name)
    this.tabs.push(tab)
    return tab
  }

  async run(): Promise<void> {
    const { world, outcome, tabs } = this
    const count = 1 + world.whole(3)
    const maker = this.tab('A')
    await Promise.all([this.make(maker), ...['B', 'C', 'D'].slice(0, count).map((name, index) => this.other(name, index, maker))])
    await pause(500)
    // Later every open tab looks. If none is open, the next page opens.
    if (this.settings.others !== 'disconnect' && !tabs.some(tab => tab.open)) await this.tab('next').start()
    for (let i = 0; i < 3; i++) {
      tabs.filter(tab => tab.open && !tab.told).forEach(tab => void tab.box.look())
      await pause(500)
    }
    if (world.outbox.size > 0) outcome.wrong.push(`left behind: ${[...world.outbox.keys()].join(', ')}`)
    tabs.forEach(tab => tab.box.releaseLeadership())
  }

  /** Makes a row and changes it, and closes while the server stores it. The closed page still hears the answer. */
  private async make(tab: Tab): Promise<void> {
    const { world } = this, { box } = tab
    await box.requestLeadership()
    await box.storage.set('tx:create', 'create')
    await box.storage.set('tx:edit1', 'edit1')
    if (world.chance(0.4)) await box.storage.set('tx:edit2', 'edit2')
    this.made()
    const answer = this.steps(14)
    await this.steps(5)
    tab.close()
    await answer
    world.say('A hears that its row is stored')
    await box.keepAddress(ROW, ADDRESS)
    await box.storage.delete('tx:create')
  }

  private made: () => void = () => undefined
  private readonly isMade = new Promise<void>((resolve) => { this.made = resolve })

  private async other(name: string, index: number, maker: Tab): Promise<void> {
    const { world, settings, tabs } = this
    const tab = this.tab(name)
    await this.steps(25)
    await tab.start()
    if (world.chance(0.5)) void tab.change(`own ${name}`)
    for (let i = world.whole(4); i > 0; i--) {
      await this.steps(8)
      await tab.box.look()
    }
    if (settings.others === 'close' && world.chance(0.4)) {
      await this.steps(5)
      tab.close()
    }
    if (settings.others !== 'disconnect' || index !== 0) return
    await this.steps(10)
    await this.isMade
    world.say(`${name} disconnects`)
    this.disconnected = true
    tab.open = false
    await tab.box.clear()
    tab.box.releaseLeadership()
    for (const each of tabs) {
      if (each === tab || (each === maker && !maker.open)) continue
      each.told = true
      void each.box.letGo()
    }
  }
}
