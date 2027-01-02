import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger, OM_LOG_LEVEL_ENV, resetLogLevelCache, resetServerLoggerCache } from '@open-mercato/shared/lib/logger'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { BOOTSTRAP_DEMO_OWNER } from '@open-mercato/shared/lib/auth/bootstrapDemoOwner'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { EventBus } from '@open-mercato/events/types'
import { LoginToken, PasswordReset, Role, Session, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant, Organization } from '@open-mercato/core/modules/directory/data/entities'
import { rebuildHierarchyForTenant } from '@open-mercato/core/modules/directory/lib/hierarchy'
import { ensureRoles, setupInitialTenant, syncDefaultRoleAcls, syncCustomRoleAcls, mergeDefaultRoleFeatures, OrgSlugExistsError, DerivedUserPasswordRequiredError } from './lib/setup-app'
import {
  computeRoleAclSyncFingerprint,
  formatRoleProvisioningWatermark,
  readStoredRoleAclSyncFingerprint,
  resolveRoleAclSyncStateStore,
  ROLE_ACL_SYNC_FINGERPRINT_VERSION,
  writeStoredRoleAclSyncFingerprint,
} from './lib/roleAclSyncFingerprint'
import { normalizeTenantId } from './lib/tenantAccess'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { computeEmailHash, emailHashLookupValues } from './lib/emailHash'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { decryptWithAesGcm, type AesGcmAadContext } from '@open-mercato/shared/lib/encryption/aes'
import { env } from 'process'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import crypto from 'node:crypto'
import { buildPasswordSchema, formatPasswordRequirements, getPasswordPolicy, isWithinPasswordByteLimit } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { ENTER_MAINTENANCE_FLAG, EXIT_MAINTENANCE_FLAG, runEncryptionMaintenance } from '@open-mercato/shared/lib/maintenance/cli'
import { getCliModules, type Module } from '@open-mercato/shared/modules/registry'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { lockUserRoleWriterAuthorizationState } from './lib/authorizationStateLocks'
import type { ConsentLogService } from './lib/consentLogService'
import { createInterface } from 'node:readline/promises'

async function resolveTenantScopedRole(em: any, name: string, normalizedTenantId: string | null) {
  const existing = await em.findOne(Role, { name, tenantId: normalizedTenantId })
  if (existing) return existing
  const role = em.create(Role, { name, tenantId: normalizedTenantId, createdAt: new Date() })
  await em.persist(role).flush()
  return role
}

const addUser: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'add-user',
  async run(rest) {
    const args: Record<string, string> = {}
    for (let i = 0; i < rest.length; i += 2) {
      const k = rest[i]?.replace(/^--/, '')
      const v = rest[i + 1]
      if (k) args[k] = v
    }
    const email = args.email
    const password = args.password
    const organizationId = String(args.organizationId ?? args.orgId ?? args.org)
    const rolesCsv = (args.roles ?? '').trim()
    if (!email || !password || !organizationId) {
      console.error('Usage: mercato auth add-user --email <email> --password <password> --organizationId <id> [--roles customer,employee]')
      return
    }
    if (!ensurePasswordPolicy(password)) return
    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any
    const org =
      (await findOneWithDecryption(
        em,
        Organization,
        { id: organizationId },
        { populate: ['tenant'] },
        { tenantId: null, organizationId },
      )) ?? null
    if (!org) throw new Error('Organization not found')
    const orgTenantId = org.tenant?.id ? String(org.tenant.id) : null
    const normalizedTenantId = normalizeTenantId(orgTenantId ?? null) ?? null
    const passwordHash = await getPasswordHasher().hash(password)
    let createdUserId: string | null = null
    await em.transactional(async (tem: EntityManager) => {
      const user = tem.create(User, {
        email,
        emailHash: computeEmailHash(email),
        passwordHash,
        isConfirmed: true,
        organizationId: org.id,
        tenantId: org.tenant.id,
        createdAt: new Date(),
      })
      await tem.persist(user).flush()
      const roles = rolesCsv
        ? await Promise.all(
            parseCommaSeparatedList(rolesCsv).map((name) => resolveTenantScopedRole(tem, name, normalizedTenantId)),
          )
        : []
      if (roles.length) {
        await lockUserRoleWriterAuthorizationState(tem, {
          userIds: [String(user.id)],
          roleIds: roles.map((role) => String(role.id)),
        })
        for (const role of roles) {
          tem.persist(tem.create(UserRole, { user, role, createdAt: new Date() }))
        }
        await tem.flush()
      }
      createdUserId = String(user.id)
    })
    console.log('User created with id', createdUserId)
  },
}

function parseArgs(rest: string[]) {
  return parseModuleCliOptions(rest)
}

function normalizeKeyInput(value: string): string {
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

const OLD_ENCRYPTION_KEY_ENV = 'TENANT_DATA_ENCRYPTION_OLD_KEY'

function hashSecret(value: string | null | undefined): string | null {
  if (!value) return null
  return crypto.createHash('sha256').update(normalizeKeyInput(value)).digest('hex').slice(0, 12)
}

function ensurePasswordPolicy(password: string): boolean {
  const policy = getPasswordPolicy()
  const result = buildPasswordSchema({ policy }).safeParse(password)
  if (result.success) return true
  const requirements = formatPasswordRequirements(policy, (_key, fallback) => fallback)
  const suffix = requirements ? `: ${requirements}` : ''
  console.error(`Password does not meet the requirements${suffix}.`)
  return false
}

async function withEncryptionDebugDisabled<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.TENANT_DATA_ENCRYPTION_DEBUG
  process.env.TENANT_DATA_ENCRYPTION_DEBUG = 'no'
  try {
    return await fn()
  } finally {
    if (previous === undefined) {
      delete process.env.TENANT_DATA_ENCRYPTION_DEBUG
    } else {
      process.env.TENANT_DATA_ENCRYPTION_DEBUG = previous
    }
  }
}

class DerivedKeyKmsService implements KmsService {
  private root: Buffer
  constructor(secret: string) {
    this.root = crypto.createHash('sha256').update(normalizeKeyInput(secret)).digest()
  }

  isHealthy(): boolean {
    return true
  }

  private deriveKey(tenantId: string): string {
    const iterations = 310_000
    const keyLength = 32
    const derived = crypto.pbkdf2Sync(this.root, tenantId, iterations, keyLength, 'sha512')
    return derived.toString('base64')
  }

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    if (!tenantId) return null
    return { tenantId, key: this.deriveKey(tenantId), fetchedAt: Date.now() }
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    return this.getTenantDek(tenantId)
  }
}

function fingerprintDek(dek: TenantDek | null): string | null {
  if (!dek?.key) return null
  return crypto.createHash('sha256').update(dek.key).digest('hex').slice(0, 12)
}

function isV2EnvelopeString(payload: string): boolean {
  const parts = payload.split(':')
  return parts.length === 5 && parts[4] === 'v2'
}

