/**
 * The Connect with Hypersona button for any web page, with no framework.
 *
 * Importing this module in a browser defines the `<hypersona-connect>` element. It looks like `HConnectButton` in the
 * Hypersona design system: the same label, colours, size, states and glyph. For a page without JavaScript modules,
 * the package also ships `assets/connect-button.css` and the two glyph files, for a plain `<button class="hs-connect">`.
 *
 * The button only starts a connection. What the app may do is decided by the person on Hypersona's consent screen
 * and enforced by the server on every request.
 */
import { BRAND_GLYPH, CONNECT_BUTTON_CSS, SURFACE_GLYPH } from './generated/connect-assets.js'

/** The visible label and the accessible name. Use it word for word. */
export const CONNECT_LABEL = 'Connect with Hypersona'

/** The tag `defineConnectButton` uses when it is given none. */
export const CONNECT_ELEMENT_TAG = 'hypersona-connect'

/** `brand` is the purple button for a light or neutral page; `surface` is the dark one for a coloured or busy header. */
export type ConnectVariant = 'brand' | 'surface'

/** What the button needs to start a connection. `OAuthSession` is one. */
export interface ConnectStarter {
  start(options?: { persona?: 'ask' }): Promise<{ href: string }>
}

export interface ConnectOptions {
  /** Starts the connection. Without it, pressing the button only fires `hypersona-connect`. */
  session?: ConnectStarter
  /** `ask` makes the press ask which persona (`start({ persona: 'ask' })`), for a switch persona button. */
  persona?: 'ask'
  /** Sends the person to the authorization address. Default: `window.location.assign(href)`. */
  navigate?: (href: string) => void
}

/** Fired on press, before anything starts. Cancel it (`preventDefault`) to stop the button from starting the session. */
export const CONNECT_EVENT = 'hypersona-connect'
/** Fired when `session.start()` fails. `detail.error` is the error; the button is usable again. */
export const CONNECT_ERROR_EVENT = 'hypersona-connect-error'

export interface ConnectErrorDetail {
  error: unknown
}

/** The inline glyph for a variant: one SVG, 26 by 20, without a title (the label names the button). */
export function connectGlyph(variant: ConnectVariant = 'brand'): string {
  return variant === 'surface' ? SURFACE_GLYPH : BRAND_GLYPH
}

/** The styles of `assets/connect-button.css`, for a page that wants them inline. */
export const connectButtonCss: string = CONNECT_BUTTON_CSS

/** True for the two variants. Anything else falls back to `brand`. */
export function isConnectVariant(value: unknown): value is ConnectVariant {
  return value === 'brand' || value === 'surface'
}

/**
 * Gives a plain `<button>` the Connect behaviour: on press it fires `hypersona-connect`, and unless that is cancelled,
 * disables itself, sets `aria-busy`, calls `session.start()` and sends the person to the address it returns. On failure
 * it is enabled again and fires `hypersona-connect-error`. Returns a function that removes the behaviour.
 */
export function attachConnect(button: HTMLButtonElement, options: ConnectOptions = {}): () => void {
  const onClick = (): void => {
    void press(button, button, options)
  }
  button.addEventListener('click', onClick)
  return () => button.removeEventListener('click', onClick)
}

/** Sets or clears the waiting state: disabled, `aria-busy`, label and glyph unchanged. */
function setBusy(button: HTMLButtonElement, busy: boolean, stillDisabled: boolean): void {
  button.disabled = busy || stillDisabled
  if (busy) button.setAttribute('aria-busy', 'true')
  else button.removeAttribute('aria-busy')
}

async function press(target: EventTarget, button: HTMLButtonElement, options: ConnectOptions, onBusy?: (busy: boolean) => void): Promise<void> {
  if (button.disabled || button.getAttribute('aria-busy') === 'true') return
  const proceed = target.dispatchEvent(new CustomEvent(CONNECT_EVENT, { bubbles: true, composed: true, cancelable: true }))
  const session = options.session
  if (!proceed || session === undefined) return
  const busy = (value: boolean): void => {
    if (onBusy !== undefined) onBusy(value)
    else setBusy(button, value, false)
  }
  busy(true)
  try {
    const { href } = await (options.persona === 'ask' ? session.start({ persona: 'ask' }) : session.start())
    const navigate = options.navigate ?? ((address: string) => window.location.assign(address))
    // The page is about to leave, so the button stays busy: a second press would start a second request.
    navigate(href)
  }
  catch (error) {
    busy(false)
    target.dispatchEvent(new CustomEvent<ConnectErrorDetail>(CONNECT_ERROR_EVENT, { bubbles: true, composed: true, detail: { error } }))
  }
}

