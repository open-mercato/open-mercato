import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { readEnvValue } from '../env-file.mjs'
import { ensureEnvFiles } from '../env-setup.mjs'

function makeTempRepo(context) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'om-env-setup-'))
  context.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  fs.mkdirSync(path.join(repo, 'apps', 'mercato'), { recursive: true })
  fs.writeFileSync(
    path.join(repo, 'apps', 'mercato', '.env.example'),
    [
      'DATABASE_URL=postgres://postgres:postgres@localhost:5432/open-mercato',
      'JWT_SECRET=change-me',
      'AUTH_SECRET=change-me',
      'LOOKUP_HASH_PEPPER=change-me',
      '',
    ].join('\n'),
  )
  return repo
}

test('ensureEnvFiles generates a 256-bit (64 hex char) LOOKUP_HASH_PEPPER by default', (context) => {
  const repo = makeTempRepo(context)
  const { appEnv } = ensureEnvFiles(repo, { env: {}, log: () => {}, warn: () => {} })
  const pepper = readEnvValue(appEnv, 'LOOKUP_HASH_PEPPER')
  assert.match(pepper ?? '', /^[a-f0-9]{64}$/)
})

test('ensureEnvFiles preserves a caller-supplied LOOKUP_HASH_PEPPER', (context) => {
  const repo = makeTempRepo(context)
  const supplied = 'b'.repeat(64)
  const { appEnv } = ensureEnvFiles(repo, {
    env: { LOOKUP_HASH_PEPPER: supplied },
    log: () => {},
    warn: () => {},
  })
  assert.equal(readEnvValue(appEnv, 'LOOKUP_HASH_PEPPER'), supplied)
})