function decryptAuthEmailValue(
  payload: string,
  dek: TenantDek | null,
  aadContext: AesGcmAadContext,
): string | null {
  if (!dek?.key) return null
  if (!isV2EnvelopeString(payload)) {
    return decryptWithAesGcm(payload, dek.key)
  }
  const exact = decryptWithAesGcm(payload, dek.key, { aad: aadContext })
  if (exact !== null) return exact
  return aadContext.recordId ? decryptWithAesGcm(payload, dek.key, { aad: { ...aadContext, recordId: null } }) : null
}

const seedRoles: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'seed-roles',
  async run(rest) {
    const args: Record<string, string> = {}
    for (let i = 0; i < rest.length; i += 2) {
      const key = rest[i]?.replace(/^--/, '')
      if (!key) continue
      const value = rest[i + 1]
      if (value) args[key] = value
    }
    const tenantId = args.tenantId ?? args.tenant ?? args.tenant_id ?? null
    const { resolve } = await createRequestContainer()
    const em = resolve<EntityManager>('em')
    if (tenantId) {
      await ensureRoles(em, { tenantId })
      console.log('🛡️ Roles ensured for tenant', tenantId)
      return
    }
    const tenants = await em.find(Tenant, {})
    if (!tenants.length) {
      console.log('No tenants found; nothing to seed.')
      return
    }
    for (const tenant of tenants) {
      const id = tenant.id ? String(tenant.id) : null
      if (!id) continue
      await ensureRoles(em, { tenantId: id })
      console.log('🛡️ Roles ensured for tenant', id)
    }
  },
}

