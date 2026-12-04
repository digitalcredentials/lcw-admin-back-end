// The DynamoDB client for lcw-welcome's tables, with this API's time limits,
// and the tables' names. The tables belong to the lcw-welcome sign-up stack
// (its signup/README.md, "Inviting the next group", is how they're used).
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'

export const SIGNUPS_TABLE_NAME = process.env.SIGNUPS_TABLE_NAME ?? 'lcw-welcome-signups'
export const COUNTERS_TABLE_NAME = process.env.COUNTERS_TABLE_NAME ?? 'lcw-welcome-counters'

// Every call gives up after 1.5 seconds: half a second to connect, a second to
// answer. throwOnRequestTimeout, as newer SDKs only log a warning at
// requestTimeout without it. Tried once, unless a caller says otherwise.
const requestHandler = { requestTimeout: 1000, connectionTimeout: 500, throwOnRequestTimeout: true }

// DYNAMO_ENDPOINT_URL is for local development only; empty in every deployed
// environment.
export function tableClient ({ maxAttempts = 1 } = {}) {
  const endpoint = process.env.DYNAMO_ENDPOINT_URL
  return new DynamoDBClient({ ...(endpoint ? { endpoint } : {}), requestHandler, maxAttempts })
}
