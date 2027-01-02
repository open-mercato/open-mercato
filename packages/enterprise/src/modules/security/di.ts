import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { ApiKeyRevocationLog } from '@open-mercato/core/modules/api_keys/lib/userBoundKeys'
import { PasswordService } from './services/PasswordService'
import { MfaProviderRegistry } from './lib/mfa-provider-registry'
import { isMfaProviderSetup } from './lib/mfa-provider-interface'
import {
  dedupeMfaProviders,
  getSecurityMfaProviderEntries,
} from './lib/module-security-registry'
import { MfaService } from './services/MfaService'
import { MfaVerificationService } from './services/MfaVerificationService'
import { MfaEnforcementService } from './services/MfaEnforcementService'
import { MfaAdminService } from './services/MfaAdminService'
import { SignInActivityService } from './services/SignInActivityService'
import { SudoChallengeService } from './services/SudoChallengeService'
import { CustomerMfaPrincipalResolver } from './services/CustomerMfaPrincipalResolver'
import { PortalMfaGate } from './services/PortalMfaGate'
import { CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { mfaProviders as defaultMfaProviders } from './security.mfa-providers'
import { createLoginMfaAdmissionService } from './lib/login-mfa-admission'
import { createSecurityPrivacyHandler } from './lib/privacy'
import type { EntityManager } from '@mikro-orm/postgresql'

export function register(container: AppContainer) {

  container.register({
    mfaProviderRegistry: asScopedService(() => {
  const mfaProviderRegistry = new MfaProviderRegistry()
  const providerEntries = getSecurityMfaProviderEntries()
  const registryProviders = providerEntries.flatMap((entry) => entry.providers ?? [])
  const fallbackProviders = providerEntries.length === 0 ? defaultMfaProviders : []

  for (const provider of dedupeMfaProviders([...registryProviders, ...fallbackProviders])) {
    if (!isMfaProviderSetup(provider)) continue
    mfaProviderRegistry.register(provider)
  }

    return mfaProviderRegistry
    }),
    customerMfaPrincipalResolver: asScopedService((scope) => new CustomerMfaPrincipalResolver(scope)),
    passwordService: asScopedService((scope) => new PasswordService(
      scope.resolve<EntityManager>('em'),
      tryResolve<ApiKeyRevocationLog>(scope, 'actionLogService'),
    )),
    mfaService: asClass(MfaService).scoped(),
    mfaVerificationService: asClass(MfaVerificationService).scoped(),
    mfaEnforcementService: asClass(MfaEnforcementService).scoped(),
    mfaAdminService: asClass(MfaAdminService).scoped(),
    signInActivityService: asClass(SignInActivityService).scoped(),
    sudoChallengeService: asClass(SudoChallengeService).scoped(),
    loginMfaAdmissionService: asFunction((cradle: Record<string, unknown>) =>
      createLoginMfaAdmissionService({ resolve: (name: string) => cradle[name] }),
    ).proxy().scoped(),
    securityPrivacyHandler: asScopedService((scope) =>
      createSecurityPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })

  if (!hasEnabledModulesRegistry() || isModuleEnabled('customer_accounts')) {
    container.register({ [CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY]: asClass(PortalMfaGate).scoped() })
  }
}

defineProcessDiRegistrar(register)
