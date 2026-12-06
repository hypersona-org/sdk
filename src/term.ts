// How the hypersona CLI looks. Two looks print the same words: rich, for a person at a terminal (coloured badges, a
// spinner while it waits, a question when init has too little to go on), and quiet, for CI, pipes and agents (plain
// marks and colour only where the output is a terminal). --json prints neither (project-cli.ts). No dependency: a few
// escape codes are all it takes.
import { createInterface } from 'node:readline/promises'

export type Look = 'rich' | 'quiet'

/** What the output goes to. The tests leave it out, which is the quiet look with no colour, no time and no spinner. */
export interface Terminal {
  look: Look
  color: boolean
  /** The terminal's width, when the output is one. Long lines are cut to it; piped output is never cut. */
  columns?: number
  /** Milliseconds, for the time a command took. */
  now: () => number
  /** When the command started, by `now`. */
  started: number
  /** Shows a spinner on stderr while the command waits; only in the rich look. Answers the function that stops it. */
  spin?: (label: string) => () => void
  /** Asks a question and answers what was typed; only in the rich look with a terminal to type in. */
  ask?: (question: string) => Promise<string>
}

/** The streams the look depends on, and the flags that set it. */
export interface Streams { stdout: boolean, stderr: boolean, stdin: boolean, columns?: number }
export interface LookFlags { noColor?: boolean, plain?: boolean }

const set = (value: string | undefined) => value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false'

/** True in a CI run: CI, or the variable a known CI service sets. */
export function inCi(env: Record<string, string | undefined>): boolean {
  return ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'TF_BUILD', 'JENKINS_URL'].some((name) => set(env[name]))
}

/**
 * Colour is on for a terminal, or with FORCE_COLOR, and off with NO_COLOR, TERM=dumb or --no-color. The rich look
 * needs colour, a terminal, and no sign of CI or a coding agent (CLAUDECODE), and --plain turns it off.
 */
export function chooseLook(env: Record<string, string | undefined>, streams: Streams, flags: LookFlags = {}): { look: Look, color: boolean } {
  const dumb = env['TERM'] === 'dumb'
  const color = !flags.noColor && !dumb && (env['NO_COLOR'] ?? '') === '' && (streams.stdout || set(env['FORCE_COLOR']))
  const rich = color && streams.stdout && !flags.plain && !inCi(env) && !set(env['CLAUDECODE'])
  return { look: rich ? 'rich' : 'quiet', color }
}

/** The terminal of this process. */
export function processTerminal(env: Record<string, string | undefined>, flags: LookFlags): Terminal {
  const streams: Streams = {
    stdout: process.stdout.isTTY === true,
    stderr: process.stderr.isTTY === true,
    stdin: process.stdin.isTTY === true,
    ...(process.stdout.columns ? { columns: process.stdout.columns } : {}),
  }
  const { look, color } = chooseLook(env, streams, flags)
  const now = () => performance.now()
  const terminal: Terminal = { look, color, now, started: now(), ...(streams.columns ? { columns: streams.columns } : {}) }
  if (look === 'rich' && streams.stderr) terminal.spin = (label) => spinner(label, (text) => process.stderr.write(text))
  if (look === 'rich' && streams.stdin) terminal.ask = ask
  return terminal
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/** A spinner that shows after 150 ms, so a quick answer never flickers, and clears its line when stopped. */
export function spinner(label: string, write: (text: string) => void, delay = 150, every = 80): () => void {
  let frame = 0
  let shown = false
  let ticking: ReturnType<typeof setInterval> | undefined
  const draw = () => {
    shown = true
    write(`\r\x1b[2K\x1b[35m${FRAMES[frame++ % FRAMES.length]}\x1b[0m ${label}`)
  }
  const waiting = setTimeout(() => {
    draw()
    ticking = setInterval(draw, every)
    ticking.unref?.()
  }, delay)
  waiting.unref?.()
  return () => {
    clearTimeout(waiting)
    if (ticking) clearInterval(ticking)
    if (shown) write('\r\x1b[2K')
    shown = false
  }
}

async function ask(question: string): Promise<string> {
  const reading = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await reading.question(`\x1b[35m?\x1b[0m ${question} `)).trim()
  }
  finally {
    reading.close()
  }
}

// ---- painting ----

