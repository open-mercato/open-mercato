import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import en from '../../../i18n/en.json'
import pl from '../../../i18n/pl.json'
import { localizeIntegrationHealthMessage, resolveIntegrationHealthDiagnostic } from '../detail-page-health'

describe('integration health diagnostic localization', () => {
  const diagnostic = 'Gmail OAuth state secret is not configured'

  it('translates the stable missing-secret reason for a Polish operator', () => {
    expect(localizeIntegrationHealthMessage(
      diagnostic,
      { reason: 'missing_oauth_state_secret' },
      createTranslator(pl),
    )).toBe('Sekret stanu OAuth nie jest skonfigurowany.')
  })

  it('uses the English dictionary for the same stable reason', () => {
    expect(localizeIntegrationHealthMessage(
      diagnostic,
      { reason: 'missing_oauth_state_secret' },
      createTranslator(en),
    )).toBe('The OAuth state secret is not configured.')
  })

  it('preserves a provider diagnostic with an unknown reason', () => {
    expect(localizeIntegrationHealthMessage('Provider unavailable', { reason: 'provider_unavailable' }, createTranslator(pl)))
      .toBe('Provider unavailable')
  })

  it('translates server_identity_disabled for Polish and English operators while preserving the env var name', () => {
    const plMessage = localizeIntegrationHealthMessage(
      'Amazon SES channels use the server AWS identity, which is disabled by default.',
      { reason: 'server_identity_disabled' },
      createTranslator(pl),
    )
    expect(plMessage).toBe(pl['integrations.detail.health.serverIdentityDisabled'])
    expect(plMessage).toContain('OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true')

    const enMessage = localizeIntegrationHealthMessage(
      'Amazon SES channels use the server AWS identity, which is disabled by default.',
      { reason: 'server_identity_disabled' },
      createTranslator(en),
    )
    expect(enMessage).toBe(en['integrations.detail.health.serverIdentityDisabled'])
    expect(enMessage).toContain('OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true')
  })

  it('preserves the absence of an unrelated message', () => {
    expect(localizeIntegrationHealthMessage(null, {}, createTranslator(pl))).toBeNull()
  })
})

describe('integration health result selection', () => {
  const storedResult = {
    message: 'Gmail OAuth state secret is not configured',
    details: { reason: 'missing_oauth_state_secret' },
  }

  it('does not attach a stored reason to a fresh unconfigured result', () => {
    const result = resolveIntegrationHealthDiagnostic({ message: 'No credentials configured' }, storedResult)

    expect(result).toEqual({ message: 'No credentials configured', details: {} })
    expect(localizeIntegrationHealthMessage(result.message, result.details, createTranslator(pl)))
      .toBe('No credentials configured')
  })

  it('keeps a fresh result without a message distinct from the stored result', () => {
    expect(resolveIntegrationHealthDiagnostic({ details: null }, storedResult))
      .toEqual({ message: null, details: {} })
  })

  it('uses the stored message and reason together before a fresh check', () => {
    const result = resolveIntegrationHealthDiagnostic(null, storedResult)

    expect(result).toEqual(storedResult)
    expect(localizeIntegrationHealthMessage(result.message, result.details, createTranslator(pl)))
      .toBe('Sekret stanu OAuth nie jest skonfigurowany.')
  })

  it('keeps the operational failure diagnostic when a saved healthy probe has no message', () => {
    const operationalResult = {
      message: 'Product import failed',
      details: { operationalStatus: 'failed', code: 'data_sync.import_failed', failedCount: 3 },
    }

    expect(resolveIntegrationHealthDiagnostic(null, {
      message: null,
      details: { status: 'healthy', code: 'integrations.health_checked' },
    }, operationalResult)).toEqual(operationalResult)
  })

  it('keeps a stored health failure with its own details instead of operational details', () => {
    expect(resolveIntegrationHealthDiagnostic(null, storedResult, {
      message: 'Import cancelled',
      details: { code: 'data_sync.import_cancelled' },
    })).toEqual(storedResult)
  })

  it('preserves saved healthy probe details when there is no operational log', () => {
    expect(resolveIntegrationHealthDiagnostic(null, {
      details: { code: 'integrations.health_checked', latencyMs: 12 },
    })).toEqual({ message: null, details: { code: 'integrations.health_checked', latencyMs: 12 } })
  })

  it('never attaches either stored diagnostic to a fresh healthy result without a message', () => {
    expect(resolveIntegrationHealthDiagnostic({}, storedResult, {
      message: 'Import failed',
      details: { code: 'data_sync.import_failed' },
    })).toEqual({ message: null, details: {} })
  })
})
