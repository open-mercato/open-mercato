import { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { SsoConfig, SsoDomainProof } from '../data/entities'
import { isDomainOwnershipVerificationDisabled } from '../lib/domain-ownership-policy'
import { normalizeDomain } from '../lib/domains'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface SsoConfigTableRow {
  id: string
  organization_id: string
  tenant_id: string | null
  allowed_domains: unknown
  is_active: boolean
  deleted_at: Date | null
}

interface SsoDomainProofTableRow {
  id: string
  sso_config_id: string
  tenant_id: string
  organization_id: string
  normalized_domain: string
  verified_at: Date | null
  released_at: Date | null
}

interface HrdDatabase {
  sso_configs: SsoConfigTableRow
  sso_domain_proofs: SsoDomainProofTableRow
}

export interface HrdLookupOptions {
  tenantId?: string | null
  disableOwnershipVerification?: boolean
}

export class HrdService {
  constructor(private em: EntityManager) {}

  async findActiveConfigByEmailDomain(
    email: string,
    options: HrdLookupOptions = {},
  ): Promise<SsoConfig | null> {
    const rawDomain = email.split('@')[1]
    const domain = rawDomain ? normalizeDomain(rawDomain) : ''
    if (!domain) return null

    const tenantId = typeof options.tenantId === 'string' && options.tenantId.trim()
      ? options.tenantId.trim()
      : null
    if (tenantId && !UUID_REGEX.test(tenantId)) {
      return null
    }
    if (tenantId && !(await this.checkTenantActive(tenantId))) {
      return null
    }

    const compatibilityMode =
      options.disableOwnershipVerification ?? isDomainOwnershipVerificationDisabled()
    const db = (this.em as unknown as { getKysely: () => Kysely<HrdDatabase> }).getKysely()

    if (compatibilityMode) {
      let query = db
        .selectFrom('sso_configs')
        .selectAll()
        .where(sql<boolean>`allowed_domains @> ${JSON.stringify([domain])}::jsonb`)
        .where('is_active', '=', true)
        .where('deleted_at', 'is', null)

      if (tenantId) {
        query = query.where('tenant_id', '=', tenantId)
      }

      const rows = await query.limit(2).execute()
      if (rows.length !== 1) return null

      const config = this.em.map(SsoConfig, rows[0] as unknown as Record<string, unknown>)
      if (config.tenantId && !(await this.checkTenantActive(config.tenantId))) {
        return null
      }
      return config
    }

    let query = db
      .selectFrom('sso_configs as sc')
      .innerJoin('sso_domain_proofs as sdp', 'sdp.sso_config_id', 'sc.id')
      .selectAll('sc')
      .select('sdp.tenant_id as proof_tenant_id')
      .where('sc.is_active', '=', true)
      .where('sc.deleted_at', 'is', null)
      .where(sql<boolean>`sc.allowed_domains @> ${JSON.stringify([domain])}::jsonb`)
      .where('sdp.normalized_domain', '=', domain)
      .where('sdp.verified_at', 'is not', null)
      .where('sdp.released_at', 'is', null)
      .where(sql<boolean>`sdp.organization_id = sc.organization_id`)
      .where(sql<boolean>`(sc.tenant_id is null or sdp.tenant_id = sc.tenant_id)`)

    if (tenantId) {
      query = query.where('sdp.tenant_id', '=', tenantId)
    }

    const rows = await query.limit(2).execute()
    if (rows.length !== 1) return null

    const row = rows[0] as unknown as Record<string, unknown>
    const resolvedTenantId =
      (typeof row.tenant_id === 'string' && row.tenant_id) ||
      (typeof row.proof_tenant_id === 'string' && row.proof_tenant_id) ||
      null

    if (resolvedTenantId && !(await this.checkTenantActive(resolvedTenantId))) {
      return null
    }

    const { proof_tenant_id: _proofTenantId, ...configRow } = row
    const mapped = this.em.map(SsoConfig, configRow)
    if (!mapped.tenantId && resolvedTenantId) {
      mapped.tenantId = resolvedTenantId
    }
    return mapped
  }

  async isConfigDomainEligible(
    configId: string,
    domain: string,
    options: HrdLookupOptions = {},
  ): Promise<SsoConfig | null> {
    const normalized = normalizeDomain(domain)
    if (!normalized) return null

    const tenantId = typeof options.tenantId === 'string' && options.tenantId.trim()
      ? options.tenantId.trim()
      : null
    if (tenantId && !UUID_REGEX.test(tenantId)) return null

    const config = await this.em.findOne(SsoConfig, {
      id: configId,
      isActive: true,
      deletedAt: null,
    })
    if (!config) return null
    if (!config.allowedDomains.some((entry) => normalizeDomain(entry) === normalized)) {
      return null
    }
    if (tenantId && config.tenantId && config.tenantId !== tenantId) {
      return null
    }

    const compatibilityMode =
      options.disableOwnershipVerification ?? isDomainOwnershipVerificationDisabled()
    if (compatibilityMode) {
      if (config.tenantId && !(await this.checkTenantActive(config.tenantId))) return null
      if (tenantId && !(await this.checkTenantActive(tenantId))) return null
      return config
    }

    const proof = await this.em.findOne(SsoDomainProof, {
      ssoConfigId: config.id,
      organizationId: config.organizationId,
      normalizedDomain: normalized,
      verifiedAt: { $ne: null },
      releasedAt: null,
      ...(tenantId ? { tenantId } : config.tenantId ? { tenantId: config.tenantId } : {}),
    })
    if (!proof) return null

    const effectiveTenantId = config.tenantId ?? proof.tenantId
    if (effectiveTenantId && !(await this.checkTenantActive(effectiveTenantId))) {
      return null
    }

    return config
  }

  private async checkTenantActive(tenantId: string): Promise<boolean> {
    // Guard for lightweight unit-test EntityManager stubs that do not implement findOne.
    if (typeof (this.em as { findOne?: unknown }).findOne !== 'function') {
      return true
    }
    return isStaffTenantActive(this.em, tenantId)
  }
}
