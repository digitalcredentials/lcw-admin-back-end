// Request helpers for the bundled handlers (CodeUri: src/): the JSON answer,
// who the authorizer proved the caller to be, and the email in the path. The
// handlers packaged from their own directory (CodeUri: src/<name>/) keep their
// own copies, since SAM copies only that directory for them.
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
