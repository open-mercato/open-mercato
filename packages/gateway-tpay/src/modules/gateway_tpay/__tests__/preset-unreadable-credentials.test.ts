import {
  CredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { applyTpayEnvPreset } from '../lib/preset'

describe('gateway_tpay preset over stored credentials it cannot read (D19/D23)', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const env = {
    OM_INTEGRATION_TPAY_CLIENT_ID: 'client-id-1',
    OM_INTEGRATION_TPAY_CLIENT_SECRET: 'super-secret-value-123',
  }

  function services(reason: 'undecryptable' | 'no-dek') {
    const save = jest.fn(async () => undefined)
    const getRaw = jest.fn().mockRejectedValue(new CredentialsEncryptionUnavailableError(scope.tenantId, reason))
    return {
      save,
      getRaw,
      params: {
        credentialsService: { getRaw, save } as unknown as CredentialsService,
        integrationStateService: {
          get: jest.fn().mockResolvedValue(null),
          upsert: jest.fn(async (_integrationId: string, input: unknown) => input),
        } as unknown as IntegrationStateService,
        scope,
        env,
      },
    }
  }

  it('skips without force and leaves a blob no key opens unchanged', async () => {
    const { save, getRaw, params } = services('undecryptable')

    const result = await applyTpayEnvPreset(params)

    expect(result.status).toBe('skipped')
    expect(getRaw).toHaveBeenCalledWith('gateway_tpay', scope)
    expect(save).not.toHaveBeenCalled()
  })

  it('fails without force during a key outage instead of saving over the blob', async () => {
    const { save, params } = services('no-dek')

    await expect(applyTpayEnvPreset(params)).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect(save).not.toHaveBeenCalled()
  })

  it('replaces the credentials under force without reading them', async () => {
    const { save, getRaw, params } = services('undecryptable')

    const result = await applyTpayEnvPreset({ ...params, force: true })

    expect(result.status).toBe('configured')
    expect(getRaw).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('gateway_tpay', expect.any(Object), scope)
  })
})
