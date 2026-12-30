# AGENTS.md

Guidance for coding agents (Claude Code reads it through `CLAUDE.md`) and for people new to this repository.

## What this is

`@hypersona-org/sdk` on npm, Apache-2.0: the TypeScript client for Hypersona, a personal data store ("Hypersona exists so a person, not an app or an agent, owns their typed data"). It holds the client (LWS reads and writes, OAuth with PKCE, offline-first sync on TanStack DB), the Connect with Hypersona button, typegen for ShapeHub shapes, the `hypersona` command line and the agent skills under `skills/`. Users start at [README.md](README.md) and https://developer.hypersona.org/. Work on the code starts at [DEVELOPING.md](DEVELOPING.md).

| Repository | What it is |
| --- | --- |
| [hypersona-app](https://github.com/thundr-be/hypersona-app) (private) | The server, one Quarkus process with LWS, MCP, ShapeHub and the OAuth authorization server, plus the admin app and the website. Holds the product docs, owner decisions and roadmap under `docs/engineering/`. |
| sdk (this one) | The TypeScript SDK, released with release-please. Moved here from hypersona-app `packages/sdk` with its history in December 2026; PR numbers in older commit messages point at `thundr-be/hypersona-app`. |
| [developer-docs](https://github.com/hypersona-org/developer-docs) | developer.hypersona.org. It builds the API reference, the skills endpoint and the shape feature table from the pinned version of this package. |
| [sdk.rdf](https://github.com/hypersona-org/sdk.rdf) | Java RDF SDK used by the server. |
| [hypersona-design-system](https://github.com/thundr-be/hypersona-design-system) | Vue 3 components, `@thundr-be/hypersona-ui`. |

The demo apps (Folio, Chronicle, Recall, Pulse, the to-do and cookbook demos) and the coding-agent plugin live in other hypersona-org repositories and install this package from npm.

`kotlin/` holds the Kotlin client for Android and iPhone, with its own version, commands and CI: see [kotlin/README.md](kotlin/README.md). It is not published, and it is not part of the npm package.

## Commands

```bash
npm ci
npm test               # typecheck, lint, build, vitest with coverage, plain-JS import, tarball contents
npm run histories      # a long round of random histories of offline sync (DEVELOPING.md); npm test plays a fixed set
npm run generate       # rewrite src/generated/; CI fails when it changes anything
npm run generate:support  # rewrite the table in SHAPE-FEATURES.md
```

CI (`.github/workflows/ci.yml`) runs the same on Node 24.20.0, on GitHub-hosted runners: this repository is public, so it never uses the homelab runners. `.github/workflows/sonar.yml` runs SonarQube Cloud (project `hypersona-org_sdk`, settings in `sonar-project.properties`) on every pull request and push to `main`, with the coverage of `npm run coverage`. It is secretless: it signs in with the workflow's GitHub identity, so the repository holds no Sonar token.

## Rules

The full rules are the [working agreement](https://github.com/thundr-be/hypersona-app/blob/main/docs/engineering/reference/working-agreement.md) (private). The ones that matter most here:

- One pull request per slice, branched from current `main`, with acceptance criteria and what ran in the body. Conventional Commits; a breaking change to the public API needs a `!` commit and an independent review.
- A change the server needs lands in hypersona-app; a change here that depends on new server behaviour waits until that server version is live on app.hypersona.org.
- Docs are part of the change: README, DEVELOPING, the skills under `skills/`, and the page in hypersona-org/developer-docs that describes the behaviour (a second pull request there, linked from this one). A reviewer blocks a pull request whose docs do not match.
- Merging needs green checks on the head, re-read right before the merge, and a squash merge with the SHA guard. Anything beyond a mechanical change needs an independent review PASS on the exact head SHA. No self-approval, no auto-merge, no admin override.
- Merging the release pull request publishes to npm: Laurens decides, and approves the staged version on npm ([RELEASING.md](RELEASING.md)). Agents never merge it, create `v*` tags or start the Release workflow.
- Workflow permissions, runner choice, the `npm` environment and the npm trusted publisher are Laurens's.
- Never weaken, skip or delete a test to get green. Say what ran and what did not.
- Synthetic data only. Write keys as `hs_...`. Never read or print secrets or tokens. Print `https://app.hypersona.org` where a reader types the address.
- Work items are on Hypersona's own private board (`HYP-` numbers; work from before 31 December 2026 also carries a `THU-` number), never in GitHub issues.
