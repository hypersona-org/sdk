import { describe, expect, it } from 'vitest'
import { Lws } from '../src/lws.js'
import type { StorageNotification } from '../src/lws.js'
import { FakeHypersona, NOTIFICATIONS } from './fake-hypersona.js'

// FIXTURE: test/fake-hypersona.ts checks no token, grant or consent. Nothing here is evidence about access checks.

async function until(check: () => boolean, what: string) {
  for (let tries = 0; tries < 400; tries++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`Gave up waiting for ${what}`)
}

describe('follow', () => {
  it('subscribes, hears an event, opens the stream again when it ends, and removes its subscription when stopped', async () => {
    const fake = new FakeHypersona({ notifications: true })
    const lws = new Lws(fake.fetch)
    const heard: StorageNotification[] = []
    let opens = 0
    const stop = new AbortController()
    const following = lws.follow(NOTIFICATIONS, [fake.root], event => heard.push(event), { signal: stop.signal, onOpen: () => opens++, retry: 5 })

    await until(() => fake.open === 1, 'the stream')
    fake.emit('Create', `${fake.root}1`)
    await until(() => heard.length === 1, 'the first event')
    expect(heard[0]).toMatchObject({ type: ['Create'], object: `${fake.root}1` })

    // The server ends the stream, as it does after an hour: the same subscription is opened again.
    fake.endStreams()
    await until(() => opens === 2 && fake.open === 1, 'the stream again')
    fake.emit('Update', `${fake.root}1`)
    await until(() => heard.length === 2, 'the event after the reconnect')
    expect(fake.subscriptionsMade).toBe(1)

    stop.abort()
    await expect(following).resolves.toBeUndefined()
    expect(fake.subscriptions.size).toBe(0)
    expect(fake.open).toBe(0)
  })

  it('subscribes anew when its subscription is gone', async () => {
    const fake = new FakeHypersona({ notifications: true })
    const stop = new AbortController()
    let opens = 0
    const following = new Lws(fake.fetch).follow(NOTIFICATIONS, [fake.root], () => undefined, { signal: stop.signal, onOpen: () => opens++, retry: 5 })
    await until(() => opens === 1, 'the stream')
    // Removed elsewhere, or ended by its expiry: the server ends the stream and the address answers 404.
    fake.subscriptions.clear()
    fake.endStreams()
    await until(() => opens === 2, 'a new stream')
    expect(fake.subscriptionsMade).toBe(2)
    stop.abort()
    await following
  })

  it('waits and tries again while the network is away', async () => {
    const fake = new FakeHypersona({ notifications: true })
    fake.offline = true
    const stop = new AbortController()
    let opens = 0
    const following = new Lws(fake.fetch).follow(NOTIFICATIONS, [fake.root], () => undefined, { signal: stop.signal, onOpen: () => opens++, retry: 5, retryMax: 20 })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(opens).toBe(0)
    fake.offline = false
    await until(() => opens === 1, 'the stream once online')
    stop.abort()
    await following
  })

  it('rejects when the server refuses the subscription', async () => {
    const fake = new FakeHypersona({ notifications: true })
    // A topic the server does not hold is refused with 422.
    await expect(new Lws(fake.fetch).follow(NOTIFICATIONS, [`${fake.root}nowhere`], () => undefined, { retry: 5 })).rejects.toMatchObject({ status: 422 })
  })

  it('ends at once when stopped while waiting', async () => {
    const fake = new FakeHypersona({ notifications: true })
    fake.offline = true
    const stop = new AbortController()
    const following = new Lws(fake.fetch).follow(NOTIFICATIONS, [fake.root], () => undefined, { signal: stop.signal, retry: 60_000 })
    await new Promise(resolve => setTimeout(resolve, 10))
    stop.abort()
    await expect(following).resolves.toBeUndefined()
  })

  it('stops and removes its subscription when onEvent throws, and when the stream is refused', async () => {
    const fake = new FakeHypersona({ notifications: true })
    const following = new Lws(fake.fetch).follow(NOTIFICATIONS, [fake.root], () => {
      throw new Error('the app broke')
    }, { retry: 5 })
    await until(() => fake.open === 1, 'the stream')
    fake.emit('Create', `${fake.root}1`)
    await expect(following).rejects.toThrow('the app broke')
    expect(fake.subscriptions.size).toBe(0)

    // Subscribed, then the stream itself is refused with a 4xx that subscribing again does not mend.
    fake.streamStatus = 403
    await expect(new Lws(fake.fetch).follow(NOTIFICATIONS, [fake.root], () => undefined, { retry: 5 })).rejects.toMatchObject({ status: 403 })
    expect(fake.subscriptions.size).toBe(0)
  })
})
