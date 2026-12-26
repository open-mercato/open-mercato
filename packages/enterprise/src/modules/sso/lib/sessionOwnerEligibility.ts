import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerSessionOwnerEligibilityChecker,
  type SessionOwnerEligibilityScope,
} from '@open-mercato/shared/lib/auth/sessionOwnerEligibility'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { SsoUserDeactivation } from '../data/entities'
import { isSsoUserDeactivated } from './deactivation'

export const SSO_SESSION_OWNER_ELIGIBILITY_CHECKER_ID = 'sso'

export async function isSsoSessionOwnerEligible(
  em: EntityManager,
  scope: SessionOwnerEligibilityScope,
): Promise<boolean> {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('sso')) {
    return true
  }
  if (typeof em.getMetadata === 'function') {
    const metadata = em.getMetadata()
    if (typeof metadata?.find === 'function' && !metadata.find(SsoUserDeactivation)) {
      return true
    }
  }
  return !(await isSsoUserDeactivated(em, scope, { refresh: true }))
}

export function registerSsoSessionOwnerEligibilityChecker(): () => void {
  return registerSessionOwnerEligibilityChecker(
    SSO_SESSION_OWNER_ELIGIBILITY_CHECKER_ID,
    isSsoSessionOwnerEligible,
  )
}
