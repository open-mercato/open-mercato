/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { createContainer, type AwilixContainer } from 'awilix'
import type { AccessSubject } from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { defineCommandBinding, defineRelationshipBinding } from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import { createDeclaredCommandBefore, readOwnerColumnChanges, type RecordGuard } from '../lib/recordInterceptors'
import type { VisibilityPolicyRules } from '../lib/visibility'
import {
  ACCESS_SCOPE_REASSIGN_DENIED_CODE,
  assertOwnerChangeAllowed,
  isOwnerTransitionFree,
  type OwnerChangeEnvironment,
  type OwnerChangeQuery,
} from '../services/ownerChange'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const ME = '00000000-0000-4000-8000-000000000002'
const COLLEAGUE = '00000000-0000-4000-8000-000000000003'
const ORG = '00000000-0000-4000-8000-0000000000aa'
const DEAL = 'customers:customer_deal'
const DEAL_ID = '10000000-0000-4000-8000-00000000000a'

const binding = { ...defineRelationshipBinding({
  entityId: DEAL,
  owner: ['owner_user_id'],
  broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
}), moduleId: 'test' }

const restrictedWrite: VisibilityPolicyRules = {
  read: { restricted: false },
  write: { restricted: true, team: false, subordinates: false },
}

const subject: AccessSubject = {
  kind: 'principal',
  userId: ME,
  tenantId: TENANT,
  requiredFeatures: ['customers.deals.manage'],
  effectiveOrganizationId: ORG,
}

function environment(options: {
  policy?: VisibilityPolicyRules | null
  storedOwner?: string | null
  reassign?: boolean
  broad?: readonly string[] | null
} = {}) {
  const env: OwnerChangeEnvironment = {
    loadPolicy: jest.fn(async () => (options.policy === undefined ? restrictedWrite : options.policy)),
    resolveCallerUserId: jest.fn(async (principalId: string) => principalId),
    loadStored: jest.fn(async () => ({ organizationId: ORG, values: { owner_user_id: options.storedOwner ?? null } })),
    hasReassignFeature: jest.fn(async () => options.reassign === true),
    broadWriteOrganizations: jest.fn(async () => (options.broad === undefined ? [] : options.broad)),
  }
  return env
}

function query(value: string | null, recordIds: readonly string[] = [DEAL_ID]): OwnerChangeQuery {
  return { entityId: DEAL, binding, changes: [{ column: 'owner_user_id', value }], recordIds, subject }
}

async function rejection(promise: Promise<unknown>): Promise<CrudHttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CrudHttpError) return error
    throw error
  }
  throw new Error('[internal] expected a CrudHttpError')
}

describe('owner transitions', () => {
  it('treats unchanged values and moves between nobody and the caller as free', () => {
    expect(isOwnerTransitionFree(ME, COLLEAGUE, COLLEAGUE)).toBe(true)
    expect(isOwnerTransitionFree(ME, null, ME)).toBe(true)
    expect(isOwnerTransitionFree(ME, ME, null)).toBe(true)
    expect(isOwnerTransitionFree(ME, ME, COLLEAGUE)).toBe(false)
    expect(isOwnerTransitionFree(ME, COLLEAGUE, ME)).toBe(false)
    expect(isOwnerTransitionFree(ME, COLLEAGUE, null)).toBe(false)
  })

  it('reads owner columns from camelCase and snake_case input', () => {
    expect(readOwnerColumnChanges(['owner_user_id'], { ownerUserId: COLLEAGUE })).toEqual([{ column: 'owner_user_id', value: COLLEAGUE }])
    expect(readOwnerColumnChanges(['owner_user_id'], { body: { owner_user_id: null } })).toEqual([{ column: 'owner_user_id', value: null }])
    expect(readOwnerColumnChanges(['owner_user_id'], { title: 'x' })).toEqual([])
  })
})

