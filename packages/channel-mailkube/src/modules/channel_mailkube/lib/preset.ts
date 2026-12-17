import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { normalizeEnvString, resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ensureSystemEmailChannel } from '@open-mercato/core/modules/communication_channels/lib/ensure-system-email-channel'
import { isSelectedSystemEmailProvider } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { mailkubeCapabilities } from '../capabilities'

const logger = createLogger('channel_mailkube')

type PresetScope = {
  em: EntityManager
  container: AppContainer
  tenantId: string
  organizationId: string
}

type CredentialsServiceLike = {
  save: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<void>
}

type IntegrationStateServiceLike = {
  upsert: (
    integrationId: string,
    input: { isEnabled: boolean },
    scope: { organizationId: string; tenantId: string },
  ) => Promise<unknown>
}

export function readMailkubeEnvPreset(): { apiKey: string; fromAddress: string } | null {
  const apiKey = normalizeEnvString(process.env.OM_INTEGRATION_MAILKUBE_API_KEY)
  if (!apiKey) return null
  const fromAddress = resolveDefaultEmailFromAddress()
  if (!fromAddress) {
    logger.warn('OM_INTEGRATION_MAILKUBE_API_KEY is set but no from-address is configured; skipping Mailkube preset', {
      remedy: 'set NOTIFICATIONS_EMAIL_FROM, EMAIL_FROM, or ADMIN_EMAIL',
    })
    return null
  }
  return { apiKey, fromAddress }
}

export async function applyMailkubeEnvPreset(ctx: PresetScope): Promise<void> {
  if (!isSelectedSystemEmailProvider('mailkube')) return
  const preset = readMailkubeEnvPreset()
  if (!preset) return

  // `integrations` is optional: without it there is nowhere to keep tenant credentials, and sends
  // use the env preset through the system email resolver.
  const credentialsService = tryResolve<CredentialsServiceLike>(ctx.container, 'integrationCredentialsService')
  if (!credentialsService) return
  await credentialsService.save('channel_mailkube', preset, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: null,
  })

  const integrationStateService = tryResolve<IntegrationStateServiceLike>(ctx.container, 'integrationStateService')
  if (integrationStateService) {
    try {
      await integrationStateService.upsert('channel_mailkube', { isEnabled: true }, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
    } catch (err) {
      logger.warn('Failed to enable the Mailkube integration state; Integrations will read Disabled while email is live', {
        err,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
      getTelemetryRuntime()?.reportError(err, {
        module: 'channel_mailkube',
        code: 'channel_mailkube.preset_state_upsert_failed',
        attributes: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
        },
      })
    }
  }

  await ensureSystemEmailChannel(ctx.em, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    providerKey: 'mailkube',
    externalIdentifier: preset.fromAddress,
    displayName: 'Mailkube system email',
    capabilities: { ...mailkubeCapabilities },
  })
}
