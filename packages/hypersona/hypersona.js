#!/usr/bin/env node
// `npx hypersona` in a project without @hypersona-org/sdk installs this package, which runs the SDK's own command.
// The SDK's bin reads process.argv and sets process.exitCode itself, so loading it is all there is to do.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const manifest = require.resolve('@hypersona-org/sdk/package.json')
const { bin } = require(manifest)
await import(pathToFileURL(join(dirname(manifest), bin.hypersona)).href)
