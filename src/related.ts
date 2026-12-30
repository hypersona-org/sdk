/**
 * Reads a `multipart/related` answer (RFC 2387): a page of a type search with the documents it lists. A part is read
 * by its `Content-Length`, so a document may hold anything, also the boundary.
 */

export interface Part {
  headers: Headers
  text: string
}

const CR = 13
const LF = 10
const utf8 = new TextDecoder()

/** The boundary a `multipart/related` media type names, or undefined for any other media type. */
export function boundaryOf(mediaType: string): string | undefined {
  if (!/^\s*multipart\/related\s*(?:;|$)/iu.test(mediaType)) return undefined
  const found = /;\s*boundary=(?:"([^"]+)"|([^\s;"]+))/iu.exec(mediaType)
  return found?.[1] ?? found?.[2]
}

/** The parts in order, up to the first that cannot be read: one without a length, or cut off. */
export function partsOf(body: Uint8Array, boundary: string): Part[] {
  const opening = new TextEncoder().encode(`--${boundary}\r\n`)
  const parts: Part[] = []
  let at = 0
  while (startsWith(body, opening, at)) {
    const from = at + opening.length
    const end = headEnd(body, from)
    if (end === undefined) break
    const headers = headersOf(utf8.decode(body.subarray(from, end)))
    const length = headers?.get('Content-Length') ?? ''
    const start = end + 4
    const stop = start + Number(length)
    if (headers === undefined || !/^\d+$/u.test(length) || body[stop] !== CR || body[stop + 1] !== LF) break
    parts.push({ headers, text: utf8.decode(body.subarray(start, stop)) })
    at = stop + 2
  }
  return parts
}

function startsWith(body: Uint8Array, expected: Uint8Array, at: number): boolean {
  return expected.every((byte, index) => body[at + index] === byte)
}

/** Where the empty line after a part's headers begins, counted from the line end before it. */
function headEnd(body: Uint8Array, from: number): number | undefined {
  for (let at = body.indexOf(CR, from); at !== -1; at = body.indexOf(CR, at + 1)) {
    if (body[at + 1] === LF && body[at + 2] === CR && body[at + 3] === LF) return at
  }
  return undefined
}

function headersOf(head: string): Headers | undefined {
  const headers = new Headers()
  try {
    for (const line of head.split('\r\n')) {
      const colon = line.indexOf(':')
      headers.append(line.slice(0, Math.max(colon, 0)), line.slice(colon + 1).trim())
    }
    return headers
  }
  catch {
    return undefined
  }
}

/** Lets at most `places` run at once, until `open`. Of those that wait, the one with the lowest `order` goes first. */
export class Turns {
  private free: number
  private isOpen = false
  private readonly waiting: { order: number, go: () => void }[] = []

  constructor(places: number) {
    this.free = places
  }

  /** Nobody waits from now on, those that already do included. */
  open(): void {
    this.isOpen = true
    for (const { go } of this.waiting.splice(0)) go()
  }

  async run<R>(order: number, work: () => Promise<R>): Promise<R> {
    if (this.isOpen) return work()
    if (this.free > 0) this.free--
    else await new Promise<void>(go => this.waiting.push({ order, go }))
    try {
      return await work()
    }
    finally {
      const next = this.waiting.sort((a, b) => a.order - b.order).shift()
      // The place goes straight to the next one, so none that asks at this moment gets in between.
      if (next === undefined) this.free++
      else next.go()
    }
  }
}
