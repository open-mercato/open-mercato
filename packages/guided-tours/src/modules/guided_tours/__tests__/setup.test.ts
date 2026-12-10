import { FeatureToggle } from '@open-mercato/core/modules/feature_toggles/data/entities'
import { setup, seedGuidedToursStandaloneToggle, GUIDED_TOURS_STANDALONE_TOGGLE } from '../setup'

function createEm(existing: unknown = null) {
  const created = { entity: 'created' }
  return {
    em: {
      findOne: jest.fn().mockResolvedValue(existing),
      create: jest.fn().mockReturnValue(created),
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    },
    created,
  }
}

describe('guided_tours setup', () => {
  it('grants guided_tours.view to admin and employee', () => {
    expect(setup.defaultRoleFeatures).toEqual({
      admin: ['guided_tours.view'],
      employee: ['guided_tours.view'],
    })
  })

  it('creates the global standalone toggle with defaultValue false when missing', async () => {
    const { em, created } = createEm(null)

    await seedGuidedToursStandaloneToggle(em as never)

    expect(em.findOne).toHaveBeenCalledWith(FeatureToggle, { identifier: 'guided_tours.standalone' })
    expect(em.create).toHaveBeenCalledWith(FeatureToggle, {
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

  it('runs the toggle seed from seedDefaults', async () => {
    const { em } = createEm(null)

    await setup.seedDefaults?.({ em } as never)

    expect(em.create).toHaveBeenCalledTimes(1)
  })
})
