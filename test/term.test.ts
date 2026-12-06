import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question: async (asked: string) => `  pantry  ${asked.includes('?') ? '' : 'x'}`, close: () => {} }),
}))

import { COMMANDS, commandHelp, suggest, USAGE } from '../src/help.js'
import { count, item, plain, refuse, short } from '../src/say.js'
import { chooseLook, processTerminal, code, docsLine, elapsed, fit, headline, inCi, nextLine, paint, spinner, visible, type Terminal } from '../src/term.js'

const TTY = { stdout: true, stderr: true, stdin: true }
const PIPE = { stdout: false, stderr: false, stdin: false }

const term = (look: Terminal['look'], color: boolean, ms = 0): Terminal => ({ look, color, columns: 60, now: () => ms, started: 0 })

describe('the look', () => {
  it('is rich only for a person at a terminal, and quiet in CI, in a pipe, for an agent or with --plain', () => {
    expect(chooseLook({}, TTY)).toEqual({ look: 'rich', color: true })
    expect(chooseLook({ CI: 'true' }, TTY)).toEqual({ look: 'quiet', color: true })
    expect(chooseLook({ GITHUB_ACTIONS: 'true' }, TTY)).toEqual({ look: 'quiet', color: true })
    expect(chooseLook({ CLAUDECODE: '1' }, TTY)).toEqual({ look: 'quiet', color: true })
    expect(chooseLook({}, TTY, { plain: true })).toEqual({ look: 'quiet', color: true })
    expect(chooseLook({}, PIPE)).toEqual({ look: 'quiet', color: false })
  })

  it('has colour on a terminal or with FORCE_COLOR, and none with NO_COLOR, TERM=dumb or --no-color', () => {
    expect(chooseLook({ FORCE_COLOR: '1' }, PIPE)).toEqual({ look: 'quiet', color: true })
    expect(chooseLook({ FORCE_COLOR: '0' }, PIPE).color).toBe(false)
    expect(chooseLook({ NO_COLOR: '1' }, TTY)).toEqual({ look: 'quiet', color: false })
    expect(chooseLook({ NO_COLOR: '' }, TTY).color).toBe(true)
    expect(chooseLook({ TERM: 'dumb' }, TTY)).toEqual({ look: 'quiet', color: false })
    expect(chooseLook({}, TTY, { noColor: true })).toEqual({ look: 'quiet', color: false })
  })

  it('takes CI=false as no CI', () => {
    expect(inCi({ CI: 'false' })).toBe(false)
    expect(inCi({ CI: '0' })).toBe(false)
    expect(inCi({ BUILDKITE: 'true' })).toBe(true)
  })
})

describe('painting', () => {
  it('paints only with colour, and drops the backticks of a command either way', () => {
    expect(paint(undefined, 'green', 'ok')).toBe('ok')
    expect(paint(term('quiet', true), 'green', 'ok')).toBe('\x1b[32mok\x1b[0m')
    expect(code(undefined, 'run `hypersona pull`')).toBe('run hypersona pull')
    expect(code(term('quiet', true), 'run `hypersona pull`')).toBe('run \x1b[36mhypersona pull\x1b[0m')
  })

  it('says the time a command took from 100 ms, as uv does, and nothing without a terminal', () => {
    expect(elapsed(undefined)).toBe('')
    expect(elapsed(term('quiet', false, 40))).toBe('')
    expect(elapsed(term('quiet', false, 412))).toBe('412ms')
    expect(elapsed(term('quiet', false, 1349))).toBe('1.3s')
  })

  it('puts the mark in a badge and the time at the right edge in the rich look', () => {
    expect(headline(term('quiet', false, 600), 'ok', 'Added todo')).toBe('✓ Added todo  600ms')
    const rich = headline(term('rich', true, 600), 'ok', 'Added todo')
    expect(rich.startsWith('\x1b[1;30;42m ✓ \x1b[0m \x1b[1mAdded todo\x1b[0m')).toBe(true)
    expect(visible(rich)).toBe(60)
    expect(headline(term('rich', true, 600), 'fail', 'Nope')).toContain('\x1b[1;37;41m ✗ \x1b[0m')
  })

  it('marks the next step and the docs link with a bar in the rich look, and the link opens from the terminal', () => {
    expect(nextLine(undefined, '`hypersona release`')).toBe('Next: hypersona release')
    expect(nextLine(term('rich', true), 'x')).toBe('\x1b[35m┃\x1b[0m \x1b[35m\x1b[1mNext:\x1b[0m\x1b[0m x')
    expect(docsLine(undefined, 'shapes/publish/')).toBe('Docs: https://developer.hypersona.org/shapes/publish/')
    const rich = docsLine(term('rich', true), 'shapes/publish/')
    expect(rich).toContain('\x1b]8;;https://developer.hypersona.org/shapes/publish/\x1b\\')
    expect(rich.endsWith('\x1b]8;;\x1b\\')).toBe(true)
  })

  it('cuts a line to the terminal only, never piped output', () => {
    expect(fit(term('quiet', false), 'x'.repeat(80))).toBe(`${'x'.repeat(59)}…`)
    expect(fit(undefined, 'x'.repeat(80))).toBe('x'.repeat(80))
  })
})

