import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'

export function localizeIntegrationHealthMessage(
  message: string | null,
  details: Record<string, unknown>,
  translate: TranslateFn,
): string | null {
  if (details.reason === 'missing_oauth_state_secret') {
    return translate('integrations.detail.health.missingOauthStateSecret')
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
): { message: string | null; details: Record<string, unknown> } {
  const result = currentResult ?? storedResult
  return { message: result.message ?? null, details: result.details ?? {} }
}
