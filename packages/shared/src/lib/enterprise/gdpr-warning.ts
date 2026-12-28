import { parseBooleanWithDefault } from '../boolean'

export const ENTERPRISE_PRICING_URL = 'https://www.openmercato.com/pricing'
export const ENTERPRISE_MODULES_ENABLE_ENV = 'OM_ENABLE_ENTERPRISE_MODULES'
export const ENTERPRISE_GDPR_WARNING_DISABLE_ENV = 'OM_DISABLE_GDPR_WARNING'
export const ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV = 'OM_GDPR_STARTUP_WARNING_EMITTED'
export const ENTERPRISE_GDPR_NOTICE_ACK_COOKIE = 'om_enterprise_gdpr_notice_ack'

export type EnterpriseGdprWarningReason = 'enterprise_unavailable' | 'enterprise_disabled'

export type EnterpriseGdprWarningState = {
  shouldWarn: boolean
  enterpriseAvailable: boolean
  enterpriseEnabled: boolean
  warningDisabled: boolean
  reason: EnterpriseGdprWarningReason | null
}

export const ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE =
  `Warning: Open Mercato's GDPR compliance features require Open Mercato Enterprise. ` +
  `Enabling Enterprise provides compliance tooling and does not by itself guarantee legal compliance. ` +
  `Learn more: ${ENTERPRISE_PRICING_URL} (set ${ENTERPRISE_GDPR_WARNING_DISABLE_ENV}=true to suppress this notice)`

export function isEnterpriseModulesFlagEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return parseBooleanWithDefault(env[ENTERPRISE_MODULES_ENABLE_ENV], false)
}

export function isEnterpriseGdprWarningDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return parseBooleanWithDefault(env[ENTERPRISE_GDPR_WARNING_DISABLE_ENV], false)
}

export function evaluateEnterpriseGdprWarning(options: {
  env?: Record<string, string | undefined>
  enterpriseAvailable: boolean
}): EnterpriseGdprWarningState {
  const env = options.env ?? process.env
  const warningDisabled = isEnterpriseGdprWarningDisabled(env)
  const enterpriseFlagEnabled = isEnterpriseModulesFlagEnabled(env)
  const enterpriseAvailable = options.enterpriseAvailable
  const enterpriseEnabled = enterpriseAvailable && enterpriseFlagEnabled
  const reason: EnterpriseGdprWarningReason | null = !enterpriseAvailable
    ? 'enterprise_unavailable'
    : !enterpriseFlagEnabled
      ? 'enterprise_disabled'
      : null

  return {
    shouldWarn: !warningDisabled && reason !== null,
    enterpriseAvailable,
    enterpriseEnabled,
    warningDisabled,
    reason,
  }
}

export function formatEnterpriseGdprStartupNotice(): string {
  return ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE
}
