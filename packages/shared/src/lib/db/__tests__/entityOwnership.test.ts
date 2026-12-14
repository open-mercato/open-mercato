import {
  clearOrmEntityOwnershipForTests,
  getOrmEntityOwnership,
  registerOrmEntityOwnership,
} from '../entityOwnership'

describe('ormEntityOwnership registry', () => {
  afterEach(() => {
    clearOrmEntityOwnershipForTests()
  })

  it('returns null when no ownership entries have been registered', () => {
    expect(getOrmEntityOwnership()).toBeNull()
  })

  it('stores and returns immutable snapshots of ownership entries including aliases and custom entityName', () => {
    class CustomNamedEntity {
      static entityName = 'ExplicitName'
    }
    class SharedEntity {}

    registerOrmEntityOwnership([
      { moduleId: 'custom_mod', exportName: 'CustomNamedEntity', entity: CustomNamedEntity, source: 'app' },
      { moduleId: 'mod_a', exportName: 'SharedEntity', entity: SharedEntity, source: 'package' },
      { moduleId: 'mod_b', exportName: 'AliasedShared', entity: SharedEntity, source: 'package' },
    ])

    const entries = getOrmEntityOwnership()
    expect(entries).toHaveLength(3)
    expect(entries?.[0]).toEqual({
      moduleId: 'custom_mod',
      exportName: 'CustomNamedEntity',
      entity: CustomNamedEntity,
      source: 'app',
    })
    expect(entries?.filter((e) => e.entity === SharedEntity).map((e) => e.moduleId)).toEqual(['mod_a', 'mod_b'])
  })

  it('clears stored entries when registered with null', () => {
    class Sample {}
    registerOrmEntityOwnership([{ moduleId: 'sample', exportName: 'Sample', entity: Sample, source: 'package' }])
    expect(getOrmEntityOwnership()).toHaveLength(1)
    registerOrmEntityOwnership(null)
    expect(getOrmEntityOwnership()).toBeNull()
  })
})
