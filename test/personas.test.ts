import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OAuthSession, PERSONAS_CHANGED_EVENT, PERSONA_CHANGED_EVENT, bearerFetch, createClient } from '../src/index.js'
import type { PersonasChangedDetail, SessionOptions } from '../src/index.js'
import { todoShape } from './generated/todo-1.0.0.js'
import { BASE } from './fake-hypersona.js'
import { CLIENT_ID, FakeOp, PERSON, REDIRECT_URI, RESOURCE, accessTokenFor } from './fake-op.js'
import type { FakeOpOptions, FakePersona } from './fake-op.js'
import { webLocks } from './web-locks.js'

// Every test here runs against test/fake-op.ts, a FAKE OP fixture that follows the server's written rules for an app in
// several personas. These tests prove how the SDK asks and what it keeps. They are not evidence about the real server.

const PERSONAL: FakePersona = { id: 'personal', name: 'Personal' }
const WORK: FakePersona = { id: 'work', name: 'Work' }
const CLUB: FakePersona = { id: 'club' }
const storageOf = ({ id }: FakePersona) => `${BASE}/p/${id}/storage`
const ACCESS = { datatypes: ['https://shapehub.org/hypersona/calendar@1.0.0#Event'], actions: ['read' as const], purpose: 'Show your week' }

const memory = () => {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    removeItem: (key: string) => { items.delete(key) },
  }
}

const setup = (personas: FakePersona[] | undefined, options: FakeOpOptions = {}) => {
  const clock = { time: 1_000_000 }
  const op = new FakeOp({ par: true, refresh: true, revocation: true, now: () => clock.time, ...(personas === undefined ? {} : { personas }), ...options })
  const store = memory()
  const session = (more: Partial<SessionOptions> = {}) => new OAuthSession({
    issuer: BASE, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, access: ACCESS, multiplePersonas: true, fetch: op.fetch, store, now: () => clock.time, ...more,
  })
  return { op, store, clock, session }
}

const connect = async (op: FakeOp, session: OAuthSession, start?: { persona: 'ask' }) => {
  const { href } = await session.start(start)
  await session.complete(op.authorize(href))
}

const changes = (session: OAuthSession) => {
  const seen: { added: (string | undefined)[], removed: (string | undefined)[] }[] = []
  session.addEventListener(PERSONAS_CHANGED_EVENT, (event) => {
    const { added, removed } = (event as CustomEvent<PersonasChangedDetail>).detail
    seen.push({ added: added.map(({ name }) => name), removed: removed.map(({ name }) => name) })
  })
  return seen
}

