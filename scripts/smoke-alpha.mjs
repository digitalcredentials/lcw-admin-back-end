// The alpha sign-up routes, end to end, for scripts/smoke.mjs: the running API
// (sam local), DynamoDB Local, and lcw-welcome's real "invite the next N" code
// behind a stand-in for Lambda's Invoke API on this computer.
//
// The stand-in behaves as the deployed function is set up to
// (lcw-welcome's signup/template.yaml): a background start answers 202 at
// once, and starts run one at a time (ReservedConcurrentExecutions: 1), each
// held back until the one before has finished. It runs lcw-welcome's own
// service code (service.mjs and store.mjs, from --welcome) against the same
// DynamoDB Local tables, with made-up codes and no emails sent. It can also
// refuse an invoke, or take one and never answer.
//
// It resets the local invite-run row and seeds sign-ups of its own
// (alpha-smoke-*@example.org, signed up in 2000 so they're first in line).
// DynamoDB Local only: the AWS credentials are made up.
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CreateTableCommand, DeleteItemCommand, GetItemCommand, PutItemCommand, ScanCommand
} from '@aws-sdk/client-dynamodb'

const SIGNUPS = 'lcw-welcome-signups'
const COUNTERS = 'lcw-welcome-counters'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function runAlphaChecks ({ call, check, dynamo, endpoint, welcomeDir, standInPort, pathSegment }) {
  const dir = resolve(welcomeDir)
  if (!existsSync(join(dir, 'service.mjs')) || !existsSync(join(dir, 'node_modules'))) {
    throw new Error(`--welcome ${dir} must be lcw-welcome's signup/src, with its packages installed (npm ci there)`)
  }
  const { makeService, configFromEnv } = await import(pathToFileURL(join(dir, 'service.mjs')))
  const { dynamoStore, tableClient } = await import(pathToFileURL(join(dir, 'store.mjs')))

  // ---- lcw-welcome's tables, in its shape (signup/template.yaml)
  for (const table of [
    {
      TableName: SIGNUPS,
      AttributeDefinitions: [
        { AttributeName: 'email', AttributeType: 'S' },
        { AttributeName: 'status', AttributeType: 'S' },
        { AttributeName: 'signedUpAt', AttributeType: 'S' }
      ],
      KeySchema: [{ AttributeName: 'email', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [{
        IndexName: 'status-index',
        KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }, { AttributeName: 'signedUpAt', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'ALL' }
      }],
      BillingMode: 'PAY_PER_REQUEST'
    },
    {
      TableName: COUNTERS,
      AttributeDefinitions: [{ AttributeName: 'key', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'key', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST'
    }
  ]) {
    try {
      await dynamo.send(new CreateTableCommand(table))
      console.log(`Created the local ${table.TableName} table`)
    } catch (error) {
      if (error.name !== 'ResourceInUseException') throw error
    }
  }

  const smokeStartedAt = new Date().toISOString()

  // ---- Seed: this run's own sign-ups, first in line; and no last run
  const seeded = []
  const signUp = async (n, fields) => {
    const email = `alpha-smoke-${n}@example.org`
    seeded.push(email)
    await dynamo.send(new PutItemCommand({
      TableName: SIGNUPS,
      Item: {
        email: { S: email },
        name: { S: `Smoke ${n}` },
        signedUpAt: { S: new Date(Date.UTC(2000, 0, 1, 0, 0, n)).toISOString() },
        status: { S: 'queued' },
        autoInvite: { N: '0' },
        ...fields
      }
    }))
    return email
  }
  // Any sign-ups left from an earlier smoke run go first
  const { Items: old = [] } = await dynamo.send(new ScanCommand({ TableName: SIGNUPS }))
  for (const row of old.filter((r) => r.email.S.startsWith('alpha-smoke-'))) {
    await dynamo.send(new DeleteItemCommand({ TableName: SIGNUPS, Key: { email: row.email } }))
  }
  await dynamo.send(new DeleteItemCommand({ TableName: COUNTERS, Key: { key: { S: 'invite-run' } } }))
  const queued = []
  for (let n = 1; n <= 12; n++) queued.push(await signUp(n, n === 1 ? { organization: { S: 'Smoke University' } } : {}))
  // A failed invite keeps the code it made, as lcw-welcome's rows do
  const failedEmail = await signUp(50, {
    status: { S: 'failed' },
    failures: { N: '3' },
    code: { S: 'smoke-secret-code' },
    link: { S: 'https://example.org/#/register?code=smoke-secret-code' }
  })
  console.log(`Seeded ${queued.length} queued sign-ups and 1 failed one (alpha-smoke-*@example.org)\n`)

  // ---- The stand-in for Lambda's Invoke API
  const outbox = []
  let mintDelayMs = 0
  const service = makeService({
    store: dynamoStore({
      client: tableClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' } }),
      signupsTable: SIGNUPS,
      countersTable: COUNTERS
    }),
    mintCode: async (email) => {
      if (mintDelayMs) await sleep(mintDelayMs)
      return { code: `smoke-${email}`, link: 'https://example.org/#/register?code=smoke', expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() }
    },
    sendEmail: async (message) => { outbox.push(message.to) },
    config: configFromEnv({}),
    log: { log () {}, warn () {}, error: (...parts) => console.log('        [invite function]', ...parts) }
  })
  // holdMs: how long each start waits before it runs, as Lambda can hold one back
  const standIn = { mode: 'normal', holdMs: 0, invokes: [], runs: [] }
  let queue = Promise.resolve()
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const match = request.url.match(/^\/2015-03-31\/functions\/([^/]+)\/invocations/)
      if (!match || request.method !== 'POST') { response.writeHead(404).end(); return }
      const event = JSON.parse(body || '{}')
      standIn.invokes.push({ name: decodeURIComponent(match[1]), type: request.headers['x-amz-invocation-type'], event })
      if (standIn.mode === 'refuse') {
        response.writeHead(403, { 'content-type': 'application/json', 'x-amzn-errortype': 'AccessDeniedException' })
        response.end(JSON.stringify({ Message: 'smoke: refused' }))
        return
      }
      // One at a time, each held back until the one before has finished
      const held = sleep(standIn.holdMs)
      queue = queue.then(async () => {
        await held
        const result = await service.inviteNext({ ...event, timeLeft: () => 900_000 })
        standIn.runs.push({ runId: event.runId, result })
      }).catch((error) => console.log('        [invite function] threw:', error.message))
      if (standIn.mode === 'lose-answer') return // queued, but the caller never hears
      response.writeHead(202).end()
    })
  })
  // A port in use fails the run (the caller reports it) rather than hanging
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(standInPort, '127.0.0.1', resolve)
  })

  const follow = async (runId, { until = ['done', 'refused', 'cut-off'], ms = 20_000 } = {}) => {
    const seen = []
    for (const end = Date.now() + ms; Date.now() < end;) {
      const got = await call('GET', `/alpha-invites/${runId}`)
      seen.push(got.body.state)
      if (until.includes(got.body.state)) return { ...got, seen }
      await sleep(300)
    }
    return { status: 0, body: {}, seen }
  }
  const status = async (email) => (await dynamo.send(new GetItemCommand({ TableName: SIGNUPS, Key: { email: { S: email } }, ConsistentRead: true }))).Item
  const invitedOf = (emails) => Promise.all(emails.map(status)).then((rows) => rows.filter((r) => r?.status?.S === 'invited').length)
  const idle = () => queue

  try {
    // ---- GET /alpha-signups, before any run
    const first = await call('GET', '/alpha-signups?next=3')
    check('GET /alpha-signups lists the next 3 in sign-up order, without codes', first.status === 200 &&
      JSON.stringify(first.body.next?.map((p) => p.email)) === JSON.stringify(queued.slice(0, 3)) &&
      first.body.next[0].organization === 'Smoke University' && !('organization' in first.body.next[1]) &&
      first.body.next.every((p) => !('code' in p) && !('link' in p)), first.body)
    check('no codes or links, though the failed row holds one', !JSON.stringify(first.body).includes('smoke-secret-code'), first.body.failed)
    check('it lists the failed one, with its failures', first.body.failed?.some((p) => p.email === failedEmail && p.failures === 3), first.body.failed)
    check('it counts each status', ['queued', 'inviting', 'invited', 'failed'].every((s) => Number.isInteger(first.body.counts?.[s])) &&
      first.body.counts.queued >= 12 && first.body.counts.failed >= 1, first.body.counts)
    check('no run yet: canStart, and lastRun null', first.body.canStart === true && first.body.lastRun === null, first.body)

    // ---- A start, followed to the end
    const started = await call('POST', '/alpha-invites', { json: { count: 2, ifLastRun: null } })
    check('POST /alpha-invites answers 202 with a runId', started.status === 202 && typeof started.body.runId === 'string', started)
    const run1 = started.body.runId
    const done1 = await follow(run1)
    check('GET /alpha-invites/{runId} follows it to done, with its counts', done1.body.state === 'done' &&
      done1.body.result?.invited === 2 && done1.body.startedBy && done1.body.count === 2, done1.body)
    check('the background start reached the function as an Event, with the contract\'s payload', standIn.invokes[0]?.type === 'Event' &&
      standIn.invokes[0]?.name === 'lcw-welcome-invite' &&
      JSON.stringify(Object.keys(standIn.invokes[0]?.event ?? {}).sort()) === JSON.stringify(['count', 'ifLastRun', 'runId', 'startedBy']), standIn.invokes[0])
    check('the next two in line were invited, and emailed once each', await invitedOf(queued.slice(0, 2)) === 2 &&
      outbox.filter((to) => queued.slice(0, 2).includes(to)).length === 2, outbox)
    const after1 = await call('GET', '/alpha-signups?next=3')
    check('lastRun is that run, done; canStart again', after1.body.lastRun?.runId === run1 && after1.body.lastRun?.state === 'done' &&
      after1.body.canStart === true && after1.body.next?.[0]?.email === queued[2], after1.body)
    check('the run\'s record and row keep counts, not addresses', !JSON.stringify(after1.body.lastRun).includes('alpha-smoke-'), after1.body.lastRun)

    // ---- Refusals here: nothing recorded, nothing invoked
    const invokesBefore = standIn.invokes.length
    const stale = await call('POST', '/alpha-invites', { json: { count: 1, ifLastRun: null } })
    check('a start from a screen that saw no run, after one, is refused with that run', stale.status === 409 &&
      /started since you last looked/.test(stale.body.error) && stale.body.lastRun?.runId === run1, stale)
    const gone = await call('POST', '/alpha-invites', { json: { count: 1, ifLastRun: 'no-such-run' } })
    check('a start naming a run that isn\'t the last is refused', gone.status === 409, gone)
    const bad = await call('POST', '/alpha-invites', { json: { count: 2.5, ifLastRun: run1 } })
    check('a count that isn\'t a whole number is a 400', bad.status === 400, bad)
    const noIf = await call('POST', '/alpha-invites', { json: { count: 1 } })
    check('a start without ifLastRun is a 400', noIf.status === 400, noIf)
    check('none of those reached the function', standIn.invokes.length === invokesBefore, standIn.invokes.length - invokesBefore)

    // ---- Two admins at once: N invited, not 2N. Each start is held back 4
    // seconds, so both pass this API's check before either has started, and
    // the second waits for the first: the case only ifLastRun stops.
    // Each invite takes 3 seconds, so the run is still going for the checks
    // below even when sam local starts a fresh container for each request
    mintDelayMs = 3000
    standIn.holdMs = 4000
    const [a, b] = await Promise.all([
      call('POST', '/alpha-invites', { json: { count: 2, ifLastRun: run1 } }),
      call('POST', '/alpha-invites', { json: { count: 2, ifLastRun: run1 } })
    ])
    check('two admins clicking at once are both handed to the function (neither has started yet)', a.status === 202 && b.status === 202, [a, b])
    // While the first is going, a third is refused here
    let going
    for (const end = Date.now() + 10_000; Date.now() < end;) {
      going = await call('GET', '/alpha-signups')
      if (going.body.lastRun?.state === 'going') break
      await sleep(100)
    }
    const sawGoing = going.body.lastRun?.state === 'going'
    check('while a run is going: lastRun going, canStart false', sawGoing && going.body.canStart === false, going.body)
    // Only while it's going: sent after it had finished, this start would be a real run
    if (sawGoing) {
      const third = await call('POST', '/alpha-invites', { json: { count: 2, ifLastRun: going.body.lastRun.runId } })
      check('a start while a run is going is refused', third.status === 409 && third.body.error === 'A run is already going.', third)
    }
    const [endA, endB] = await Promise.all([follow(a.body.runId), follow(b.body.runId)])
    await idle()
    standIn.holdMs = 0
    const states = [endA.body.state, endB.body.state].sort()
    check('one ran and the held-back one was refused', JSON.stringify(states) === JSON.stringify(['done', 'refused']), [endA.body, endB.body])
    const refusedOne = endA.body.state === 'refused' ? endA.body : endB.body
    check('the refusal says why', /started since you last looked/.test(refusedOne.refused ?? ''), refusedOne)
    check('2 people invited, not 4', await invitedOf(queued.slice(2, 6)) === 2, await Promise.all(queued.slice(2, 6).map(status)))
    mintDelayMs = 0

    // ---- Lambda refusing the invoke: certain, so .aborted
    const last = (await call('GET', '/alpha-signups')).body.lastRun?.runId
    standIn.mode = 'refuse'
    const refused = await call('POST', '/alpha-invites', { json: { count: 1, ifLastRun: last } })
    check('Lambda refusing the invoke is a 500 "didn\'t start", with no runId', refused.status === 500 &&
      /didn't start/.test(refused.body.error) && refused.body.runId === undefined, refused)

    // ---- An invoke queued but its answer lost: 502 with the runId, and it can be followed
    standIn.mode = 'lose-answer'
    const lost = await call('POST', '/alpha-invites', { json: { count: 1, ifLastRun: last } })
    check('an invoke with no answer is a 502 with the runId', lost.status === 502 && typeof lost.body.runId === 'string', lost)
    standIn.mode = 'normal'
    const lostRun = await follow(lost.body.runId ?? 'missing')
    check('following that runId shows it went', lostRun.body.state === 'done' && lostRun.body.result?.invited === 1, lostRun.body)
    await idle()

    // ---- Audit records
    // Only this smoke run's records: the local log keeps earlier runs' too
    const audit = await call('GET', '/audit?limit=50')
    audit.body.entries = (audit.body.entries ?? []).filter((e) => e.createdAt >= smokeStartedAt)
    const actions = audit.body.entries.map((e) => e.action)
    check('starts are recorded, with the fixed target', (audit.body.entries ?? []).some((e) => e.action === 'alpha-invite.start' && e.targetEmail === 'alpha-invites' && e.detail?.runId === run1), audit.body.entries?.slice(0, 8))
    check('the refused invoke has its .aborted record; the lost answer has none', actions.filter((x) => x === 'alpha-invite.start.aborted').length === 1 &&
      (audit.body.entries ?? []).find((e) => e.action === 'alpha-invite.start.aborted')?.detail?.runId !== lost.body.runId, actions)
    check('refusals before the record left none: 5 starts recorded', actions.filter((x) => x === 'alpha-invite.start').length === 5, actions)

    // ---- Following: unknown and malformed runIds
    const unknown = await call('GET', '/alpha-invites/never-started')
    check('a runId never seen is nothing-yet', unknown.status === 200 && unknown.body.state === 'nothing-yet', unknown)
    const malformed = await call('GET', `/alpha-invites/${'x'.repeat(101)}`)
    check('a malformed runId is a 400', malformed.status === 400, malformed)

    // ---- Put-back
    const put = await call('POST', `/alpha-signups/${pathSegment(failedEmail)}/put-back`, { json: {} })
    const putRow = await status(failedEmail)
    check('put-back puts a failed sign-up back in the queue, and clears its failures', put.status === 200 &&
      put.body.status === 'queued' && putRow?.status?.S === 'queued' && putRow?.failures === undefined, { put, putRow })
    const again = await call('POST', `/alpha-signups/${pathSegment(failedEmail)}/put-back`, { json: {} })
    check('putting back one that isn\'t failed is a 409', again.status === 409, again)
    const missing = await call('POST', `/alpha-signups/${pathSegment('alpha-smoke-nobody@example.org')}/put-back`, { json: {} })
    check('putting back no one is a 404', missing.status === 404, missing)
    const putAudit = await call('GET', '/audit?limit=5')
    check('the put-back is recorded once, under the person\'s email', (putAudit.body.entries ?? []).filter((e) => e.action === 'alpha-signup.put-back' && e.targetEmail === failedEmail).length === 1, putAudit.body.entries)
    // Seeded last of the smoke sign-ups (signed up at :50), so it follows the 7 still queued
    const afterPut = await call('GET', '/alpha-signups')
    check('it\'s back in its old place by sign-up time', afterPut.body.next?.findIndex((p) => p.email === failedEmail) === 7 &&
      afterPut.body.next?.slice(0, 7).every((p) => queued.slice(5).includes(p.email)), afterPut.body.next?.slice(0, 9).map((p) => p.email))
  } finally {
    server.close()
  }
}
