# @hypersona-org/sdk

The TypeScript SDK for [Hypersona](https://hypersona.org/). It lets your app keep its data in the person's own Hypersona instead of in a database of yours. The person connects with one button and approves the kinds of data your app asks for. Your app then reads and writes typed records, and the person's other apps and AI agents see the same records.

```shell
npm install @hypersona-org/sdk
```

Node 22.12 or later, or a current browser. ESM with TypeScript types. Apache-2.0.

## Connect a page and store a to-do

This page shows the Connect with Hypersona button, and once the person has connected, stores a to-do and lists what is there. It assumes you have [registered your app](https://developer.hypersona.org/apps/register/), which gives you its client ID.

```html
<hypersona-connect></hypersona-connect>

<script type="module">
  import { OAuthSession, createClient } from '@hypersona-org/sdk'
  import { todoShape } from '@hypersona-org/sdk/todo'
  import '@hypersona-org/sdk/connect'

  const base = 'https://app.hypersona.org'
  const session = new OAuthSession({
    issuer: base,
    clientId: `${base}/clients/<developer name>/<app link name>`,
    redirectUri: `${location.origin}/`,
    store: localStorage,
    access: {
      datatypes: ['https://shapehub.org/hypersona/todo@1#Todo'],
      actions: ['read', 'create'],
      purpose: 'Keep your to-dos in your own Hypersona',
    },
  })

  // The button sends the person to Hypersona to pick a persona and approve.
  document.querySelector('hypersona-connect').session = session

  async function start() {
    // Back on your page, finish the connection.
    if (new URL(location.href).searchParams.has('state')) {
      await session.complete(location.href)
      history.replaceState(null, '', location.pathname)
    }

    const connection = session.connection()
    if (connection) {
      // The client takes the server and the persona from the storage address.
      const todos = await createClient({ storage: connection.storage, auth: session }).shape(todoShape)
      await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
      console.log(await todos.list())
    }
  }

  start().catch(console.error)
</script>
```

Load it through a bundler such as Vite: the main entry depends on `jsonld` and `n3`. The `await`s sit in a function because a bundler's default build, such as Vite's, refuses `await` at the top level of a module. Hypersona checks the to-do against the shared `todo` shape before it stores it, and the person sees your app's write in their activity.

`todo@1#Todo` asks for every 1.x version of the kind, which is what the person's approval covers whichever version you name. So the line stays the same when you move to a newer 1.x. `todoShape` is the binding of one version, the newest 1.x when this SDK was released. For any other kind, `npx hypersona add` writes such a binding into your project.

When Connect cannot start, for example because this page's address is not one of the app's redirect URIs, the element shows one line under the button that says what failed, names the page and links to your apps on Hypersona. Listen for `hypersona-connect-error` and call `preventDefault()` to show your own message instead; the event's `detail.problem.text` holds the same sentence. When Hypersona refused the request, that sentence ends with its reason, such as which kind it does not know. An `OAuthError` holds the reason alone in `description`.

In TypeScript, importing `@hypersona-org/sdk/connect` also types the element: `document.querySelector('hypersona-connect')` gives a `HypersonaConnectElement`, whose `session` you set without a cast.

For a complete app, [Build a to-do app with no backend](https://developer.hypersona.org/learn/todo-app/) runs the open-source [To-do app](https://github.com/hypersona-org/todo-demo), about 150 lines on this SDK.

## Keep a copy on the device

Most apps want their data to show at once and to work offline. `openSync` keeps one kind on the device: changes show immediately, are stored in the background, wait while the device is offline, and changes other apps and agents make arrive as they happen. On a device with no copy yet, rows show as they arrive, and `ready` resolves once all are there. Kinds arrive in the order you open them, so open first what your screen shows first. It is built on TanStack DB, so install `@tanstack/db` and `@tanstack/offline-transactions` next to the SDK.

```js
import { openSync } from '@hypersona-org/sdk/sync'

const todos = openSync(createClient({ storage: connection.storage, auth: session }), todoShape, { container: 'To-dos' })
await todos.ready
todos.insert({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
```

## Work in several personas

A person can keep work and home apart in two personas. An app that shows both side by side asks for that with `multiplePersonas: true`. `session.personas()` then lists every persona the app is connected to, each with a connection of its own:

```js
const session = new OAuthSession({ issuer: base, clientId, redirectUri, store: localStorage, access, multiplePersonas: true })

for (const persona of session.personas()) {
  const todos = await createClient(persona).shape(todoShape)
  console.log(persona.name, await todos.list())
}
```

Switching to another persona is choosing another entry, so it sends nothing. `session.start({ persona: 'ask' })` lets the person add one, and the session fires `personas-changed` when one comes or goes. Without the option an app works in one persona.

How many the person can pick at once depends on the server. One that says `multiple_personas_supported` in its metadata shows a switch for each persona on the approval page. https://app.hypersona.org does not offer that yet (December 2026): there each approval is for one persona, so the list starts with one entry. `start({ persona: 'ask' })` then opens the page where the person switches the app to another persona, and the session adds that one to the list and keeps the first. The code above is the same for both.

## Act while the person is away (a service)

A server of yours, such as one that writes a digest each morning, can work on a person's data with nobody signed in. It signs in with its own key, once the person allowed that. [Work while the person is away](https://developer.hypersona.org/how-to/sign-in-as-a-service/) shows every step; in short:

1. Host your [client ID document](https://developer.hypersona.org/reference/client-id-document/) yourself, and add its own address as `id` and your public key under `authentication`.
2. Ask when the person connects: pass `whileAway: true` next to `access` to `OAuthSession`. The connect screen then has a step with the switch "Works while you're away". Finish the connection on your server and keep `connection().storage`. Never take a storage address from a browser: your server would work on the data of whoever's address it was given.
3. Read and write with a `ServiceSession`:

```js
import { ServiceSession, createClient } from '@hypersona-org/sdk'

const session = new ServiceSession({
  issuer: 'https://app.hypersona.org',
  clientId: 'https://digest.example/client.json', // your client ID document
  storage,                                        // connection().storage, kept when the person connected
  key: privateJwk,                                // P-256 or P-384, from your server's secret store
  keyId: 'key-1',                                 // the key's id in the document: https://digest.example/client.json#key-1
})
const client = createClient({ storage, auth: session })
```

The session signs a one-minute token, exchanges it for a 5-minute token to that one storage, and renews it when needed. It throws an `OAuthError` with code `invalid_grant` when the person did not allow this, stopped it, disconnected your app, or their access ended. One network address gets 60 tokens a minute, so when `error.status` is 429, wait and try that person again. Keep the private key on the server: never ship it to a browser.

## Use any kind from ShapeHub

The package ships a binding for `todo`, the newest 1.x when it was released. For a version you pin yourself, or any other kind, such as calendar events, the `hypersona` command line writes the types and the binding from what ShapeHub serves:

```shell
npx hypersona init              # starts hypersona.json
npx hypersona search calendar   # finds packages on ShapeHub
npx hypersona add calendar      # adds it at ^ its newest version, pins it in hypersona.lock.json
```

`add` prints the outcome first, then what it changed, then what comes next:

```text
✓ Added calendar ^1.0.0  1.2s
  resolved to 1.0.0, 1 kind added
  + Event  src/kinds/Event.ts
  ~ hypersona.json
  + hypersona.lock.json  commit it

Next: import { eventShape } from './kinds/Event.js', then client.shape(eventShape)
```

In a terminal the same words come with colour, a spinner while it waits on ShapeHub, and a link to the docs page for the step. In CI, in a pipe or when a coding agent runs it, the output is plain; `--plain`, `--no-color` (or `NO_COLOR`) and `--quiet` choose that yourself, and `--json` prints one JSON object. Run in a terminal with no flags, `init` asks whether you publish a package of your own.

The same command line checks and publishes a shape package of your own, with a publish key you make at `/admin/developer/publish-keys` on Hypersona. In a build, the [ShapeHub GitHub Action](https://github.com/hypersona-org/shapehub-action) runs it for you. `npx hypersona help` lists every command, and `npx hypersona help <command>` explains one.

## Show repeating events on the right days

A repeating event is one document with its repeat rule as text. `occurrences` turns the rule into dates for the range you show, so your app shows the event on the same days as every other app. It keeps the event's hour when the clocks change, leaves out skipped times, and puts an all-day event on the same day in every time zone.

```js
import { occurrences } from '@hypersona-org/sdk/recurrence'

const january = { from: new Date(2027, 0, 1), to: new Date(2027, 1, 1) }
for (const { start } of occurrences(event, january)) console.log(event.summary, start)
```

## Share with someone

`findHandle('@sam', { issuer })` looks a person up by their handle. `client.share({ things, to, returnTo, state })` asks the person to share a document, a collection or kinds with them and answers the Hypersona page to send them to: nothing is shared until they confirm there. `state` is required: `shareOutcome(location.href, { issuer, state })` reads the way back (`sent` or `cancelled`) and takes none without the state the app kept, so use the kept state up and clear the address bar before reading it. `change: true` only suggests change; the page may offer looking only. `client.sharedByMe()` answers `{ permission, shared, more }` with the shares the app started, each with `state` (`waiting` or `accepted`; a refusal stays `waiting`), rights `look`, `change`, `add` and `remove`, and `to` when the person kept the handle the app filled in and the other person still shows it. To see every handle the person shares with from the app, pass `shareRecipients: true` to the session: the consent screen then asks them, `permission` says whether they allowed it, and a yes counts for what they share from then on, never for an email address. `more` is true when the oldest shares were left out. `client.sharedWithMe()` lists what others share with the person, once they allow it: pass `sharedWithMe: true` to the session so that the consent screen asks them, and leave it out in an app that does not use it (handles in both lists come without the `@` that `findHandle` puts in front), and `createClient({ storage, auth: session.visit(storage) })` opens one of those storages with a short visit token, which signing out ends (with `multiplePersonas`, `persona.visit(storage)` for what is shared with that persona). On that storage read with `shape(Todo, { anywhere: true }).in(collection)`: a plain `shape(Todo)` looks for a home folder there and answers 404.

## Let a coding agent do it

The package ships two agent skills. `skills/hypersona/` teaches a coding agent such as Claude Code to add Hypersona to an app; `skills/hypersona-shapes/` teaches it to write a shape package. In Claude Code or Codex, install the Hypersona plugin from the `hypersona-org/plugins` marketplace for both skills and the Hypersona MCP server. With any other agent, run `npx skills sync` in a project that has the SDK installed. Then ask your agent for the app you want.

## What the server decides

- **The server checks every write.** A generated type describes the JSON, and a binding grants nothing. Hypersona checks each write against the shape and the person's grant, and may answer `422` or `403`.
- **Refusals are typed.** A refused request throws an `LwsError` with the server's `status`, its `code` (a denial code, or another documented one such as `quota_exceeded`), the problem's `type` and `retryAfter`, and a message you can show the person. A read the grant does not cover is a plain `404`.
- **Tokens stay with Hypersona.** The SDK sends the token only to the Hypersona service, never with the browser's cookies, and no error message contains a token or a code.

## Documentation

[developer.hypersona.org](https://developer.hypersona.org/) has the rest: [How Hypersona works](https://developer.hypersona.org/how-it-works/) for the model, the guides under TypeScript SDK for each part above, and the [TypeScript SDK reference](https://developer.hypersona.org/reference/typescript-sdk/) and [TypeScript API](https://developer.hypersona.org/reference/api/) for every option, error and limit.

## Phone apps

A Kotlin client for Android and iPhone is being built in [`kotlin/`](https://github.com/hypersona-org/sdk/tree/main/kotlin). It is not published yet.

## Support and changes

Questions and problems: support@hypersona.org. What changed in each version is in `CHANGELOG.md` in the package. The SDK is below 1.0, so a minor version can still change the API. Working on the SDK itself is described in [DEVELOPING.md](https://github.com/hypersona-org/sdk/blob/main/DEVELOPING.md).