const names = (session: OAuthSession) => session.personas().map(({ name }) => name)
const forms = (op: FakeOp, path: string) => op.requests.filter(({ url }) => url === `${BASE}${path}`).map(({ body }) => new URLSearchParams(body))
const exchanges = (op: FakeOp) => forms(op, '/token').filter(form => form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange')
const refreshes = (op: FakeOp) => forms(op, '/token').filter(form => form.get('grant_type') === 'refresh_token')
/** The record that holds the list, next to one record for each storage. */
const listKey = (store: ReturnType<typeof memory>) => [...store.items.keys()].find(key => key.endsWith(',""]'))!
const settled = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('an app in several personas (fake OP)', () => {
  it('asks for it in every entry of the request, and holds a connection of its own in each persona', async () => {
    const { op, session } = setup([PERSONAL, WORK, CLUB])
    const app = session({ access: [ACCESS, { ...ACCESS, actions: ['create'] }] })
    await connect(op, app)

    const details = JSON.parse(forms(op, '/par')[0]!.get('authorization_details')!) as { multiple_personas?: boolean }[]
    expect(details.map(detail => detail.multiple_personas)).toEqual([true, true])
    const personas = app.personas()
    expect(personas.map(({ storage, name }) => ({ storage, name }))).toEqual([
      { storage: storageOf(PERSONAL), name: 'Personal' },
      { storage: storageOf(WORK), name: 'Work' },
      { storage: storageOf(CLUB), name: undefined },
    ])
    expect(personas.map(({ auth }) => auth.token())).toEqual([accessTokenFor('personal'), accessTokenFor('work'), accessTokenFor('club')])
    expect(op.live()).toEqual(['personal', 'work', 'club'])
    expect(app.connection()).toEqual({ subject: PERSON, storage: storageOf(PERSONAL), name: 'Personal' })
    expect(app.token()).toBe(accessTokenFor('personal'))
    expect(await app.fresh()).toBe(accessTokenFor('personal'))
  })

  it('asks for the others with the refresh token of the first, and for that storage only', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    await connect(op, session())
    expect(exchanges(op).map(form => Object.fromEntries(form))).toEqual([{
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'fixture-refresh-1-not-a-real-credential',
      subject_token_type: 'urn:ietf:params:oauth:token-type:refresh_token',
      resource: storageOf(WORK),
      client_id: CLIENT_ID,
    }])
  })

  it('gives entries that createClient takes, each with the token of its own storage', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    for (const persona of app.personas()) {
      const client = createClient({ ...persona, fetch: op.fetch })
      await client.shape(todoShape).catch(() => undefined)
    }
    const asked = op.requests.filter(({ url }) => url.startsWith(`${BASE}/p/`))
    expect(new Set(asked.map(({ url, headers }) => `${/\/p\/([^/]+)/u.exec(url)![1]} ${headers.get('Authorization')}`))).toEqual(new Set([
      `personal Bearer ${accessTokenFor('personal')}`, `work Bearer ${accessTokenFor('work')}`,
    ]))
  })

  it('keeps the same auth for a persona, so its requests share one refresh', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    expect(app.personas()[1]!.auth).toBe(app.personas()[1]!.auth)
  })

  it('asks a server that does not offer it for one persona, and lists that one', async () => {
    const { op, session } = setup(undefined, { details: undefined })
    const app = session()
    await connect(op, app)
    expect(forms(op, '/par')[0]!.get('authorization_details')).not.toContain('multiple_personas')
    expect(app.personas()).toHaveLength(1)
    expect(app.personas()[0]!.storage).toBe(app.connection()!.storage)
    expect(exchanges(op)).toHaveLength(0)
  })

  it('changes nothing without the option', async () => {
    const { op, store, session } = setup([PERSONAL, WORK])
    const app = session({ multiplePersonas: undefined })
    const seen = changes(app)
    await connect(op, app)
    expect(forms(op, '/par')[0]!.get('authorization_details')).not.toContain('multiple_personas')
    expect(app.personas()).toEqual([{ storage: storageOf(PERSONAL), name: 'Personal', auth: app, visit: expect.any(Function) as unknown }])
    expect(store.items.size).toBe(1)
    expect([...store.items.values()][0]).not.toContain('"personas"')
    expect(seen).toEqual([])
    app.disconnect()
    expect(app.personas()).toEqual([])
  })

  it('adds one persona for each approval at a server that does not offer several', async () => {
    const { op, session } = setup([PERSONAL, WORK], { offersSeveral: false })
    const app = session()
    const seen = changes(app)
    await connect(op, app)
    expect(names(app)).toEqual(['Personal'])
    op.choose(WORK)
    await connect(op, app, { persona: 'ask' })
    expect(forms(op, '/par').some(form => form.get('authorization_details')!.includes('multiple_personas'))).toBe(false)
    expect(app.personas().map(({ storage }) => storage)).toEqual([storageOf(PERSONAL), storageOf(WORK)])
    expect(seen).toEqual([{ added: ['Personal'], removed: [] }, { added: ['Work'], removed: [] }])
    expect(exchanges(op)).toHaveLength(0)
  })

  it('adds a persona of someone else who signs in on the approval page, until the app signs out', async () => {
    const { op, session } = setup([PERSONAL])
    const app = session()
    await connect(op, app)
    const { op: theirs } = setup([WORK], { subject: `${BASE}/cid/o/someone-else` })
    const later = session({ fetch: theirs.fetch })
    await connect(theirs, later, { persona: 'ask' })
    expect(names(later)).toEqual(['Personal', 'Work'])
    later.disconnect()
    expect(names(later)).toEqual([])
    expect(names(app)).toEqual([])
  })

  it('asks once for several personas when it also asks to work while the person is away', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    await connect(op, session({ whileAway: true }))
    const [asked, forItself, ...more] = JSON.parse(forms(op, '/par')[0]!.get('authorization_details')!) as Record<string, unknown>[]
    expect(asked).toMatchObject({ purpose: ACCESS.purpose, multiple_personas: true })
    expect(forItself).toEqual({ type: asked!.type, datatypes: ACCESS.datatypes, actions: ACCESS.actions, assignee: CLIENT_ID })
    expect(more).toEqual([])
  })

  it('refuses the option with a resource or without the kinds of data', () => {
    const { session } = setup([PERSONAL])
    expect(() => session({ resource: storageOf(PERSONAL) })).toThrow('exclude each other')
    expect(() => session({ access: undefined })).toThrow('needs access')
  })

  it('holds no token when the answer names a storage elsewhere', async () => {
    const { op, store, session } = setup([PERSONAL, WORK])
    const wrong: typeof fetch = async (input, init) => {
      const response = await op.fetch(input, init)
      if (String(input) !== `${BASE}/token`) return response
      const body = await response.json() as Record<string, unknown>
      return new Response(JSON.stringify({ ...body, other_personas: [{ resource: 'https://elsewhere.example/p/work/', name: 'Work' }] }))
    }
    const app = session({ fetch: wrong })
    await expect(connect(op, app)).rejects.toMatchObject({ code: 'invalid_token_response' })
    expect(app.personas()).toEqual([])
    expect(store.items.size).toBe(0)
  })
})

