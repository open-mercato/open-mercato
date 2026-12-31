import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'

const ci = parse(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))
const backupsFlag = 'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS'
const apmFlag = 'OM_ENABLE_ENTERPRISE_MODULES_APM'

test('CI builds and type checks the app with enterprise backups and APM enabled (#11703)', () => {
  assert.equal(ci.env.OM_ENABLE_ENTERPRISE_MODULES, 'true')
  assert.equal(ci.env[backupsFlag], 'true')
  assert.equal(ci.env[apmFlag], 'true')
})

test('no job or step overrides the backups or APM flags', () => {
  for (const [jobId, job] of Object.entries(ci.jobs)) {
    assert.ok(!(backupsFlag in (job.env ?? {})), `job ${jobId} overrides ${backupsFlag}`)
    assert.ok(!(apmFlag in (job.env ?? {})), `job ${jobId} overrides ${apmFlag}`)
    for (const step of job.steps ?? []) {
      assert.ok(!(backupsFlag in (step.env ?? {})), `a step of job ${jobId} overrides ${backupsFlag}`)
      assert.ok(!(apmFlag in (step.env ?? {})), `a step of job ${jobId} overrides ${apmFlag}`)
    }
  }
})
