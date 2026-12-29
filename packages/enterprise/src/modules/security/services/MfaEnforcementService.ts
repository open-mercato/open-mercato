import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  EnforcementAudience,
  EnforcementScope,
  MfaEnforcementPolicy,
  PrincipalType,
  UserMfaMethod,
} from '../data/entities'
import {
  ENFORCEMENT_AUDIENCE_IMMUTABLE_MESSAGE,
  type EnforcementPolicyInput,
  type UpdateEnforcementPolicyInput,
} from '../data/validators'
import { emitSecurityEvent } from '../events'
import {
  isCustomerPrincipal,
  principalFilter,
  toMfaPrincipal,
  type MfaPrincipal,
} from '../lib/mfa-principal'
import {
  resolveEffectiveEnforcement,
  type EffectiveEnforcement,
  type EnforcementPolicyLayer,
} from '../lib/enforcement-precedence'
import {
  findUnsupportedEnforcementAllowedMethods,
  buildUnsupportedAllowedMethodsError,
  normalizeEnforcementAllowedMethods,
} from '../lib/enforcement-allowed-methods'
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'

function readStringList(value: unknown): string[] {
  const parsed = typeof value === 'string' ? safeParseJson(value) : value
  if (!Array.isArray(parsed)) return []
  return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function normalizeMethodList(value: unknown): string[] | null {
  const list = readStringList(value)
  return list.length > 0 ? Array.from(new Set(list)) : null
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function readCompliancePolicyLayers(value: unknown): EnforcementPolicyLayer[] {
  const parsed = typeof value === 'string' ? safeParseJson(value) : value
  if (!Array.isArray(parsed)) return []
  const layers: EnforcementPolicyLayer[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const scope = Object.values(EnforcementScope).find((candidate) => candidate === record.scope)
    if (!scope) continue
    const deadlineMs = typeof record.deadlineMs === 'number' ? record.deadlineMs : Number(record.deadlineMs ?? NaN)
    layers.push({
      scope,
      isEnforced: record.isEnforced === true,
      allowedMethods: normalizeMethodList(record.allowedMethods),
      enforcementDeadline: record.deadlineMs === null || record.deadlineMs === undefined || Number.isNaN(deadlineMs)
        ? null
        : new Date(deadlineMs),
    })
  }
  return layers
}

type EnforcementResult = {
  enforced: boolean
  policy?: MfaEnforcementPolicy
}

type ComplianceReport = {
  total: number
  enrolled: number
  pending: number
  overdue: number
}

const ALL_ENFORCEMENT_AUDIENCES: EnforcementAudience[] = Object.values(EnforcementAudience)

export type CustomerComplianceUserScope = {
  tenantId: string | null
  organizationId: string | null
}

export type CustomerComplianceUserSource = {
  isAvailable(): boolean
  listActiveCustomerUserIds(scope: CustomerComplianceUserScope): Promise<string[]>
}

type EnforcementPolicyListFilters = {
  scope?: EnforcementScope
  audience?: EnforcementAudience
}

export type MfaPrincipalComplianceScope = {
  tenantId: string
  organizationId?: string | null
}

export type EnforcementActorContext = {
  tenantId: string | null
  isSuperAdmin: boolean
  allowedOrganizationIds?: readonly string[] | null
  allowedOrganizationIdsByAudience?: Partial<Record<EnforcementAudience, readonly string[] | null>>
}

type UserCompliance = {
  compliant: boolean
  deadline?: Date
  enforced: boolean
}

export function isEnforcementDeadlineOverdue(
  deadline?: Date | null,
  now = Date.now(),
): boolean {
  if (!(deadline instanceof Date)) return false
  const deadlineTime = deadline.getTime()
  if (Number.isNaN(deadlineTime)) return false
  return deadlineTime <= now
}

export type MfaEnforcementAuthScope = {
  tenantId: string | null
  organizationId?: string | null
  isSuperAdmin?: boolean
  allowedOrganizationIds?: readonly string[] | null
}

export class MfaEnforcementServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly denial?: ReturnType<typeof buildUnsupportedAllowedMethodsError>,
  ) {
    super(message)
    this.name = 'MfaEnforcementServiceError'
  }
}

