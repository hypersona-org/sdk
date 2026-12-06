// What every command prints, in one shape: the outcome first, details indented under it, then what comes next and
// the docs page that explains it. Results go to stdout, refusals and warnings to stderr. term.ts paints them.
import { code, docsLine, fit, headline, mark, nextLine, paint, type Mark, type Terminal } from './term.js'

/**
 * Where lines go. ShapesIo is one. The helpers below take plain text and paint it themselves; never hand them text
 * that is already painted, because they strip control characters first (plain), escapes included.
 */
export interface Sink {
  out: (line: string) => void
  err: (line: string) => void
  term?: Terminal
}

/**
 * Text without control characters. Messages, names and notes can come from the service, and one the reader did not
 * choose (--service) could otherwise move the cursor, retitle the terminal or plant a link. Tabs stay; the colours and
 * links this CLI paints are added after.
 */
export function plain(text: string): string {
  let out = ''
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0
    if (c === 9 || !(c < 32 || (c >= 127 && c < 160))) out += ch
  }
  return out
}

/** The first line of an answer that worked. */
export function done(io: Sink, text: string): void {
  io.out(headline(io.term, 'ok', plain(text)))
}

/** The first line of an answer that failed, before its details. */
export function failed(io: Sink, text: string): void {
  io.err(headline(io.term, 'fail', plain(text)))
}

/** A refusal in one sentence: what is wrong and what to do. */
export function refuse(io: Sink, text: string): void {
  io.err(`${mark(io.term, 'fail')} ${code(io.term, plain(text))}`)
}

/** Something that worked, but that the reader should know. */
export function warning(io: Sink, text: string): void {
  io.err(`${mark(io.term, 'warn')} ${code(io.term, plain(text))}`)
}

/** A line of detail under the first line, indented, and dimmed when `dim` is set. */
export function detail(io: Sink, text: string, depth = 1, toErr = false, dim = false): void {
  const indent = '  '.repeat(depth)
  const clean = plain(text)
  ;(toErr ? io.err : io.out)(`${indent}${dim ? paint(io.term, 'dim', clean) : code(io.term, clean)}`)
}

/** One thing under the first line: a file, a kind or a finding, with its mark, a name in a column, and a note. */
export function item(io: Sink, which: Mark, name: string, note = '', options: { width?: number, depth?: number, toErr?: boolean, cut?: boolean } = {}): void {
  const indent = '  '.repeat(options.depth ?? 1)
  const label = plain(name)
  const said = plain(note)
  const padded = said ? label.padEnd(options.width ?? label.length) : label
  const shown = options.cut ? fit(io.term, said, indent.length + padded.length + 4) : said
  const tail = said ? `  ${paint(io.term, 'dim', shown)}` : ''
  ;(options.toErr ? io.err : io.out)(`${indent}${mark(io.term, which)} ${padded}${tail}`)
}

/** What usually comes next, after a blank line, and in the rich look the docs page for it. */
export function next(io: Sink, text: string, docs?: string): void {
  io.out('')
  io.out(nextLine(io.term, plain(text)))
  if (docs && io.term?.look === 'rich') io.out(docsLine(io.term, docs))
}

/** How to fix a failure, after a blank line, with the docs page for it in every look. */
export function fix(io: Sink, text: string, docs?: string): void {
  io.err('')
  io.err(code(io.term, plain(text)))
  if (docs) io.err(docsLine(io.term, docs))
}

/** The docs page alone, in the rich look, after an answer with no next step. */
export function docs(io: Sink, page: string): void {
  if (io.term?.look !== 'rich') return
  io.out('')
  io.out(docsLine(io.term, page))
}

/** A count with its noun: 1 binding, 2 bindings. */
export const count = (n: number, noun: string, plural = `${noun}s`) => `${n} ${n === 1 ? noun : plural}`

/** The short name of a version or kind address, as people say it: todo@1.5.0, noor/pantry@0.1.0#Item. */
export function short(address: string): string {
  const at = address.replace(/\/(\d+\.\d+\.\d+)(?=$|#)/, '@$1')
  for (const prefix of ['https://shapehub.org/hypersona/', 'https://hypersona.org/shapehub/', 'https://staging.shapehub.org/hypersona/', 'https://shapehub.org/', 'https://staging.shapehub.org/']) {
    if (at.startsWith(prefix)) return at.slice(prefix.length)
  }
  const shapes = at.indexOf('/shapes/')
  return shapes > 0 ? at.slice(shapes + '/shapes/'.length) : at
}
