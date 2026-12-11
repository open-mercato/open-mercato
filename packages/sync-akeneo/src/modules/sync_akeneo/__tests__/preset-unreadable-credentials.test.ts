import {
  CredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createAkeneoClient } from '../lib/client'
import { applyAkeneoEnvPreset } from '../lib/preset'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../lib/client', () => ({
  createAkeneoClient: jest.fn(),
}))

const DISCOVERY_STOPPED = '[internal] discovery stopped by the test'

describe('sync_akeneo preset over stored credentials it cannot read (D19/D23)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const env = {
    OM_INTEGRATION_AKENEO_API_URL: 'https://example.akeneo.com',
    OM_INTEGRATION_AKENEO_CLIENT_ID: 'client-id',
    OM_INTEGRATION_AKENEO_CLIENT_SECRET: 'client-secret',
    OM_INTEGRATION_AKENEO_USERNAME: 'api-user',
    OM_INTEGRATION_AKENEO_PASSWORD: 'api-pass',
  }

  function services(reason: 'undecryptable' | 'no-dek') {
    const save = jest.fn(async () => undefined)
    const getRaw = jest.fn().mockRejectedValue(new CredentialsEncryptionUnavailableError(scope.tenantId, reason))
    return {
      save,
      getRaw,
      params: {
        credentialsService: { getRaw, save } as unknown as CredentialsService,
        em: {} as EntityManager,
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

    const result = await applyAkeneoEnvPreset(params)

    expect(result.status).toBe('skipped')
    expect(getRaw).toHaveBeenCalledWith('sync_akeneo', scope)
    expect(save).not.toHaveBeenCalled()
  })

  it('fails without force during a key outage instead of saving over the blob', async () => {
    const { save, params } = services('no-dek')

    await expect(applyAkeneoEnvPreset(params)).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect(save).not.toHaveBeenCalled()
  })

  it('replaces the credentials under force without reading them', async () => {
    const { save, getRaw, params } = services('undecryptable')
    jest.mocked(createAkeneoClient).mockImplementation(() => {
      throw new Error(DISCOVERY_STOPPED)
    })

    await expect(applyAkeneoEnvPreset({ ...params, force: true })).rejects.toThrow(DISCOVERY_STOPPED)

    expect(getRaw).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('sync_akeneo', expect.any(Object), scope)
  })
})
