import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  lockAuthorizationState,
} from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { computeEmailHash, emailHashLookupValues } from './emailHash'
import { Role, RoleAcl, User, UserRole, type UserKind } from '../data/entities'

/**
 * A non-interactive execution principal: a login-less `User` plus a scoped
 * `Role` whose ACL carries EXACTLY the features that principal may use.
 *
 * This lives in `auth` because `User` / `Role` / `RoleAcl` / `UserRole` are this
 * module's entities. Any module that needs a machine identity to write under —
 * an agentic task, a workflow definition declaring a grant, a future scheduled
 * job — provisions one here rather than reimplementing the four find-or-create
 * steps and the ACL replacement.
 *
 * The `enterprise` agent_orchestrator module owns an older copy of this logic
 * (`lib/identity/agentPrincipalService.ts`), which core MUST NOT import (an
 * optional peer). The naming knobs below exist so that copy can be migrated onto
 * this helper WITHOUT changing any provisioned row's identity: calling with
 * `{ namePrefix: 'agent', kind: 'agent', mergeFeatures: true }` reproduces its
 * email and role name byte-for-byte.
 */
export type ExecutionPrincipalScope = { tenantId: string; organizationId: string }

export type ResolvedExecutionPrincipal = {
  userId: string
  roleId: string
}

export type ProvisionExecutionPrincipalInput = {
  /**
   * Namespaced, stable identity key — e.g. `workflow:<definitionId>`. It is the
   * idempotency key: the deterministic email and role name are both derived from
   * it, so re-provisioning resolves the same rows instead of creating new ones.
   */
  principalKey: string
  displayName?: string
  /** The principal's complete feature set. Replaces the role ACL unless `mergeFeatures`. */
  features: string[]
  /** Defaults to `service` — a machine principal that is not an AI agent. */
  kind?: UserKind
  /** Local-part / role-name prefix. Defaults to `principal`. */
  namePrefix?: string
  /**
   * Merge into the existing ACL instead of replacing it. Default `false`:
   * merging cannot NARROW a previously over-granted principal, which is the
   * whole point of re-scoping on every save.
   */
  mergeFeatures?: boolean
  transactionalEm?: EntityManager
}

/**
 * Non-routable internal domain. An execution principal never receives mail and
 * never logs in interactively, so this address is an identity key, not a mailbox.
 */
const EXECUTION_PRINCIPAL_EMAIL_DOMAIN = 'agent.internal'
const DEFAULT_NAME_PREFIX = 'principal'

function slugifyPrincipalKey(principalKey: string): string {
  return principalKey.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
}

export function executionPrincipalEmail(
  principalKey: string,
  organizationId: string,
  namePrefix: string = DEFAULT_NAME_PREFIX,
): string {
  return `${namePrefix}+${slugifyPrincipalKey(principalKey)}+${organizationId}@${EXECUTION_PRINCIPAL_EMAIL_DOMAIN}`
}

export function executionPrincipalRoleName(
  principalKey: string,
  namePrefix: string = DEFAULT_NAME_PREFIX,
): string {
  return `${namePrefix}:${principalKey}`
}

export function normalizeFeatureList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed) seen.add(trimmed)
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b))
}

function isMatchingExecutionPrincipalUser(
  user: Pick<User, 'kind' | 'tenantId' | 'organizationId' | 'emailHash'> | null | undefined,
  params: { tenantId: string; principalKey: string; namePrefix: string },
): boolean {
  if (!user) return false
  if (user.kind !== 'service' && user.kind !== 'agent') return false
  if (String(user.tenantId ?? '') !== params.tenantId) return false
  const userOrgId =
    typeof user.organizationId === 'string' && user.organizationId.trim().length > 0
      ? user.organizationId.trim()
      : null
  if (!userOrgId || !user.emailHash) return false
  const expectedEmail = executionPrincipalEmail(params.principalKey, userOrgId, params.namePrefix)
  return emailHashLookupValues(expectedEmail).includes(user.emailHash)
}

