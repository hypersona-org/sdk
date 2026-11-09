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
