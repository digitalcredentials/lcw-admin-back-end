// GET /alpha-invites/{runId}, against a mocked DynamoDB client.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb'
import { makeHandler as invitesGet } from '../alpha-invites-get/index.mjs'
import { NOW, iso, runRow, runRecord, counts, countersWith, parse, quiet } from './helpers.mjs'

quiet()

// ---- GET /alpha-invites/{runId}

test('GET /alpha-invites/{runId}: answers this run\'s state, and refuses a malformed runId', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const mock = mockClient(client)
  countersWith(mock, {
    row: runRow({ runId: 'newer', startedAt: iso(-1000), count: 5, lockedUntil: iso(60_000) }),
    records: { mine: runRecord('mine', { startedAt: iso(-90_000), startedBy: 'admin@example.org', count: 2, finishedAt: iso(-2000), result: counts({ invited: 2 }) }) }
  })
  const get = invitesGet({ client, clock: () => NOW })
  const mine = parse(await get({ pathParameters: { runId: 'mine' } }))
  assert.equal(mine.status, 200)
  assert.equal(mine.body.state, 'done')
  assert.equal(mine.body.result.invited, 2)
  assert.equal(mine.body.lockedUntil, undefined, 'the newer run\'s lock isn\'t this run\'s')
  assert.deepEqual(parse(await get({ pathParameters: { runId: 'unknown' } })).body, { runId: 'unknown', state: 'nothing-yet' })
  assert.equal((await get({ pathParameters: { runId: 'bad id' } })).statusCode, 400)
  assert.equal((await get({ pathParameters: {} })).statusCode, 400)
})

test('GET /alpha-invites/{runId}: a failed read is a 500', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  mockClient(client).on(GetItemCommand).rejects(new Error('table down'))
  assert.equal((await invitesGet({ client, clock: () => NOW })({ pathParameters: { runId: 'r1' } })).statusCode, 500)
})
