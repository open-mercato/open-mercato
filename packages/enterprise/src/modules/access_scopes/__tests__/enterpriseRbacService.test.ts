/** @jest-environment node */

import { describe, it, expect, beforeEach } from '@jest/globals'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createMemoryStrategy } from '@open-mercato/cache'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import { isDefaultRbacService } from '../di'
import {
  ORG_A,
  ORG_A_CHILD,
  ORG_B,
  ORG_C,
  ORG_HOME,
  TENANT,
  candidates,
  createEm,
  createHierarchy,
  featureMatrix,
  grant,
  inertDataset,
  organizationMatrix,
  transportDataset,
  userMatrix,
} from './support/rbacFixture'

describe('EnterpriseRbacService is inert without grants', () => {
  it.each([false, true])('matches the OSS RbacService on the matrix (cache enabled: %s)', async (withCache) => {
    const data = inertDataset()
    const oss = new RbacService(createEm(data), withCache ? createMemoryStrategy() : undefined, createHierarchy(data))
    const enterprise = new EnterpriseRbacService(createEm(data), withCache ? createMemoryStrategy() : undefined, createHierarchy(data))

    for (const userId of userMatrix) {
      for (const organizationId of organizationMatrix) {
        const scope = { tenantId: TENANT, organizationId }
        await expect(enterprise.loadAcl(userId, scope)).resolves.toEqual(await oss.loadAcl(userId, scope))
        await expect(enterprise.getGrantedFeatures(userId, scope)).resolves.toEqual(await oss.getGrantedFeatures(userId, scope))
        await expect(enterprise.getEffectiveFeatures(userId, scope)).resolves.toEqual(await oss.getEffectiveFeatures(userId, scope))
        for (const features of featureMatrix) {
          await expect(enterprise.userHasAllFeatures(userId, features, scope))
            .resolves.toBe(await oss.userHasAllFeatures(userId, features, scope))
        }
      }
      for (const features of featureMatrix) {
        const ossAccess = await oss.resolveFeatureOrganizationAccess(userId, features, { tenantId: TENANT })
        const enterpriseAccess = await enterprise.resolveFeatureOrganizationAccess(userId, features, { tenantId: TENANT })
        expect(enterpriseAccess.unrestricted).toBe(ossAccess.unrestricted)
        expect(enterpriseAccess.filterOrganizationIds(candidates)).toEqual(ossAccess.filterOrganizationIds(candidates))
      }
    }
  })

  it('matches the OSS reading of a role ACL with an empty company list once an unrelated grant applies', async () => {
    const data = inertDataset()
    data.grants.push(grant({ subjectKind: 'user', subjectId: 'u-empty', featurePatterns: ['notes.view'], organizationIds: [ORG_A] }))
    const oss = new RbacService(createEm(inertDataset()), undefined, createHierarchy(data))
    const enterprise = new EnterpriseRbacService(createEm(data), undefined, createHierarchy(data))
    for (const organizationId of organizationMatrix) {
      const scope = { tenantId: TENANT, organizationId }
      await expect(enterprise.userHasAllFeatures('u-empty', ['sales.view'], scope))
        .resolves.toBe(await oss.userHasAllFeatures('u-empty', ['sales.view'], scope))
    }
  })

  it('has no opinion on the effective organization without grants', async () => {
    const data = inertDataset()
    const service = new EnterpriseRbacService(createEm(data), undefined, createHierarchy(data))
    const auth = { sub: 'u-restricted', tenantId: TENANT, orgId: ORG_A } as NonNullable<AuthContext>
    const input = {
      auth,
      tenantId: TENANT,
      cookieOrganizationId: ORG_A,
      headerOrganizationId: ORG_B,
      requiredFeatures: ['sales.view'],
      method: 'POST',
    }

    await expect(service.resolveEffectiveOrganization(input)).resolves.toBeNull()
    await expect(service.resolveEffectiveOrganization({ ...input, cookieOrganizationId: null, headerOrganizationId: null }))
      .resolves.toBeNull()
  })
})

