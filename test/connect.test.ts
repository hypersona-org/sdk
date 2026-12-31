// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  CONNECT_ELEMENT_TAG,
  CONNECT_ERROR_EVENT,
  CONNECT_EVENT,
  CONNECT_LABEL,
  attachConnect,
  connectButtonCss,
  connectProblem,
  connectGlyph,
  defineConnectButton,
  isConnectVariant,
} from '../src/connect.js'
import type { ConnectErrorDetail, ConnectStarter, HypersonaConnectElement } from '../src/connect.js'
import { OAuthError, OAuthSession } from '../src/oauth.js'

type ConnectElement = HypersonaConnectElement

// Paths, not `new URL(..., import.meta.url)`: under a DOM environment Vite would treat those as asset imports.
const here = import.meta.dirname
const asset = (name: string): string => readFileSync(join(here, '..', 'assets', name), 'utf8')

function mount(html = `<${CONNECT_ELEMENT_TAG}></${CONNECT_ELEMENT_TAG}>`): ConnectElement {
  document.body.innerHTML = html
  return document.querySelector(CONNECT_ELEMENT_TAG) as ConnectElement
}

function inner(element: ConnectElement): HTMLButtonElement {
  const button = element.shadowRoot?.querySelector('button')
  if (button === null || button === undefined) throw new Error('no button in the shadow root')
  return button
}

/** A session whose start the test resolves or rejects by hand. */
function pending(): { session: ConnectStarter, resolve: (href: string) => void, reject: (error: Error) => void, calls: () => number } {
  let calls = 0
  let settle: { resolve: (value: { href: string }) => void, reject: (error: Error) => void } | undefined
  return {
    session: {
      start: () => {
        calls += 1
        return new Promise((resolve, reject) => { settle = { resolve, reject } })
      },
    },
    resolve: href => settle?.resolve({ href }),
    reject: error => settle?.reject(error),
    calls: () => calls,
  }
}

const flush = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 0)) }

afterEach(() => {
  document.body.innerHTML = ''
})

