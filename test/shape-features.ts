// Source for the typegen tests and for the SHACL feature table in README.md.
// Add a construct here. The test runs it. npm run generate:support rewrites the table.

export const SHAPE_FEATURE_START = '<!-- generated:typegen-shape-features -->'
export const SHAPE_FEATURE_END = '<!-- /generated:typegen-shape-features -->'

export interface FixtureInput {
  schema: Record<string, any>
  context: Record<string, any>
  slug: string
  version: string
  iri: string
}

export interface SupportedFeature {
  feature: string
  detail: string
  shownBy: (source: string, input: FixtureInput) => boolean
  /** Present when the recorded fixture has to be changed before generation. */
  mutate?: (input: FixtureInput) => void
}

export interface RefusedFeature {
  feature: string
  code: string
  detail: string
  mutate: (input: FixtureInput) => void
}

export const supportedFeatures: SupportedFeature[] = [
  {
    feature: 'string',
    detail: 'The recorded Todo fixture emits a required `name: string`.',
    shownBy: (source, input) => input.schema.properties.name?.type === 'string' && source.includes('  name: string'),
  },
  {
    feature: 'date-time string',
    detail: 'The recorded fixture accepts `format: date-time` and the pattern beside it. The emitted type is `string`.',
    shownBy: (source, input) => {
      const created = input.schema.properties.dateCreated
      return created?.format === 'date-time' && typeof created.pattern === 'string' && source.includes('  dateCreated: string')
    },
  },
  {
    feature: 'string enumeration',
    detail: 'A local `$ref` to a string enum becomes a union of short names. The full IRI is not a member of that type.',
    shownBy: (source, input) => input.schema.properties.actionStatus?.$ref === '#/$defs/TodoStatus'
      && source.includes('export type TodoActionStatus = "PotentialActionStatus" | "CompletedActionStatus"')
      && !source.includes('https://schema.org/PotentialActionStatus"\n'),
  },
  {
    feature: 'required property',
    detail: 'A property listed in `required` is emitted without `?`.',
    shownBy: (source, input) => Array.isArray(input.schema.required) && input.schema.required.includes('name') && source.includes('\n  name: string\n'),
  },
  {
    feature: 'optional property (0..1)',
    detail: 'A property absent from `required` is emitted as optional (`endTime?: string`).',
    shownBy: (source, input) => Array.isArray(input.schema.required) && !input.schema.required.includes('endTime') && source.includes('  endTime?: string'),
  },
  {
    feature: 'sensitive annotation',
    detail: '`sensitive: true` is copied onto the interface as `/** @sensitive */` and onto the binding as `sensitive: true`. `sensitive: false` leaves the property unmarked.',
    mutate: (input) => {
      input.schema.properties.name = { type: 'string', sensitive: true }
      input.schema.properties.endTime = { ...input.schema.properties.endTime, sensitive: false }
    },
    shownBy: (source) => source.includes('  /** @sensitive */\n  name: string')
      && source.includes('"iri":"https://schema.org/name","kind":"string","required":true,"sensitive":true')
      && !source.includes('/** @sensitive */\n  endTime')
      && !source.includes('"endTime":{"iri":"https://schema.org/endTime","kind":"dateTime","required":false,"sensitive"'),
  },
  {
    feature: 'boolean',
    detail: 'A property of `type: boolean` is emitted as `boolean`.',
    mutate: (input) => {
      input.schema.properties.starred = { type: 'boolean' }
      input.context['@context'].Todo['@context'].starred = 'https://hypersona.org/ns/todo#starred'
    },
    shownBy: (source) => source.includes('  starred?: boolean')
      && source.includes('"iri":"https://hypersona.org/ns/todo#starred","kind":"boolean","required":false'),
  },
  {
    feature: 'IRI string',
    detail: 'A string with `format: uri`, which ShapeHub emits for a property whose value is an IRI, is emitted as `string`. The context term gives the IRI of the property.',
    mutate: (input) => {
      input.schema.properties.stepOf = { type: 'string', format: 'uri' }
      input.context['@context'].Todo['@context'].stepOf = { '@id': 'https://hypersona.org/ns/todo#stepOf', '@type': '@id' }
    },
    shownBy: (source) => source.includes('  stepOf?: string')
      && source.includes('"iri":"https://hypersona.org/ns/todo#stepOf","kind":"string","required":false'),
  },
  {
    feature: 'minLength on a plain string',
    detail: '`minLength` is copied onto the binding. The client refuses a shorter value before it writes.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', minLength: 1 } },
    shownBy: (source) => source.includes('"iri":"https://schema.org/name","kind":"string","required":true,"minLength":1'),
  },
  {
    feature: 'sensitive annotation on an enumeration',
    detail: '`sensitive: true` on an enumeration property is copied onto the interface and the binding.',
    mutate: (input) => {
      input.schema.properties.actionStatus = { ...input.schema.properties.actionStatus, sensitive: true }
    },
    shownBy: (source) => source.includes('  /** @sensitive */\n  actionStatus: TodoActionStatus')
      && source.includes('"required":true,"sensitive":true,"values"'),
  },
]

