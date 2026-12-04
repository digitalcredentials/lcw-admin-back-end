// What the alpha sign-up route tests share: fixed times, DynamoDB items from
// plain values, mocked counters reads, and signed request events.
import { mock } from 'node:test'
import { GetItemCommand } from '@aws-sdk/client-dynamodb'
import { createHeaderValue } from '@interop/http-digest-header'

// The handlers log every error path; the tests check the answers instead
export const quiet = () => mock.method(console, 'error', () => {})

export const NOW = Date.parse('2026-12-03T14:00:00.000Z')
// The contract's slack, written out: the tests check the code against it
export const SLACK_MS = 5_000
export const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString()
export const S = (value) => ({ S: value })
export const N = (value) => ({ N: String(value) })
export const admin = { adminDid: 'did:key:z6MkAdmin', adminEmail: 'admin@example.org' }

// A DynamoDB item from plain values
export const item = (fields) => Object.fromEntries(Object.entries(fields)
  .filter(([, value]) => value !== undefined)
  .map(([name, value]) => [name, typeof value === 'number' ? N(value) : S(value)]))

export const runRow = (fields) => item({ key: 'invite-run', ...fields })
export const runRecord = (runId, fields) => item({ key: `invite-run#${runId}`, runId, ...fields })
export const counts = (result) => JSON.stringify({ runId: 'r1', invited: 3, skipped: 0, failed: 0, capReached: false, stoppedEarly: false, stoppedOnFailures: false, ...result })

// Mocked counters reads: the row and records by key
export function countersWith (client, { row, records = {} }) {
  client.on(GetItemCommand).callsFake((input) => {
    const key = input.Key.key?.S
    if (key === 'invite-run') return { Item: row }
    if (key?.startsWith('invite-run#')) return { Item: records[key.slice('invite-run#'.length)] }
    return {}
  })
}

export async function signedEvent (body, { digestOf = body, ...rest } = {}) {
  const text = JSON.stringify(body)
  const signedText = JSON.stringify(digestOf)
  return {
    headers: { digest: await createHeaderValue({ data: new TextEncoder().encode(signedText) }) },
    body: text,
    isBase64Encoded: false,
    requestContext: { authorizer: { lambda: admin } },
    ...rest
  }
}

export const parse = (response) => ({ status: response.statusCode, body: JSON.parse(response.body) })
export const enoughTime = { getRemainingTimeInMillis: () => 18_000 }
