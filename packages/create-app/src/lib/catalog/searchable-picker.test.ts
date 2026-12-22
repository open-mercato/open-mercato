import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { runCatalogStep } from './catalog-step.js'
import {
  applySearchablePickerKey,
  canUseSearchablePicker,
  catalogModuleKey,
  CatalogPickerCancelledError,
  createSearchablePickerState,
  filterIndexedCatalogModules,
  formatCatalogModuleRow,
  indexCatalogModules,
  promptSearchableCatalogModules,
  renderSearchablePickerFrame,
  SearchablePickerUnavailableError,
  type SearchablePickerInput,
  type SearchablePickerOutput,
} from './searchable-picker.js'
import type { CatalogModule } from './types.js'

function makeModule(overrides: Partial<CatalogModule> & Pick<CatalogModule, 'id' | 'from' | 'title'>): CatalogModule {
  return {
    description: `${overrides.title} description`,
    requires: [],
    source: 'third-party',
    locator: `npm:${overrides.from}`,
    license: { spdx: 'MIT', kind: 'osi' },
    tier: 'verified',
    verifiedOn: ['0.11'],
    install: `yarn mercato module add ${overrides.from}@1.0.0 --allow-third-party`,
    installByLine: { '0.11': `yarn mercato module add ${overrides.from}@1.0.0 --allow-third-party` },
    inPresets: [],
    presetNote: null,
    conflictsWith: [],
    warning: null,
    ...overrides,
  }
}

const SAMPLE_MODULES: CatalogModule[] = [
  makeModule({ id: 'tax_gateway', from: '@ledger-labs-demo/tax-gateway', title: 'Tax Gateway' }),
  makeModule({
    id: 'data_sync',
    from: '@northstar-demo/data-sync',
    title: 'Durable Data Sync',
    tier: 'listed',
    requires: ['@northstar-demo/durable-work'],
    warning: 'A module in this preset owns the same backend route.',
  }),
  makeModule({ id: 'durable_work', from: '@northstar-demo/durable-work', title: 'Durable Work' }),
  makeModule({
    id: 'gateway_stripe',
    from: '@open-mercato/gateway-stripe',
    title: 'Stripe Payment Gateway',
    source: 'official',
    install: 'yarn mercato module add @open-mercato/gateway-stripe@0.11.0',
    installByLine: { '0.11': 'yarn mercato module add @open-mercato/gateway-stripe@0.11.0' },
  }),
  makeModule({ id: 'records_export', from: '@ledger-labs-demo/records-export', title: 'Records Export', source: 'community', tier: 'listed' }),
  makeModule({ id: 'records_export', from: '@northstar-demo/records-export', title: 'Records Export', source: 'community', tier: 'listed' }),
]

test('canUseSearchablePicker requires TTY streams, setRawMode and a non-dumb terminal', () => {
  const ttyIn = { isTTY: true, setRawMode: () => {} }
  const ttyOut = { isTTY: true }
  assert.equal(canUseSearchablePicker(ttyIn, ttyOut, { TERM: 'xterm-256color' }), true)
  assert.equal(canUseSearchablePicker(ttyIn, ttyOut, {}), true)
  assert.equal(canUseSearchablePicker(ttyIn, ttyOut, { TERM: 'dumb' }), false)
  assert.equal(canUseSearchablePicker(ttyIn, ttyOut, { TERM: 'DUMB' }), false)
  assert.equal(canUseSearchablePicker({ isTTY: true }, ttyOut, { TERM: 'xterm-256color' }), false)
  assert.equal(canUseSearchablePicker({ isTTY: false, setRawMode: () => {} }, ttyOut, { TERM: 'xterm-256color' }), false)
  assert.equal(canUseSearchablePicker(ttyIn, { isTTY: false }, { TERM: 'xterm-256color' }), false)
})

test('filterIndexedCatalogModules matches id, title and package case-insensitively and preserves original numbers and shared-ID disambiguation', () => {
  const indexed = indexCatalogModules(SAMPLE_MODULES)
  assert.deepEqual(
    filterIndexedCatalogModules(indexed, '').map((item) => item.originalIndex),
    [0, 1, 2, 3, 4, 5],
  )

  const byTitle = filterIndexedCatalogModules(indexed, 'durable data')
  assert.equal(byTitle.length, 1)
  assert.equal(byTitle[0]?.entry.id, 'data_sync')
  assert.equal(byTitle[0]?.originalIndex, 1)

  const narrowedShared = filterIndexedCatalogModules(indexed, '@northstar-demo/records-export')
  assert.equal(narrowedShared.length, 1)
  assert.equal(narrowedShared[0]?.originalIndex, 5)
  assert.equal(narrowedShared[0]?.shared, true, 'shared-ID flag must stay true when only one package is visible')
  const idWidth = Math.max(...SAMPLE_MODULES.map((entry) => entry.id.length))
  const rendered = formatCatalogModuleRow(narrowedShared[0]!, SAMPLE_MODULES.length, idWidth, '0.11')
  assert.match(rendered, /^6\. records_export  Records Export  \(@northstar-demo\/records-export · community · MIT · listed, installs on 0\.11\)$/)
})