describe('adding and losing a persona (fake OP)', () => {
  it('adds one through the page, keeps the others in their place and tells the app once', async () => {
    const { op, session } = setup([PERSONAL])
    const app = session()
    const seen = changes(app)
    await connect(op, app)
    expect(seen).toEqual([{ added: ['Personal'], removed: [] }])

    op.choose(WORK, PERSONAL)
    await connect(op, app, { persona: 'ask' })
    expect(forms(op, '/par')[1]!.get('prompt')).toBe('select_account')
    expect(names(app)).toEqual(['Personal', 'Work'])
    expect(seen).toEqual([{ added: ['Personal'], removed: [] }, { added: ['Work'], removed: [] }])
  })

  it('keeps a persona that the person left out of a later approval, as the page says', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    op.choose(CLUB)
    await connect(op, app, { persona: 'ask' })
    expect(names(app)).toEqual(['Personal', 'Work', undefined])
    clock.time += 3_600_001
    expect(await Promise.all(app.personas().map(({ auth }) => auth.fresh!()))).toEqual([accessTokenFor('personal'), accessTokenFor('work'), accessTokenFor('club')])
  })

  it('drops a persona the person turned the app off in, and leaves the others alone', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK, CLUB])
    const app = session()
    await connect(op, app)
    const seen = changes(app)
    op.turnOff('personal')
    clock.time += 3_600_001
    expect(await app.personas()[0]!.auth.fresh!()).toBeUndefined()
    expect(names(app)).toEqual(['Work', undefined])
    expect(seen).toEqual([{ added: [], removed: ['Personal'] }])
    expect(app.connection()).toEqual({ subject: PERSON, storage: storageOf(WORK), name: 'Work' })
    expect(await app.personas()[0]!.auth.fresh!()).toBe(accessTokenFor('work'))
    // The same on the next page: the list is in the store.
    expect(names(session())).toEqual(['Work', undefined])
  })

  it('drops it on the first request that is refused, while its token has not expired', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const seen = changes(app)
    const work = bearerFetch(app.personas()[1]!.auth, BASE, op.fetch)
    expect((await work(storageOf(WORK))).status).toBe(200)
    op.turnOff('work')

    const answers = await Promise.all([work(storageOf(WORK)), work(storageOf(WORK))])
    expect(answers.map(({ status }) => status)).toEqual([401, 401])
    await settled()
    expect(names(app)).toEqual(['Personal'])
    expect(seen).toEqual([{ added: [], removed: ['Work'] }])
    expect(refreshes(op)).toHaveLength(1)
  })

  it('keeps it when only the token was refused, and goes on with the next token', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const { auth } = app.personas()[1]!
    const refusesOnce = vi.fn<typeof fetch>(op.fetch).mockResolvedValueOnce(new Response('', { status: 401 }))
    expect((await bearerFetch(auth, BASE, refusesOnce)(storageOf(WORK))).status).toBe(401)
    await settled()
    expect(refreshes(op).map(form => form.get('resource'))).toEqual([storageOf(WORK)])
    expect(names(app)).toEqual(['Personal', 'Work'])
    expect(op.live()).toEqual(['personal', 'work'])
  })

  it('asks nothing after a refusal elsewhere, of a token it no longer has, or without the option', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const { auth } = app.personas()[1]!
    // A thing that somebody shared from their own storage answers 401 to a token for this one.
    expect((await bearerFetch(auth, BASE, op.fetch)(storageOf(PERSONAL))).status).toBe(401)
    auth.refused!('fixture-an-earlier-token', storageOf(WORK))

    const one = session({ store: undefined, multiplePersonas: false, resource: RESOURCE })
    await connect(op, one)
    const refuses = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }))
    expect((await bearerFetch(one, BASE, refuses)(`${RESOURCE}/storage`)).status).toBe(401)
    await settled()
    expect(refreshes(op)).toHaveLength(0)
    expect(one.token()).toBeDefined()
  })

  it('tells a source only about its own token, never about an answer from another origin', async () => {
    const source = { token: () => 'fixture-token', refused: vi.fn<(token: string, url: string) => void>() }
    const refuses = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }))
    await bearerFetch(source, BASE, refuses)('https://elsewhere.example/p/work/storage')
    expect(source.refused).not.toHaveBeenCalled()
    await bearerFetch(source, BASE, refuses)(storageOf(WORK))
    expect(source.refused).toHaveBeenCalledExactlyOnceWith('fixture-token', storageOf(WORK))
  })

  it('signs out of all of them, and tells the server and the app', async () => {
    const { op, store, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const seen = changes(app)
    app.disconnect()
    await settled()
    expect(app.personas()).toEqual([])
    expect(app.connection()).toBeUndefined()
    expect(app.token()).toBeUndefined()
    expect(await app.fresh()).toBeUndefined()
    expect(store.items.size).toBe(0)
    expect(op.live()).toEqual([])
    expect(seen).toEqual([{ added: [], removed: ['Personal', 'Work'] }])
  })

  it('ends the connections that a later approval replaces, and no other', async () => {
    const { op, session } = setup([PERSONAL, WORK, CLUB])
    const app = session()
    await connect(op, app)
    op.choose(PERSONAL, WORK)
    await connect(op, app, { persona: 'ask' })
    await settled()
    // One each. The one in Club was left out of the second approval, so it is from the first and stays.
    expect(op.live().sort()).toEqual(['club', 'personal', 'work'])
    expect(await bearerFetch(app.personas()[2]!.auth, BASE, op.fetch)(storageOf(CLUB))).toHaveProperty('status', 200)
    app.disconnect()
    await settled()
    expect(op.live()).toEqual([])
  })

  it('keeps the earlier connection until the later approval gives the next one', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    await connect(op, session())
    op.busy.push(429)
    await connect(op, session(), { persona: 'ask' })
    await settled()
    expect(op.live().sort()).toEqual(['personal', 'work'])
    clock.time += 11_000
    const next = session()
    next.personas()
    await settled()
    expect(op.live().sort()).toEqual(['personal', 'work'])
    next.disconnect()
    await settled()
    expect(op.live()).toEqual([])
  })

  it.each([
    { others: 'none', chosen: [PERSONAL, WORK] },
    { others: 'one more', chosen: [PERSONAL, WORK, CLUB] },
  ])('keeps the persona when two tabs without Web Locks take it with the same approval, and $others waits', async ({ chosen }) => {
    vi.stubGlobal('navigator', {})
    const { op, session } = setup([PERSONAL, WORK])
    await connect(op, session())
    const earlier = [...op.refreshTokens.keys()]
    op.choose(...chosen)
    // The first answer for Work is slow, so the other tab repeats the request and has its answer first.
    let arrive = () => {}
    const slow = new Promise<void>((resolve) => { arrive = resolve })
    const app = session({ fetch: async (input, init) => {
      const answer = await op.fetch(input, init)
      if (String(init?.body).includes('token-exchange')) await slow
      return answer
    } })
    const { href } = await app.start({ persona: 'ask' })
    const completes = app.complete(op.authorize(href))
    await settled()
    const other = session()
    other.personas()
    await settled()
    arrive()
    await completes
    await settled()

    expect(exchanges(op).filter(form => form.get('resource') === storageOf(WORK))).toHaveLength(3)
    expect(earlier.every(token => op.ended(token))).toBe(true)
    expect(op.live()).toContain('work')
    for (const tab of [app, other]) {
      expect(names(tab)).toEqual(chosen.map(({ name }) => name))
      expect(await bearerFetch(tab.personas()[1]!.auth, BASE, op.fetch)(storageOf(WORK))).toHaveProperty('status', 200)
    }
  })

  it('ends an answer that comes after signing out, or after another approval without that persona', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    await connect(op, session())
    let arrive = () => {}
    const slowly = (): Partial<SessionOptions> => {
      const slow = new Promise<void>((resolve) => { arrive = resolve })
      return { fetch: async (input, init) => {
        const answer = await op.fetch(input, init)
        if (String(init?.body).includes('token-exchange')) await slow
        return answer
      } }
    }
    const late = async (then: (app: OAuthSession) => Promise<void>) => {
      const app = session(slowly())
      const { href } = await app.start({ persona: 'ask' })
      const completes = app.complete(op.authorize(href)).catch(() => undefined)
      await settled()
      await then(app)
      arrive()
      await completes
      await settled()
      return app
    }

    // The person approves again for Personal alone: Work keeps the connection it had, and the late one ends.
    const app = await late(async () => {
      op.choose(PERSONAL)
      await connect(op, session(), { persona: 'ask' })
    })
    expect(names(app)).toEqual(['Personal', 'Work'])
    expect(op.live().sort()).toEqual(['personal', 'work'])
    op.choose(PERSONAL, WORK)
    await late(async (signsOut) => { signsOut.disconnect() })
    expect(op.live()).toEqual([])
  })

  it('never sends the token of one persona to the storage of another for a client made with the session', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const call = bearerFetch(app, BASE, op.fetch)
    const sent = async (url: string) => {
      await call(url).catch(() => undefined)
      return op.requests.at(-1)!.headers.get('Authorization')
    }
    const thing = `${BASE}/p/personal/r/thing`
    expect(await sent(thing)).toBe(`Bearer ${accessTokenFor('personal')}`)
    expect(await sent(storageOf(WORK))).toBe(`Bearer ${accessTokenFor('work')}`)
    expect(await sent(`${BASE}/shapes/todo@1.0.0`)).toBe(`Bearer ${accessTokenFor('personal')}`)
    op.turnOff('personal')
    expect((await call(thing)).status).toBe(401)
    await settled()
    expect(names(app)).toEqual(['Work'])
    expect(await sent(thing)).toBeNull()
    expect(await sent(`${BASE}/shapes/todo@1.0.0`)).toBe(`Bearer ${accessTokenFor('work')}`)
    app.disconnect()
    expect(await sent(thing)).toBeNull()
  })

  it.each([`${BASE}/p/personal/../work/storage`, `${BASE.toUpperCase()}/p/work/storage`])('takes the token of the storage that %s leads to', async (address) => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const inner = vi.fn<typeof fetch>(async () => new Response(''))
    await bearerFetch(app, BASE, inner)(address)
    expect(new Headers(inner.mock.calls[0]![1]?.headers).get('Authorization')).toBe(`Bearer ${accessTokenFor('work')}`)
  })

  it('visits what others share with each persona in the name of that persona', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const shared = `${BASE}/p/sam/storage`
    const [, work] = app.personas()
    expect(await work!.visit(shared).fresh()).toBe('fixture-visit-1-not-a-real-credential')
    const visit = app.visit(shared)
    expect(visit.token()).toBeUndefined()
    expect(await visit.fresh()).toBe('fixture-visit-2-not-a-real-credential')
    expect(visit.token()).toBe('fixture-visit-2-not-a-real-credential')
    expect(op.visits).toEqual([shared, shared])
    expect(op.visitors).toEqual([accessTokenFor(WORK.id), accessTokenFor(PERSONAL.id)])
  })

  it('goes on visiting as the next persona once the first is gone, and as none after signing out', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    const visit = app.visit(`${BASE}/p/sam/storage`)
    await visit.fresh()
    op.turnOff(PERSONAL.id)
    app.personas()[0]!.auth.refused!(accessTokenFor(PERSONAL.id), `${BASE}/p/${PERSONAL.id}/r/x`)
    await vi.waitFor(() => expect(names(app)).toEqual(['Work']))
    expect(visit.token()).toBeUndefined()
    await visit.fresh()
    expect(op.visitors).toEqual([accessTokenFor(PERSONAL.id), accessTokenFor(WORK.id)])
    app.disconnect()
    expect(visit.token()).toBeUndefined()
    expect(await visit.fresh()).toBeUndefined()
    expect(op.visitors).toHaveLength(2)
  })

  it('tells every tab when a persona comes or goes, and only then', async () => {
    const page = new EventTarget()
    vi.stubGlobal('window', page)
    const { op, session, store } = setup([PERSONAL, WORK])
    const here = session()
    await connect(op, here)
    const there = session()
    const seen = changes(there)
    // What a browser does in the other tabs after a write to localStorage.
    const heard = (key: string | null) => page.dispatchEvent(Object.assign(new Event('storage'), { key }))
    op.choose(PERSONAL, WORK, CLUB)
    await connect(op, here, { persona: 'ask' })
    heard('something-else')
    expect(seen).toEqual([])
    heard(listKey(store))
    heard(listKey(store))
    expect(seen).toEqual([{ added: [undefined], removed: [] }])
    here.disconnect()
    heard(null)
    expect(seen.slice(1)).toEqual([{ added: [], removed: ['Personal', 'Work', undefined] }])
  })

  it('works on a page that cannot listen', async () => {
    vi.stubGlobal('window', {})
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    expect(names(app)).toEqual(['Personal', 'Work'])
  })

  it('names the persona of the last connection in the next start, and none after signing out', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    app.disconnect({ keepPersona: true })
    await app.start()
    app.disconnect()
    await app.start()
    expect(forms(op, '/par').map(form => form.get('login_hint'))).toEqual([null, storageOf(PERSONAL), null])
  })

  it('names one that is still connected when the app was turned off in the last one', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    const app = session()
    await connect(op, app)
    op.turnOff('personal')
    clock.time += 3_600_001
    await app.personas()[0]!.auth.fresh!()
    expect(names(app)).toEqual(['Work'])
    await app.start()
    op.turnOff('work')
    clock.time += 3_600_001
    await app.personas()[0]!.auth.fresh!()
    expect(names(app)).toEqual([])
    await app.start()
    expect(forms(op, '/par').map(form => form.get('login_hint'))).toEqual([null, storageOf(WORK), storageOf(PERSONAL)])
  })

  it('never fires persona-changed, which is about the one persona of an app without the option', async () => {
    const { op, session } = setup([PERSONAL])
    const app = session()
    const fired = vi.fn()
    app.addEventListener(PERSONA_CHANGED_EVENT, fired)
    await connect(op, app)
    op.choose(WORK)
    await connect(op, app, { persona: 'ask' })
    expect(fired).not.toHaveBeenCalled()
  })
})

