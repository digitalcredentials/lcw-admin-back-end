// How a run of "invite the next N" is read and worked out
// (shared/invite-run.mjs), as the contract on lcw-admin-back-end#5 sets out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockClient } from 'aws-sdk-client-mock'
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb'
import { runState, lastRunFrom, readRun, plain } from '../shared/invite-run.mjs'
import { NOW, SLACK_MS, iso, runRow, counts, countersWith, quiet } from './helpers.mjs'

quiet()

test('plain() reads S, N and BOOL values', () => {
  assert.deepEqual(plain({ a: { S: 'x' }, b: { N: '3' }, c: { BOOL: false } }), { a: 'x', b: 3, c: false })
  assert.equal(plain(undefined), null)
})

// ---- How a run's state is worked out

test('the record wins over the row: done from the record while the row still holds the lock', () => {
  const row = { runId: 'r1', startedAt: iso(-60_000), count: 3, lockedUntil: iso(600_000) }
  const record = { runId: 'r1', startedAt: iso(-60_000), count: 3, finishedAt: iso(-1000), result: counts() }
  const run = runState({ row, record, runId: 'r1', now: NOW })
  assert.equal(run.state, 'done')
  assert.equal(run.result.invited, 3)
  assert.equal(run.lockedUntil, row.lockedUntil, 'the lock still held is shown')
})

test('the record wins over a row freed by hand', () => {
  const row = { runId: 'r1', startedAt: iso(-60_000), count: 3, finishedAt: iso(-500), result: '{"error": "freed by hand"}' }
  const record = { runId: 'r1', startedAt: iso(-60_000), count: 3, finishedAt: iso(-100), result: counts({ invited: 2 }) }
  assert.equal(runState({ row, record, runId: 'r1', now: NOW }).result.invited, 2)
})

test('a row freed by hand, with no record, is done with its error and no runId', () => {
  const row = { runId: 'r1', startedAt: iso(-60_000), count: 3, finishedAt: iso(-500), result: '{"error": "freed by hand"}' }
  const run = runState({ row, record: null, runId: 'r1', now: NOW })
  assert.equal(run.state, 'done')
  assert.deepEqual(run.result, { error: 'freed by hand' })
  assert.equal(run.lockedUntil, undefined)
})

test('a refused record is refused, but lastRun ignores refusals', () => {
  const record = { runId: 'r2', refusedAt: iso(-1000), refused: 'another run has started since you last looked' }
  assert.deepEqual(runState({ row: null, record, runId: 'r2', now: NOW }),
    { runId: 'r2', state: 'refused', refusedAt: record.refusedAt, refused: record.refused })
  const row = { runId: 'r2', startedAt: iso(-1000), count: 1, lockedUntil: iso(60_000) }
  assert.equal(lastRunFrom({ row, record, now: NOW }).state, 'going')
})

test('going while the lock is held, slack included; cut-off after', () => {
  const row = (lockedUntil) => ({ runId: 'r1', startedAt: iso(-900_000), count: 5, startedBy: 'admin@example.org', lockedUntil })
  assert.equal(runState({ row: row(iso(10_000)), record: null, runId: 'r1', now: NOW }).state, 'going')
  assert.equal(runState({ row: row(iso(-SLACK_MS + 1)), record: null, runId: 'r1', now: NOW }).state, 'going')
  const cut = runState({ row: row(iso(-SLACK_MS)), record: null, runId: 'r1', now: NOW })
  assert.equal(cut.state, 'cut-off')
  assert.equal(cut.lockedUntil, iso(-SLACK_MS))
  assert.equal(cut.startedBy, 'admin@example.org')
})

test('"the run couldn\'t start" on the row is done with that error', () => {
  const row = { runId: 'r1', startedAt: iso(-1000), count: 5, finishedAt: iso(-500), result: '{"runId":"r1","error":"the run couldn\'t start"}' }
  assert.equal(runState({ row, record: null, runId: 'r1', now: NOW }).result.error, 'the run couldn\'t start')
})

test('another run on the row, and no record: nothing-yet, never the other run', () => {
  const row = { runId: 'other', startedAt: iso(-1000), count: 5, lockedUntil: iso(60_000) }
  assert.deepEqual(runState({ row, record: null, runId: 'mine', now: NOW }), { runId: 'mine', state: 'nothing-yet' })
})

test('lastRun is null with no row, and has no startedBy when none was given', () => {
  assert.equal(lastRunFrom({ row: null, record: null, now: NOW }), null)
  const run = lastRunFrom({ row: { runId: 't1', startedAt: iso(-5000), count: 2, finishedAt: iso(-1000), result: counts() }, record: null, now: NOW })
  assert.equal(run.state, 'done')
  assert.equal('startedBy' in run, false)
})

test('a result that isn\'t an error or the counts shows as an error rather than failing', () => {
  for (const result of ['not json', '[]', '3', 'null', '{"note":"freed"}', '{"invited":"3"}', '{"error":7}']) {
    const row = { runId: 'r1', startedAt: iso(-1000), count: 5, finishedAt: iso(-500), result }
    assert.deepEqual(runState({ row, record: null, runId: 'r1', now: NOW }).result,
      { error: 'the run\'s result couldn\'t be read' }, result)
  }
})

test('readRun reads the row first, then the record', async () => {
  const client = new DynamoDBClient({ region: 'us-east-1' })
  const mock = mockClient(client)
  countersWith(mock, { row: runRow({ runId: 'r1', startedAt: iso(0), count: 1 }) })
  await readRun(client, 'r9')
  const keys = mock.commandCalls(GetItemCommand).map((call) => call.args[0].input.Key.key.S)
  assert.deepEqual(keys, ['invite-run', 'invite-run#r9'])
  assert.ok(mock.commandCalls(GetItemCommand).every((call) => call.args[0].input.ConsistentRead === true))
})
