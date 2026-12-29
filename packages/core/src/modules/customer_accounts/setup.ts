import { LockMode } from '@mikro-orm/core'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { EXAMPLE_PORTAL_ACCOUNTS, resolveExamplePortalSeedPassword } from '@open-mercato/core/modules/customer_accounts/lib/exampleAccounts'
import {
  CustomerRole,
  CustomerUser,
  CustomerUserRole,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { syncDefaultCustomerRoleAcls } from './lib/customerRoleAclSync'
import { DEFAULT_CUSTOMER_ROLE_FEATURES, provisionDefaultCustomerRoles } from './lib/defaultCustomerRoles'
import { organizationCustomerRoleSlug } from './lib/customerRoleSlugs'
import {
  CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE,
  CUSTOMER_ACCOUNTS_DELETION_CLEANUP_SCHEDULE_KEY,
} from './lib/deletionCleanup'
import { registerCustomerAccountsRetentionSchedules } from './lib/retention'
import { stableScheduleUuid, type RetentionScheduleContainer } from '@open-mercato/shared/lib/retention/schedule'

export { DEFAULT_CUSTOMER_ROLE_SLUGS } from './lib/customerRoleSlugs'

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    description?: string
    scopeType: 'system'
    scheduleType: 'interval'
    scheduleValue: string
    timezone?: string
    targetType: 'queue'
    targetQueue: string
    targetPayload?: Record<string, unknown>
    sourceType: 'module'
    sourceModule: string
    isEnabled?: boolean
  }) => Promise<void>
}

// Stable, deterministic UUIDs for the two domain-routing system schedules so
// re-running setup re-upserts the same rows instead of creating duplicates.
const logger = createLogger('customer_accounts').child({ component: 'setup' })
const DOMAIN_VERIFICATION_SCHEDULE_ID = '5e9ef5fc-1f4d-5b3d-8b58-8e1a5a4d1001'
const DOMAIN_TLS_RETRY_SCHEDULE_ID = '5e9ef5fc-1f4d-5b3d-8b58-8e1a5a4d1002'
const DELETION_CLEANUP_SCHEDULE_ID = stableScheduleUuid(CUSTOMER_ACCOUNTS_DELETION_CLEANUP_SCHEDULE_KEY)

function intervalSecondsFromEnv(envName: string, fallbackSeconds: number): string {
  const parsed = Number.parseInt(process.env[envName] ?? '', 10)
  const seconds = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackSeconds
  return `${seconds}s`
}

async function registerDomainSchedules(
  container: { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown },
): Promise<void> {
  if (typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) {
    return
  }
  const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike

  await schedulerService.register({
    id: DOMAIN_VERIFICATION_SCHEDULE_ID,
    name: 'Custom domain — DNS auto-verification',
    description:
      'Re-runs DNS verification for custom-domain mappings stuck in pending or dns_failed, and triggers TLS health checks on success.',
    scopeType: 'system',
    scheduleType: 'interval',
    scheduleValue: intervalSecondsFromEnv('DOMAIN_AUTO_VERIFY_INTERVAL_SECONDS', 300),
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: 'domain-verification',
    sourceType: 'module',
    sourceModule: 'customer_accounts',
    isEnabled: true,
  })

  await schedulerService.register({
    id: DOMAIN_TLS_RETRY_SCHEDULE_ID,
    name: 'Custom domain — TLS retry',
    description:
      'Retries TLS certificate provisioning for verified or tls_failed custom-domain mappings, with batch cap and adaptive backoff on Let\'s Encrypt rate limits.',
    scopeType: 'system',
    scheduleType: 'interval',
    scheduleValue: intervalSecondsFromEnv('DOMAIN_TLS_RETRY_INTERVAL_SECONDS', 1800),
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: 'domain-tls-retry',
    sourceType: 'module',
    sourceModule: 'customer_accounts',
    isEnabled: true,
  })
}