async function resolveUsersByRoleLinks(
  trx: EntityManager,
  links: readonly UserRole[],
  tenantId: string,
): Promise<Map<UserRole, User | null>> {
  const resolved = new Map<UserRole, User | null>()
  const unresolvedById = new Map<string, UserRole[]>()

  for (const link of links) {
    const rawUser = link.user as unknown
    if (rawUser && typeof rawUser === 'object' && 'kind' in rawUser) {
      resolved.set(link, rawUser as User)
      continue
    }
    const userId =
      typeof rawUser === 'string'
        ? rawUser
        : rawUser && typeof rawUser === 'object' && 'id' in rawUser
          ? String((rawUser as { id?: unknown }).id ?? '')
          : ''
    if (!userId) {
      resolved.set(link, null)
      continue
    }
    const bucket = unresolvedById.get(userId)
    if (bucket) bucket.push(link)
    else unresolvedById.set(userId, [link])
  }

  if (unresolvedById.size > 0) {
    const users = await findWithDecryption(
      trx,
      User,
      { id: { $in: Array.from(unresolvedById.keys()) } },
      {},
      { tenantId, organizationId: null },
    )
    const usersById = new Map(users.map((user) => [String(user.id), user]))
    for (const [userId, linkGroup] of unresolvedById.entries()) {
      const user = usersById.get(userId) ?? null
      for (const link of linkGroup) {
        resolved.set(link, user)
      }
    }
  }

  return resolved
}

/**
 * Verifies an already-existing role row before `provisionExecutionPrincipal`
 * writes any ACL features into it (#13927):
 * - refuses soft-deleted role rows,
 * - refuses any role with an active human or non-matching holder,
 * - refuses any role that has no membership provenance linking it to a matching
 *   technical execution principal (e.g. a role pre-created outside this helper).
 */
async function assertExistingRoleOwnedByExecutionPrincipal(
  trx: EntityManager,
  role: Role,
  params: { tenantId: string; principalKey: string; namePrefix: string },
): Promise<void> {
  if (role.deletedAt != null) {
    throw new CrudHttpError(409, {
      error: 'Execution principal role is deleted and cannot be provisioned.',
    })
  }

  const roleLinks = await findWithDecryption(
    trx,
    UserRole,
    { role },
    { populate: ['user'], refresh: true },
    { tenantId: params.tenantId, organizationId: null },
  )
  const holdersByLink = await resolveUsersByRoleLinks(trx, roleLinks, params.tenantId)

  let hasMatchingPrincipalProvenance = false
  for (const link of roleLinks) {
    const holder = holdersByLink.get(link) ?? null
    const isMatchingPrincipal = isMatchingExecutionPrincipalUser(holder, params)
    if (link.deletedAt == null) {
      if (!isMatchingPrincipal) {
        throw new CrudHttpError(409, {
          error: 'Execution principal role has human or non-principal holders and cannot be provisioned.',
        })
      }
      hasMatchingPrincipalProvenance = true
    } else if (isMatchingPrincipal) {
      hasMatchingPrincipalProvenance = true
    }
  }

  if (!hasMatchingPrincipalProvenance) {
    throw new CrudHttpError(409, {
      error: 'Execution principal role was not provisioned for this principal and cannot be reused.',
    })
  }
}

/**
 * Provisions — idempotently — the execution principal for `principalKey` and
 * pins its role ACL to exactly `features`.
 *
 * Non-interactive by construction: `passwordHash = null` + `isConfirmed = false`
 * leaves the password/SSO flow nothing to authenticate against. `isSuperAdmin`
 * is always false and the ACL's organization visibility is pinned to the
 * provisioning organization, so the principal can never out-scope its owner.
 */
