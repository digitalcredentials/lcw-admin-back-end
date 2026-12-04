// POST /alpha-invites, against mocked DynamoDB and Lambda clients: what it
// refuses before recording anything, what it records, and when it says a
// start didn't happen.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda'
import { createHeaderValue } from '@interop/http-digest-header'
import { makeHandler as invitesStart, startedByFrom } from '../alpha-invites-start/index.mjs'
import {
  NOW, SLACK_MS, iso, admin, runRow, runRecord, counts, countersWith, signedEvent, parse, enoughTime, quiet
} from './helpers.mjs'

quiet()

// ---- POST /alpha-invites

function startRig ({ row = null, records = {}, invoke, auditFails = false, runId = 'new-run', env = {} } = {}) {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const audit = new DynamoDBClient({ region: 'us-east-1' })
  const lambda = new LambdaClient({ region: 'us-east-1' })
  const tables = mockClient(client)
  const auditLog = mockClient(audit)
  const functions = mockClient(lambda)
  countersWith(tables, { row, records })
  if (auditFails) auditLog.on(PutItemCommand).rejects(new Error('audit down'))
  else auditLog.on(PutItemCommand).resolves({})
  if (invoke) functions.on(InvokeCommand).callsFake(invoke)
  else functions.on(InvokeCommand).resolves({ StatusCode: 202 })
  const handler = invitesStart({ client, audit, lambda, clock: () => NOW, newRunId: () => runId, env })
  const actions = () => auditLog.commandCalls(PutItemCommand).map((c) => c.args[0].input.Item.action.S)
  return { handler, tables, auditLog, functions, actions }
}

test('POST /alpha-invites: a start is recorded, then invoked once in the background, and answers its runId', async () => {
  const rig = startRig({ row: runRow({ runId: 'last', startedAt: iso(-90_000), count: 2, finishedAt: iso(-60_000), result: counts() }) })
  const { status, body } = parse(await rig.handler(await signedEvent({ count: 25, ifLastRun: 'last' }), enoughTime))
  assert.equal(status, 202)
  assert.deepEqual(body, { runId: 'new-run' })
  assert.deepEqual(rig.actions(), ['alpha-invite.start'])
  const record = rig.auditLog.commandCalls(PutItemCommand)[0].args[0].input.Item
  assert.equal(record.targetEmail.S, 'alpha-invites')
  assert.deepEqual(JSON.parse(record.detail.S), { runId: 'new-run', count: 25, ifLastRun: 'last' })
  const invokes = rig.functions.commandCalls(InvokeCommand)
  assert.equal(invokes.length, 1)
  const input = invokes[0].args[0].input
  assert.equal(input.InvocationType, 'Event')
  assert.equal(input.FunctionName, 'lcw-welcome-invite')
  assert.deepEqual(JSON.parse(new TextDecoder().decode(input.Payload)),
    { count: 25, runId: 'new-run', startedBy: 'admin@example.org', ifLastRun: 'last' })
})

test('POST /alpha-invites: the first start sends ifLastRun null', async () => {
  const rig = startRig()
  const { status } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime))
  assert.equal(status, 202)
  assert.equal(JSON.parse(new TextDecoder().decode(rig.functions.commandCalls(InvokeCommand)[0].args[0].input.Payload)).ifLastRun, null)
})

test('POST /alpha-invites: startedBy is left out when the admin\'s email wouldn\'t pass the function', async () => {
  const rig = startRig()
  const event = await signedEvent({ count: 1, ifLastRun: null })
  event.requestContext.authorizer.lambda = { ...admin, adminEmail: 'not an email' }
  await rig.handler(event, enoughTime)
  assert.equal('startedBy' in JSON.parse(new TextDecoder().decode(rig.functions.commandCalls(InvokeCommand)[0].args[0].input.Payload)), false)
})

