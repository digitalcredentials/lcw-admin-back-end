// The clients' limits: each call gives up a second after sending with no
// answer, and is tried once, except the audit log's writes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { GetItemCommand } from '@aws-sdk/client-dynamodb'
import { InvokeCommand } from '@aws-sdk/client-lambda'
import { auditClient, tableClient } from '../shared/clients.mjs'
import { lambdaClient } from '../alpha-invites-start/index.mjs'
import { quiet } from './helpers.mjs'

quiet()

// Sends `command` to a local server that never answers, with the clients'
// endpoints pointed at it; answers how long the client took to give up and
// how many requests it made
async function againstSilence (makeClient, command) {
  const seen = []
  const server = createServer((request) => { seen.push(request.url) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}`
  const settings = {
    DYNAMO_ENDPOINT_URL: endpoint,
    LAMBDA_ENDPOINT_URL: endpoint,
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test'
  }
  const saved = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]))
  Object.assign(process.env, settings)
  try {
    const started = Date.now()
    await assert.rejects(makeClient().send(command))
    return { took: Date.now() - started, requests: seen.length }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    server.closeAllConnections()
    server.close()
  }
}

// The timeouts turn a hang (throwOnRequestTimeout lost, so the SDK only warns) into a failure
test('the table client gives up a second after sending with no answer, and tries once', { timeout: 10_000 }, async () => {
  const { took, requests } = await againstSilence(tableClient, new GetItemCommand({ TableName: 't', Key: { key: { S: 'k' } } }))
  assert.ok(took >= 900 && took < 4000, `gave up after ${took} ms`)
  assert.equal(requests, 1)
})

test('the Lambda client gives up a second after sending with no answer, and tries once', { timeout: 10_000 }, async () => {
  const { took, requests } = await againstSilence(lambdaClient, new InvokeCommand({ FunctionName: 'f', InvocationType: 'Event' }))
  assert.ok(took >= 900 && took < 4000, `gave up after ${took} ms`)
  assert.equal(requests, 1)
})

test("the audit log's client keeps the SDK's retries", async () => {
  assert.equal(await auditClient().config.maxAttempts(), 3)
})