describe('EnterpriseRbacService with grants', () => {
  let service: EnterpriseRbacService

  beforeEach(() => {
    const data = transportDataset()
    service = new EnterpriseRbacService(createEm(data), createMemoryStrategy(), createHierarchy(data))
  })

  const gate = (userId: string, features: string[], organizationId: string | null) => (
    service.userHasAllFeatures(userId, features, { tenantId: TENANT, organizationId })
  )

  it('resolves the transport coordinator per feature', async () => {
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_A)).resolves.toBe(true)
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_B)).resolves.toBe(true)
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_C)).resolves.toBe(false)
    await expect(gate('u-coord', ['transport.tours.edit'], ORG_HOME)).resolves.toBe(false)
    await expect(gate('u-coord', ['transport.tours.view'], ORG_C)).resolves.toBe(true)
    await expect(gate('u-coord', ['transport.tours.view'], ORG_HOME)).resolves.toBe(false)
    await expect(gate('u-coord', ['sales.view'], ORG_HOME)).resolves.toBe(true)
    await expect(gate('u-coord', ['sales.view'], ORG_A)).resolves.toBe(false)

    const viewAccess = await service.resolveFeatureOrganizationAccess('u-coord', ['transport.tours.view'], { tenantId: TENANT })
    expect(viewAccess.unrestricted).toBe(false)
    expect(viewAccess.filterOrganizationIds(candidates).sort()).toEqual([ORG_A, ORG_B, ORG_C].sort())
    const editAccess = await service.resolveFeatureOrganizationAccess('u-coord', ['transport.tours.edit'], { tenantId: TENANT })
    expect(editAccess.filterOrganizationIds(candidates).sort()).toEqual([ORG_A, ORG_B].sort())

    const acl = await service.loadAcl('u-coord', { tenantId: TENANT, organizationId: ORG_C })
    expect(acl.features).toEqual(['transport.tours.view'])
    expect(acl.organizations?.sort()).toEqual([ORG_A, ORG_B, ORG_C, ORG_HOME].sort())
  })

  it('keeps a role assignment narrowing when the user role link is deleted and recreated (undo or redo of a user update)', async () => {
    const data = transportDataset()
    const recreatedService = new EnterpriseRbacService(createEm(data), createMemoryStrategy(), createHierarchy(data))
    const before = await recreatedService.resolveFeatureOrganizationAccess('u-coord', ['transport.tours.edit'], { tenantId: TENANT })
    expect(before.filterOrganizationIds(candidates).sort()).toEqual([ORG_A, ORG_B].sort())

    const index = data.userRoles.findIndex((link) => link.id === 'ua-coord')
    const [original] = data.userRoles.splice(index, 1)
    data.userRoles.push({ ...original, id: 'ua-coord-recreated' })
    await recreatedService.invalidateUserCache('u-coord')

    const after = await recreatedService.resolveFeatureOrganizationAccess('u-coord', ['transport.tours.edit'], { tenantId: TENANT })
    expect(after.unrestricted).toBe(false)
    expect(after.filterOrganizationIds(candidates).sort()).toEqual([ORG_A, ORG_B].sort())
    await expect(recreatedService.userHasAllFeatures('u-coord', ['transport.tours.edit'], { tenantId: TENANT, organizationId: ORG_HOME })).resolves.toBe(false)
    await expect(recreatedService.userHasAllFeatures('u-coord', ['transport.tours.edit'], { tenantId: TENANT, organizationId: ORG_A })).resolves.toBe(true)
  })

  it('stops applying a role assignment narrowing once the user no longer holds the role', async () => {
    const data = transportDataset()
    data.userRoles = data.userRoles.filter((link) => link.user !== 'u-coord')
    data.userRoles.push({ id: 'ua-coord-other', user: 'u-coord', role: { id: 'r-catalog', tenantId: TENANT, name: 'Role r-catalog' }, deletedAt: null })
    const reassigned = new EnterpriseRbacService(createEm(data), createMemoryStrategy(), createHierarchy(data))
    await expect(reassigned.userHasAllFeatures('u-coord', ['transport.tours.edit'], { tenantId: TENANT, organizationId: ORG_A })).resolves.toBe(false)
  })

  it('gives view-only reach in one company and edit reach in another', async () => {
    await expect(gate('u-catalog', ['catalog.products.edit'], ORG_A)).resolves.toBe(true)
    await expect(gate('u-catalog', ['catalog.products.edit'], ORG_A_CHILD)).resolves.toBe(true)
    await expect(gate('u-catalog', ['catalog.products.view'], ORG_B)).resolves.toBe(true)
    await expect(gate('u-catalog', ['catalog.products.edit'], ORG_B)).resolves.toBe(false)
  })

  it('clamps an API key to its owner resolution', async () => {
    await expect(gate('api_key:key-coord', ['transport.tours.edit'], ORG_A)).resolves.toBe(true)
    await expect(gate('api_key:key-coord', ['transport.tours.edit'], ORG_C)).resolves.toBe(false)
  })

  it('adjusts, accepts and rejects the effective organization per route features', async () => {
    const auth = { sub: 'u-coord', tenantId: TENANT, orgId: ORG_HOME } as NonNullable<AuthContext>
    const base = { auth, tenantId: TENANT, headerOrganizationId: null, requiredFeatures: ['transport.tours.edit'], method: 'POST' }

    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_HOME }))
      .resolves.toEqual({ organizationId: ORG_A, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: true })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_B }))
      .resolves.toEqual({ organizationId: ORG_B, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: '__all__' }))
      .resolves.toEqual({ organizationId: null, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_HOME, headerOrganizationId: ORG_B }))
      .resolves.toEqual({ organizationId: ORG_B, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, cookieOrganizationId: ORG_HOME, headerOrganizationId: ORG_C }))
      .resolves.toEqual({ organizationId: ORG_C, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false, outsideScope: true })
    await expect(service.resolveEffectiveOrganization({ ...base, requiredFeatures: ['sales.view'], cookieOrganizationId: ORG_HOME }))
      .resolves.toEqual({ organizationId: ORG_HOME, allowedOrganizationIds: [ORG_HOME], adjusted: false })
  })

  it('resolves a write without a selected organization to the home company, and a read to all reachable companies', async () => {
    const auth = { sub: 'u-coord', tenantId: TENANT, orgId: ORG_HOME } as NonNullable<AuthContext>
    const base = { auth, tenantId: TENANT, headerOrganizationId: null, cookieOrganizationId: null }

    await expect(service.resolveEffectiveOrganization({ ...base, requiredFeatures: ['sales.view'], method: 'PUT' }))
      .resolves.toEqual({ organizationId: ORG_HOME, allowedOrganizationIds: [ORG_HOME], adjusted: false })
    await expect(service.resolveEffectiveOrganization({ ...base, requiredFeatures: ['transport.tours.edit'], method: 'PUT' }))
      .resolves.toEqual({ organizationId: ORG_A, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: true })
    await expect(service.resolveEffectiveOrganization({ ...base, requiredFeatures: ['transport.tours.edit'], method: 'GET' }))
      .resolves.toEqual({ organizationId: null, allowedOrganizationIds: [ORG_A, ORG_B], adjusted: false })
  })
})

describe('access_scopes DI registration', () => {
  it('recognizes only the default RbacService class as the default registration', () => {
    const em = createEm(inertDataset())
    expect(isDefaultRbacService(new RbacService(em))).toBe(true)
    expect(isDefaultRbacService(new EnterpriseRbacService(em))).toBe(false)
    expect(isDefaultRbacService({})).toBe(false)
  })
})
