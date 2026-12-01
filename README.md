# @hypersona-org/sdk

Connect an app to a person's [Hypersona](https://developer.hypersona.org/) store, and read and write their typed data. Hypersona keeps the data with the person: your app asks for some kinds of data, the person approves on Hypersona's consent screen, and the server enforces that on every request.

```shell
npm install @hypersona-org/sdk
```

Node 22 or later, or a current browser. ESM with TypeScript types. Licence: Apache-2.0. Changes: [CHANGELOG.md](./CHANGELOG.md). Support: info@thundr.be.

| Import | What it gives you |
| --- | --- |
| `@hypersona-org/sdk` | `createClient` and typed shape collections, `OAuthSession`, `Lws`, `LwsError`. Uses a bundler in the browser (it depends on `jsonld` and `n3`). |
| `@hypersona-org/sdk/oauth` | The OAuth client alone, with no dependencies. |
| `@hypersona-org/sdk/connect` | The `<hypersona-connect>` button element, with no dependencies. |
| `@hypersona-org/sdk/connect-button.css`, `@hypersona-org/sdk/assets/connect-glyph-{brand,surface}.svg` | The same button as plain CSS and SVG. |
| `@hypersona-org/sdk/validate` | An optional JSON Schema pre-check. |
| `@hypersona-org/sdk/todo` | A typed binding for the `todo` 1.0.0 shape. |
| `hypersona-typegen`, `hypersona shapes` (bins) | Generate a binding for another shape; start, check and publish a shape package. |

A coding agent can read [`skill/SKILL.md`](./skill/SKILL.md) in the installed package: it says how to add Hypersona to an app, how to handle each refusal, and how to connect Claude, ChatGPT, VS Code and the other listed agents over MCP. [`skill/examples/`](./skill/examples/) has a plain-HTML Connect page and a Node program.

## Connect with Hypersona

```html
<hypersona-connect></hypersona-connect>
<script type="module">
  import { OAuthSession } from '@hypersona-org/sdk/oauth'
  import '@hypersona-org/sdk/connect'

  const session = new OAuthSession({
    issuer: 'https://hypersona.example',          // the Hypersona service, {base}
    clientId: `${location.origin}/client.json`,  // your client metadata document
    redirectUri: `${location.origin}/`,
    store: sessionStorage,
    access: { datatypes: ['https://hypersona.org/shapehub/todo/1.0.0#Todo'], actions: ['read', 'create'], purpose: 'Keep your to-dos in your persona' },
  })
  if (new URL(location.href).searchParams.has('state')) {
    await session.complete(location.href)
    history.replaceState(null, '', location.pathname)
  }
  document.querySelector('hypersona-connect').session = session
</script>
```

The element looks like `HConnectButton` in the Hypersona design system (load IBM Plex Sans on the page for the same type): the label "Connect with Hypersona", 48 pixels high, the brand purple or, with `variant="surface"`, the dark button for a coloured header. `full-width` fills a narrow column. `disabled` and `loading` are attributes and properties.

On press it fires `hypersona-connect` (cancel it to start the connection yourself). With a `session` it then waits disabled and `aria-busy`, calls `session.start()` and sends the person to Hypersona. If `start` fails it fires `hypersona-connect-error` with `detail.error` and can be pressed again. The button starts a connection only: it decides nothing about access.

For a page without modules, link `assets/connect-button.css` and use the markup in its header comment. `attachConnect(button, { session })` gives a plain `<button>` the same behaviour.

## Read and write a shape

```js
import { createClient } from '@hypersona-org/sdk'
import { todoShape } from '@hypersona-org/sdk/todo'

const todos = await createClient({ base, persona, auth: session }).shape(todoShape)
const created = await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
const [first] = await todos.list()
console.log(first.data, first.raw.text) // typed data and the stored document, unchanged
```

`createClient({ base, persona, auth?, fetch? })` with `client.shape(binding, { container?, validate? })` returns a typed collection: `list`, `read`, `create`, `update`, `remove`, `metadata`, and `in(container)` for the same shape in another container. `client.containers(parent)` and `client.createContainer(parent, title)` list and create titled containers. `client.contents(parent)` gives both the titled containers and the other members from one listing, and `collection.search` is the persona's type search service. `list` and `contents` send up to six requests at a time. The token from `auth` goes as `Authorization: Bearer` to `base` only. Requests never send the browser's cookies (`credentials: 'omit'`).

