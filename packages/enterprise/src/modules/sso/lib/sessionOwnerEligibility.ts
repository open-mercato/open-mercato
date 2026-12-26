import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerSessionOwnerEligibilityChecker,
  type SessionOwnerEligibilityScope,
} from '@open-mercato/shared/lib/auth/sessionOwnerEligibility'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { SsoUserDeactivation } from '../data/entities'
import { isSsoUserDeactivatedForSessionOwner } from './deactivation'

export const SSO_SESSION_OWNER_ELIGIBILITY_CHECKER_ID = 'sso'

function isSsoModuleAvailable(em: EntityManager): boolean {
  if (hasEnabledModulesRegistry()) return isModuleEnabled('sso')
  if (typeof em.getMetadata !== 'function') return true
  const metadata = em.getMetadata()
  if (typeof metadata?.find !== 'function') return true
  return Boolean(metadata.find(SsoUserDeactivation))
}

export async function isSsoSessionOwnerEligible(
  em: EntityManager,
  scope: SessionOwnerEligibilityScope,
): Promise<boolean> {
  if (!isSsoModuleAvailable(em)) {
    return true
  }
  return !(await isSsoUserDeactivatedForSessionOwner(em, scope))
}

export function registerSsoSessionOwnerEligibilityChecker(): () => void {
  return registerSessionOwnerEligibilityChecker(
    SSO_SESSION_OWNER_ELIGIBILITY_CHECKER_ID,
    isSsoSessionOwnerEligible,
  )
}