test('applySearchablePickerKey accepts spaces in focused search input, toggles rows with space, and preserves picks across queries', () => {
  const indexed = indexCatalogModules(SAMPLE_MODULES)
  let state = createSearchablePickerState()

  for (const ch of 'durable data') {
    const next = applySearchablePickerKey(state, indexed, ch === ' ' ? { name: 'space', str: ' ' } : { str: ch })
    assert.equal(next.type, 'update')
    state = next.state
  }
  assert.equal(state.query, 'durable data')
  assert.equal(state.focusIndex, -1)

  // Move down to the single match and toggle it with Space.
  let action = applySearchablePickerKey(state, indexed, { name: 'down' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.equal(state.focusIndex, 0)

  action = applySearchablePickerKey(state, indexed, { name: 'space', str: ' ' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.deepEqual(state.selectedKeys, ['@northstar-demo/data-sync#data_sync'])

  // Type a non-matching query, verify empty matches keep selection, then clear with Esc.
  for (const ch of 'zzz') {
    action = applySearchablePickerKey(state, indexed, { str: ch })
    assert.equal(action.type, 'update')
    state = action.state
  }
  assert.equal(filterIndexedCatalogModules(indexed, state.query).length, 0)
  assert.deepEqual(state.selectedKeys, ['@northstar-demo/data-sync#data_sync'])

  action = applySearchablePickerKey(state, indexed, { name: 'escape' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.equal(state.query, '')
  assert.equal(state.focusIndex, -1)
  assert.deepEqual(state.selectedKeys, ['@northstar-demo/data-sync#data_sync'])

  // Filter to the second records_export package and select it.
  for (const ch of 'northstar-demo/records') {
    action = applySearchablePickerKey(state, indexed, { str: ch })
    assert.equal(action.type, 'update')
    state = action.state
  }
  action = applySearchablePickerKey(state, indexed, { name: 'down' })
  assert.equal(action.type, 'update')
  state = action.state
  action = applySearchablePickerKey(state, indexed, { name: 'space', str: ' ' })
  assert.equal(action.type, 'update')
  state = action.state

  // Confirm resolves exact package identities from the complete eligible list.
  action = applySearchablePickerKey(state, indexed, { name: 'return' })
  assert.equal(action.type, 'confirm')
  assert.deepEqual(
    action.selected.map(catalogModuleKey),
    ['@northstar-demo/data-sync#data_sync', '@northstar-demo/records-export#records_export'],
  )
})

test('applySearchablePickerKey supports empty confirm, Up returning to search input, toggle off, and Ctrl+C cancel', () => {
  const indexed = indexCatalogModules(SAMPLE_MODULES)
  let state = createSearchablePickerState()

  const emptyConfirm = applySearchablePickerKey(state, indexed, { name: 'return' })
  assert.equal(emptyConfirm.type, 'confirm')
  assert.deepEqual(emptyConfirm.selected, [])

  let action = applySearchablePickerKey(state, indexed, { name: 'down' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.equal(state.focusIndex, 0)

  action = applySearchablePickerKey(state, indexed, { name: 'space', str: ' ' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.equal(state.selectedKeys.length, 1)

  action = applySearchablePickerKey(state, indexed, { name: 'space', str: ' ' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.equal(state.selectedKeys.length, 0)

  action = applySearchablePickerKey(state, indexed, { name: 'up' })
  assert.equal(action.type, 'update')
  state = action.state
  assert.equal(state.focusIndex, -1)

  const cancelled = applySearchablePickerKey(state, indexed, { name: 'c', ctrl: true })
  assert.equal(cancelled.type, 'cancel')
})

test('renderSearchablePickerFrame shows warnings, empty-match guidance, counts and footnotes', () => {
  const indexed = indexCatalogModules(SAMPLE_MODULES)
  const initial = renderSearchablePickerFrame(createSearchablePickerState(), indexed, {
    line: '0.11',
    alreadyInAppCount: 1,
  })
  assert.ok(initial.plainLines.some((line) => line.includes('Search modules: ')))
  assert.ok(initial.plainLines.some((line) => line.includes('Warning: A module in this preset owns the same backend route.')))
  assert.ok(initial.plainLines.some((line) => line.includes('6 of 6 modules · 0 selected')))
  assert.ok(initial.plainLines.some((line) => line.includes('Not listed: 1 catalog module the app already registers in src/modules.ts.')))
  assert.ok(initial.plainLines.some((line) => line.includes("Third-party modules run with access to all tenants' data.")))

  const empty = renderSearchablePickerFrame(
    { query: 'no-such-module', focusIndex: -1, selectedKeys: ['@northstar-demo/data-sync#data_sync'] },
    indexed,
    { line: '0.11' },
  )
  assert.ok(empty.plainLines.some((line) => line.includes('No matching modules.')))
  assert.ok(empty.plainLines.some((line) => line.includes('0 of 6 modules · 1 selected')))
})

test('promptSearchableCatalogModules handles raw mode lifecycle, keypresses and Ctrl+C cancellation', async () => {
  const rawTransitions: boolean[] = []
  const stdin = new PassThrough() as PassThrough & SearchablePickerInput
  stdin.isTTY = true
  stdin.isRaw = false
  stdin.setRawMode = (mode: boolean) => {
    rawTransitions.push(mode)
    stdin.isRaw = mode
  }
  const outputChunks: string[] = []
  const stdout = new PassThrough() as PassThrough & SearchablePickerOutput
  stdout.isTTY = true
  stdout.columns = 100
  stdout.rows = 30
  stdout.on('data', (chunk) => outputChunks.push(chunk.toString('utf8')))
  const logs: string[] = []

  const pending = promptSearchableCatalogModules({
    selectable: SAMPLE_MODULES,
    line: '0.11',
    log: (line) => logs.push(line),
    stdin,
    stdout,
  })

  stdin.write('stripe')
  stdin.write('\x1b[B')
  stdin.write(' ')
  stdin.write('\r')

  const picked = await pending
  assert.deepEqual(picked.map(catalogModuleKey), ['@open-mercato/gateway-stripe#gateway_stripe'])
  assert.deepEqual(rawTransitions, [true, false])
  assert.ok(logs.some((line) => line.includes('Modules from the Open Mercato Modules catalog (verified on 0.11)')))
  assert.ok(outputChunks.join('').includes('Stripe Payment Gateway'))

  // Ctrl+C cancels cleanly and restores raw mode.
  const cancelIn = new PassThrough() as PassThrough & SearchablePickerInput
  cancelIn.isTTY = true
  cancelIn.isRaw = false
  const cancelRaw: boolean[] = []
  cancelIn.setRawMode = (mode: boolean) => {
    cancelRaw.push(mode)
    cancelIn.isRaw = mode
  }
  let cancelCalled = false
  const cancelPending = promptSearchableCatalogModules({
    selectable: SAMPLE_MODULES,
    line: '0.11',
    log: () => {},
    stdin: cancelIn,
    stdout,
    onCancel: () => {
      cancelCalled = true
    },
  })
  cancelIn.write('\x03')
  await assert.rejects(cancelPending, CatalogPickerCancelledError)
  assert.equal(cancelCalled, true)
  assert.deepEqual(cancelRaw, [true, false])
})

test('runCatalogStep falls back to the numbered prompt when raw mode fails before printing', async () => {
  const brokenIn = new EventEmitter() as unknown as SearchablePickerInput
  brokenIn.isTTY = true
  brokenIn.setRawMode = () => {
    throw new Error('EIO raw mode unsupported')
  }
  const stdout = new PassThrough() as PassThrough & SearchablePickerOutput
  stdout.isTTY = true

  const logs: string[] = []
  const warnings: string[] = []
  const result = await runCatalogStep({
    targetDir: '/tmp/unused',
    version: '0.11.0',
    requested: null,
    picker: true,
    presetModuleIds: null,
    ask: async () => '',
    searchablePrompt: (context) => promptSearchableCatalogModules({ ...context, stdin: brokenIn, stdout }),
    log: (line) => logs.push(line),
    warn: (line) => warnings.push(line),
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        generatedAt: '2026-11-05T00:00:00.000Z',
        lines: ['0.11'],
        modules: SAMPLE_MODULES.slice(0, 1),
      }),
    }),
  })
  assert.deepEqual(result, { commands: [], selectionFile: null, commandWarnings: {} })
  assert.equal(
    logs.filter((line) => line.includes('Modules from the Open Mercato Modules catalog')).length,
    1,
    'fallback must not duplicate the heading',
  )
  assert.deepEqual(warnings, [])
})

test('promptSearchableCatalogModules throws SearchablePickerUnavailableError on non-TTY streams', async () => {
  const stdin = new PassThrough() as PassThrough & SearchablePickerInput
  const stdout = new PassThrough() as PassThrough & SearchablePickerOutput
  await assert.rejects(
    promptSearchableCatalogModules({ selectable: SAMPLE_MODULES, line: '0.11', log: () => {}, stdin, stdout }),
    SearchablePickerUnavailableError,
  )
})
