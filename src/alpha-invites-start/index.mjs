import { randomUUID } from 'node:crypto'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { appendRecord } from '../shared/audit.mjs'
import { adminFrom, json, readBody } from '../shared/request.mjs'
import { AUDIT_TABLE_NAME, auditClient, requestHandler, tableClient } from '../shared/clients.mjs'
import { RUN_ID, SLACK_MS, lastRunFrom, lockHeld, readRun } from '../shared/invite-run.mjs'

// POST /alpha-invites { count, ifLastRun }: starts lcw-welcome's "invite the
// next N" in the background and answers { runId } straight away (a run can
// take up to 15 minutes). The console then follows it with
// GET /alpha-invites/{runId}.
//
// In order: who's asking; refusing a local API's start of a real run; the
// body; the row (refusing here, unrecorded, when a run holds the lock or
// another has started since the admin looked); the audit record; the invoke,
// once. The function checks again when it runs, so a start that passes here
// can still be refused there.

// lcw-welcome's function's own limit: its MAX_BATCH environment variable, 100
// when unset (its template doesn't set it). A count it refuses would leave no
// record, so if MAX_BATCH is ever set, this must change with it.
const MAX_COUNT = 100
// The audit log's target for a start, which has no single person
const START_TARGET = 'alpha-invites'
// Time the invoke and an .aborted record need (1.5 s, and about 5 s with retries)
const INVOKE_NEEDS_MS = 8_000
const INVITE_FUNCTION_NAME = process.env.INVITE_FUNCTION_NAME ?? 'lcw-welcome-invite'
// startedBy, as lcw-welcome's function accepts one (service.mjs, inviteNext)
const STARTED_BY = /^[^\s@]+@[^\s@]+$/
const MAX_EMAIL = 254

// Tried once, within the same limits as the table clients: a retried invoke is
// a second run. LAMBDA_ENDPOINT_URL is for local development only (a stand-in).
export function lambdaClient () {
  const endpoint = process.env.LAMBDA_ENDPOINT_URL
  return new LambdaClient({ ...(endpoint ? { endpoint } : {}), requestHandler, maxAttempts: 1 })
}

// A local API (sam local, or local tables) never starts the real invite
// function: that would invite real people from a developer's machine, recorded
// only in a local audit log, if at all. So it refuses to invoke unless
// LAMBDA_ENDPOINT_URL names a stand-in. sam local sets AWS_SAM_LOCAL.
export const localWithoutStandIn = (env = process.env) =>
  (Boolean(env.DYNAMO_ENDPOINT_URL) || env.AWS_SAM_LOCAL === 'true') && !env.LAMBDA_ENDPOINT_URL

// The admin's email as lcw-welcome's function accepts startedBy, or undefined
// if it wouldn't: the function would refuse the whole start, without a trace.
export function startedByFrom (adminEmail) {
  const email = String(adminEmail ?? '').trim()
  return email.length <= MAX_EMAIL && STARTED_BY.test(email) ? email : undefined
}

// Why an invoke that failed certainly wasn't queued, or undefined if it may
// have been. Certain: Lambda answered with a 4xx (it refused the request), or
// the request never left this function (no credentials, an address that
// doesn't resolve, a connection refused). Anything else (no answer, a dropped
// connection, a 5xx, or a failure this doesn't recognise) counts as "may have",
// even when nothing was sent: the console then follows a run that never
// started, which costs only a "no sign it started" after 90 seconds.
function neverQueued (error) {
  const status = error?.$metadata?.httpStatusCode
  if (status >= 400 && status < 500) return `Lambda refused to start it (${error.name ?? status})`
  if (error?.name === 'CredentialsProviderError') return 'this API had no AWS credentials to start it with'
  const code = error?.code ?? error?.cause?.code
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) return `Lambda couldn't be reached (${code})`
  return undefined
}

const lockEnds = (row) => new Date(Date.parse(row.lockedUntil) + SLACK_MS).toISOString()

