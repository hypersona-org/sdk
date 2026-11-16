# @hypersona/sdk (slices T1, T2)

A minimal TypeScript SDK core for Hypersona. It works from plain JavaScript (built ESM plus `.d.ts`). The package name is provisional, the package is `private`, and nothing is published.

## What T1 contains

- `createClient({ base, persona, fetch? })` with `client.shape(binding, { container?, validate? })`, returning a typed collection: `list`, `read`, `create`, `update`, `remove`, `metadata`, and `in(container)` for the same shape in another container (its `list` reads that container only). `client.containers(parent)` and `client.createContainer(parent, title)` list and create titled containers, for an app that keeps one shape in several places. `client.contents(parent)` gives both the titled containers and the other members from one listing, and `collection.search` is the persona's type search service. `list` and `contents` send up to six requests at a time.
- `Lws`: the LWS verbs extracted from the Todo demo (`src/lws.ts`). The demo now re-exports this file, so there is one copy.
- `hypersona shapes init|check|publish` (`src/shapes-cli.ts`): writes a starter shape package, checks one, and publishes one under the developer name of the publish credential in `HYPERSONA_PUBLISH_TOKEN`, against `HYPERSONA_BASE_URL`. See [Publish a shape package](../../docs/engineering/how-to/publish-a-shape-package.md).
- `hypersona-typegen` (`src/typegen.ts`, `src/cli.ts`): derives a TypeScript interface and a runtime `ShapeBinding` from a ShapeHub JSON Schema plus JSON-LD context. An optional concept scheme (`--concepts`) adds `skos:prefLabel` and `skos:definition` as JSDoc on an enumeration. That JSDoc is an editor hint: the union and the `ShapeBinding` stay the enumeration from the schema and context. `src/generated/todo.ts` is the checked-in output for `todo` 1.0.0, and CI fails if regenerating it changes the file.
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
- **Shapes are not authorization.** Knowing a shape, or binding to it, grants no access. Reads and writes are allowed or refused by the server. `shape()` finds or creates a container for that shape. The server allows the create when the grant includes create on the shape, and refuses create on `lws:Container` alone. Without `auth`, the SDK sends no `Authorization` header.
- **No consent, no grants.** The SDK does not decide authorization or model consent; the server does. T2's OAuth client code (below) has only been exercised against a FAKE OP fixture. No test completes a real login or proves a real token, issuer or resource server.
- **Fixtures are not a server.** `fixtures/` and `test/fake-hypersona.ts` are labelled fixtures (see `fixtures/README.md`). Passing tests are not evidence about authorization or about a deployed server.
- Values are returned as stored. Native coercion applies: a numeric property written as `"007"` may read back as `7`.

## OAuth client (slice T2, fixture-tested only)

