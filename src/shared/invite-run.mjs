// How a run of lcw-welcome's "invite the next N" is read from its counters
// table, and what state the console is shown: the order the contract on
// lcw-admin-back-end#5 sets.
import { GetItemCommand } from '@aws-sdk/client-dynamodb'
import { COUNTERS_TABLE_NAME } from './clients.mjs'

// The run compares its lock with Lambda's clock, not this function's, so a lock
// counts as held until this long after its lockedUntil.
export const SLACK_MS = 5_000
// A runId, as lcw-welcome's function accepts one
export const RUN_ID = /^[A-Za-z0-9-]{1,100}$/

// A DynamoDB item as plain values (lcw-welcome keeps only S and N on these rows today)
export function plain (item) {
  if (!item) return null
  return Object.fromEntries(Object.entries(item).map(([name, value]) =>
    [name, value.N !== undefined ? Number(value.N) : value.BOOL ?? value.S]))
}

// A run's answer is kept as JSON, as lcw-welcome's function writes it: an
// error, or the counts. One edited by hand into anything else is shown as an
// error rather than failing the whole request (the console refuses an answer
// whose result has neither shape).
const UNREADABLE = { error: 'the run\'s result couldn\'t be read' }
function parseResult (text) {
  if (text === undefined) return undefined
  let result
  try {
    result = JSON.parse(text)
  } catch {
    return UNREADABLE
  }
  if (typeof result !== 'object' || result === null) return UNREADABLE
  if ('error' in result) return typeof result.error === 'string' ? result : UNREADABLE
  const counts = ['invited', 'skipped', 'failed'].every((key) => typeof result[key] === 'number') &&
    ['capReached', 'stoppedEarly', 'stoppedOnFailures'].every((key) => typeof result[key] === 'boolean')
  return counts ? result : UNREADABLE
}

const counterKey = (key) => ({ key: { S: key } })

// The invite-run row, then a run's own record (invite-run#<runId>), both
// consistent reads, in that order and never together. The run writes its
// record before it frees the row, and only one invocation runs at a time, so
// once the row shows a newer run, any record this one will ever write is
// already there. Read the other way round, a run finishing between the two
// reads would show as no sign at all. With no runId, the record is the row's
// run's.
export async function readRun (client, runId) {
  const { Item: rowItem } = await client.send(new GetItemCommand({
    TableName: COUNTERS_TABLE_NAME, Key: counterKey('invite-run'), ConsistentRead: true
  }))
  const row = plain(rowItem)
  const id = runId ?? row?.runId
  if (!id) return { row, record: null }
  const { Item: recordItem } = await client.send(new GetItemCommand({
    TableName: COUNTERS_TABLE_NAME, Key: counterKey(`invite-run#${id}`), ConsistentRead: true
  }))
  return { row, record: plain(recordItem) }
}

// Whether the row's lock is held, slack included
export const lockHeld = (row, now) =>
  Boolean(row?.lockedUntil) && Date.parse(row.lockedUntil) + SLACK_MS > now

const defined = (fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))

// A run as the console sees it, worked out from the row and the run's record,
// in this order (the contract on lcw-admin-back-end#5):
//   1. the record has finishedAt: done, from the record (it wins over the row)
//   2. the record has refused: refused (not for lastRun: a refused start never takes the row)
//   3. the row is this run's: done if it has finishedAt, going while its lock
//      is held, otherwise cut-off
//   4. otherwise nothing-yet
// lockedUntil is there whenever the row has one for this run.
export function runState ({ row, record, runId, now, forLastRun = false }) {
  const rowIsThisRun = row?.runId === runId
  const lockedUntil = rowIsThisRun ? row.lockedUntil : undefined
  if (record?.finishedAt) {
    return defined({
      runId,
      state: 'done',
      startedAt: record.startedAt,
      startedBy: record.startedBy,
      count: record.count,
      finishedAt: record.finishedAt,
      result: parseResult(record.result),
      lockedUntil
    })
  }
  if (!forLastRun && record?.refused) {
    return { runId, state: 'refused', refusedAt: record.refusedAt, refused: record.refused }
  }
  if (rowIsThisRun) {
    const fromRow = { runId, startedAt: row.startedAt, startedBy: row.startedBy, count: row.count, lockedUntil }
    if (row.finishedAt) return defined({ ...fromRow, state: 'done', finishedAt: row.finishedAt, result: parseResult(row.result) })
    return defined({ ...fromRow, state: lockHeld(row, now) ? 'going' : 'cut-off' })
  }
  return { runId, state: 'nothing-yet' }
}

// The run on the row, going now or the last one; null if there's never been one
export function lastRunFrom ({ row, record, now }) {
  if (!row?.runId) return null
  return runState({ row, record, runId: row.runId, now, forLastRun: true })
}
