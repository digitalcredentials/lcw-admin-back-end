// GET /alpha-signups, against a mocked DynamoDB client.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient, GetItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb'
import { makeHandler as signupsGet } from '../alpha-signups-get/index.mjs'
import { NOW, SLACK_MS, iso, N, item, runRow, runRecord, counts, countersWith, parse, quiet } from './helpers.mjs'

quiet()

// ---- GET /alpha-signups

function signupsTable (mock, { queued = [], inviting = [], failed = [], invited = 0, pageSize = 2 } = {}) {
  mock.on(QueryCommand).callsFake((input) => {
    const status = input.ExpressionAttributeValues[':status'].S
    const rows = { queued, inviting, failed }[status] ?? []
    if (input.Select === 'COUNT') {
      // Paged, to prove every page is followed
      const total = status === 'invited' ? invited : rows.length
      const start = input.ExclusiveStartKey ? Number(input.ExclusiveStartKey.at.N) : 0
      const end = Math.min(start + pageSize, total)
      return { Count: end - start, ...(end < total ? { LastEvaluatedKey: { at: N(end) } } : {}) }
    }
    let items = rows
    if (input.FilterExpression) items = items.filter((r) => r.claimedAt < input.ExpressionAttributeValues[':stale'].S)
    return { Items: items.slice(0, input.Limit ?? items.length).map(item) }
  })
}

test('GET /alpha-signups: counts follow every page, and next follows the run\'s own rule', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const mock = mockClient(client)
  const queued = [
    { email: 'a@example.org', name: 'A', organization: 'Org', signedUpAt: iso(-3_000_000), status: 'queued', autoInvite: 0 },
    { email: 'c@example.org', name: 'C', signedUpAt: iso(-1_000_000), status: 'queued', autoInvite: 0 },
    // Brand new and undecided: a run leaves it out
    { email: 'new@example.org', name: 'New', signedUpAt: iso(-10_000), status: 'queued' }
  ]
  const inviting = [
    // Stuck for over 15 minutes: the run takes it, in sign-up order
    { email: 'b@example.org', name: 'B', signedUpAt: iso(-2_000_000), status: 'inviting', claimedAt: iso(-16 * 60_000), code: 'secret-b', link: 'https://x/#/register?code=secret-b', expiresAt: iso(1e9) },
    // Being invited now: not next
    { email: 'now@example.org', name: 'Now', signedUpAt: iso(-2_500_000), status: 'inviting', claimedAt: iso(-1000) },
    // The index lagging: also listed as queued above
    { email: 'c@example.org', name: 'C', signedUpAt: iso(-1_000_000), status: 'inviting', claimedAt: iso(-20 * 60_000) }
  ]
  const failed = [{ email: 'f@example.org', name: 'F', signedUpAt: iso(-4_000_000), status: 'failed', failures: 3, code: 'secret-f', link: 'https://x/#/register?code=secret-f', expiresAt: iso(1e9) }]
  signupsTable(mock, { queued, inviting, failed, invited: 7 })
  countersWith(mock, { row: null })

  const { status, body } = parse(await signupsGet({ client, clock: () => NOW })({ queryStringParameters: { next: '10' } }))
  assert.equal(status, 200)
  assert.deepEqual(body.counts, { queued: 3, inviting: 3, invited: 7, failed: 1 })
  assert.deepEqual(body.next.map((p) => p.email), ['a@example.org', 'b@example.org', 'c@example.org'])
  assert.deepEqual(body.next[0], { email: 'a@example.org', name: 'A', organization: 'Org', signedUpAt: queued[0].signedUpAt })
  assert.equal('organization' in body.next[1], false)
  assert.deepEqual(body.failed, [{ email: 'f@example.org', name: 'F', signedUpAt: failed[0].signedUpAt, failures: 3 }])
  assert.equal(body.canStart, true)
  assert.equal(body.lastRun, null)
  assert.equal(JSON.stringify(body).includes('secret-'), false, 'no codes or links, though the rows hold them')
  // Every query that returns rows names its attributes, and never a code or link
  for (const call of mock.commandCalls(QueryCommand)) {
    const input = call.args[0].input
    if (input.Select === 'COUNT') continue
    assert.ok(input.ProjectionExpression, 'a projection on every row query')
    const named = input.ProjectionExpression.split(',').map((n) => input.ExpressionAttributeNames[n.trim()] ?? n.trim())
    assert.deepEqual(named.filter((n) => ['code', 'link', 'expiresAt'].includes(n)), [])
  }
})

test('GET /alpha-signups: next takes the first N, then leaves out the brand-new ones', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const mock = mockClient(client)
  signupsTable(mock, {
    queued: [
      { email: 'new@example.org', name: 'New', signedUpAt: iso(-10_000), status: 'queued' },
      { email: 'later@example.org', name: 'Later', signedUpAt: iso(-5_000), status: 'queued', autoInvite: 0 }
    ],
    // Stuck, and after the brand-new one: not in the first 1, so not listed
    inviting: [{ email: 'stuck@example.org', name: 'Stuck', signedUpAt: iso(-8_000), status: 'inviting', claimedAt: iso(-20 * 60_000) }]
  })
  countersWith(mock, { row: null })
  const { body } = parse(await signupsGet({ client, clock: () => NOW })({ queryStringParameters: { next: '1' } }))
  assert.deepEqual(body.next, [], 'fewer than asked, as a run would invite')
})

test('GET /alpha-signups: ?next= falls back to 25 and caps at 100', async () => {
  for (const [given, limit] of [[undefined, 25], ['abc', 25], ['0', 25], ['-3', 25], ['0.5', 1], ['500', 100], ['40', 40]]) {
    const client = new DynamoDBClient({ region: 'us-east-1' })
    const mock = mockClient(client)
    signupsTable(mock)
    countersWith(mock, { row: null })
    await signupsGet({ client, clock: () => NOW })({ queryStringParameters: given === undefined ? undefined : { next: given } })
    const queuedQuery = mock.commandCalls(QueryCommand).find((c) => c.args[0].input.ExpressionAttributeValues[':status'].S === 'queued' && !c.args[0].input.Select)
    assert.equal(queuedQuery.args[0].input.Limit, limit, `next=${given}`)
  }
})

test('GET /alpha-signups: canStart is false while the lock is held, and lastRun shows the record\'s answer', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const mock = mockClient(client)
  signupsTable(mock)
  countersWith(mock, {
    row: runRow({ runId: 'r1', startedAt: iso(-60_000), count: 3, lockedUntil: iso(-SLACK_MS + 2000) }),
    records: { r1: runRecord('r1', { startedAt: iso(-60_000), count: 3, finishedAt: iso(-1000), result: counts() }) }
  })
  const { body } = parse(await signupsGet({ client, clock: () => NOW })({}))
  assert.equal(body.canStart, false)
  assert.equal(body.lastRun.state, 'done')
  assert.equal(body.lastRun.lockedUntil, iso(-SLACK_MS + 2000))
})

test('GET /alpha-signups: a failed read is a 500', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const mock = mockClient(client)
  mock.on(QueryCommand).rejects(new Error('table down'))
  mock.on(GetItemCommand).resolves({})
  const { status, body } = parse(await signupsGet({ client, clock: () => NOW })({}))
  assert.equal(status, 500)
  assert.ok(body.error)
})