`OAuthSession`, `discover`, `createAuthorizationMaterial`, `buildAuthorizationRequest`, `exchangeCode`, `parseCallback`, `bearerFetch` (`src/oauth.ts`). Flow: `discover` reads RFC 9728 protected-resource metadata (or the `resource_metadata` URL from a 401, see `resourceMetadataFromChallenge`), then the issuer's `oauth-authorization-server` (falling back to `openid-configuration`) document; `session.start()` returns an authorization request (code + PKCE S256, fresh verifier and `state` each time, `resource` parameter) for the host to navigate to; `session.complete(callbackUrl)` checks `state`, exchanges the code and holds the token in memory; `createClient({ ..., auth: session })` attaches it as `Authorization: Bearer` to requests to `base` only. Without `resource`, the session reads the issuer metadata directly, asks for `openid` with a nonce and sends no `resource`; after `complete`, `session.connection()` gives the persona's identifier (the ID token's `sub`) and its storage, which `findStorage` reads from the `lws#Storage` service of the identifier document. Both must be on the issuer's origin. The ID token's signature is not verified: it comes straight from the token endpoint. Its `nonce` is checked, its `iss` must be the issuer and its `aud` must hold the client id, and `sub` is then read. `connection().name` is the ID token's `name`, the persona's name, when the server gave a short one. It is text to show, not an identifier.

```js
const session = new OAuthSession({ issuer, clientId, redirectUri, resource: `${base}/p/${persona}` })
const { href } = await session.start()            // navigate to href
await session.complete(window.location.href)      // on the redirect back
const todos = await createClient({ base, persona, auth: session }).shape(todoShape)
```

`AuthorizationRequest` and `PkceMaterial` use the field names of `HConnectAuthorizationRequest` and `HConnectPkceMaterial` in the design system's Connect button (design-system PR 79), so the button's `createAuthorizationMaterial` prop can be fed from `createAuthorizationMaterial`. That PR still contains its own local copy of the PKCE and URL logic; until it consumes this SDK there are two implementations of the same few lines.

Hardening: discovery and token requests use `redirect: 'error'` and `credentials: 'omit'` (a redirect fails instead of sending the code and verifier elsewhere) and a `timeoutMs` bound (default 10 s, settable on `OAuthSession`, `discover`, `exchangeCode`). The callback's `state` is compared in constant time and spent once verified. RFC 9207: an `iss` on the callback must equal the issuer, and is required when the metadata advertises `authorization_response_iss_parameter_supported`. Callback and token `error` values are restricted to a safe charset and length, else reported as `server_error`. `AuthorizationRequest.codeVerifier` is secret: hosts must not log it or keep it past the redirect. `exchangeCode` and `OAuthSession` do not require the token and authorization endpoints to share the issuer's origin.

Pass `access: { datatypes, actions, purpose }` to say what the app asks for. `start` then pushes the request (RFC 9126) to the issuer's `pushed_authorization_request_endpoint` with RFC 9396 authorization details of type `https://hypersona.app/ns/rar#persona-data`, and returns an address that holds only `client_id` and `request_uri`. The endpoint must be on the issuer's origin. Fixture-tested only, like the rest.

A browser app that redirects in the same tab passes `store: sessionStorage`: `start` keeps the PKCE material there, a session made on the page that comes back completes it, and the token is kept there afterwards so a reload stays connected. Each issuer, client and resource has its own record. Anything that can read the store can use the connection, so the default stays memory only.

Limits: no refresh tokens, no token persistence without a `store` (memory only; closing the page disconnects), no dynamic client registration, no automatic retry after a 401, no consent or grant handling. A caller-supplied `Authorization` header is always removed by `bearerFetch`, so another party's (for example Google's) token is never forwarded, and no credential goes to other origins. Errors carry the server's OAuth `error` code (`OAuthError.code`, for example `invalid_grant`) and never the code, verifier, state or token. `test/fake-op.ts` is a labelled fake: it signs in nobody, shows no consent and issues no real token.

## Supported and refused SHACL features

Typegen reads the JSON Schema and JSON-LD context ShapeHub emits for a shape. This table is the constructs the typegen tests accept or refuse. It is rendered from `test/shape-features.ts`, which `test/typegen.test.ts` runs. `npm run generate:support` rewrites the table. The test fails when this copy drifts.

