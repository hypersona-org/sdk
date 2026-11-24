# Changelog

All notable changes to `@hypersona-org/sdk`. The package follows [semantic versioning](https://semver.org/). Before 1.0.0, a minor version may change the public API; each such change is listed here.

## 0.1.0 (unreleased)

The first version for developers outside the Hypersona team.

### Added

- Reads the LWS media types of the drafts of 23 Nov 2026 (THU-649, THU-650): `Lws` asks for container listings, type search pages and subscriptions as `application/ld+json; profile="https://www.w3.org/ns/lws/v1"` and for the storage description as `application/cid`, and still takes `application/lws+json` and `application/lws+cid` from a server that has not moved. `Member.format` comes from the first `representations` entry that names one, or from `format` on the member in the earlier form.
- `@hypersona-org/sdk/sync`: `openSync(client, binding, options)`, an offline-first copy of one shape on TanStack DB. Writes show at once and are stored in the background from an outbox, with `Idempotency-Key` on creates, `If-Match` on changes, a merge per property, and `conflict`, `failed` and `waiting` states the app can show. `batch(change)` makes several inserts and removes one write, stored in order: a write refused for good stops the ones after it, so a move never deletes the original while its copy is not stored. `@tanstack/db` and `@tanstack/offline-transactions` are optional peer dependencies.
- Live updates in `openSync` over the storage's LWS event stream (`live`, default on), with the checks of `refreshEvery` while no stream is open. Only the leading tab listens; a change to a held row is read alone; a renewed subscription replaces the old one on the server.
- `Lws.subscribe`, `Lws.listen` and `Lws.unsubscribe`: an `EventStreamSubscription` and its events, read with `fetch` so the access token goes along. `Storage.notifications`, and `collection.root` and `collection.notifications`, which `remember` keeps too.
- `CreateOptions.idempotencyKey` on `Lws.create`, `Lws.createContainer`, `collection.create` and `client.createContainer`, sent as `Idempotency-Key`.
- `collection.readIfChanged(resource, etag)` and `Lws.readIfChanged`: a conditional read with `If-None-Match`.
- `client.base` and `client.persona`.
- `@hypersona-org/sdk/connect`: the Connect with Hypersona button as a `<hypersona-connect>` element for any web page, with no framework. It matches `HConnectButton` in the Hypersona design system: label, colours, size, states and glyph. Give it an `OAuthSession` and it starts the connection. `attachConnect` gives the same behaviour to a plain `<button>`.
- `assets/connect-button.css` and the two glyph files, for a page with no JavaScript.
- `@hypersona-org/sdk/oauth`: the OAuth client on its own, with no dependencies, for a page without a bundler.
- `LwsError.code`: the denial code (`consent_required`, `insufficient_scope`, `invalid_token`, `invalid_client`, `login_required`, `invalid_target`) from the problem body or the `WWW-Authenticate` challenge, and the server's sentence for the person as the message.
- `skill/SKILL.md` and `skill/examples/`: an agent skill that tells a coding agent how to add Hypersona to an app and how to connect Claude, Claude Code and ChatGPT over MCP. Its first step is to pick a shape from ShapeHub and generate its binding before writing app code, with a to-do app that picks `todo` 1.2.0 as the worked example.
- Apache-2.0 licence, this changelog, a support contact (info@thundr.be), and the package metadata for npm. The package stays `private` until it is published.

### Changed

- **Breaking:** `Lws` sends `credentials: 'omit'`. The access token is an app's only credential; the browser's cookies for the Hypersona service are never sent.
- `openSync` no longer calls `onAuthRequired` once `close()` or `disconnect()` was called. A read sent before a Disconnect and refused after it made Folio Tasks end the session again, which dropped the pending request of the Connect the person had just started (THU-586).

### Already in the package before 0.1.0

`createClient` and typed shape collections, `Lws`, `OAuthSession` with PKCE and pushed authorization requests, `hypersona-typegen`, the `hypersona shapes` command, `@hypersona-org/sdk/validate` and the `todo` 1.0.0 binding.