export async function provisionExecutionPrincipal(
  container: AwilixContainer,
  scope: ExecutionPrincipalScope,
  input: ProvisionExecutionPrincipalInput,
): Promise<ResolvedExecutionPrincipal> {
  const { tenantId, organizationId } = scope
  const principalKey = input.principalKey.trim()
  if (!principalKey) throw new Error('[internal] execution principal requires a principalKey')
  if (!tenantId || !organizationId) {
    throw new Error('[internal] execution principal requires a tenant and organization scope')
  }

  const namePrefix = input.namePrefix ?? DEFAULT_NAME_PREFIX
  const kind: UserKind = input.kind ?? 'service'
  const features = normalizeFeatureList(input.features)
  const roleName = executionPrincipalRoleName(principalKey, namePrefix)
  const principalEmail = executionPrincipalEmail(principalKey, organizationId, namePrefix)
  const principalOwnership = { tenantId, principalKey, namePrefix }

  const provision = async (trx: EntityManager) => {
    let role = await findOneWithDecryption(
      trx,
      Role,
      { name: roleName, tenantId },
      {},
      { tenantId, organizationId: null },
    )
    const roleExisted = Boolean(role)
    if (role && role.deletedAt != null) {
      throw new CrudHttpError(409, {
        error: 'Execution principal role is deleted and cannot be provisioned.',
      })
    }

    let user = await findOneWithDecryption(
      trx,
      User,
      { emailHash: { $in: emailHashLookupValues(principalEmail) }, tenantId, deletedAt: null },
      {},
      { tenantId, organizationId },
    )
    if (user && user.kind !== 'service' && user.kind !== 'agent') {
      // Defensive: a row resolved by the deterministic principal email must never
      // be a human account. Never silently repurpose one.
      throw new Error('[internal] resolved a human User for an execution principal')
    }

    if (roleExisted && !user) {
      await assertExistingRoleOwnedByExecutionPrincipal(trx, role!, principalOwnership)
    }

    if (!role) {
      role = trx.create(Role, { name: roleName, tenantId, minActiveHolders: 0, createdAt: new Date() })
      trx.persist(role)
      await trx.flush()
    }

    if (!user) {
      user = trx.create(User, {
        email: principalEmail,
        emailHash: computeEmailHash(principalEmail),
        passwordHash: null,
        isConfirmed: false,
        kind,
        name: input.displayName ?? principalKey,
        tenantId,
        organizationId,
        createdAt: new Date(),
      })
      trx.persist(user)
      await trx.flush()
<<<<<<< HEAD
    } else if (user.kind === 'human') {
      // Defensive: a row resolved by the deterministic principal email must never
      // be a human account. Never silently repurpose one.
      throw new Error('[internal] resolved a human User for an execution principal')
=======
>>>>>>> 58577809b4 (fix(auth): reserve execution-principal role prefixes and verify role ownership (#13927) (#14233))
    }

    await lockAuthorizationState(trx, {
      userIds: [String(user.id)],
      roleIds: [String(role.id)],
    })

    if (roleExisted) {
      await assertExistingRoleOwnedByExecutionPrincipal(trx, role, principalOwnership)
    }

    const existingAcl = await findOneWithDecryption(
      trx,
      RoleAcl,
      { role, tenantId, deletedAt: null },
      {},
      { tenantId, organizationId: null },
    )
    if (!existingAcl) {
      trx.persist(
        trx.create(RoleAcl, {
          role,
          tenantId,
          featuresJson: features,
          isSuperAdmin: false,
          organizationsJson: [organizationId],
          createdAt: new Date(),
        }),
      )
      await trx.flush()
    } else {
      const current = normalizeFeatureList(existingAcl.featuresJson)
      const next = input.mergeFeatures ? normalizeFeatureList([...current, ...features]) : features
      if (
        existingAcl.isSuperAdmin ||
        current.length !== next.length ||
        current.some((feature, index) => feature !== next[index])
      ) {
        existingAcl.featuresJson = next
        existingAcl.isSuperAdmin = false
        existingAcl.organizationsJson = [organizationId]
        trx.persist(existingAcl)
        await trx.flush()
      }
    }

    const existingLink = await findOneWithDecryption(
      trx,
      UserRole,
      { user, role, deletedAt: null },
      {},
      { tenantId, organizationId: null },
    )
    if (!existingLink) {
      trx.persist(trx.create(UserRole, { user, role, createdAt: new Date() }))
      await trx.flush()
    }

    return { userId: user.id, roleId: role.id }
  }

  if (input.transactionalEm) return provision(input.transactionalEm)
  return (container.resolve('em') as EntityManager).fork().transactional(provision)
}

/**
 * Resolves the `User` id of an already-provisioned execution principal without
 * writing anything. Returns null when it has not been provisioned (or was
 * soft-deleted) — callers MUST fail closed rather than fall back to a broader
 * identity.
 */
export async function resolveExecutionPrincipalUserId(
  em: EntityManager,
  principalKey: string,
  scope: ExecutionPrincipalScope,
  namePrefix: string = DEFAULT_NAME_PREFIX,
): Promise<string | null> {
  const { tenantId, organizationId } = scope
  if (!principalKey || !tenantId || !organizationId) return null
  const email = executionPrincipalEmail(principalKey, organizationId, namePrefix)
  const user = await findOneWithDecryption(
    em,
    User,
    { emailHash: { $in: emailHashLookupValues(email) }, tenantId, deletedAt: null },
    {},
    { tenantId, organizationId },
  )
  return user?.id ?? null
}