## Work offline

`@hypersona-org/sdk/sync` keeps a copy of one shape on the device, so an app shows and changes data at once and the SDK stores the writes in the background. It is built on [TanStack DB](https://tanstack.com/db) and its offline transactions, which the app installs next to the SDK (`@tanstack/db` 1.0.0-rc.1.5 and `@tanstack/offline-transactions` 1.2.1).

```js
import { createClient } from '@hypersona-org/sdk'
import { openSync } from '@hypersona-org/sdk/sync'
import { todoShape } from '@hypersona-org/sdk/todo'

const todos = openSync(createClient({ base, persona, auth: session }), todoShape, { container: 'To-dos' })
await todos.ready // the device copy, or else the first read
const row = todos.insert({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
todos.update(row.key, { starred: true }) // shown at once, stored in the background
```

- `todos.rows` is a TanStack DB collection: read it with `useLiveQuery` or any other query. A row has a `key` that stays the same from the moment it is added, and the `resource` address once the server has it.
- Writes wait in an outbox (IndexedDB, else localStorage) while the device is offline or the server is busy, and are retried with backoff. One tab sends them; the others follow. A create carries an `Idempotency-Key`, so a retry after a lost answer never stores a second document. A change carries `If-Match`.
- When someone else changed the same document, the SDK merges per property. When both sides changed the same property, the stored value stays, the row is marked `conflict`, and `conflict(key)` gives this device's values next to the stored ones in the row. `useMine(key)` writes this device's value after all; `onConflict` can decide instead.
- A write the server refuses for good is `failed`, with `failure(key)`: the server's `detail` and `status`, and the row as it was `wanted`. `retry(key)` sends it again; `dismiss(key)` forgets it.
- `batch(() => { ... })` makes the inserts, changes and removes inside it one write, stored in order. A write refused for good stops the ones after it, which go back to what is stored. To move a row to another folder, insert the copy and remove the original in one batch: the original is never deleted while the copy is not stored.
- `status(key)` is `synced`, `saving`, `waiting`, `failed` or `conflict`, and `onStatus` tells the app when one changes.
- Changes made elsewhere arrive as they happen. When the storage offers an LWS event stream, `openSync` subscribes (`EventStreamSubscription`, on the home container, or on the whole storage when the type search finds rows elsewhere), reads what changed a moment after each event, and opens the stream again when it ends. A change to a row it holds is read alone, with `If-None-Match`; anything else reads the home. One sync of the app holds the stream, across all its tabs, elected under its own lock apart from the tab that sends the outbox, because each stream keeps one of the few connections a browser opens to a host. The other syncs and tabs check every `refreshEvery`, and one of them takes the stream over when its holder closes. With `broadcast: false` there is no election, and every sync holds its own stream. The server sends only what the grant may read. The subscription is kept on the device and opened again on the next visit, and `disconnect()` removes it. The server keeps a limited number of subscriptions per app (20 on Hypersona), and every device that opens the app makes one. When it refuses a new one, `openSync` removes the app's subscription that ends first, most likely one a device left behind, and subscribes again; a device whose subscription was removed subscribes anew when its stream ends. `lws.subscriptions(endpoint)` lists the ones the app holds. `live` is true while a stream is open; `live: false` turns this off.
- While no stream is open, the copy is checked every 30 seconds while the page is visible (`refreshEvery`), and when the page comes back into view. A document whose listing did not change is not read again, and one that did is read with `If-None-Match`. `refresh()` reads now.
- When the token is no longer accepted, `onAuthRequired` is called and the writes wait. Connect again and call `retryNow()`. It is not called after `close()` or `disconnect()`: a request sent before then and refused after belongs to the connection that ended, and must not undo a Connect the app has started since.
- `disconnect()` removes the device copy, the outbox and the remembered addresses of this sync only: another persona or shape keeps its pending writes. The device copy holds the person's data, never a token.

### Files of a kind

`openFileSync(client, kind, options)` does the same for files whose body is not RDF, such as Markdown documents. A `FileKind` names the kind's shape IRI, which the file declares with `dcterms:conformsTo`, its media type, and the `details` its metadata may hold, such as a title and the people it mentions.

```js
import { openFileSync } from '@hypersona-org/sdk/sync'

const pages = openFileSync(client, {
  iri: 'https://hypersona.org/shapehub/docs/1.0.0#Document',
  name: 'Document',
  mediaType: 'text/markdown',
  details: {
    title: { iri: 'http://purl.org/dc/terms/title', kind: 'string', required: false },
    mentions: { iri: 'https://schema.org/mentions', kind: 'iri', required: false, many: true },
  },
}, { container: 'Docs', folders: true })
const page = pages.insert({ body: '# Shed\n\nA new roof before March.', title: 'Shed plan' })
pages.update(page.key, { title: 'Shed roof' }) // writes the metadata only
```

- A row's data is `body` plus the details. A new body is written to the file with `If-Match`; new details are written to the file's metadata (its `describedby` resource) as Turtle about the file by its full IRI, never `<>`, and every other statement there is kept. A change writes only the part that changed. The two parts are two writes, each with its own `If-Match`, not one: when the body is stored and the metadata changed elsewhere meanwhile, the sync reads both again and merges per property, so the body change stays and nothing is lost.
- A conflict is merged per property as above, the body counting as one property. A change to the metadata does not change the file's listing stamp, so each file is read with `If-None-Match` on every check.
- A row the type search finds outside the home container and its folders has `elsewhere: true`, for a page another app keeps.
- `fileCollection(client, kind, options)` from `@hypersona-org/sdk` gives the same reads and writes without the device copy.

### Kinds other apps make

`anywhere: true` reads a shape wherever the type search finds it, with no home container: for suggestions an agent leaves, or the people another app keeps. Nothing is created, and `insert` is refused, so an app that may only read, change or remove a kind needs no grant to create it.

### Links, several values and nested nodes

A property of kind `iri` is a link, given as its IRI. A property marked `many` holds an array, in no particular order. A property of kind `node` is a node nested in the same document, read and written as an object with its own `properties`. The SDK writes a nested node with its properties under their full IRIs and no type, since the shape's context defines its own terms only inside a node of its type; a nested node with no type also asks no grant for a second kind.

## Refusals

A non-OK storage answer is `LwsError`, with `status` and the server's `problem`. When the server names a denial, `error.code` is one of `consent_required`, `insufficient_scope`, `invalid_token`, `invalid_client`, `login_required` or `invalid_target`, and `error.message` is the server's sentence for the person: show it as it is. A 422 carries the shape `violations` on `error.problem.violations`. A read the grant does not cover is a plain 404, the same as a missing document. A page on another origin cannot read `WWW-Authenticate`, so there a 404 has no code.

A failed pre-check before sending is `ClientViolationError`, a stored document that does not fit the binding is `ShapeMismatchError`, and an OAuth failure is `OAuthError` with its `code`. No message contains a token, code or verifier.

## What this does not give you

- **Types are not validity.** A generated type describes JSON shape only. The server decides and may answer `422`. The optional `/validate` pre-check follows the JSON Schema, which differs from the server's validator in documented edge cases, so passing it proves nothing either.
- **Shapes are not authorization.** Knowing a shape, or binding to it, grants no access. `shape()` finds or creates a container for that shape; the server allows the create when the grant includes create on the shape.
- **No consent, no grants.** The SDK does not decide authorization or model consent; the server does.
- Values are returned as stored. Native coercion applies: a numeric property written as `"007"` may read back as `7`.

## Shape publishing

`hypersona shapes init|check|publish` writes a starter shape package, checks one, and publishes one under the developer name of the publish credential in `HYPERSONA_PUBLISH_TOKEN`, against `HYPERSONA_BASE_URL`.

`hypersona-typegen` derives a TypeScript interface and a runtime `ShapeBinding` from a ShapeHub JSON Schema plus JSON-LD context. An optional concept scheme (`--concepts`) adds `skos:prefLabel` and `skos:definition` as JSDoc on an enumeration.

### The app manifest

An app describes its kinds in `hypersona.json`, in three parts: the package it publishes, the packages it depends on, and the kinds it gets typed bindings for.

```json
{
  "$schema": "https://hypersona.org/schemas/hypersona.json/v1.json",
  "manifestVersion": 1,
  "developer": "acme",
  "publish": {
    "name": "board", "version": "1.0.0", "title": "Board", "icon": "tasks",
    "files": ["shape/board.ttl"]
  },
  "dependencies": {
    "notes": "https://hypersona.org/shapehub/notes/1.1.0"
  },
  "generate": {
    "folder": "src/kinds",
    "kinds": { "Task": "board/Task", "Memory": "notes/Memory" }
  }
}
```

- `manifestVersion`: 1. An SDK refuses a version it does not know, and any field version 1 does not know.
- `publish`: the one package the app owns. Its Turtle files write shapes and terms with relative IRIs, such as `<#Task>` and `@prefix bd: <vocab#>`. `hypersona shapes build`, `check` and `publish` resolve them against the version's address, `{base}/shapes/{developer}/{name}/{version}` (terms against `{base}/shapes/{developer}/{name}/vocab#`, the same for every version), and add the `hsd:Package` node from the manifest, which contains every shape and enumeration at that address. So the same files publish to staging and production. A file that declares its own `hsd:Package` is refused.
- `developer`: the developer name the package goes under. `check` and `publish` ask the service which name the publish credential publishes under, and stop without sending the package when the manifest names another. `build` and `pull` take it from here or from `--developer`.
- `dependencies`: the packages the app reuses, each a short name and the address of one version. A dependency is never published.
- `generate.kinds`: each binding, by the file it goes to (`Task` writes `src/kinds/Task.ts`), and its kind written `package/Kind`, where `package` is the name under `publish` or a short name under `dependencies`. Two packages with a kind of the same name stay apart: `"Task": "board/Task", "OtherTask": "other/Task"`.
- `npx hypersona shapes pull` writes each binding from the JSON Schema and JSON-LD context ShapeHub serves. A shared kind (`https://hypersona.org/shapehub/...`) is fetched from `service` (default `https://app.hypersona.org`, or `--base`); any other from its own address, which must be https. No credential is sent. `pull --check` writes nothing and exits 1 when a binding is not what ShapeHub serves, for CI.
- `check` and `publish` take the service address only from `--base` or `HYPERSONA_BASE_URL`, never from the manifest, because they send the publish credential.
- `$schema` is optional and only gives editors completion. The website serves the schema at that address; the CLI never reads it.

Run `pull` before `dev` and `build`, for example as `"prebuild": "hypersona shapes pull"`.

## OAuth client

`OAuthSession`, `discover`, `createAuthorizationMaterial`, `buildAuthorizationRequest`, `exchangeCode`, `parseCallback`, `bearerFetch` (`src/oauth.ts`). Flow: `discover` reads RFC 9728 protected-resource metadata (or the `resource_metadata` URL from a 401, see `resourceMetadataFromChallenge`), then the issuer's `oauth-authorization-server` (falling back to `openid-configuration`) document; `session.start()` returns an authorization request (code + PKCE S256, fresh verifier and `state` each time, `resource` parameter) for the host to navigate to; `session.complete(callbackUrl)` checks `state`, exchanges the code and holds the token in memory; `createClient({ ..., auth: session })` attaches it as `Authorization: Bearer` to requests to `base` only. Without `resource`, the session reads the issuer metadata directly, asks for `openid` with a nonce and sends no `resource`; after `complete`, `session.connection()` gives the persona's identifier (the ID token's `sub`) and its storage, which `findStorage` reads from the `lws#Storage` service of the identifier document. Both must be on the issuer's origin. The ID token's signature is not verified: it comes straight from the token endpoint. Its `nonce` is checked, its `iss` must be the issuer and its `aud` must hold the client id, and `sub` is then read. `connection().name` is the ID token's `name`, the persona's name, when the server gave a short one. It is text to show, not an identifier.

```js
const session = new OAuthSession({ issuer, clientId, redirectUri, resource: `${base}/p/${persona}` })
const { href } = await session.start()            // navigate to href
await session.complete(window.location.href)      // on the redirect back
const todos = await createClient({ base, persona, auth: session }).shape(todoShape)
```

Hardening: discovery and token requests use `redirect: 'error'` and `credentials: 'omit'` (a redirect fails instead of sending the code and verifier elsewhere) and a `timeoutMs` bound (default 10 s, settable on `OAuthSession`, `discover`, `exchangeCode`). The callback's `state` is compared in constant time and spent once verified. RFC 9207: an `iss` on the callback must equal the issuer, and is required when the metadata advertises `authorization_response_iss_parameter_supported`. Callback and token `error` values are restricted to a safe charset and length, else reported as `server_error`. `AuthorizationRequest.codeVerifier` is secret: hosts must not log it or keep it past the redirect. `exchangeCode` and `OAuthSession` do not require the token and authorization endpoints to share the issuer's origin.

Pass `access: { datatypes, actions, purpose }` to say what the app asks for. `start` then pushes the request (RFC 9126) to the issuer's `pushed_authorization_request_endpoint` with RFC 9396 authorization details of type `https://hypersona.app/ns/rar#persona-data`, and returns an address that holds only `client_id` and `request_uri`. The endpoint must be on the issuer's origin. To ask for different actions on different kinds, pass a list: each entry becomes its own authorization detail, and its actions apply to its own `datatypes` only, for example `access: [{ datatypes: [person], actions: ['read'] }, { datatypes: [doc], actions: ['read', 'create', 'modify', 'delete'], purpose: 'Write your documents' }]`. Give the purpose on one entry, or the same purpose on each.

Without a `resource` the session settles which persona the next connection starts with. `persona: 'remember'` (the default) keeps the `subject` of the last connection with the session record and sends it as `login_hint` on the next `start`, also after the token expired; `disconnect()` forgets it and `disconnect({ keepPersona: true })` drops only the token. `persona: 'ask'` sends `prompt=select_account` on every start and keeps nothing. Per start: `start({ persona: 'ask' })` (switch persona: `prompt=select_account` plus the remembered hint), `start({ loginHint })`, `start({ review: true })` (`prompt=consent`); a string argument is still `resource_metadata`. A pushed request carries both in the pushed body. A completed connection for another persona fires `persona-changed` (`PERSONA_CHANGED_EVENT`, `detail: { previous, connection }`) on the session, which is an `EventTarget`. The Connect element takes `persona="ask"`.

A browser app that redirects in the same tab passes `store: sessionStorage`: `start` keeps the PKCE material there, a session made on the page that comes back completes it, and the token is kept there afterwards so a reload stays connected. Each issuer, client and resource has its own record. Anything that can read the store can use the connection, so the default stays memory only. Pass `store: localStorage` instead to keep the connection when the app is closed and opened again, for example an installed app.

Refresh: when the token response has a `refresh_token`, the session keeps it with the access token. `fresh()` returns the access token, and first trades the refresh token for a new pair (`grant_type=refresh_token`, with `client_id` and the session's `resource`) when the access token expired or expires within a minute. `bearerFetch`, and so a client made with `auth: session`, calls it before each request to the Hypersona origin. A refresh token works once, and the server ends every token of the connection when a used one comes back, so one refresh runs at a time: in the session, and across the tabs of a browser through the Web Locks API (`navigator.locks`) when the session has a store. A tab that waited reads the store again and uses the token another tab got. While the access token is expired but a refresh token is kept, `token()` is undefined and `connection()` still names the persona. When the token endpoint refuses the refresh, the session disconnects and keeps the remembered persona. When it cannot be reached, times out, or answers `429` or `5xx`, the session keeps the refresh token and tries again on the next request.

Limits: no token persistence without a `store` (memory only; closing the page disconnects), no dynamic client registration, no automatic retry after a 401, no consent or grant handling. A caller-supplied `Authorization` header is always removed by `bearerFetch`, so another party's (for example Google's) token is never forwarded, and no credential goes to other origins. Errors carry the server's OAuth `error` code (`OAuthError.code`, for example `invalid_grant`) and never the code, verifier, state or token.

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
| IRI string | supported |  | A string with `format: uri`, which ShapeHub emits for a property whose value is an IRI, is emitted as `string` of kind `iri`. The context term gives the IRI of the property. |
| several values | supported |  | A property of `type: array`, which ShapeHub emits for a property without `maxCount 1`, is emitted as an array of its items and marked `many`. The values come in no particular order. |
| nested node | supported |  | `oneOf` a link or a local node definition, which ShapeHub emits for an `hsd:nodeShape` property, is emitted as an interface of its own and bound as kind `node` with the nested properties. The nested shape's context term gives their IRIs. |
| minLength on a plain string | supported |  | `minLength` is copied onto the binding. The client refuses a shorter value before it writes. |
| minLength on a plain string with several values | supported |  | ShapeHub writes the `minLength` of a property without `maxCount 1` beside `items`. It is the shortest each value may be, so it is copied onto the binding and the client checks every value. |
| whole number with the bounds of its datatype | supported |  | An `integer` with exactly the 64-bit `minimum` and `maximum` ShapeHub emits for `xsd:integer` is emitted as `number` of kind `integer`. Other bounds are refused. |
| sensitive annotation on an enumeration | supported |  | `sensitive: true` on an enumeration property is copied onto the interface and the binding. |
| unions | refused | `keyword` | A property set to `oneOf` string or integer. |
| arrays of arrays | refused | `type` | A property of `type: array` whose items are arrays. |
| nested objects | refused | `type` | A property of `type: object`. |
| references to something that is not a definition | refused | `ref` | A `$ref` that is not a local `#/$defs` enumeration. |
| non-string enumerations | refused | `enum` | An enumeration whose members are numbers. |
| enumeration members the context does not define | refused | `enum-context` | A string enum member with no IRI in the context. |
| a second context term that no nested node uses | refused | `multiple-contexts` | A context document with a second top-level term. |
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

**Constraints are never silently lost.** Generation carries `type`, `format`, `enum`, a `$ref` to a local enumeration, `pattern` only beside `format: date-time`, `minLength` on a plain string, a boolean `sensitive` annotation, and the property hints `sh:name`, `sh:description`, and `sh:order`. Any other keyword fails with `UnsupportedShapeError` (`code: 'keyword'`). The date-time pattern is not enforced by the type; use the optional `/validate` pre-check or the server. A `minLength` is copied onto the binding, and `create` and `update` refuse a shorter value with a `ClientViolationError` before anything is sent. `integer` and `number` are carried in `src/typegen.ts` and stay out of the table until a typegen test records them. A string with `format: date` binds as the `date` kind, which is written as `xsd:date`; a pattern beside it is still refused. `anyOf`, `allOf`, `not`, and conditionals fail as other keywords; the tests record `oneOf`.

`sensitive` on a property is an annotation, not a constraint. `true` is copied onto the generated interface as `/** @sensitive */` and onto the binding as `sensitive: true`. `false`, or no keyword, leaves the property unmarked. Any other value fails generation. The published `todo` 1.0.0 fixture has no sensitive properties, so its checked-in module is unchanged. The mark does not remove the property from reads, writes, or listings, and it is not a grant. Shape-based grant filtering stays unimplemented.

`list()` skips only members that hold no node of the shape's class. A member of that class that is invalid (missing required value, status outside the enumeration) makes `list()` reject with a `ShapeMismatchError` (`code`), exactly as `read()` does; stored data is never silently dropped.

`sh:name` and `sh:description` on a property are emitted as a doc comment. `sh:order` (a finite number) orders the fields: a lower value comes first, and a property without `sh:order` stays after the ordered ones, in its previous order. Without those keys the field list is the schema's property order and the field has no doc comment.

`hsd:nodeShape` and `hsd:extends` surface as these errors because they produce such schemas; this is not verified against a generated example.

## Working on the SDK

This section is for the Hypersona repository, not for the installed package.

```bash
npm ci
npm test            # typecheck, build, vitest, plain-JS import test, pack contents
npm run generate    # rewrite src/generated/ (the Connect assets and the todo binding)
npm run generate:support  # rewrite the SHACL feature table in this README from the typegen tests
npm pack            # the tarball an outside developer would install
```

`src/generated/todo.ts` and `src/generated/connect-assets.ts` are checked in, and CI fails if regenerating them changes them. `assets/connect-glyph-*.svg` are the same files as `docs/public/brand/` (a test checks it). `fixtures/` and `test/fake-*.ts` are labelled fixtures: passing tests are no evidence about a deployed server. `src/rdf.ts` and `test/fake-hypersona.ts` are copies of the demo's files.

The npm name is `@hypersona-org/sdk` (THU-581) and may change again before the beta ends. To rename it, replace the name everywhere in the repository (this also covers `package.json` and `package-lock.json`), then regenerate the API reference:

```bash
cd ../.. && git grep -lI '@hypersona-org/sdk' -- ':!CHANGELOG.md' ':!docs/plans' ':!docs/engineering/reference/decisions.md' \
  | xargs sed -i 's#@hypersona-org/sdk#{new name}#g'
(cd docs && npm run build)
```

`test/package-name.test.ts` fails while any file in this package still names another `@…/sdk`.

Publishing is an owner decision. The first version went out by hand. release-please gives the SDK its own version, changelog and release pull request; merging it (Laurens's call) tags `sdk-vX.Y.Z` and stages it on npm through `.github/workflows/npm-publish.yml` until he approves it there. `npm publish` runs `scripts/prepublish-check.mjs` and `npm test` first; the check stops while `private` is set, `bugs` is missing, or the changelog does not name the version. Steps: [Release the SDK to npm](../../docs/engineering/how-to/release-the-sdk.md).
