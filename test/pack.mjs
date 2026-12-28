// What `npm pack` would put in the tarball an outside developer installs. No network, nothing published.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
// npm pack runs prepack, which copies skills/hypersona/ to skill/; this check skips scripts, so it makes that copy itself.
execFileSync('node', ['scripts/legacy-skill.mjs'])
assert.equal(readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8'), readFileSync(new URL('../skills/hypersona/SKILL.md', import.meta.url), 'utf8'))
const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }))
const files = new Set(packed.files.map(file => file.path))

assert.equal(pkg.license, 'Apache-2.0')
// Publishable since THU-579. Only .github/workflows/release.yml can publish after the first version, and npm
// matches `repository` against the repository that runs it, so it names this one exactly.
assert.equal(pkg.private, undefined, 'the package is publishable')
assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/hypersona-org/sdk.git' })
for (const required of ['LICENSE', 'README.md', 'CHANGELOG.md', 'SHAPE-FEATURES.md', 'package.json', 'skills/hypersona/SKILL.md', 'skills/hypersona/examples/connect.html', 'skill/SKILL.md', 'skill/examples/connect.html',
  'skills/hypersona/examples/todos.mjs', 'skills/hypersona/examples/client.json', 'skills/hypersona-shapes/SKILL.md', 'assets/connect-button.css', 'assets/connect-glyph-brand.svg',
  'assets/connect-glyph-surface.svg', 'dist/index.js', 'dist/index.d.ts', 'dist/oauth.js', 'dist/connect.js', 'dist/connect.d.ts',
  'dist/recurrence.js', 'dist/generated/connect-assets.js', 'dist/generated/todo.js']) {
  assert.ok(files.has(required), `the tarball lacks ${required}`)
}
for (const file of files) {
  assert.ok(!/^(src|test|fixtures|scripts|coverage|node_modules|packages)\//u.test(file), `the tarball must not ship ${file}`)
  assert.ok(!/\.env|\.pem$|\.key$/u.test(file), `the tarball must not ship ${file}`)
}
// Every export resolves to a packed file.
for (const [entry, target] of Object.entries(pkg.exports)) {
  for (const path of typeof target === 'string' ? [target] : Object.values(target)) {
    if (path.includes('*')) continue
    assert.ok(files.has(path.replace(/^\.\//u, '')), `export ${entry} points at ${path}, which is not packed`)
  }
}
for (const bin of Object.values(pkg.bin)) assert.ok(files.has(bin.replace(/^\.\//u, '')), `bin ${bin} is not packed`)
// The changelog names the version that installs.
// release-please writes `## [X.Y.Z](compare link) (date)`; a section written by hand reads `## X.Y.Z`.
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
assert.ok(changelog.includes(`## ${pkg.version}`) || changelog.includes(`## [${pkg.version}]`), 'CHANGELOG.md does not name this version')
// The Connect and OAuth entries load with no dependency, for a page without a bundler.
for (const entry of ['dist/oauth.js', 'dist/connect.js', 'dist/generated/connect-assets.js']) {
  const source = readFileSync(new URL(`../${entry}`, import.meta.url), 'utf8')
  for (const [, specifier] of source.matchAll(/^(?:import|export)\s[^'"]*from\s+['"]([^'"]+)['"]/gmu)) {
    assert.ok(specifier.startsWith('./'), `${entry} imports ${specifier}, which a plain page cannot load`)
  }
}
console.log(`pack test passed: ${files.size} files, ${packed.unpackedSize} bytes unpacked`)
