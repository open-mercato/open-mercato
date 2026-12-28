import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import type { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import type { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import type { CustomerMfaPrincipalResolverLike } from '../lib/mfa-principal'
import type { MfaProviderUser } from '../lib/mfa-provider-interface'

export const CUSTOMER_USER_SERVICE_DI_KEY = 'customerUserService'
export const CUSTOMER_SESSION_SERVICE_DI_KEY = 'customerSessionService'
export const CUSTOMER_RBAC_SERVICE_DI_KEY = 'customerRbacService'

export type CustomerMfaPrincipalScope = {
  tenantId?: string
}

export type CustomerMfaComplianceScope = {
  tenantId: string | null
  organizationId: string | null
}

export class CustomerMfaPrincipalResolver implements CustomerMfaPrincipalResolverLike {
  constructor(private readonly container: SoftResolver) {}

  isAvailable(): boolean {
    return Boolean(this.getUserService() && this.getSessionService())
  }

  getUserService(): CustomerUserService | null {
    if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return null
    return tryResolve<CustomerUserService>(this.container, CUSTOMER_USER_SERVICE_DI_KEY) ?? null
  }

  getSessionService(): CustomerSessionService | null {
    return tryResolve<CustomerSessionService>(this.container, CUSTOMER_SESSION_SERVICE_DI_KEY) ?? null
  }

  getRbacService(): CustomerRbacService | null {
    return tryResolve<CustomerRbacService>(this.container, CUSTOMER_RBAC_SERVICE_DI_KEY) ?? null
  }

  async resolve(customerUserId: string, scope?: CustomerMfaPrincipalScope): Promise<MfaProviderUser | null> {
    if (!customerUserId || !this.getUserService()) return null
    const user = await this.findUser(customerUserId, scope?.tenantId)
    if (!user || !user.isActive) return null
    return {
      id: user.id,
      email: user.email ?? null,
      tenantId: user.tenantId,
      organizationId: user.organizationId ?? null,
    }
  }

  async loadActiveUser(customerUserId: string, tenantId: string): Promise<CustomerUser | null> {
    if (!customerUserId || !tenantId) return null
    const userService = this.getUserService()
    if (!userService) return null
    const user = await this.findUser(customerUserId, tenantId)
    if (!user || !user.isActive) return null
    if (userService.checkLockout(user)) return null
    if (!(await isCustomerTenantActive(this.getEntityManager(), tenantId))) return null
    return user
  }

  async findTenantUser(customerUserId: string, tenantId: string): Promise<CustomerUser | null> {
    if (!customerUserId || !tenantId || !this.getUserService()) return null
    return this.findUser(customerUserId, tenantId)
  }

  async listActiveCustomerUserIds(scope: CustomerMfaComplianceScope): Promise<string[]> {
    if (!this.getUserService()) return []
    const where: { deletedAt: null; isActive: true; tenantId?: string; organizationId?: string } = {
      deletedAt: null,
      isActive: true,
    }
    if (scope.tenantId) where.tenantId = scope.tenantId
    if (scope.organizationId) where.organizationId = scope.organizationId
    const users = await findWithDecryption(
      this.getEntityManager(),
      CustomerUser,
      where,
      { fields: ['id'] },
      scope.tenantId ? { tenantId: scope.tenantId } : undefined,
    )
    return users.map((user) => user.id)
  }

  private async findUser(customerUserId: string, tenantId?: string): Promise<CustomerUser | null> {
    const where: { id: string; deletedAt: null; tenantId?: string } = { id: customerUserId, deletedAt: null }
    if (tenantId) where.tenantId = tenantId
    return findOneWithDecryption(
      this.getEntityManager(),
      CustomerUser,
      where,
      { refresh: true },
      tenantId ? { tenantId } : undefined,
    )
  }

  private getEntityManager(): EntityManager {
    return this.container.resolve('em') as EntityManager
  }
}
