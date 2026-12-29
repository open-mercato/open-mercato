import type { RenamedModuleManifest } from '@open-mercato/shared/lib/modules/renamed-modules'
import { redirectRenamedModules, resolveRenamedModuleEntries } from '../renamed-modules'

const fixture: RenamedModuleManifest = [
  { from: 'rename_fixture_legacy', to: 'rename_fixture_items', package: '@open-mercato/rename-fixture', since: '0.11.0', earliestRemoval: '0.13.0' },
]

describe('renamed module activation', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('redirects a legacy id to the new id and package', () => {
    const { entries, redirects } = resolveRenamedModuleEntries(
      [{ id: 'customers' }, { id: 'rename_fixture_legacy', from: '@open-mercato/rename-fixture' }],
      fixture,
    )
    expect(entries).toEqual([{ id: 'customers' }, { id: 'rename_fixture_items', from: '@open-mercato/rename-fixture' }])
    expect(redirects).toHaveLength(1)
    expect(redirects[0].droppedAsDuplicate).toBe(false)
  })

  it('redirects legacy core and package-less entries', () => {
    const { entries } = resolveRenamedModuleEntries(
      [{ id: 'rename_fixture_legacy', from: '@open-mercato/core' }],
      fixture,
    )
    expect(entries).toEqual([{ id: 'rename_fixture_items', from: '@open-mercato/rename-fixture' }])
    expect(resolveRenamedModuleEntries([{ id: 'rename_fixture_legacy' }], fixture).entries).toEqual([
      { id: 'rename_fixture_items', from: '@open-mercato/rename-fixture' },
    ])
  })

  it('keeps app-owned and foreign-package modules that reuse the legacy id', () => {
    const appEntry = { id: 'rename_fixture_legacy', from: '@app' }
    const foreignEntry = { id: 'rename_fixture_legacy', from: '@acme/rename-fixture' }
    expect(resolveRenamedModuleEntries([appEntry], fixture).entries).toEqual([appEntry])
    expect(resolveRenamedModuleEntries([foreignEntry], fixture).entries).toEqual([foreignEntry])
  })

  it('drops the legacy entry when the new id is also enabled', () => {
    const { entries, redirects } = resolveRenamedModuleEntries(
      [{ id: 'rename_fixture_legacy' }, { id: 'rename_fixture_items', from: '@open-mercato/rename-fixture' }],
      fixture,
    )
    expect(entries).toEqual([{ id: 'rename_fixture_items', from: '@open-mercato/rename-fixture' }])
    expect(redirects[0].droppedAsDuplicate).toBe(true)
  })

  it('warns once per legacy id', () => {
    redirectRenamedModules([{ id: 'rename_fixture_legacy' }], fixture)
    redirectRenamedModules([{ id: 'rename_fixture_legacy' }], fixture)
    const messages = warn.mock.calls.map(([message]) => String(message))
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('[deprecated] Module "rename_fixture_legacy" was renamed to "rename_fixture_items"')
    expect(messages[0]).toContain("{ id: 'rename_fixture_items', from: '@open-mercato/rename-fixture' }")
  })

  it('leaves entries untouched with the shipped manifest', () => {
    const entries = [{ id: 'customers' }, { id: 'ledger', from: '@open-mercato/ledger' }]
    expect(redirectRenamedModules(entries)).toEqual(entries)
    expect(warn).not.toHaveBeenCalled()
  })
})
