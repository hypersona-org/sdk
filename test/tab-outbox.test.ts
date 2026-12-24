import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StorageAdapter } from '@tanstack/offline-transactions'
import { TabOutbox } from '../src/tab-outbox.js'

/** What the page keeps on the device, for every tab. */
class Device implements StorageAdapter {
  readonly values = new Map<string, string>()
  get = async (key: string) => this.values.get(key) ?? null
  set = async (key: string, value: string) => void this.values.set(key, value)
  delete = async (key: string) => void this.values.delete(key)
  keys = async () => [...this.values.keys()]
  clear = async () => this.values.clear()
}

/** Every lock is free. */
const locks = {
  request: async (_: string, __: unknown, callback: (lock: unknown) => unknown) => callback({}),
} as unknown as LockManager

// THU-1225: two tabs of the app, where one disconnects just as the other writes.
describe('a disconnect in another tab', () => {
  const open: TabOutbox[] = []
  const tab = async (device: Device) => {
    const outbox = new TabOutbox(device, 'todos', locks, async () => undefined)
    open.push(outbox)
    await outbox.requestLeadership()
    return outbox
  }

  afterEach(() => open.splice(0).forEach(outbox => outbox.releaseLeadership()))

  it('is not undone by a change that is written again after a failed try', async () => {
    const device = new Device()
    const outbox = await tab(device)
    await outbox.storage.set('tx:1', 'first try')
    await outbox.storage.set('tx:1', 'second try')
    expect([...device.values.values()]).toEqual(['second try'])

    // Removed by the other tab. This one did not hear of it yet.
    device.values.clear()
    await outbox.storage.set('tx:1', 'third try')
    expect(device.values.size).toBe(0)
    // It still has the change, and a new one is kept as before.
    expect(await outbox.storage.get('tx:1')).toBe('third try')
    await outbox.storage.set('tx:2', 'a new change')
    expect([...device.values.values()]).toEqual(['a new change'])
  })

  it('is not undone by a change that is being written again when this tab hears of it', async () => {
    const device = new Device()
    const outbox = await tab(device)
    await outbox.storage.set('tx:1', 'first try')
    const read = device.get
    vi.spyOn(device, 'get').mockImplementationOnce(async (key) => {
      const change = await read(key)
      await new Promise(resolve => setTimeout(resolve, 5))
      return change
    })
    await Promise.all([outbox.storage.set('tx:1', 'second try'), outbox.letGo()])
    expect(device.values.size).toBe(0)
  })

  it('writes a change to the device after all when the first time failed', async () => {
    const device = new Device()
    const outbox = await tab(device)
    vi.spyOn(device, 'set').mockRejectedValueOnce(new Error('The device is full'))
    await expect(outbox.storage.set('tx:1', 'first try')).rejects.toThrow('full')
    await outbox.storage.set('tx:1', 'second try')
    expect([...device.values.values()]).toEqual(['second try'])
  })

  it('also removes what was moved after it read the list of changes', async () => {
    const device = new Device()
    const outbox = await tab(device)
    device.values.set('todos|tab closed|tx:1', 'a change')
    const remove = device.delete
    vi.spyOn(device, 'delete').mockImplementationOnce(async (key) => {
      // The other tab has its own copy by now, and saw that the first one was still there.
      device.values.set('todos|tab other|tx:1', 'a change')
      await remove(key)
    })
    await outbox.clear()
    expect(device.values.size).toBe(0)
  })
})

// THU-1225: a tab closed while its new row was being stored, and hears that it is while another tab takes over.
describe('a closed tab whose new row is stored while its changes are moved', () => {
  const closed = 'todos|tab closed|'

  it('leaves the address to the changes that follow', async () => {
    const device = new Device()
    device.values.set(`${closed}address:row`, 'https://example.org/row')
    device.values.set(`${closed}tx:1`, 'makes the row')
    device.values.set(`${closed}tx:2`, 'changes the row')
    const read = device.get
    vi.spyOn(device, 'get').mockImplementation(async (key) => {
      const change = await read(key)
      // Done in the closed tab, just after it was read here.
      if (key === `${closed}tx:1`) device.values.delete(key)
      // The device takes a moment for each change, so a clean-up in between has the time to run.
      await new Promise(resolve => setTimeout(resolve, 2))
      return change
    })
    const outbox = new TabOutbox(device, 'todos', locks, async () => undefined)
    await outbox.requestLeadership()
    expect(outbox.addressOf('row')).toBe('https://example.org/row')
    expect([...device.values.keys()].sort()).toEqual(['todos|address:row', 'todos|tx:2'])

    await outbox.storage.delete('tx:2')
    await vi.waitFor(() => expect(device.values.size).toBe(0))
    outbox.releaseLeadership()
  })
})
