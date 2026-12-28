import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'

export function localizeIntegrationHealthMessage(
  message: string | null,
  details: Record<string, unknown>,
  translate: TranslateFn,
): string | null {
  if (details.reason === 'missing_oauth_state_secret') {
    return translate('integrations.detail.health.missingOauthStateSecret')
  }
  if (details.reason === 'server_identity_disabled') {
    return translate('integrations.detail.health.serverIdentityDisabled')
  }
  return message
}

type IntegrationHealthDiagnostic = {
  message?: string | null
  details?: Record<string, unknown> | null
}

export function resolveIntegrationHealthDiagnostic(
  currentResult: IntegrationHealthDiagnostic | null,
  storedResult: IntegrationHealthDiagnostic,
  operationalResult?: IntegrationHealthDiagnostic,
): { message: string | null; details: Record<string, unknown> } {
  const storedDiagnostic = storedResult.message ? storedResult : operationalResult ?? storedResult
  const result = currentResult ?? storedDiagnostic
  return { message: result.message ?? null, details: result.details ?? {} }
}