test('POST /alpha-invites: refusals here record nothing and invoke nothing', async () => {
  const going = runRow({ runId: 'last', startedAt: iso(-60_000), count: 5, lockedUntil: iso(-SLACK_MS + 1000) })
  const stuckDone = { row: going, records: { last: runRecord('last', { startedAt: iso(-60_000), count: 5, finishedAt: iso(-1000), result: counts() }) } }
  const other = runRow({ runId: 'newer', startedAt: iso(-60_000), count: 5, finishedAt: iso(-1000), result: counts() })
  const cases = [
    ['a run is going', { row: going }, { count: 5, ifLastRun: 'last' }, 'A run is already going.'],
    ['a run is going, and ifLastRun is stale too', { row: going }, { count: 5, ifLastRun: 'older' }, 'A run is already going.'],
    ['done, but its answer didn\'t reach the row', stuckDone, { count: 5, ifLastRun: 'last' }, `The last run has finished, but no run can start until ${iso(1000)}. Go back and look again then.`],
    ['ifLastRun names a run, and there\'s no row', { row: null }, { count: 5, ifLastRun: 'gone' }, 'The run you saw is no longer recorded, so this one didn\'t start. Go back and look again.'],
    ['another run has started since', { row: other }, { count: 5, ifLastRun: 'last' }, 'Another run has started since you last looked, so this one didn\'t start. Check that run\'s result first.'],
    ['ifLastRun null, but there\'s been a run', { row: other }, { count: 5, ifLastRun: null }, 'Another run has started since you last looked, so this one didn\'t start. Check that run\'s result first.']
  ]
  for (const [name, setup, body, error] of cases) {
    const rig = startRig(setup)
    const { status, body: answer } = parse(await rig.handler(await signedEvent(body), enoughTime))
    assert.equal(status, 409, name)
    assert.equal(answer.error, error, name)
    assert.ok('lastRun' in answer, name)
    assert.deepEqual(rig.actions(), [], `${name}: nothing recorded`)
    assert.equal(rig.functions.commandCalls(InvokeCommand).length, 0, `${name}: nothing invoked`)
  }
})

test('POST /alpha-invites: a 409 carries the run that got in first', async () => {
  const rig = startRig({ row: runRow({ runId: 'newer', startedAt: iso(-60_000), startedBy: 'other@example.org', count: 4, finishedAt: iso(-1000), result: counts({ invited: 4 }) }) })
  const { body } = parse(await rig.handler(await signedEvent({ count: 5, ifLastRun: 'last' }), enoughTime))
  assert.equal(body.lastRun.runId, 'newer')
  assert.equal(body.lastRun.result.invited, 4)
})

test('POST /alpha-invites: bad requests are 400s, and record nothing', async () => {
  const bad = [
    { ifLastRun: null },
    { count: 0, ifLastRun: null },
    { count: 101, ifLastRun: null },
    { count: 2.5, ifLastRun: null },
    { count: '25', ifLastRun: null },
    { count: 25 },
    { count: 25, ifLastRun: '' },
    { count: 25, ifLastRun: 'has spaces' },
    { count: 25, ifLastRun: 'x'.repeat(101) },
    { count: 25, ifLastRun: 7 }
  ]
  for (const body of bad) {
    const rig = startRig()
    assert.equal((await rig.handler(await signedEvent(body), enoughTime)).statusCode, 400, JSON.stringify(body))
    assert.deepEqual(rig.actions(), [])
  }
})

test('POST /alpha-invites: a body that doesn\'t match its signed digest is refused', async () => {
  const rig = startRig()
  const swapped = await signedEvent({ count: 100, ifLastRun: null }, { digestOf: { count: 1, ifLastRun: null } })
  assert.equal((await rig.handler(swapped, enoughTime)).statusCode, 400)
  const noDigest = await signedEvent({ count: 1, ifLastRun: null })
  delete noDigest.headers.digest
  assert.equal((await rig.handler(noDigest, enoughTime)).statusCode, 400)
  const notJson = await signedEvent({})
  notJson.body = 'not json'
  notJson.headers.digest = await createHeaderValue({ data: new TextEncoder().encode('not json') })
  assert.equal((await rig.handler(notJson, enoughTime)).statusCode, 400)
  assert.equal(rig.functions.commandCalls(InvokeCommand).length, 0)
})

test('POST /alpha-invites: a base64 body is checked as its bytes', async () => {
  const rig = startRig()
  const event = await signedEvent({ count: 1, ifLastRun: null })
  event.body = Buffer.from(event.body).toString('base64')
  event.isBase64Encoded = true
  assert.equal((await rig.handler(event, enoughTime)).statusCode, 202)
})

test('POST /alpha-invites: no admin identity is a 500, with nothing done', async () => {
  const rig = startRig()
  const event = await signedEvent({ count: 1, ifLastRun: null })
  event.requestContext = {}
  assert.equal((await rig.handler(event, enoughTime)).statusCode, 500)
  assert.deepEqual(rig.actions(), [])
})

test('POST /alpha-invites: the row can\'t be read: 500, nothing recorded', async () => {
  const rig = startRig()
  rig.tables.on(GetItemCommand).rejects(new Error('table down'))
  assert.equal((await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime)).statusCode, 500)
  assert.deepEqual(rig.actions(), [])
})

test('POST /alpha-invites: the audit record fails: 500, nothing invoked', async () => {
  const rig = startRig({ auditFails: true })
  const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime))
  assert.equal(status, 500)
  assert.match(body.error, /nothing was started/)
  assert.equal(rig.functions.commandCalls(InvokeCommand).length, 0)
})

