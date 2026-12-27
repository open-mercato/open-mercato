import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandInterceptor } from '@open-mercato/shared/lib/commands/command-interceptor'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { normalizeDomain } from '../lib/domains'

type SelfEmailChange = {
  userId: string
  email: string
}

type SsoInterceptorDatabase = {
  organizations: {
    id: string
    tenant_id: string | null
    deleted_at: Date | null
  }
  sso_configs: {
    tenant_id: string | null
    organization_id: string
    allowed_domains: string[] | null
    deleted_at: Date | null
  }
}

function isSameUserId(candidateId: unknown, actorUserId: string): boolean {
  return typeof candidateId === 'string' && candidateId.toLowerCase() === actorUserId.toLowerCase()
}

function readSelfEmailChange(input: unknown, actorUserId: string | null | undefined): SelfEmailChange | null {
  if (!actorUserId || !input || typeof input !== 'object') return null
  const candidate = input as { id?: unknown; email?: unknown }
  if (!isSameUserId(candidate.id, actorUserId) || typeof candidate.email !== 'string') return null
  return { userId: actorUserId, email: candidate.email }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function readEmailDomain(email: string): string | null {
  const trimmed = email.trim()
  if (/\s/.test(trimmed)) return null
  const separatorIndex = trimmed.lastIndexOf('@')
  if (separatorIndex <= 0 || trimmed.indexOf('@') !== separatorIndex) return null
  const domain = normalizeDomain(trimmed.slice(separatorIndex + 1))
  return domain.length > 0 ? domain : null
}

function readScopeId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

async function isDomainClaimedBySsoConfig(
  em: EntityManager,
  domain: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<boolean> {
  if (!tenantId && !organizationId) return false

  const db = em.getKysely<SsoInterceptorDatabase>()
  let resolvedTenantId = tenantId
  if (!resolvedTenantId && organizationId) {
    const orgRow = await db
      .selectFrom('organizations')
      .select('tenant_id')
      .where('id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    resolvedTenantId = readScopeId(orgRow?.tenant_id)
  }

  const scopedOrgIds = new Set<string>()
  if (organizationId) scopedOrgIds.add(organizationId)
  if (resolvedTenantId) {
    const tenantOrgs = await db
      .selectFrom('organizations')
      .select('id')
      .where('tenant_id', '=', resolvedTenantId)
      .where('deleted_at', 'is', null)
      .execute()
    for (const org of tenantOrgs) {
      if (org.id) scopedOrgIds.add(org.id)
    }
  }

  const orgIds = Array.from(scopedOrgIds)
  if (!resolvedTenantId && orgIds.length === 0) return false

  const configs = await db
    .selectFrom('sso_configs')
    .select('allowed_domains')
    .where('deleted_at', 'is', null)
    .where((eb) => {
      const predicates = []
      if (resolvedTenantId) predicates.push(eb('tenant_id', '=', resolvedTenantId))
      if (orgIds.length > 0) predicates.push(eb('organization_id', 'in', orgIds))
      return eb.or(predicates)
    })
    .execute()

  return configs.some((config) =>
    Array.isArray(config.allowed_domains)
    && config.allowed_domains.some(
      (allowedDomain) => typeof allowedDomain === 'string' && normalizeDomain(allowedDomain) === domain,
    ),
  )
}

export const interceptors: CommandInterceptor[] = [
  {
    id: 'sso.block-self-email-change-into-sso-domain',
    targetCommand: 'auth.users.update',
    priority: 20,
    async beforeExecute(input, context) {
      const auth = context.auth
      if (!auth || auth.isApiKey) return
      const change = readSelfEmailChange(input, auth.sub)
      if (!change) return

      const domain = readEmailDomain(change.email)
      if (!domain) return

      // Forked so the guard's reads stay out of the unit of work the update command flushes.
      const em = (context.container.resolve('em') as EntityManager).fork()
      const actorTenantId = readScopeId(auth.actorTenantId) ?? auth.tenantId ?? null
      const actorOrganizationId = readScopeId(auth.actorOrgId) ?? auth.orgId ?? null
      const user = await findOneWithDecryption(
        em,
        User,
        { id: change.userId, deletedAt: null },
        undefined,
        { tenantId: actorTenantId, organizationId: actorOrganizationId },
      )
      if (!user) return
      if (normalizeEmail(String(user.email ?? '')) === normalizeEmail(change.email)) return

      const claimed = await isDomainClaimedBySsoConfig(
        em,
        domain,
        readScopeId(user.tenantId),
        readScopeId(user.organizationId),
      )
      if (!claimed) return

      const { translate } = await resolveTranslations()
      const message = translate(
        'sso.errors.profileEmailDomainManaged',
        'Email addresses in this domain are managed by your organization’s single sign-on. Ask an administrator to change your email address.',
      )
      return {
        ok: false,
        status: 403,
        message,
        body: { error: message, issues: [{ path: ['email'], message }] },
      }
    },
  },
]

export default interceptors
