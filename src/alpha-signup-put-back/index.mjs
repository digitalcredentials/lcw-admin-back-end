import { GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb'
import { appendRecord } from '../shared/audit.mjs'
import { adminFrom, json, pathEmail, readBody } from '../shared/request.mjs'
import { AUDIT_TABLE_NAME, SIGNUPS_TABLE_NAME, auditClient, tableClient } from '../shared/clients.mjs'

// POST /alpha-signups/{email}/put-back: puts a sign-up set aside as "failed"
// back in the queue, in its old place by sign-up time. The same update as
// lcw-welcome's RUNBOOK.md ("put it back in the queue"): only from failed, to
// queued, removing its failures count so it starts again.
//
// In order: who's asking; the body and path; the row (404 or 409 here change
// and record nothing); the audit record; the write, once. Only a write refused
// by its condition is certain not to have landed, so only that is corrected
// with an .aborted record.

// What it reads and writes on a sign-up, besides the key (email). IAM allows
// only these (template.yaml; checked by test/template.test.mjs). The row also
// holds the person's code and invite link, which this never asks for.
export const READ = ['status', 'failures']
export const WRITE = ['status', 'failures']

const NOT_FAILED = 'This sign-up isn\'t set aside as failed, so it wasn\'t changed. Reload to see where it is.'

export function makeHandler ({ client = tableClient(), audit = auditClient() } = {}) {
  return async (event) => {
    const admin = adminFrom(event)
    if (!admin.adminDid) {
      console.error('Refusing a put-back: the request carries no admin identity')
      return json(500, { error: 'Could not establish who is making this request.' })
    }
    const { body, error } = await readBody(event)
    if (error) return json(400, { error })
    if (Object.keys(body).length > 0) return json(400, { error: 'The request body must be {}.' })
    const email = pathEmail(event)
    if (!email) return json(400, { error: 'Missing email in path.' })

    let row
    try {
      ({ Item: row } = await client.send(new GetItemCommand({
        TableName: SIGNUPS_TABLE_NAME,
        Key: { email: { S: email } },
        // Only what it needs: the row also holds the person's code and invite link
        ProjectionExpression: READ.map((name) => `#${name}`).join(', '),
        ExpressionAttributeNames: Object.fromEntries(READ.map((name) => [`#${name}`, name])),
        ConsistentRead: true
      })))
    } catch (readError) {
      console.error('Error reading a sign-up before a put-back:', readError)
      return json(500, { error: 'Failed to read the sign-up; nothing changed.' })
    }
    if (!row) return json(404, { error: 'No such sign-up.' })
    if (row.status?.S !== 'failed') return json(409, { error: NOT_FAILED })

    let recordedAt
    try {
      recordedAt = await appendRecord(audit, AUDIT_TABLE_NAME, {
        targetEmail: email,
        action: 'alpha-signup.put-back',
        admin,
        // What the write removes, so a mistaken put-back can be undone
        detail: row.failures?.N !== undefined ? { failures: Number(row.failures.N) } : {}
      })
    } catch (auditError) {
      console.error('Error recording a put-back:', auditError)
      return json(500, { error: 'Failed to record the action; nothing changed.' })
    }

    try {
      await client.send(new UpdateItemCommand({
        TableName: SIGNUPS_TABLE_NAME,
        Key: { email: { S: email } },
        UpdateExpression: 'SET #status = :queued REMOVE #failures',
        ConditionExpression: '#status = :failed',
        ExpressionAttributeNames: { '#status': 'status', '#failures': 'failures' },
        ExpressionAttributeValues: { ':queued': { S: 'queued' }, ':failed': { S: 'failed' } }
      }))
    } catch (writeError) {
      // Tried once, so a refused condition means this write didn't land
      if (writeError.name === 'ConditionalCheckFailedException') {
        try {
          await appendRecord(audit, AUDIT_TABLE_NAME, {
            targetEmail: email,
            action: 'alpha-signup.put-back.aborted',
            admin,
            detail: {
              corrects: recordedAt,
              why: 'The sign-up changed or was removed before it could be put back; nothing was changed.'
            }
          })
        } catch (recordError) {
          console.error('Error recording the aborted put-back:', recordError)
        }
        return json(409, { error: NOT_FAILED })
      }
      // It may have landed (an answer lost): nothing more is recorded
      console.error('Error putting a sign-up back:', writeError)
      return json(500, { error: 'The sign-up may have been changed. Reload to see.' })
    }
    return json(200, { email, status: 'queued' })
  }
}

export const handler = makeHandler()