describe('owner change check', () => {
  it('is inert without a restricted write rule', async () => {
    for (const policy of [null, { read: { restricted: false }, write: { restricted: false } } satisfies VisibilityPolicyRules]) {
      const env = environment({ policy, storedOwner: COLLEAGUE })
      await expect(assertOwnerChangeAllowed(env, query(ME))).resolves.toBeUndefined()
      expect(env.loadStored).not.toHaveBeenCalled()
      expect(env.hasReassignFeature).not.toHaveBeenCalled()
    }
  })

  it('rejects handing the caller own record to a colleague without the reassign feature', async () => {
    const env = environment({ storedOwner: ME })
    const error = await rejection(assertOwnerChangeAllowed(env, query(COLLEAGUE)))
    expect(error.status).toBe(403)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_REASSIGN_DENIED_CODE })
    expect(env.hasReassignFeature).toHaveBeenCalledWith(ME, TENANT, ORG)
  })

  it('rejects taking a colleague record and accepts claiming an unowned one', async () => {
    await expect(rejection(assertOwnerChangeAllowed(environment({ storedOwner: COLLEAGUE }), query(ME))))
      .resolves.toMatchObject({ status: 403 })
    await expect(assertOwnerChangeAllowed(environment({ storedOwner: null }), query(ME))).resolves.toBeUndefined()
  })

  it('allows reassignment with the reassign feature or the write broad grant in the record organization', async () => {
    await expect(assertOwnerChangeAllowed(environment({ storedOwner: ME, reassign: true }), query(COLLEAGUE))).resolves.toBeUndefined()
    await expect(assertOwnerChangeAllowed(environment({ storedOwner: ME, broad: [ORG] }), query(COLLEAGUE))).resolves.toBeUndefined()
    await expect(assertOwnerChangeAllowed(environment({ storedOwner: ME, broad: null }), query(COLLEAGUE))).resolves.toBeUndefined()
    await expect(rejection(assertOwnerChangeAllowed(environment({ storedOwner: ME, broad: ['other-org'] }), query(COLLEAGUE))))
      .resolves.toMatchObject({ status: 403 })
  })

  it('checks a create against the caller as the only free owner', async () => {
    const env = environment()
    await expect(assertOwnerChangeAllowed(env, query(ME, []))).resolves.toBeUndefined()
    await expect(rejection(assertOwnerChangeAllowed(env, query(COLLEAGUE, [])))).resolves.toMatchObject({ status: 403 })
    expect(env.loadStored).not.toHaveBeenCalled()
  })

  it('skips system subjects', async () => {
    const env = environment({ storedOwner: ME })
    await expect(assertOwnerChangeAllowed(env, { ...query(COLLEAGUE), subject: { kind: 'system', tenantId: TENANT, reason: 'test' } }))
      .resolves.toBeUndefined()
    expect(env.loadPolicy).not.toHaveBeenCalled()
  })
})

describe('owner change in the declared command interceptor', () => {
  const container = createContainer() as AwilixContainer
  const auth = { sub: ME, userId: ME, tenantId: TENANT, orgId: null } as unknown as AuthContext
  const bindings: AccessScopeEntityBindings = { entityId: DEAL, restrictions: [], relationship: binding, parent: null, fields: [] }
  const declaration = { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.create', 'customers.deals.update'] }), moduleId: 'test' }
  const openGuard: RecordGuard = {
    isActive: true,
    canRead: async () => true,
    filterIds: async (_entityId, ids) => [...ids],
  }

  function setup() {
    const checkOwnerChange = jest.fn(async (_container: AwilixContainer, _query: OwnerChangeQuery) => undefined)
    const before = createDeclaredCommandBefore({
      commands: () => new Map(declaration.commandIds.map((commandId) => [commandId, declaration])),
      bindingsOf: (entityId) => (entityId === DEAL ? bindings : null),
      createGuard: () => openGuard,
      resolveScope: async () => ({ organizations: null, restrictions: {} }),
      checkOwnerChange,
    })
    const context = (commandId: string): CommandInterceptorContext => ({ commandId, auth, selectedOrganizationId: null, container })
    return { before, checkOwnerChange, context }
  }

  it('passes owner changes of updates and creates to the check', async () => {
    const { before, checkOwnerChange, context } = setup()
    await before({ id: DEAL_ID, ownerUserId: COLLEAGUE }, context('customers.deals.update'))
    await before({ title: 'New', ownerUserId: ME }, context('customers.deals.create'))
    expect(checkOwnerChange).toHaveBeenCalledTimes(2)
    expect(checkOwnerChange.mock.calls[0][1]).toMatchObject({ recordIds: [DEAL_ID], changes: [{ column: 'owner_user_id', value: COLLEAGUE }] })
    expect(checkOwnerChange.mock.calls[1][1]).toMatchObject({ recordIds: [], changes: [{ column: 'owner_user_id', value: ME }] })
  })

  it('does not check writes that leave the owner column untouched', async () => {
    const { before, checkOwnerChange, context } = setup()
    await before({ id: DEAL_ID, title: 'x' }, context('customers.deals.update'))
    expect(checkOwnerChange).not.toHaveBeenCalled()
  })
})
