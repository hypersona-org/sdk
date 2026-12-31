import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from '../src/cli.js'
import { generateShapeModule } from '../src/typegen.js'

const fixtures = (name: string) => new URL(`../fixtures/todo-1.0.0/${name}`, import.meta.url).pathname
const scheme = new URL('../fixtures/todo-1.0.0/status-1.0.0.jsonld', import.meta.url).pathname
const args = (out: string) => ['--schema', fixtures('Todo.schema.json'), '--context', fixtures('Todo.context.jsonld'), '--slug', 'todo', '--version', '1.0.0', '--iri', 'https://hypersona.org/shapehub/todo/1.0.0#Todo', '--concepts', scheme, '--out', out]

describe('hypersona-typegen CLI (fixture inputs)', () => {
  it('writes the generated module and exits 0', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'typegen-')), 'todo.ts')
    expect(run(args(out))).toBe(0)
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(readFileSync(out, 'utf8')).toBe(generateShapeModule({
      schema: read(fixtures('Todo.schema.json')), context: read(fixtures('Todo.context.jsonld')), slug: 'todo', version: '1.0.0', iri: 'https://hypersona.org/shapehub/todo/1.0.0#Todo', concepts: read(scheme),
    }))
  })

  it('writes the module when no concept scheme is passed', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'typegen-')), 'todo.ts')
    const bare = args(out).flatMap((arg, index, all) => arg === '--concepts' || all[index - 1] === '--concepts' ? [] : [arg])
    expect(run(bare)).toBe(0)
    const written = readFileSync(out, 'utf8')
    expect(written).toContain('export interface Todo')
    expect(written).not.toContain('shapehub/todo/status')
  })

  it('imports the binding type from the module an app names', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'typegen-')), 'todo.ts')
    expect(run([...args(out), '--import', '@hypersona-org/sdk'])).toBe(0)
    expect(readFileSync(out, 'utf8')).toContain("import type { ShapeBinding } from '@hypersona-org/sdk'")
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
