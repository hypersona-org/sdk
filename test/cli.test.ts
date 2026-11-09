import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from '../src/cli.js'

const fixtures = (name: string) => new URL(`../fixtures/todo-1.0.0/${name}`, import.meta.url).pathname
const args = (out: string) => ['--schema', fixtures('Todo.schema.json'), '--context', fixtures('Todo.context.jsonld'), '--slug', 'todo', '--version', '1.0.0', '--iri', 'https://hypersona.org/shapehub/todo/1.0.0#Todo', '--out', out]

describe('hypersona-typegen CLI (fixture inputs)', () => {
  it('writes the generated module and exits 0', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'typegen-')), 'todo.ts')
    expect(run(args(out))).toBe(0)
    expect(readFileSync(out, 'utf8')).toBe(readFileSync(new URL('../src/generated/todo.ts', import.meta.url), 'utf8'))
  })

  it('reports usage for an unknown option', () => {
    const messages: string[] = []
    expect(run(['--bogus', 'x'], m => messages.push(m))).toBe(1)
    expect(messages[0]).toContain('Usage')
  })

  it('names the missing options', () => {
    const messages: string[] = []
    expect(run(['--slug', 'todo'], m => messages.push(m))).toBe(1)
    expect(messages[0]).toContain('--schema')
  })

  it('reports an unsupported shape as a failure', () => {
    const messages: string[] = []
    const out = join(mkdtempSync(join(tmpdir(), 'typegen-')), 'x.ts')
    expect(run(args(out).with(1, fixtures('Todo.context.jsonld')), m => messages.push(m))).toBe(1)
    expect(messages[0]).toMatch(/Unsupported|JSON|property|title/)
  })
})
