import { QueryCommand } from '@aws-sdk/client-dynamodb'
import { json } from '../shared/request.mjs'
import { SIGNUPS_TABLE_NAME, tableClient } from '../shared/clients.mjs'
import { plain, readRun, lockHeld, lastRunFrom } from '../shared/invite-run.mjs'

// GET /alpha-signups: the queue at a glance, for the "Alpha sign-ups" tab.
// How many are queued, being invited, invited and failed; who a run of
// `?next=` would invite; the failed ones; whether a run can start; and the
// last run. No codes or invite links.

const DEFAULT_NEXT = 25
const MAX_NEXT = 100
const MAX_FAILED = 100
// As lcw-welcome's function: an invite still "inviting" after this long didn't
// finish, so the next run takes it again (service.mjs, staleBefore). It's its
// STALE_MINUTES environment variable, 15 when unset (its template doesn't set
// it); if that's ever set, this must change with it.
const STALE_MS = 15 * 60_000
// As lcw-welcome's function: a sign-up this new may still be deciding its
// first-100 place, so a run leaves it out (service.mjs, UNDECIDED_AFTER_MS)
const UNDECIDED_AFTER_MS = 35_000
const STATUSES = ['queued', 'inviting', 'invited', 'failed']

// The only attributes these routes read from a sign-up. Rows also hold the
// person's registration code and invite link, which this API must never read:
// every read names its attributes, and IAM allows only these (template.yaml;
// checked by test/template.test.mjs).
export const READ = ['email', 'name', 'organization', 'signedUpAt', 'status', 'autoInvite', 'claimedAt', 'failures']
const readNames = Object.fromEntries(READ.map((name) => [`#${name}`, name]))
const projection = READ.map((name) => `#${name}`).join(', ')

const byStatus = (status, extra = {}) => ({
  TableName: SIGNUPS_TABLE_NAME,
  IndexName: 'status-index',
  KeyConditionExpression: '#status = :status',
  ExpressionAttributeNames: { '#status': 'status', ...extra.names },
  ExpressionAttributeValues: { ':status': { S: status }, ...extra.values },
  ScanIndexForward: true
})

// A query that returns rows, naming only the attributes read
const listed = (input) => ({
  ...input,
  ProjectionExpression: projection,
  ExpressionAttributeNames: { ...input.ExpressionAttributeNames, ...readNames }
})

// Every page of a query, through `each`
async function eachPage (client, input, each) {
  let ExclusiveStartKey
  do {
    const page = await client.send(new QueryCommand({ ...input, ExclusiveStartKey }))
    each(page)
    ExclusiveStartKey = page.LastEvaluatedKey
  } while (ExclusiveStartKey)
}

async function countOf (client, status) {
  let count = 0
  await eachPage(client, { ...byStatus(status), Select: 'COUNT' }, (page) => { count += page.Count ?? 0 })
  return count
}

const person = (row) => ({
  email: row.email,
  name: row.name,
  ...(row.organization ? { organization: row.organization } : {}),
  signedUpAt: row.signedUpAt
})

// Who a run of `limit` would invite now, by the same rule as lcw-welcome's
// listNext (service.mjs) and listQueued (store.mjs): the first `limit` queued,
// with anyone stuck "inviting" since before the stale time, each email once,
// in sign-up order; then leaving out the brand-new ones still deciding their
// place. So it can list fewer than `limit`.
async function nextInLine (client, limit, now) {
  const queued = await client.send(new QueryCommand({ ...listed(byStatus('queued')), Limit: limit }))
  const stuck = []
  await eachPage(client, {
    ...listed(byStatus('inviting', { values: { ':stale': { S: new Date(now - STALE_MS).toISOString() } } })),
    FilterExpression: '#claimedAt < :stale'
  }, (page) => stuck.push(...(page.Items ?? [])))
  // The index can lag a status change, so one person may be in both answers
  const once = new Map([...(queued.Items ?? []), ...stuck].map(plain).map((row) => [row.email, row]))
  return [...once.values()]
    .sort((a, b) => a.signedUpAt.localeCompare(b.signedUpAt))
    .slice(0, limit)
    .filter((row) => !(row.status === 'queued' && row.autoInvite === undefined &&
      Date.parse(row.signedUpAt) > now - UNDECIDED_AFTER_MS))
    .map(person)
}

async function failedOnes (client) {
  const { Items = [] } = await client.send(new QueryCommand({ ...listed(byStatus('failed')), Limit: MAX_FAILED }))
  return Items.map(plain).map((row) => ({
    ...person(row),
    ...(row.failures !== undefined ? { failures: row.failures } : {})
  }))
}

// As `limit` on the other routes: missing, not a number, zero or less gives the default
function nextFrom (params) {
  const requested = Number(params?.next)
  return Number.isFinite(requested) && requested > 0
    ? Math.min(Math.max(Math.floor(requested), 1), MAX_NEXT)
    : DEFAULT_NEXT
}

export function makeHandler ({ client = tableClient(), clock = Date.now } = {}) {
  return async (event) => {
    const limit = nextFrom(event.queryStringParameters)
    const now = clock()
    let counts, next, failed, run
    try {
      // The row and its record are read one after the other (readRun); the rest alongside them
      const [countList, nextList, failedList, runPair] = await Promise.all([
        Promise.all(STATUSES.map((status) => countOf(client, status))),
        nextInLine(client, limit, now),
        failedOnes(client),
        readRun(client)
      ])
      counts = Object.fromEntries(STATUSES.map((status, i) => [status, countList[i]]))
      next = nextList
      failed = failedList
      run = runPair
    } catch (error) {
      console.error('Error reading the alpha sign-ups:', error)
      return json(500, { error: 'Failed to read the alpha sign-ups.' })
    }
    // One time for both, so canStart and lastRun's state can't disagree
    const checkedAt = clock()
    return json(200, {
      counts,
      next,
      failed,
      canStart: !lockHeld(run.row, checkedAt),
      lastRun: lastRunFrom({ ...run, now: checkedAt })
    })
  }
}

export const handler = makeHandler()
