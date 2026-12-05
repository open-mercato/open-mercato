import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildModuleIndex } from '@open-mercato/cli/lib/module-index'
import { createResolver } from '@open-mercato/cli/lib/resolver'
import { buildPresetInventory } from '../../scripts/preset-inventory.mjs'
import { requirePackageBuild } from './package-build-artifacts.js'
import { resolvePreset } from './starter-presets.js'

const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))

requirePackageBuild(packageRoot)
const modules = buildModuleIndex(createResolver(repositoryRoot))

test('the packaged preset inventory is current with the preset definitions and module metadata', () => {
  const expected = buildPresetInventory(modules)
  assert.equal(
    readFileSync(join(packageRoot, 'dist', 'preset-inventory.json'), 'utf8'),
    `${JSON.stringify(expected, null, 2)}\n`,
  )
})

test('a CRM selection without scheduler reports automatic mailbox polling as inactive', () => {
  const crm = resolvePreset('crm').modules
  const { crmStock, crmWithoutScheduler } = buildPresetInventory(modules, {
    crmStock: crm,
    crmWithoutScheduler: crm.filter(({ id }) => id !== 'scheduler'),
  })
  const isMailboxPolling = (entry: { moduleId: string; peerId: string }) =>
    entry.moduleId === 'communication_channels' && entry.peerId === 'scheduler'
  assert.ok(!crmStock.some(isMailboxPolling))
  const mailboxPolling = crmWithoutScheduler.find(isMailboxPolling)
  assert.ok(mailboxPolling)
  assert.equal(mailboxPolling.peerPackage, '@open-mercato/scheduler')
  assert.match(mailboxPolling.capability, /poll/i)
})
