/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PlannerAvailabilityRuleSet } from '../../../planner/data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
    emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
    setCustomFieldsIfAny: jest.fn().mockResolvedValue(undefined),
  }
})

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const RESOURCE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OWN_RULE_SET_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const FOREIGN_RULE_SET_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const UNAVAILABLE_BODY = {
  error: 'The selected availability schedule is not available.',
  code: 'resources.resources.errors.availabilityRuleSetUnavailable',
}

type RuleSetWhere = { id: string; tenantId: string; organizationId: string; deletedAt: null }

function buildResource(overrides: Record<string, unknown> = {}) {
  return {
    id: RESOURCE_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    name: 'Resource A',
    description: null,
    resourceTypeId: null,
    capacity: null,
    capacityUnitValue: null,
    capacityUnitName: null,
    capacityUnitColor: null,
    capacityUnitIcon: null,
    appearanceIcon: null,
    appearanceColor: null,
    isActive: true,
    availabilityRuleSetId: null as string | null,
    customFieldsetCode: null,
    deletedAt: null,
    ...overrides,
  }
}

function buildEnvelope(options: { plannerEnabled?: boolean } = {}) {
  const plannerEnabled = options.plannerEnabled ?? true
  let inTransaction = false
  const em = {
    begin: jest.fn().mockImplementation(async () => { inTransaction = true }),
    commit: jest.fn().mockImplementation(async () => { inTransaction = false }),
    rollback: jest.fn().mockImplementation(async () => { inTransaction = false }),
    isInTransaction: jest.fn(() => inTransaction),
    execute: jest.fn().mockResolvedValue([]),
    flush: jest.fn().mockResolvedValue(undefined),
    persist: jest.fn(),
    nativeDelete: jest.fn().mockResolvedValue(undefined),
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockImplementation(async (entity: unknown, where: RuleSetWhere) => {
      if (entity !== PlannerAvailabilityRuleSet) return 0
      const inScope = where.tenantId === TENANT_ID && where.organizationId === ORG_ID && where.deletedAt === null
      return inScope && where.id === OWN_RULE_SET_ID ? 1 : 0
    }),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: RESOURCE_ID, ...data })),
  }
  const ctx = {
    container: {
      resolve: jest.fn().mockImplementation((name: string) => {
        if (name === 'em') return { fork: jest.fn().mockReturnValue(em) }
        if (name === 'plannerAvailabilityService' && !plannerEnabled) {
          const error = new Error(`Could not resolve '${name}'.`)
          error.name = 'AwilixResolutionError'
          throw error
        }
        return {}
      }),
    },
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: true, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: {} as Request,
    organizationScope: null,
  } as unknown as CommandRuntimeContext
  return { em, ctx }
}

async function captureFailure(promise: Promise<unknown>): Promise<CrudHttpError> {
  const failure = await promise.then(() => null, (err: unknown) => err)
  expect(failure).toBeInstanceOf(CrudHttpError)
  return failure as CrudHttpError
}

describe('resources commands — availability rule set must belong to the caller scope', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../resources')
  })

  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset().mockResolvedValue(null)
  })

  it('AC-1: create rejects an availability rule set outside the caller tenant/organization', async () => {
    const { em, ctx } = buildEnvelope()
    const handler = commandRegistry.get('resources.resources.create')

    const failure = await captureFailure(
      handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, name: 'Resource A', availabilityRuleSetId: FOREIGN_RULE_SET_ID },
        ctx,
      ),
    )

    expect(failure.status).toBe(400)
    expect(failure.body).toEqual(UNAVAILABLE_BODY)
    expect(em.count).toHaveBeenCalledWith(PlannerAvailabilityRuleSet, {
      id: FOREIGN_RULE_SET_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
    })
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('AC-1: create accepts an availability rule set of the caller organization', async () => {
    const { em, ctx } = buildEnvelope()
    const handler = commandRegistry.get('resources.resources.create')

    await expect(
      handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, name: 'Resource A', availabilityRuleSetId: OWN_RULE_SET_ID },
        ctx,
      ),
    ).resolves.toEqual({ resourceId: RESOURCE_ID })
    expect(em.commit).toHaveBeenCalledTimes(1)
  })

  it('AC-2: update rejects an availability rule set outside the caller tenant/organization', async () => {
    const record = buildResource()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(record)
    const { em, ctx } = buildEnvelope()
    const handler = commandRegistry.get('resources.resources.update')

    const failure = await captureFailure(
      handler!.execute({ id: RESOURCE_ID, availabilityRuleSetId: FOREIGN_RULE_SET_ID }, ctx),
    )

    expect(failure.status).toBe(400)
    expect(failure.body).toEqual(UNAVAILABLE_BODY)
    expect(record.availabilityRuleSetId).toBeNull()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('AC-2: update accepts an own rule set and clearing it to null', async () => {
    const record = buildResource({ availabilityRuleSetId: OWN_RULE_SET_ID })
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(record)
    const { em, ctx } = buildEnvelope()
    const handler = commandRegistry.get('resources.resources.update')

    await handler!.execute({ id: RESOURCE_ID, availabilityRuleSetId: OWN_RULE_SET_ID }, ctx)
    expect(record.availabilityRuleSetId).toBe(OWN_RULE_SET_ID)

    await handler!.execute({ id: RESOURCE_ID, availabilityRuleSetId: null }, ctx)
    expect(record.availabilityRuleSetId).toBeNull()
    expect(em.commit).toHaveBeenCalledTimes(2)
  })

  it('skips the lookup when the planner module is not registered', async () => {
    const { em, ctx } = buildEnvelope({ plannerEnabled: false })
    const handler = commandRegistry.get('resources.resources.create')

    await expect(
      handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, name: 'Resource A', availabilityRuleSetId: OWN_RULE_SET_ID },
        ctx,
      ),
    ).resolves.toEqual({ resourceId: RESOURCE_ID })
    expect(em.count).not.toHaveBeenCalledWith(PlannerAvailabilityRuleSet, expect.anything())
  })
})
