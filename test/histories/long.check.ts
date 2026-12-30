import { describe, expect, it } from 'vitest'
import type { ProgramName } from './programs.js'
import { programs } from './programs.js'
import { outcomeOf, report } from './report.js'

// `npm run histories`: many random histories, or one of them with all that happened in it. Set in the environment:
//   HISTORY  one program, by its name. Without it: all of them.
//   SEED     one seed: prints the whole history, right or wrong.
//   FROM     the first seed. Without it: one that nobody ran before.
//   COUNT    how many seeds of each program. Without it: 300.
//   PART     such as 2/4: the second of four parts of the programs, to run them beside each other.

const { HISTORY, SEED, FROM, COUNT = '300', PART = '1/1' } = process.env
const [part, parts] = PART.split('/').map(Number) as [number, number]
const chosen = programs.filter(([name], index) => HISTORY === undefined ? index % parts === part - 1 : name === HISTORY)
const from = FROM === undefined ? Math.floor(Date.now() / 1000) % 1_000_000_000 : Number(FROM)

it('knows the program and the numbers that are asked for', () => {
  // A count such as 2,000 would play nothing, and that looks right.
  expect(Number.isSafeInteger(Number(COUNT)) && Number(COUNT) > 0, 'COUNT is a number, such as 2000').toBe(true)
  expect(Number.isSafeInteger(from), 'FROM is a number').toBe(true)
  expect(SEED === undefined || Number.isSafeInteger(Number(SEED)), 'SEED is a number').toBe(true)
  expect(part >= 1 && part <= parts, 'PART is such as 2/4').toBe(true)
  expect(chosen.length, `HISTORY is one of: ${programs.map(([name]) => name).join('; ')}`).toBeGreaterThan(0)
})

describe.runIf(SEED !== undefined)('one history', () => {
  it.each(chosen)(`of "%s", seed ${SEED}`, async (name) => {
    const outcome = await outcomeOf(name, Number(SEED))
    if (outcome.wrong.length > 0) expect.fail(report(name, Number(SEED), outcome))
    console.log(report(name, Number(SEED), outcome))
  }, 60_000)
})

describe.runIf(SEED === undefined)('a long round', () => {
  it.each(chosen)(`of "%s", ${COUNT} seeds from ${from}`, async (name: ProgramName, { known }) => {
    const wrong: number[] = []
    let first = ''
    for (let seed = from; seed < from + Number(COUNT); seed++) {
      const outcome = await outcomeOf(name, seed)
      if (outcome.wrong.length === 0) continue
      wrong.push(seed)
      if (first === '') first = report(name, seed, outcome)
    }
    const found = `${wrong.length} of ${COUNT} histories of '${name}' end wrong: seeds ${wrong.slice(0, 20).join(', ')}`
    if (wrong.length > 0 && known === undefined) expect.fail(`${found}\n${first}`)
    if (wrong.length > 0) console.log(`${found}\nKnown: ${known}`)
  }, 3_600_000)
})
