/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { assertUploadOwnerAccess } from '../upload-owner-access'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const mockFind = jest.mocked(findWithDecryption)

const DEAL_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const MockCustomerDeal = class CustomerDeal {}

function makeContainer(queryHook: unknown, hasManage = true): AwilixContainer {
  const rbacService = {
    userHasAllFeatures: jest.fn(async () => hasManage),
  }
  return {
    hasRegistration: (key: string) => key === 'accessScopeQueryHook' || key === 'rbacService' || key === 'CustomerDeal',
    resolve: (key: string) => {
      if (key === 'rbacService') return rbacService
      if (key === 'CustomerDeal') return MockCustomerDeal
      if (key === 'accessScopeQueryHook') return queryHook
      return null
    },
  } as unknown as AwilixContainer
}

describe('assertUploadOwnerAccess — deal record access', () => {
  beforeEach(() => {
    mockFind.mockReset()
    mockFind.mockResolvedValue([{ id: DEAL_ID }])
  })

  it('denies uploads to deals the caller cannot write under record access', async () => {
    const decideWrite = jest.fn(async () => ({ kind: 'deny' as const, reason: 'not-owner' }))
    const queryHook = {
      governs: (entityId: string) => entityId === 'customers:customer_deal',
      decide: jest.fn(async () => ({ kind: 'unrestricted' as const })),
      decideWrite,
    }
    await expect(assertUploadOwnerAccess({
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
      container: makeContainer(queryHook),
      em: {} as EntityManager,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      owners: [{ type: 'customers:customer_deal', id: DEAL_ID }],
    })).rejects.toMatchObject({ status: 403 })
    expect(decideWrite).toHaveBeenCalledTimes(1)
  })

  it('allows uploads to deals the caller can write under record access', async () => {
    const decideWrite = jest.fn(async () => ({ kind: 'unrestricted' as const }))
    const queryHook = {
      governs: (entityId: string) => entityId === 'customers:customer_deal',
      decide: jest.fn(async () => ({ kind: 'deny' as const, reason: 'unused' })),
      decideWrite,
    }
    await expect(assertUploadOwnerAccess({
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
      container: makeContainer(queryHook),
      em: {} as EntityManager,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      owners: [{ type: 'customers:customer_deal', id: DEAL_ID }],
    })).resolves.toBeUndefined()
    expect(decideWrite).toHaveBeenCalledTimes(1)
  })
})