<!-- generated:typegen-shape-features -->
| Feature | Support | Code | What the test shows |
| --- | --- | --- | --- |
| string | supported |  | The recorded Todo fixture emits a required `name: string`. |
| date-time string | supported |  | The recorded fixture accepts `format: date-time` and the pattern beside it. The emitted type is `string`. |
| string enumeration | supported |  | A local `$ref` to a string enum becomes a union of short names. The full IRI is not a member of that type. |
| required property | supported |  | A property listed in `required` is emitted without `?`. |
| optional property (0..1) | supported |  | A property absent from `required` is emitted as optional (`endTime?: string`). |
| sensitive annotation | supported |  | `sensitive: true` is copied onto the interface as `/** @sensitive */` and onto the binding as `sensitive: true`. `sensitive: false` leaves the property unmarked. |
| boolean | supported |  | A property of `type: boolean` is emitted as `boolean`. |
| IRI string | supported |  | A string with `format: uri`, which ShapeHub emits for a property whose value is an IRI, is emitted as `string`. The context term gives the IRI of the property. |
| minLength on a plain string | supported |  | `minLength` is copied onto the binding. The client refuses a shorter value before it writes. |
| sensitive annotation on an enumeration | supported |  | `sensitive: true` on an enumeration property is copied onto the interface and the binding. |
| unions | refused | `keyword` | A property set to `oneOf` string or integer. |
| arrays, which have no verified mapping yet | refused | `type` | A property of `type: array`. Unbounded cardinality has no verified mapping. |
| nested objects | refused | `type` | A property of `type: object`. |
| references to something that is not a definition | refused | `ref` | A `$ref` that is not a local `#/$defs` enumeration. |
| non-string enumerations | refused | `enum` | An enumeration whose members are numbers. |
| enumeration members the context does not define | refused | `enum-context` | A string enum member with no IRI in the context. |
| more than one context term | refused | `multiple-contexts` | A context document with a second top-level term. |
| a property the context does not map | refused | `context` | A property removed from the shape context. |
| minLength on a date-time | refused | `keyword` | A `minLength` on a string with a `format`. It is carried only on a plain string. |
| minLength that is not a whole number | refused | `keyword` | A string property with `minLength: 1.5`. |
| maxLength | refused | `keyword` | A string property with `maxLength`. |
| pattern on a plain string | refused | `keyword` | A `pattern` on a string that is not a date-time. |
| minimum | refused | `keyword` | An integer property with `minimum`. |
| maximum | refused | `keyword` | An integer property with `maximum`. |
| const | refused | `keyword` | A property with `const`. |
| multipleOf | refused | `keyword` | A number property with `multipleOf`. |
| a constraint on the enumeration definition | refused | `keyword` | `minLength` on the enumeration definition. |
| a constraint at the schema root | refused | `keyword` | `additionalProperties` on the schema root. |
| a schema with no title | refused | `no-title` | A schema whose `title` was removed. |
| a sensitive annotation that is not a boolean | refused | `keyword` | `sensitive` set to a string. |
| a sensitive annotation on the schema root, which is not a property | refused | `keyword` | `sensitive` on the schema root. |
| a sensitive annotation on an enumeration definition | refused | `keyword` | `sensitive` on the enumeration definition. |
<!-- /generated:typegen-shape-features -->

**Constraints are never silently lost.** Generation carries `type`, `format`, `enum`, a `$ref` to a local enumeration, `pattern` only beside `format: date-time`, `minLength` on a plain string, a boolean `sensitive` annotation, and the property hints `sh:name`, `sh:description`, and `sh:order`. Any other keyword fails with `UnsupportedShapeError` (`code: 'keyword'`). The date-time pattern is not enforced by the type; use the optional `/validate` pre-check or the server. A `minLength` is copied onto the binding, and `create` and `update` refuse a shorter value with a `ClientViolationError` before anything is sent. `integer` and `number` are carried in `src/typegen.ts` and stay out of the table until a typegen test records them. `anyOf`, `allOf`, `not`, and conditionals fail as other keywords; the tests record `oneOf`.

`sensitive` on a property is an annotation, not a constraint. `true` is copied onto the generated interface as `/** @sensitive */` and onto the binding as `sensitive: true`. `false`, or no keyword, leaves the property unmarked. Any other value fails generation. The published `todo` 1.0.0 fixture has no sensitive properties, so its checked-in module is unchanged. The mark does not remove the property from reads, writes, or listings, and it is not a grant. Shape-based grant filtering stays unimplemented.

`list()` skips only members that hold no node of the shape's class. A member of that class that is invalid (missing required value, status outside the enumeration) makes `list()` reject with a `ShapeMismatchError` (`code`), exactly as `read()` does; stored data is never silently dropped.

`sh:name` and `sh:description` on a property are emitted as a doc comment. `sh:order` (a finite number) orders the fields: a lower value comes first, and a property without `sh:order` stays after the ordered ones, in its previous order. Without those keys the field list is the schema's property order and the field has no doc comment.

`hsd:nodeShape` and `hsd:extends` surface as these errors because they produce such schemas; this is not verified against a generated example.

## Commands

```bash
npm ci
npm test            # typecheck, build, vitest, plain-JS import test
npm run generate    # rewrite src/generated/todo.ts from the fixtures and the Todo status concept scheme
npm run generate:support  # rewrite the SHACL feature table in this README from the typegen tests
```

Known duplication: `src/rdf.ts` and `test/fake-hypersona.ts` are copies of the demo's files. Moving the demo onto them is follow-up work.
