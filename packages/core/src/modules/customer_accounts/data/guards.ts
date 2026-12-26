import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryNormalizeHostname } from '@open-mercato/core/modules/customer_accounts/lib/hostname'
import type { DomainMappingService } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
import { DOMAIN_LIMIT_MESSAGE, DOMAIN_UNAVAILABLE_MESSAGE, MAX_DOMAINS_PER_ORG } from '../lib/domainMappingLifecycle'

async function resolveDomainMappingService(): Promise<DomainMappingService | null> {
  try {
    const scoped = getRequestScopeContainer()
    if (scoped) {
      return scoped.resolve<DomainMappingService>('domainMappingService')
    }
    const container = await createRequestContainer()
    return container.resolve<DomainMappingService>('domainMappingService')
  } catch {
    return null
  }
}

const DOMAIN_MAPPING_ENTITY = 'customer_accounts.domain_mapping'
const HOSTNAME_UNIQUE_GUARD_ID = 'customer_accounts.domain_mapping.hostname-unique'
const ORG_LIMIT_GUARD_ID = 'customer_accounts.domain_mapping.org-limit'

function readHostnameField(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload || typeof payload !== 'object') return null
  const raw = (payload as Record<string, unknown>).hostname
  return typeof raw === 'string' ? raw : null
}

function readOrgIdField(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload || typeof payload !== 'object') return null
  const raw = (payload as Record<string, unknown>).organizationId ?? (payload as Record<string, unknown>).organization_id
  return typeof raw === 'string' ? raw : null
}

const hostnameFormatGuard: MutationGuard = {
  id: 'customer_accounts.domain_mapping.hostname-format',
  targetEntity: DOMAIN_MAPPING_ENTITY,
  operations: ['create'],
  priority: 10,

  async validate(input) {
    const raw = readHostnameField(input.mutationPayload)
    if (!raw) {
      return { ok: false, status: 422, message: 'Hostname is required' }
    }
    const normalized = tryNormalizeHostname(raw)
    if (!normalized) {
      return {
        ok: false,
        status: 422,
        message: 'Hostname is not a valid DNS name (must be at least two labels, ASCII or IDN)',
      }
    }
    return {
      ok: true,
      modifiedPayload: { hostname: normalized },
    }
  },
}

const hostnameUniqueGuard: MutationGuard = {
  id: HOSTNAME_UNIQUE_GUARD_ID,
  targetEntity: DOMAIN_MAPPING_ENTITY,
  operations: ['create'],
  priority: 20,

  async validate(input) {
    const raw = readHostnameField(input.mutationPayload)
    if (!raw) return { ok: true }
    const hostname = tryNormalizeHostname(raw)
    if (!hostname) return { ok: true }

    const service = await resolveDomainMappingService()
    if (!service) return { ok: true }

    const existing = await service.resolveByHostname(hostname)
    if (!existing) return { ok: true }

    // Intentionally tenant-agnostic message: do not disclose whether the
    // collision is intra-tenant or cross-tenant. Distinguishing them would
    // let any caller probe deployment-wide hostname registration.
    const sameOrg = existing.organizationId === readOrgIdField(input.mutationPayload)
    if (existing.tenantId !== input.tenantId || !sameOrg) {
      const { translate } = await resolveTranslations()
      const message = translate(
        'customer_accounts.domainMapping.alreadyClaimed',
        DOMAIN_UNAVAILABLE_MESSAGE,
      )
      return {
        ok: false,
        status: 409,
        message,
        body: {
          ok: false,
          error: message,
          guardId: HOSTNAME_UNIQUE_GUARD_ID,
        },
      }
    }
    return { ok: true }
  },
}

const orgLimitGuard: MutationGuard = {
  id: ORG_LIMIT_GUARD_ID,
  targetEntity: DOMAIN_MAPPING_ENTITY,
  operations: ['create'],
  priority: 30,

  async validate(input) {
    const orgId = readOrgIdField(input.mutationPayload) ?? input.organizationId
    if (!orgId) {
      return { ok: false, status: 422, message: 'Organization is required' }
    }

    const service = await resolveDomainMappingService()
    if (!service) return { ok: true }

    const existing = await service.findByOrganization(orgId, { tenantId: input.tenantId })
    if (existing.length >= MAX_DOMAINS_PER_ORG) {
      const { translate } = await resolveTranslations()
      const message = translate(
        'customer_accounts.domainMapping.registrationLimit',
        DOMAIN_LIMIT_MESSAGE,
        { limit: MAX_DOMAINS_PER_ORG },
      )
      return {
        ok: false,
        status: 409,
        message,
        body: {
          ok: false,
          error: message,
          guardId: ORG_LIMIT_GUARD_ID,
        },
      }
    }
    return { ok: true }
  },
}

// Mirrors the in-progress-lock pattern used by other modules' update/delete
// guards: ensure the target record exists and belongs to the caller's tenant
// before any destructive or lifecycle-changing mutation runs. Verification
// and health-check endpoints invoke this via operation: 'update' since they
// transition the record's lifecycle status.
const recordScopeGuard: MutationGuard = {
  id: 'customer_accounts.domain_mapping.record-scope',
  targetEntity: DOMAIN_MAPPING_ENTITY,
  operations: ['update', 'delete'],
  priority: 10,

  async validate(input) {
    const resourceId = input.resourceId
    if (!resourceId) {
      return { ok: false, status: 422, message: 'Domain mapping id is required' }
    }

    const service = await resolveDomainMappingService()
    if (!service) return { ok: true }

    const record = await service.findById(resourceId, { tenantId: input.tenantId })
    if (!record) {
      return { ok: false, status: 404, message: 'Domain mapping not found' }
    }
    return { ok: true }
  },
}

export const guards: MutationGuard[] = [
  hostnameFormatGuard,
  hostnameUniqueGuard,
  orgLimitGuard,
  recordScopeGuard,
]