const rotateEncryptionKey: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'rotate-encryption-key',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = (args.tenantId as string) ?? (args.tenant as string) ?? (args.tenant_id as string) ?? null
    const organizationId = (args.organizationId as string) ?? (args.orgId as string) ?? (args.org as string) ?? null
    const rawOldKeyArgument = args['old-key'] ?? args.oldKey
    const oldKeyArgument = typeof rawOldKeyArgument === 'string' ? normalizeKeyInput(rawOldKeyArgument) || null : null
    if (rawOldKeyArgument !== undefined && !oldKeyArgument) {
      throw new Error(`[internal] --old-key requires a value. Use ${OLD_ENCRYPTION_KEY_ENV} instead.`)
    }
    const rawOldKeyEnvironment = process.env[OLD_ENCRYPTION_KEY_ENV]
    const oldKeyEnvironment = rawOldKeyEnvironment !== undefined ? normalizeKeyInput(rawOldKeyEnvironment) || null : null
    if (rawOldKeyEnvironment !== undefined && !oldKeyEnvironment) {
      throw new Error(`[internal] ${OLD_ENCRYPTION_KEY_ENV} is set but empty. Unset it or set it to the previous key.`)
    }
    if (oldKeyArgument && oldKeyEnvironment && oldKeyArgument !== oldKeyEnvironment) {
      throw new Error(`[internal] --old-key and ${OLD_ENCRYPTION_KEY_ENV} contain different values. Remove --old-key and retry.`)
    }
    if (oldKeyArgument && parseBooleanToken(String(args['allow-unsafe-old-key'])) !== true) {
      throw new Error(`[internal] --old-key is deprecated because process listings expose it. Use ${OLD_ENCRYPTION_KEY_ENV}; the compatibility bridge requires --allow-unsafe-old-key.`)
    }
    if (oldKeyArgument) {
      console.warn(
        `Passing key material through --old-key can expose it in shell history and process listings. Set ${OLD_ENCRYPTION_KEY_ENV} through your secret manager instead.`,
      )
    }
    const oldKey = oldKeyEnvironment || oldKeyArgument
    const dryRun = Boolean(args['dry-run'] || args.dry)
    const debug = Boolean(args.debug)
    const rotate = Boolean(oldKey)
    if (rotate && !tenantId) {
      console.warn(
        '⚠️  Rotating with one previous key across all tenants. A single previous key should normally target one tenant; consider --tenant.',
      )
    }
    if (!isTenantDataEncryptionEnabled()) {
      console.error('TENANT_DATA_ENCRYPTION is disabled; aborting.')
      return
    }
    const container = await createRequestContainer()
    const { resolve } = container
    const em = resolve<EntityManager>('em')
    const encryptionService = new TenantDataEncryptionService(em as any, { kms: createKmsService(), strictProvider: true })
    const oldKms = rotate && oldKey ? new DerivedKeyKmsService(oldKey) : null
    if (debug) {
      console.log('[rotate-encryption-key]', {
        hasOldKey: Boolean(oldKey),
        rotate,
        tenantId: tenantId ?? null,
        organizationId: organizationId ?? null,
      })
      console.log('[rotate-encryption-key] key fingerprints', {
        oldKey: hashSecret(oldKey),
        currentKey: hashSecret(process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY),
      })
    }
    if (!encryptionService.isEnabled()) {
      console.error('Encryption service is not enabled (KMS unhealthy or no DEK). Aborting.')
      return
    }
    const conn: any = (em as any).getConnection?.()
    if (!conn || typeof conn.execute !== 'function') {
      console.error('Unable to access raw connection; aborting.')
      return
    }
    await runEncryptionMaintenance(
      container,
      {
        operation: 'encryption.auth.rotate-encryption-key',
        dryRun,
        enterMaintenance: parseBooleanToken(String(args[ENTER_MAINTENANCE_FLAG] ?? '')) === true,
        exitMaintenance: parseBooleanToken(String(args[EXIT_MAINTENANCE_FLAG] ?? '')) === true,
      },
      async (maintenance) => {
      const meta = (em as any)?.getMetadata?.()?.get?.(User)
      const tableName = meta?.tableName || 'users'
      const schema = meta?.schema
      const qualifiedTable = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`
      const isEncryptedPayload = (value: unknown): boolean => {
        if (typeof value !== 'string') return false
        const parts = value.split(':')
        return (parts.length === 4 && parts[3] === 'v1') || (parts.length === 5 && parts[4] === 'v2')
      }
      const printedDek = new Set<string>()
      const oldDekCache = new Map<string, TenantDek | null>()
      const unrecoverableRows: Array<{ rowId: string; tenantId: string; organizationId: string }> = []
      const reportUnrecoverableRows = (): void => {
        if (!unrecoverableRows.length) return
        const maxListed = 20
        console.warn(
          `[internal] ${unrecoverableRows.length} auth user email(s) could not be rotated: their ciphertext opens under neither the previous nor the current tenant key. Those rows were left untouched. Retain the previous keys and re-run with the key that sealed them.`,
        )
        for (const row of unrecoverableRows.slice(0, maxListed)) {
          console.warn(`[internal] auth:user.email row=${row.rowId} tenant=${row.tenantId} org=${row.organizationId}`)
        }
        if (unrecoverableRows.length > maxListed) {
          console.warn(`[internal] ... and ${unrecoverableRows.length - maxListed} more`)
        }
        throw new Error(`[internal] ${unrecoverableRows.length} auth user email(s) could not be rotated. The command did not complete successfully; earlier successful updates remain applied.`)
      }
      const processScope = async (scopeTenantId: string, scopeOrganizationId: string): Promise<number> => {
        if (debug && !printedDek.has(scopeTenantId)) {
          printedDek.add(scopeTenantId)
          const [oldDek, newDek] = await Promise.all([
            oldKms?.getTenantDek(scopeTenantId) ?? Promise.resolve(null),
            encryptionService.getWriteDek(scopeTenantId),
          ])
          console.log('[rotate-encryption-key] dek fingerprints', {
            tenantId: scopeTenantId,
            oldKey: fingerprintDek(oldDek),
            currentKey: fingerprintDek(newDek),
          })
        }
        const rawRows = await conn.execute(
          `select id, email, email_hash from ${qualifiedTable} where tenant_id = ? and organization_id = ?`,
          [scopeTenantId, scopeOrganizationId],
        )
        const rows: Array<{ id: string; email: string | null; email_hash: string | null }> = Array.isArray(rawRows) ? rawRows : []
        const pending = rotate
          ? rows
          : rows.filter((row) => !isEncryptedPayload(row.email))
        if (!pending.length) return 0
        console.log(
          `Found ${pending.length} auth user records to process for org=${scopeOrganizationId}${dryRun ? ' (dry-run)' : ''}.`
        )
        if (dryRun) return 0
        let currentDek: TenantDek | null | undefined
        let updated = 0
        for (const row of pending) {
          const rawEmail = typeof row.email === 'string' ? row.email : String(row.email ?? '')
          if (!rawEmail) continue
          if (rotate && (!isEncryptedPayload(rawEmail) || !oldKms)) {
            continue
          }
          let plainEmail = rawEmail
          if (rotate && isEncryptedPayload(rawEmail) && oldKms) {
            if (debug) {
              console.log('[rotate-encryption-key] decrypting', {
                userId: row.id,
                tenantId: scopeTenantId,
                organizationId: scopeOrganizationId,
              })
            }
            let oldDek = oldDekCache.get(scopeTenantId) ?? null
            if (!oldDekCache.has(scopeTenantId)) {
              oldDek = await oldKms.getTenantDek(scopeTenantId)
              oldDekCache.set(scopeTenantId, oldDek)
            }
            const aadContext: AesGcmAadContext = {
              tenantId: scopeTenantId,
              entityId: 'auth:user',
              field: 'email',
              recordId: row.id,
            }
            const maybeEmail = decryptAuthEmailValue(rawEmail, oldDek, aadContext)
            if (typeof maybeEmail !== 'string' || isEncryptedPayload(maybeEmail)) {
              if (currentDek === undefined) currentDek = await encryptionService.getWriteDek(scopeTenantId)
              if (currentDek && decryptAuthEmailValue(rawEmail, currentDek, aadContext) !== null) continue
              unrecoverableRows.push({ rowId: row.id, tenantId: scopeTenantId, organizationId: scopeOrganizationId })
              continue
            }
            plainEmail = maybeEmail
          }
          if (!plainEmail) continue
          const encrypted = await encryptionService.encryptEntityPayload(
            'auth:user',
            { email: plainEmail },
            scopeTenantId,
            scopeOrganizationId,
            { recordId: row.id },
          )
          const nextEmail = encrypted.email as string | undefined
          if (nextEmail && nextEmail !== rawEmail) {
            const nextEmailHash = encrypted.emailHash ?? computeEmailHash(plainEmail)
            const result = await conn.execute(
              `UPDATE ${qualifiedTable} SET email = ?, email_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND tenant_id = ? AND organization_id = ? AND email IS NOT DISTINCT FROM ? AND email_hash IS NOT DISTINCT FROM ? RETURNING id`,
              [nextEmail, nextEmailHash, row.id, scopeTenantId, scopeOrganizationId, row.email, row.email_hash],
            )
            if (!Array.isArray(result) || result.length !== 1) {
              throw new Error('[internal] A row changed concurrently during auth encryption maintenance. The conflicting row was not overwritten; retry after stopping writers.')
            }
            updated += 1
          }
        }
        return updated
      }

      if (tenantId && organizationId) {
        await maintenance.assertLive()
        const updated = await processScope(String(tenantId), String(organizationId))
        reportUnrecoverableRows()
        if (!updated) {
          console.log('All auth user emails already encrypted for the selected scope.')
        } else {
          console.log(`Encrypted ${updated} auth user email(s).`)
        }
        return
      }

      const organizations = await em.find(Organization, {})
      if (!organizations.length) {
        console.log('No organizations found; nothing to encrypt.')
        return
      }
      let total = 0
      for (const org of organizations) {
        const scopeTenantId = org.tenant?.id ? String(org.tenant.id) : org.tenant.id ? String(org.tenant.id) : null
        const scopeOrganizationId = org.id ? String(org.id) : null
        if (!scopeTenantId || !scopeOrganizationId) continue
        await maintenance.assertLive()
        total += await processScope(scopeTenantId, scopeOrganizationId)
      }
      reportUnrecoverableRows()
      if (total > 0) {
        console.log(`Encrypted ${total} auth user email(s) across all organizations.`)
      } else {
        console.log('All auth user emails already encrypted across all organizations.')
      }
      },
    )
  },
}

// will be exported at the bottom with all commands

const addOrganization: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'add-org',
  async run(rest) {
    const args: Record<string, string> = {}
    for (let i = 0; i < rest.length; i += 2) {
      const k = rest[i]?.replace(/^--/, '')
      const v = rest[i + 1]
      if (k) args[k] = v
    }
    const name = args.name || args.orgName
    if (!name) {
      console.error('Usage: mercato auth add-org --name <organization name>')
      return
    }
    const { resolve } = await createRequestContainer()
    const em = resolve('em') as EntityManager
    const eventBus = resolve('eventBus') as EventBus
    const tenantId = crypto.randomUUID()
    if (isTenantDataEncryptionEnabled()) {
      const kms = createKmsService()
      if (kms.provisionNewScopeDek) {
        await new TenantDataEncryptionService(em, { kms }).provisionNewScopeDek(tenantId)
      }
    }
    const tenant = em.create(Tenant, { id: tenantId, name: `${name} Tenant` }, { partial: true })
    await em.persist(tenant).flush()
    await eventBus.emit('directory.tenant.created', {
      id: String(tenant.id), tenantId: null, organizationId: null,
    }, { persistent: true, tenantId: null, organizationId: null, rethrowHandlerErrors: true })
    const org = em.create(Organization, { name, tenant, logoPreserveAspectRatio: false }, { partial: true })
    await em.persist(org).flush()
    await rebuildHierarchyForTenant(em, String(tenant.id))
    await eventBus.emit('directory.organization.created', {
      id: String(org.id), tenantId: String(tenant.id), organizationId: String(org.id),
    }, { persistent: true, tenantId: String(tenant.id), organizationId: String(org.id), rethrowHandlerErrors: true })
    console.log('Organization created with id', org.id, 'in tenant', tenant.id)
  },
}

const SETUP_USAGE = 'Usage: mercato auth setup --orgName <name> --email <email> --password <password> [--orgSlug <slug>] [--roles superadmin,admin,employee] [--skip-password-policy] [--include-demo-users] [--with-examples] [--new-system-scope <entity-id>] [--json]'

const setupApp: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'setup',
  async run(rest) {
    const args = parseArgs(rest)
    const orgName = typeof args.orgName === 'string'
      ? args.orgName
      : typeof args.name === 'string'
        ? args.name
        : undefined
    const email = typeof args.email === 'string' ? args.email : undefined
    const password = typeof args.password === 'string' ? args.password : undefined
    const newSystemScope = args['new-system-scope']
    const orgSlugRaw = typeof args.orgSlug === 'string'
      ? args.orgSlug
      : typeof args.slug === 'string'
        ? args.slug
        : undefined
    const orgSlug = orgSlugRaw && orgSlugRaw.trim().length ? orgSlugRaw.trim() : undefined
    if (orgSlug !== undefined && !ORG_SLUG_PATTERN.test(orgSlug)) {
      process.stderr.write(`Invalid --orgSlug: must match ${ORG_SLUG_PATTERN.source} (lowercase, digits, dashes; 1-63 chars; cannot start or end with a dash)\n`)
      process.exitCode = 2
      return
    }
    const rolesCsv = typeof args.roles === 'string'
      ? args.roles.trim()
      : 'superadmin,admin,employee'
    const skipPasswordPolicyRaw =
      args['skip-password-policy'] ??
      args.skipPasswordPolicy ??
      args['allow-weak-password'] ??
      args.allowWeakPassword
    const requestedSkipPasswordPolicy = typeof skipPasswordPolicyRaw === 'boolean'
      ? skipPasswordPolicyRaw
      : parseBooleanToken(typeof skipPasswordPolicyRaw === 'string' ? skipPasswordPolicyRaw : null) ?? false
    const isProduction = (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
    const skipPasswordPolicy = requestedSkipPasswordPolicy && !isProduction
    const withExamplesRaw = args['with-examples'] ?? args.withExamples
    const withExamples = typeof withExamplesRaw === 'boolean'
      ? withExamplesRaw
      : parseBooleanToken(typeof withExamplesRaw === 'string' ? withExamplesRaw : null) ?? false
    const includeDemoUsersRaw = args['include-demo-users'] ?? args.includeDemoUsers
    const includeDemoUsers = typeof includeDemoUsersRaw === 'boolean'
      ? includeDemoUsersRaw
      : parseBooleanToken(typeof includeDemoUsersRaw === 'string' ? includeDemoUsersRaw : null) ?? false
    const jsonModeRaw = args.json
    const jsonMode = typeof jsonModeRaw === 'boolean'
      ? jsonModeRaw
      : parseBooleanToken(typeof jsonModeRaw === 'string' ? jsonModeRaw : null) ?? false
    if (!orgName || !email || !password || (newSystemScope !== undefined && typeof newSystemScope !== 'string')) {
      process.stderr.write(`${SETUP_USAGE}\n`)
      process.exitCode = 2
      return
    }
    if ((!skipPasswordPolicy || !isWithinPasswordByteLimit(password)) && !ensurePasswordPolicy(password)) {
      process.exitCode = 2
      return
    }
    if (skipPasswordPolicy && !jsonMode) {
      console.warn('⚠️  Password policy validation skipped for setup.')
    }
    let restoreConsole: (() => void) | null = null
    if (jsonMode) {
      // Force quiet mode so module bootstrap / lifecycle hooks cannot pollute
      // stdout. The JSON contract relies on a single line, so any console.log
      // from setupInitialTenant or seedExamples would otherwise break the
      // consumer's `jq` pipe. We additionally rebind console.log/info to a
      // no-op for the duration of the call because OM_CLI_QUIET is honored
      // unevenly across module setup hooks. Rebind AFTER early-return
      // validation so the missing-args and password-policy paths can't
      // leak the rebinding into a long-lived process (e.g. test runner).
      process.env.OM_CLI_QUIET = process.env.OM_CLI_QUIET ?? '1'
      const originalLog = console.log
      const originalInfo = console.info
      console.log = () => undefined
      console.info = () => undefined
      const originalLogLevel = process.env[OM_LOG_LEVEL_ENV]
      process.env[OM_LOG_LEVEL_ENV] = 'error'
      resetLogLevelCache()
      resetServerLoggerCache()
      restoreConsole = () => {
        console.log = originalLog
        console.info = originalInfo
        if (originalLogLevel === undefined) delete process.env[OM_LOG_LEVEL_ENV]
        else process.env[OM_LOG_LEVEL_ENV] = originalLogLevel
        resetLogLevelCache()
        resetServerLoggerCache()
      }
    }
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const roleNames = rolesCsv
      ? parseCommaSeparatedList(rolesCsv)
      : undefined

    try {
      const modules = getCliModules()
      const result = await setupInitialTenant(em, {
        container,
        orgName,
        orgSlug,
        roleNames,
        primaryUser: skipPasswordPolicy
          ? { email, hashedPassword: await getPasswordHasher().hash(password), confirm: true }
          : { email, password, confirm: true },
        [BOOTSTRAP_DEMO_OWNER]: Object.getOwnPropertyDescriptor(rest, BOOTSTRAP_DEMO_OWNER)?.value === true,
        // Derived admin/employee demo accounts only land when the operator
        // explicitly opts in via --include-demo-users. Default-deny prevents
        // production deployments from silently seeding well-known emails.
        includeDerivedUsers: includeDemoUsers,
        // When demo users are explicitly requested, the operator has consented
        // to having admin@/employee@ accounts created with autogenerated
        // passwords (surfaced in stdout) when no env override is provided.
        allowDemoDerivedPasswords: includeDemoUsers,
        // When the caller passes an explicit slug, treat it as a "fresh tenant"
        // signal — silent reuse of an existing user's tenant defeats the point
        // of slugging the new tenant for downstream tooling.
        failIfUserExists: orgSlug !== undefined,
        operatorSystemScopeProvisioning: { entityId: newSystemScope },
        modules,
      })

      if (withExamples) {
        const seedCtx = {
          em,
          tenantId: result.tenantId,
          organizationId: result.organizationId,
          container,
        }
        for (const mod of modules) {
          if (mod.setup?.seedExamples) {
            await mod.setup.seedExamples(seedCtx as any)
          }
        }
      }

      if (jsonMode) {
        const adminSnapshot = pickAdminSnapshot(result.users, email)
        const adminUserId = adminSnapshot && adminSnapshot.user.id != null
          ? String(adminSnapshot.user.id)
          : null
        const payload = {
          tenantId: result.tenantId,
          organizationId: result.organizationId,
          adminUserId,
          adminEmail: email,
          reusedExistingUser: result.reusedExistingUser,
        }
        if (restoreConsole) restoreConsole()
        process.stdout.write(`${JSON.stringify(payload)}\n`)
        return
      }

      if (result.reusedExistingUser) {
        console.log('⚠️  Existing initial user detected during setup.')
        console.log(`⚠️  Email: ${email}`)
        console.log('⚠️  Updated roles if missing and reused tenant/organization.')
      }

      if (env.NODE_ENV !== 'test') {
        for (const snapshot of result.users) {
          if (snapshot.created) {
            if (snapshot.generatedPassword) {
              console.log('⚠️  GENERATED password — copy now; it is not stored in plain text')
              console.log('🎉 Created user', snapshot.user.email, 'password:', snapshot.generatedPassword)
            } else {
              console.log('🎉 Created user', snapshot.user.email)
            }
          } else {
            console.log(`Updated user ${snapshot.user.email}`)
          }
        }
      }

      if (env.NODE_ENV !== 'test') console.log('✅ Setup complete:', { tenantId: result.tenantId, organizationId: result.organizationId })
    } catch (err) {
      if (restoreConsole) restoreConsole()
      if (err instanceof OrgSlugExistsError) {
        process.stderr.write(`${err.message}\n`)
        process.exitCode = 1
        return
      }
      if (err instanceof DerivedUserPasswordRequiredError) {
        process.stderr.write(
          `Setup aborted: ${err.message}. In production, set OM_INIT_ADMIN_PASSWORD and OM_INIT_EMPLOYEE_PASSWORD before passing --include-demo-users, or omit --include-demo-users to skip derived demo accounts entirely.\n`,
        )
        process.exitCode = 2
        return
      }
      if (err instanceof Error && err.message === 'USER_EXISTS') {
        process.stderr.write('Setup aborted: user already exists with the provided email.\n')
        process.exitCode = 1
        return
      }
      throw err
    } finally {
      if (restoreConsole) restoreConsole()
    }
  },
}

const ORG_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function pickAdminSnapshot(
  users: Array<{ user: { id: string; email: string }; roles: string[]; created: boolean }>,
  adminEmail: string,
): { user: { id: string; email: string } } | undefined {
  const normalizedEmail = adminEmail.toLowerCase()
  const exact = users.find(
    (snapshot) =>
      snapshot.created &&
      snapshot.roles.includes('superadmin') &&
      typeof snapshot.user.email === 'string' &&
      snapshot.user.email.toLowerCase() === normalizedEmail,
  )
  if (exact) return exact
  return users.find((snapshot) => snapshot.roles.includes('superadmin'))
}

const listOrganizations: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'list-orgs',
  async run() {
    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any
    const orgs = await findWithDecryption(
      em,
      Organization,
      {},
      { populate: ['tenant'] },
      { tenantId: null, organizationId: null },
    )

    if (orgs.length === 0) {
      console.log('No organizations found')
      return
    }

    console.log(`Found ${orgs.length} organization(s):`)
    console.log('')
    console.log('ID                                   | Name                    | Tenant ID                            | Created')
    console.log('-------------------------------------|-------------------------|-------------------------------------|-------------------')

    for (const org of orgs) {
      const created = org.createdAt ? new Date(org.createdAt).toLocaleDateString() : 'N/A'
      const id = org.id || 'N/A'
      const tenantId = org.tenant?.id || 'N/A'
      const name = (org.name || 'Unnamed').padEnd(23)
      console.log(`${id.padEnd(35)} | ${name} | ${tenantId.padEnd(35)} | ${created}`)
    }
  },
}

const listTenants: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'list-tenants',
  async run() {
    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any
    const tenants = await em.find(Tenant, {})

    if (tenants.length === 0) {
      console.log('No tenants found')
      return
    }

    console.log(`Found ${tenants.length} tenant(s):`)
    console.log('')
    console.log('ID                                   | Name                    | Created')
    console.log('-------------------------------------|-------------------------|-------------------')

    for (const tenant of tenants) {
      const created = tenant.createdAt ? new Date(tenant.createdAt).toLocaleDateString() : 'N/A'
      const id = tenant.id || 'N/A'
      const name = (tenant.name || 'Unnamed').padEnd(23)
      console.log(`${id.padEnd(35)} | ${name} | ${created}`)
    }
  },
}

const listUsers: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'list-users',
  async run(rest) {
    const args: Record<string, string> = {}
    for (let i = 0; i < rest.length; i += 2) {
      const k = rest[i]?.replace(/^--/, '')
      const v = rest[i + 1]
      if (k) args[k] = v
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any

    // Build query with optional filters
    const where: any = {}
    if (args.organizationId || args.orgId || args.org) {
      where.organizationId = args.organizationId || args.orgId || args.org
    }
    if (args.tenantId || args.tenant) {
      where.tenantId = args.tenantId || args.tenant
    }

    const users = await em.find(User, where)

    if (users.length === 0) {
      console.log('No users found')
      return
    }

    console.log(`Found ${users.length} user(s):`)
    console.log('')
    console.log('ID                                   | Email                   | Name                    | Organization ID      | Tenant ID            | Roles')
    console.log('-------------------------------------|-------------------------|-------------------------|---------------------|---------------------|-------------------')

    for (const user of users) {
      // Get user roles separately
      const userRoles = await findWithDecryption(
        em,
        UserRole,
        { user: user.id },
        { populate: ['role'] },
        { tenantId: user.tenantId ?? null, organizationId: user.organizationId ?? null },
      )
      const roles = userRoles.map((ur: any) => ur.role?.name).filter(Boolean).join(', ') || 'None'

      // Get organization and tenant names if IDs exist
      let orgName = 'N/A'
      let tenantName = 'N/A'

      if (user.organizationId) {
        const org = await em.findOne(Organization, { id: user.organizationId })
        orgName = org?.name ? `${org.name.substring(0, 19)}...` : `${user.organizationId.substring(0, 8)}...`
      }

      if (user.tenantId) {
        const tenant = await em.findOne(Tenant, { id: user.tenantId })
        tenantName = tenant?.name ? `${tenant.name.substring(0, 19)}...` : `${user.tenantId.substring(0, 8)}...`
      }

      const id = user.id || 'N/A'
      const email = (user.email || 'N/A').padEnd(23)
      const name = (user.name || 'Unnamed').padEnd(23)

      console.log(`${id.padEnd(35)} | ${email} | ${name} | ${orgName.padEnd(19)} | ${tenantName.padEnd(19)} | ${roles}`)
    }
  },
}

const setPassword: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'set-password',
  async run(rest) {
    const args: Record<string, string> = {}
    for (let i = 0; i < rest.length; i += 2) {
      const k = rest[i]?.replace(/^--/, '')
      const v = rest[i + 1]
      if (k) args[k] = v
    }

    const email = args.email
    const password = args.password

    if (!email || !password) {
      console.error('Usage: mercato auth set-password --email <email> --password <newPassword>')
      return
    }
    if (!ensurePasswordPolicy(password)) return

    const { resolve } = await createRequestContainer()
    const em = resolve<EntityManager>('em')
    const emailFilter = { $or: [{ email }, { emailHash: { $in: emailHashLookupValues(email) } }] }
    const user = await findOneWithDecryption<User>(
      em,
      User,
      { ...emailFilter, deletedAt: null },
      undefined,
      { tenantId: null, organizationId: null },
    )

    if (!user) {
      console.error(`User with email "${email}" not found`)
      return
    }

    const passwordHash = await getPasswordHasher().hash(password)
    const scope = { tenantId: user.tenantId ?? null, organizationId: user.organizationId ?? null }
    const updated = await em.transactional(async (transaction) => {
      const current = await findOneWithDecryption<User>(
        transaction,
        User,
        { ...emailFilter, id: user.id, ...scope, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      )
      if (!current) return false

      current.passwordHash = passwordHash
      await transaction.flush()
      await transaction.nativeDelete(PasswordReset, { user: current.id, usedAt: null })
      await transaction.nativeDelete(LoginToken, { user: current.id, usedAt: null })
      await transaction.nativeDelete(Session, { user: current.id })
      return true
    })
    if (!updated) {
      console.error(`User with email "${email}" not found`)
      return
    }

    console.log(`✅ Password updated successfully for user: ${email}`)
  },
}

/**
 * The portal half of the same sync.
 *
 * Staff roles pick up a module's newly declared features here; customer roles used
 * to pick theirs up only at tenant bootstrap, so a portal feature that shipped
 * after a tenant existed never reached that tenant's `Buyer`/`Viewer` roles and the
 * page stayed invisible to every real customer.
 *
 * `customer_accounts` owns those entities and is optional, so the merge only runs
 * where the deployment enabled it. Whether it did is a question for the module
 * registry, not for the module loader: every core module ships inside
 * `@open-mercato/core` whether or not `modules.ts` lists it, so the import always
 * resolves and an import-failure guard never fires. ORM metadata, by contrast, is
 * built from the enabled set — which is why guarding the import let a portal-less
 * deployment reach `em.findOne(CustomerRole)` and die there on `Metadata for
 * entity CustomerRole not found`, taking `mercato init` down with it.
 */
type CustomerRoleAclSync = {
  run: (
    em: EntityManager,
    tenantId: string,
  ) => Promise<{ updatedRoleSlugs: string[]; addedFeatures: string[] }>
  readProvisioningState: (em: EntityManager) => Promise<{ count: number; latestUpdatedAt: Date | null }>
}

const syncRoleAclsLogger = createLogger('auth').child({ component: 'sync-role-acls' })

export const DEFAULT_SYNC_ROLE_ACLS_CONCURRENCY = 8
export const MAX_SYNC_ROLE_ACLS_CONCURRENCY = 16

export type SyncRoleAclsCliArgs = {
  tenantArg: string | null
  includeSuperadminRole: boolean
  ifChanged: boolean
  concurrency: number
  invalidConcurrency: string | null
}

const SYNC_ROLE_ACLS_BOOLEAN_FLAGS = new Set(['no-superadmin', 'if-changed'])
const SYNC_ROLE_ACLS_VALUE_FLAGS = new Set(['tenant', 'tenantId', 'tenant_id', 'concurrency'])

export function parseSyncRoleAclsArgs(rest: readonly string[]): SyncRoleAclsCliArgs {
  let tenantArg: string | null = null
  let includeSuperadminRole = true
  let ifChanged = false
  let rawConcurrency: string | null = null

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (!token?.startsWith('--')) continue
    const eqIdx = token.indexOf('=')
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : null

    if (SYNC_ROLE_ACLS_BOOLEAN_FLAGS.has(key)) {
      if (key === 'no-superadmin') includeSuperadminRole = false
      if (key === 'if-changed') ifChanged = true
      continue
    }

    let value: string | null = inlineValue
    if (value === null && SYNC_ROLE_ACLS_VALUE_FLAGS.has(key)) {
      const next = rest[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        i += 1
      } else {
        value = ''
      }
    }

    if (key === 'tenant' || key === 'tenantId' || key === 'tenant_id') {
      tenantArg = value ?? ''
    } else if (key === 'concurrency') {
      rawConcurrency = value ?? ''
    }
  }

  let concurrency = DEFAULT_SYNC_ROLE_ACLS_CONCURRENCY
  let invalidConcurrency: string | null = null
  if (rawConcurrency !== null) {
    const trimmed = rawConcurrency.trim()
    if (!/^\d+$/.test(trimmed)) {
      invalidConcurrency = rawConcurrency
    } else {
      const parsed = Number.parseInt(trimmed, 10)
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        invalidConcurrency = rawConcurrency
      } else {
        concurrency = Math.min(MAX_SYNC_ROLE_ACLS_CONCURRENCY, Math.max(1, parsed))
      }
    }
  }

  if (tenantArg !== null && invalidConcurrency === null) {
    concurrency = 1
  }

  return {
    tenantArg,
    includeSuperadminRole,
    ifChanged,
    concurrency,
    invalidConcurrency,
  }
}

async function prepareCustomerRoleAclSync(
  modules: Module[],
): Promise<CustomerRoleAclSync | null> {
  if (!isModuleEnabled('customer_accounts', modules)) return null
  // Imported lazily so a portal-less deployment never loads the module's entities.
  const {
    ensureDefaultCustomerRoleAcls,
    collectDefaultCustomerRoleFeatures,
    readCustomerRoleProvisioningState,
  } = await import('@open-mercato/core/modules/customer_accounts/lib/customerRoleAcls')
  const precomputedFeaturesByRole = collectDefaultCustomerRoleFeatures(modules)
  return {
    run: (em, tenantId) => ensureDefaultCustomerRoleAcls(em, tenantId, modules, { precomputedFeaturesByRole }),
    readProvisioningState: readCustomerRoleProvisioningState,
  }
}

/**
 * Captures how many staff and portal roles exist and when one last changed. A
 * role created after the last full sync (`auth add-org` + `auth seed-roles`, the
 * roles UI, a new organization's portal roles) changes the watermark, so the next
 * `--if-changed` run syncs instead of skipping it.
 */
async function readRoleProvisioningWatermark(
  em: EntityManager,
  customerRoleSync: CustomerRoleAclSync | null,
): Promise<string> {
  const roleCount = await em.count(Role, {})
  const latestRole = await em.findOne(
    Role,
    { updatedAt: { $ne: null } },
    { orderBy: { updatedAt: 'desc' }, fields: ['id', 'updatedAt'] },
  )
  const parts = [formatRoleProvisioningWatermark('staff', roleCount, latestRole?.updatedAt ?? null)]
  if (customerRoleSync) {
    const portal = await customerRoleSync.readProvisioningState(em)
    parts.push(formatRoleProvisioningWatermark('portal', portal.count, portal.latestUpdatedAt))
  }
  return parts.join('|')
}

type TenantCacheInvalidator = { invalidateTenantCache?: (tenantId: string) => Promise<void> }
type TagDeletingCache = { deleteByTags?: (tags: string[]) => Promise<unknown> }

function resolveOptional<T>(resolve: (name: string) => unknown, name: string): T | null {
  try {
    return (resolve(name) as T | undefined) ?? null
  } catch {
    return null
  }
}

async function runCacheInvalidation(tenantId: string, label: string, step: () => Promise<unknown>): Promise<boolean> {
  try {
    await step()
    return true
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'auth',
      code: 'auth.sync_role_acls_cache_invalidation_failed',
      attributes: { tenantId, cache: label },
    })
    console.warn(
      `⚠️  Role ACLs synced for tenant ${tenantId}, but the ${label} cache could not be invalidated; ` +
        'run `mercato configs cache purge --all` or wait for the cache TTL.',
      err,
    )
    return false
  }
}

/**
 * The sync writes `role_acls` (and portal role ACLs) directly, outside the ACL
 * commands, so it has to drop the cached grants itself — the same invalidation
 * `auth.acl.updateRole` runs. Without it the running app keeps serving the old
 * feature set until the RBAC entry expires.
 *
 * Each cache is invalidated independently. Full runs retry invalidation even
 * when no rows changed, since an earlier run may have committed the ACL writes.
 */
async function invalidateSyncedRoleAclCaches(
  resolve: (name: string) => unknown,
  tenantId: string,
  portalEnabled: boolean,
): Promise<boolean> {
  const results: boolean[] = []
  const rbacService = resolveOptional<TenantCacheInvalidator>(resolve, 'rbacService')
  if (typeof rbacService?.invalidateTenantCache === 'function') {
    results.push(await runCacheInvalidation(tenantId, 'RBAC', () => rbacService.invalidateTenantCache!(tenantId)))
  }
  // Sidebar nav caches are tagged by tenant RBAC, as in auth.acl.updateRole.
  const cache = resolveOptional<TagDeletingCache>(resolve, 'cache')
  if (typeof cache?.deleteByTags === 'function') {
    results.push(await runCacheInvalidation(tenantId, 'navigation', () => cache.deleteByTags!([`rbac:tenant:${tenantId}`])))
  }
  if (portalEnabled) {
    const customerRbacService = resolveOptional<TenantCacheInvalidator>(resolve, 'customerRbacService')
    if (typeof customerRbacService?.invalidateTenantCache === 'function') {
      results.push(await runCacheInvalidation(tenantId, 'portal RBAC', () => customerRbacService.invalidateTenantCache!(tenantId)))
    }
  }
  return results.every(Boolean)
}

const syncRoleAcls: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'sync-role-acls',
  async run(rest) {
    const {
      tenantArg,
      includeSuperadminRole,
      ifChanged,
      concurrency,
      invalidConcurrency,
    } = parseSyncRoleAclsArgs(rest)

    if (invalidConcurrency !== null) {
      console.error(`❌ Invalid --concurrency value: ${invalidConcurrency} (expected a positive integer)`)
      process.exitCode = 1
      return
    }

    const normalizedTenantId = tenantArg === null ? null : normalizeTenantId(tenantArg) ?? null
    if (tenantArg !== null && !normalizedTenantId) {
      console.error(`❌ Invalid --tenant value: ${tenantArg}`)
      process.exitCode = 1
      return
    }

    const modules = getCliModules()
    if (!modules.length) {
      console.error('❌ No CLI modules registered. Run `yarn generate` first.')
      return
    }

    const container = await createRequestContainer()
    const { resolve } = container
    const em = resolve<EntityManager>('em')
    const stateStore = resolveRoleAclSyncStateStore(container)
    const fingerprint = computeRoleAclSyncFingerprint(modules, { includeSuperadminRole })
    const customerRoleSync = await prepareCustomerRoleAclSync(modules)

    let provisioningWatermark: string | null = null
    if (normalizedTenantId === null && stateStore) {
      try {
        provisioningWatermark = await readRoleProvisioningWatermark(em, customerRoleSync)
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'auth',
          code: 'auth.sync_role_acls_provisioning_watermark_failed',
        })
        console.warn('⚠️  Could not read the role provisioning watermark; running full sync.', error)
      }
    }

    if (ifChanged && provisioningWatermark !== null && stateStore) {
      try {
        const stored = await readStoredRoleAclSyncFingerprint(stateStore)
        if (
          stored &&
          stored.fingerprint === fingerprint &&
          stored.includeSuperadminRole === includeSuperadminRole &&
          stored.provisioningWatermark === provisioningWatermark
        ) {
          syncRoleAclsLogger.info('Skipped role ACL sync; module defaults and roles unchanged', {
            fingerprint: fingerprint.slice(0, 12),
            includeSuperadminRole,
            syncedAt: stored.syncedAt,
          })
          console.log(
            `✅ Role ACLs already up to date for current module defaults (${fingerprint.slice(0, 12)}); skipping.`,
          )
          return
        }
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'auth',
          code: 'auth.sync_role_acls_fingerprint_read_failed',
        })
        console.warn('⚠️  Could not read stored role ACL sync fingerprint; running full sync.', error)
      }
    }

    const targetTenantIds: string[] = []
    if (normalizedTenantId !== null) {
      const tenant = await em.findOne(Tenant, { id: normalizedTenantId })
      if (!tenant) {
        console.error(`❌ Tenant not found: ${normalizedTenantId}`)
        return
      }
      targetTenantIds.push(normalizedTenantId)
    } else {
      const tenants = await em.find(Tenant, {})
      if (!tenants.length) {
        console.log('No tenants found; nothing to sync.')
        return
      }
      for (const tenant of tenants) {
        const id = tenant.id ? String(tenant.id) : null
        if (id) targetTenantIds.push(id)
      }
    }

    const mergedStaffFeatures = mergeDefaultRoleFeatures(modules)
    const portalEnabled = customerRoleSync !== null
    const effectiveConcurrency = Math.max(1, Math.min(concurrency, targetTenantIds.length))
    const failedTenants: Array<{ tenantId: string; message: string }> = []
    let cacheInvalidationFailed = false
    let updatedTenants = 0
    let cursor = 0

    const syncSingleTenant = async (tenantId: string): Promise<void> => {
      // Fork per tenant so concurrent workers have isolated transactions and identity maps stay bounded.
      const tenantEm = typeof em.fork === 'function' ? em.fork() : em
      try {
        const staffChanged = await syncDefaultRoleAcls(tenantEm, tenantId, modules, {
          includeSuperadminRole,
          precomputedFeatures: mergedStaffFeatures,
          includeCustomRoles: false,
        })
        const customChanged = await syncCustomRoleAcls(tenantEm, tenantId, modules, {
          precomputedFeatures: mergedStaffFeatures,
        })
        const portal = customerRoleSync ? await customerRoleSync.run(tenantEm, tenantId) : null
        const portalChanged = Boolean(portal && portal.updatedRoleSlugs.length > 0)
        if (staffChanged || customChanged || portalChanged) {
          updatedTenants += 1
        }
        if (!(await invalidateSyncedRoleAclCaches(resolve, tenantId, portalEnabled))) {
          cacheInvalidationFailed = true
        }
        console.log(`✅ Synced role ACLs for tenant ${tenantId}`)
        if (portal && portal.addedFeatures.length) {
          console.log(
            `   ↳ portal roles ${portal.updatedRoleSlugs.join(', ')} gained ${portal.addedFeatures.join(', ')}`,
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failedTenants.push({ tenantId, message })
        console.error(`❌ Failed to sync role ACLs for tenant ${tenantId}: ${message}`)
        getTelemetryRuntime()?.reportError(error, {
          module: 'auth',
          code: 'auth.sync_role_acls_tenant_failed',
          attributes: { tenantId },
        })
        if (typeof tenantEm.clear === 'function') {
          tenantEm.clear()
        }
        await invalidateSyncedRoleAclCaches(resolve, tenantId, portalEnabled)
      }
    }

    const workers = Array.from({ length: effectiveConcurrency }, async () => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= targetTenantIds.length) return
        await syncSingleTenant(targetTenantIds[index])
      }
    })
    await Promise.all(workers)

    syncRoleAclsLogger.info('Completed role ACL sync', {
      tenants: targetTenantIds.length,
      updated: updatedTenants,
      failed: failedTenants.length,
      concurrency: effectiveConcurrency,
      includeSuperadminRole,
      ifChanged,
    })

    if (failedTenants.length) {
      console.error(`❌ Role ACL sync failed for ${failedTenants.length} of ${targetTenantIds.length} tenant(s):`)
      for (const failure of failedTenants) {
        console.error(`   ↳ ${failure.tenantId}: ${failure.message}`)
      }
      process.exitCode = 1
      return
    }

    if (!cacheInvalidationFailed && normalizedTenantId === null && stateStore && provisioningWatermark !== null && targetTenantIds.length > 0) {
      try {
        await writeStoredRoleAclSyncFingerprint(stateStore, {
          version: ROLE_ACL_SYNC_FINGERPRINT_VERSION,
          fingerprint,
          includeSuperadminRole,
          syncedAt: new Date().toISOString(),
          tenantCount: targetTenantIds.length,
          provisioningWatermark,
        })
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'auth',
          code: 'auth.sync_role_acls_fingerprint_persist_failed',
          attributes: { tenantCount: targetTenantIds.length },
        })
        console.warn(
          '⚠️  Role ACLs synced, but the sync fingerprint could not be persisted; the next --if-changed run will re-sync.',
          error,
        )
      }
    }
  },
}

const ERASE_CONSENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type EraseConsentSubjectCliArgs = {
  userId: string
  tenantId: string | null
  yes: boolean
}

export function parseEraseConsentSubjectArgs(rest: string[]): EraseConsentSubjectCliArgs {
  let userId = ''
  let tenantId: string | null = null
  let tenantProvided = false
  let yes = false

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--user-id') {
      userId = (rest[i + 1] ?? '').trim()
      i += 1
    } else if (arg.startsWith('--user-id=')) {
      userId = arg.slice('--user-id='.length).trim()
    } else if (arg === '--tenant-id') {
      const val = (rest[i + 1] ?? '').trim()
      tenantProvided = true
      tenantId = val.toLowerCase() === 'null' ? null : val
      i += 1
    } else if (arg.startsWith('--tenant-id=')) {
      const val = arg.slice('--tenant-id='.length).trim()
      tenantProvided = true
      tenantId = val.toLowerCase() === 'null' ? null : val
    } else if (arg === '--yes' || arg === '-y') {
      yes = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (!userId || !ERASE_CONSENT_UUID_RE.test(userId)) {
    throw new Error('Missing or invalid --user-id <uuid>.')
  }
  if (!tenantProvided) {
    throw new Error('Missing required --tenant-id <uuid|null>.')
  }
  if (tenantId !== null && !ERASE_CONSENT_UUID_RE.test(tenantId)) {
    throw new Error(`Invalid --tenant-id "${tenantId}". Expected a UUID or "null".`)
  }

  return { userId, tenantId, yes }
}

export async function runEraseConsentSubjectCommand(
  args: EraseConsentSubjectCliArgs,
  deps: {
    consentLogService: ConsentLogService
    confirm?: (prompt: string) => Promise<boolean>
    log?: (message: string) => void
  },
): Promise<{ eventsAnonymized: number; projectionsDeleted: number; subjectDeleted: boolean }> {
  const log = deps.log ?? ((msg: string) => console.log(msg))

  if (!args.yes) {
    if (!deps.confirm) {
      throw new Error('Refusing to erase consent subject without confirmation. Pass --yes in non-interactive shells.')
    }
    const confirmed = await deps.confirm(
      `Permanently erase consent subject ${args.userId} (tenant=${args.tenantId ?? 'null'})? This destroys the subject salt and cannot be undone. [y/N] `,
    )
    if (!confirmed) {
      throw new Error('Aborted by operator.')
    }
  }

  const result = await deps.consentLogService.eraseConsentSubject({
    userId: args.userId,
    tenantId: args.tenantId,
  })
  if (!result.found) {
    throw new Error(`Consent subject not found for user=${args.userId} tenant=${args.tenantId ?? 'null'}.`)
  }

  log(
    `Erased consent subject ${args.userId} (tenant=${args.tenantId ?? 'null'}): ` +
      `eventsAnonymized=${result.eventsAnonymized}, projectionsDeleted=${result.projectionsDeleted}, subjectDeleted=${result.subjectDeleted}`,
  )
  return {
    eventsAnonymized: result.eventsAnonymized,
    projectionsDeleted: result.projectionsDeleted,
    subjectDeleted: result.subjectDeleted,
  }
}

const eraseConsentSubject: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'erase-consent-subject',
  async run(rest) {
    const args = parseEraseConsentSubjectArgs(rest)
    const container = await createRequestContainer()
    const consentLogService = container.resolve<ConsentLogService>('consentLogService')
    const confirm = process.stdin.isTTY
      ? async (prompt: string) => {
          const rl = createInterface({ input: process.stdin, output: process.stdout })
          try {
            const answer = await rl.question(prompt)
            return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes'
          } finally {
            rl.close()
          }
        }
      : undefined
    await runEraseConsentSubjectCommand(args, { consentLogService, confirm })
  },
}

// Export the full CLI list
export default [addUser, seedRoles, syncRoleAcls, rotateEncryptionKey, addOrganization, setupApp, listOrganizations, listTenants, listUsers, setPassword, eraseConsentSubject]
