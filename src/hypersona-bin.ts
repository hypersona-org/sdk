#!/usr/bin/env node
import { runShapes } from './shapes-cli.js'

process.exitCode = await runShapes(process.argv.slice(2), {
  fetch,
  env: process.env,
  out: line => console.log(line),
  err: line => console.error(line),
})
