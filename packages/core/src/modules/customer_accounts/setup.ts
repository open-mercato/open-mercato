import { LockMode } from '@mikro-orm/core'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { hash } from 'bcryptjs'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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
const DOMAIN_VERIFICATION_SCHEDULE_ID = '5e9ef5fc-1f4d-5b3d-8b58-8e1a5a4d1001'
const DOMAIN_TLS_RETRY_SCHEDULE_ID = '5e9ef5fc-1f4d-5b3d-8b58-8e1a5a4d1002'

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
    // (or running it for additional tenants) just upserts the same two rows.
    try {
      await registerDomainSchedules(
        container as { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown },
      )
    } catch {
      // Scheduler may not be installed in this deployment; ignore.
    }
  },

  async seedExamples({ em, tenantId, organizationId }) {
<<<<<<< HEAD
    const BCRYPT_COST = 10

=======
    const scope = { tenantId, organizationId }
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))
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

<<<<<<< HEAD
      const passwordHash = await hash(password, BCRYPT_COST)
      const user = em.create(CustomerUser, {
        email: entry.email,
        emailHash: hashForLookup(entry.email),
        passwordHash,
        displayName: entry.displayName,
        tenantId,
        organizationId,
        isActive: true,
        failedLoginAttempts: 0,
        emailVerifiedAt: new Date(),
        createdAt: new Date(),
      } as any)
      em.persist(user)
=======
        const passwordHash = await getPasswordHasher().hash(password)
        const role = await findOneWithDecryption(tx, CustomerRole, {
          ...scope,
          slug: { $in: [entry.roleSlug, organizationCustomerRoleSlug(entry.roleSlug, organizationId)] },
          deletedAt: null,
        }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))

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
