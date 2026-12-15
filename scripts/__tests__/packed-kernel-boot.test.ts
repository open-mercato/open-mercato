import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  KERNEL_EXCLUDED_CORE_DIRECTORIES,
  PACKED_KERNEL_CORE_MODULE_IDS,
  PACKED_KERNEL_MODULE_IDS,
  PACKED_KERNEL_MODULES,
  SEPARATE_BUSINESS_PACKAGES,
} from '../lib/packed-kernel-modules.ts'

const coreModulesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/core/src/modules')
const coreModuleDirectories = fs.readdirSync(coreModulesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

const specKeepList = [
  'api_docs', 'api_keys', 'attachments', 'audit_logs', 'auth', 'configs', 'dictionaries',
  'directory', 'entities', 'feature_toggles', 'forms', 'integrations', 'messages',
  'notifications', 'perspectives', 'progress', 'query_index', 'seeds', 'translations',
  'widgets', 'data_sync', 'design_system', 'payment_gateways',
]

test('packed kernel boots every enableable module the modularization spec keeps in core', () => {
  const expected = specKeepList.filter((id) => !(id in KERNEL_EXCLUDED_CORE_DIRECTORIES)).sort()
  assert.deepEqual([...PACKED_KERNEL_CORE_MODULE_IDS].sort(), expected)
})

test('every packed kernel core module is an enableable core module', () => {
  for (const id of PACKED_KERNEL_CORE_MODULE_IDS) {
    assert.ok(fs.existsSync(path.join(coreModulesDir, id, 'index.ts')), `${id} must ship a module index`)
  }
})

test('packed kernel module ids are unique and include the events and search peers', () => {
  assert.equal(new Set(PACKED_KERNEL_MODULE_IDS).size, PACKED_KERNEL_MODULE_IDS.length)
  assert.deepEqual(
    PACKED_KERNEL_MODULES.filter((module) => module.from !== '@open-mercato/core'),
    [{ id: 'events', from: '@open-mercato/events' }, { id: 'search', from: '@open-mercato/search' }],
  )
})

test('every core module directory is kept, moved out, or explicitly excluded from the kernel boot', () => {
  const movedOut = new Set<string>(SEPARATE_BUSINESS_PACKAGES)
  const kept = new Set<string>(PACKED_KERNEL_CORE_MODULE_IDS)
  const unclassified = coreModuleDirectories.filter((id) =>
    !kept.has(id) && !movedOut.has(id.replace(/_/g, '-')) && !(id in KERNEL_EXCLUDED_CORE_DIRECTORIES),
  )
  assert.deepEqual(unclassified, [], 'Classify new core module directories for the packed kernel boot')
  const overlap = coreModuleDirectories.filter((id) => kept.has(id) && movedOut.has(id.replace(/_/g, '-')))
  assert.deepEqual(overlap, [])
})