function findPolicyByScope(
  em: EntityManager,
  scope: EnforcementScope,
  tenantId: string | undefined,
  organizationId: string | undefined,
  audience: EnforcementAudience,
): Promise<MfaEnforcementPolicy | null> {
  return findOneWithDecryption(
    em,
    MfaEnforcementPolicy,
    {
      audience,
      scope,
      tenantId: tenantId ?? null,
      organizationId: organizationId ?? null,
      deletedAt: null,
    },
    {
      orderBy: { updatedAt: 'desc' },
    },
    { tenantId: tenantId ?? null, organizationId: organizationId ?? null },
  )
}

async function resolveEffectiveAudienceEnforcement(
  em: EntityManager,
  tenantId: string,
  orgId: string | null | undefined,
  audience: EnforcementAudience,
) {
  const [organizationPolicy, tenantPolicy, platformPolicy] = await Promise.all([
    orgId ? findPolicyByScope(em, EnforcementScope.ORGANISATION, tenantId, orgId, audience) : Promise.resolve(null),
    findPolicyByScope(em, EnforcementScope.TENANT, tenantId, undefined, audience),
    findPolicyByScope(em, EnforcementScope.PLATFORM, undefined, undefined, audience),
  ])
  return resolveEffectiveEnforcement([platformPolicy, tenantPolicy, organizationPolicy])
}

function materializeEffectivePolicy(
  effective: EffectiveEnforcement<MfaEnforcementPolicy>,
  audience: EnforcementAudience,
): MfaEnforcementPolicy | null {
  const policy = effective.policy
  if (!policy || !effective.enforced) return policy

  const sameMethods = JSON.stringify(normalizeMethodList(policy.allowedMethods))
    === JSON.stringify(effective.allowedMethods)
  const sameDeadline = (policy.enforcementDeadline?.getTime() ?? null)
    === (effective.enforcementDeadline?.getTime() ?? null)
  if (sameMethods && sameDeadline) return policy

  const view = new MfaEnforcementPolicy()
  Object.assign(view, {
    id: policy.id,
    scope: policy.scope,
    audience,
    tenantId: policy.tenantId ?? null,
    organizationId: policy.organizationId ?? null,
    isEnforced: true,
    allowedMethods: effective.allowedMethods,
    enforcementDeadline: effective.enforcementDeadline,
    enforcedBy: policy.enforcedBy,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    deletedAt: policy.deletedAt ?? null,
  })
  return view
}

export async function resolveEffectivePortalPolicy(
  em: EntityManager,
  tenantId: string,
  orgId?: string | null,
): Promise<MfaEnforcementPolicy | null> {
  const effective = await resolveEffectiveAudienceEnforcement(em, tenantId, orgId, EnforcementAudience.PORTAL)
  return materializeEffectivePolicy(effective, EnforcementAudience.PORTAL)
}

export async function resolveEffectiveBackofficeEnforcement(
  em: EntityManager,
  tenantId: string,
  orgId?: string | null,
) {
  return resolveEffectiveAudienceEnforcement(em, tenantId, orgId, EnforcementAudience.BACKOFFICE)
}

export class MfaEnforcementService {
  constructor(
    private readonly em: EntityManager,
    private readonly mfaProviderRegistry?: MfaProviderRegistry,
  ) {}

  async isEnforced(
    tenantId: string,
    orgId?: string,
    audience: EnforcementAudience = EnforcementAudience.BACKOFFICE,
  ): Promise<EnforcementResult> {
    const policy = await this.resolveEffectivePolicy(tenantId, orgId, audience)
    if (!policy || !policy.isEnforced) {
      return { enforced: false, policy: policy ?? undefined }
    }
    return { enforced: true, policy }
  }

  async getPolicyById(
    id: string,
    audience?: EnforcementAudience,
  ): Promise<MfaEnforcementPolicy | null> {
    return this.em.findOne(MfaEnforcementPolicy, {
      id,
      audience: audience ?? { $in: ALL_ENFORCEMENT_AUDIENCES },
      deletedAt: null,
    })
  }

