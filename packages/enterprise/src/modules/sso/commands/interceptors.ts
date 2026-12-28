import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CommandInterceptor } from '@open-mercato/shared/lib/commands/command-interceptor'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { SsoConfig } from '../data/entities'
import { isDomainOwnershipEnforced } from '../lib/domain-ownership'
import { findEligibleConfigForDomain } from '../lib/domain-proofs'
import { normalizeDomain } from '../lib/domains'

type SelfEmailChange = {
  userId: string
  email: string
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
  const separatorIndex = email.lastIndexOf('@')
  if (separatorIndex < 0) return null
  const domain = normalizeDomain(email.slice(separatorIndex + 1))
  return domain.length > 0 ? domain : null
}

function readScopeId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

async function isDomainClaimedByActiveSsoConfig(
  em: EntityManager,
  domain: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<boolean> {
  if (!tenantId && !organizationId) return false
  if (isDomainOwnershipEnforced()) {
    const config = await findEligibleConfigForDomain(em, { domain })
    if (!config) return false
    return (tenantId !== null && (config.tenantId ?? null) === tenantId)
      || (organizationId !== null && config.organizationId === organizationId)
  }

  const scopes: FilterQuery<SsoConfig>[] = []
  if (tenantId) scopes.push({ tenantId })
  if (organizationId) scopes.push({ organizationId })

  const configs = await findWithDecryption(
    em,
    SsoConfig,
    { isActive: true, deletedAt: null, $or: scopes },
    undefined,
    { tenantId, organizationId: null },
  )
  return configs.some((config) =>
    (config.allowedDomains ?? []).some((allowedDomain) => normalizeDomain(allowedDomain) === domain),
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

      const claimed = await isDomainClaimedByActiveSsoConfig(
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
