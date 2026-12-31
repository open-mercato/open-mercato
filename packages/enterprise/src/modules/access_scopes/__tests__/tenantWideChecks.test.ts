/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { asValue, createContainer } from 'awilix'
import { createOwnerChangeEnvironment } from '../services/ownerChange'
import { createRecordAssignmentEnvironment } from '../services/recordAssignments'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-00000000000a'
const USER = '30000000-0000-4000-8000-000000000001'

type Scope = { tenantId: string | null; organizationId: string | null; tenantWide?: boolean }

function companyLimitedContainer() {
  const container = createContainer()
  container.register({
    rbacService: asValue({
      userHasAllFeatures: jest.fn(async (_userId: string, _features: string[], scope: Scope) => (
        scope.tenantWide ? false : scope.organizationId === null || scope.organizationId === ORG
      )),
    }),
  })
  return container
}

describe('features of a company-limited user on a record without a company', () => {
  it('are not granted for record shares and assignments, unless any company is asked for', async () => {
    const env = createRecordAssignmentEnvironment(companyLimitedContainer(), { sub: USER, tenantId: TENANT, orgId: ORG } as never)
    await expect(env.hasFeatures(['customers.deals.view'], null)).resolves.toBe(false)
    await expect(env.hasFeatures(['customers.deals.view'], ORG)).resolves.toBe(true)
    await expect(env.hasFeatures(['customers.deals.view'], null, { anyOrganization: true })).resolves.toBe(true)
  })

  it('do not include reassigning the owner', async () => {
    const env = createOwnerChangeEnvironment(companyLimitedContainer())
    await expect(env.hasReassignFeature(USER, TENANT, null)).resolves.toBe(false)
    await expect(env.hasReassignFeature(USER, TENANT, ORG)).resolves.toBe(true)
  })
})
