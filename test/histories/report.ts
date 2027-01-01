import type { ProgramName } from './programs.js'
import { PROGRAMS } from './programs.js'
import type { Outcome } from './world.js'

/** TanStack DB makes some ids once, the first time it runs. They come out of a first history that nobody looks at. */
let first: Promise<unknown> | undefined

/** Runs one history. One that ends with an error of its own ends wrong too. */
export async function outcomeOf(name: ProgramName, seed: number): Promise<Outcome> {
  first ??= PROGRAMS.rows.run(0)
  await first
  return PROGRAMS[name].run(seed).catch((error: unknown) => ({ wrong: [`error: ${error instanceof Error ? error.stack : String(error)}`], notes: [], log: [] }))
}

/** What to read when a history ends wrong, and how to see it again. */
export function report(name: ProgramName, seed: number, { wrong, notes, log }: Outcome): string {
  return [
    `'${name}', seed ${seed}, ${wrong.length > 0 ? 'ends wrong:' : 'ends right.'}`,
    ...wrong.map(line => `  ${line}`),
    ...notes.map(line => `  (${line})`),
    `See it again:  HISTORY='${name}' SEED=${seed} npm run histories`,
    'What happened:',
    ...log.map(line => `  ${line}`),
  ].join('\n')
}
