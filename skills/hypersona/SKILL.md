---
name: hypersona
description: Add Hypersona to an app or connect an agent to it. Use when a person wants their app's data kept in their own Hypersona store, wants a "Connect with Hypersona" button, wants to read or write typed data (shapes) with @hypersona-org/sdk, or wants Claude, ChatGPT, VS Code or another agent connected to Hypersona over MCP.
---

# Add Hypersona to an app

Hypersona is a store a person owns for their typed data. Your app does not own the data: it asks the person for access to some kinds of data, and the server enforces what they allowed on every request. Code against that. Never work around a refusal.

Five terms, used exactly:

- **Persona**: the identity the person connects as. It owns one storage. Its id is a UUID.
- **Storage**: the persona's tree of containers and documents, at `{base}/p/{personaId}/`.
- **Shape**: a kind of document from a ShapeHub package, for example the to-do. A write that declares a shape is checked against it.
- **Client**: your app (it speaks LWS, Linked Web Storage) or an agent (it speaks MCP at `{base}/mcp`).
- **Grant**: what one client may do with one persona's kinds of data. The person makes it on the consent screen.

`{base}` is the address of the Hypersona service: `https://app.hypersona.org` for the hosted service. Use it unless the person names another one. Never hard-code a persona id: the person picks the persona when they connect.

## Rules

- Use only `@hypersona-org/sdk` and the endpoints below. Do not scrape the consent screen or call `/api/admin/*` from an app.
- Keep tokens out of logs, URLs you print, and source control. `OAuthSession` keeps the token in memory, or in the `store` you pass.
- Ask for the fewest kinds of data and actions the app needs, and say why in `purpose`. The person sees it.
- Use made-up data in examples and tests.
- A type is not validity and a shape is not permission. The server decides; handle its answer.
- Access is given by shape, never by a bare `rdf:type`. Ask for shape IRIs, and store every document under a shape: the server refuses a request for anything else, and a document with no shape is one only the person can open.

## 1. Pick a shape before you write app code

Do this first, before you design any data model. The shape is the contract your app's data follows. When two apps use the same shape, a person's records work in both, so reuse one that exists instead of inventing your own fields.

1. **List what ShapeHub holds.** `GET {base}/shapes` answers JSON with every listed package and its shapes; it needs no account. An agent connected over MCP can call `shapes` instead.

   ```shell
   curl -s {base}/shapes
   ```

   Each package has `slug`, `version` and `shapes`. Each shape has `iri`, `name`, `targetClass`, and the addresses of its `schema` and `context`.

   `npx hypersona search <words>` lists the same packages on one line each. The `hypersona` command comes with `@hypersona-org/sdk`: in a project that does not have the SDK yet, run `npx -p @hypersona-org/sdk hypersona search <words>`. A bare `npx hypersona` there asks npm for a package named `hypersona`, which is not Hypersona's.

2. **Pick the shape that fits what the app stores.** Match on `name` and `targetClass` first, then read the `schema` to compare fields. A shape that fits loosely is still the right pick: leave out what you do not need and keep app-only state (window size, sort order) outside the person's data. Of several versions of one package, take the newest. Versions with the same first number are one kind of data, and a grant on one covers them all.

3. **Add it to `hypersona.json` and pull its binding.** The manifest at the root of the app says which packages the app reuses and which kinds it codes against. `add` writes it for you, pins the version in `hypersona.lock.json`, and pulls:

   ```shell
   npm install @hypersona-org/sdk
   npx hypersona add {slug} {Name}
   ```

   `add` writes `hypersona.json` when the app has none. The manifest then holds a version range, which `hypersona.lock.json` pins to one version. Commit both:

   ```json
   {
     "$schema": "https://hypersona.org/schemas/hypersona.json/v1.json",
     "manifestVersion": 1,
     "dependencies": { "{slug}": { "package": "https://shapehub.org/hypersona/{slug}", "version": "^{version}" } },
     "generate": { "kinds": { "{Name}": "{slug}/{Name}" } }
   }
   ```

   `pull`, which `add` runs and you run again after a checkout, reads each kind's schema and context from ShapeHub and writes a typed binding to `src/kinds/{Name}.ts` (set `generate.folder` for another folder inside the project: relative, with `/`, no `..`). It sends no credential. Code against the generated type, commit the binding, and run `npx hypersona pull --check` in CI: it writes nothing and fails when a binding is not what ShapeHub serves. Each command prints its outcome on the first line, `✓` or `✗`; add `--json` to read the result as fields. For a shape outside a manifest, `npx hypersona-typegen` does the same from a downloaded schema and context.

4. **Ask for every version with the same first number** in `access.datatypes` (step 5), such as `https://shapehub.org/hypersona/todo@1#Todo`, and open the binding with `client.shape(...)` (step 6). The person's approval covers the whole of 1.x whichever version you name, so this says what they approve and stays the same when the app moves to a newer 1.x. For a draft of your own, name its exact version: a range means the newest published version when there is one.

