// Runs before `npm publish`. Publishing is an owner decision; this only stops a publish that is missing
// something an outside developer needs from the package page.
import { readFileSync } from 'node:fs'
import { exampleProblems, newestTodo } from './skill-example.mjs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const missing = []
if (pkg.private === true) missing.push('"private" is still true: remove it in the publish pull request')
if (pkg.license !== 'Apache-2.0') missing.push('licence is not Apache-2.0')
// The repository is private, so its issue tracker is no support contact. Set `bugs` to a public address
// (an email or a public tracker) before the first publish.
if (pkg.bugs === undefined) missing.push('no support contact: set "bugs" to a public URL or email')
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
// release-please writes `## [X.Y.Z](compare link) (date)`; a section written by hand reads `## X.Y.Z`.
if (!changelog.includes(`## ${pkg.version}`) && !changelog.includes(`## [${pkg.version}]`))
  missing.push(`CHANGELOG.md has no "## ${pkg.version}" entry`)

// The skill's worked example picks the newest to-do version on ShapeHub (THU-946): a release refreshes it by hand.
const skill = readFileSync(new URL('../skills/hypersona/SKILL.md', import.meta.url), 'utf8')
try {
  missing.push(...exampleProblems(skill, await newestTodo()))
} catch (error) {
  missing.push(`could not read the newest todo version from ShapeHub: ${error.message}`)
}

if (missing.length > 0) {
  console.error(`Not ready to publish ${pkg.name} ${pkg.version}:\n- ${missing.join('\n- ')}`)
  process.exit(1)
}
