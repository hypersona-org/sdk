# hypersona

The `hypersona` command line for [Hypersona](https://developer.hypersona.org/), the personal data store your apps and agents share. This package holds nothing else: it runs the command from [`@hypersona-org/sdk`](https://www.npmjs.com/package/@hypersona-org/sdk) of the same version, so that `npx hypersona` works in a project that does not have the SDK yet.

```shell
npx hypersona search calendar   # finds packages on ShapeHub
```

In an app, install the SDK. It brings the same command, and `npx hypersona` then runs the installed one:

```shell
npm install @hypersona-org/sdk
npx hypersona add calendar      # writes the types and the binding for a kind
```

Do not add this package to an app next to the SDK: both provide the `hypersona` command.

Guides and reference: https://developer.hypersona.org/. Licence: Apache-2.0.
