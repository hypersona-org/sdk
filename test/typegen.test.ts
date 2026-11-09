import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generateShapeModule } from '../src/typegen.js'
import { UnsupportedShapeError } from '../src/shape.js'
import { refusedFeatures, supportedFeatures, withShapeFeatureTable, type FixtureInput } from './shape-features.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/todo-1.0.0/${name}`, import.meta.url), 'utf8')) as Record<string, any>
const input = (): FixtureInput => ({ schema: fixture('Todo.schema.json'), context: fixture('Todo.context.jsonld'), slug: 'todo', version: '1.0.0', iri: 'https://hypersona.org/shapehub/todo/1.0.0#Todo' })

describe('typegen on the recorded todo 1.0.0 fixture', () => {
  it('matches the checked-in generated module', () => {
    const checkedIn = readFileSync(new URL('../src/generated/todo.ts', import.meta.url), 'utf8')
    expect(generateShapeModule(input())).toBe(checkedIn)
  })

  it.each(supportedFeatures)('$feature', (feature) => {
    const fixtureInput = input()
    feature.mutate?.(fixtureInput)
    expect(feature.shownBy(generateShapeModule(fixtureInput), fixtureInput)).toBe(true)
  })
})

describe('typegen refuses what it cannot map', () => {
  it.each(refusedFeatures)('$feature', (feature) => {
    const fixtureInput = input()
    feature.mutate(fixtureInput)
    try {
      generateShapeModule(fixtureInput)
      expect.unreachable('expected an UnsupportedShapeError')
    }
    catch (error) {
      expect(error).toBeInstanceOf(UnsupportedShapeError)
      expect((error as UnsupportedShapeError).code).toBe(feature.code)
    }
  })
})

describe('typegen carries SHACL property hints', () => {
  it('emits sh:name and sh:description as a doc comment and orders fields by sh:order', () => {
    const i = input()
    i.schema.properties.name['sh:name'] = 'Title'
    i.schema.properties.name['sh:description'] = 'What the to-do is called.'
    i.schema.properties.name['sh:order'] = 2
    i.schema.properties.endTime['sh:order'] = 0
    i.schema.properties.endTime['sh:description'] = 'When it was finished.\nMay be absent.'
    i.schema.properties.actionStatus['sh:description'] = 'do not close */ the comment'

    const source = generateShapeModule(i)
    const body = source.slice(source.indexOf('export interface'), source.indexOf('export const'))

    expect(body).toContain(`  /**\n   * When it was finished.\n   * May be absent.\n   */\n  endTime?: string`)
    expect(body).toContain(`  /**\n   * Title\n   *\n   * What the to-do is called.\n   */\n  name: string`)
    expect(body).toContain('   * do not close *\\/ the comment')
    expect(body.indexOf('endTime?:')).toBeLessThan(body.indexOf('name:'))
    expect(body.indexOf('name:')).toBeLessThan(body.indexOf('actionStatus:'))
    expect(body.indexOf('actionStatus:')).toBeLessThan(body.indexOf('dateCreated:'))
    expect(source.indexOf('endTime: {"iri"')).toBeLessThan(source.indexOf('name: {"iri"'))
  })

  it('keeps equal sh:order values in their previous order and places unordered fields after them', () => {
    const i = input()
    i.schema.properties.actionStatus['sh:order'] = 1
    i.schema.properties.dateCreated['sh:order'] = 1
    const source = generateShapeModule(i)
    const body = source.slice(source.indexOf('export interface'), source.indexOf('export const'))

    expect(body).toContain('actionStatus: TodoActionStatus\n  dateCreated: string\n  name: string\n  endTime?: string')
    expect(body).not.toContain('/**')
  })

  it('a non-numeric sh:order', () => {
    const i = input()
    i.schema.properties.name['sh:order'] = '1'
    try {
      generateShapeModule(i)
      expect.unreachable('expected an UnsupportedShapeError')
    }
    catch (error) {
      expect(error).toBeInstanceOf(UnsupportedShapeError)
      expect((error as UnsupportedShapeError).code).toBe('order')
    }
  })

  it('a blank sh:name', () => {
    const i = input()
    i.schema.properties.name['sh:name'] = '   '
    try {
      generateShapeModule(i)
      expect.unreachable('expected an UnsupportedShapeError')
    }
    catch (error) {
      expect(error).toBeInstanceOf(UnsupportedShapeError)
      expect((error as UnsupportedShapeError).code).toBe('keyword')
    }
  })
})

describe('README SHACL feature table', () => {
  it('matches the typegen feature list', () => {
    const readmeUrl = new URL('../README.md', import.meta.url)
    const readme = readFileSync(readmeUrl, 'utf8')
    const next = withShapeFeatureTable(readme)
    if (process.env.GENERATE_SUPPORT === '1' && next !== readme) {
      writeFileSync(readmeUrl, next)
    }
    expect(readFileSync(readmeUrl, 'utf8')).toBe(next)
  })
})
