// Request helpers for the bundled handlers (CodeUri: src/): the JSON answer,
// who the authorizer proved the caller to be, the email in the path, and a
// request body checked against its signed digest. The handlers packaged from
// their own directory (CodeUri: src/<name>/) keep their own copies, since SAM
// copies only that directory for them.
import { verifyHeaderValue } from '@interop/http-digest-header'

export const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
})

// The admin the authorizer proved the caller to be
export function adminFrom (event) {
  const context = event.requestContext?.authorizer?.lambda ?? {}
  return { adminDid: String(context.adminDid ?? ''), adminEmail: String(context.adminEmail ?? '') }
}

// API Gateway hands path parameters over already decoded, but an email
// containing a '+' survives a second decode unharmed, and sam local is less
// consistent, so decode defensively. Used as the row's key exactly.
export const pathEmail = (event) => {
  const raw = event.pathParameters?.email ?? ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

// The request body, parsed, once it's proved to be the body the caller signed.
// The authorizer proved the Digest header genuine, but it never sees the body
// (README, "A request body has to be authenticated in two places").
export async function readBody (event) {
  // API Gateway lowercases header names; sam local keeps the caller's case
  const headerValue = Object.entries(event.headers ?? {}).find(([name]) => name.toLowerCase() === 'digest')?.[1]
  if (!headerValue) return { error: 'The request body must come with a signed digest.' }
  const raw = event.body ?? ''
  const data = event.isBase64Encoded ? new Uint8Array(Buffer.from(raw, 'base64')) : new TextEncoder().encode(raw)
  const { verified } = await verifyHeaderValue({ data, headerValue })
  if (!verified) return { error: "The request body doesn't match its signed digest." }
  try {
    const body = JSON.parse(new TextDecoder().decode(data))
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new TypeError('not an object')
    return { body }
  } catch {
    return { error: 'The request body must be a JSON object.' }
  }
}