describe('the Connect element', () => {
  it('is typed for querySelector, so a TypeScript app sets its session without a cast', () => {
    mount()
    const element = document.querySelector('hypersona-connect')
    expectTypeOf(element).toEqualTypeOf<HypersonaConnectElement | null>()
    const { session } = pending()
    if (element === null) throw new Error('no element')
    element.session = session
    expect(element.session).toBe(session)
    expect(element.variant).toBe('brand')
  })

  it('is defined on import, and defining it again does nothing', () => {
    expect(customElements.get(CONNECT_ELEMENT_TAG)).toBeDefined()
    expect(() => defineConnectButton()).not.toThrow()
  })

  it('shows the label word for word, as the accessible name, with a decorative glyph', () => {
    const button = inner(mount())
    expect(button.type).toBe('button')
    expect(button.textContent).toBe(CONNECT_LABEL)
    expect(CONNECT_LABEL).toBe('Connect with Hypersona')
    const glyph = button.querySelector('span')
    expect(glyph?.getAttribute('aria-hidden')).toBe('true')
    expect(glyph?.querySelector('svg')).not.toBeNull()
    expect(glyph?.innerHTML).not.toContain('<title>')
  })

  it('carries the same styles as the plain CSS file', () => {
    const style = mount().shadowRoot?.querySelector('style')?.textContent ?? ''
    expect(style).toContain(asset('connect-button.css'))
    expect(connectButtonCss).toBe(asset('connect-button.css'))
  })

  it('switches glyph and class for the surface variant, and falls back to brand', () => {
    const element = mount(`<${CONNECT_ELEMENT_TAG} variant="surface"></${CONNECT_ELEMENT_TAG}>`)
    expect(element.variant).toBe('surface')
    expect(inner(element).classList.contains('surface')).toBe(true)
    expect(inner(element).innerHTML).toContain('#FDCC92')
    element.setAttribute('variant', 'neon')
    expect(element.variant).toBe('brand')
    expect(inner(element).classList.contains('surface')).toBe(false)
    expect(inner(element).innerHTML).toContain('fill-opacity')
    expect(inner(element).innerHTML).not.toContain('#FDCC92')
    element.variant = 'surface'
    expect(element.getAttribute('variant')).toBe('surface')
  })

  it('is disabled with the disabled attribute and fires nothing', () => {
    const element = mount(`<${CONNECT_ELEMENT_TAG} disabled></${CONNECT_ELEMENT_TAG}>`)
    const { session, calls } = pending()
    element.session = session
    const fired = vi.fn()
    element.addEventListener(CONNECT_EVENT, fired)
    expect(inner(element).disabled).toBe(true)
    inner(element).click()
    expect(fired).not.toHaveBeenCalled()
    expect(calls()).toBe(0)
    element.disabled = false
    expect(inner(element).disabled).toBe(false)
  })

  it('without a session only fires hypersona-connect', async () => {
    const element = mount()
    const fired = vi.fn()
    element.addEventListener(CONNECT_EVENT, fired)
    inner(element).click()
    await flush()
    expect(fired).toHaveBeenCalledOnce()
    expect(element.loading).toBe(false)
  })

  it('waits disabled and busy, then sends the person to the address start returned', async () => {
    const element = mount()
    const { session, resolve, calls } = pending()
    const navigate = vi.fn()
    element.session = session
    element.navigate = navigate
    inner(element).click()
    expect(element.loading).toBe(true)
    expect(inner(element).disabled).toBe(true)
    expect(inner(element).getAttribute('aria-busy')).toBe('true')
    expect(inner(element).textContent).toBe(CONNECT_LABEL)
    inner(element).click()
    expect(calls()).toBe(1)
    resolve('https://hypersona.test/oauth/authorize?request_uri=urn%3Aexample')
    await flush()
    expect(navigate).toHaveBeenCalledWith('https://hypersona.test/oauth/authorize?request_uri=urn%3Aexample')
    // The page is leaving: a second press must not start a second request.
    expect(element.loading).toBe(true)
  })

  it('does not start when the hypersona-connect event is cancelled', async () => {
    const element = mount()
    const { session, calls } = pending()
    element.session = session
    element.addEventListener(CONNECT_EVENT, event => event.preventDefault())
    inner(element).click()
    await flush()
    expect(calls()).toBe(0)
    expect(element.loading).toBe(false)
  })

  it('is usable again and reports the error when start fails', async () => {
    const element = mount()
    const { session, reject } = pending()
    element.session = session
    element.navigate = vi.fn()
    const errors: unknown[] = []
    document.addEventListener(CONNECT_ERROR_EVENT, event => errors.push((event as CustomEvent<ConnectErrorDetail>).detail.error))
    inner(element).click()
    reject(new Error('discovery failed'))
    await flush()
    expect(element.loading).toBe(false)
    expect(inner(element).disabled).toBe(false)
    expect(inner(element).hasAttribute('aria-busy')).toBe(false)
    expect(errors).toEqual([new Error('discovery failed')])
    expect((element.shadowRoot?.querySelector('[part=problem]') as HTMLElement).textContent).toBe(`Connect could not start at ${location.origin}: discovery failed`)
    expect(element.navigate).not.toHaveBeenCalled()
  })

  it('says under the button why Connect failed, with this page and where to register it (THU-952)', async () => {
    const element = mount()
    const { session, reject } = pending()
    element.session = { start: session.start, server: 'https://app.hypersona.example/' }
    element.navigate = vi.fn()
    const problem = (): HTMLElement => element.shadowRoot?.querySelector('[part=problem]') as HTMLElement
    expect(problem().hidden).toBe(true)

    inner(element).click()
    reject(new OAuthError('discovery_failed', 'The issuer metadata could not be fetched'))
    await flush()
    expect(problem().hidden).toBe(false)
    expect(problem().getAttribute('role')).toBe('alert')
    expect(problem().textContent).toBe(`Hypersona did not answer ${location.origin}. Is ${location.origin} one of this app's redirect URIs? Register it, then try again. Open your apps`)
    const link = problem().querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://app.hypersona.example/admin/developer')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer')

    // A new press clears the line while it tries again.
    inner(element).click()
    expect(problem().hidden).toBe(true)
  })

  it('keeps the line away when the app cancels the error event, and never renders markup from an error', async () => {
    const element = mount()
    const { session, reject } = pending()
    element.session = session
    const problem = (): HTMLElement => element.shadowRoot?.querySelector('[part=problem]') as HTMLElement
    const cancel = (event: Event): void => event.preventDefault()
    document.addEventListener(CONNECT_ERROR_EVENT, cancel)
    inner(element).click()
    reject(new Error('no'))
    await flush()
    expect(problem().hidden).toBe(true)
    document.removeEventListener(CONNECT_ERROR_EVENT, cancel)

    inner(element).click()
    reject(new Error('<img src=x onerror=alert(1)>'))
    await flush()
    expect(problem().hidden).toBe(false)
    expect(problem().querySelector('img')).toBeNull()
    expect(problem().querySelector('a')).toBeNull()
    expect(problem().textContent).toContain('<img src=x onerror=alert(1)>')
  })

  it('uses window.location.assign when no navigate is set', async () => {
    const element = mount()
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined)
    element.session = { start: async () => ({ href: 'https://hypersona.test/oauth/authorize' }) }
    inner(element).click()
    await flush()
    expect(assign).toHaveBeenCalledWith('https://hypersona.test/oauth/authorize')
    assign.mockRestore()
  })

  it('asks which persona when persona="ask" is set, and starts plainly without it', async () => {
    const element = mount(`<${CONNECT_ELEMENT_TAG} persona="ask"></${CONNECT_ELEMENT_TAG}>`)
    const start = vi.fn(async (_options?: { persona?: 'ask' }) => ({ href: 'https://hypersona.test/oauth/authorize' }))
    element.session = { start }
    element.navigate = vi.fn()
    expect(element.persona).toBe('ask')
    inner(element).click()
    await flush()
    expect(start).toHaveBeenLastCalledWith({ persona: 'ask' })

    element.persona = undefined
    expect(element.hasAttribute('persona')).toBe(false)
    element.loading = false
    inner(element).click()
    await flush()
    expect(start).toHaveBeenLastCalledWith()
    element.setAttribute('persona', 'always')
    expect(element.persona).toBeUndefined()
  })

  it('can be defined under another tag', () => {
    defineConnectButton('my-connect')
    document.body.innerHTML = '<my-connect variant="surface"></my-connect>'
    const element = document.querySelector('my-connect')
    expect(element?.shadowRoot?.querySelector('button')?.textContent).toBe(CONNECT_LABEL)
  })
})

