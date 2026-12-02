#!/usr/bin/env node
import { runCli } from './project-cli.js'

process.exitCode = await runCli(process.argv.slice(2), {
  fetch,
  env: process.env,
  out: line => console.log(line),
  err: line => console.error(line),
})
