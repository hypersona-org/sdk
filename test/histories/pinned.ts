import type { ProgramName } from './programs.js'

/**
 * Histories that went wrong before a fix, each found by running the version just before that fix. Every test run plays
 * them. Add one with each fix of a history that a long round finds. A change to a program (a new move, another chance)
 * makes other histories of the same seeds: DEVELOPING.md says how to find new ones.
 */
export const PINNED: { program: ProgramName, seed: number, lost: string }[] = [
  // #76
  { program: 'moves', seed: 26, lost: 'a change to a new row whose page closed while the row was stored' },
  { program: 'answers', seed: 119, lost: 'a change to a new row whose page closed while the row was stored' },
  { program: 'days', seed: 24, lost: 'a change to a new row whose page closed while the row was stored' },
  // #78
  { program: 'moves', seed: 34, lost: 'a new row shown twice while a change of an earlier page waited' },
  { program: 'moves', seed: 71, lost: 'a new row shown twice while a change of an earlier page waited' },
  // #99
  { program: 'rows, refused', seed: 13, lost: 'the rest of a refused batch, on Try again' },
  { program: 'pages, refused', seed: 1, lost: 'the rest of a refused batch, on Try again' },
  { program: 'answers, late', seed: 18, lost: 'the rest of a refused batch, on Try again' },
  // #101
  { program: 'answers', seed: 1, lost: 'flush() without an answer, and a change that is sent again at once' },
  { program: 'answers, late', seed: 1, lost: 'flush() without an answer, and a change that is sent again at once' },
  { program: 'answers, two tabs, bad connection', seed: 1, lost: 'flush() without an answer, and a change that is sent again at once' },
  // #102
  { program: 'rows, refused', seed: 12, lost: 'a refused change when a later one of the same row waited' },
  { program: 'pages, refused', seed: 35, lost: 'a refused change when a later one of the same row waited' },
  // #103
  { program: 'rows, refused', seed: 2, lost: 'what someone else changed, when a change before was refused' },
  { program: 'pages, refused', seed: 2, lost: 'what someone else changed, when a change before was refused' },
  // #105
  { program: 'answers, late', seed: 139, lost: 'an answer given before the rows are read' },
  // #108
  { program: 'rows, refused', seed: 14, lost: 'what the person decides on, when the page closes at the wrong moment' },
  { program: 'pages, refused', seed: 12, lost: 'what the person decides on, when the page closes at the wrong moment' },
  // #109
  { program: 'rows, refused', seed: 20, lost: 'the newer of two refused changes, and a question when a later change is refused' },
  { program: 'pages, refused', seed: 21, lost: 'the newer of two refused changes, and a question when a later change is refused' },
  { program: 'answers, late', seed: 115, lost: 'the newer of two refused changes, and a question when a later change is refused' },
  { program: 'answers, two tabs', seed: 55, lost: 'the newer of two refused changes, and a question when a later change is refused' },
  // #113
  { program: 'days', seed: 1, lost: 'flush() offline when several changes wait' },
  { program: 'days, refused, the page dies', seed: 1, lost: 'flush() offline when several changes wait' },
  // #115
  { program: 'days, two tabs', seed: 300, lost: 'the last of two edits of one millisecond after a reload' },
  // #118
  { program: 'rows, refused', seed: 23, lost: 'an edit made as the page closes' },
  { program: 'pages, refused', seed: 45, lost: 'an edit made as the page closes' },
  // #121
  { program: 'rows, refused', seed: 45, lost: 'both of two refused changes of one row' },
  { program: 'pages, refused', seed: 64, lost: 'both of two refused changes of one row' },
  // #122
  { program: 'moves, refused', seed: 17, lost: 'a new row when only one of two tries is refused' },
  { program: 'answers, two tabs', seed: 18, lost: 'a new row when only one of two tries is refused' },
  { program: 'answers, two tabs, late', seed: 59, lost: 'a new row when only one of two tries is refused' },
  // #123
  { program: 'moves, refused', seed: 90, lost: 'a refused row in a new folder after the page closed' },
  // THU-1408
  { program: 'rows, refused', seed: 17, lost: 'a change that Try again left out, as someone else changed the row' },
  { program: 'pages, refused', seed: 56, lost: 'a change that Try again left out, as someone else changed the row' },
  { program: 'answers, late', seed: 4, lost: 'a change that Try again left out, as someone else changed the row' },
  // THU-1422
  { program: 'rows, refused', seed: 1054, lost: 'one of several refused changes of a row' },
  { program: 'pages, refused', seed: 346, lost: 'one of several refused changes of a row' },
  { program: 'pages, refused', seed: 200_576, lost: 'one of several refused changes of a row' },
  { program: 'rows, refused', seed: 210_573, lost: 'one of several refused changes of a row' },
  { program: 'moves, refused', seed: 65, lost: 'one of several refused changes of a row' },
  { program: 'moves, everything refused', seed: 40_180, lost: 'one of several refused changes of a row' },
  { program: 'days', seed: 1104, lost: 'one of several refused changes of a row' },
  // HYP-439
  { program: 'days, the clock goes back', seed: 798_710_201, lost: 'what was typed in a change that was not sent, of a row that was removed since' },
  { program: 'days, the clock goes back', seed: 798_713_355, lost: 'what was typed in a change that was not sent, of a row that was removed since' },
  { program: 'answers, two tabs, bad connection', seed: 798_710_558, lost: 'a change to a removed row that an older copy showed again' },
  // HYP-466
  { program: 'days', seed: 798_733_268, lost: 'what was typed in the rest of a refused batch, when its rows were deleted and the person removed the refused one' },
  // HYP-468
  { program: 'rows, refused', seed: 798_776_781, lost: 'what someone else changed while Try again waited for its turn' },
  { program: 'refusals, more often', seed: 47, lost: 'a removal, when an earlier change of the row was refused after it' },
  { program: 'refusals', seed: 1507, lost: 'the newest value of a row that was deleted elsewhere' },
  { program: 'refusals, more often', seed: 297, lost: 'the newest value of a row that was deleted elsewhere' },
  { program: 'refusals', seed: 1721, lost: 'that the person removed a row: an older change of it was listed as deleted elsewhere' },
]
