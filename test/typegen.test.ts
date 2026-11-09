import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generateShapeModule } from '../src/typegen.js'
import { UnsupportedShapeError } from '../src/shape.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/todo-1.0.0/${name}`, import.meta.url), 'utf8')) as Record<string, any>
const input = () => ({ schema: fixture('Todo.schema.json'), context: fixture('Todo.context.jsonld'), slug: 'todo', version: '1.0.0', iri: 'https://hypersona.org/shapehub/todo/1.0.0#Todo' })

describe('typegen on the recorded todo 1.0.0 fixture', () => {
  it('matches the checked-in generated module', () => {
    const checkedIn = readFileSync(new URL('../src/generated/todo.ts', import.meta.url), 'utf8')
    expect(generateShapeModule(input())).toBe(checkedIn)
  })

  it('emits a two-value status union and an optional endTime', () => {
    const source = generateShapeModule(input())
    expect(source).toContain('export type TodoActionStatus = "PotentialActionStatus" | "CompletedActionStatus"')
    expect(source).toContain('  endTime?: string')
    expect(source).toContain('  name: string')
    expect(source).not.toContain('https://schema.org/PotentialActionStatus"\n')
  })
})

describe('typegen refuses what it cannot map', () => {
  const refused = (change: (i: ReturnType<typeof input>) => void, code: string) => {
    const i = input()
    change(i)
    try {
      generateShapeModule(i)
      expect.unreachable('expected an UnsupportedShapeError')
    }
    catch (error) {
      expect(error).toBeInstanceOf(UnsupportedShapeError)
      expect((error as UnsupportedShapeError).code).toBe(code)
    }
  }

  it('unions', () => refused(i => { i.schema.properties.name = { oneOf: [{ type: 'string' }, { type: 'integer' }] } }, 'keyword'))
  it('arrays, which have no verified mapping yet', () => refused(i => { i.schema.properties.name = { type: 'array', items: { type: 'string' } } }, 'type'))
  it('nested objects', () => refused(i => { i.schema.properties.name = { type: 'object' } }, 'type'))
  it('references to something that is not a definition', () => refused(i => { i.schema.properties.name = { $ref: 'https://example.org/other.json' } }, 'ref'))
  it('non-string enumerations', () => refused(i => { i.schema.$defs.TodoStatus.enum = [1, 2] }, 'enum'))
  it('enumeration members the context does not define', () => refused(i => { i.schema.$defs.TodoStatus.enum = ['UnknownStatus'] }, 'enum-context'))
  it('more than one context term', () => refused(i => { i.context['@context'].Other = { '@id': 'https://schema.org/Thing' } }, 'multiple-contexts'))
  it('a property the context does not map', () => refused(i => { delete i.context['@context'].Todo['@context'].name }, 'context'))
  it.each([
    ['minLength', { type: 'string', minLength: 1 }],
    ['maxLength', { type: 'string', maxLength: 10 }],
    ['pattern on a plain string', { type: 'string', pattern: '^a+$' }],
    ['minimum', { type: 'integer', minimum: 0 }],
    ['maximum', { type: 'integer', maximum: 9 }],
    ['const', { type: 'string', const: 'x' }],
    ['multipleOf', { type: 'number', multipleOf: 2 }],
  ])('a dropped constraint: %s', (_label, property) => refused(i => { i.schema.properties.name = property }, 'keyword'))
  it('a constraint on the enumeration definition', () => refused(i => { i.schema.$defs.TodoStatus.minLength = 3 }, 'keyword'))
  it('a constraint at the schema root', () => refused(i => { i.schema.additionalProperties = false }, 'keyword'))
  it('a schema with no title', () => refused(i => { delete i.schema.title }, 'no-title'))
})