describe('a plain button with attachConnect', () => {
  function plain(): HTMLButtonElement {
    document.body.innerHTML = `<button class="hs-connect" type="button"><img src="connect-glyph-brand.svg" alt=""> ${CONNECT_LABEL}</button>`
    return document.querySelector('button') as HTMLButtonElement
  }

  it('waits, navigates, and can be detached', async () => {
    const button = plain()
    const { session, resolve, calls } = pending()
    const navigate = vi.fn()
    const detach = attachConnect(button, { session, navigate })
    button.click()
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-busy')).toBe('true')
    resolve('https://hypersona.test/oauth/authorize')
    await flush()
    expect(navigate).toHaveBeenCalledWith('https://hypersona.test/oauth/authorize')
    detach()
    button.disabled = false
    button.removeAttribute('aria-busy')
    button.click()
    expect(calls()).toBe(1)
  })

  it('is enabled again after a failed start', async () => {
    const button = plain()
    const { session, reject } = pending()
    const failed = vi.fn()
    button.addEventListener(CONNECT_ERROR_EVENT, failed)
    attachConnect(button, { session })
    button.click()
    reject(new Error('no'))
    await flush()
    expect(button.disabled).toBe(false)
    expect(button.hasAttribute('aria-busy')).toBe(false)
    expect(failed).toHaveBeenCalledOnce()
  })

  it('passes persona: ask on to the session', async () => {
    const button = plain()
    const start = vi.fn(async (_options?: { persona?: 'ask' }) => ({ href: 'https://hypersona.test/oauth/authorize' }))
    attachConnect(button, { session: { start }, navigate: vi.fn(), persona: 'ask' })
    button.click()
    await flush()
    expect(start).toHaveBeenCalledWith({ persona: 'ask' })
  })

  it('fires hypersona-connect without a session', () => {
    const button = plain()
    const fired = vi.fn()
    button.addEventListener(CONNECT_EVENT, fired)
    attachConnect(button)
    button.click()
    expect(fired).toHaveBeenCalledOnce()
  })
})