  async listPolicies(
    filters?: EnforcementPolicyListFilters,
    actor?: EnforcementActorContext,
  ): Promise<MfaEnforcementPolicy[]> {
    const scopeFilter = filters?.scope ? { scope: filters.scope } : {}
    if (!actor || actor.isSuperAdmin) {
      return this.em.find(
        MfaEnforcementPolicy,
        {
          deletedAt: null,
          audience: filters?.audience ?? { $in: ALL_ENFORCEMENT_AUDIENCES },
          ...scopeFilter,
        },
        {
          orderBy: { updatedAt: 'desc' },
        },
      )
    }
    if (!actor.tenantId) {
      return []
    }

    if (filters?.audience) {
      const allowed = this.resolveAudienceAllowedOrganizationIds(actor, filters.audience)
      return this.em.find(
        MfaEnforcementPolicy,
        {
          deletedAt: null,
          audience: filters.audience,
          ...scopeFilter,
          tenantId: actor.tenantId,
          ...this.buildOrganizationFilter(allowed),
        },
        {
          orderBy: { updatedAt: 'desc' },
        },
      )
    }

    if (!actor.allowedOrganizationIdsByAudience) {
      return this.em.find(
        MfaEnforcementPolicy,
        {
          deletedAt: null,
          audience: { $in: ALL_ENFORCEMENT_AUDIENCES },
          ...scopeFilter,
          tenantId: actor.tenantId,
          ...this.buildOrganizationFilter(actor.allowedOrganizationIds),
        },
        {
          orderBy: { updatedAt: 'desc' },
        },
      )
    }

    const audienceFilters = ALL_ENFORCEMENT_AUDIENCES.map((audience) => ({
      audience,
      allowed: this.resolveAudienceAllowedOrganizationIds(actor, audience),
    }))
    if (audienceFilters.every(({ allowed }) => allowed === undefined || allowed === null)) {
      return this.em.find(
        MfaEnforcementPolicy,
        {
          deletedAt: null,
          audience: { $in: ALL_ENFORCEMENT_AUDIENCES },
          ...scopeFilter,
          tenantId: actor.tenantId,
        },
        {
          orderBy: { updatedAt: 'desc' },
        },
      )
    }

    const audienceOrBranches: Array<FilterQuery<MfaEnforcementPolicy>> = []
    for (const { audience, allowed } of audienceFilters) {
      if (allowed === undefined || allowed === null) {
        audienceOrBranches.push({ audience })
      } else if (allowed.length === 0) {
        audienceOrBranches.push({ audience, organizationId: null })
      } else {
        audienceOrBranches.push(
          { audience, organizationId: null },
          { audience, organizationId: { $in: [...allowed] } },
        )
      }
    }

    return this.em.find(
      MfaEnforcementPolicy,
      {
        deletedAt: null,
        ...scopeFilter,
        tenantId: actor.tenantId,
        $or: audienceOrBranches,
      },
      {
        orderBy: { updatedAt: 'desc' },
      },
    )
  }

  private resolveAudienceAllowedOrganizationIds(
    actor: EnforcementActorContext,
    audience: EnforcementAudience,
  ): readonly string[] | null | undefined {
    if (actor.allowedOrganizationIdsByAudience) {
      if (Object.prototype.hasOwnProperty.call(actor.allowedOrganizationIdsByAudience, audience)) {
        return actor.allowedOrganizationIdsByAudience[audience]
      }
      return actor.allowedOrganizationIds ?? []
    }
    return actor.allowedOrganizationIds
  }

  private buildOrganizationFilter(
    allowedOrganizationIds: readonly string[] | null | undefined,
  ) {
    if (allowedOrganizationIds === undefined || allowedOrganizationIds === null) {
      return {}
    }
    if (allowedOrganizationIds.length === 0) {
      return { organizationId: null }
    }
    return {
      $or: [
        { organizationId: null },
        { organizationId: { $in: [...allowedOrganizationIds] } },
      ],
    }
  }

  async getComplianceReport(
    scope: EnforcementScope,
    scopeId?: string,
    actor?: EnforcementActorContext,
  ): Promise<ComplianceReport> {
    const { tenantId, organizationId } = this.resolveScopeFilters(scope, scopeId)
    this.assertActorOwnsScopeFilters(actor, scope, tenantId)
    const users = await this.em.find(User, {
      deletedAt: null,
      ...(tenantId ? { tenantId } : {}),
      ...(organizationId ? { organizationId } : {}),
    })

    return this.buildComplianceReport(
      users.map((user) => user.id),
      PrincipalType.USER,
      await this.findPolicyByScope(scope, tenantId, organizationId, EnforcementAudience.BACKOFFICE),
    )
  }