async function registerDeletionCleanupSchedule(
  container: { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown },
): Promise<void> {
  if (typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) {
    return
  }
  const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike

  await schedulerService.register({
    id: DELETION_CLEANUP_SCHEDULE_ID,
    name: 'Customer portal — pending deletion cleanup reconciliation',
    description:
      'Retries persistent customer_accounts.user.deleted event dispatch for soft-deleted portal users whose initial enqueue failed.',
    scopeType: 'system',
    scheduleType: 'interval',
    scheduleValue: intervalSecondsFromEnv('CUSTOMER_DELETION_CLEANUP_INTERVAL_SECONDS', 60),
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE,
    targetPayload: {},
    sourceType: 'module',
    sourceModule: 'customer_accounts',
    isEnabled: true,
  })
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['customer_accounts.*'],
    admin: ['customer_accounts.*'],
  },
  // Keep the portal feature catalog declarative so the shared feature policy
  // can project portal.* into concrete capabilities without importing core.
  defaultCustomerRoleFeatures: DEFAULT_CUSTOMER_ROLE_FEATURES,

  async onTenantCreated({ em, tenantId, organizationId }) {
    await provisionDefaultCustomerRoles(em, { tenantId, organizationId }, true)
  },

  async onOrganizationCreated({ em, tenantId, organizationId }) {
    await provisionDefaultCustomerRoles(em, { tenantId, organizationId })
  },

  async seedDefaults({ em, tenantId, organizationId, container }) {
    await provisionDefaultCustomerRoles(em, { tenantId, organizationId }, true)
    const modules = tryGetModules()
    if (modules) await syncDefaultCustomerRoleAcls(em, tenantId, modules, organizationId)

    // System-scoped schedules: register is idempotent, so re-running setup
    // (or running it for additional tenants) just upserts the same rows.
    try {
      await registerDomainSchedules(
        container as { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown },
      )
    } catch {
      // Scheduler may not be installed in this deployment; ignore.
    }

    try {
      await registerDeletionCleanupSchedule(
        container as { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown },
      )
    } catch (error) {
      logger.warn('Failed to register customer deletion cleanup reconciliation schedule', {
        tenantId,
        organizationId,
        err: error,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'customer_accounts',
        code: 'customer_accounts.deletion_cleanup_schedule.register_failed',
      })
    }

    try {
      await registerCustomerAccountsRetentionSchedules(
        container as RetentionScheduleContainer | null | undefined,
      )
    } catch {
      // Scheduler may not be installed in this deployment; ignore.
    }
  },

  async seedExamples({ em, tenantId, organizationId }) {
    const scope = { tenantId, organizationId }
    for (const entry of EXAMPLE_PORTAL_ACCOUNTS) {
      const password = resolveExamplePortalSeedPassword(entry)
      if (password === undefined) return

      await em.transactional(async (tx) => {
        const existing = await findOneWithDecryption(tx, CustomerUser, {
          emailHash: { $in: lookupHashCandidates(entry.email) },
          tenantId,
          deletedAt: null,
        })
        if (existing) return

        const passwordHash = await getPasswordHasher().hash(password)
        const role = await findOneWithDecryption(tx, CustomerRole, {
          ...scope,
          slug: { $in: [entry.roleSlug, organizationCustomerRoleSlug(entry.roleSlug, organizationId)] },
          deletedAt: null,
        }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)

        const user = tx.create(CustomerUser, {
          ...scope,
          email: entry.email,
          emailHash: hashForLookup(entry.email),
          passwordHash,
          displayName: entry.displayName,
          isActive: true,
          failedLoginAttempts: 0,
          emailVerifiedAt: new Date(),
          createdAt: new Date(),
        })
        tx.persist(user)

        if (role) {
          const userRole = tx.create(CustomerUserRole, {
            user,
            role,
            createdAt: new Date(),
          })
          tx.persist(userRole)
        }
        await tx.flush()
      })
    }
  },
}

export default setup
