import type { SecuritySudoTarget } from './lib/module-security-registry'

export const sudoTargets: SecuritySudoTarget[] = [
  {
    identifier: 'api_keys.create',
    challengeMethod: 'mfa',
  },
  {
    identifier: 'security.mfa.self.manage',
    challengeMethod: 'auto',
  },
  {
    identifier: 'security.sudo.manage',
    challengeMethod: 'auto',
  },
  {
    identifier: 'security.admin.mfa.reset',
    challengeMethod: 'auto',
  },
  {
    identifier: 'security.admin.portal_mfa.reset',
    challengeMethod: 'auto',
  },
]

export default sudoTargets
