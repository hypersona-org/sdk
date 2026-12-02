# @hypersona-org/sdk

The TypeScript SDK for [Hypersona](https://hypersona.org/), a store for a person's own typed data. Your app asks for the kinds of data it needs, the person approves on Hypersona, and your app then reads and writes exactly what they approved. The server checks that on every request.

```shell
npm install @hypersona-org/sdk
```

Node 22 or later, or a current browser. ESM with TypeScript types. Apache-2.0.

## What is in the package

| Part | What it does | Import |
| --- | --- | --- |
| **Connect and sign in** | The Connect with Hypersona button and an OAuth session (PKCE, pushed requests, refresh tokens) that signs the person in and keeps them connected. | `@hypersona-org/sdk/oauth`, `@hypersona-org/sdk/connect` |
| **Typed data** | A client that lists, reads, creates, updates and removes documents of one shape as typed objects. | `@hypersona-org/sdk` |
| **Bindings from shapes** | TypeScript types and a runtime binding for any shape on ShapeHub, generated from its JSON Schema and JSON-LD context. A binding for the `todo` shape ships ready to use. | `hypersona add`, `hypersona pull`, `hypersona-typegen`, `@hypersona-org/sdk/todo` |
| **Offline sync** | A copy of one kind on the device: changes show at once, are stored in the background, wait while offline, and changes made elsewhere arrive as they happen. Built on TanStack DB. | `@hypersona-org/sdk/sync` |
| **Command line** | `hypersona` starts a `hypersona.json` manifest, searches ShapeHub, adds packages with a version range pinned in `hypersona.lock.json`, pulls bindings, and builds, checks and publishes your own shape package. Every command takes `--json`. | `npx hypersona help` |
| **Agent skills** | `skills/hypersona/` tells a coding agent how to add Hypersona to an app and how to connect agents over MCP; `skills/hypersona-shapes/` how to write a shape package. | `npx skills sync` links them from the installed package; `npx skills add https://developer.hypersona.org` installs them without it |

## Get started

This connects a web page and stores a to-do. It assumes you have [registered your app](https://developer.hypersona.org/apps/register/): its client ID is the address of its client ID document.

```html
<hypersona-connect></hypersona-connect>

<script type="module">
  import { OAuthSession } from '@hypersona-org/sdk/oauth'
  import '@hypersona-org/sdk/connect'
  import { createClient } from '@hypersona-org/sdk'
  import { todoShape } from '@hypersona-org/sdk/todo'

  const base = 'https://app.hypersona.org'
  const session = new OAuthSession({
    issuer: base,
    clientId: `${base}/clients/<developer name>/<app link name>`,
    redirectUri: `${location.origin}/`,
    store: localStorage,
    access: {
      datatypes: [todoShape.iri],
      actions: ['read', 'create'],
      purpose: 'Keep your to-dos in your persona',
    },
  })

  // 1. The button sends the person to Hypersona to pick a persona and approve.
  document.querySelector('hypersona-connect').session = session

  // 2. Back on your page, finish the connection.
  if (new URL(location.href).searchParams.has('state')) {
    await session.complete(location.href)
    history.replaceState(null, '', location.pathname)
  }

  // 3. Read and write typed data.
  const connection = session.connection()
  if (connection) {
    const persona = new URL(connection.storage).pathname.split('/')[2]
    const todos = await createClient({ base, persona, auth: session }).shape(todoShape)
    await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
    console.log(await todos.list())
  }
</script>
```

The main entry depends on `jsonld` and `n3`, so a browser app loads it through a bundler such as Vite. `@hypersona-org/sdk/oauth` and `@hypersona-org/sdk/connect` have no dependencies.

To keep the data on the device and work offline, open the same kind with `openSync`. It needs `@tanstack/db` and `@tanstack/offline-transactions` installed next to the SDK.

```js
import { openSync } from '@hypersona-org/sdk/sync'

const todos = openSync(createClient({ base, persona, auth: session }), todoShape, { container: 'To-dos' })
await todos.ready
todos.insert({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
```

For any other kind, let the command line set up the manifest and write the bindings:

```sh
npx hypersona init
npx hypersona search recipe
npx hypersona add todo        # todo at ^ its newest version, pinned in hypersona.lock.json, then pull
```

## Guides

The developer documentation at [developer.hypersona.org](https://developer.hypersona.org/) goes into each part.

- [Quickstart](https://developer.hypersona.org/start/quickstart/): sign in to the developer preview and connect an agent, with no code.
- [Store your first to-dos from an app](https://developer.hypersona.org/learn/store-your-first-to-dos/): a short tutorial with this SDK.
- [Connect with Hypersona](https://developer.hypersona.org/apps/connect/) and [Let people choose a persona](https://developer.hypersona.org/apps/choose-a-persona/): the button, the session and the consent screen.
- [Read and write typed data](https://developer.hypersona.org/apps/read-and-write/): collections, containers and what the store refuses.
- [React to changes](https://developer.hypersona.org/apps/notifications/): live updates and offline sync.
- [Make your first shape package](https://developer.hypersona.org/shapes/first-package/) and [Publish a shape package](https://developer.hypersona.org/shapes/publish/): your own kinds of data, the manifest and the `hypersona` commands.
- [Give your coding agent the Hypersona skill](https://developer.hypersona.org/agents/skill/): the skill in this package.
- [TypeScript SDK reference](https://developer.hypersona.org/reference/typescript-sdk/) and the [TypeScript API](https://developer.hypersona.org/reference/api/): every option, the errors and the limits.

## Good to know

- **The server decides.** A generated type describes the JSON only, and a binding grants nothing. The server checks each write against the shape and the person's grant, and may still answer `422` or `403`.
- **Refusals are typed.** A refused request is an `LwsError` with the server's `status` and denial `code`, and a message you can show the person as it is. A read the grant does not cover is a plain `404`.
- **Tokens stay with Hypersona.** The token goes only to the Hypersona service, never with the browser's cookies, and no error message contains a token or a code.

## Support and changes

Questions and problems: support@hypersona.org. What changed in each version is in `CHANGELOG.md` in the package.

The SDK is below 1.0, so a minor version can still change the API. Working on the SDK itself is described in `packages/sdk/DEVELOPING.md` in the Hypersona repository.
