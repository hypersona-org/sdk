// The agent skill's worked example (skills/hypersona/SKILL.md, step 1) builds a to-do app on the newest `todo`
// package. It is prose, so it cannot be generated, but a release must not ship it naming an older version than the
// catalog has (THU-946). The prepublish check reads the newest 1.x from ShapeHub and names every place that differs.

/** Where ShapeHub answers the newest version of `todo` 1.x, with `302 Found` to its address. */
export const NEWEST_TODO = 'https://shapehub.org/hypersona/todo@1'
/** How long the check waits for ShapeHub. */
export const TIMEOUT_MS = 15_000

const VERSION = String.raw`(\d+\.\d+\.\d+)`

/**
 * The places in the skill that name the version a new to-do app picks, each with the version it names now.
 * @param {string} skill the text of SKILL.md
 * @returns {{ place: string, version: string }[]}
 */
export function namedVersions(skill) {
  const places = [
    ['the version range search lists', new RegExp(String.raw`versions 1\.0\.0 to ${VERSION}`, 'g')],
    ['the pick', new RegExp(String.raw`The pick is the newest, \`todo\` ${VERSION}`, 'g')],
    ['a shape IRI', new RegExp(String.raw`/hypersona/todo@${VERSION}#Todo`, 'g')],
    ['the manifest range', new RegExp(String.raw`"version": "\^${VERSION}"`, 'g')],
  ]
  const found = []
  for (const [place, pattern] of places) {
    for (const match of skill.matchAll(pattern)) found.push({ place, version: match[1] })
  }
  return found
}

/**
 * What is wrong with the worked example when the catalog's newest to-do version is `newest`.
 * @param {string} skill the text of SKILL.md
 * @param {string} newest such as 1.5.0
 * @returns {string[]} one line per problem, empty when the example is current
 */
export function exampleProblems(skill, newest) {
  const named = namedVersions(skill)
  if (named.length === 0) return ['the worked example names no todo version: the check no longer finds it']
  return named
    .filter(entry => entry.version !== newest)
    .map(entry => `the worked example names todo ${entry.version} in ${entry.place}; ShapeHub's newest is ${newest}`)
}

/**
 * What is wrong with the binding the package ships as `@hypersona-org/sdk/todo` when the newest version is `newest`.
 * @param {string} binding the text of src/generated/todo.ts
 * @param {string} newest such as 1.5.0
 * @returns {string[]} one line, empty when the binding is of the newest version
 */
export function bindingProblems(binding, newest) {
  const iri = /iri: "([^"]*)"/.exec(binding)?.[1]
  const wanted = `https://shapehub.org/hypersona/todo@${newest}#Todo`
  return iri === wanted ? [] : [`src/generated/todo.ts is of ${iri ?? 'no kind'}; ShapeHub's newest is ${wanted}`]
}

/**
 * The newest `todo` 1.x version ShapeHub serves, from the address its range redirects to. Gives up after `wait`
 * milliseconds, so a ShapeHub that does not answer fails the check instead of holding the publish.
 * @param {typeof fetch} get
 * @param {number} wait
 * @returns {Promise<string>}
 */
export async function newestTodo(get = fetch, wait = TIMEOUT_MS) {
  const answer = await get(NEWEST_TODO, { redirect: 'manual', signal: AbortSignal.timeout(wait) })
  const location = answer.headers.get('location') ?? ''
  const match = new RegExp(String.raw`/hypersona/todo@${VERSION}$`).exec(location)
  if (answer.status !== 302 || !match) {
    throw new Error(`${NEWEST_TODO} answered ${answer.status} to ${location || 'nowhere'}, not a todo version`)
  }
  return match[1]
}
