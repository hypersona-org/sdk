import { answers, ANSWERS } from './answers.js'
import { days, DAYS } from './days.js'
import { moves, MOVES } from './moves.js'
import { properties, PROPERTIES } from './properties.js'
import { refusals } from './refusals.js'
import { tabOrder, TAB_ORDER } from './tab-order.js'
import type { Outcome } from './world.js'

/** A kind of history with its settings. */
export interface Program {
  run: (seed: number) => Promise<Outcome>
  /** What it still finds, and where that is written down. Without it every history must end right. */
  known?: string
}

const TWO_TABS = 'THU-1373: a change in one tab that meets a change of the same row waiting in another'

/** Every program that a long round runs. `npm test` runs the first histories of the ones without `known`. */
export const PROGRAMS = {
  'rows': { run: seed => properties(seed) },
  'rows, two tabs': { run: seed => properties(seed, { ...PROPERTIES, tabs: 2 }) },
  'rows, three tabs, batches, bad connection': { run: seed => properties(seed, { ...PROPERTIES, tabs: 3, batch: 0.8, lost: 0.3 }) },
  'rows, refused': { run: seed => properties(seed, { ...PROPERTIES, refuse: 0.4, lost: 0.1, reload: 0 }) },
  'pages': { run: seed => properties(seed, { ...PROPERTIES, kind: 'pages' }) },
  'pages, two tabs': { run: seed => properties(seed, { ...PROPERTIES, kind: 'pages', tabs: 2 }) },
  'pages, refused': { run: seed => properties(seed, { ...PROPERTIES, kind: 'pages', refuse: 0.4, lost: 0.1, reload: 0 }) },
  'moves': { run: seed => moves(seed, { ...MOVES, tabs: 1 }) },
  'moves, two tabs': { run: seed => moves(seed) },
  'moves, three tabs': { run: seed => moves(seed, { ...MOVES, tabs: 3 }) },
  'moves, refused': { run: seed => moves(seed, { ...MOVES, tabs: 1, refuse: 0.4, mixed: true }), known: 'THU-1373: a moved row can be listed for a moment while its copy is sent again, and moving it then throws' },
  'moves, everything refused': { run: seed => moves(seed, { ...MOVES, tabs: 1, refuse: 1, others: false, close: 0 }) },
  'moves, two tabs, refused': { run: seed => moves(seed, { ...MOVES, refuse: 0.4, mixed: true }), known: 'THU-1373: a row that another tab moved is still listed, and changing it throws' },
  'answers': { run: seed => answers(seed) },
  'answers, late': { run: seed => answers(seed, { ...ANSWERS, late: 40 }) },
  'answers, late, the clock goes back': { run: seed => answers(seed, { ...ANSWERS, late: 40, back: 0.3 }) },
  'answers, two tabs, bad connection': { run: seed => answers(seed, { ...ANSWERS, tabs: 2, refuse: 0, lost: 0.3 }) },
  'answers, two tabs': { run: seed => answers(seed, { ...ANSWERS, tabs: 2 }), known: TWO_TABS },
  'answers, two tabs, late': { run: seed => answers(seed, { ...ANSWERS, tabs: 2, late: 40 }), known: TWO_TABS },
  'days': { run: seed => days(seed) },
  'days, refused, the page dies': { run: seed => days(seed, { ...DAYS, refuse: 0.3, die: 0.5 }) },
  'days, the clock goes back': { run: seed => days(seed, { ...DAYS, die: 0.4, back: 0.3 }) },
  'days, two tabs': { run: seed => days(seed, { ...DAYS, tabs: 2 }), known: TWO_TABS },
  'refusals': { run: seed => refusals(seed) },
  'refusals, more often': { run: seed => refusals(seed, { refuse: 0.8 }) },
  'tab order': { run: seed => tabOrder(seed) },
  'tab order, closing': { run: seed => tabOrder(seed, { ...TAB_ORDER, others: 'close' }) },
  'tab order, disconnect': { run: seed => tabOrder(seed, { ...TAB_ORDER, others: 'disconnect' }), known: 'THU-1373: a page that closed before a disconnect leaves the address of its row' },
} satisfies Record<string, Program>

export type ProgramName = keyof typeof PROGRAMS
export const programs = Object.entries(PROGRAMS) as [ProgramName, Program][]
