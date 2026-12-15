import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

export type StaffOptionalPeerModuleId = 'planner' | 'dictionaries'

/**
 * Whether a peer module that only backs side features of staff is enabled.
 * Without a bootstrapped module registry (unit tests, bare CLI paths) the peer
 * is treated as enabled so legacy behavior is preserved.
 */
export function isStaffOptionalPeerEnabled(moduleId: StaffOptionalPeerModuleId): boolean {
  return !hasEnabledModulesRegistry() || isModuleEnabled(moduleId)
}