const CODES = { bold: '1', dim: '2', red: '31', green: '32', yellow: '33', magenta: '35', cyan: '36' } as const
type Paint = keyof typeof CODES

export function paint(term: Terminal | undefined, style: Paint, text: string): string {
  return term?.color && text ? `\x1b[${CODES[style]}m${text}\x1b[0m` : text
}

/** The length of a line as it shows, without escape codes. */
const ESCAPE = new RegExp(String.fromCodePoint(27) + String.raw`\[[\d;]*m`, 'g')
export const visible = (text: string) => text.replace(ESCAPE, '').length

/** Text with `code` spans: commands in cyan where there is colour, the backticks dropped either way. */
export function code(term: Terminal | undefined, text: string): string {
  return text.replace(/`([^`]+)`/g, (_, span: string) => paint(term, 'cyan', span))
}

/** How long the command has run, as uv prints it: 412ms, 1.3s. Empty without a terminal, so tests read the same. */
export function elapsed(term: Terminal | undefined): string {
  if (!term) return ''
  const ms = Math.max(0, Math.round(term.now() - term.started))
  // Work done on this computer alone takes no noticeable time: say nothing rather than 2ms.
  if (ms < 100) return ''
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

export type Mark = 'ok' | 'fail' | 'warn' | 'add' | 'change' | 'remove' | 'note'

const MARKS: Record<Mark, { text: string, style: Paint }> = {
  ok: { text: '✓', style: 'green' },
  fail: { text: '✗', style: 'red' },
  warn: { text: '!', style: 'yellow' },
  add: { text: '+', style: 'green' },
  change: { text: '~', style: 'yellow' },
  remove: { text: '-', style: 'red' },
  note: { text: '·', style: 'dim' },
}

export const mark = (term: Terminal | undefined, which: Mark) => paint(term, MARKS[which].style, MARKS[which].text)

const BADGE: Partial<Record<Mark, string>> = { ok: '1;30;42', fail: '1;37;41', warn: '1;30;43' }

/**
 * The first line of an answer: its mark, the outcome in bold, and the time it took. The rich look puts the mark in a
 * badge and the time at the right edge.
 */
export function headline(term: Terminal | undefined, which: 'ok' | 'fail' | 'warn', text: string): string {
  const time = elapsed(term)
  const rich = term?.look === 'rich' && term.color
  const left = rich ? `\x1b[${BADGE[which]}m ${MARKS[which].text} \x1b[0m ${paint(term, 'bold', text)}` : `${mark(term, which)} ${paint(term, 'bold', text)}`
  if (!time) return left
  const width = Math.min(term?.columns ?? 0, 88)
  const gap = rich && width ? width - visible(left) - time.length : 2
  return `${left}${' '.repeat(Math.max(2, gap))}${paint(term, 'dim', time)}`
}

/** The bar in the brand colour that marks the closing lines in the rich look. */
const bar = (term: Terminal | undefined) => (term?.look === 'rich' ? paint(term, 'magenta', '┃') + ' ' : '')

/** The last line of an answer: what usually comes next. The rich look marks it with a bar in the brand colour. */
export function nextLine(term: Terminal | undefined, text: string): string {
  const label = paint(term, 'magenta', term?.color ? paint(term, 'bold', 'Next:') : 'Next:')
  return `${bar(term)}${label} ${code(term, text)}`
}

export const DOCS = 'https://developer.hypersona.org'

/**
 * The developer docs page that explains what just happened. In the rich look the address is a link the terminal can
 * open (OSC 8); elsewhere it is the plain address.
 */
export function docsLine(term: Terminal | undefined, page: string): string {
  const url = `${DOCS}/${page}`
  const shown = term?.look === 'rich' ? `\x1b]8;;${url}\x1b\\${paint(term, 'dim', url)}\x1b]8;;\x1b\\` : url
  return `${bar(term)}${paint(term, 'dim', 'Docs:')} ${shown}`
}

/** Cuts a line to the terminal's width with an ellipsis. Piped output is never cut. */
export function fit(term: Terminal | undefined, text: string, indent = 0): string {
  const width = term?.columns
  if (!width || text.length + indent <= width) return text
  return `${text.slice(0, Math.max(0, width - indent - 1)).trimEnd()}…`
}
