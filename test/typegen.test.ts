import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generateShapeModule } from '../src/typegen.js'
import { UnsupportedShapeError } from '../src/shape.js'
import { refusedFeatures, supportedFeatures, withShapeFeatureTable, type FixtureInput } from './shape-features.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/todo-1.0.0/${name}`, import.meta.url), 'utf8')) as Record<string, any>
const scheme = () => JSON.parse(readFileSync(new URL('../fixtures/todo-1.0.0/status-1.0.0.jsonld', import.meta.url), 'utf8')) as Record<string, any>
const input = (): FixtureInput & { concepts: Record<string, any> } => ({
  schema: fixture('Todo.schema.json'),
  context: fixture('Todo.context.jsonld'),
  slug: 'todo',
  version: '1.0.0',
  iri: 'https://hypersona.org/shapehub/todo/1.0.0#Todo',
  concepts: scheme(),
})

describe('typegen on the recorded todo 1.0.0 fixture', () => {
  it('matches the module the tests use', () => {
    const checkedIn = readFileSync(new URL('./generated/todo-1.0.0.ts', import.meta.url), 'utf8')
    const { concepts: _concepts, ...bare } = input()
    expect(generateShapeModule({ ...bare, bindingModule: '../../src/shape.js' })).toBe(checkedIn)
  })

  it.each(supportedFeatures)('$feature', (feature) => {
    const fixtureInput = input()
    feature.mutate?.(fixtureInput)
    expect(feature.shownBy(generateShapeModule(fixtureInput), fixtureInput)).toBe(true)
  })

  it('binds a format date string as the date kind, so it is written as xsd:date', () => {
    const i = input()
    i.schema.properties.endTime.format = 'date'
    delete i.schema.properties.endTime.pattern
    expect(generateShapeModule(i)).toContain('endTime: {"iri":"https://schema.org/endTime","kind":"date","required":false}')
  })

  it.each(['xsd:date', 'http://www.w3.org/2001/XMLSchema#date'])('binds a plain string the context types as %s as the date kind', (type) => {
    // ShapeHub's schema of journal@1.0.0#EntryDetails says only { type: 'string' } for its day.
    const i = input()
    i.schema.properties.endTime = { type: 'string' }
    i.context['@context'].Todo['@context'].endTime = { '@id': 'https://schema.org/endTime', '@type': type }
    expect(generateShapeModule(i)).toContain('endTime: {"iri":"https://schema.org/endTime","kind":"date","required":false}')
  })

  it('leaves a plain string the context types as something else as text', () => {
    const i = input()
    i.schema.properties.endTime = { type: 'string' }
    i.context['@context'].Todo['@context'].endTime = { '@id': 'https://schema.org/endTime', '@type': 'xsd:duration' }
    expect(generateShapeModule(i)).toContain('endTime: {"iri":"https://schema.org/endTime","kind":"string","required":false}')
  })

  it('puts scheme labels and definitions in a comment and leaves the binding alone', () => {
    const withScheme = generateShapeModule(input())
    const { concepts: _concepts, ...bare } = input()
    const withoutScheme = generateShapeModule(bare)
    expect(withScheme).toContain('Todo status (https://hypersona.org/shapehub/todo/status/1.0.0).')
    expect(withScheme).toContain('The shape enumeration remains the closed list.')
    expect(withScheme).toContain('- `PotentialActionStatus` — Potential. A description of an action that is regarded as being in a potential state.')
    expect(withScheme).toContain('- `CompletedActionStatus` — Completed. An action that has already taken place.')
    expect(withScheme.slice(withScheme.indexOf('export interface'))).toBe(withoutScheme.slice(withoutScheme.indexOf('export interface')))
    expect(withoutScheme).not.toContain('editor')
    expect(withoutScheme).not.toContain('Potential. A description')
  })

  it('reads labels from the other shapes a concept scheme document can take', () => {
    const label = 'http://www.w3.org/2004/02/skos/core#prefLabel'
    const definition = 'http://www.w3.org/2004/02/skos/core#definition'
    const source = generateShapeModule({
      ...input(),
      concepts: [
        { '@id': 12 },
        null,
        {
          '@id': 'https://example.org/scheme',
          '@type': 'http://www.w3.org/2004/02/skos/core#ConceptScheme',
          [label]: [{ '@value': 'Status' }],
          [definition]: [{ '@value': 'Labels.', '@language': 'en-GB' }],
        },
        {
          '@id': 'https://example.org/half',
          [label]: [{ '@value': 'Moitie', '@language': 'fr' }],
        },
        {
          '@id': 'https://schema.org/PotentialActionStatus',
          '@type': 'http://www.w3.org/2004/02/skos/core#Concept',
          [label]: [null, { '@value': 2 }, 'Potential'],
          [definition]: 'A description.\nStill one hint.',
        },
        {
          '@id': 'https://schema.org/CompletedActionStatus',
          '@type': 5,
          [label]: [{ '@value': 'Fait', '@language': 'fr' }, { '@value': 'Completed', '@language': 'en' }],
          [definition]: [{ '@value': 'Done.' }],
        },
      ],
    })
    expect(source).toContain('Status (https://example.org/scheme).')
    expect(source).toContain('Labels.')
    expect(source).toContain('- `PotentialActionStatus` — Potential. A description. Still one hint.')
    expect(source).toContain('- `CompletedActionStatus` — Completed. Done.')
    expect(source).not.toContain('Moitie')
    expect(source).not.toContain('Fait')
  })

  it('still hints when the scheme does not name itself', () => {
    const source = generateShapeModule({
      ...input(),
      concepts: {
        '@graph': [{
          '@id': 'https://schema.org/PotentialActionStatus',
          '@type': ['http://www.w3.org/2004/02/skos/core#Concept'],
          'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Potential', '@language': 'en' }],
          'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Open.', '@language': 'en' }],
        }],
      },
    })
    expect(source).toContain(' * Concept scheme.')
    expect(source).not.toContain('Concept scheme (')
    expect(source).toContain('- `PotentialActionStatus` — Potential. Open.')
    expect(source).not.toContain('CompletedActionStatus` —')
  })

  it('keeps a scheme that has a definition and no preferred label', () => {
    const source = generateShapeModule({
      ...input(),
      concepts: {
        '@graph': [
          {
            '@id': 'https://example.org/scheme',
            '@type': ['http://www.w3.org/2004/02/skos/core#ConceptScheme'],
            'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Just a definition.', '@language': 'en' }],
          },
          {
            '@id': 'https://schema.org/PotentialActionStatus',
            '@type': ['http://www.w3.org/2004/02/skos/core#Concept'],
            'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Potential', '@language': 'en' }],
            'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Open.', '@language': 'en' }],
          },
        ],
      },
    })
    expect(source).toContain('Concept scheme (https://example.org/scheme).')
    expect(source).toContain('Just a definition.')
  })

  it('keeps a scheme that has a label and no definition', () => {
    const source = generateShapeModule({
      ...input(),
      concepts: {
        '@graph': [
          {
            '@id': 'https://example.org/scheme',
            '@type': 'http://www.w3.org/2004/02/skos/core#ConceptScheme',
            'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Named', '@language': 'en' }],
          },
          {
            '@id': 'https://schema.org/PotentialActionStatus',
            'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Potential', '@language': 'en' }],
            'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Open.', '@language': 'en' }],
          },
        ],
      },
    })
    expect(source).toContain('Named (https://example.org/scheme).')
    expect(source).toContain('- `PotentialActionStatus` — Potential. Open.')
    expect(source).not.toContain('Just a definition')
  })

  it('keeps a label that holds the end of a comment inside the comment', () => {
    const closing = '*/ export const injected = 1 /*'
    const source = generateShapeModule({
      ...input(),
      concepts: {
        '@graph': [
          {
            '@id': `https://example.test/scheme${closing}`,
            '@type': ['http://www.w3.org/2004/02/skos/core#ConceptScheme'],
            'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': `Scheme ${closing}`, '@language': 'en' }],
            'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': `About ${closing}`, '@language': 'en' }],
          },
          {
            '@id': 'https://schema.org/PotentialActionStatus',
            '@type': ['http://www.w3.org/2004/02/skos/core#Concept'],
            'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': `Potential ${closing}`, '@language': 'en' }],
            'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': `Open ${closing}`, '@language': 'en' }],
          },
        ],
      },
    })
    expect(source).toContain(String.raw`Potential *\/ export const injected = 1 /*`)
    // Outside comments the text never appears: with every comment taken out, nothing of it is left.
    expect(source.replace(/\/\*[^]*?\*\//g, '')).not.toContain('injected')
  })

  it('adds no hint when no concept matches the enumeration', () => {
    const unlabeled = generateShapeModule({
      ...input(),
      concepts: {
        '@id': 'https://example.org/scheme',
        '@type': 'http://www.w3.org/2004/02/skos/core#ConceptScheme',
        'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Other', '@language': 'en' }],
        'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Not a status.', '@language': 'en' }],
      },
    })
    const ignored = generateShapeModule({ ...input(), concepts: { '@graph': 'nope' } })
    const nested = generateShapeModule({
      ...input(),
      concepts: {
        '@id': 'https://example.org/scheme',
        '@type': 'http://www.w3.org/2004/02/skos/core#ConceptScheme',
        'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Other', '@language': 'en' }],
        'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Not a status.', '@language': 'en' }],
        '@graph': {
          '@id': 'https://schema.org/PotentialActionStatus',
          'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Potential', '@language': 'en' }],
          'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'Open.', '@language': 'en' }],
        },
      },
    })
    expect(unlabeled).not.toContain('/**')
    expect(ignored).not.toContain('/**')
    expect(nested).not.toContain('/**')
    expect(() => generateShapeModule({ ...input(), concepts: 'todo' })).toThrow('Concept scheme must be a JSON-LD object or array')
  })

  it('does not add a concept that the shape enumeration omits', () => {
    const concepts = scheme()
    concepts['@graph'].push({
      '@id': 'https://schema.org/ActiveActionStatus',
      '@type': ['http://www.w3.org/2004/02/skos/core#Concept'],
      'http://www.w3.org/2004/02/skos/core#prefLabel': [{ '@value': 'Active', '@language': 'en' }],
      'http://www.w3.org/2004/02/skos/core#definition': [{ '@value': 'An in-progress action.', '@language': 'en' }],
    })
    const source = generateShapeModule({ ...input(), concepts })
    expect(source).not.toContain('ActiveActionStatus')
    expect(source).toContain('export type TodoActionStatus = "PotentialActionStatus" | "CompletedActionStatus"')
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

  it('a nested node whose context term maps to no class', () => {
    const fixtureInput = input()
    supportedFeatures.find(feature => feature.feature === 'nested node')!.mutate!(fixtureInput)
    delete fixtureInput.context['@context'].Step['@id']
    expect(() => generateShapeModule(fixtureInput)).toThrow(/the context term for the nested node Step maps to no class IRI/)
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

  it('quotes a property name that is not an identifier, so a stranger\'s package cannot write code (THU-844)', async () => {
    const i = input()
    const odd = 'meal-plan.v2"]: 1; globalThis.pwned = 1; //'
    i.schema.properties[odd] = { type: 'string' }
    const scoped = i.context['@context'].Todo['@context']
    scoped[odd] = { '@id': 'https://example.org/vocab#mealPlan' }
    const source = generateShapeModule(i)
    expect(source).toContain(`  ${JSON.stringify(odd)}?: string`)
    const ts = await import('typescript')
    const diagnostics = ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext } }).diagnostics ?? []
    expect(diagnostics).toEqual([])
    expect(source).not.toMatch(/^\s*globalThis\.pwned/m)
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

// The developer docs (hypersona-org/developer-docs) copy this table from SHAPE-FEATURES.md in the installed package.
describe('shape feature table in SHAPE-FEATURES.md', () => {
  it('matches the typegen feature list', () => {
    const pageUrl = new URL('../SHAPE-FEATURES.md', import.meta.url)
    const page = readFileSync(pageUrl, 'utf8')
    const next = withShapeFeatureTable(page)
    if (process.env.GENERATE_SUPPORT === '1' && next !== page) {
      writeFileSync(pageUrl, next)
    }
    expect(readFileSync(pageUrl, 'utf8')).toBe(next)
  })
})
