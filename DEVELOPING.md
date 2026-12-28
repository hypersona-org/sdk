# Working on the SDK

This page is for people who work on `@hypersona-org/sdk` in this repository. People who use the package start at [README.md](./README.md) and the [developer documentation](https://developer.hypersona.org/).

```bash
npm ci
npm run lint        # ESLint (typescript-eslint, type-aware; eslint.config.js)
npm test            # typecheck, lint, build, vitest, plain-JS import test, pack contents
npm run generate    # rewrite src/generated/ (the Connect assets and the todo binding)
npm run generate:support  # rewrite the shape feature table in SHAPE-FEATURES.md from the typegen tests
npm pack            # the tarball an outside developer would install
```

`packages/hypersona` is a second npm package, the plain name `hypersona`: one file, `hypersona.js`, that runs this package's `hypersona` command, so that `npx hypersona` works before the SDK is installed. It has no build and no dependency but this SDK at exactly the same version, which release-please writes on each release (`extra-files` in `release-please-config.json`); `test/hypersona-package.test.ts` checks the versions, the packed files and that it runs the command with the same output and exit code. [RELEASING.md](./RELEASING.md) publishes both.

CI runs `npm test` and the generated-module check (`.github/workflows/ci.yml`), and SonarQube Cloud analyses every pull request and every push to `main` (`.github/workflows/sonar.yml`, project `hypersona-org_sdk` in the `hypersona-org` organization, settings in `sonar-project.properties`) with the coverage of `npm run coverage`. The analysis is secretless: the workflow trades its GitHub OIDC token for a short-lived SonarQube Cloud token, so the repository holds no Sonar token. Pull requests from forks get no OIDC token and skip it.

`kotlin/` is the client for Android and iPhone, a separate Gradle project that npm never packs. [kotlin/README.md](./kotlin/README.md) says how to build and test it.

`src/generated/todo.ts` and `src/generated/connect-assets.ts` are checked in, and CI fails if regenerating them changes them. `assets/connect-glyph-*.svg` are the source of the Connect glyphs; the developer docs site serves copies under `brand/` and its tests check them against the installed package. `fixtures/todo-1.0.0/status-1.0.0.jsonld` and `fixtures/skills/pantry-1.0.0.ttl` are copies of files in the server repository (thundr-be/hypersona-app): the shipped `todo` status concepts, which never change, and the package the shape skill writes, which the server's `PackagePublishingTest` checks. When the shape skill's Turtle changes, regenerate the second with `WRITE_GOLDEN=1 npx vitest run test/shapes-skill.test.ts` and copy it to the server repository too. `fixtures/` and `test/fake-*.ts` are labelled fixtures: passing tests are no evidence about a deployed server. `src/rdf.ts` and `test/fake-hypersona.ts` are copies of the demo's files.

`ServiceSession` (`src/oauth.ts`) is the client for a server that works while the person is away; the [guide](https://developer.hypersona.org/how-to/sign-in-as-a-service/) shows how an app uses it. It signs a JWT with the service's own key, as the LWS suite `lws10-authn-ssi-cid` describes, and exchanges it for a five-minute token to one storage. Its fields are `#private`, because a server logs its objects: a TypeScript `private` field would print the key. `test/service.test.ts` checks that, with a key it makes itself and a fake token endpoint. To try a change against a real server, the client ID document needs an `https` address with a public IP address that the server can reach: it refuses private addresses and `localhost`.

The npm name is `@hypersona-org/sdk` (THU-581) and may change again before the beta ends. To rename it, replace the name everywhere in the repository (this also covers `package.json` and `package-lock.json`), then regenerate the API reference:

```bash
git grep -lI '@hypersona-org/sdk' -- ':!CHANGELOG.md' | xargs sed -i 's#@hypersona-org/sdk#{new name}#g'
```

The developer docs (hypersona-org/developer-docs), the demo apps and the server's web app name the package too, each in its own repository.

`test/package-name.test.ts` fails while any file in this package still names another `@…/sdk`.

Publishing is an owner decision. The first version went out by hand. release-please gives the SDK its own version, changelog and release pull request; merging it (Laurens's call) tags `vX.Y.Z` and stages it on npm through the publish job of `.github/workflows/release.yml` until he approves it there. `npm publish` runs `scripts/prepublish-check.mjs` and `npm test` first; the check stops while `private` is set, `bugs` is missing, or the changelog does not name the version. Steps: [RELEASING.md](./RELEASING.md).
