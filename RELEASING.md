# Release the SDK to npm

Mode: how-to. This publishes `@hypersona-org/sdk` from this repository to npm, and with it `hypersona` (`packages/hypersona`), the plain name whose only file runs the SDK's `hypersona` command, so that `npx hypersona` works in a project without the SDK. Publishing is Laurens's decision, so every step that publishes is his. Read in code at [`.github/workflows/release.yml`](.github/workflows/release.yml), [`package.json`](package.json) and [`scripts/prepublish-check.mjs`](scripts/prepublish-check.mjs).

release-please keeps a release pull request open on `main`. Merging it tags `vX.Y.Z`, makes a GitHub release and, in the same Release workflow run, runs the publish job in the GitHub environment `npm`. The job refuses a run not started by `laurensdeb` (for a merge, the account that merged), a run not on `main`, a tag that is not `vX.Y.Z`, a tag whose commit is not on `main` and a tag that does not name the version in `package.json`. It runs the prepublish check and `npm test`, then only stages the version (`npm stage publish`), first of the SDK, then of `hypersona` at the same version: nothing is public until Laurens approves it on npm with his second factor, which no workflow token or agent session can do. npm trusts the workflow through trusted publishing, so no npm token exists anywhere, and it adds a provenance statement because this repository is public. Agent sessions act on GitHub as `laurensdeb`, so the account check does not keep them out; they never merge a release pull request, create `v*` tags or start the Release workflow.

## Once: npm and GitHub

1. On npmjs.com, two-factor authentication with a security key or passkey, for authorization and writes. No access token.
2. In this repository, Settings, Environments, `npm`: deployment branches `main` only, no tag rule; required reviewer `laurensdeb`.
3. On npmjs.com, the package, Settings, Trusted Publisher, GitHub Actions: organization `hypersona-org`, repository `sdk`, workflow filename `release.yml`, environment `npm`. Permissions: only `npm stage publish` (the default). The one file serves both the release and a re-run, so one trusted publisher is enough. Remove the old publishers for `thundr-be/hypersona-app`.
4. Publishing access: "Require two-factor authentication and disallow tokens".

5. For `hypersona`, once, before the first release that carries it: npm sets a trusted publisher only on a package that exists, so publish its first version by hand from your machine (`cd packages/hypersona && npm publish`, with your second factor; it holds the version in its `package.json`, which depends on that SDK version), then steps 3 and 4 for it: the same organization, repository, workflow file and environment.

npm lets a new trusted publisher configuration expire when it has no successful publish within 2 days of being saved. If the first release comes later than that, save it again before merging the release pull request.

## Where release-please starts

Versions up to 0.8.0 were released from `packages/sdk` in thundr-be/hypersona-app, with tags `sdk-vX.Y.Z` there. This repository holds that history without those tags. The first release from here was 0.9.0 (9 December 2026, tag `v0.9.0`); release-please now finds the last release by its tag. `docs` (the skills ship in the package) and `build` (what the package contains) show in the changelog as Documentation and Package, because both change what people install.

## Every version

The prepublish check also reads the newest `todo` 1.x from ShapeHub (`https://shapehub.org/hypersona/todo@1` redirects to it) and stops the publish when the agent skill's worked example (`skills/hypersona/SKILL.md`, step 1) names an older version anywhere, when the binding behind `@hypersona-org/sdk/todo` (`src/generated/todo.ts`) is of an older version, or when ShapeHub cannot be read ([`scripts/skill-example.mjs`](scripts/skill-example.mjs)). The example is prose: when a new to-do version ships, update the version range, the pick and what the new version adds by hand, record the new version under `fixtures/` for `test/skill.test.ts`, and name it in the `generate` script of `package.json` and run `npm run generate`, in one pull request before the release.

1. Merge changes with Conventional Commits. Before 1.0.0, a `feat` raises the minor version, a `fix` the patch, and a breaking change (`!`) the minor too.
2. release-please keeps the pull request "chore(main): release X.Y.Z" up to date: `version` in `package.json` and `package-lock.json`, the version of `packages/hypersona` and its dependency on the SDK, and a new section in `CHANGELOG.md`. Read the changelog and edit it on the branch if a line needs plain words.
3. Merging it is your decision. Watch Actions, Release: the publish job waits for your approval of the `npm` environment, then stages the version.
4. If the publish failed (npm down, an expired trusted publisher), fix the cause and publish the same tag again: Actions, Release, Run workflow on `main`, tag `vX.Y.Z` (or `gh workflow run release.yml --ref main -f tag=vX.Y.Z`). When the SDK was staged and only `hypersona` failed, choose package `hypersona` (`-f package=hypersona`), since a version is staged only once. The run publishes the files of the tag, so this does not help when the cause is in a file of this repository, such as an outdated worked example: merge the fix, then merge the next release pull request. The version that failed then stays a tag and a GitHub release that npm never got.
5. Approve the staged versions: on npmjs.com, each package's staged versions, or `npm stage list @hypersona-org/sdk` and `npm stage list hypersona`, then `npm stage approve <stage-id>` (npm 11.15.0 or later). Approve the SDK first: `hypersona` depends on exactly that version. `npm stage reject <stage-id>` drops one.
6. The developer docs (hypersona-org/developer-docs) pin the SDK version: its Dependabot pull request brings the new API reference, skills and shape feature table to developer.hypersona.org.

To keep others from creating `v*` tags, add a tag ruleset for `v*` in Settings, Rules, Rulesets that only you and GitHub Actions may bypass (release-please creates the tag).

## Rename the package

The rename is one pull request; the command is in [DEVELOPING.md](./DEVELOPING.md). On npm, publish the new name by hand, set its trusted publisher, then run `npm deprecate @hypersona-org/sdk "Moved to {new name}"`.