  async getPortalComplianceReport(
    scope: EnforcementScope,
    scopeId: string | undefined,
    customerUsers: CustomerComplianceUserSource | null,
    actor?: EnforcementActorContext,
  ): Promise<ComplianceReport> {
    const { tenantId, organizationId } = this.resolveScopeFilters(scope, scopeId)
    this.assertActorOwnsScopeFilters(actor, scope, tenantId)
    if (!customerUsers?.isAvailable()) {
      return { total: 0, enrolled: 0, pending: 0, overdue: 0 }
    }

    const customerUserIds = await customerUsers.listActiveCustomerUserIds({
      tenantId: tenantId ?? null,
      organizationId: organizationId ?? null,
    })

    return this.buildComplianceReport(
      customerUserIds,
      PrincipalType.CUSTOMER_USER,
      await this.findPolicyByScope(scope, tenantId, organizationId, EnforcementAudience.PORTAL),
    )
  }

  private async buildComplianceReport(
    principalIds: string[],
    principalType: PrincipalType,
    policy: MfaEnforcementPolicy | null,
  ): Promise<ComplianceReport> {
    const total = principalIds.length
    if (total === 0) {
      return { total: 0, enrolled: 0, pending: 0, overdue: 0 }
    }

    const methodFilter = this.buildAllowedMethodsFilter(policy?.allowedMethods ?? null)
    const methods = await this.em.find(UserMfaMethod, {
      principalType,
      userId: { $in: principalIds },
      isActive: true,
      deletedAt: null,
      ...methodFilter,
    })

    const enrolledUserIds = new Set(methods.map((method) => method.userId))
    const enrolled = enrolledUserIds.size
    const unenrolled = Math.max(0, total - enrolled)

    const now = Date.now()
    const overdue = isEnforcementDeadlineOverdue(policy?.enforcementDeadline, now) ? unenrolled : 0
    const pending = Math.max(0, unenrolled - overdue)

    return {
      total,
      enrolled,
      pending,
      overdue,
    }
  }

  /**
   * @deprecated Since 0.6 — pass an {@link MfaEnforcementAuthScope} so the policy
   *   write is enforced against the caller's actual tenant/organization scope
   *   rather than caller-supplied body fields. The no-scope overload now treats
   *   the caller as a non-superadmin with unknown tenant and rejects every write
   *   with 403; it will be removed in a future release.
   */
  async createPolicy(
    data: EnforcementPolicyInput,
    adminId: string,
  ): Promise<MfaEnforcementPolicy>
  async createPolicy(
    data: EnforcementPolicyInput,
    adminId: string,
    scope: MfaEnforcementAuthScope,
  ): Promise<MfaEnforcementPolicy>
  async createPolicy(
    data: EnforcementPolicyInput,
    adminId: string,
    scope?: MfaEnforcementAuthScope,
  ): Promise<MfaEnforcementPolicy> {
    const normalized = this.normalizePolicyInput(data)
    const audience = data.audience ?? EnforcementAudience.BACKOFFICE
    const effectiveScope: MfaEnforcementAuthScope = scope ?? { tenantId: null, isSuperAdmin: false }
    this.assertCreatePolicyScope(normalized, effectiveScope)
    this.assertAllowedMethodsSupported(audience, data.allowedMethods ?? null)


    const existing = await this.findPolicyByScope(
      normalized.scope,
      normalized.tenantId ?? undefined,
      normalized.organizationId ?? undefined,
      audience,
    )

    if (existing) {
      existing.isEnforced = normalized.isEnforced
      existing.allowedMethods = normalized.allowedMethods
      existing.enforcementDeadline = normalized.enforcementDeadline
      existing.enforcedBy = adminId
      existing.updatedAt = new Date()
      await this.em.flush()

      await emitSecurityEvent('security.enforcement.updated', {
        adminId,
        policyId: existing.id,
        scope: existing.scope,
        audience: existing.audience ?? audience,
      })
      await this.emitDeadlineReminderRequest(existing.id)
      return existing
    }

    const now = new Date()
    const policy = this.em.create(MfaEnforcementPolicy, {
      audience,
      scope: normalized.scope,
      tenantId: normalized.tenantId,
      organizationId: normalized.organizationId,
      isEnforced: normalized.isEnforced,
      allowedMethods: normalized.allowedMethods,
      enforcementDeadline: normalized.enforcementDeadline,
      enforcedBy: adminId,
      createdAt: now,
      updatedAt: now,
    })
    this.em.persist(policy)
    await this.em.flush()

    await emitSecurityEvent('security.enforcement.created', {
      adminId,
      policyId: policy.id,
      scope: policy.scope,
      audience: policy.audience ?? audience,
    })
    await this.emitDeadlineReminderRequest(policy.id)
    return policy
  }