export function makeHandler ({
  client = tableClient(),
  audit = auditClient(),
  lambda = lambdaClient(),
  clock = Date.now,
  newRunId = randomUUID,
  env = process.env
} = {}) {
  return async (event, context) => {
    const admin = adminFrom(event)
    // Nothing starts unattributed (as a deletion: account-delete/index.mjs)
    if (!admin.adminDid) {
      console.error('Refusing to start a run: the request carries no admin identity')
      return json(500, { error: 'Could not establish who is making this request.' })
    }
    if (localWithoutStandIn(env)) {
      console.error('Refusing to start a run: this API is local, and no LAMBDA_ENDPOINT_URL names a stand-in')
      return json(500, {
        error: 'The run didn\'t start: this API is running locally, so it won\'t start the real invite function. Set LambdaEndpointUrl to a stand-in (AGENTS.md).'
      })
    }

    const { body, error } = await readBody(event)
    if (error) return json(400, { error })
    const { count, ifLastRun, ...rest } = body
    if (Object.keys(rest).length > 0) {
      return json(400, { error: 'The request body must be { count, ifLastRun } and nothing else.' })
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
      return json(400, { error: `count must be a whole number from 1 to ${MAX_COUNT}.` })
    }
    if (!Object.hasOwn(body, 'ifLastRun') || (ifLastRun !== null && (typeof ifLastRun !== 'string' || !RUN_ID.test(ifLastRun)))) {
      return json(400, { error: 'ifLastRun must be the runId of the last run you were shown, or null if there was none.' })
    }

    let run
    try {
      run = await readRun(client)
    } catch (readError) {
      console.error('Error reading the last run before a start:', readError)
      return json(500, { error: 'Failed to check the last run; nothing was started.' })
    }
    const now = clock()
    const { row, record } = run
    const lastRun = lastRunFrom({ row, record, now })
    if (lockHeld(row, now)) {
      return json(409, {
        error: record?.finishedAt
          ? `The last run has finished, but no run can start until ${lockEnds(row)}. Go back and look again then.`
          : 'A run is already going.',
        lastRun
      })
    }
    // A row with no runId (cleared by hand) holds no run the admin could have seen
    if (ifLastRun !== null && !row?.runId) {
      return json(409, { error: 'The run you saw is no longer recorded, so this one didn\'t start. Go back and look again.', lastRun: null })
    }
    if ((row?.runId ?? null) !== ifLastRun) {
      return json(409, {
        error: 'Another run has started since you last looked, so this one didn\'t start. Check that run\'s result first.',
        lastRun
      })
    }

    const runId = newRunId()
    let recordedAt
    try {
      recordedAt = await appendRecord(audit, AUDIT_TABLE_NAME, {
        targetEmail: START_TARGET,
        action: 'alpha-invite.start',
        admin,
        detail: { runId, count, ifLastRun }
      })
    } catch (auditError) {
      console.error('Error recording a start:', auditError)
      return json(500, { error: 'Failed to record the action; nothing was started.' })
    }

    // Says the recorded start didn't happen. Only when that's certain.
    const aborted = async (why) => {
      try {
        await appendRecord(audit, AUDIT_TABLE_NAME, {
          targetEmail: START_TARGET,
          action: 'alpha-invite.start.aborted',
          admin,
          detail: { corrects: recordedAt, why, runId }
        })
      } catch (recordError) {
        console.error('Error recording the aborted start:', recordError)
      }
    }

    // Out of time for the invoke and its correction: certain not to start
    if (typeof context?.getRemainingTimeInMillis === 'function' && context.getRemainingTimeInMillis() < INVOKE_NEEDS_MS) {
      await aborted('There wasn\'t time left to start it; nothing was started.')
      return json(500, { error: 'The run didn\'t start: this took too long. Go back and look again.' })
    }

    const startedBy = startedByFrom(admin.adminEmail)
    const payload = { count, runId, ...(startedBy ? { startedBy } : {}), ifLastRun }
    try {
      await lambda.send(new InvokeCommand({
        FunctionName: INVITE_FUNCTION_NAME,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(JSON.stringify(payload))
      }))
    } catch (invokeError) {
      console.error(`Error starting run ${runId}:`, invokeError)
      const why = neverQueued(invokeError)
      if (why) {
        await aborted(`${why}; nothing was started.`)
        return json(500, { error: `The run didn't start: ${why}.` })
      }
      // No answer, a network error or a 5xx: it may have been queued even so
      return json(502, { error: 'The run may not have started. Following it will tell.', runId })
    }
    return json(202, { runId })
  }
}

export const handler = makeHandler()
