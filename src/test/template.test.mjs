// The attribute lists in template.yaml's IAM match what the code reads and
// writes. sam local doesn't enforce IAM, so a field added to the code alone
// passes every other check and fails only once deployed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { READ as SIGNUPS_GET_READ } from '../alpha-signups-get/index.mjs'
import { READ as PUT_BACK_READ, WRITE as PUT_BACK_WRITE } from '../alpha-signup-put-back/index.mjs'

const template = await readFile(new URL('../../template.yaml', import.meta.url), 'utf8')

// A resource's lines: from its name to the next resource at the same indent
function resource (name) {
  const start = template.indexOf(`\n  ${name}:\n`)
  assert.notEqual(start, -1, `template.yaml has no ${name}`)
  const rest = template.slice(start + 1)
  const end = rest.slice(1).search(/\n {2}[A-Za-z]+:\n/)
  return end === -1 ? rest : rest.slice(0, end + 1)
}

// The dynamodb:Attributes list of the statement allowing `action`
function attributes (resourceName, action) {
  const lines = resource(resourceName).split('\n')
  const at = lines.findIndex((line) => line.trim() === `Action: ${action}`)
  assert.notEqual(at, -1, `${resourceName} allows no ${action}`)
  const statementEnd = lines.findIndex((line, i) => i > at && /^\s+- Effect:/.test(line))
  const statement = lines.slice(at, statementEnd === -1 ? undefined : statementEnd)
  const listAt = statement.findIndex((line) => line.trim() === 'dynamodb:Attributes:')
  assert.notEqual(listAt, -1, `${resourceName}'s ${action} has no dynamodb:Attributes condition`)
  const names = []
  for (const line of statement.slice(listAt + 1)) {
    if (/^\s+#/.test(line)) continue
    const item = line.match(/^\s+- (\S+)\s*$/)
    if (!item) break
    names.push(item[1])
  }
  return names.sort()
}

const sorted = (names) => [...names].sort()

test('GET /alpha-signups: IAM allows exactly the attributes the code reads', () => {
  assert.deepEqual(attributes('AlphaSignupsGetFunction', 'dynamodb:Query'), sorted(SIGNUPS_GET_READ))
})

test('put-back: IAM allows exactly the key and the attributes the code reads', () => {
  assert.deepEqual(attributes('AlphaSignupPutBackFunction', 'dynamodb:GetItem'), sorted(['email', ...PUT_BACK_READ]))
})

test('put-back: IAM allows exactly the key and the attributes the code writes', () => {
  assert.deepEqual(attributes('AlphaSignupPutBackFunction', 'dynamodb:UpdateItem'), sorted(['email', ...PUT_BACK_WRITE]))
})

// What lcw-welcome keeps about a person's code (store.mjs). The lists above
// match the code; this keeps the code from asking for these, in both places.
const CODE_ATTRIBUTES = ['code', 'link', 'expiresAt']

test('no alpha route can read or write a code, its invite link or its expiry', () => {
  for (const [name, action] of [
    ['AlphaSignupsGetFunction', 'dynamodb:Query'],
    ['AlphaSignupPutBackFunction', 'dynamodb:GetItem'],
    ['AlphaSignupPutBackFunction', 'dynamodb:UpdateItem']
  ]) {
    const allowed = attributes(name, action)
    assert.deepEqual(allowed.filter((attribute) => CODE_ATTRIBUTES.includes(attribute)), [], `${name} ${action}`)
  }
})