  /**
   * @deprecated Since 0.6 — pass an {@link MfaEnforcementAuthScope} so the policy
   *   update is enforced against the caller's actual tenant/organization scope
   *   rather than caller-supplied body fields. The no-scope overload now treats
   *   the caller as a non-superadmin with unknown tenant and rejects every write
   *   with 403; it will be removed in a future release.
   */
  async updatePolicy(
    id: string,
    data: UpdateEnforcementPolicyInput,
    adminId: string,
  ): Promise<MfaEnforcementPolicy>
  async updatePolicy(
    id: string,
    data: UpdateEnforcementPolicyInput,
    adminId: string,
    scope: MfaEnforcementAuthScope,
  ): Promise<MfaEnforcementPolicy>
  async updatePolicy(
    id: string,
    data: UpdateEnforcementPolicyInput,
    adminId: string,
    scope?: MfaEnforcementAuthScope,
  ): Promise<MfaEnforcementPolicy> {
    const effectiveScope: MfaEnforcementAuthScope = scope ?? { tenantId: null, isSuperAdmin: false }

    const policy = await this.em.findOne(MfaEnforcementPolicy, {
      id,
      audience: { $in: ALL_ENFORCEMENT_AUDIENCES },
      deletedAt: null,
    })
    if (!policy) {
      throw new MfaEnforcementServiceError('Enforcement policy not found', 404)
    }
    const audience = policy.audience ?? EnforcementAudience.BACKOFFICE
    if (data.audience !== undefined && data.audience !== audience) {
      throw new MfaEnforcementServiceError(ENFORCEMENT_AUDIENCE_IMMUTABLE_MESSAGE, 400)
    }

    const mergedInput = this.normalizePolicyInput({
      scope: data.scope ?? policy.scope,
      tenantId: data.tenantId ?? policy.tenantId ?? undefined,
      organizationId: data.organizationId ?? policy.organizationId ?? undefined,
      isEnforced: data.isEnforced ?? policy.isEnforced,
      allowedMethods: data.allowedMethods === undefined ? (policy.allowedMethods ?? null) : data.allowedMethods,
      enforcementDeadline:
        data.enforcementDeadline === undefined
          ? (policy.enforcementDeadline ?? null)
          : data.enforcementDeadline,
    })

    this.assertUpdatePolicyScope(policy, mergedInput, effectiveScope)
    this.assertAllowedMethodsSupported(
      audience,
      data.allowedMethods === undefined ? mergedInput.allowedMethods : data.allowedMethods,
    )

    if (
      mergedInput.scope !== policy.scope ||
      mergedInput.tenantId !== (policy.tenantId ?? null) ||
      mergedInput.organizationId !== (policy.organizationId ?? null)
    ) {
      const conflict = await this.findPolicyByScope(
        mergedInput.scope,
        mergedInput.tenantId ?? undefined,
        mergedInput.organizationId ?? undefined,
        audience,
      )
      if (conflict && conflict.id !== policy.id) {
        throw new MfaEnforcementServiceError('Enforcement policy already exists for this scope', 409)
      }
    }

    policy.scope = mergedInput.scope
    policy.tenantId = mergedInput.tenantId
    policy.organizationId = mergedInput.organizationId
    policy.isEnforced = mergedInput.isEnforced
    policy.allowedMethods = mergedInput.allowedMethods
    policy.enforcementDeadline = mergedInput.enforcementDeadline
    policy.enforcedBy = adminId
    policy.updatedAt = new Date()
    await this.em.flush()

    await emitSecurityEvent('security.enforcement.updated', {
      adminId,
      policyId: policy.id,
      scope: policy.scope,
      audience: policy.audience ?? audience,
    })
    await this.emitDeadlineReminderRequest(policy.id)
    return policy
  }

