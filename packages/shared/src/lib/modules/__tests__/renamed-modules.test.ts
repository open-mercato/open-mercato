import {
  RENAMED_MODULES,
  findRenamedModule,
  mapRenamedFeatureId,
  mapRenamedFeatureList,
  resolveRenamedModuleId,
  validateRenamedModules,
  type RenamedModuleManifest,
} from '../renamed-modules'

const fixture: RenamedModuleManifest = [
  { from: 'rename_fixture_legacy', to: 'rename_fixture_items', package: '@open-mercato/rename-fixture', since: '0.11.0', earliestRemoval: '0.13.0' },
]

describe('renamed modules manifest', () => {
  it('ships a valid manifest', () => {
    expect(validateRenamedModules(RENAMED_MODULES)).toEqual([])
  })

  it('accepts the fixture rename', () => {
    expect(validateRenamedModules(fixture)).toEqual([])
  })

  it('rejects chained, duplicated, self and malformed renames', () => {
    const problems = validateRenamedModules([
      { from: 'alpha', to: 'beta', package: '@open-mercato/x', since: '0.11.0', earliestRemoval: '0.13.0' },
      { from: 'beta', to: 'gamma', package: '@open-mercato/x', since: '0.11.0', earliestRemoval: '0.13.0' },
      { from: 'alpha', to: 'delta', package: '@open-mercato/x', since: '0.11.0', earliestRemoval: '0.13.0' },
      { from: 'same', to: 'same', package: '@open-mercato/x', since: '0.11.0', earliestRemoval: '0.13.0' },
      { from: 'Bad-Id', to: 'ok_id', package: 'unscoped', since: '0.11.0', earliestRemoval: '0.13.0' },
    ])
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('chained renames'),
        expect.stringContaining('declared more than once'),
        expect.stringContaining('renamed to itself'),
        expect.stringContaining('invalid legacy module id "Bad-Id"'),
        expect.stringContaining('not a scoped package name'),
      ]),
    )
  })

  it('resolves legacy ids and leaves other ids untouched', () => {
    expect(findRenamedModule('rename_fixture_legacy', fixture)?.to).toBe('rename_fixture_items')
    expect(resolveRenamedModuleId('rename_fixture_legacy', fixture)).toBe('rename_fixture_items')
    expect(resolveRenamedModuleId('customers', fixture)).toBe('customers')
  })

  it('maps feature ids by module prefix, including wildcards', () => {
    expect(mapRenamedFeatureId('rename_fixture_legacy.settings.manage', fixture)).toBe('rename_fixture_items.settings.manage')
    expect(mapRenamedFeatureId('rename_fixture_legacy.*', fixture)).toBe('rename_fixture_items.*')
    expect(mapRenamedFeatureId('rename_fixture_legacy', fixture)).toBe('rename_fixture_items')
    expect(mapRenamedFeatureId('rename_fixture_legacy_other.view', fixture)).toBe('rename_fixture_legacy_other.view')
    expect(mapRenamedFeatureId('*', fixture)).toBe('*')
  })

  it('maps a feature list without duplicates and keeps order', () => {
    expect(
      mapRenamedFeatureList(
        ['customers.view', 'rename_fixture_legacy.view', 'rename_fixture_items.view', 'rename_fixture_legacy.manage'],
        fixture,
      ),
    ).toEqual(['customers.view', 'rename_fixture_items.view', 'rename_fixture_items.manage'])
  })
})
