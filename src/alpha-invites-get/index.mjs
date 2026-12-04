import { json } from '../shared/request.mjs'
import { tableClient } from '../shared/clients.mjs'
import { RUN_ID, readRun, runState } from '../shared/invite-run.mjs'

// GET /alpha-invites/{runId}: how a run this console started is doing, from
// the invite-run row and the run's own record (shared/invite-run.mjs, runState):
// going, done, refused, cut-off, or nothing-yet. Never another run's details
// as this one's.

export function makeHandler ({ client = tableClient(), clock = Date.now } = {}) {
  return async (event) => {
    const runId = event.pathParameters?.runId ?? ''
    if (!RUN_ID.test(runId)) {
      return json(400, { error: 'runId must be 1 to 100 letters, digits or hyphens.' })
    }
    let run
    try {
      run = await readRun(client, runId)
    } catch (error) {
      console.error(`Error reading run ${runId}:`, error)
      return json(500, { error: 'Failed to read the run.' })
    }
    return json(200, runState({ ...run, runId, now: clock() }))
  }
}

export const handler = makeHandler()