  /**
   * @deprecated Since 0.6 — pass an {@link MfaEnforcementAuthScope} so the policy
   *   delete is enforced against the caller's actual tenant/organization scope
   *   rather than the caller-supplied id alone. The no-scope overload now treats
   *   the caller as a non-superadmin with unknown tenant and rejects every delete
   *   with 403; it will be removed in a future release.
   */
  async deletePolicy(id: string): Promise<void>
  async deletePolicy(id: string, scope: MfaEnforcementAuthScope): Promise<void>
  async deletePolicy(id: string, scope?: MfaEnforcementAuthScope): Promise<void> {
    const effectiveScope: MfaEnforcementAuthScope = scope ?? { tenantId: null, isSuperAdmin: false }

    const policy = await this.em.findOne(MfaEnforcementPolicy, {
      id,
      audience: { $in: ALL_ENFORCEMENT_AUDIENCES },
      deletedAt: null,
    })
    if (!policy) {
      throw new MfaEnforcementServiceError('Enforcement policy not found', 404)
    }

    this.assertDeletePolicyScope(policy, effectiveScope)

    const now = new Date()
    policy.deletedAt = now
    policy.updatedAt = now
    await this.em.flush()
  }

  async checkUserCompliance(userId: string): Promise<UserCompliance> {
    const [row] = await this.em.execute<Array<{
      policies: unknown
      method_types: unknown
    }>>(`
      select coalesce((
               select jsonb_agg(jsonb_build_object(
                 'scope', policy.scope,
                 'isEnforced', policy.is_enforced,
                 'allowedMethods', policy.allowed_methods,
                 'deadlineMs', (extract(epoch from policy.enforcement_deadline) * 1000)::double precision
               ))
               from (
                 select distinct on (scope) scope, is_enforced, allowed_methods, enforcement_deadline
                 from mfa_enforcement_policies
                 where account.tenant_id is not null and deleted_at is null and audience = ? and (
                   (scope = ? and tenant_id = account.tenant_id and organization_id = account.organization_id)
                   or (scope = ? and tenant_id = account.tenant_id and organization_id is null)
                   or (scope = ? and tenant_id is null and organization_id is null)
                 )
                 order by scope, updated_at desc
               ) as policy
             ), '[]'::jsonb) as policies,
             coalesce((
               select jsonb_agg(distinct method.type)
               from user_mfa_methods as method
               where method.user_id = account.id
                 and method.principal_type = ?
                 and method.tenant_id = account.tenant_id
                 and method.is_active = true
                 and method.deleted_at is null
             ), '[]'::jsonb) as method_types
      from users as account
      where account.id = ? and account.deleted_at is null
    `, [
      EnforcementAudience.BACKOFFICE,
      EnforcementScope.ORGANISATION,
      EnforcementScope.TENANT,
      EnforcementScope.PLATFORM,
      PrincipalType.USER,
      userId,
    ])
    if (!row) {
      throw new MfaEnforcementServiceError('User not found', 404)
    }

    const effective = resolveEffectiveEnforcement(readCompliancePolicyLayers(row.policies))
    if (!effective.enforced) {
      return { compliant: true, enforced: false }
    }

    const methodTypes = readStringList(row.method_types)
    const allowedMethods = effective.allowedMethods
    const compliant = allowedMethods
      ? methodTypes.some((type) => allowedMethods.includes(type))
      : methodTypes.length > 0

    return {
      compliant,
      enforced: true,
      deadline: effective.enforcementDeadline ?? undefined,
    }
  }

  async getEffectivePolicyForUser(userId: string): Promise<MfaEnforcementPolicy | null> {
    const user = await this.findUserById(userId)
    if (!user) {
      throw new MfaEnforcementServiceError('User not found', 404)
    }
    if (!user.tenantId) return null

    return this.resolveEffectivePolicy(
      user.tenantId,
      user.organizationId ?? undefined,
      EnforcementAudience.BACKOFFICE,
    )
  }

  async resolveEffectivePolicy(
    tenantId: string,
    orgId?: string | null,
    audience: EnforcementAudience = EnforcementAudience.BACKOFFICE,
    em: EntityManager = this.em,
  ): Promise<MfaEnforcementPolicy | null> {
    if (audience === EnforcementAudience.PORTAL) {
      return resolveEffectivePortalPolicy(em, tenantId, orgId)
    }

    const effective = await resolveEffectiveBackofficeEnforcement(em, tenantId, orgId)
    return materializeEffectivePolicy(effective, audience)
  }

