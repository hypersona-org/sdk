import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from '../src/cli.js'

// Lints the agent skill that ships in the package, so that a coding agent reading it gets valid instructions.
const skill = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8')
const [, frontmatter = '', body = ''] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill) ?? []
const field = (name: string) => new RegExp(`^${name}: (.+)$`, 'm').exec(frontmatter)?.[1] ?? ''
const headings = [...body.matchAll(/^## (.+)$/gm)].map(match => match[1] ?? '')
const anchor = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')

describe('skill/SKILL.md', () => {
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

  it('names steps by the numbers they have', () => {
    expect(body).toContain('in `access.datatypes` (step 5)')
    expect(headings).toContain('5. Connect')
    expect(body).toContain('`client.shape(...)` (step 6)')
    expect(headings).toContain('6. Read and write a shape')
  })

  it('has a to-do example whose typegen command works on the todo 1.2.0 shape', () => {
    const command = /npx hypersona-typegen (--schema Todo[\s\S]*?--out \S+)/.exec(body)?.[1]
    expect(command).toBeDefined()
    const args = (command ?? '').replace(/\\\n\s*/g, ' ').split(/\s+/).map(arg => arg.replace(/^'(.*)'$/, '$1'))
    const out = join(mkdtempSync(join(tmpdir(), 'skill-')), 'todo.ts')
    const fixture = (name: string) => new URL(`../fixtures/todo-1.2.0/${name}`, import.meta.url).pathname
    const local = args.map((arg, index) => {
      if (args[index - 1] === '--schema') return fixture('Todo.schema.json')
      if (args[index - 1] === '--context') return fixture('Todo.context.jsonld')
      if (args[index - 1] === '--out') return out
      return arg
    })
    expect(run(local)).toBe(0)
    const generated = readFileSync(out, 'utf8')
    expect(generated).toContain("import type { ShapeBinding } from '@hypersona-org/sdk'")
    expect(generated).toContain('iri: "https://hypersona.org/shapehub/todo/1.2.0#Todo"')
    expect(generated).toContain('starred?: boolean')
  })
})
