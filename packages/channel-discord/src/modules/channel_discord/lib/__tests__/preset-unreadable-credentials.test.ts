import {
  CredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { applyDiscordEnvPreset } from '../preset'

describe('channel_discord preset over stored credentials it cannot read (D19/D23)', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const env = {
    OM_CHANNEL_DISCORD_BOT_TOKEN: 'bot-token',
    OM_CHANNEL_DISCORD_APPLICATION_ID: 'app-1',
    OM_CHANNEL_DISCORD_PUBLIC_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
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

    const result = await applyDiscordEnvPreset(params)

    expect(result.status).toBe('skipped')
    expect(getRaw).toHaveBeenCalledWith('channel_discord', scope)
    expect(save).not.toHaveBeenCalled()
  })

  it('fails without force during a key outage instead of saving over the blob', async () => {
    const { save, params } = services('no-dek')

    await expect(applyDiscordEnvPreset(params)).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect(save).not.toHaveBeenCalled()
  })

  it('replaces the credentials under force without reading them', async () => {
    const { save, getRaw, params } = services('undecryptable')

    const result = await applyDiscordEnvPreset({ ...params, force: true })

    expect(result.status).toBe('configured')
    expect(getRaw).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('channel_discord', expect.any(Object), scope)
  })
})