  async checkPrincipalCompliance(
    principalInput: string | MfaPrincipal,
    scope?: MfaPrincipalComplianceScope,
  ): Promise<UserCompliance> {
    const principal = toMfaPrincipal(principalInput)
    if (!isCustomerPrincipal(principal)) {
      return this.checkUserCompliance(principal.id)
    }
    if (!scope?.tenantId) {
      throw new MfaEnforcementServiceError('Tenant is required for portal MFA compliance', 400)
    }

    const policy = await this.resolveEffectivePolicy(
      scope.tenantId,
      scope.organizationId ?? undefined,
      EnforcementAudience.PORTAL,
    )
    if (!policy?.isEnforced) {
      return { compliant: true, enforced: false }
    }

    const enrolledCount = await this.em.count(UserMfaMethod, {
      ...principalFilter(principal),
      tenantId: scope.tenantId,
      isActive: true,
      deletedAt: null,
      ...this.buildAllowedMethodsFilter(policy.allowedMethods ?? null),
    })

    return {
      compliant: enrolledCount > 0,
      enforced: true,
      ...(policy.enforcementDeadline ? { deadline: policy.enforcementDeadline } : {}),
    }
  }

  private assertScopedOrganizationAccess(
    targetScope: EnforcementScope,
    targetOrganizationId: string | null,
    scope: MfaEnforcementAuthScope,
  ): void {
    if (scope.allowedOrganizationIds !== undefined) {
      if (scope.allowedOrganizationIds === null) return
      if (targetScope === EnforcementScope.TENANT) {
        throw new MfaEnforcementServiceError(
          'Tenant-wide security settings require access to all organizations.',
          403,
        )
      }
      if (
        targetScope === EnforcementScope.ORGANISATION
        && (!targetOrganizationId || !scope.allowedOrganizationIds.includes(targetOrganizationId))
      ) {
        throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
      }
      return
    }

    if (
      targetScope === EnforcementScope.ORGANISATION
      && scope.organizationId !== undefined
      && scope.organizationId !== null
      && targetOrganizationId !== scope.organizationId
    ) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }
  }

  private assertCreatePolicyScope(
    normalized: {
      scope: EnforcementScope
      tenantId: string | null
      organizationId: string | null
    },
    scope: MfaEnforcementAuthScope,
  ): void {
    if (scope.isSuperAdmin) return

    // Fail closed when the caller has no concrete tenant context. Mirrors the
    // MfaAdminService.loadUserForScope precedent — a missing scope.tenantId for
    // a non-superadmin means we cannot prove ownership of anything.
    if (!scope.tenantId) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    if (normalized.scope === EnforcementScope.PLATFORM) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    if (normalized.tenantId !== scope.tenantId) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    this.assertScopedOrganizationAccess(normalized.scope, normalized.organizationId, scope)
  }

  private assertUpdatePolicyScope(
    existing: MfaEnforcementPolicy,
    proposed: {
      scope: EnforcementScope
      tenantId: string | null
      organizationId: string | null
    },
    scope: MfaEnforcementAuthScope,
  ): void {
    if (scope.isSuperAdmin) return

    if (!scope.tenantId) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    if (
      existing.scope === EnforcementScope.PLATFORM
      || existing.tenantId !== scope.tenantId
    ) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    if (proposed.scope === EnforcementScope.PLATFORM) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    if (proposed.tenantId !== scope.tenantId) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    this.assertScopedOrganizationAccess(proposed.scope, proposed.organizationId, scope)
    this.assertScopedOrganizationAccess(existing.scope, existing.organizationId ?? null, scope)
  }

  private assertDeletePolicyScope(
    existing: MfaEnforcementPolicy,
    scope: MfaEnforcementAuthScope,
  ): void {
    if (scope.isSuperAdmin) return

    if (!scope.tenantId) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    if (
      existing.scope === EnforcementScope.PLATFORM
      || existing.tenantId !== scope.tenantId
    ) {
      throw new MfaEnforcementServiceError('Insufficient scope for enforcement policy', 403)
    }

    this.assertScopedOrganizationAccess(existing.scope, existing.organizationId ?? null, scope)
  }

  private async findPolicyByScope(
    scope: EnforcementScope,
    tenantId: string | undefined,
    organizationId: string | undefined,
    audience: EnforcementAudience,
    em: EntityManager = this.em,
  ): Promise<MfaEnforcementPolicy | null> {
    return findPolicyByScope(em, scope, tenantId, organizationId, audience)
  }

  private assertActorOwnsScopeFilters(
    actor: EnforcementActorContext | undefined,
    scope: EnforcementScope,
    tenantId: string | null | undefined,
  ): void {
    if (!actor || actor.isSuperAdmin) return
    if (scope === EnforcementScope.PLATFORM) {
      throw new MfaEnforcementServiceError(
        'Platform scope requires platform administrator privileges.',
        403,
      )
    }
    if (!tenantId || tenantId !== actor.tenantId) {
      throw new MfaEnforcementServiceError('Not authorized for the requested scope.', 403)
    }
  }

  private resolveScopeFilters(
    scope: EnforcementScope,
    scopeId?: string,
  ): { tenantId?: string; organizationId?: string } {
    if (scope === EnforcementScope.PLATFORM) {
      return {}
    }

    if (!scopeId) {
      throw new MfaEnforcementServiceError('scopeId is required for tenant and organisation scopes', 400)
    }

    if (scope === EnforcementScope.TENANT) {
      return { tenantId: scopeId }
    }

    const [tenantId, organizationId] = scopeId.split(':')
    if (!tenantId || !organizationId) {
      throw new MfaEnforcementServiceError(
        "organisation scopeId must use '<tenantId>:<organizationId>' format",
        400,
      )
    }

    return { tenantId, organizationId }
  }

  private normalizePolicyInput(data: {
    scope: EnforcementScope
    tenantId?: string | null
    organizationId?: string | null
    isEnforced?: boolean
    allowedMethods?: string[] | null
    enforcementDeadline?: Date | null
  }): {
    scope: EnforcementScope
    tenantId: string | null
    organizationId: string | null
    isEnforced: boolean
    allowedMethods: string[] | null
    enforcementDeadline: Date | null
  } {
    const isEnforced = data.isEnforced ?? true
    const allowedMethods = this.normalizeAllowedMethods(data.allowedMethods)
    const enforcementDeadline = data.enforcementDeadline ?? null

    if (data.scope === EnforcementScope.PLATFORM) {
      return {
        scope: data.scope,
        tenantId: null,
        organizationId: null,
        isEnforced,
        allowedMethods,
        enforcementDeadline,
      }
    }

    if (data.scope === EnforcementScope.TENANT) {
      if (!data.tenantId) {
        throw new MfaEnforcementServiceError('tenantId is required for tenant scope', 400)
      }
      return {
        scope: data.scope,
        tenantId: data.tenantId,
        organizationId: null,
        isEnforced,
        allowedMethods,
        enforcementDeadline,
      }
    }

    if (!data.tenantId || !data.organizationId) {
      throw new MfaEnforcementServiceError(
        'tenantId and organizationId are required for organisation scope',
        400,
      )
    }

    return {
      scope: data.scope,
      tenantId: data.tenantId,
      organizationId: data.organizationId,
      isEnforced,
      allowedMethods,
      enforcementDeadline,
    }
  }

  private normalizeAllowedMethods(allowedMethods?: string[] | null): string[] | null {
    return normalizeEnforcementAllowedMethods(allowedMethods)
  }

  private assertAllowedMethodsSupported(
    audience: EnforcementAudience,
    allowedMethods: string[] | null,
  ): void {
    const unsupported = findUnsupportedEnforcementAllowedMethods(
      audience,
      allowedMethods,
      this.mfaProviderRegistry,
    )
    if (unsupported.length > 0) {
      const denial = buildUnsupportedAllowedMethodsError(audience, unsupported)
      throw new MfaEnforcementServiceError(denial.code, 400, denial)
    }
  }

  private buildAllowedMethodsFilter(
    allowedMethods?: string[] | null,
  ): { type?: { $in: string[] } } {
    if (!allowedMethods || allowedMethods.length === 0) {
      return {}
    }
    return { type: { $in: allowedMethods } }
  }

  private async findUserById(userId: string): Promise<User | null> {
    return findOneWithDecryption(this.em, User, { id: userId, deletedAt: null }, undefined, {})
  }

  private async emitDeadlineReminderRequest(policyId: string): Promise<void> {
    await emitSecurityEvent('security.enforcement.deadline_reminder_requested', {
      policyId,
    })
  }
}

export default MfaEnforcementService
