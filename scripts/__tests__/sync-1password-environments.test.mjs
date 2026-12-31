import assert from 'node:assert/strict'
import test from 'node:test'
import { environments, syncEnvironment } from '../ci/sync-1password-environments.mjs'

const environment = 'open-mercato-docs-production'
const vault = {
  'op://open-mercato-docs/cloudflare/api-token': 'fixture-token',
  'op://open-mercato-docs/cloudflare/account-id': 'fixture-line-1\nfixture-line-2\n',
}

function fakeOp(copies) {
  const calls = []
  const op = (args, input) => {
    calls.push(args)
    if (args[0] === 'read') return vault[args.at(-1)]
    const [, , command, name] = args
    if (command === 'list') assert.deepEqual(args.slice(3), [environment, '--format', 'json'], 'op takes the Environment as an argument here')
    else assert.equal(args[args.indexOf('--environment') + 1], environment)
    if (command === 'list') return JSON.stringify(Object.keys(copies).map((key) => ({ name: key })))
    if (command === 'get') return JSON.stringify({ value: copies[name] })
    copies[name] = JSON.parse(input).value
    return ''
  }
  return { op, calls }
}

function run(copies, write) {
  const lines = []
  const { op, calls } = fakeOp(copies)
  const inSync = syncEnvironment(environment, { write, op, log: (line) => lines.push(line) })
  return { inSync, lines, calls, commands: calls.map((args) => args[2]) }
}

test('a comparison reports missing and different copies without changing anything', () => {
  const copies = { CLOUDFLARE_API_TOKEN: 'old-token' }
  const { inSync, lines, commands } = run(copies, false)

  assert.equal(inSync, false)
  assert.match(lines[0], /CLOUDFLARE_API_TOKEN {2}different/)
  assert.match(lines[1], /CLOUDFLARE_ACCOUNT_ID {2}missing/)
  assert.ok(!commands.includes('create') && !commands.includes('edit'))
  assert.deepEqual(copies, { CLOUDFLARE_API_TOKEN: 'old-token' })
})

test('--write creates missing copies, edits different ones and keeps line breaks', () => {
  const copies = { CLOUDFLARE_API_TOKEN: 'old-token' }
  const { inSync, commands } = run(copies, true)

  assert.equal(inSync, true)
  assert.ok(commands.includes('create') && commands.includes('edit'))
  assert.deepEqual(copies, {
    CLOUDFLARE_API_TOKEN: vault['op://open-mercato-docs/cloudflare/api-token'],
    CLOUDFLARE_ACCOUNT_ID: vault['op://open-mercato-docs/cloudflare/account-id'],
  })
  assert.equal(run(copies, false).inSync, true)
})

test('values reach neither the output nor the op arguments', () => {
  const { lines, calls } = run({ CLOUDFLARE_API_TOKEN: 'old-token' }, true)
  const visible = JSON.stringify([lines, calls])

  for (const value of ['old-token', 'fixture-token', 'fixture-line-1']) assert.ok(!visible.includes(value))
})

test('a secret no workflow expects fails the comparison', () => {
  const copies = {}
  run(copies, true)
  const { inSync, lines } = run({ ...copies, EXTRA: 'x' }, false)

  assert.equal(inSync, false)
  assert.match(lines.at(-1), /EXTRA {2}unexpected/)
})

test('an unknown Environment is refused', () => {
  assert.throws(() => syncEnvironment('unknown', { op: () => '' }), /unknown 1Password Environment/)
  assert.ok(environments[environment])
})
