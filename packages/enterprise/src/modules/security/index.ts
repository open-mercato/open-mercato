import type { ModuleInfo } from '@open-mercato/shared/modules/registry'
import './lib/mfaCompletionRoutes'

export { registerCanonicalMfaCompletionRoutes } from './lib/mfaCompletionRoutes'

export const metadata = {
  id: 'security',
  version: '0.1.0',
  enterprise: true,
  optionalRequires: ['customer_accounts', 'portal', 'scheduler'],
  title: 'Security',
} satisfies ModuleInfo & { id: string; enterprise: boolean }

export { features } from './acl'
export {
  ChallengeMethod,
  SudoChallengeMethodUsed,
} from './data/constants'
export type {
  MfaProviderComponents,
  MfaProviderInterface,
  MfaProviderSetup,
  MfaProviderUser,
  MfaSetupComponentProps,
  MfaVerifyComponentProps,
} from './lib/mfa-provider-interface'
export type {
  SecurityMfaProviderEntry,
  SecuritySudoTarget,
  SecuritySudoTargetEntry,
} from './lib/module-security-registry'
export { requireSudo, SudoRequiredError, isSudoRequiredError } from './lib/sudo-middleware'
export { useSudoChallenge } from './components/hooks/useSudoChallenge'
export { SudoProvider, withSudoProtection } from './components/SudoProvider'
