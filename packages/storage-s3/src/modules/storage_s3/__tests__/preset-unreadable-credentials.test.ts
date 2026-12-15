import {
  CredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { applyS3EnvPreset } from '../lib/preset'

describe('storage_s3 preset over stored credentials it cannot read (D19/D23)', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const env = {
    OM_INTEGRATION_STORAGE_S3_ACCESS_KEY_ID: 'AKIAEXAMPLE',
    OM_INTEGRATION_STORAGE_S3_SECRET_ACCESS_KEY: 'secret',
    OM_INTEGRATION_STORAGE_S3_REGION: 'eu-central-1',
    OM_INTEGRATION_STORAGE_S3_BUCKET: 'om-bucket',
  }

  function services(reason: 'undecryptable' | 'no-dek') {
    const save = jest.fn(async () => undefined)
    const getRaw = jest.fn().mockRejectedValue(new CredentialsEncryptionUnavailableError(scope.tenantId, reason))
    return {
      save,
      getRaw,
      params: {
        credentialsService: { getRaw, save } as unknown as CredentialsService,
        scope,
        env,
      },
    }
  }

  it('skips without force and leaves a blob no key opens unchanged', async () => {
    const { save, getRaw, params } = services('undecryptable')

    const result = await applyS3EnvPreset(params)

    expect(result.status).toBe('skipped')
    expect(getRaw).toHaveBeenCalledWith('storage_s3', scope)
    expect(save).not.toHaveBeenCalled()
  })

  it('fails without force during a key outage instead of saving over the blob', async () => {
    const { save, params } = services('no-dek')

    await expect(applyS3EnvPreset(params)).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect(save).not.toHaveBeenCalled()
  })

  it('replaces the credentials under force without reading them', async () => {
    const { save, getRaw, params } = services('undecryptable')

    const result = await applyS3EnvPreset({ ...params, force: true })

    expect(result.status).toBe('configured')
    expect(getRaw).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('storage_s3', expect.any(Object), scope)
  })
})
