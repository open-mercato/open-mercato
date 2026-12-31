#!/usr/bin/env node
// Copies workflow secrets from the 1Password vaults, where people maintain them, to the 1Password
// Environments that Credential Broker hands to GitHub Actions (CONTRIBUTING.md § One-time setup).
// The broker cannot read vaults, so every rotation needs this copy.
//
//   node scripts/ci/sync-1password-environments.mjs            compare every copy with its vault
//   node scripts/ci/sync-1password-environments.mjs --write    copy what is missing or differs
//
// `--environment <name>` limits the run and may be repeated. Values travel only through pipes to and
// from `op`: they are never printed and never passed as an argument.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const account = 'openmercato.1password.eu'
const releaseApp = {
  RELEASE_APP_CLIENT_ID: 'op://open-mercato-release/release-app/client-id',
  RELEASE_APP_PRIVATE_KEY: 'op://open-mercato-release/release-app/private-key',
}

export const environments = {
  'open-mercato-release-automation': releaseApp,
  'open-mercato-production': releaseApp,
  'open-mercato-docs-production': {
    CLOUDFLARE_API_TOKEN: 'op://open-mercato-docs/cloudflare/api-token',
    CLOUDFLARE_ACCOUNT_ID: 'op://open-mercato-docs/cloudflare/account-id',
  },
  'open-mercato-preview-sandbox': {
    MERCATO_API_TOKEN: 'op://open-mercato-sandbox/mercato-sandbox/api-token',
  },
}

function runOp(args, input) {
  const result = spawnSync('op', ['--account', account, ...args], { input, encoding: 'utf8' })
  if (result.error) throw new Error(`[internal] cannot run op: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`[internal] op ${args.slice(0, 3).join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout
}

const checksum = (value) => createHash('sha256').update(value).digest('hex')

export function syncEnvironment(environment, { write = false, op = runOp, log = console.log } = {}) {
  const secrets = environments[environment]
  if (!secrets) throw new Error(`[internal] unknown 1Password Environment ${environment}`)

  const target = ['--environment', environment]
  const readNames = () => JSON.parse(op(['environment', 'secret', 'list', environment, '--format', 'json'])).map(({ name }) => name)
  const compare = (name, expected, names) => {
    if (!names.includes(name)) return 'missing'
    const { value } = JSON.parse(op(['environment', 'secret', 'get', name, ...target, '--reveal', '--format', 'json']))
    return checksum(value) === expected ? 'equal' : 'different'
  }

  const names = readNames()
  let inSync = true
  for (const [name, reference] of Object.entries(secrets)) {
    const value = op(['read', '--no-newline', reference])
    if (value === '') throw new Error(`[internal] ${reference} is empty`)
    const expected = checksum(value)
    let state = compare(name, expected, names)
    if (write && state !== 'equal') {
      const command = state === 'missing' ? 'create' : 'edit'
      op(['environment', 'secret', command, name, '-', ...target], JSON.stringify({ value }))
      const copied = compare(name, expected, readNames())
      state = copied === 'equal' ? 'copied' : copied
    }
    if (state === 'missing' || state === 'different') inSync = false
    log(`${environment}  ${name}  ${state}`)
  }

  for (const name of names.filter((candidate) => !(candidate in secrets))) {
    inSync = false
    log(`${environment}  ${name}  unexpected: workflows load every secret here, so remove it`)
  }
  return inSync
}

function main() {
  const { values } = parseArgs({
    options: { environment: { type: 'string', multiple: true }, write: { type: 'boolean', default: false } },
  })
  let inSync = true
  for (const environment of values.environment ?? Object.keys(environments)) {
    try {
      inSync = syncEnvironment(environment, { write: values.write }) && inSync
    } catch (error) {
      inSync = false
      console.error(`${environment}  ${error.message}`)
    }
  }
  process.exitCode = inSync ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
