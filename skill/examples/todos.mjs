// Store, list and complete to-dos with @hypersona-org/sdk from Node.
// HYPERSONA_BASE is the service, HYPERSONA_PERSONA the persona id, HYPERSONA_TOKEN an access token for that
// persona's storage. Never print the token.
import { LwsError, createClient } from '@hypersona-org/sdk'
import { todoShape } from '@hypersona-org/sdk/todo'

const client = createClient({
  base: process.env.HYPERSONA_BASE,
  persona: process.env.HYPERSONA_PERSONA,
  auth: { token: () => process.env.HYPERSONA_TOKEN },
})

try {
  const todos = await client.shape(todoShape)
  const created = await todos.create({ name: 'Water the plants', actionStatus: 'PotentialActionStatus', dateCreated: new Date().toISOString() })
  await todos.update(created, { ...created.data, actionStatus: 'CompletedActionStatus' })
  for (const todo of await todos.list()) console.log(`${todo.data.actionStatus === 'CompletedActionStatus' ? 'x' : ' '} ${todo.data.name}`)
}
catch (error) {
  if (!(error instanceof LwsError)) throw error
  // The server's own sentence is written for the person. A 422 also lists what is wrong with the document.
  console.error(`Hypersona answered ${error.status}: ${error.problem?.detail ?? error.message}`)
  for (const violation of error.problem?.violations ?? []) console.error(`- ${violation.path ?? ''} ${violation.message}`)
  process.exitCode = 1
}