test('POST /alpha-invites: Lambda refusing the invoke (4xx) is certain: 500 and .aborted', async () => {
  const refused = Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } })
  const rig = startRig({ invoke: () => { throw refused } })
  const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime))
  assert.equal(status, 500)
  assert.match(body.error, /didn't start/)
  assert.equal(body.runId, undefined)
  assert.deepEqual(rig.actions(), ['alpha-invite.start', 'alpha-invite.start.aborted'])
  const detail = JSON.parse(rig.auditLog.commandCalls(PutItemCommand)[1].args[0].input.Item.detail.S)
  assert.equal(detail.runId, 'new-run')
  assert.ok(detail.corrects && detail.why)
})

test('POST /alpha-invites: no answer, a network error or a 5xx may have started: 502 with the runId, no .aborted', async () => {
  const errors = [
    Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    Object.assign(new Error('service'), { name: 'ServiceException', $metadata: { httpStatusCode: 500 } })
  ]
  for (const error of errors) {
    const rig = startRig({ invoke: () => { throw error } })
    const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime))
    assert.equal(status, 502, error.name)
    assert.equal(body.runId, 'new-run')
    assert.deepEqual(rig.actions(), ['alpha-invite.start'], `${error.name}: no correction`)
    assert.equal(rig.functions.commandCalls(InvokeCommand).length, 1, 'never retried')
  }
})

test('POST /alpha-invites: an invoke that never left this function is certain: 500 and .aborted', async () => {
  const errors = [
    Object.assign(new Error('no credentials'), { name: 'CredentialsProviderError' }),
    Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('wrapped'), { cause: { code: 'EAI_AGAIN' } })
  ]
  for (const error of errors) {
    const rig = startRig({ invoke: () => { throw error } })
    const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime))
    assert.equal(status, 500, error.message)
    assert.match(body.error, /didn't start/)
    assert.deepEqual(rig.actions(), ['alpha-invite.start', 'alpha-invite.start.aborted'], error.message)
  }
})

test('POST /alpha-invites: too little time left to invoke: certain not started, 500 and .aborted', async () => {
  const rig = startRig()
  const { status } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), { getRemainingTimeInMillis: () => 7_999 }))
  assert.equal(status, 500)
  assert.equal(rig.functions.commandCalls(InvokeCommand).length, 0)
  assert.deepEqual(rig.actions(), ['alpha-invite.start', 'alpha-invite.start.aborted'])
})

test('POST /alpha-invites: a local API with the real invite function: 500, nothing read, recorded or invoked', async () => {
  for (const env of [{ DYNAMO_ENDPOINT_URL: 'http://localhost:8000' }, { AWS_SAM_LOCAL: 'true' }]) {
    const rig = startRig({ env })
    const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime))
    assert.equal(status, 500)
    assert.match(body.error, /^The run didn't start: .*LambdaEndpointUrl/)
    assert.equal(rig.tables.commandCalls(GetItemCommand).length, 0)
    assert.deepEqual(rig.actions(), [])
    assert.equal(rig.functions.commandCalls(InvokeCommand).length, 0)
  }
})

test('POST /alpha-invites: a local API with a stand-in starts', async () => {
  const env = { AWS_SAM_LOCAL: 'true', DYNAMO_ENDPOINT_URL: 'http://localhost:8000', LAMBDA_ENDPOINT_URL: 'http://localhost:4610' }
  const rig = startRig({ env })
  assert.equal((await rig.handler(await signedEvent({ count: 1, ifLastRun: null }), enoughTime)).statusCode, 202)
})

test('POST /alpha-invites: a row cleared by hand (no runId) is "no longer recorded", not "another run"', async () => {
  const rig = startRig({ row: runRow({ finishedAt: iso(-1000), result: '{"error":"freed by hand"}' }) })
  const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: 'r1' }), enoughTime))
  assert.equal(status, 409)
  assert.match(body.error, /no longer recorded/)
  assert.equal(body.lastRun, null)
})

test('startedBy is left out when the function would refuse it', () => {
  assert.equal(startedByFrom(' admin@example.org '), 'admin@example.org')
  assert.equal(startedByFrom('a@'), undefined)
  assert.equal(startedByFrom('no at sign'), undefined)
  assert.equal(startedByFrom(`${'a'.repeat(250)}@b.cd`), undefined)
  assert.equal(startedByFrom(''), undefined)
})

test('POST /alpha-invites: a body with anything besides count and ifLastRun is a 400, with nothing done', async () => {
  const rig = startRig()
  const { status, body } = parse(await rig.handler(await signedEvent({ count: 1, ifLastRun: null, force: true }), enoughTime))
  assert.equal(status, 400)
  assert.match(body.error, /nothing else/)
  assert.equal(rig.tables.commandCalls(GetItemCommand).length, 0)
  assert.deepEqual(rig.actions(), [])
})
