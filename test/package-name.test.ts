import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The npm name may change again before the beta ends. This keeps every mention inside the package on the name in
// package.json, so a rename that misses a file fails here instead of in a developer's install.
const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string }

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const path = join(dir, entry)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

const sources = [
  join(root, 'README.md'),
  join(root, 'DEVELOPING.md'),
  join(root, 'CHANGELOG.md'),
  join(root, 'scripts', 'prepublish-check.mjs'),
  ...files(join(root, 'packages', 'hypersona')),
  ...files(join(root, 'skills')),
  ...files(join(root, 'src')),
  ...files(join(root, 'test')).filter(path => !path.endsWith('package-name.test.ts')),
]

describe('package name', () => {
  it('is the name in package.json wherever the package names itself', () => {
    const stale = sources.flatMap(path =>
      [...readFileSync(path, 'utf8').matchAll(/@[a-z0-9-]+\/sdk\b/g)]
        .map(match => match[0])
        .filter(name => name !== pkg.name)
        .map(name => `${path.slice(root.length)}: ${name}`),
    )
    expect(stale).toEqual([])
  })
})