describe('connectProblem', () => {
  const page = 'http://localhost:5173'
  it('reads an unreachable server as a page address that is not registered yet', () => {
    for (const code of ['discovery_failed', 'server_error']) {
      expect(connectProblem(new OAuthError(code, 'x'), { page, server: 'https://app.hypersona.org' })).toEqual({
        text: "Hypersona did not answer http://localhost:5173. Is http://localhost:5173 one of this app's redirect URIs? Register it, then try again.",
        page,
        register: 'https://app.hypersona.org/admin/developer',
      })
    }
  })

  it('names the refusal when the server does not know the app', () => {
    expect(connectProblem(new OAuthError('invalid_client', 'x', 400), { page }).text)
      .toBe('Hypersona does not know this app at http://localhost:5173 (invalid_client). Check its client ID and redirect URIs.')
    expect(connectProblem(new OAuthError('invalid_request', 'x', 400, 'redirect_uri is missing'), { page }).text)
      .toBe('Hypersona does not know this app at http://localhost:5173 (invalid_request). Check its client ID and redirect URIs. It said: redirect_uri is missing')
  })

  it('passes on any other error, and links nowhere without a server or with one that is not http', () => {
    expect(connectProblem(new Error('boom'), { page })).toEqual({ text: 'Connect could not start at http://localhost:5173: boom', page })
    expect(connectProblem('odd', { page, server: 'javascript:alert(1)' })).toEqual({ text: 'Connect could not start at http://localhost:5173.', page })
    expect(connectProblem(new Error('x'), { page, server: 'not a url' }).register).toBeUndefined()
  })

  it('takes the server from an OAuthSession', () => {
    const session = new OAuthSession({ issuer: 'https://app.hypersona.example', clientId: 'https://app.example/client.json', redirectUri: 'https://app.example/' })
    expect(session.server).toBe('https://app.hypersona.example')
  })
})

describe('the shipped glyph files', () => {
  // The check that the docs site's public/brand/ files equal these moved to hypersona-org/developer-docs, which installs
  // this package: the docs copy follows the package, not the other way round.
  // CI's generate step fails when src/generated/connect-assets.ts drifts from assets/.
  it('are the glyphs the Connect button draws', () => {
    for (const variant of ['brand', 'surface'] as const) {
      expect(asset(`connect-glyph-${variant}.svg`)).toContain('viewBox="0 0 26 20"')
      expect(connectGlyph(variant)).toContain('viewBox="0 0 26 20"')
    }
  })

  it('names the variants', () => {
    expect(isConnectVariant('brand')).toBe(true)
    expect(isConnectVariant('surface')).toBe(true)
    expect(isConnectVariant('Brand')).toBe(false)
    expect(isConnectVariant(undefined)).toBe(false)
    expect(connectGlyph()).toBe(connectGlyph('brand'))
  })
})
