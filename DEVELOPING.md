# Working on the SDK

This page is for people who work on `@hypersona-org/sdk` in the Hypersona repository. People who use the package start at [README.md](./README.md) and the [developer documentation](https://developer.hypersona.org/).

```bash
npm ci
npm run lint        # ESLint (typescript-eslint, type-aware; eslint.config.js)
npm test            # typecheck, lint, build, vitest, plain-JS import test, pack contents
npm run generate    # rewrite src/generated/ (the Connect assets and the todo binding)
npm run generate:support  # rewrite the shape feature table in the docs reference page from the typegen tests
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
