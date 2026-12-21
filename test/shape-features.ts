// Source for the typegen tests and for the shape feature table in docs/src/content/docs/reference/typescript-sdk.md.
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
    detail: 'The `todo` 1.0.0 shape gives a required `name: string`.',
    shownBy: (source, input) => input.schema.properties.name?.type === 'string' && source.includes('  name: string'),
  },
  {
    feature: 'date-time string',
    detail: 'A string with `format: date-time` and the pattern beside it is accepted. The emitted type is `string`.',
    shownBy: (source, input) => {
      const created = input.schema.properties.dateCreated
      return created?.format === 'date-time' && typeof created.pattern === 'string' && source.includes('  dateCreated: string')
    },
  },
  {
    feature: 'date string',
    detail: 'A string with `format: date`, or one without a format whose context term has `@type` `xsd:date`, as ShapeHub serves it. It is written as an `xsd:date`. The emitted type is `string`.',
    mutate: (input) => {
      input.schema.properties.endTime = { type: 'string' }
      input.context['@context'].Todo['@context'].endTime = { '@id': 'https://schema.org/endTime', '@type': 'xsd:date' }
    },
    shownBy: source => source.includes('  endTime?: string') && source.includes('endTime: {"iri":"https://schema.org/endTime","kind":"date"'),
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
    detail: 'A string with `format: uri`, which ShapeHub emits for a property whose value is an IRI, is emitted as `string` of kind `iri`. The context term gives the IRI of the property.',
    mutate: (input) => {
      input.schema.properties.stepOf = { type: 'string', format: 'uri' }
      input.context['@context'].Todo['@context'].stepOf = { '@id': 'https://hypersona.org/ns/todo#stepOf', '@type': '@id' }
    },
    shownBy: (source) => source.includes('  stepOf?: string')
      && source.includes('"iri":"https://hypersona.org/ns/todo#stepOf","kind":"iri","required":false'),
  },
  {
    feature: 'several values',
    detail: 'A property of `type: array`, which ShapeHub emits for a property without `maxCount 1`, is emitted as an array of its items and marked `many`. The values come in no particular order.',
    mutate: (input) => {
      input.schema.properties.tags = { type: 'array', items: { type: 'string' } }
      input.context['@context'].Todo['@context'].tags = { '@id': 'https://schema.org/keywords', '@container': '@set' }
    },
    shownBy: (source) => source.includes('  tags?: string[]')
      && source.includes('"iri":"https://schema.org/keywords","kind":"string","required":false,"many":true'),
  },
  {
    feature: 'nested node',
    detail: '`oneOf` a link or a local node definition, which ShapeHub emits for an `hsd:nodeShape` property, is emitted as an interface of its own and bound as kind `node` with the nested properties. The nested shape\'s context term gives their IRIs.',
    mutate: (input) => {
      input.schema.properties.steps = { type: 'array', items: { oneOf: [{ type: 'string', format: 'uri' }, { $ref: '#/$defs/Step' }] } }
      input.schema.$defs.Step = { title: 'Step', type: 'object', properties: { '@type': { const: 'Step' }, text: { type: 'string' } }, required: ['@type', 'text'] }
      input.context['@context'].Todo['@context'].steps = { '@id': 'https://hypersona.org/ns/todo#step', '@type': '@id', '@container': '@set' }
      input.context['@context'].Step = { '@id': 'https://hypersona.org/ns/todo#Step', '@context': { text: 'https://schema.org/text' } }
    },
    shownBy: (source) => source.includes('export interface Step {\n  text: string\n}')
      && source.includes('  steps?: Step[]')
      && source.includes('"kind":"node","required":false,"many":true,"properties":{"text":{"iri":"https://schema.org/text","kind":"string","required":true}}'),
  },
  {
    feature: 'minLength on a plain string',
    detail: '`minLength` is copied onto the binding. The client refuses a shorter value before it writes.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', minLength: 1 } },
    shownBy: (source) => source.includes('"iri":"https://schema.org/name","kind":"string","required":true,"minLength":1'),
  },
  {
    feature: 'minLength on a plain string with several values',
    detail: 'ShapeHub writes the `minLength` of a property without `maxCount 1` beside `items`. It is the shortest each value may be, so it is copied onto the binding and the client checks every value.',
    mutate: (input) => {
      input.schema.properties.tags = { type: 'array', items: { type: 'string' }, minLength: 1 }
      input.context['@context'].Todo['@context'].tags = { '@id': 'https://schema.org/keywords', '@container': '@set' }
    },
    shownBy: (source) => source.includes('  tags?: string[]')
      && source.includes('"iri":"https://schema.org/keywords","kind":"string","required":false,"minLength":1,"many":true'),
  },
  {
    feature: 'whole number with the bounds of its datatype',
    detail: 'An `integer` with exactly the 64-bit `minimum` and `maximum` ShapeHub emits for `xsd:integer` is emitted as `number` of kind `integer`. Other bounds are refused.',
    mutate: (input) => {
  // eslint-disable-next-line no-loss-of-precision -- the 64-bit limits are the point of this fixture
      input.schema.properties.position = { type: 'integer', minimum: -9223372036854775808, maximum: 9223372036854775807 }
      input.context['@context'].Todo['@context'].position = 'https://schema.org/position'
    },
    shownBy: (source) => source.includes('  position?: number')
      && source.includes('"iri":"https://schema.org/position","kind":"integer","required":false'),
  },
  {
    feature: 'decimal number',
    detail: 'A string with exactly the pattern ShapeHub emits for `xsd:decimal` is emitted as `string` of kind `decimal`: text such as `"12.50"`, so no digit is lost. The client refuses anything else before it writes.',
    mutate: (input) => {
      input.schema.properties.price = { type: 'string', pattern: '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)$' }
      input.context['@context'].Todo['@context'].price = { '@id': 'https://schema.org/price', '@type': 'http://www.w3.org/2001/XMLSchema#decimal' }
    },
    shownBy: (source) => source.includes('  price?: string')
      && source.includes('"iri":"https://schema.org/price","kind":"decimal","required":false'),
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
    feature: 'arrays of arrays',
    code: 'type',
    detail: 'A property of `type: array` whose items are arrays.',
    mutate: (input) => { input.schema.properties.name = { type: 'array', items: { type: 'array', items: { type: 'string' } } } },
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
    feature: 'a second context term that no nested node uses',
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
    detail: 'A `pattern` on a string that is not a date-time, other than the pattern of a decimal.',
    mutate: (input) => { input.schema.properties.name = { type: 'string', pattern: '^a+$' } },
  },
  {
    feature: 'minimum',
    code: 'keyword',
    detail: 'An integer property with `minimum`.',
  // eslint-disable-next-line no-loss-of-precision -- the 64-bit limits are the point of this fixture
    mutate: (input) => { input.schema.properties.name = { type: 'integer', minimum: 0, maximum: 9223372036854775807 } },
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
    feature: 'a title that is not a plain type name',
    code: 'title',
    detail: 'A schema whose `title` is `Todo {}; alert(1); interface X`. A title becomes the name of a TypeScript type.',
    mutate: (input) => { input.schema.title = 'Todo {}; alert(1); interface X' },
  },
  {
    feature: 'an enumeration property whose name is not a plain identifier',
    code: 'property',
    detail: 'The enumeration property renamed to `x = 1; export const injected = 1; type Y`. Its name becomes part of the name of a TypeScript type.',
    mutate: (input) => {
      const key = 'x = 1; export const injected = 1; type Y'
      const rename = (node: any): void => {
        if (typeof node !== 'object' || node === null) {
          return
        }
        for (const value of Object.values(node)) {
          rename(value)
        }
        if (!Array.isArray(node) && 'actionStatus' in node) {
          node[key] = node.actionStatus
          delete node.actionStatus
        }
      }
      rename(input.schema.properties)
      rename(input.context)
    },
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
    throw new Error(`The page is missing the ${SHAPE_FEATURE_START} markers`)
  }
  return `${readme.slice(0, start + SHAPE_FEATURE_START.length)}\n${table}\n${readme.slice(end)}`
}