export const refusedFeatures: RefusedFeature[] = [
  {
    feature: 'unions',
    code: 'keyword',
    detail: 'A property set to `oneOf` string or integer.',
    mutate: (input) => { input.schema.properties.name = { oneOf: [{ type: 'string' }, { type: 'integer' }] } },
  },
  {
    feature: 'arrays, which have no verified mapping yet',
    code: 'type',
    detail: 'A property of `type: array`. Unbounded cardinality has no verified mapping.',
    mutate: (input) => { input.schema.properties.name = { type: 'array', items: { type: 'string' } } },
  },
  {
    feature: 'nested objects',
    code: 'type',
    detail: 'A property of `type: object`.',
    mutate: (input) => { input.schema.properties.name = { type: 'object' } },
  },
  {
    feature: 'references to something that is not a definition',
    code: 'ref',
    detail: 'A `$ref` that is not a local `#/$defs` enumeration.',
    mutate: (input) => { input.schema.properties.name = { $ref: 'https://example.org/other.json' } },
  },
  {
    feature: 'non-string enumerations',
    code: 'enum',
    detail: 'An enumeration whose members are numbers.',
    mutate: (input) => { input.schema.$defs.TodoStatus.enum = [1, 2] },
  },
  {
    feature: 'enumeration members the context does not define',
    code: 'enum-context',
    detail: 'A string enum member with no IRI in the context.',
    mutate: (input) => { input.schema.$defs.TodoStatus.enum = ['UnknownStatus'] },
  },
  {
    feature: 'more than one context term',
    code: 'multiple-contexts',
    detail: 'A context document with a second top-level term.',
    mutate: (input) => { input.context['@context'].Other = { '@id': 'https://schema.org/Thing' } },
  },
  {
    feature: 'a property the context does not map',
    code: 'context',
    detail: 'A property removed from the shape context.',
    mutate: (input) => { delete input.context['@context'].Todo['@context'].name },
  },
  {
    feature: 'minLength on a date-time',
    code: 'keyword',
    detail: 'A `minLength` on a string with a `format`. It is carried only on a plain string.',
    mutate: (input) => { input.schema.properties.endTime = { ...input.schema.properties.endTime, minLength: 1 } },
  },
  {
    feature: 'minLength that is not a whole number',
    code: 'keyword',
    detail: 'A string property with `minLength: 1.5`.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', minLength: 1.5 } },
  },
  {
    feature: 'maxLength',
    code: 'keyword',
    detail: 'A string property with `maxLength`.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', maxLength: 10 } },
  },
  {
    feature: 'pattern on a plain string',
    code: 'keyword',
    detail: 'A `pattern` on a string that is not a date-time.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', pattern: '^a+$' } },
  },
  {
    feature: 'minimum',
    code: 'keyword',
    detail: 'An integer property with `minimum`.',
    mutate: (input) => { input.schema.properties.name = { type: 'integer', minimum: 0 } },
  },
  {
    feature: 'maximum',
    code: 'keyword',
    detail: 'An integer property with `maximum`.',
    mutate: (input) => { input.schema.properties.name = { type: 'integer', maximum: 9 } },
  },
  {
    feature: 'const',
    code: 'keyword',
    detail: 'A property with `const`.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', const: 'x' } },
  },
  {
    feature: 'multipleOf',
    code: 'keyword',
    detail: 'A number property with `multipleOf`.',
    mutate: (input) => { input.schema.properties.name = { type: 'number', multipleOf: 2 } },
  },
  {
    feature: 'a constraint on the enumeration definition',
    code: 'keyword',
    detail: '`minLength` on the enumeration definition.',
    mutate: (input) => { input.schema.$defs.TodoStatus.minLength = 3 },
  },
  {
    feature: 'a constraint at the schema root',
    code: 'keyword',
    detail: '`additionalProperties` on the schema root.',
    mutate: (input) => { input.schema.additionalProperties = false },
  },
  {
    feature: 'a schema with no title',
    code: 'no-title',
    detail: 'A schema whose `title` was removed.',
    mutate: (input) => { delete input.schema.title },
  },
  {
    feature: 'a sensitive annotation that is not a boolean',
    code: 'keyword',
    detail: '`sensitive` set to a string.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', sensitive: 'yes' } },
  },
  {
    feature: 'a sensitive annotation on the schema root, which is not a property',
    code: 'keyword',
    detail: '`sensitive` on the schema root.',
    mutate: (input) => { input.schema.sensitive = true },
  },
  {
    feature: 'a sensitive annotation on an enumeration definition',
    code: 'keyword',
    detail: '`sensitive` on the enumeration definition.',
    mutate: (input) => { input.schema.$defs.TodoStatus.sensitive = true },
  },
]

function cell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

/** Markdown table of the constructs the typegen tests accept or refuse. */
export function renderShapeFeatureTable(): string {
  const lines = [
    '| Feature | Support | Code | What the test shows |',
    '| --- | --- | --- | --- |',
  ]
  for (const feature of supportedFeatures) {
    lines.push(`| ${cell(feature.feature)} | supported |  | ${cell(feature.detail)} |`)
  }
  for (const feature of refusedFeatures) {
    lines.push(`| ${cell(feature.feature)} | refused | \`${feature.code}\` | ${cell(feature.detail)} |`)
  }
  return lines.join('\n')
}

export function withShapeFeatureTable(readme: string, table = renderShapeFeatureTable()): string {
  const start = readme.indexOf(SHAPE_FEATURE_START)
  const end = readme.indexOf(SHAPE_FEATURE_END)
  if (start < 0 || end < start) {
    throw new Error(`README is missing the ${SHAPE_FEATURE_START} markers`)
  }
  return `${readme.slice(0, start + SHAPE_FEATURE_START.length)}\n${table}\n${readme.slice(end)}`
}