describe('several personas across pages and tabs (fake OP)', () => {
  it('keeps each persona in a record of its own, next to one list without tokens', async () => {
    const { op, store, session } = setup([PERSONAL, WORK])
    await connect(op, session())
    const records = [...store.items].map(([key, value]) => ({ key, value }))
    expect(records).toHaveLength(3)
    const list = records.find(({ key }) => key.endsWith(',""]'))!
    expect(list.value).not.toContain('credential')
    expect(JSON.parse(list.value)).toMatchObject({ personas: [{ storage: storageOf(PERSONAL) }, { storage: storageOf(WORK) }] })
    expect(names(session())).toEqual(['Personal', 'Work'])
  })

  it('keeps both renewals when two tabs refresh two personas at the same moment', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    await connect(op, session())
    const [one, two] = [session(), session()]
    clock.time += 3_600_001
    await Promise.all([one.personas()[0]!.auth.fresh!(), two.personas()[1]!.auth.fresh!()])
    clock.time += 3_600_001
    const next = session()
    expect(await Promise.all(next.personas().map(({ auth }) => auth.fresh!()))).toEqual([accessTokenFor('personal'), accessTokenFor('work')])
    expect(op.live().sort()).toEqual(['personal', 'work'])
  })

  it('shows a persona that another tab added, and none after another tab signed out', async () => {
    const { op, session } = setup([PERSONAL])
    const [one, two] = [session(), session()]
    await connect(op, one)
    expect(names(two)).toEqual(['Personal'])
    op.choose(PERSONAL, WORK)
    await connect(op, two, { persona: 'ask' })
    expect(names(one)).toEqual(['Personal', 'Work'])
    one.disconnect()
    expect(names(two)).toEqual([])
    expect(two.token()).toBeUndefined()
  })

  it('ends at the server what another tab connected, when this one signs out without having heard of it', async () => {
    const { op, session } = setup([PERSONAL])
    const [one, two] = [session(), session()]
    await connect(op, one)
    op.choose(PERSONAL, WORK)
    await connect(op, two, { persona: 'ask' })
    expect(op.live()).toEqual(['personal', 'work'])
    one.disconnect()
    await settled()
    expect(op.live()).toEqual([])
  })

  it('takes over the connection an app had before it set the option', async () => {
    const { op, session, clock } = setup([PERSONAL])
    await connect(op, session({ multiplePersonas: undefined }))
    const app = session()
    expect(names(app)).toEqual(['Personal'])
    clock.time += 3_600_001
    expect(await app.fresh()).toBe(accessTokenFor('personal'))
    op.choose(PERSONAL, WORK)
    await connect(op, app, { persona: 'ask' })
    expect(names(session())).toEqual(['Personal', 'Work'])
  })

  it('works with no store, and with one that refuses', async () => {
    const refusing = { getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem: () => {} }
    for (const store of [undefined, refusing]) {
      const { op, session, clock } = setup([PERSONAL, WORK])
      const app = session({ store })
      await connect(op, app)
      expect(names(app)).toEqual(['Personal', 'Work'])
      op.choose(CLUB)
      await connect(op, app, { persona: 'ask' })
      expect(names(app)).toEqual(['Personal', 'Work', undefined])
      if (store === undefined) {
        clock.time += 3_600_001
        expect(await app.personas()[1]!.auth.fresh!()).toBe(accessTokenFor('work'))
      }
      app.disconnect()
      expect(app.personas()).toEqual([])
    }
  })

  it('ignores a list in the store that is not one', async () => {
    const { op, store, session } = setup([PERSONAL, WORK])
    await connect(op, session())
    const key = [...store.items.keys()].find(name => name.endsWith(',""]'))!
    const kept = JSON.parse(store.items.get(key)!) as Record<string, unknown>
    for (const [personas, waiting] of [['x', 'y'], [[1, {}, { storage: 'a' }], { from: 'a', subject: 'b', until: 'c', personas: [{}] }]]) {
      store.items.set(key, JSON.stringify({ ...kept, personas, waiting }))
      expect(session().personas()).toEqual([])
    }
  })
})

