/**
 * Shared test helpers for the catalog AI tool pack tests.
 */
import features from '../../acl'
import salesFeatures from '../../../sales/acl'
import type { AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'

export type FakeCtx = {
  tenantId: string | null
  organizationId: string | null
  allowedOrganizationIds?: string[]
  userId: string | null
  principalApiKeyId?: string | null
  container: { resolve: jest.Mock }
  userFeatures: string[]
  isSuperAdmin: boolean
  em: {
    count: jest.Mock
    persist: jest.Mock
    flush: jest.Mock
  }
  attachmentService: { describeScoped: jest.Mock }
  queryEngine: {
    query: jest.Mock
  }
}

export function makeCtx(overrides: Partial<FakeCtx & { organizationId: string | null }> = {}): FakeCtx {
  const em: any = {
    count: jest.fn().mockResolvedValue(0),
    persist: jest.fn(function (this: any) {
      return em
    }),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const queryEngine = {
    query: jest.fn().mockResolvedValue({ items: [], total: 0 }),
  }
  const attachmentService = { describeScoped: jest.fn().mockResolvedValue(undefined) }
  const defaultFeatures = [
    'catalog.products.view',
    'catalog.categories.view',
    'catalog.settings.manage',
  ]
  const userFeatures = overrides.userFeatures ?? defaultFeatures
  const isSuperAdmin = overrides.isSuperAdmin ?? false
  const organizations = overrides.allowedOrganizationIds ?? null
  const rbacService = {
    loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin, organizations, features: userFeatures }),
    loadOrganizationAcls: jest.fn(async (_userId: string, _tenantId: string, orgIds: readonly string[] | null) => {
      const targets = orgIds ?? ['org-1']
      return new Map(targets.map((orgId) => [orgId, { isSuperAdmin, organizations, features: userFeatures }]))
    }),
    getEffectiveFeatures: jest.fn().mockResolvedValue(userFeatures),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'attachmentService') return attachmentService
      if (name === 'queryEngine') return queryEngine
      if (name === 'rbacService') return rbacService
      throw new Error(`unexpected resolve: ${name}`)
    }),
  }
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: container as any,
    userFeatures,
    isSuperAdmin,
    em,
    attachmentService,
    queryEngine,
    ...overrides,
  }
}

export async function resolveFixtureAiToolScope(
  ctx: Pick<FakeCtx, 'tenantId' | 'organizationId' | 'allowedOrganizationIds' | 'userId' | 'principalApiKeyId'>,
): Promise<AiToolScope> {
  if (!ctx.tenantId) throw new Error('Tenant context is required for catalog AI tools')
  const tenantId = ctx.tenantId
  const organizationIds = ctx.principalApiKeyId || ctx.userId
    ? ctx.allowedOrganizationIds ?? (ctx.organizationId ? [ctx.organizationId] : undefined)
    : []
  return {
    tenantId,
    organizationId: ctx.organizationId,
    organizationIds,
    denyAll: organizationIds?.length === 0,
    where: { tenantId, ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}) },
  }
}

// Catalog AI tools may legitimately call routes owned by other modules and so
// must declare those routes' features (e.g. catalog.list_offers reaches
// GET /catalog/offers, which requires sales.channels.manage). Union the acl of
// every module whose features the catalog tools reference so the typo-guard
// still rejects unknown ids without flagging valid cross-module grants.
export const knownFeatureIds = new Set(
  [...features, ...salesFeatures].map((entry) => entry.id),
)
