import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runShapes } from '../src/shapes-cli.js'

// Lints the agent skill that ships in the package, so that a coding agent reading it gets valid instructions.
const skill = readFileSync(new URL('../skills/hypersona/SKILL.md', import.meta.url), 'utf8')
const [, frontmatter = '', body = ''] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill) ?? []
const field = (name: string) => new RegExp(`^${name}: (.+)$`, 'm').exec(frontmatter)?.[1] ?? ''
const headings = [...body.matchAll(/^## (.+)$/gm)].map(match => match[1] ?? '')
const anchor = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')

describe('skills/hypersona/SKILL.md', () => {
  it('has the frontmatter the Agent Skills format asks for', () => {
    expect(frontmatter).not.toBe('')
    expect(field('name')).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    expect(field('name').length).toBeLessThanOrEqual(64)
    expect(field('description').length).toBeGreaterThan(0)
    expect(field('description').length).toBeLessThanOrEqual(1024)
    expect(field('description')).not.toMatch(/[<>]/)
  })

  it('tells the agent to pick a shape before anything else', () => {
    const numbered = headings.filter(heading => /^\d+\. /.test(heading))
    expect(numbered[0]).toMatch(/^1\. Pick a shape/)
    expect(numbered.map(heading => Number.parseInt(heading, 10))).toEqual(numbered.map((_, index) => index + 1))
  })

  it('links only to sections that exist', () => {
    const anchors = new Set(headings.map(anchor))
    for (const [, target] of body.matchAll(/\]\(#([^)]+)\)/g)) {
      expect(anchors, `#${target}`).toContain(target)
    }
  })

  it('names only examples that ship beside it', () => {
    const named = [...new Set([...body.matchAll(/`examples\/([^`]+)`/g)].map(match => match[1] ?? ''))]
    expect(named).toEqual(expect.arrayContaining(['connect.html', 'todos.mjs']))
    for (const name of named) {
      expect(existsSync(new URL(`../skills/hypersona/examples/${name}`, import.meta.url)), name).toBe(true)
      expect(body, name).toContain(`https://developer.hypersona.org/skill/examples/${name}`)
    }
  })

  it('finishes the connection inside a function, since default bundler builds refuse top-level await', () => {
    const complete = body.split('\n').filter(line => line.includes('await session.complete('))
    expect(complete.length).toBeGreaterThan(0)
    for (const line of complete) expect(line).toMatch(/^\s+await/)
  })

  it('runs the hypersona command only where the SDK is installed or named', () => {
    for (const [line] of body.matchAll(/^.*npx hypersona search.*$/gm)) {
      expect(line).toMatch(/npm install @hypersona-org\/sdk|npx -p @hypersona-org\/sdk/)
    }
  })

  it('names steps by the numbers they have', () => {
    expect(body).toContain('in `access.datatypes` (step 5)')
    expect(headings).toContain('5. Connect')
    expect(body).toContain('`client.shape(...)` (step 6)')
    expect(headings).toContain('6. Read and write a shape')
  })

  it('has a to-do manifest whose pull writes the todo 1.5.0 binding', async () => {
    const manifest = /```json\n(\s*\{[^`]*"todo": \{ "package": "https:\/\/shapehub\.org\/hypersona\/todo", "version": "\^1\.5\.0" \}[^`]*\})\n\s*```/.exec(body)?.[1]
    expect(manifest).toBeDefined()
    expect(body).toContain('npx hypersona add todo Todo')
    const dir = mkdtempSync(join(tmpdir(), 'skill-'))
    writeFileSync(join(dir, 'hypersona.json'), manifest ?? '')
    // What `hypersona add` pins: the newest 1.x when the skill was written.
    writeFileSync(join(dir, 'hypersona.lock.json'), JSON.stringify({
      lockVersion: 1,
      dependencies: { todo: { package: 'https://shapehub.org/hypersona/todo', version: '^1.5.0', resolved: 'https://shapehub.org/hypersona/todo@1.5.0' } },
    }))
    const fixture = (name: string) => readFileSync(new URL(`../fixtures/todo-1.5.0/${name}`, import.meta.url), 'utf8')
    const urls: string[] = []
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      urls.push(url)
      const name = /\/shapes\/todo\/1\.5\.0\/(Todo\.(schema\.json|context\.jsonld))$/.exec(url)?.[1]
      return name ? new Response(fixture(name), { status: 200 }) : new Response('', { status: 404 })
    }) as typeof globalThis.fetch
    const err: string[] = []
    const code = await runShapes(['shapes', 'pull', '--manifest', join(dir, 'hypersona.json')], { fetch, env: {}, out: () => {}, err: line => err.push(line) })
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(urls).toHaveLength(2)
    const generated = readFileSync(join(dir, 'src/kinds/Todo.ts'), 'utf8')
    expect(generated).toContain("import type { ShapeBinding } from '@hypersona-org/sdk'")
    expect(generated).toContain('iri: "https://shapehub.org/hypersona/todo@1.5.0#Todo"')
    expect(generated).toContain('starred?: boolean')
    expect(generated).toContain('export const todoShape')
  })
})
