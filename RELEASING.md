# Release the SDK to npm

Mode: how-to. This publishes `@hypersona-org/sdk` from this repository to npm. Publishing is Laurens's decision, so every step that publishes is his. Read in code at [`.github/workflows/release.yml`](.github/workflows/release.yml), [`package.json`](package.json) and [`scripts/prepublish-check.mjs`](scripts/prepublish-check.mjs).

release-please keeps a release pull request open on `main`. Merging it tags `vX.Y.Z`, makes a GitHub release and, in the same Release workflow run, runs the publish job in the GitHub environment `npm`. The job refuses a run not started by `laurensdeb` (for a merge, the account that merged), a run not on `main`, a tag that is not `vX.Y.Z`, a tag whose commit is not on `main` and a tag that does not name the version in `package.json`. It runs the prepublish check and `npm test`, then only stages the version (`npm stage publish`): nothing is public until Laurens approves it on npm with his second factor, which no workflow token or agent session can do. npm trusts the workflow through trusted publishing, so no npm token exists anywhere, and it adds a provenance statement because this repository is public. Agent sessions act on GitHub as `laurensdeb`, so the account check does not keep them out; they never merge a release pull request, create `v*` tags or start the Release workflow.

## Once: npm and GitHub

1. On npmjs.com, two-factor authentication with a security key or passkey, for authorization and writes. No access token.
2. In this repository, Settings, Environments, `npm`: deployment branches `main` only, no tag rule; required reviewer `laurensdeb`.
3. On npmjs.com, the package, Settings, Trusted Publisher, GitHub Actions: organization `hypersona-org`, repository `sdk`, workflow filename `release.yml`, environment `npm`. Permissions: only `npm stage publish` (the default). The one file serves both the release and a re-run, so one trusted publisher is enough. Remove the old publishers for `thundr-be/hypersona-app`.
4. Publishing access: "Require two-factor authentication and disallow tokens".

npm lets a new trusted publisher configuration expire when it has no successful publish within 2 days of being saved. If the first release comes later than that, save it again before merging the release pull request.

## Where release-please starts

Versions up to 0.8.0 were released from `packages/sdk` in thundr-be/hypersona-app, with tags `sdk-vX.Y.Z` there. This repository holds that history without the tags, so `release-please-config.json` names the 0.8.0 release commit as `last-release-sha` and `.release-please-manifest.json` starts at 0.8.0. The first release pull request lists only the commits after it. The first release from here is 0.9.0, forced by `release-as` because the commits since 0.8.0 are build and docs changes. release-please opens no pull request while the changelog would be empty, so `docs` (the skills ship in the package) and `build` (what the package contains) show in the changelog as Documentation and Package. Once 0.9.0 is out, remove `release-as` and `last-release-sha`: release-please then finds the release by its tag.

## Every version

1. Merge changes with Conventional Commits. Before 1.0.0, a `feat` raises the minor version, a `fix` the patch, and a breaking change (`!`) the minor too.
2. release-please keeps the pull request "chore(main): release X.Y.Z" up to date: `version` in `package.json` and `package-lock.json`, and a new section in `CHANGELOG.md`. Read the changelog and edit it on the branch if a line needs plain words.
3. Merging it is your decision. Watch Actions, Release: the publish job waits for your approval of the `npm` environment, then stages the version.
4. If the publish failed (npm down, an expired trusted publisher), fix the cause and publish the same tag again: Actions, Release, Run workflow on `main`, tag `vX.Y.Z` (or `gh workflow run release.yml --ref main -f tag=vX.Y.Z`).
5. Approve the staged version: on npmjs.com, the package's staged versions, or `npm stage list @hypersona-org/sdk` then `npm stage approve <stage-id>` (npm 11.15.0 or later). `npm stage reject <stage-id>` drops it.
6. The developer docs (hypersona-org/developer-docs) pin the SDK version: its Dependabot pull request brings the new API reference, skills and shape feature table to developer.hypersona.org.

To keep others from creating `v*` tags, add a tag ruleset for `v*` in Settings, Rules, Rulesets that only you and GitHub Actions may bypass (release-please creates the tag).

## Rename the package

The rename is one pull request; the command is in [DEVELOPING.md](./DEVELOPING.md). On npm, publish the new name by hand, set its trusted publisher, then run `npm deprecate @hypersona-org/sdk "Moved to {new name}"`.
