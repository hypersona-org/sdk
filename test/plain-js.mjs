// Plain JavaScript consumer: no TypeScript, importing only the built package output.
import assert from 'node:assert/strict'
import { LwsError, createClient } from '../dist/index.js'
import { todoShape } from '../dist/generated/todo.js'
import { generateShapeModule } from '../dist/typegen.js'
import { compileValidator } from '../dist/validate.js'

assert.equal(typeof createClient, 'function')
assert.equal(typeof generateShapeModule, 'function')
assert.equal(typeof compileValidator, 'function')
assert.equal(todoShape.properties.endTime.required, false)
assert.deepEqual(Object.keys(todoShape.properties.actionStatus.values), ['PotentialActionStatus', 'CompletedActionStatus'])

// FIXTURE: a stub server that lists no shapes, so only the failure path is exercised.
const stub = async () => new Response(JSON.stringify({ packages: [] }), { headers: { 'Content-Type': 'application/json' } })
const client = createClient({ base: 'http://hypersona.test', persona: 'persona-1', fetch: stub })
await assert.rejects(client.shape(todoShape), LwsError)
console.log('plain-js import test passed')
