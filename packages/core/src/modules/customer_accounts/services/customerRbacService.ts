import { EntityManager } from '@mikro-orm/postgresql'
import { getCurrentCacheTenant, runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import {
  CustomerUserAcl,
  CustomerRoleAcl,
  CustomerUserRole,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  authorizeFeatures,
  resolveEffectiveFeatures,
} from '@open-mercato/shared/security/featurePolicy'

interface CustomerAclData {
  isPortalAdmin: boolean
  features: string[]
}

function isCustomerAclData(value: unknown): value is CustomerAclData {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<CustomerAclData>
  if (typeof record.isPortalAdmin !== 'boolean') return false
  if (!Array.isArray(record.features) || record.features.some((f) => typeof f !== 'string')) return false
  return true
}

export class CustomerRbacService {
  private cacheTtlMs: number = 5 * 60 * 1000
  private cache: CacheStrategy | null = null

  constructor(private em: EntityManager, cache?: CacheStrategy) {
    this.cache = cache || null
  }

  private getCacheKey(userId: string, scope: { tenantId: string; organizationId: string }): string {
    // Keep the authorization query versioned in the key so cache entries created
    // before scope hardening cannot preserve grants that are no longer valid.
    return `customer_rbac:v3:${userId}:${scope.tenantId}:${scope.organizationId}`
  }

  private getUserTag(userId: string): string {
    return `customer_rbac:user:${userId}`
  }

  private getTenantTag(tenantId: string): string {
    return `customer_rbac:tenant:${tenantId}`
  }

  private async getFromCache(cacheKey: string, tenantId: string): Promise<CustomerAclData | null> {
    const cache = this.cache
    if (!cache) return null
    const cached = await runWithCacheTenant(tenantId, () => cache.get(cacheKey))
    if (!cached) return null
    return isCustomerAclData(cached) ? cached : null
  }

  private async setCache(
    cacheKey: string,
    data: CustomerAclData,
    userId: string,
    scope: { tenantId: string; organizationId: string },
  ): Promise<void> {
    const cache = this.cache
    if (!cache) return
    const tags = [
      this.getUserTag(userId),
      this.getTenantTag(scope.tenantId),
      'customer_rbac:all',
    ]
    await runWithCacheTenant(scope.tenantId, () => cache.set(cacheKey, data, { ttl: this.cacheTtlMs, tags }))
  }

  async loadAcl(
    userId: string,
    scope: { tenantId: string; organizationId: string },
    options?: { bypassCache?: boolean; em?: EntityManager },
  ): Promise<CustomerAclData> {
    const cacheKey = this.getCacheKey(userId, scope)
    const shouldUseCache = !options?.bypassCache && !options?.em
    if (shouldUseCache) {
      const cached = await this.getFromCache(cacheKey, scope.tenantId)
      if (cached) return cached
    }

    const em = options?.em ?? this.em.fork()

    // Per-user ACL first
    const userAcl = await em.findOne(CustomerUserAcl, {
      user: userId as any,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (userAcl) {
      const result: CustomerAclData = {
        isPortalAdmin: !!userAcl.isPortalAdmin,
        features: Array.isArray(userAcl.featuresJson) ? userAcl.featuresJson : [],
      }
      if (shouldUseCache) {
        await this.setCache(cacheKey, result, userId, scope)
      }
      return result
    }

    // Aggregate role ACLs
    const links = await em.find(CustomerUserRole, {
      user: userId as any,
      role: {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      },
      deletedAt: null,
    } as any, { populate: ['role'] })
    const roleIds = links.map((l) => (l.role as any)?.id).filter(Boolean)

    let isPortalAdmin = false
    const features: string[] = []
    if (roleIds.length) {
      const roleAcls = await em.find(CustomerRoleAcl, {
        tenantId: scope.tenantId,
        role: { $in: roleIds as any },
      } as any)
      for (const acl of roleAcls) {
        isPortalAdmin = isPortalAdmin || !!acl.isPortalAdmin
        if (Array.isArray(acl.featuresJson)) {
          for (const f of acl.featuresJson) {
            if (!features.includes(f)) features.push(f)
          }
        }
      }
    }

    const result: CustomerAclData = { isPortalAdmin, features }
    if (shouldUseCache) {
      await this.setCache(cacheKey, result, userId, scope)
    }
    return result
  }

  async userHasAllFeatures(
    userId: string,
    required: string[],
    scope: { tenantId: string; organizationId: string },
  ): Promise<boolean> {
    if (!required.length) return true
    const acl = await this.loadAcl(userId, scope)
    return authorizeFeatures(required, {
      grantedFeatures: acl.features,
      unrestricted: acl.isPortalAdmin,
    })
  }

  async getEffectiveFeatures(
    userId: string,
    scope: { tenantId: string; organizationId: string },
  ): Promise<string[]> {
    const acl = await this.loadAcl(userId, scope)
    return resolveEffectiveFeatures(acl.isPortalAdmin ? ['portal.*'] : acl.features)
  }

  async invalidateUserCache(userId: string, tenantId = getCurrentCacheTenant()): Promise<void> {
    const cache = this.cache
    if (!cache) return
    await runWithCacheTenant(tenantId, () => cache.deleteByTags([this.getUserTag(userId)]))
  }

  async invalidateRoleCache(roleId: string, tenantId = getCurrentCacheTenant()): Promise<void> {
    const cache = this.cache
    if (!cache) return
    // When a role changes, invalidate all customer RBAC caches since we don't track role→user mappings
    await runWithCacheTenant(tenantId, () => cache.deleteByTags(['customer_rbac:all']))
  }

  async invalidateTenantCache(tenantId: string): Promise<void> {
    const cache = this.cache
    if (!cache) return
    await runWithCacheTenant(tenantId, () => cache.deleteByTags([this.getTenantTag(tenantId)]))
  }
}
