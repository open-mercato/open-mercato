import {
  CredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { applyInpostEnvPreset } from '../lib/preset'

describe('carrier_inpost preset over stored credentials it cannot read (D19/D23)', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const env = {
    OM_INTEGRATION_INPOST_API_TOKEN: 'inpost-token',
    OM_INTEGRATION_INPOST_ORGANIZATION_ID: 'inpost-org',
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

    const result = await applyInpostEnvPreset(params)

    expect(result.status).toBe('skipped')
    expect(getRaw).toHaveBeenCalledWith('carrier_inpost', scope)
    expect(save).not.toHaveBeenCalled()
  })

  it('fails without force during a key outage instead of saving over the blob', async () => {
    const { save, params } = services('no-dek')

    await expect(applyInpostEnvPreset(params)).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect(save).not.toHaveBeenCalled()
  })

  it('replaces the credentials under force without reading them', async () => {
    const { save, getRaw, params } = services('undecryptable')

    const result = await applyInpostEnvPreset({ ...params, force: true })

    expect(result.status).toBe('configured')
    expect(getRaw).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('carrier_inpost', expect.any(Object), scope)
  })
})
