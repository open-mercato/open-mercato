import {
  setup,
  seedGuidedToursStandaloneToggle,
  GUIDED_TOURS_STANDALONE_TOGGLE,
  FEATURE_TOGGLE_ENTITY_NAME,
  FEATURE_TOGGLE_TABLE_NAME,
} from '../setup'

const findOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

class FeatureToggleStub {}

function createEm(existing: unknown = null, metadata: { tableName: string } | null = { tableName: FEATURE_TOGGLE_TABLE_NAME }) {
  const created = { entity: 'created' }
  findOneWithDecryption.mockResolvedValue(existing)
  const getByClassName = jest.fn(() => (metadata ? { ...metadata, class: FeatureToggleStub } : undefined))
  return {
    em: {
      getMetadata: () => ({ getByClassName }),
      create: jest.fn().mockReturnValue(created),
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    },
    created,
    getByClassName,
  }
}

describe('guided_tours setup', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
  })

  it('grants guided_tours.view to admin and employee', () => {
    expect(setup.defaultRoleFeatures).toEqual({
      admin: ['guided_tours.view'],
      employee: ['guided_tours.view'],
    })
  })

  it('creates the global standalone toggle with defaultValue false when missing', async () => {
    const { em, created, getByClassName } = createEm(null)

    await seedGuidedToursStandaloneToggle(em as never)

    expect(getByClassName).toHaveBeenCalledWith(FEATURE_TOGGLE_ENTITY_NAME, false)
    expect(findOneWithDecryption).toHaveBeenCalledWith(em, FeatureToggleStub, { identifier: 'guided_tours.standalone' })
    expect(em.create).toHaveBeenCalledWith(FeatureToggleStub, {
      identifier: 'guided_tours.standalone',
      name: GUIDED_TOURS_STANDALONE_TOGGLE.name,
      description: GUIDED_TOURS_STANDALONE_TOGGLE.description,
      category: 'guided_tours',
      type: 'boolean',
      defaultValue: false,
    })
    expect(em.persist).toHaveBeenCalledWith(created)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('does not create a duplicate toggle when one already exists', async () => {
    const { em } = createEm({ identifier: 'guided_tours.standalone' })

    await seedGuidedToursStandaloneToggle(em as never)

    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('skips seeding when the feature_toggles module is not registered', async () => {
    const { em } = createEm(null, null)

    await seedGuidedToursStandaloneToggle(em as never)

    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
  })

  it('skips seeding when a different entity owns the FeatureToggle class name', async () => {
    const { em } = createEm(null, { tableName: 'something_else' })

    await seedGuidedToursStandaloneToggle(em as never)

    expect(em.create).not.toHaveBeenCalled()
  })

  it('runs the toggle seed from seedDefaults', async () => {
    const { em } = createEm(null)

    await setup.seedDefaults?.({ em } as never)

    expect(em.create).toHaveBeenCalledTimes(1)
  })
})
