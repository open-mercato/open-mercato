import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { CommunicationChannel } from './data/entities'
import { isAutomaticSyncAvailable, pollTickScheduleId, stableScheduleUuid } from './lib/automatic-sync'
import { COMMUNICATION_CHANNELS_QUEUES } from './lib/queue'
import { registerCommunicationChannelsRetentionSchedule } from './lib/retention'
import { ensureCommunicationChannelsSystemUser } from './lib/system-user'
import { isTestChannelSeedingEnabled, TEST_SEED_PROVIDER_KEY } from './lib/test-seed'

const logger = createLogger('communication_channels')

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    scopeType: 'system' | 'organization' | 'tenant'
    organizationId?: string
    tenantId?: string
    scheduleType: 'cron' | 'interval'
    scheduleValue: string
    timezone?: string
    targetType: 'queue' | 'command'
    targetQueue?: string
    targetPayload?: unknown
    sourceType?: 'user' | 'module'
    sourceModule?: string
    isEnabled?: boolean
    description?: string
  }) => Promise<void>
}

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<Record<string, unknown> | null>
  save: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<void>
}

/**
 * Sender the test-seed channel presents. Shared by the channel row's
 * `externalIdentifier` and its seeded credentials so both describe one address.
 */
const TEST_SEED_FROM_ADDRESS = 'system@test-seed.local'

/**
 * Tick interval in seconds. Default 60s per email integration spec
 * § Hub Deltas → Delta 6 (scheduler mechanism).
 */
const POLL_TICK_INTERVAL_SECONDS = Math.max(
  10,
  Number.parseInt(process.env.OM_HUB_POLL_SCHEDULER_TICK_SECONDS ?? '60', 10) || 60,
)

