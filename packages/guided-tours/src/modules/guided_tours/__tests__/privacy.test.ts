import type { EntityManager } from '@mikro-orm/postgresql'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { GuidedTourState } from '../data/entities'

const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

import { privacy } from '../privacy'
import { createGuidedToursPrivacyHandler } from '../lib/privacy'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'

const row = Object.assign(new GuidedTourState(), {
  id: 'state-1',
  tenantId: TENANT,
  organizationId: ORG,
  userId: USER,
  tourId: 'workflows.first-run',
  tourVersion: 1,
  status: 'completed',
  stepKey: null,
  startedAt: null,
  completedAt: new Date('2026-12-02T00:00:00.000Z'),
  dismissedAt: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-02T00:00:00.000Z'),
})

const request = { scope: { tenantId: TENANT, organizationId: ORG }, subject: { kind: 'auth:user', id: USER }, lookup: {} }

describe('guided tours privacy', () => {
  afterEach(() => jest.clearAllMocks())

  it('declares guided_tour_states for auth users', () => {
    const declaration = validatePrivacyDeclaration('guided_tours', privacy)
    expect(declaration.dataClasses[0]).toMatchObject({ tables: ['guided_tour_states'], subjectKinds: ['auth:user'] })
  })

  it('exports and erases the subject rows by user id', async () => {
    const nativeDelete = jest.fn(async () => 1)
    const em = { count: jest.fn(async () => 1), nativeDelete } as unknown as EntityManager
    findWithDecryption.mockResolvedValue([row])
    const handler = createGuidedToursPrivacyHandler(em)

    const exported = await handler.exportSubject(request)
    expect(exported.sections[0].records[0]).toMatchObject({ tourId: 'workflows.first-run', status: 'completed' })
    expect(findWithDecryption.mock.calls[0][2]).toEqual({ tenantId: TENANT, organizationId: ORG, userId: USER })

    const dryRun = await handler.eraseSubject!(request, { dryRun: true })
    expect(dryRun.deleted).toBe(1)
    expect(nativeDelete).not.toHaveBeenCalled()

    const erased = await handler.eraseSubject!(request, { dryRun: false })
    expect(erased.deleted).toBe(1)
    expect(erased.touched).toEqual([
      { entityType: 'guided_tours:guided_tour_state', recordId: 'state-1', organizationId: ORG },
    ])
    expect(nativeDelete).toHaveBeenCalledWith(GuidedTourState, { id: { $in: ['state-1'] } })
  })

  it('finds auth user subjects by user id', async () => {
    findWithDecryption.mockResolvedValue([row])
    const handler = createGuidedToursPrivacyHandler({} as EntityManager)
    const subjects = await handler.findSubjects!(
      { tenantId: TENANT, organizationId: ORG },
      { identifiers: [{ kind: 'user_id', value: USER }, { kind: 'user_id', value: 'not-a-uuid' }] },
    )
    expect(subjects).toEqual([{ kind: 'auth:user', id: USER }])
    expect(findWithDecryption.mock.calls[0][2]).toMatchObject({ userId: { $in: [USER] } })
  })

  it('ignores subjects of other kinds', async () => {
    const em = { count: jest.fn() } as unknown as EntityManager
    const handler = createGuidedToursPrivacyHandler(em)
    expect(await handler.countSubject!({ ...request, subject: { kind: 'customers:person', id: USER } })).toEqual({
      sections: [],
      files: 0,
    })
  })
})