describe('asking for the rest of an approval (fake OP)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  /** Moves the clock of the page and of the server together. */
  const pass = async (clock: { time: number }, ms: number) => {
    clock.time += ms
    await vi.advanceTimersByTimeAsync(ms)
  }

  it('tries again after a 429, which is no refusal', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK, CLUB])
    op.busy.push(429, 429)
    const app = session()
    const seen = changes(app)
    await connect(op, app)
    expect(names(app)).toEqual(['Personal'])
    await pass(clock, 10_000)
    expect(names(app)).toEqual(['Personal'])
    await pass(clock, 10_000)
    expect(names(app)).toEqual(['Personal', 'Work', undefined])
    expect(seen).toEqual([{ added: ['Personal'], removed: [] }, { added: ['Work', undefined], removed: [] }])
    expect(op.live()).toHaveLength(3)
  })

  it('does not ask again at every call while it waits', async () => {
    const { op, session } = setup([PERSONAL, WORK])
    op.busy.push(429, 429, 429)
    const app = session()
    await connect(op, app)
    for (let i = 0; i < 5; i++) app.personas()
    await settled()
    expect(exchanges(op)).toHaveLength(1)
  })

  it('repeats a request whose answer was lost, once and soon', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    op.loseAnswer = true
    const app = session()
    await connect(op, app)
    expect(names(app)).toEqual(['Personal'])
    await pass(clock, 2_000)
    expect(names(app)).toEqual(['Personal', 'Work'])
    expect(exchanges(op)).toHaveLength(2)
    expect(op.live()).toContain('personal')
  })

  it('asks twice at most between two tabs without Web Locks, since a third time would end every connection', async () => {
    vi.stubGlobal('navigator', {})
    const { op, session, clock } = setup([PERSONAL, WORK, CLUB])
    let arrive = () => {}
    const slow = new Promise<void>((resolve) => { arrive = resolve })
    const losesClub = (wait?: Promise<void>): typeof fetch => async (input, init) => {
      const answer = await op.fetch(input, init)
      const form = new URLSearchParams(String(init?.body ?? ''))
      if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:token-exchange') return answer
      if (form.get('resource') === storageOf(CLUB)) throw new TypeError('Failed to fetch')
      await wait
      return answer
    }
    // The other tab takes Work and asks for Club while the answer for Work is still on its way to the first.
    const app = session({ fetch: losesClub(slow) })
    const { href } = await app.start()
    const completes = app.complete(op.authorize(href))
    await settled()
    const other = session({ fetch: losesClub() })
    other.personas()
    await settled()
    arrive()
    await completes
    for (let i = 0; i < 5; i++) await pass(clock, 2_000)

    expect(exchanges(op).filter(form => form.get('resource') === storageOf(CLUB))).toHaveLength(2)
    expect(op.live()).toEqual(expect.arrayContaining(['personal', 'work']))
    expect(names(app)).toEqual(['Personal', 'Work'])
  })

  it('leaves out a persona whose answer was lost too long ago, since asking again would end every connection', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK, CLUB])
    op.loseAnswer = true
    await connect(op, session())
    clock.time += 60_000
    const next = session()
    next.personas()
    await settled()
    expect(names(next)).toEqual(['Personal', undefined])
    expect(op.live()).toContain('personal')
    expect(op.live()).toContain('club')
  })

  it('stops after a second answer that did not come', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    op.busy.push(503, 503, 503)
    const app = session()
    await connect(op, app)
    await pass(clock, 2_000)
    await pass(clock, 2_000)
    await pass(clock, 60_000)
    expect(exchanges(op)).toHaveLength(2)
    expect(names(app)).toEqual(['Personal'])
  })

  it('goes on at the next start when the page closed in between, also with a refresh token that was renewed', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK], { expiresIn: 300 })
    op.busy.push(429)
    const closed = session()
    await connect(op, closed)
    vi.clearAllTimers()
    clock.time += 300_000
    await closed.fresh()
    const next = session()
    const seen = changes(next)
    expect(names(next)).toEqual(['Personal'])
    await settled()
    expect(names(next)).toEqual(['Personal', 'Work'])
    expect(seen).toEqual([{ added: ['Work'], removed: [] }])
  })

  it('stops asking ten minutes after the approval', async () => {
    const { op, session, clock } = setup([PERSONAL, WORK])
    op.busy.push(429)
    await connect(op, session())
    vi.clearAllTimers()
    clock.time += 600_000
    const next = session()
    next.personas()
    await settled()
    expect(names(next)).toEqual(['Personal'])
    expect(exchanges(op)).toHaveLength(1)
  })

  it('goes on with the next one when the server refuses one', async () => {
    const { op, session } = setup([PERSONAL, WORK, CLUB])
    op.busy.push(400)
    const app = session()
    await connect(op, app)
    expect(names(app)).toEqual(['Personal', undefined])
  })
})