Propose a new package only when no listed shape describes the thing at all, not because a field is missing or named differently. Tell the person which shapes you looked at and why none fits, then follow [Add a kind](#9-add-a-kind). Do not store the app's records with no shape.

**Fits loosely, or is something else?** Ask: would the person expect to see this record in every other app of that kind? A shopping item is a to-do the person means to do, so it belongs in their to-do apps: reuse `todo`. A book on a reading list is not a to-do, and showing it in every to-do app would surprise them: that is another kind, so ask the person about making one. When you cannot tell, ask the person with both options.

**Keep the app's own records apart.** A reused kind is shared: `client.shape(todoShape)` lists every to-do the persona keeps, from every app. When the app shows only its own records, such as one list among the person's to-dos, keep them in a folder of their own and use `in` (step 6). Other apps of the kind still find them. Do not invent a tag or a field to tell them apart.

**Worked example.** The person asks: "Build me a to-do app that keeps my to-dos in Hypersona."

- After `npm install @hypersona-org/sdk`, `npx hypersona search todo` (or `GET {base}/shapes`) lists package `todo` in versions 1.0.0 to 1.6.0, each with shape `Todo` (target class `https://schema.org/Action`). Nothing else describes a to-do. 1.2.0 adds the optional `due`, `starred`, `description` and `stepOf`; 1.3.0 a `Status` shape for lists with statuses of their own, which a plain to-do app does not need; 1.4.0 optional `tags`; 1.5.0 only names the kind "To-do" on screens; 1.6.0 publishes the four statuses every list starts with as a `StartingStatus` shape, which a plain to-do app does not need either, and leaves `Todo` itself as it was.
- The pick is the newest, `todo` 1.6.0, shape IRI `https://shapehub.org/hypersona/todo@1.6.0#Todo`: it has `name`, `actionStatus` and `dateCreated`, plus the optional fields a to-do list shows. A grant covers every 1.x version, so to-dos other apps saved under 1.2.0 or 1.4.0 are found too.
- Add it to `hypersona.json`, which pins the version in `hypersona.lock.json` and pulls the binding:

  ```shell
  npx hypersona add todo Todo
  ```

  The manifest then holds:

  ```json
  {
    "$schema": "https://hypersona.org/schemas/hypersona.json/v1.json",
    "manifestVersion": 1,
    "dependencies": { "todo": { "package": "https://shapehub.org/hypersona/todo", "version": "^1.6.0" } },
    "generate": { "kinds": { "Todo": "todo/Todo" } }
  }
  ```

- `src/kinds/Todo.ts` exports `todoShape` and the `Todo` type. The app asks for `https://shapehub.org/hypersona/todo@1#Todo` and uses `client.shape(todoShape)`. Its to-dos are the same kind of data that every other to-do app on Hypersona reads and writes.
- Do not draft a "task" package with a `title` and a `done` flag: that is a to-do with other field names, and no other app would read it. `@hypersona-org/sdk/todo` is a ready binding of the same kind, for a quick try without a project of its own. It moves to a newer 1.x with the SDK, so an app pulls its own.

## 2. Install

```shell
npm install @hypersona-org/sdk
```

Node 22.12 or later, or any current browser. The package is ESM with TypeScript types.

| Import | What it gives you |
| --- | --- |
| `@hypersona-org/sdk` | `createClient`, `OAuthSession`, `LwsError`, the LWS client. Needs a bundler in the browser (it depends on `jsonld` and `n3`). |
| `@hypersona-org/sdk/oauth` | `OAuthSession` and discovery only, no dependencies. Works from a plain `<script type="module">`. |
| `@hypersona-org/sdk/connect` | Defines the `<hypersona-connect>` button element. No dependencies. |
| `@hypersona-org/sdk/connect-button.css`, `@hypersona-org/sdk/assets/connect-glyph-brand.svg`, `.../connect-glyph-surface.svg` | The same button as plain CSS and SVG, for a page with no JavaScript. |
| `@hypersona-org/sdk/sync` | `openSync`: a copy of one kind on the device that works offline (step 6). Needs `@tanstack/db` and `@tanstack/offline-transactions` installed next to the SDK. |
| `@hypersona-org/sdk/recurrence` | `occurrences`: the times a repeating event happens in a range of dates (step 6). |
| `@hypersona-org/sdk/todo` | A ready binding of the to-do kind, the newest 1.x when the SDK was released. |
| `@hypersona-org/sdk/validate` | `compileValidator`: checks a value against a kind's JSON Schema before you send it, for `client.shape(binding, { validate })`. Node and bundlers. |
| `@hypersona-org/sdk/typegen` | `generateShapeModule`: what the two commands below use to write a binding, for a build script of your own. |
| `hypersona` (bin) | `hypersona pull` writes bindings from `hypersona.json`; `init`, `build`, `check`, `publish` and `release` make your own package ([Add a kind](#9-add-a-kind)). |
| `hypersona-typegen` (bin) | Generates a typed binding from one downloaded schema and context. |

## 3. Register the app

Hypersona knows an app by its client ID, the address of a client metadata document. There is no client secret: the app proves itself with PKCE on every connection. The person registers the app once, under **Developer** in Hypersona (`{base}/admin/developer`), in one of two ways:

| While the app runs on | Client ID |
| --- | --- |
| `localhost`, or a host only reachable inside a network | **Hypersona hosts the client ID document.** The person fills in a name, an app link name and the redirect URIs, such as `http://localhost:5173/`. The client ID is `{base}/clients/{developer name}/{app link name}`. Hypersona cannot fetch a document from `localhost`, so a `client.json` served by a local dev server does not work. |
| A public `https` host | **The app serves its own document**, `https://app.example/client.json`, and the person registers that address. |

Read the client ID from configuration, so the same code runs in both places, as step 5 shows. In a Vite app, put `VITE_CLIENT_ID` in `.env.development`, not in `.env`: Vite builds `.env` into the deployed app, which then sends the `localhost` client ID and cannot connect. The code uses the app's base path, because a host such as GitHub Pages serves the app from a folder. A deployed app's own document looks like this:

```json
{
  "client_id": "https://app.example/client.json",
  "client_name": "Your app",
  "client_uri": "https://app.example/",
  "redirect_uris": ["https://app.example/"],
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none",
  "scope": "openid"
}
```

Until Hypersona reviews the app, only the account that registered it and the people it invites by email can connect it: on the app's page in the developer area, **People you invite** under Who can use it. Other accounts see a Hypersona page that says the app is not reviewed yet, and are not sent back to the app. A registered app's redirect origins are allowed for cross-origin requests; any other origin gets HTTP 403 on the preflight, which the browser reports only as `TypeError: Failed to fetch`.

## 4. Discover the server

You need only `{base}`: `OAuthSession` reads `{base}/.well-known/oauth-authorization-server` itself. If you start from a resource address instead, a request with a rejected token gets HTTP 401 with `WWW-Authenticate: Bearer ... resource_metadata="..."`; `resourceMetadataFromChallenge` reads that address and `discover` follows it to the authorization server. Discovery needs no account and opens no document.

## 5. Connect

Put one **Connect with Hypersona** button where the person chooses to keep their data in Hypersona. Keep the label word for word. It is not "Sign in with Hypersona": it gives your app access to data, it does not sign the person in to your app.

```html
<hypersona-connect></hypersona-connect>
<!-- variant="surface" on a coloured or busy header; full-width in a narrow column -->
```

```js
import { OAuthSession } from '@hypersona-org/sdk/oauth'
import '@hypersona-org/sdk/connect'

const ROOT = new URL(import.meta.env.BASE_URL, location.origin)   // where the app is served, such as https://ada.github.io/chores/
const CLIENT_ID = import.meta.env.VITE_CLIENT_ID ?? new URL('client.json', ROOT).href   // step 3

const session = new OAuthSession({
  issuer: BASE,                                  // {base}
  clientId: CLIENT_ID,
  redirectUri: ROOT.href,
  store: localStorage,                           // the person comes back to a new page; stays connected after a restart
  access: {
    datatypes: ['https://shapehub.org/hypersona/todo@1#Todo'],   // the kind you picked in step 1, every 1.x
    actions: ['read', 'create', 'modify', 'delete'],
    purpose: 'Keep your to-dos in your persona',
  },
})

async function start() {
  const url = new URL(location.href)
  if (url.searchParams.has('state') && (url.searchParams.has('code') || url.searchParams.has('error'))) {
    await session.complete(location.href)        // throws OAuthError; code 'access_denied' when the person said no
    history.replaceState(null, '', url.pathname) // the code and state must not stay in the address bar
  }
  document.querySelector('hypersona-connect').session = session
}

start().catch(error => { /* show the person what went wrong (step 7) */ })
```

Keep `await` inside a function, as `start` does. A bundler's default build, such as Vite's, refuses `await` at the top level of a module.

On press the element fires `hypersona-connect` (cancelable), shows its waiting state, calls `session.start()` and sends the person to Hypersona. If `start` fails it fires `hypersona-connect-error` with `detail.error` and `detail.problem`, can be pressed again, and shows one line under the button: what failed, this page's address, and a link to the developer area where the app's redirect URIs are registered (cancel the event to show your own). A dead Connect in development usually means the page's address is not a redirect URI of the app yet. The person signs in, picks a persona and approves on the consent screen, then comes back to `redirectUri`.

After `complete`, `session.connection()` gives `{ subject, storage, name? }`: the identifier the person signed in as, the persona's storage address `{base}/p/{personaId}/storage`, and the persona's name when Hypersona shared one. Show the name; do not treat it as an identifier, and do not read `name` from the ID token yourself: there it can be the name of the person, not of the persona. Pass `storage` to `createClient` as it is; never cut the persona id out of the address:

```js
const connection = session.connection()        // undefined until complete() has run
if (!connection) throw new Error('Not connected yet')
const { storage, name } = connection
const client = createClient({ storage, auth: session })   // takes the server and the persona from storage
```

The session remembers that persona and names its storage (`login_hint`) the next time `start` runs, so a person whose token expired comes back to the same persona. For a switch persona button call `session.start({ persona: 'ask' })`, or put `persona="ask"` on a second `<hypersona-connect>`. When the person picks another persona, the session fires `persona-changed`; drop what you kept from the old storage there. Key anything you keep per persona by `connection.storage`, never by `subject`: one identifier can connect several storages:

```js
session.addEventListener('persona-changed', () => { /* clear lists and caches of the old persona */ })
```

Pass `persona: 'ask'` to `new OAuthSession` to ask on every connection instead (shared devices). `start({ review: true })` lets the person change what the app may do. `disconnect()` signs out at once, asks the server in the background to revoke the tokens, and forgets the persona too, also when a refresh or `complete()` is still waiting (that `complete()` rejects with `no_pending_authorization`); after a lost connection use `disconnect({ keepPersona: true })` so the person comes back to the same persona.

**An app in several personas.** Most apps need one persona. An app that shows several side by side, such as a calendar with work and home in it, passes `multiplePersonas: true`. That needs `access` with the kinds it asks for, and no `resource`. `session.personas()` then gives an entry `{ storage, name?, auth, visit }` for each persona the app is connected to. An entry is what `createClient` takes:

```js
const session = new OAuthSession({ issuer, clientId, redirectUri, store: localStorage, access, multiplePersonas: true })

for (const persona of session.personas()) {
  const todos = await createClient(persona).shape(todoShape)      // the to-dos of that persona alone
}
```

- Each persona has tokens of its own, in `auth`, that open no other storage. Switching is choosing another entry and sends nothing.
- `session.start({ persona: 'ask' })` opens the page where the person adds a persona. One they leave out there stays connected: they turn the app off in Hypersona.
- `personas-changed` fires when the list changes: `detail.added` holds entries, `detail.removed` the storage of a persona that the person turned the app off in or that was signed out. A persona the person turned the app off in leaves at the first request there that answers `401`. Drop what you kept from that storage. Draw the list again on this event, also after `complete()`: when the server is busy, a persona can come in some seconds later.
- How many the person can pick at once depends on the server. One that says `multiple_personas_supported` in its metadata shows a switch for each persona on the consent screen. https://app.hypersona.org does not offer that yet (December 2026): each approval there is for one persona, so the list starts with one entry. `start({ persona: 'ask' })` opens the page where the person switches the app to another persona, and the session adds that one and keeps the first. Write the app the same way for both, and label the button "Add a persona".
- Say which persona an item is in, and put a new one in the persona on screen or one the person chose. Never write the same item to all of them.
- A sync on each persona keeps its own copy on the device. Changes made elsewhere arrive at once in one persona at a time, because a page holds one event stream. The syncs of the others check every `refreshEvery` (30 seconds by default) and with `refresh()`.
- The person may keep it at one, so the app has to work with a single entry. `connection()` is the first entry, and `disconnect()` signs out of all of them.
- The list is of this device, not of one account. Someone else who signs in on the page adds their persona to it, next to the ones that were there. On a shared device call `disconnect()` before another person connects.

`examples/connect.html`, next to this file, is a complete page: https://developer.hypersona.org/skill/examples/connect.html, or `node_modules/@hypersona-org/sdk/skills/hypersona/examples/connect.html` once the SDK is installed. `examples/client.json` beside it (https://developer.hypersona.org/skill/examples/client.json) is a client metadata document.

### A server that works while the person is away

For code that runs on a server with no person signed in (a nightly sync, a morning digest), use `ServiceSession` instead of `OAuthSession`, and pass it as `auth` to `createClient`. It needs three things:

- **A key in the app's client ID document.** The app hosts the document itself, at an `https` address that is its client id. Next to the usual fields it has `"id"`, the same address, and `"authentication"`, a list with `{ "id": "{clientId}#key-1", "type": "JsonWebKey", "controller": "{clientId}", "publicKeyJwk": { … } }`. The private key (P-256 or P-384) stays in the server's secret store, never in the repository or a browser bundle. A document Hypersona hosts cannot list a key.
- **The person's yes.** Pass `whileAway: true` next to `access` to the app's `OAuthSession`. The connect screen then asks "Works while you're away", and the person can stop it later in Apps & assistants.
- **The storage, learned on the server.** Run `start` and `complete` on the server, with a `store` per visitor behind an `HttpOnly` cookie, and keep `connection().storage` with the user's record. Never accept a storage address from the browser: anyone could send another person's, and the server would work on that person's data.

```js
import { ServiceSession, createClient } from '@hypersona-org/sdk'

const auth = new ServiceSession({ issuer: 'https://app.hypersona.org', clientId, storage, key: privateJwk, keyId: 'key-1' })
const client = createClient({ storage, auth })
```

An `OAuthError` with code `invalid_grant` means the person did not allow it, stopped it, disconnected the app, or their access ended. Skip that person, note it, and tell them the next time they open the app. Do not keep connecting with `whileAway: true`:

- Someone who said no is asked again at every such connect, with the switch on. Leave `whileAway` out for them until they choose the feature in your app.
- Someone who stopped it is not asked again, and connecting changes nothing. Only they can switch it back on, on the app's page in Apps & assistants or on the page that `start({ review: true })` opens.

Hypersona takes 60 token requests a minute from one network address, and each person takes one. In a loop over many people, spread them out, and when `error.status` is 429, wait a minute and try the same person again. Catch every other error per person, so that one failure does not stop the rest.

## 6. Read and write a shape

```js
import { createClient } from '@hypersona-org/sdk'
import { todoShape } from './kinds/Todo.js'      // pulled in step 1

const client = createClient({ storage: connection.storage, auth: session })
const todos = await client.shape(todoShape)      // finds or creates the container for this shape

const created = await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
for (const todo of await todos.list()) console.log(todo.data.name)
const done = await todos.update(created, { ...created.data, actionStatus: 'CompletedActionStatus' })  // sends If-Match
await todos.remove(done)
```

For any other shape, or a newer version, use the binding you pulled in step 1 the same way.

**One folder of the app's own.** When the app keeps one list among records of a shared kind (step 1), make a titled folder inside the kind's home once and read and write there. `list` on `in(...)` reads that folder only; other apps still find the records through the kind.

```js
const todos = await client.shape(todoShape)
const titled = (await client.containers(todos.container)).find(folder => folder.title === 'Groceries')
  ?? await client.createContainer(todos.container, 'Groceries')
const groceries = todos.in(titled.container)
await groceries.create({ name: 'Buy oat milk', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
const mine = await groceries.list()               // only this folder's to-dos
```

**Who wrote it.** When several apps and agents write the same kind, `client.authors(resource)` says who created a record and who changed it last, each as the person (`person`, their identifier, or that of the persona the write was made in) and the app or agent it went through (`app`, its client id, absent when the person wrote it directly). Either is absent when the server names no writer, for example for a record older than 22 Nov 2026.

```js
const [todo] = await todos.list()
const { created, modified } = await client.authors(todo.resource)
if (modified?.app) console.log(`Last changed with ${modified.app}`)
```

Typegen refuses shape features it cannot map (an array of arrays, a `oneOf` that is more than a link or one nested node, and some constraints) with `UnsupportedShapeError`; it never drops a constraint silently. `examples/todos.mjs`, next to this file (https://developer.hypersona.org/skill/examples/todos.mjs, or under `node_modules/@hypersona-org/sdk/skills/hypersona/examples/`), is a complete Node program.

**Work offline.** A browser app that should show changes at once and keep working without a network opens the kind with `openSync` instead. Install `@tanstack/db` and `@tanstack/offline-transactions` next to the SDK.

```js
import { openSync } from '@hypersona-org/sdk/sync'

const todos = openSync(client, todoShape, { container: 'To-dos' })
await todos.ready                                // all rows: the device copy, or else the first read
const row = todos.insert({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
todos.update(row.key, { starred: true })         // shown at once, stored in the background
```

- `todos.rows` is a TanStack DB collection: render it with `useLiveQuery` or any other query. A row's `key` is its resource, the same on every device. A row added here is keyed by a `urn:uuid:` until it is stored and no other change is being sent; that key keeps working in every method, and `currentKey(key)` gives the new one: look rows up with `rows.get(todos.currentKey(key))`.
- On a device with no copy yet, rows show as they arrive, before `ready` resolves. Kinds arrive in the order you open them: open first what the screen shows first. Draw `todos.rows` from the start, so a person with thousands of rows sees the first ones within moments; wait for `ready` only for what needs them all, such as an "it is empty" text or adding first rows.
- Writes wait in an outbox while the device is offline and are retried, in every tab the app is open in; a create never stores twice. What a closed tab left is sent by another tab, or when the app opens again. That holds too when the app has moved to another version of the kind with the same first number: it takes the copy and the waiting writes along. Show `status(key)` (`synced`, `saving`, `waiting`, `failed`, `conflict`) where it helps the person. For one line such as "2 changes waiting", read `pending()` in an `onStatus` listener: the last call reads 0. While a write waits, what other apps store still shows; a row with the same values as the waiting one shows once the write is over.
- When both sides changed the same property, the stored value stays and the row is `conflict`: offer `useMine(key)`. So does a row that was removed here while someone else changed it: it comes back with their change, `conflict(key).kind` is `delete`, and `useMine(key)` removes it after all. That question goes away by itself when someone else deletes the row too. A write refused for good is `failed`, with `failure(key)` giving the server's `detail` and `code` (such as `quota_exceeded` when the storage is full): show it, then `retry(key)` or `dismiss(key)`. A refused new row that the server turns out to have, because an answer was lost or another tab stored it, is not stored a second time by `retry` for as long as the server keeps its key, a day: what the person changed since is stored on it, and one that was removed there since is stored anew. The writes after it in the same `batch` were not sent either (`notSent`): `retry` sends them too, except a property that a newer change of the person sets. When someone else has changed one of those rows since, what only the person changed is stored, and a property that both changed is a `conflict` with the person's value in `mine`, as for any other write; a removal of such a row is a `conflict` too, and a change of a row that was deleted elsewhere is `failed`, with the newest value of each property the person set in `wanted`. And `dismiss` drops them, as does a new change to the refused row in place of `retry`. A later change to that row that was waiting already takes the refused one along, and the rest is sent after it. When such a later change is refused while the row was a `conflict`, the row is `failed`, with both changes in `wanted`, and `retry` stores both. When a row in `notSent` has a refusal or a `conflict` of its own from before, `retry` of the batch leaves that open for what the newer change does not set; if someone else changed the row since, the question is then about the newer change. Refused writes and conflicts stay on the device until the person decides, also after a reload. A refused new row is in no row, so list `failures()` when the app opens and whenever `onStatus` tells: each has its `key`, the `detail` and the row as it was `wanted`. `retry` and `useMine` may be called before the rows are read: they wait for them, and a row that someone else changed in the meantime becomes or stays a `conflict`.
- Changes made elsewhere arrive on their own. When the token is no longer accepted, `onAuthRequired` is called and the writes wait: connect again, then call `retryNow()`.
- On disconnect or a persona switch, call `todos.disconnect()`: it removes this device copy, its outbox and what was refused, also what an earlier version of the kind left. Another open tab goes on sending what it has, but keeps none of it on the device any more. It also works on a sync that was closed before. The copy holds the person's data, never a token.

**Show repeating events.** An `Event` of the `calendar` package that repeats is one document with a `recurrence`, the value of an RRULE in an .ics file. Never show it on its `start` alone, and do not expand the rule yourself: `occurrences` gives the times it happens in the range on screen, the same in every app.

```js
import { occurrences } from '@hypersona-org/sdk/recurrence'

const week = { from: new Date(2027, 0, 11), to: new Date(2027, 0, 18) }   // `to` is not in the range
const times = events.flatMap(({ data }) => occurrences(data, week).map(time => ({ ...data, ...time })))
```

- It reads `start`, `end`, `recurrence`, `timeZone`, `allDay` and `exceptions`; an event without a rule gives its one time. Pull `calendar` 1.1.0 or later, because 1.0.0 has no `timeZone`, `allDay` or `exceptions`.
- On a server, add the person's zone to the range, such as `timeZone: 'Europe/Brussels'`. In a browser it is the device's.
- For an all-day event, take the day from the text of `start` (`start.slice(0, 10)`), not from `new Date(start)`, which is another day in some time zones.
- A time the clocks skip, such as 02:30 on the night they go forward, does not happen that day, as RFC 5545 says. Some calendar apps show it an hour later. An all-day event never misses a day.
- A rule made to be slow is stopped after about a second. A file can hold many of them, so an app that takes in calendar files of others also limits how many repeating events it takes from one file, and stops working them out after a few seconds.
- When you write events: put a cancelled time's start in `exceptions`. For a time that moved, put its original start in `exceptions` and write the new time as an event of its own without a `recurrence`.

## 7. Handle every refusal

Show the server's `error_description` to the person as it is: it is written for them. Never retry in a loop.

| Code | Where you see it | What to do |
| --- | --- | --- |
| `consent_required` | HTTP 403, or HTTP 404 with the code in `WWW-Authenticate`; an MCP tool error | The kind of data is not on the grant, or the person turned it off. Ask the person to allow it in Hypersona. Over MCP the error carries an approval link: show it, then retry the same call after they approve. |
| `insufficient_scope` | HTTP 403; an MCP tool error | The grant covers the kind for another action (for example read but not write). Ask the person to allow the action. |
| `invalid_token` | HTTP 401 | The connection ended (expired, revoked, or for another place). Connect again. A 401 with no code means no credential was sent. |
| `invalid_client` | OAuth error, HTTP 401 | Hypersona does not know or has not reviewed the app. The developer fixes this, not the person. |
| `login_required` | OAuth error | Nobody is signed in at the authorization endpoint. Send the person to Connect again. |
| `invalid_target` | OAuth error | `resource` is not this persona's storage or `{base}/mcp`. Fix the request. |
| `access_denied` | OAuth error on the callback | The person said no, or their account is not approved yet. Say so and leave the button available. |

A read the grant does not cover is a plain HTTP 404, the same as a document that does not exist. Do not tell the person the document is there.

Other answers:

- **422**: the document does not match its shape. Nothing was stored. `LwsError.problem.violations` lists each problem (`path`, `kind`, `message`, `value`). Fix the data.
- **412**: `If-Match` failed; someone changed the document. Read it again, then retry.
- **409**: a container that still has members, or a patch that does not apply.
- **503** with `Retry-After`: too many writes are waiting on one document. Wait that long once (`LwsError.problem.retryAfter`, in seconds).
- **507** with `code` `quota_exceeded`: the storage is full. Nothing was written. Ask the person to delete what they no longer need; sync marks the write `failed` instead of retrying it.

In the SDK: a non-OK storage answer is `LwsError` (`status`, `code`, and `problem` with `type`, `instance`, `retryAfter` and `detail`); a failed pre-check before sending is `ClientViolationError`; a stored document that does not fit the binding is `ShapeMismatchError`; an OAuth failure is `OAuthError` (`code`, and `description` with the server's own sentence on why it refused, when it gave one). None of their messages contain a token, code or verifier.

A connect that fails with `invalid_authorization_details` has more than one cause: `access` names a kind this server does not know (a typo, a version that does not exist), or `whileAway: true` is asked while the app's client ID document holds no usable key. Read `description` to see which, before you change either. A kind that is another account's draft does not fail here: the connect starts, and Hypersona refuses it on its own page after the person signs in. The app is not called back and gets no error, so ask only for a released kind or a draft of the account that signs in.

A choice your generated type does not know, such as a status a newer version of the kind added, is no error. The item is read with the full address of that choice as its value, although the TypeScript type lists the short names only, and an update writes it back unchanged. So never index a table of labels with a choice without a fallback: show the item with the last part of the address (after `#` or `/`), and offer the choices you know. Run `npx hypersona pull` after moving to the newer version to get its choices.

## 8. Connect an agent over MCP

The MCP server is at `{base}/mcp` (Streamable HTTP, OAuth). Hypersona accepts these agents today, each by the client metadata document it publishes: Claude, Claude Code, ChatGPT, Codex, VS Code, Zed, goose, opencode and Cursor (in `mcp.json`, set `"auth": {"CLIENT_ID": "https://cursor.com/oauth/mcp-client.json"}`). Any other agent gets `invalid_client`; Gemini CLI cannot connect yet. The person connects, signs in, picks a persona and approves on the consent screen.

- **Claude** (claude.ai or the desktop app): open https://claude.ai/directory/hypersona and choose Connect. Or Customize, Connectors, Add, Add custom connector, URL `{base}/mcp`, Continue, keep the sign-in it detected, Add, then Connect. On a Team or Enterprise plan an owner adds it first, under Organization settings, Connectors.
- **Claude Code**:

  ```shell
  claude mcp add --transport http hypersona {base}/mcp
  ```

  Then run `/mcp` in Claude Code and choose Authenticate. The same as a project file, `.mcp.json`:

  ```json
  { "mcpServers": { "hypersona": { "type": "http", "url": "{base}/mcp" } } }
  ```

- **ChatGPT** (on the web): open https://chatgpt.com/plugins, press the plus button, Add custom MCP server. Name `Hypersona`, server URL `{base}/mcp`, authentication OAuth, accept the warning, Create as a plugin. Install it, then name it in a chat with `@`. OpenAI describes this for Business, Enterprise and Edu workspaces, where an admin may have to allow it.
- **VS Code**: MCP: Add Server, HTTP, `{base}/mcp`, or `.vscode/mcp.json` with `{ "servers": { "hypersona": { "type": "http", "url": "{base}/mcp" } } }`.
- **Zed**: Settings, AI, MCP Servers, Add Remote Server, URL `{base}/mcp`, no `Authorization` header.
- **Codex, goose, opencode**: add `{base}/mcp` as a remote (Streamable HTTP) MCP server with OAuth.

The agent usually starts with `whoami`, then `shapes` and `types` to learn what is there, then `find`, `browse` and `read`, and writes with `create_resource`, `replace_resource`, `update_facts` and `delete_resource`. A refused tool call carries the same codes as the table above, and an approval link to show the person.

## 9. Add a kind

When the person needs data that no shape covers, an agent can publish a new kind for them. Reuse first, as in step 1: data of a shared kind works with more apps. Draft a new kind only when no listed shape fits, even loosely.

For a package with descriptions, named examples and skills, written in the app's `hypersona.json` and tried as a draft before release, follow the shape skill instead: `skills/hypersona-shapes/SKILL.md` in this package. The steps below publish a small kind over MCP.

1. The person needs a developer name. Without one, `check_package` answers with a link to the developer area; give it to them and wait.
2. Draft the package. Take its class and fields from a shared vocabulary, schema.org first: "Pick the vocabulary" in the shape skill lists the common ones and how to find others on ohi.dev. The package IRI is the person's own ShapeHub address for it, which ends in `/{developer}/{slug}` with their developer name: `https://shapehub.org/{developer}/{slug}` on the hosted service. Every IRI the package defines is that address followed by `/{version}#{Name}`, or `check_package` answers `iri_outside_package`. Once published, the shape can also be named in the `@{version}#{Name}` form, as tools and data do. The older address `{base}/shapes/{developer}/{slug}` names the same package and is accepted too. When the package names another address, `check_package` answers with the one to use.
3. Call `check_package` with the Turtle until `ok` is true. Fix each error it names; hints are advice.
4. Call `publish_package` with the same Turtle. The answer has `status` `approval_needed` and an `approvalUrl`. Give the person the link. They approve every publish.
5. After they approved, call `publish_package` again with the same Turtle: `status` is `published`. Then `create_resource` with the new shape IRI. If the tool asks for access, show the person that link too.

A published version never changes; publish a fix as a new version, and a change of class or parent, a shape that goes, a field that gets another type, another path, several values instead of one (or the reverse) or a longer minimum length, or a required field that goes, becomes optional, is new, or was optional before, as a new major version. Until Hypersona reviews the package, `shapes` and the catalog do not list it, but anyone with a shape's address can use it at once.

A worked example, a reading log for developer name `noor`:

```turtle
@prefix hsd:    <https://hypersona.org/sdk/domain#> .
@prefix rdfs:   <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd:    <http://www.w3.org/2001/XMLSchema#> .
@prefix schema: <https://schema.org/> .
@prefix log:    <https://shapehub.org/noor/reading-log/1.0.0#> .

<https://shapehub.org/noor/reading-log> a hsd:Package ;
    hsd:slug "reading-log" ;
    hsd:packageVersion "1.0.0" ;
    rdfs:label "Reading log" ;
    hsd:contains log:Reading .

log:Reading a hsd:Shape ;
    rdfs:label "Reading" ;
    hsd:targetClass schema:ReadAction ;
    hsd:property log:Reading-title, log:Reading-finished .

log:Reading-title a hsd:Property ;
    rdfs:label "title" ;
    hsd:path schema:name ;
    hsd:datatype xsd:string ;
    hsd:minCount 1 ;
    hsd:maxCount 1 .

log:Reading-finished a hsd:Property ;
    rdfs:label "finished" ;
    hsd:path schema:endTime ;
    hsd:datatype xsd:date ;
    hsd:maxCount 1 .
```

Then `create_resource` with `shape` `https://shapehub.org/noor/reading-log@1.0.0#Reading`, `mediaType` `text/turtle` and content `<> a <https://schema.org/ReadAction> ; <https://schema.org/name> "Middlemarch" .` (`<>` is the new resource itself)

## 10. Share with someone

An app never shares by itself. It asks, and the person checks and confirms on a page of Hypersona. Show a Share button where a thing is open, with a field for a handle.

```ts
import { findHandle, shareOutcome } from '@hypersona-org/sdk'

// As the person types: say whether the handle exists. One answer for every miss, so say "No one uses @x".
const found = await findHandle(typed, { issuer: '{base}' })

// On Share: keep a new state of your own (required), then send the person to the page Hypersona answers.
const state = crypto.randomUUID()
sessionStorage.setItem('share-state', state)
const { approval } = await client.share({
  things: [{ collection: listAddress }], // or { item }, or { kinds: [shape IRIs] }
  to: found?.subject,                    // leave out to let the person type it there
  change: false,                         // true suggests "Can change"; the person decides, and the page may offer looking only
  returnTo: '{one of your registered redirect addresses}',
  state,
})
location.assign(approval)

// Back at returnTo: use the state up and clear the address bar before reading, so a reload says nothing again.
const back = new URL(location.href)
if (back.searchParams.has('outcome')) {
  const state = sessionStorage.getItem('share-state')
  sessionStorage.removeItem('share-state')
  history.replaceState(null, '', back.pathname)
  try {
    if (shareOutcome(back.href, { issuer: '{base}', state })?.outcome === 'sent') showToast('Shared. They see it once they accept.')
  } catch {
    // Another server, another state or none kept: not this person's answer. Say nothing.
  }
}
```

- Name only what the app's own grant reads; anything else refuses the whole ask with a plain 404. At most 20 things, 5 asks waiting and 30 an hour (429 with `retryAfter`).
- Never take an email address: Hypersona writes to nobody an app picks. The way back says only `sent` or `cancelled`, never who or what.
- What the app shared: `await client.sharedByMe()` answers `{ permission, shared: [{ to: { handle }, state, things }], more }` with the shares it started, read again each time (`to` only when the person kept the handle the app filled in and the other person still shows it, so say "Shared with someone else" without it; an app that shows who things are shared with passes `shareRecipients: true` to `new OAuthSession`, and only then: the connect page asks the person, `permission` says whether they allowed it, and `to` is then also there for a handle they picked themselves, from then on, never for an email address; `rights` are `look`, `change`, `add`, `remove`; `state` is `waiting` or `accepted`, and a refusal stays `waiting`, so never show it as "not seen yet"; with `more` the oldest are left out, so a missing share is not a stopped one). What others share with the person: `await client.sharedWithMe()` answers `{ permission, shared: [{ storage, from: { handle }, things }] }` (handles in the two lists come without `@`, `findHandle` answers them with it); a collection or item may carry the sharer's `title` (show it as text, and have a fallback when it is absent). Pass `sharedWithMe: true` to `new OAuthSession` in an app that uses this, and only there: the connect page then asks the person whether the app may. `permission` is false until they say yes; show a button then that runs `start({ review: true })`, which shows the question again.
- To open a shared storage, give it a visit token: `const other = createClient({ storage, auth: session.visit(storage) })`. Reads, and changes where the sharer allowed them, go through it; a stopped share closes the next read with a 404, and signing out ends the visit. With `multiplePersonas` use the entry's own `persona.visit(storage)` with what `createClient(persona).sharedWithMe()` lists. People share with the person, not with one persona, so the same thing can be in the list of every entry: show it once. Read a shared list with `other.shape(Todo, { anywhere: true }).in(collection)`: a plain `other.shape(Todo)` looks for a home folder on their storage and answers 404.

## Check your work

- The app's records use a shape from `{base}/shapes`, or one the person approved publishing, and you can name it.
- The Connect button reads "Connect with Hypersona", and a second press while waiting does nothing.
- Coming back from Hypersona removes `code` and `state` from the address bar.
- Saying no on the consent screen shows a message, not a crash.
- A 403 or 404 with a denial code shows the server's sentence, and the app keeps working.
- A 422 shows which field is wrong.
- No token in the console, the address bar, or a commit.
- A Share button sends the person to Hypersona to confirm, and coming back shows the outcome once.
