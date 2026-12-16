<<<<<<< HEAD
import { hash } from 'bcryptjs'
import { randomBytes } from 'node:crypto'
=======
import { runDatabaseTenantSetup } from '@open-mercato/shared/lib/db/setup'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { BOOTSTRAP_DEMO_OWNER } from '@open-mercato/shared/lib/auth/bootstrapDemoOwner'
import { randomBytes, randomUUID } from 'node:crypto'
>>>>>>> ad518654ad (fix(security): resolve open security advisories, Dependabot, and CodeQL alerts (#12769))
import type { EntityManager } from '@mikro-orm/postgresql'
import { Role, RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant, Organization } from '@open-mercato/core/modules/directory/data/entities'
import { rebuildHierarchyForTenant } from '@open-mercato/core/modules/directory/lib/hierarchy'
import { normalizeTenantId } from './tenantAccess'
import { computeEmailHash, emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { getDefaultEncryptionMaps, type Module } from '@open-mercato/shared/modules/registry'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { isEncryptionDebugEnabled, isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { upsertCanonicalEncryptionMap } from '@open-mercato/core/modules/entities/lib/encryption-maps'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  lockRoleAclWriterAuthorizationState,
  lockUserRoleWriterAuthorizationState,
} from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
<<<<<<< HEAD
import { isWithinPasswordByteLimit } from '@open-mercato/shared/lib/auth/passwordPolicy'
=======
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildPasswordSchema, getPasswordPolicy, isWithinPasswordByteLimit } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import type { TenantSetupScope } from '@open-mercato/shared/modules/setup'
>>>>>>> ad518654ad (fix(security): resolve open security advisories, Dependabot, and CodeQL alerts (#12769))

const logger = createLogger('auth').child({ component: 'setup' })

const DEFAULT_ROLE_NAMES = ['employee', 'admin', 'superadmin'] as const
const DEMO_SUPERADMIN_EMAIL = 'superadmin@acme.com'
const DEFAULT_DERIVED_EMAIL_DOMAIN = DEMO_SUPERADMIN_EMAIL.split('@')[1] ?? 'acme.com'

export type EnsureRolesOptions = {
  roleNames?: string[]
  tenantId?: string
}

async function ensureRolesInContext(
  em: EntityManager,
  roleNames: string[],
  tenantId: string,
) {
  for (const name of roleNames) {
    const existing = await findOneWithDecryption(em, Role, { name, tenantId }, {}, { tenantId, organizationId: null })
    if (existing) continue
    em.persist(em.create(Role, { name, tenantId, minActiveHolders: name === 'admin' ? 1 : 0, createdAt: new Date() }))
  }
}

export async function ensureRoles(em: EntityManager, options: EnsureRolesOptions = {}) {
  const roleNames = options.roleNames ?? [...DEFAULT_ROLE_NAMES]
  const tenantId = normalizeTenantId(options.tenantId ?? null)
  if (!tenantId) {
    throw new Error('ensureRoles requires a tenantId — global roles are not supported')
  }
  await em.transactional(async (tem) => {
    await ensureRolesInContext(tem, roleNames, tenantId)
    await tem.flush()
  })
}

async function findRoleByName(
  em: EntityManager,
  name: string,
  tenantId: string | null,
): Promise<Role | null> {
  const normalizedTenant = normalizeTenantId(tenantId ?? null) ?? null
  return findOneWithDecryption(em, Role, { name, tenantId: normalizedTenant }, {}, { tenantId: normalizedTenant, organizationId: null })
}

async function findRoleByNameOrFail(
  em: EntityManager,
  name: string,
  tenantId: string | null,
): Promise<Role> {
  const role = await findRoleByName(em, name, tenantId)
  if (!role) throw new Error(`ROLE_NOT_FOUND:${name}`)
  return role
}

type PrimaryUserInput = {
  email: string
  password?: string
  hashedPassword?: string | null
  firstName?: string | null
  lastName?: string | null
  displayName?: string | null
  confirm?: boolean
}

const DERIVED_EMAIL_ENV = {
  admin: 'OM_INIT_ADMIN_EMAIL',
  employee: 'OM_INIT_EMPLOYEE_EMAIL',
} as const

export type DemoUserRole = 'superadmin' | 'admin' | 'employee'
export type DemoUserEmail = { role: DemoUserRole; email: string }

type SetupUserSeed = {
  email: string
  roles: string[]
  name?: string | null
  passwordHash?: string | null
  generatedPassword?: string | null
  isDemo?: boolean
}

/**
 * Returns the bootstrap demo addresses, including configured admin and employee
 * overrides used by derived-user seeding.
 *
 * Pure function — no side effects, safe to unit-test in isolation.
 *
 * @internal Exported for tests; not part of the public auth API.
 */
export function resolveDemoUserEmails(): DemoUserEmail[] {
  const adminEmail = readEnvValue(DERIVED_EMAIL_ENV.admin) ?? `admin@${DEFAULT_DERIVED_EMAIL_DOMAIN}`
  const employeeEmail = readEnvValue(DERIVED_EMAIL_ENV.employee) ?? `employee@${DEFAULT_DERIVED_EMAIL_DOMAIN}`
  return [
    { role: 'superadmin', email: DEMO_SUPERADMIN_EMAIL },
    { role: 'admin', email: adminEmail },
    { role: 'employee', email: employeeEmail },
  ]
}

export type SetupInitialTenantOptions = {
  [BOOTSTRAP_DEMO_OWNER]?: boolean
  orgName: string
  primaryUser: PrimaryUserInput
  roleNames?: string[]
  includeDerivedUsers?: boolean
  failIfUserExists?: boolean
  primaryUserRoles?: string[]
  includeSuperadminRole?: boolean
  /** Optional list of enabled modules. When provided, module setup hooks are called. */
  modules?: Module[]
  /**
   * Optional global slug to persist on the new Organization. When set, a
   * pre-flight uniqueness check across all tenants throws OrgSlugExistsError
   * on collision so scriptable callers can fail loudly instead of silently
   * reusing or clobbering an existing organization.
   */
  orgSlug?: string
  /**
   * Opt-in flag that allows seeding the derived admin/employee accounts when
   * the OM_INIT_ADMIN_PASSWORD / OM_INIT_EMPLOYEE_PASSWORD env vars are unset.
   *
   * - In non-production (`NODE_ENV !== 'production'`): the demo accounts are
   *   seeded with the well-known `'secret'` password so local dev workflows
   *   (e.g. `mercato init`) stay predictable for developers.
   * - In production: the fallback uses a randomly generated 96-bit password
   *   (printed once by the CLI) so an operator who deliberately opts in still
   *   avoids the historical hardcoded credential. When this flag is false/unset
   *   in production and the env vars are missing, `DerivedUserPasswordRequiredError`
   *   is thrown instead of silently seeding any account.
   */
  allowDemoDerivedPasswords?: boolean
}

export class OrgSlugExistsError extends Error {
  constructor(public readonly slug: string) {
    super(`ORG_SLUG_EXISTS: an organization with slug "${slug}" already exists`)
    this.name = 'OrgSlugExistsError'
  }
}

export class DerivedUserPasswordRequiredError extends Error {
  constructor(public readonly missing: string[]) {
    super(
      `DERIVED_USER_PASSWORD_REQUIRED: missing ${missing.join(', ')} (set the env vars, pass allowDemoDerivedPasswords: true / --include-demo-users in non-production, or disable derived user seeding)`,
    )
    this.name = 'DerivedUserPasswordRequiredError'
  }
}

export type SetupInitialTenantResult = {
  tenantId: string
  organizationId: string
  users: Array<{ user: User; roles: string[]; created: boolean; generatedPassword?: string | null }>
  reusedExistingUser: boolean
}

export async function upsertSetupEncryptionMaps(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  specs: readonly ModuleEncryptionMap[],
): Promise<string[]> {
  const materializedEntityIds: string[] = []
  for (const spec of specs) {
    if (spec.keyScope === 'system') continue
    await upsertCanonicalEncryptionMap(em, {
      entityId: spec.entityId,
      tenantId,
      organizationId,
      fields: spec.fields,
      isActive: true,
    })
    materializedEntityIds.push(spec.entityId)
  }
  return materializedEntityIds
}

export async function invalidateSetupEncryptionMaps(
  encryptionService: Pick<TenantDataEncryptionService, 'invalidateMap'>,
  entityIds: readonly string[],
  tenantId: string,
  organizationId: string,
): Promise<void> {
  for (const entityId of entityIds) {
    await encryptionService.invalidateMap(entityId, tenantId, organizationId)
  }
  await encryptionService.invalidateMap('auth:user', tenantId, null)
}

export async function setupInitialTenant(
  em: EntityManager,
  options: SetupInitialTenantOptions,
): Promise<SetupInitialTenantResult> {
  const {
    primaryUser,
    includeDerivedUsers = true,
    failIfUserExists = false,
    primaryUserRoles,
    includeSuperadminRole = true,
  } = options
  const primaryRolesInput = primaryUserRoles && primaryUserRoles.length ? primaryUserRoles : ['superadmin']
  const primaryRoles = includeSuperadminRole
    ? primaryRolesInput
    : primaryRolesInput.filter((role) => role !== 'superadmin')
  if (primaryRoles.length === 0) {
    throw new Error('PRIMARY_ROLES_REQUIRED')
  }
  const defaultRoleNames = options.roleNames ?? [...DEFAULT_ROLE_NAMES]
  const resolvedRoleNames = includeSuperadminRole
    ? defaultRoleNames
    : defaultRoleNames.filter((role) => role !== 'superadmin')
  const roleNames = Array.from(new Set([...resolvedRoleNames, ...primaryRoles]))
  const resolvedModules = options.modules ?? tryGetModules()
  const defaultEncryptionMaps = getDefaultEncryptionMaps(resolvedModules)

  const mainEmail = primaryUser.email
  const existingUserByHash = await findOneWithDecryption(
    em,
    User,
    { emailHash: { $in: emailHashLookupValues(mainEmail) }, deletedAt: null },
    {},
    { tenantId: null, organizationId: null },
  )
  const existingUser = existingUserByHash ?? await findOneWithDecryption(
    em,
    User,
    { email: mainEmail, deletedAt: null },
    {},
    { tenantId: null, organizationId: null },
  )
  if (existingUser && failIfUserExists) {
    throw new Error('USER_EXISTS')
  }

  if (options.orgSlug) {
    const slugConflict = await findOneWithDecryption(
      em,
      Organization,
      { slug: options.orgSlug },
      {},
      { tenantId: null, organizationId: null },
    )
    if (slugConflict) {
      throw new OrgSlugExistsError(options.orgSlug)
    }
  }

<<<<<<< HEAD
  let tenantId: string | undefined
  let organizationId: string | undefined
  let reusedExistingUser = false
  let materializedEncryptionEntityIds: string[] = []
  const userSnapshots: Array<{ user: User; roles: string[]; created: boolean; generatedPassword?: string | null }> = []

  await em.transactional(async (tem) => {
    if (!existingUser) return
    reusedExistingUser = true
    tenantId = existingUser.tenantId ? String(existingUser.tenantId) : undefined
    organizationId = existingUser.organizationId ? String(existingUser.organizationId) : undefined
    const roleTenantId = normalizeTenantId(existingUser.tenantId ?? null) ?? null
    if (!roleTenantId) {
      throw new Error('Cannot reuse a user without a tenantId — global roles are not supported')
    }

    await ensureRolesInContext(tem, roleNames, roleTenantId)
    await tem.flush()

    const requiredRoleSet = new Set([...roleNames, ...primaryRoles])
    const requiredRoles = await Promise.all(
      Array.from(requiredRoleSet).map((roleName) => findRoleByNameOrFail(tem, roleName, roleTenantId)),
    )
    await lockUserRoleWriterAuthorizationState(tem, {
      userIds: [String(existingUser.id)],
      roleIds: requiredRoles.map((role) => String(role.id)),
    })
    const links = await findWithDecryption(
      tem,
      UserRole,
      { user: existingUser },
      { populate: ['role'] },
      { tenantId: roleTenantId, organizationId: null },
    )
    const currentRoles = new Set(links.map((link) => link.role.name))
    for (const role of requiredRoles) {
      const roleName = role.name
      if (!currentRoles.has(roleName)) {
        tem.persist(tem.create(UserRole, { user: existingUser, role, createdAt: new Date() }))
      }
    }
    await tem.flush()
    const roles = Array.from(new Set([...currentRoles, ...roleNames]))
    userSnapshots.push({ user: existingUser, roles, created: false })
  })

  if (!existingUser) {
    const baseUsers: Array<{
      email: string
      roles: string[]
      name?: string | null
      passwordHash?: string | null
      generatedPassword?: string | null
    }> = [
      { email: primaryUser.email, roles: primaryRoles, name: resolvePrimaryName(primaryUser) },
=======
  const prepareNewTenantUsers = async () => {
    const passwordHash = await resolvePasswordHash(primaryUser)
    const baseUsers: SetupUserSeed[] = [
      { email: primaryUser.email, roles: primaryRoles, name: resolvePrimaryName(primaryUser), isDemo: options[BOOTSTRAP_DEMO_OWNER] === true },
>>>>>>> ad518654ad (fix(security): resolve open security advisories, Dependabot, and CodeQL alerts (#12769))
    ]
    if (includeDerivedUsers) {
      const [, { email: adminEmail }, { email: employeeEmail }] = resolveDemoUserEmails()
      const envAdminPwd = readEnvValue('OM_INIT_ADMIN_PASSWORD')
      const envEmployeePwd = readEnvValue('OM_INIT_EMPLOYEE_PASSWORD')
      const isProduction = process.env.NODE_ENV === 'production'
      const allowDemo = options.allowDemoDerivedPasswords === true
      if (isProduction && !allowDemo) {
        const missing: string[] = []
        if (!envAdminPwd) missing.push('OM_INIT_ADMIN_PASSWORD')
        if (!envEmployeePwd) missing.push('OM_INIT_EMPLOYEE_PASSWORD')
        if (missing.length) {
          throw new DerivedUserPasswordRequiredError(missing)
        }
      }
      // In non-production, fall back to the well-known DEMO_DERIVED_PASSWORD so
      // local dev workflows stay predictable (admin@/employee@ login with the
      // documented demo password). In production we either have env-supplied
      // values, or — for opt-in --include-demo-users flows — we generate a
      // random one-time password and surface it via `generatedPassword` so the
      // operator can capture it. Production callers without env vars and
      // without the opt-in already threw above.
      const fallbackAdminPwd = isProduction ? generateDerivedPassword() : DEMO_DERIVED_PASSWORD
      const fallbackEmployeePwd = isProduction ? generateDerivedPassword() : DEMO_DERIVED_PASSWORD
      const adminPasswordPlain = envAdminPwd ?? fallbackAdminPwd
      const employeePasswordPlain = envEmployeePwd ?? fallbackEmployeePwd
      const adminPasswordHash = await hashProvisionedPassword(adminPasswordPlain)
      const employeePasswordHash = await hashProvisionedPassword(employeePasswordPlain)
      addUniqueBaseUser(baseUsers, {
        email: adminEmail,
        roles: ['admin'],
        passwordHash: adminPasswordHash,
        generatedPassword: envAdminPwd ? null : adminPasswordPlain,
        isDemo: true,
      })
      addUniqueBaseUser(baseUsers, {
        email: employeeEmail,
        roles: ['employee'],
        passwordHash: employeePasswordHash,
        generatedPassword: envEmployeePwd ? null : employeePasswordPlain,
        isDemo: true,
      })
    }
<<<<<<< HEAD
    const passwordHash = await resolvePasswordHash(primaryUser)
=======
    return { passwordHash, baseUsers }
  }
  const preparedNewTenantUsers = existingUser ? null : await prepareNewTenantUsers()

  const newTenantId = existingUser ? null : randomUUID()
  const pinnedTenantId = existingUser ? normalizeTenantId(existingUser.tenantId ?? null) ?? null : newTenantId
  const kms = isTenantDataEncryptionEnabled() ? createKmsService() : null
  const setupEncryption = kms ? new TenantDataEncryptionService(em, { kms }) : null
  if (setupEncryption && kms && options.operatorSystemScopeProvisioning) {
    await provisionSystemEncryptionScopes(em, kms, setupEncryption, defaultEncryptionMaps, options.operatorSystemScopeProvisioning.entityId)
  }
  if (setupEncryption && newTenantId) {
    if (isEncryptionDebugEnabled()) logger.info('Provisioning tenant DEK', { tenantId: newTenantId })
    await provisionNewScopeWriteDek(setupEncryption, newTenantId)
  }

  const runSetup = async (): Promise<SetupInitialTenantResult> => {
    let tenantId: string | undefined
    let organizationId: string | undefined
    let reusedExistingUser = false
    let materializedEncryptionEntityIds: string[] = []
    const userSnapshots: Array<{ user: User; roles: string[]; created: boolean; generatedPassword?: string | null }> = []
    const demoUserIds: string[] = []
>>>>>>> ad518654ad (fix(security): resolve open security advisories, Dependabot, and CodeQL alerts (#12769))

    await em.transactional(async (tem) => {
      const tenant = tem.create(Tenant, {
        name: options.orgName,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      tem.persist(tenant)
      await tem.flush()

      const organization = tem.create(Organization, {
        name: options.orgName,
        slug: options.orgSlug ?? null,
        tenant,
        isActive: true,
        depth: 0,
        ancestorIds: [],
        childIds: [],
        descendantIds: [],
        logoPreserveAspectRatio: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      tem.persist(organization)
      await tem.flush()

      tenantId = String(tenant.id)
      organizationId = String(organization.id)
      const roleTenantId = tenantId

      if (isTenantDataEncryptionEnabled()) {
        try {
          const kms = createKmsService()
          if (kms.isHealthy()) {
            if (isEncryptionDebugEnabled()) {
              logger.info('Provisioning tenant DEK', { tenantId: String(tenant.id) })
            }
            await kms.createTenantDek(String(tenant.id))
            if (isEncryptionDebugEnabled()) {
              logger.info('Created tenant DEK during setup', { tenantId: String(tenant.id) })
            }
          } else {
            if (isEncryptionDebugEnabled()) {
              logger.warn('KMS not healthy, skipping tenant DEK creation', { tenantId: String(tenant.id) })
            }
          }
        } catch (err) {
          if (isEncryptionDebugEnabled()) {
            logger.warn('Failed to create tenant DEK', { err })
          }
        }
      }

      await ensureRolesInContext(tem, roleNames, roleTenantId)
      await tem.flush()

      if (isTenantDataEncryptionEnabled()) {
        // System-scoped maps are resolved from module code, never from a tenant row.
        // Persisting one here would make the tenant-scoped encryption CLIs believe they
        // own that entity and re-wrap its `system:<entityId>` ciphertext under the tenant
        // DEK, which runtime decryption can no longer read.
        materializedEncryptionEntityIds = await upsertSetupEncryptionMaps(
          tem,
          String(tenant.id),
          String(organization.id),
          defaultEncryptionMaps,
        )
      }
    })

<<<<<<< HEAD
    await em.transactional(async (tem) => {
      if (!tenantId || !organizationId) return
      const roleTenantId = tenantId
      const encryptionService = isTenantDataEncryptionEnabled()
        ? new TenantDataEncryptionService(tem as any, { kms: createKmsService() })
        : null
      if (encryptionService) {
        await invalidateSetupEncryptionMaps(
          encryptionService,
          materializedEncryptionEntityIds,
          String(tenantId),
          String(organizationId),
        )
=======
    if (!existingUser) {
      if (!preparedNewTenantUsers) throw new Error('[internal] New tenant users were not prepared')
      const { passwordHash, baseUsers } = preparedNewTenantUsers
      await em.transactional(async (tem) => {
        const tenant = tem.create(Tenant, {
          ...(newTenantId ? { id: newTenantId } : {}),
          name: options.orgName,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        tem.persist(tenant)
        await tem.flush()

        const organization = tem.create(Organization, {
          name: options.orgName,
          slug: options.orgSlug ?? null,
          tenant,
          isActive: true,
          depth: 0,
          ancestorIds: [],
          childIds: [],
          descendantIds: [],
          logoPreserveAspectRatio: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        tem.persist(organization)
        await tem.flush()

        tenantId = String(tenant.id)
        organizationId = String(organization.id)
        const roleTenantId = tenantId

        await ensureRolesInContext(tem, roleNames, roleTenantId)
        await tem.flush()

        if (isTenantDataEncryptionEnabled()) {
          // System-scoped maps are resolved from module code, never from a tenant row.
          // Persisting one here would make the tenant-scoped encryption CLIs believe they
          // own that entity and re-wrap its `system:<entityId>` ciphertext under the tenant
          // DEK, which runtime decryption can no longer read.
          materializedEncryptionEntityIds = await upsertSetupEncryptionMaps(
            tem,
            String(tenant.id),
            String(organization.id),
            defaultEncryptionMaps,
          )
        }
      })

      await em.transactional(async (tem) => {
        if (!tenantId || !organizationId) return
        const roleTenantId = tenantId
        const encryptionService = isTenantDataEncryptionEnabled()
          ? new TenantDataEncryptionService(tem as any, { kms: createKmsService() })
          : null
        if (encryptionService) {
          await invalidateSetupEncryptionMaps(
            encryptionService,
            materializedEncryptionEntityIds,
            String(tenantId),
            String(organizationId),
          )
        }

        const deactivateDemoOnProvision = shouldDeactivateDemoUsersOnSetup()
        for (const base of baseUsers) {
          const provisionDisabled = base.isDemo === true && deactivateDemoOnProvision
          const resolvedPasswordHash = provisionDisabled ? null : (base.passwordHash ?? passwordHash)
          let user = await findOneWithDecryption(tem, User, { email: base.email, tenantId, organizationId, deletedAt: null }, {}, { tenantId, organizationId })
          const confirm = provisionDisabled ? false : (primaryUser.confirm ?? true)
          const encryptedPayload = encryptionService
            ? await encryptionService.encryptEntityPayload('auth:user', { email: base.email }, tenantId, organizationId)
            : { email: base.email, emailHash: computeEmailHash(base.email) }
          if (user) {
            user.passwordHash = resolvedPasswordHash
            user.organizationId = organizationId
            user.tenantId = tenantId
            if (isTenantDataEncryptionEnabled()) {
              user.email = encryptedPayload.email as any
              user.emailHash = (encryptedPayload as any).emailHash ?? computeEmailHash(base.email)
            }
            if (base.name) user.name = base.name
            if (provisionDisabled) {
              user.isConfirmed = false
            } else if (confirm) {
              user.isConfirmed = true
            }
            tem.persist(user)
            userSnapshots.push({ user, roles: base.roles, created: false, generatedPassword: provisionDisabled ? null : (base.generatedPassword ?? null) })
          } else {
            user = tem.create(User, {
              email: (encryptedPayload as any).email ?? base.email,
              emailHash: isTenantDataEncryptionEnabled() ? (encryptedPayload as any).emailHash ?? computeEmailHash(base.email) : undefined,
              passwordHash: resolvedPasswordHash,
              organizationId,
              tenantId,
              name: base.name ?? undefined,
              isConfirmed: confirm,
              createdAt: new Date(),
            })
            tem.persist(user)
            userSnapshots.push({ user, roles: base.roles, created: true, generatedPassword: provisionDisabled ? null : (base.generatedPassword ?? null) })
          }
          await tem.flush()
          if (base.isDemo) demoUserIds.push(user.id)
          const assignedRoles = await Promise.all(
            base.roles.map((roleName) => findRoleByNameOrFail(tem, roleName, roleTenantId)),
          )
          await lockUserRoleWriterAuthorizationState(tem, {
            userIds: [String(user.id)],
            roleIds: assignedRoles.map((role) => String(role.id)),
          })
          for (const role of assignedRoles) {
            const existingLink = await findOneWithDecryption(tem, UserRole, { user, role, deletedAt: null }, {}, { tenantId: tenantId ?? null, organizationId: null })
            if (!existingLink) tem.persist(tem.create(UserRole, { user, role, createdAt: new Date() }))
          }
          await tem.flush()
        }
      })
    }

    if (!tenantId || !organizationId) {
      throw new Error('SETUP_FAILED')
    }

    if (!reusedExistingUser) {
      await rebuildHierarchyForTenant(em, tenantId)
    }

    await ensureDefaultRoleAcls(em, tenantId, resolvedModules, { includeSuperadminRole })
    await deactivateDemoUsersIfSelfOnboardingEnabled(em, { tenantId, organizationId }, demoUserIds)

    await runTenantCreatedHooks(em, { tenantId, organizationId }, resolvedModules, options.container)

    // Custom roles are often created inside onTenantCreated hooks, so they did not
    // exist yet when ensureDefaultRoleAcls ran above and were skipped there. Sync
    // again now that the hooks have had a chance to create them — idempotent, same
    // pattern as the `mercato auth sync-role-acls` CLI command.
    await ensureCustomRoleAcls(em, tenantId, resolvedModules)

    return {
      tenantId,
      organizationId,
      users: userSnapshots,
      reusedExistingUser,
    }
  }

  return setupEncryption && pinnedTenantId
    ? setupEncryption.runWithPinnedWriteDek(pinnedTenantId, runSetup)
    : runSetup()
}

async function runTenantCreatedHooks(
  em: EntityManager,
  scope: TenantSetupScope,
  modules: Module[],
  container?: AppContainer,
): Promise<void> {
  const enabledModuleIds = new Set(modules.map((mod) => mod.id))
  const runHooks = async (setupContainer?: AppContainer) => {
    for (const mod of modules) {
      const onTenantCreated = mod.setup?.onTenantCreated
      if (onTenantCreated) {
        await runDatabaseTenantSetup({ em, ...scope, container: setupContainer, enabledModuleIds }, onTenantCreated)
>>>>>>> ad518654ad (fix(security): resolve open security advisories, Dependabot, and CodeQL alerts (#12769))
      }

      for (const base of baseUsers) {
        const resolvedPasswordHash = base.passwordHash ?? passwordHash
        let user = await findOneWithDecryption(tem, User, { email: base.email }, {}, { tenantId: tenantId ?? null, organizationId: organizationId ?? null })
        const confirm = primaryUser.confirm ?? true
        const encryptedPayload = encryptionService
          ? await encryptionService.encryptEntityPayload('auth:user', { email: base.email }, tenantId, organizationId)
          : { email: base.email, emailHash: computeEmailHash(base.email) }
        if (user) {
          user.passwordHash = resolvedPasswordHash
          user.organizationId = organizationId
          user.tenantId = tenantId
          if (isTenantDataEncryptionEnabled()) {
            user.email = encryptedPayload.email as any
            user.emailHash = (encryptedPayload as any).emailHash ?? computeEmailHash(base.email)
          }
          if (base.name) user.name = base.name
          if (confirm) user.isConfirmed = true
          tem.persist(user)
          userSnapshots.push({ user, roles: base.roles, created: false, generatedPassword: base.generatedPassword ?? null })
        } else {
          user = tem.create(User, {
            email: (encryptedPayload as any).email ?? base.email,
            emailHash: isTenantDataEncryptionEnabled() ? (encryptedPayload as any).emailHash ?? computeEmailHash(base.email) : undefined,
            passwordHash: resolvedPasswordHash,
            organizationId,
            tenantId,
            name: base.name ?? undefined,
            isConfirmed: confirm,
            createdAt: new Date(),
          })
          tem.persist(user)
          userSnapshots.push({ user, roles: base.roles, created: true, generatedPassword: base.generatedPassword ?? null })
        }
        await tem.flush()
        const assignedRoles = await Promise.all(
          base.roles.map((roleName) => findRoleByNameOrFail(tem, roleName, roleTenantId)),
        )
        await lockUserRoleWriterAuthorizationState(tem, {
          userIds: [String(user.id)],
          roleIds: assignedRoles.map((role) => String(role.id)),
        })
        for (const role of assignedRoles) {
          const existingLink = await findOneWithDecryption(tem, UserRole, { user, role, deletedAt: null }, {}, { tenantId: tenantId ?? null, organizationId: null })
          if (!existingLink) tem.persist(tem.create(UserRole, { user, role, createdAt: new Date() }))
        }
        await tem.flush()
      }
    })
  }

  if (!tenantId || !organizationId) {
    throw new Error('SETUP_FAILED')
  }

  if (!reusedExistingUser) {
    await rebuildHierarchyForTenant(em, tenantId)
  }

  await ensureDefaultRoleAcls(em, tenantId, resolvedModules, { includeSuperadminRole })
  await deactivateDemoUsersIfSelfOnboardingEnabled(em)

  // Call module onTenantCreated hooks
  for (const mod of resolvedModules) {
    if (mod.setup?.onTenantCreated) {
      await mod.setup.onTenantCreated({ em, tenantId, organizationId })
    }
  }

  // Custom roles are often created inside onTenantCreated hooks, so they did not
  // exist yet when ensureDefaultRoleAcls ran above and were skipped there. Sync
  // again now that the hooks have had a chance to create them — idempotent, same
  // pattern as the `mercato auth sync-role-acls` CLI command.
  await ensureCustomRoleAcls(em, tenantId, resolvedModules)

  return {
    tenantId,
    organizationId,
    users: userSnapshots,
    reusedExistingUser,
  }
}

function resolvePrimaryName(input: PrimaryUserInput): string | null {
  if (input.displayName && input.displayName.trim()) return input.displayName.trim()
  const parts = [input.firstName, input.lastName].map((value) => value?.trim()).filter(Boolean)
  if (parts.length) return parts.join(' ')
  return null
}

function readEnvValue(key: string): string | undefined {
  const value = process.env[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function addUniqueBaseUser(baseUsers: SetupUserSeed[], entry: SetupUserSeed) {
  if (!entry.email) return
  const normalized = entry.email.toLowerCase()
  if (baseUsers.some((user) => user.email.toLowerCase() === normalized)) return
  baseUsers.push(entry)
}

/**
 * Well-known demo password seeded for derived admin@/employee@ accounts in
 * non-production (`NODE_ENV !== 'production'`) when no env override is set.
 * Keeps the documented `yarn dev` / `mercato init` DX predictable. Never used
 * in production: the production branch either consumes env-supplied values or
 * falls back to `generateDerivedPassword()` so credentials remain non-guessable.
 */
const DEMO_DERIVED_PASSWORD = 'secret'

/**
 * Generate a 16-character base64url password (96 bits of entropy) for a derived
 * demo user in production when no env override is provided AND the caller
 * explicitly opted in via `allowDemoDerivedPasswords`. Surfaced via the
 * `users[].generatedPassword` snapshot so CLI callers can print it to the
 * operator — there is no other recovery path for these credentials.
 */
function generateDerivedPassword(): string {
  return randomBytes(12).toString('base64url')
}

function isDemoModeEnabled(): boolean {
  const parsed = parseBooleanToken(process.env.DEMO_MODE ?? '')
  return parsed === false ? false : true
}

function shouldKeepDemoSuperadminDuringInit(): boolean {
  if (process.env.OM_INIT_FLOW !== 'true') return false
  const isProduction = (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
  const hasOwnerEmail = Boolean(
    readEnvValue('OM_INIT_SUPERADMIN_EMAIL') ||
    (!isProduction && readEnvValue('OM_INIT_DEV_FALLBACK_EMAIL')),
  )
  if (!hasOwnerEmail) return false
  return isDemoModeEnabled()
}

function shouldDeactivateDemoUsersOnSetup(): boolean {
  return parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED) === true && !shouldKeepDemoSuperadminDuringInit()
}

async function resolvePasswordHash(input: PrimaryUserInput): Promise<string | null> {
  if (typeof input.hashedPassword === 'string') return input.hashedPassword
  if (input.password) return hashProvisionedPassword(input.password)
  return null
}

function hashProvisionedPassword(password: string): Promise<string> {
  if (!isWithinPasswordByteLimit(password)) {
    throw new Error('[internal] Provisioned password exceeds the bcrypt UTF-8 input limit')
  }
  return hash(password, 10)
}

export async function ensureDefaultRoleAcls(
  em: EntityManager,
  tenantId: string,
  modules: Module[],
  options: { includeSuperadminRole?: boolean } = {},
) {
  const includeSuperadminRole = options.includeSuperadminRole ?? true
  const roleTenantId = normalizeTenantId(tenantId) ?? null
  const superadminRole = includeSuperadminRole ? await findRoleByName(em, 'superadmin', roleTenantId) : null
  const adminRole = await findRoleByName(em, 'admin', roleTenantId)
  const employeeRole = await findRoleByName(em, 'employee', roleTenantId)

  // Merge features from all enabled modules' setup configs
  const builtInRoles = ['superadmin', 'admin', 'employee'] as const
  const superadminFeatures: string[] = []
  const adminFeatures: string[] = []
  const employeeFeatures: string[] = []
  const customRoleFeatures = new Map<string, string[]>()

  for (const mod of modules) {
    const roleFeatures = mod.setup?.defaultRoleFeatures
    if (!roleFeatures) continue
    if (roleFeatures.superadmin) superadminFeatures.push(...roleFeatures.superadmin)
    if (roleFeatures.admin) adminFeatures.push(...roleFeatures.admin)
    if (roleFeatures.employee) employeeFeatures.push(...roleFeatures.employee)

    // Collect features for custom roles (any key not in builtInRoles)
    for (const [roleName, features] of Object.entries(roleFeatures)) {
      if ((builtInRoles as readonly string[]).includes(roleName)) continue
      if (!Array.isArray(features)) continue
      const existing = customRoleFeatures.get(roleName) ?? []
      existing.push(...features)
      customRoleFeatures.set(roleName, existing)
    }
  }

  logger.info('Seeded default role features', {
    superadmin: superadminFeatures,
    admin: adminFeatures,
    employee: employeeFeatures,
    ...(customRoleFeatures.size > 0
      ? Object.fromEntries(customRoleFeatures)
      : {}),
  })

  if (includeSuperadminRole && superadminRole) {
    await ensureRoleAclFor(em, superadminRole, tenantId, superadminFeatures, { isSuperAdmin: true })
  }
  if (adminRole) {
    await ensureRoleAclFor(em, adminRole, tenantId, adminFeatures)
  }
  if (employeeRole) {
    await ensureRoleAclFor(em, employeeRole, tenantId, employeeFeatures)
  }

  // Seed ACLs for custom roles defined by app modules.
  // NOTE: Custom roles may not exist yet if they are created in seedDefaults
  // (which runs after this function). In that case, use ensureCustomRoleAcls()
  // after seedDefaults to pick them up.
  for (const [roleName, features] of customRoleFeatures) {
    const role = await findRoleByName(em, roleName, roleTenantId)
    if (role) {
      await ensureRoleAclFor(em, role, tenantId, features)
    }
  }
}

/**
 * Seed ACLs for custom roles defined in module defaultRoleFeatures.
 * Call this AFTER seedDefaults to pick up roles created by app modules.
 * Safe to call multiple times — ensureRoleAclFor merges features idempotently.
 */
export async function ensureCustomRoleAcls(
  em: EntityManager,
  tenantId: string,
  modules?: Module[],
): Promise<void> {
  const resolvedModules = modules ?? tryGetModules()
  const roleTenantId = normalizeTenantId(tenantId) ?? null
  const builtInRoles = ['superadmin', 'admin', 'employee']
  const customRoleFeatures = new Map<string, string[]>()

  for (const mod of resolvedModules) {
    const roleFeatures = mod.setup?.defaultRoleFeatures
    if (!roleFeatures) continue
    for (const [roleName, features] of Object.entries(roleFeatures)) {
      if (builtInRoles.includes(roleName)) continue
      if (!Array.isArray(features)) continue
      const existing = customRoleFeatures.get(roleName) ?? []
      existing.push(...features)
      customRoleFeatures.set(roleName, existing)
    }
  }

  if (customRoleFeatures.size === 0) return

  let seeded = 0
  for (const [roleName, features] of customRoleFeatures) {
    const role = await findRoleByName(em, roleName, roleTenantId)
    if (role) {
      await ensureRoleAclFor(em, role, tenantId, features)
      seeded++
    }
  }
  if (seeded > 0) {
    logger.info('Seeded custom role ACLs', { seeded })
  }
}

async function ensureRoleAclFor(
  em: EntityManager,
  role: Role,
  tenantId: string,
  features: string[],
  options: { isSuperAdmin?: boolean } = {},
) {
  // Deduplicated on the create path too, not only on merge. `ensureDefaultRoleAcls` concatenates
  // every enabled module's declared features, and two modules legitimately declare the same
  // grant (the example module asks for `payment_gateways.view`, and so does that module itself),
  // so a first init used to store the string twice while the second run silently collapsed it.
  // Same list, two shapes, depending only on how many times setup had run.
  const uniqueFeatures = Array.from(new Set(features))
  await withAtomicFlush(em, [async () => {
    await lockRoleAclWriterAuthorizationState(em, [String(role.id)])
    const existing = await findOneWithDecryption(em, RoleAcl, { role, tenantId, deletedAt: null }, {}, { tenantId, organizationId: null })
    if (!existing) {
      const acl = em.create(RoleAcl, {
        role,
        tenantId,
        featuresJson: uniqueFeatures,
        isSuperAdmin: !!options.isSuperAdmin,
        createdAt: new Date(),
      })
      await em.persist(acl).flush()
      return
    }
    const currentFeatures = Array.isArray(existing.featuresJson) ? existing.featuresJson : []
    const merged = Array.from(new Set([...currentFeatures, ...uniqueFeatures]))
    const changed =
      merged.length !== currentFeatures.length ||
      merged.some((value, index) => value !== currentFeatures[index])
    if (changed) existing.featuresJson = merged
    if (options.isSuperAdmin && !existing.isSuperAdmin) {
      existing.isSuperAdmin = true
    }
    if (changed || options.isSuperAdmin) {
      await em.persist(existing).flush()
    }
  }], { transaction: true, label: 'auth.ensure-role-acl' })
}

/**
 * Neutralizes the demo accounts the current setup just provisioned
 * when SELF_SERVICE_ONBOARDING_ENABLED is on and the operator did not
 * opt in to keeping demo credentials via shouldKeepDemoSuperadminDuringInit.
 *
 * Each user is processed in its own try/catch so a single failure (e.g.
 * decryption error on a legacy row) does not skip the remaining accounts.
 *
 * @internal Exported for tests; not part of the public auth API.
 */
export async function deactivateDemoUsersIfSelfOnboardingEnabled(
  em: EntityManager,
  scope?: TenantSetupScope,
  demoUserIds: readonly string[] = [],
) {
  if (!scope || !demoUserIds.length) return
  const { tenantId, organizationId } = scope
  if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED) !== true) return
  if (shouldKeepDemoSuperadminDuringInit()) return
  for (const id of demoUserIds) {
    try {
      const user = await findOneWithDecryption(
        em,
        User,
        { id, tenantId, organizationId, deletedAt: null },
        {},
        { tenantId, organizationId },
      )
      if (!user) continue
      let dirty = false
      if (user.passwordHash) {
        user.passwordHash = null
        dirty = true
      }
      if (user.isConfirmed !== false) {
        user.isConfirmed = false
        dirty = true
      }
      if (dirty) {
        await em.persist(user).flush()
      }
    } catch (error) {
      reportTelemetryError(error, { module: 'auth', code: 'auth.demo_user_deactivation_failed' })
      logger.error('Failed to deactivate demo user', { userId: id, tenantId, organizationId, err: error })
    }
  }
}

/**
 * @deprecated Renamed to {@link deactivateDemoUsersIfSelfOnboardingEnabled}
 * because the helper now neutralizes admin/employee demo accounts in addition
 * to superadmin (security tracker finding #5). Kept as an internal alias to
 * avoid breaking any out-of-tree caller that imported the old name; will be
 * removed in a future major.
 */
const deactivateDemoSuperAdminIfSelfOnboardingEnabled = deactivateDemoUsersIfSelfOnboardingEnabled

/** Try to get modules from runtime registry; returns empty array if not yet registered. */
function tryGetModules(): Module[] {
  try {
    const { getModules } = require('@open-mercato/shared/lib/modules/registry')
    return getModules()
  } catch {
    return []
  }
}
