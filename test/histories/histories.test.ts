import { describe, expect, it } from 'vitest'
import { PINNED } from './pinned.js'
import type { ProgramName } from './programs.js'
import { programs } from './programs.js'
import { outcomeOf, report } from './report.js'

// Random histories of offline sync: see "Random histories" in DEVELOPING.md.

/** The first histories of each program, the same ones in every run. `npm run histories` runs new ones, and many more. */
const FIRST = 40

async function endsRight(name: ProgramName, seed: number) {
  const outcome = await outcomeOf(name, seed)
  if (outcome.wrong.length > 0) expect.fail(report(name, seed, outcome))
}

describe('histories that once lost a change', () => {
  it.each(PINNED)('$program, seed $seed: $lost', ({ program, seed }) => endsRight(program, seed), 30_000)
})

describe('a history', () => {
  it.each(programs.map(([name]) => name))('of "%s" is the same each time it runs', async (name) => {
    expect(await outcomeOf(name, 7)).toEqual(await outcomeOf(name, 7))
  }, 30_000)
})

describe('the first histories', () => {
  it.each(programs.filter(([, { known }]) => known === undefined).map(([name]) => name))('of "%s" lose nothing', async (name) => {
    for (let seed = 1; seed <= FIRST; seed++) await endsRight(name, seed)
  }, 120_000)
})
