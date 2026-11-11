/**
 * SDK calls against a running Hypersona, started by SdkServerContractTest.
 * The fake in fake-hypersona.ts does not run this file.
 */
import assert from 'node:assert/strict'
import { createClient, LwsError } from '../dist/index.js'
import { todoShape } from '../dist/generated/todo.js'

const base = process.env.HYPERSONA_BASE
const persona = process.env.HYPERSONA_PERSONA
if (!base || !persona) {
  throw new Error('HYPERSONA_BASE and HYPERSONA_PERSONA are required')
}

const open = {
  name: 'Water the plants',
  actionStatus: 'PotentialActionStatus',
  dateCreated: '2026-11-08T08:00:00.000Z',
}

const todos = await createClient({ base, persona }).shape(todoShape, { container: 'Todos' })
const created = await todos.create(open)
assert.equal(created.data.name, open.name)

const listed = await untilListed(created.resource)
assert.equal(listed.length, 1)
assert.deepEqual(listed[0].data, open)

const done = { ...open, name: 'Plants watered', actionStatus: 'CompletedActionStatus', endTime: open.dateCreated }
const updated = await todos.update(listed[0], done)
assert.notEqual(updated.etag, created.etag)
assert.deepEqual((await todos.read(created.resource)).data, done)

await assert.rejects(
  () => todos.create({ ...open, name: 'Broken', actionStatus: 'ActiveActionStatus' }),
  error => {
    assert.ok(error instanceof LwsError)
    assert.equal(error.name, 'LwsError')
    assert.equal(error.status, 422)
    return true
  },
)
const afterRefusal = await todos.list()
assert.equal(afterRefusal.length, 1)
assert.equal(afterRefusal[0].data.name, 'Plants watered')

async function untilListed(resource) {
  const deadline = Date.now() + 30_000
  let last = []
  while (Date.now() < deadline) {
    last = await todos.list()
    if (last.some(entity => entity.resource === resource)) {
      return last
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`type search did not list ${resource} within 30s; last=${JSON.stringify(last.map(entity => entity.resource))}`)
}