describe('several personas while an answer is on its way (fake OP)', () => {
  /** Holds back the answer to the first request for another persona. */
  const holding = (op: FakeOp) => {
    let release = () => {}
    let arrived = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const answered = new Promise<void>((resolve) => { arrived = resolve })
    let once = true
    const doFetch: typeof fetch = async (input, init) => {
      const response = await op.fetch(input, init)
      const body = init?.body instanceof URLSearchParams ? init.body.get('grant_type') : undefined
      if (once && body === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        once = false
        arrived()
        await gate
      }
      return response
    }
    return { fetch: doFetch, answered, release: () => release() }
  }

  it.each(['here', 'in another tab'])('keeps nothing when the person signs out %s, and revokes what comes late', async (where) => {
    const { op, store, session } = setup([PERSONAL, WORK])
    const wire = holding(op)
    const app = session({ fetch: wire.fetch })
    const { href } = await app.start()
    const completing = app.complete(op.authorize(href)).then(() => undefined, (error: unknown) => error)
    await wire.answered
    ;(where === 'here' ? app : session()).disconnect()
    wire.release()
    const error = await completing
    if (where === 'here') expect(error).toMatchObject({ code: 'no_pending_authorization' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(app.personas()).toEqual([])
    expect(store.items.size).toBe(0)
    expect(op.live()).toEqual([])
  })

  it('takes turns with a refresh of the first persona through the Web Locks API', async () => {
    vi.stubGlobal('navigator', {})
    webLocks()
    const { op, session, clock } = setup([PERSONAL, WORK])
    const wire = holding(op)
    const app = session({ fetch: wire.fetch })
    const { href } = await app.start()
    const completing = app.complete(op.authorize(href))
    await wire.answered
    clock.time += 3_600_001
    const refreshing = app.personas()[0]!.auth.fresh!()
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(forms(op, '/token').filter(form => form.get('grant_type') === 'refresh_token')).toHaveLength(0)
    wire.release()
    await completing
    expect(await refreshing).toBe(accessTokenFor('personal'))
    expect(names(app)).toEqual(['Personal', 'Work'])
  })

  it('goes on after a refusal while a refresh of the first persona waits for the lock', async () => {
    vi.stubGlobal('navigator', {})
    webLocks()
    const { op, session, clock } = setup([PERSONAL, WORK, CLUB])
    op.busy.push(400)
    const wire = holding(op)
    const app = session({ fetch: wire.fetch })
    const { href } = await app.start()
    const completing = app.complete(op.authorize(href))
    await wire.answered
    clock.time += 3_600_001
    const refreshing = app.fresh()
    await new Promise(resolve => setTimeout(resolve, 5))
    wire.release()
    expect(await refreshing).toBe(accessTokenFor('personal'))
    await completing
    expect(names(app)).toEqual(['Personal'])
  })

  it('asks again with the newest refresh token when a refresh crossed it, without Web Locks', async () => {
    vi.stubGlobal('navigator', {})
    const { op, session, clock } = setup([PERSONAL, WORK], { expiresIn: 30 })
    let crossed = false
    const app: OAuthSession = session({
      fetch: async (input, init) => {
        const body = init?.body instanceof URLSearchParams ? init.body.get('grant_type') : undefined
        if (!crossed && body === 'urn:ietf:params:oauth:grant-type:token-exchange') {
          crossed = true
          void app.fresh()
          await Promise.resolve()
        }
        const response = await op.fetch(input, init)
        // The refresh is at the server first, and its answer comes after the refusal.
        if (body === 'refresh_token') await new Promise(resolve => setTimeout(resolve, 5))
        return response
      },
    })
    await connect(op, app)
    expect(crossed).toBe(true)
    expect(exchanges(op)).toHaveLength(2)
    expect(names(app)).toEqual(['Personal', 'Work'])
    clock.time += 1
    expect(op.live().sort()).toEqual(['personal', 'work'])
  })
})