describe('the spinner', () => {
  afterEach(() => vi.useRealTimers())

  it('shows only after 150 ms, so a quick answer never flickers, and clears its line when stopped', () => {
    vi.useFakeTimers()
    const written: string[] = []
    const quick = spinner('Checking', (text) => written.push(text))
    vi.advanceTimersByTime(100)
    quick()
    expect(written).toEqual([])
    const slow = spinner('Checking', (text) => written.push(text))
    vi.advanceTimersByTime(250)
    slow()
    expect(written[0]).toBe('\r\x1b[2K\x1b[35m⠋\x1b[0m Checking')
    expect(written.length).toBeGreaterThan(1)
    expect(written.at(-1)).toBe('\r\x1b[2K')
    vi.advanceTimersByTime(1000)
    expect(written.at(-1)).toBe('\r\x1b[2K')
  })
})

describe('help', () => {
  it('has one entry per command with a docs page, and the usage lists them all', () => {
    expect(COMMANDS.map((command) => command.name)).toEqual(['init', 'search', 'add', 'update', 'pull', 'check', 'publish', 'release', 'status', 'build'])
    for (const command of COMMANDS) {
      expect(USAGE).toContain(`  ${command.usage}`)
      expect(command.docs).toMatch(/^[a-z-]+\/([a-z-]+\/)?$/)
    }
    expect(commandHelp('release')).toMatch(/^Usage: hypersona release /)
    expect(commandHelp('launch')).toBeUndefined()
  })

  it('suggests the command a typo most likely meant, and none when nothing is close', () => {
    expect(suggest('publsh')).toBe('publish')
    expect(suggest('ad')).toBe('add')
    expect(suggest('Relase')).toBe('release')
    expect(suggest('launch')).toBeUndefined()
  })
})

describe('words', () => {
  it('counts with the right noun and shortens addresses as people say them', () => {
    expect(count(1, 'binding')).toBe('1 binding')
    expect(count(2, 'dependency', 'dependencies')).toBe('2 dependencies')
    expect(short('https://shapehub.org/hypersona/todo@1.5.0')).toBe('todo@1.5.0')
    expect(short('https://hypersona.org/shapehub/todo/1.5.0#Todo')).toBe('todo@1.5.0#Todo')
    expect(short('https://shapehub.org/noor/pantry/0.1.0')).toBe('noor/pantry@0.1.0')
    expect(short('https://app.example/shapes/noor/pantry/0.1.0')).toBe('noor/pantry@0.1.0')
  })
})

describe('text from the service', () => {
  const ESC = String.fromCodePoint(27)
  const BEL = String.fromCodePoint(7)
  const CSI = String.fromCodePoint(0x9b)

  it('loses its control characters but keeps tabs', () => {
    expect(plain(`a${ESC}]0;title${BEL}b${CSI}2Jc\td\ne`)).toBe('a]0;titleb2Jc\tde')
  })

  it('is printed without them, while the colours this CLI paints stay', () => {
    const lines: string[] = []
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line), term: term('rich', true) }
    refuse(io, `No such package${ESC}[2J.`)
    item(io, 'fail', `bad${ESC}[31m`, `note${BEL}`)
    expect(lines[0]).toContain('No such package[2J.')
    expect(lines[0]).not.toContain(`${ESC}[2J`)
    expect(lines[1]).toContain('bad[31m')
    expect(lines[1]).not.toContain(`bad${ESC}`)
    expect(lines[1]).not.toContain(BEL)
    expect(lines.join('')).toContain(ESC)
  })
})

describe('the terminal of this process', () => {
  const streams = [process.stdout, process.stderr, process.stdin] as unknown as { isTTY?: boolean, columns?: number }[]
  const saved = streams.map((stream) => ({ isTTY: stream.isTTY, columns: stream.columns }))
  afterEach(() => streams.forEach((stream, i) => Object.assign(stream, saved[i])))

  it('is rich with a spinner and questions at a terminal, and quiet with neither in a pipe', async () => {
    streams.forEach((stream) => Object.assign(stream, { isTTY: true, columns: 100 }))
    const rich = processTerminal({}, {})
    expect(rich).toMatchObject({ look: 'rich', color: true, columns: 100 })
    expect(rich.spin).toBeTypeOf('function')
    rich.spin!('Checking')()
    expect(await rich.ask!('Name?')).toBe('pantry')
    streams.forEach((stream) => Object.assign(stream, { isTTY: false, columns: undefined }))
    const piped = processTerminal({}, {})
    expect(piped).toMatchObject({ look: 'quiet', color: false })
    expect(piped.spin).toBeUndefined()
    expect(piped.ask).toBeUndefined()
    expect(piped.now()).toBeGreaterThanOrEqual(piped.started)
  })
})