async function ensureCommunicationChannelSchedules(ctx: {
  container: import('awilix').AwilixContainer
  tenantId: string
  organizationId: string
}): Promise<void> {
  if (!isAutomaticSyncAvailable(ctx.container)) return

  try {
    const schedulerService = ctx.container.resolve('schedulerService') as SchedulerServiceLike
    await schedulerService.register({
      id: pollTickScheduleId(ctx.organizationId),
      name: 'Communication channels poll tick',
      description:
        `Enumerates active polling channels every ${POLL_TICK_INTERVAL_SECONDS}s and enqueues per-channel poll jobs.`,
      scopeType: 'organization',
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      scheduleType: 'interval',
      scheduleValue: `${POLL_TICK_INTERVAL_SECONDS}s`,
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: COMMUNICATION_CHANNELS_QUEUES.pollTick,
      targetPayload: {
        scope: { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
      },
      sourceType: 'module',
      sourceModule: 'communication_channels',
      isEnabled: true,
    })

    await schedulerService.register({
      id: stableScheduleUuid(`communication_channels:gmail-renew-watch:${ctx.organizationId}`),
      name: 'Gmail watch renewal',
      description:
        'Daily 04:00 UTC. Re-issues gmail.users.watch for channels within OM_PUSH_RENEWAL_GMAIL_LEAD_HOURS of expiry.',
      scopeType: 'organization',
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      scheduleType: 'cron',
      scheduleValue: '0 4 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: COMMUNICATION_CHANNELS_QUEUES.gmailRenewWatch,
      targetPayload: { scope: { tenantId: ctx.tenantId, organizationId: ctx.organizationId } },
      sourceType: 'module',
      sourceModule: 'communication_channels',
      isEnabled: true,
    })

    await schedulerService.register({
      id: stableScheduleUuid(`communication_channels:push-renew-watch:${ctx.organizationId}`),
      name: 'Provider push watch renewal',
      description:
        'Daily 04:15 UTC. Renews expiring push subscriptions and retries failed registrations for non-Gmail push-capable channels.',
      scopeType: 'organization',
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      scheduleType: 'cron',
      scheduleValue: '15 4 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: COMMUNICATION_CHANNELS_QUEUES.pushRenewWatch,
      targetPayload: { scope: { tenantId: ctx.tenantId, organizationId: ctx.organizationId } },
      sourceType: 'module',
      sourceModule: 'communication_channels',
      isEnabled: true,
    })
  } catch (error) {
    logger.warn('Failed to register module schedules', { err: error })
  }
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: [
      'communication_channels.view',
      'communication_channels.manage',
      'communication_channels.react',
      'communication_channels.assign',
      'communication_channels.connect_user_channel',
      'communication_channels.share_own_channel',
      'communication_channels.connect_tenant_channel',
      'communication_channels.admin',
      'communication_channels.channel.import_history',
      'communication_channels.channel.push.manage',
      'communication_channels.channel.inbound_sources.manage',
    ],
    admin: [
      'communication_channels.view',
      'communication_channels.manage',
      'communication_channels.react',
      'communication_channels.assign',
      'communication_channels.connect_user_channel',
      'communication_channels.share_own_channel',
      'communication_channels.connect_tenant_channel',
      'communication_channels.admin',
      'communication_channels.channel.import_history',
      'communication_channels.channel.push.manage',
      'communication_channels.channel.inbound_sources.manage',
    ],
    manager: [
      'communication_channels.view',
      'communication_channels.manage',
      'communication_channels.react',
      'communication_channels.assign',
      'communication_channels.connect_user_channel',
      'communication_channels.share_own_channel',
    ],
    employee: [
      'communication_channels.view',
      'communication_channels.react',
      'communication_channels.connect_user_channel',
      'communication_channels.share_own_channel',
    ],
  },

  async onTenantCreated({ em, tenantId }) {
    try {
      await ensureCommunicationChannelsSystemUser(em, tenantId)
    } catch (error) {
      logger.warn('Failed to provision communication_channels system user during tenant creation', {
        err: error,
        tenantId,
      })
      reportTelemetryError(error, {
        module: 'communication_channels',
        code: 'communication_channels.system_user_provision_failed',
        attributes: { tenantId },
      })
    }
  },

  async seedDefaults({ em, container, organizationId, tenantId }) {
    try {
      const hasEmRegistration = typeof (container as { hasRegistration?: (name: string) => boolean }).hasRegistration === 'function'
        ? (container as { hasRegistration: (name: string) => boolean }).hasRegistration('em')
        : true
      const resolvedEm = em ?? (hasEmRegistration ? (container.resolve('em') as EntityManager | undefined) : undefined)
      if (resolvedEm) {
        await ensureCommunicationChannelsSystemUser(resolvedEm, tenantId)
      }
    } catch (error) {
      logger.warn('Failed to provision communication_channels system user during seedDefaults', {
        err: error,
        tenantId,
      })
      reportTelemetryError(error, {
        module: 'communication_channels',
        code: 'communication_channels.system_user_provision_failed',
        attributes: { tenantId },
      })
    }

    if (isTestChannelSeedingEnabled() && process.env.SYSTEM_EMAIL_PROVIDER === TEST_SEED_PROVIDER_KEY) {
      const em = (container.resolve('em') as EntityManager).fork()
      const existing = await findOneWithDecryption(
        em,
        CommunicationChannel,
        {
          providerKey: TEST_SEED_PROVIDER_KEY,
          channelType: 'email',
          tenantId,
          organizationId,
          userId: null,
          deletedAt: null,
        },
        undefined,
        { tenantId, organizationId },
      )
      if (!existing) {
        em.persist(em.create(CommunicationChannel, {
          providerKey: TEST_SEED_PROVIDER_KEY,
          channelType: 'email',
          displayName: 'Test Seed System Email',
          externalIdentifier: TEST_SEED_FROM_ADDRESS,
          userId: null,
          isPrimary: false,
          isActive: true,
          status: 'connected',
          tenantId,
          organizationId,
        }))
        await em.flush()
      }

      /**
       * Seeding the channel row without credentials is not a neutral state — it is a
       * fail-closed one. Once a tenant owns a Hub channel, `resolveTenantCredentials`
       * deliberately refuses to fall back to instance-wide env credentials, so every
       * tenant-scoped send throws `SYSTEM_EMAIL_CREDENTIALS_NOT_CONFIGURED`. Callers that
       * treat a failed send as a failed write (customer invitations roll back and return
       * 502) then fail outright rather than merely losing the email.
       *
       * Seeding credentials alongside the row makes the harness model a tenant that
       * finished configuring its provider, which is also the only one of the three
       * credential cases the integration suite would otherwise never exercise.
       */
      // Best-effort, like the scheduler registration below: credential storage needs the
      // integrations module and a usable encryption key, and neither is guaranteed in every
      // harness. A failure here must not abort tenant initialization for every other module.
      try {
        const credentialsService = container.resolve('integrationCredentialsService') as CredentialsServiceLike
        const testSeedIntegrationId = `channel_${TEST_SEED_PROVIDER_KEY}`
        const credentialScope = { tenantId, organizationId, userId: null }
        const existingCredentials = await credentialsService.resolve(testSeedIntegrationId, credentialScope)
        if (!existingCredentials) {
          await credentialsService.save(
            testSeedIntegrationId,
            { testSeed: true, fromAddress: TEST_SEED_FROM_ADDRESS },
            credentialScope,
          )
        }
      } catch (error) {
        logger.warn('Test-seed email credentials could not be stored; tenant-scoped sends will fail closed', {
          err: error,
          tenantId,
          organizationId,
        })
      }
    }

    /**
     * Register the per-channel polling tick with `@open-mercato/scheduler`.
     *
     * Per email integration spec § Hub Deltas → Delta 6: every
     * `POLL_TICK_INTERVAL_SECONDS` (default 60s), enqueue a single
     * `communication-channels-poll-tick` job that enumerates due channels and
     * fans out to the `communication-channels-poll` queue.
     *
     * The registration is per-organization (one tick row per org/tenant pair)
     * so multi-tenant deploys schedule independently. Skipped when the
     * scheduler module isn't enabled — keeps the hub usable in scheduler-less
     * test harnesses; the profile page reports that automatic sync is off.
     */
    await ensureCommunicationChannelSchedules({ container, tenantId, organizationId })
    await registerCommunicationChannelsRetentionSchedule(container)
  },

  async onOrganizationCreated({ container, tenantId, organizationId }) {
    await ensureCommunicationChannelSchedules({ container, tenantId, organizationId })
  },
}

export default setup
