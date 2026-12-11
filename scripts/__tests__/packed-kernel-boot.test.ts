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
import { resolvePreset, VALID_PRESET_IDS } from '../../packages/create-app/src/lib/starter-presets.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const coreModulesDir = path.join(repoRoot, 'packages/core/src/modules')
const templateDir = path.join(repoRoot, 'packages/create-app/template')
const businessPackageNames = SEPARATE_BUSINESS_PACKAGES.map((name) => `@open-mercato/${name}`)
const MOVED_ECOMMERCE_PACKAGES = [
  '@open-mercato/assisted-selling', '@open-mercato/availability', '@open-mercato/cart',
  '@open-mercato/customer-groups', '@open-mercato/ecommerce', '@open-mercato/promotions',
]

function readDependencyPlan(manifestPath: string): Set<string> {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  return new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})])
}

function readUnconditionalModulePackages(modulesPath: string): Set<string> {
  const source = fs.readFileSync(modulesPath, 'utf8')
  const literalStart = source.indexOf('export const enabledModules')
  const literalEnd = source.indexOf('\n]', literalStart)
  assert.ok(literalStart >= 0 && literalEnd > literalStart, `${modulesPath} must declare an enabledModules literal`)
  const packages = new Set<string>()
  for (const line of source.slice(literalStart, literalEnd).split('\n')) {
    if (line.trim().startsWith('//')) continue
    for (const match of line.matchAll(/from:\s*'(@open-mercato\/[a-z0-9-]+)'/g)) packages.add(match[1])
  }
  return packages
}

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

test('the create-app template installs no separately distributed business package', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/create-app/template/package.json.template'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})])
  const installed = SEPARATE_BUSINESS_PACKAGES.filter((name) => declared.has(`@open-mercato/${name}`))
  assert.deepEqual(installed, [], 'A scaffold must install business packages only when it enables them')
})

test('every starter preset installs each package it enables and no business package it leaves disabled', () => {
  const plan = readDependencyPlan(path.join(templateDir, 'package.json.template'))
  const checkedNonCorePackages = new Set<string>()
  for (const presetId of VALID_PRESET_IDS) {
    const preset = resolvePreset(presetId)
    const enabled = preset.isClassic
      ? readUnconditionalModulePackages(path.join(templateDir, 'src/modules.ts'))
      : new Set(preset.modules.map((module) => module.from).filter((from) => from.startsWith('@open-mercato/')))
    const missing = [...enabled].filter((name) => !plan.has(name))
    assert.deepEqual(missing, [], `Preset ${presetId} enables modules from packages the scaffold does not install`)
    const unselected = businessPackageNames.filter((name) => plan.has(name) && !enabled.has(name))
    assert.deepEqual(unselected, [], `Preset ${presetId} installs business packages it does not enable`)
    for (const name of enabled) if (name !== '@open-mercato/core') checkedNonCorePackages.add(name)
  }
  assert.ok(checkedNonCorePackages.has('@open-mercato/channel-imap'), 'The crm preset must prove an enabled non-core package is installed')
})

test('the monorepo app declares every moved eCommerce package it enables', () => {
  const enabled = readUnconditionalModulePackages(path.join(repoRoot, 'apps/mercato/src/modules.ts'))
  const plan = readDependencyPlan(path.join(repoRoot, 'apps/mercato/package.json'))
  for (const name of MOVED_ECOMMERCE_PACKAGES) {
    assert.ok(businessPackageNames.includes(name), `${name} must stay out of the packed kernel`)
    assert.ok(enabled.has(name), `apps/mercato must enable ${name}`)
    assert.ok(plan.has(name), `apps/mercato must declare ${name} because it enables it`)
  }
  const undeclared = businessPackageNames.filter((name) => enabled.has(name) && !plan.has(name))
  assert.deepEqual(undeclared, [], 'apps/mercato must declare every business package it enables')
})