const ELEMENT_CSS = `:host { display: inline-block; }
:host([hidden]) { display: none; }
:host([full-width]) { display: block; }
:host([full-width]) .hs-connect { width: 100%; }
${CONNECT_BUTTON_CSS}`

/** The `<hypersona-connect>` element. `document.querySelector('hypersona-connect')` has this type once this module is imported. */
export interface HypersonaConnectElement extends HTMLElement, ConnectOptions {
  variant: ConnectVariant
  persona: 'ask' | undefined
  disabled: boolean
  /** True while the connection starts. The button is disabled and `aria-busy`. */
  loading: boolean
}

declare global {
  interface HTMLElementTagNameMap {
    'hypersona-connect': HypersonaConnectElement
  }
}

type ConnectElementClass = new () => HypersonaConnectElement

/**
 * Builds the element class. It is made on demand because `HTMLElement` exists only in a browser: importing the
 * module in Node defines nothing and throws nothing.
 */
function makeElementClass(): ConnectElementClass {
  return class HypersonaConnectElement extends HTMLElement implements ConnectOptions {
    static readonly observedAttributes = ['variant', 'disabled', 'loading', 'persona']

    session?: ConnectStarter
    navigate?: (href: string) => void
    readonly #button: HTMLButtonElement
    readonly #glyph: HTMLSpanElement

    constructor() {
      super()
      const root = this.attachShadow({ mode: 'open', delegatesFocus: true })
      const style = document.createElement('style')
      style.textContent = ELEMENT_CSS
      this.#button = document.createElement('button')
      this.#button.type = 'button'
      this.#button.className = 'hs-connect'
      this.#button.setAttribute('part', 'button')
      this.#glyph = document.createElement('span')
      this.#glyph.setAttribute('aria-hidden', 'true')
      this.#glyph.style.display = 'inline-flex'
      this.#button.append(this.#glyph, document.createTextNode(CONNECT_LABEL))
      this.#button.addEventListener('click', (event) => {
        event.stopPropagation()
        void press(this, this.#button, this, (busy) => { this.loading = busy })
      })
      root.append(style, this.#button)
      this.#render()
    }

    get variant(): ConnectVariant {
      const value = this.getAttribute('variant')
      return isConnectVariant(value) ? value : 'brand'
    }

    set variant(value: ConnectVariant) {
      this.setAttribute('variant', value)
    }

    /** `ask` when the `persona="ask"` attribute is set: the press asks which persona. */
    get persona(): 'ask' | undefined {
      return this.getAttribute('persona') === 'ask' ? 'ask' : undefined
    }

    set persona(value: 'ask' | undefined) {
      if (value === 'ask') this.setAttribute('persona', 'ask')
      else this.removeAttribute('persona')
    }

    get disabled(): boolean {
      return this.hasAttribute('disabled')
    }

    set disabled(value: boolean) {
      this.toggleAttribute('disabled', value)
    }

    /** True while the connection starts. The button is disabled and `aria-busy`. */
    get loading(): boolean {
      return this.hasAttribute('loading')
    }

    set loading(value: boolean) {
      this.toggleAttribute('loading', value)
    }

    attributeChangedCallback(): void {
      this.#render()
    }

    #render(): void {
      const variant = this.variant
      this.#button.classList.toggle('surface', variant === 'surface')
      this.#glyph.innerHTML = connectGlyph(variant)
      setBusy(this.#button, this.loading, this.disabled)
    }
  }
}

/**
 * Defines the Connect element under `tag` (default `hypersona-connect`). Does nothing outside a browser or when the tag
 * is already defined. Importing this module calls it once with the default tag.
 *
 * ```html
 * <hypersona-connect></hypersona-connect>
 * <script type="module">
 *   import { OAuthSession } from '@hypersona-org/sdk'
 *   import '@hypersona-org/sdk/connect'
 *   document.querySelector('hypersona-connect').session = new OAuthSession({ ... })
 * </script>
 * ```
 */
export function defineConnectButton(tag: string = CONNECT_ELEMENT_TAG): void {
  if (typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') return
  if (customElements.get(tag) !== undefined) return
  customElements.define(tag, makeElementClass())
}

defineConnectButton()
