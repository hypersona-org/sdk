# @hypersona/sdk (slice T1)

A minimal TypeScript SDK core for Hypersona. It works from plain JavaScript (built ESM plus `.d.ts`). The package name is provisional, the package is `private`, and nothing is published.

## What T1 contains

- `createClient({ base, persona, fetch? })` with `client.shape(binding, { container?, validate? })`, returning a typed collection: `list`, `read`, `create`, `update`, `remove`, `metadata`.
- `Lws`: the LWS verbs extracted from the Todo demo (`src/lws.ts`). The demo now re-exports this file, so there is one copy.
- `hypersona-typegen` (`src/typegen.ts`, `src/cli.ts`): derives a TypeScript interface and a runtime `ShapeBinding` from a ShapeHub JSON Schema plus JSON-LD context. `src/generated/todo.ts` is the checked-in output for `todo` 1.0.0, and CI fails if regenerating it changes the file.
- `@hypersona/sdk/validate`: optional ajv pre-check built from the shape's JSON Schema.

```js
import { createClient } from '@hypersona/sdk'
import { todoShape } from '@hypersona/sdk/todo'

const todos = await createClient({ base, persona }).shape(todoShape)
const created = await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
const [first] = await todos.list()
console.log(first.data, first.raw.text) // typed data and the stored document, unchanged
```

## What this does not give you

- **Types are not validity.** A generated type describes JSON shape only. It does not guarantee that a document is valid RDF or satisfies the SHACL shape. The server decides and may answer `422`; the problem, including its `violations`, is kept on `LwsError.problem`. The optional `/validate` pre-check follows the JSON Schema, which differs from the SHACL validator in documented edge cases, so passing it proves nothing either.
- **Shapes are not authorization.** Knowing a shape, or binding to it, grants no access. Reads and writes are allowed or refused by the server. T1 sends no `Authorization` header of its own.
- **No OAuth, no PKCE, no tokens, no consent.** T2 adds those. Nothing in T1 completes or simulates a login.
- **Fixtures are not a server.** `fixtures/` and `test/fake-hypersona.ts` are labelled fixtures (see `fixtures/README.md`). Passing tests are not evidence about authorization or about a deployed server.
- Values are returned as stored. Native coercion applies: a numeric property written as `"007"` may read back as `7`.

## Supported and refused shape constructs

Supported: `string`, `date-time` strings, `boolean`, `integer`, `number`, string enumerations (exposed as a union of short names, with the full IRI kept in the binding), required and optional (`0..1`) properties. Enumerations whose members are absent from the context fail.

`list()` skips only members that hold no node of the shape's class. A member of that class that is invalid (missing required value, status outside the enumeration) makes `list()` reject with a `ShapeMismatchError` (`code`), exactly as `read()` does; stored data is never silently dropped.

**Constraints are never silently lost.** Only `type`, `format`, `enum`, `$ref` to a local enumeration and, next to `format: date-time`, the `pattern` ShapeHub emits for that datatype are carried. Any other keyword (`minLength`, `maxLength`, `minimum`, `maximum`, `multipleOf`, `const`, `pattern` on a plain string, `additionalProperties`, ...) makes generation fail with `UnsupportedShapeError` `code: 'keyword'`. The date-time pattern itself is not enforced by the types; use the optional `/validate` pre-check or the server.

Refused with a named `UnsupportedShapeError` (`code` and `path`): `oneOf`/`anyOf`/`allOf`/`not`/conditionals, arrays and nested objects (unbounded cardinality has no verified mapping from a real artifact yet), `$ref` to anything other than a local enumeration definition, non-string enums, more than one context term, properties the context does not map, and schemas with no title. `hsd:nodeShape` and `hsd:extends` surface as these errors because they produce such schemas; this is not verified against a generated example.

## Commands

```bash
npm ci
npm test            # typecheck, build, vitest, plain-JS import test
npm run generate    # rewrite src/generated/todo.ts from the fixtures
```

Known duplication: `src/rdf.ts` and `test/fake-hypersona.ts` are copies of the demo's files. Moving the demo onto them is follow-up work.
