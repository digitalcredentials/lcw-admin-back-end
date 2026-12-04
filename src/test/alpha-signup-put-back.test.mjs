// POST /alpha-signups/{email}/put-back, against mocked DynamoDB clients.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb'
import { makeHandler as putBack, READ, WRITE } from '../alpha-signup-put-back/index.mjs'
import { iso, item, signedEvent, parse, quiet } from './helpers.mjs'

quiet()

// ---- POST /alpha-signups/{email}/put-back

function putBackRig ({ row, update, auditFails = false } = {}) {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const audit = new DynamoDBClient({ region: 'us-east-1' })
  const table = mockClient(client)
  const auditLog = mockClient(audit)
  table.on(GetItemCommand).resolves({ Item: row })
  if (update) table.on(UpdateItemCommand).callsFake(update)
  else table.on(UpdateItemCommand).resolves({})
  if (auditFails) auditLog.on(PutItemCommand).rejects(new Error('audit down'))
  else auditLog.on(PutItemCommand).resolves({})
  const actions = () => auditLog.commandCalls(PutItemCommand).map((c) => c.args[0].input.Item.action.S)
  return { handler: putBack({ client, audit }), table, auditLog, actions }
}
const failedRow = item({ email: 'f+tag@example.org', name: 'F', signedUpAt: iso(-1000), status: 'failed', failures: 3 })
const putBackEvent = (email = 'f+tag@example.org') => signedEvent({}, { pathParameters: { email } })

test('put-back: recorded, then one conditional write that removes failures', async () => {
  const rig = putBackRig({ row: failedRow })
  const { status, body } = parse(await rig.handler(await putBackEvent()))
  assert.equal(status, 200)
  assert.deepEqual(body, { email: 'f+tag@example.org', status: 'queued' })
  assert.deepEqual(rig.actions(), ['alpha-signup.put-back'])
  assert.equal(rig.auditLog.commandCalls(PutItemCommand)[0].args[0].input.Item.targetEmail.S, 'f+tag@example.org')
  assert.deepEqual(JSON.parse(rig.auditLog.commandCalls(PutItemCommand)[0].args[0].input.Item.detail.S), { failures: 3 }, 'what the write removes')
  const update = rig.table.commandCalls(UpdateItemCommand)
  assert.equal(update.length, 1)
  assert.equal(update[0].args[0].input.UpdateExpression, 'SET #status = :queued REMOVE #failures')
  assert.equal(update[0].args[0].input.ConditionExpression, '#status = :failed')
  assert.equal(rig.table.commandCalls(GetItemCommand)[0].args[0].input.ConsistentRead, true)
})

test('put-back reads only READ and writes only WRITE, by name, never the code or link', async () => {
  const rig = putBackRig({ row: failedRow })
  await rig.handler(await putBackEvent())
  const read = rig.table.commandCalls(GetItemCommand)[0].args[0].input
  assert.equal(read.ProjectionExpression, '#status, #failures')
  assert.deepEqual(Object.values(read.ExpressionAttributeNames), READ)
  const write = rig.table.commandCalls(UpdateItemCommand)[0].args[0].input
  assert.deepEqual(Object.values(write.ExpressionAttributeNames).sort(), [...WRITE].sort())
  // Every attribute the write names goes through ExpressionAttributeNames, so
  // the check above covers them all
  const bare = `${write.UpdateExpression} ${write.ConditionExpression}`
    .replace(/[#:][A-Za-z]+/g, '').replace(/\b(SET|REMOVE)\b/g, '').match(/[A-Za-z]+/g)
  assert.equal(bare, null)
  for (const names of [READ, WRITE]) assert.ok(!names.includes('code') && !names.includes('link'))
})

test('put-back: an encoded email in the path is decoded, and used exactly as the key', async () => {
  const rig = putBackRig({ row: failedRow })
  await rig.handler(await putBackEvent('F%2BTag%40Example.org'))
  assert.equal(rig.table.commandCalls(GetItemCommand)[0].args[0].input.Key.email.S, 'F+Tag@Example.org')
  assert.equal(rig.table.commandCalls(UpdateItemCommand)[0].args[0].input.Key.email.S, 'F+Tag@Example.org')
})

test('put-back: a body other than {} is a 400, with nothing read or recorded', async () => {
  const rig = putBackRig({ row: failedRow })
  const event = await signedEvent({ status: 'queued' }, { pathParameters: { email: 'f+tag@example.org' } })
  const { status, body } = parse(await rig.handler(event))
  assert.equal(status, 400)
  assert.match(body.error, /\{\}/)
  assert.equal(rig.table.commandCalls(GetItemCommand).length, 0)
  assert.deepEqual(rig.actions(), [])
})

test('put-back: no such sign-up, or not failed: 404 or 409, nothing recorded or changed', async () => {
  for (const [row, status] of [[undefined, 404], [item({ email: 'q@example.org', status: 'queued' }), 409], [item({ email: 'i@example.org', status: 'invited' }), 409]]) {
    const rig = putBackRig({ row })
    assert.equal((await rig.handler(await putBackEvent())).statusCode, status)
    assert.deepEqual(rig.actions(), [])
    assert.equal(rig.table.commandCalls(UpdateItemCommand).length, 0)
  }
})

test('put-back: the row changed in between: 409 and .aborted', async () => {
  const changed = Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' })
  const rig = putBackRig({ row: failedRow, update: () => { throw changed } })
  assert.equal((await rig.handler(await putBackEvent())).statusCode, 409)
  assert.deepEqual(rig.actions(), ['alpha-signup.put-back', 'alpha-signup.put-back.aborted'])
  const detail = JSON.parse(rig.auditLog.commandCalls(PutItemCommand)[1].args[0].input.Item.detail.S)
  assert.ok(detail.corrects && detail.why)
})

test('put-back: a write that may have landed: 500, no .aborted', async () => {
  const rig = putBackRig({ row: failedRow, update: () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) } })
  const { status, body } = parse(await rig.handler(await putBackEvent()))
  assert.equal(status, 500)
  assert.match(body.error, /may have been changed/)
  assert.deepEqual(rig.actions(), ['alpha-signup.put-back'])
})

test('put-back: the audit record fails: 500, nothing changed', async () => {
  const rig = putBackRig({ row: failedRow, auditFails: true })
  assert.equal((await rig.handler(await putBackEvent())).statusCode, 500)
  assert.equal(rig.table.commandCalls(UpdateItemCommand).length, 0)
})

test('put-back: a failed read is a 500; no identity is a 500; a bad digest is a 400', async () => {
  const unreadable = putBackRig({ row: failedRow })
  unreadable.table.on(GetItemCommand).rejects(new Error('table down'))
  assert.equal((await unreadable.handler(await putBackEvent())).statusCode, 500)

  const anonymous = putBackRig({ row: failedRow })
  const event = await putBackEvent()
  event.requestContext = {}
  assert.equal((await anonymous.handler(event)).statusCode, 500)

  const swapped = putBackRig({ row: failedRow })
  const forged = await signedEvent({ extra: true }, { digestOf: {}, pathParameters: { email: 'f+tag@example.org' } })
  assert.equal((await swapped.handler(forged)).statusCode, 400)
  for (const rig of [anonymous, swapped]) assert.equal(rig.table.commandCalls(UpdateItemCommand).length, 0)
})
