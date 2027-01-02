import { aiTools } from '../ai-tools'
import { searchConfig as salesSearchConfig } from '@open-mercato/core/modules/sales/search'
import type { SearchBuildContext, SearchEntityConfig } from '@open-mercato/shared/modules/search'
import type { AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { prepareQueryRowAccess } from '@open-mercato/shared/lib/query/row-access'

const HOME_ORG_ID = '20000000-0000-4000-8000-000000000001'
const ALLOWED_ORG_ID = '20000000-0000-4000-8000-000000000002'
const OTHER_ALLOWED_ORG_ID = '20000000-0000-4000-8000-000000000003'

const getTool = aiTools.find((t) => t.name === 'search_get')
if (!getTool) throw new Error('search_get tool not found in aiTools — was it renamed?')

const PERSON_CONFIG = {
  aclFeatures: ['customers.people.view'],
  fieldPolicy: {
    searchable: ['first_name', 'last_name'],
    hashOnly: ['primary_email', 'cf:primary_phone', 'cf_work_email'],
    excluded: ['ssn', 'cf_date_of_birth', 'cf:tax_id'],
  },
}

function makeCtx(
  record: Record<string, unknown> | undefined,
  overrides: {
    userFeatures?: string[]
    isSuperAdmin?: boolean
    userId?: string | null
    organizationId?: string | null
    orgScope?: { em: unknown; rbacService: unknown }
  } = {},
) {
  const items = record ? [record] : []
  const mockQuery = jest.fn().mockResolvedValue({ items, total: items.length })
  const searchIndexer = {
    getEntityConfig: (entityId: string) =>
      entityId === 'customers:customer_person_profile' ? PERSON_CONFIG : undefined,
    getAllEntityConfigs: () => [{ entityId: 'customers:customer_person_profile', ...PERSON_CONFIG }],
  }
  const ctx = {
    tenantId: 'tenant-1',
    organizationId: overrides.organizationId !== undefined ? overrides.organizationId : HOME_ORG_ID,
    userId: overrides.userId !== undefined ? overrides.userId : 'user-1',
    userFeatures: overrides.userFeatures ?? ['customers.people.view'],
    isSuperAdmin: overrides.isSuperAdmin ?? false,
    container: {
      resolve: (name: string) => {
        if (name === 'searchIndexer') return searchIndexer
        if (name === 'em') {
          if (overrides.orgScope) return overrides.orgScope.em
          throw new Error('em not mocked')
        }
        if (name === 'rbacService') {
          if (overrides.orgScope) return overrides.orgScope.rbacService
          return { loadAcl: async () => ({ isSuperAdmin: overrides.isSuperAdmin ?? false, features: ['customers.people.view'], organizations: null }) }
        }
        return { query: mockQuery }
      },
    },
  }
  return { ctx, mockQuery }
}

/**
 * Builds a real `em`/`rbacService` pair so `resolveActorOrganizationScope`
 * (issue #7808) runs the full `resolveOrganizationScopeForRequest` resolution
 * instead of its no-DI fallback — needed to assert the organization
 * allowlist is actually enforced (not just the caller's single current org).
 */
function makeOrgScopeResolver(options: { aclOrganizations: string[] | null; isSuperAdmin?: boolean; knownOrgIds?: string[] }) {
  const em = {
    find: jest.fn(async (_entity: unknown, filter: { id?: { $in: string[] } }) => {
      const ids = filter?.id?.$in ?? []
      const known = new Set(options.knownOrgIds ?? [HOME_ORG_ID, ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID])
      return ids.filter((id) => known.has(id)).map((id) => ({ id, descendantIds: [] }))
    }),
  }
  const acl = {
    isSuperAdmin: options.isSuperAdmin ?? false,
    features: ['customers.people.view'],
    organizations: options.aclOrganizations,
  }
  const rbacService = {
    loadAcl: jest.fn(async () => acl),
    loadOrganizationAcls: jest.fn(async (_user, _tenant, ids: string[] | null) =>
      new Map((ids ?? [null]).map((id) => [id, acl])),
    ),
  }
  return { em, rbacService }
}


function governingHook() {
  const hook: AccessScopeQueryHook = {
    governs: (entityId) => entityId.startsWith('customers:'),
    decide: jest.fn(async (_entityId, subject) => subject.kind === 'principal' && subject.userId === 'user-1'
      ? { kind: 'unrestricted' as const }
      : { kind: 'deny' as const, reason: 'not-the-caller' }),
  }
  return hook
}

function governedQuery(hook: AccessScopeQueryHook, items: Array<Record<string, unknown>>) {
  return async (entityId: string, options: QueryOptions) => {
    const access = await prepareQueryRowAccess(hook, entityId, options)
    if (access?.rootDenied) return { items: [], total: 0 }
    return { items, total: items.length }
  }
}

describe('search_get tool', () => {
  it('denies callers holding only search.view without the per-entity view feature', async () => {
    const { ctx, mockQuery } = makeCtx(
      { id: 'rec-1', first_name: 'Jane', ssn: '123-45-6789' },
      { userFeatures: ['search.view'] },
    )

    await expect(
      getTool.handler({ entityType: 'customers:customer_person_profile', recordId: 'rec-1' }, ctx),
    ).rejects.toThrow(/Insufficient permissions/)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('returns the record for callers holding the per-entity view feature', async () => {
    const { ctx, mockQuery } = makeCtx({ id: 'rec-1', first_name: 'Jane', last_name: 'Doe' })

    const result = await getTool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
      ctx,
    ) as { found: boolean; record: Record<string, unknown> }
    expect(result.found).toBe(true)
    expect(result.record.first_name).toBe('Jane')
    expect(mockQuery).toHaveBeenCalled()
  })

  it('strips hashOnly and excluded (PII) fields from the returned record', async () => {
    const { ctx } = makeCtx({
      id: 'rec-1',
      first_name: 'Jane',
      primary_email: 'jane@example.com',
      primary_phone: '+1555',
      ssn: '123-45-6789',
      date_of_birth: '1990-01-01',
    })

    const result = await getTool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
      ctx,
    ) as { record: Record<string, unknown> }
    expect(result.record.first_name).toBe('Jane')
    expect(result.record.id).toBe('rec-1')
    expect(result.record.primary_email).toBeUndefined()
    expect(result.record.primary_phone).toBeUndefined()
    expect(result.record.ssn).toBeUndefined()
    expect(result.record.date_of_birth).toBeUndefined()
  })

  describe.each(['cf_', 'cf:'])('custom fields with the %s prefix', (prefix) => {
    it.each([false, true])('matches bare and prefixed policies when isSuperAdmin is %s', async (isSuperAdmin) => {
      const rawRecord = Object.freeze({
        id: 'rec-1',
        first_name: 'Jane',
        primary_email: 'jane@example.com',
        primary_phone: '+1555',
        work_email: 'work@example.com',
        ssn: '123-45-6789',
        date_of_birth: '1990-01-01',
        tax_id: 'private-id',
        [`${prefix}primary_email`]: 'private@example.com',
        [`${prefix}primary_phone`]: '+1555',
        [`${prefix}work_email`]: 'work@example.com',
        [`${prefix}ssn`]: '987-65-4321',
        [`${prefix}date_of_birth`]: '1990-01-01',
        [`${prefix}tax_id`]: 'private-id',
        [`${prefix}cf_work_email`]: 'literal@example.com',
        [`${prefix}interests`]: ['reading', 'travel'],
        [`${prefix}score`]: 0,
        [`${prefix}subscribed`]: false,
        [`${prefix}notes`]: null,
        legacy_cf_ssn: 'undeclared field',
      })
      const { ctx } = makeCtx(rawRecord, { isSuperAdmin })

      const result = await getTool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
        ctx,
      ) as { record: Record<string, unknown>; customFields?: Record<string, unknown> }

      expect(result.record).toEqual({ id: 'rec-1', first_name: 'Jane' })
      expect(result.customFields).toEqual({
        interests: ['reading', 'travel'],
        score: 0,
        subscribed: false,
        notes: null,
      })
      expect(rawRecord[`${prefix}ssn`]).toBe('987-65-4321')
    })

    it('omits customFields when every custom field is sensitive', async () => {
      const { ctx } = makeCtx({
        id: 'rec-1',
        first_name: 'Jane',
        [`${prefix}primary_email`]: 'private@example.com',
        [`${prefix}ssn`]: '123-45-6789',
      })

      const result = await getTool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
        ctx,
      ) as { record: Record<string, unknown>; customFields?: Record<string, unknown> }

      expect(result.record).toEqual({ id: 'rec-1', first_name: 'Jane' })
      expect(result.customFields).toBeUndefined()
    })
  })

  describe('fields the owning module allows', () => {
    async function readRecord(
      record: Record<string, unknown>,
      config: Partial<SearchEntityConfig>,
      isSuperAdmin = false,
      entityType = 'customers:customer_person_profile',
    ) {
      const { ctx } = makeCtx(record, { isSuperAdmin })
      const entityConfig = { entityId: entityType, aclFeatures: ['customers.people.view'], ...config }
      const searchIndexer = { getEntityConfig: () => entityConfig, getAllEntityConfigs: () => [entityConfig] }
      const container = {
        resolve: (name: string) => (name === 'searchIndexer' ? searchIndexer : ctx.container.resolve(name)),
      }
      return await getTool.handler({ entityType, recordId: 'rec-1' }, { ...ctx, container }) as Record<string, unknown>
    }

    it.each([false, true])('returns identity and display data when nothing is declared (super admin: %s)', async (isSuperAdmin) => {
      const formatResult = jest.fn((context: SearchBuildContext) => ({
        title: String(context.record.quote_number),
        subtitle: String(context.customFields.stage),
        icon: 'file',
      }))
      const result = await readRecord(
        { id: 'rec-1', quote_number: 'Q-1', comments: 'internal', acceptance_token: 'digest', cf_stage: 'open' },
        { formatResult },
        isSuperAdmin,
      )

      expect(result).toMatchObject({ found: true, record: { id: 'rec-1' }, title: 'Q-1', subtitle: 'open' })
      expect(result.customFields).toBeUndefined()
      expect(JSON.stringify(result)).not.toMatch(/internal|digest/)
      expect(formatResult.mock.calls[0][0].queryEngine).toBeUndefined()
    })

    it('returns the document data of a sales order without its notes, addresses, contact data and metadata', async () => {
      const orderConfig = salesSearchConfig.entities.find(({ entityId }) => entityId === 'sales:sales_order')
      const documentData = {
        order_number: 'SO-1',
        status: 'confirmed',
        payment_status: 'paid',
        external_reference: 'EXT-1',
        customer_reference: 'PO-7',
        placed_at: '2026-01-02T00:00:00.000Z',
        currency_code: 'EUR',
        grand_total_gross_amount: '123.00',
        outstanding_amount: '0.00',
      }
      const result = await readRecord(
        {
          id: 'rec-1',
          ...documentData,
          comments: 'PRIVATE',
          internal_notes: 'PRIVATE',
          metadata: { value: 'PRIVATE' },
          billing_address_snapshot: { city: 'PRIVATE' },
          address_custom_values: { door: 'PRIVATE' },
          customer_snapshot: { contact: { primaryEmail: 'PRIVATE' } },
          customer_contact_id: 'PRIVATE',
        },
        { ...orderConfig, aclFeatures: ['customers.people.view'], formatResult: undefined },
        false,
        'sales:sales_order',
      )

      expect(result.record).toEqual({ id: 'rec-1', ...documentData })
      expect(JSON.stringify(result)).not.toContain('PRIVATE')
    })

    it('still returns the record when its display data cannot be built', async () => {
      const result = await readRecord(
        { id: 'rec-1', name: 'Quote' },
        { fieldPolicy: { searchable: ['name'] }, formatResult: () => { throw new Error('unavailable') } },
      )
      expect(result).toMatchObject({ found: true, record: { id: 'rec-1', name: 'Quote' } })
      expect(result).not.toHaveProperty('title')
    })

    it('returns no title when the module only has an ID to show', async () => {
      const result = await readRecord(
        { id: 'rec-1', name: 'Quote' },
        {
          fieldPolicy: { searchable: ['name'] },
          formatResult: () => ({ title: '6f1c1f0a-6a53-4c55-9a55-3b0f4f6f7c10', subtitle: 'Retail' }),
        },
      )
      expect(result).toMatchObject({ found: true, subtitle: 'Retail' })
      expect(result.title).toBeUndefined()
    })

    it('matches the field policy in both spellings and drops secret-looking fields', async () => {
      const result = await readRecord(
        { id: 'rec-1', name: 'Quote', gateway_settings: { mode: 'live' }, password_hash: 'digest', cf_portal_token: 'value', cf_region: 'EU' },
        { fieldPolicy: { searchable: ['name', 'password_hash'], excluded: ['gatewaySettings'] } },
      )
      expect(result.record).toEqual({ id: 'rec-1', name: 'Quote' })
      expect(result.customFields).toEqual({ region: 'EU' })
    })

    it('passes no withheld custom field to the display data of the module', async () => {
      const result = await readRecord(
        { id: 'rec-1', cf_region: 'EU', cf_margin: 'private', 'cf:api_token': 'value' },
        {
          fieldPolicy: { excluded: ['margin'] },
          formatResult: ({ customFields }) => ({ title: Object.entries(customFields).flat().join(' ') }),
        },
      )
      expect(result.title).toBe('region EU')
    })

    it('builds the record link from the stored record', async () => {
      const result = await readRecord(
        { id: 'rec-1', subject: 'Call', entity_id: 'company-1' },
        { fieldPolicy: { searchable: ['subject'] } },
        false,
        'customers:customer_activity',
      )
      expect(result.record).toEqual({ id: 'rec-1', subject: 'Call' })
      expect(result.url).toBe('/backend/customers/companies/company-1#activity-rec-1')
    })
  })

  it('honors wildcard grants and super admins', async () => {
    const wildcard = makeCtx({ id: 'rec-1', first_name: 'Jane' }, { userFeatures: ['*'] })
    const wildcardResult = await getTool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
      wildcard.ctx,
    ) as { found: boolean }
    expect(wildcardResult.found).toBe(true)

    const superAdmin = makeCtx({ id: 'rec-1', first_name: 'Jane' }, { userFeatures: [], isSuperAdmin: true })
    const superResult = await getTool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
      superAdmin.ctx,
    ) as { found: boolean }
    expect(superResult.found).toBe(true)
  })

  it('fails closed for entity types not configured for search', async () => {
    const { ctx, mockQuery } = makeCtx({ id: 'rec-1' })

    await expect(
      getTool.handler({ entityType: 'secret:unconfigured', recordId: 'rec-1' }, ctx),
    ).rejects.toThrow(/not configured for search/)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('throws when tenantId is missing', async () => {
    const { ctx } = makeCtx({ id: 'rec-1' })
    const noTenantCtx = { ...ctx, tenantId: null }

    await expect(
      getTool.handler({ entityType: 'customers:customer_person_profile', recordId: 'rec-1' }, noTenantCtx),
    ).rejects.toThrow('Tenant context is required')
  })

  describe('org-allowlist enforcement (issue #7808)', () => {
    it('scopes a restricted user with no current org to their organization allowlist', async () => {
      const orgScope = makeOrgScopeResolver({ aclOrganizations: [ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID] })
      const { ctx, mockQuery } = makeCtx(
        { id: 'rec-1', first_name: 'Jane' },
        { organizationId: null, orgScope },
      )

      const result = await getTool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
        ctx,
      ) as { found: boolean }

      expect(result.found).toBe(true)
      expect(mockQuery).toHaveBeenCalledWith(
        'customers:customer_person_profile',
        expect.objectContaining({ organizationIds: [ALLOWED_ORG_ID, OTHER_ALLOWED_ORG_ID] }),
      )
    })

    it('denies a restricted user whose allowlist is explicitly empty, without querying', async () => {
      const orgScope = makeOrgScopeResolver({ aclOrganizations: [] })
      const { ctx, mockQuery } = makeCtx(
        { id: 'rec-1', first_name: 'Jane' },
        { organizationId: null, orgScope },
      )

      const result = await getTool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
        ctx,
      ) as { found: boolean; error?: string }

      expect(result.found).toBe(false)
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('leaves a superadmin unfiltered regardless of the ACL allowlist', async () => {
      const orgScope = makeOrgScopeResolver({ aclOrganizations: [], isSuperAdmin: true })
      const { ctx, mockQuery } = makeCtx(
        { id: 'rec-1', first_name: 'Jane' },
        { organizationId: null, isSuperAdmin: true, userFeatures: [], orgScope },
      )

      const result = await getTool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
        ctx,
      ) as { found: boolean }

      expect(result.found).toBe(true)
      expect(mockQuery).toHaveBeenCalledWith(
        'customers:customer_person_profile',
        expect.objectContaining({ organizationIds: undefined }),
      )
    })
  })

  describe('under a row-access query hook', () => {
    it('reads a governed record with the invoking user as the access subject', async () => {
      const hook = governingHook()
      const { ctx, mockQuery } = makeCtx(undefined)
      mockQuery.mockImplementation(governedQuery(hook, [{ id: 'rec-1', first_name: 'Jane' }]))

      const result = await getTool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'rec-1' },
        ctx,
      ) as { found: boolean; record: Record<string, unknown> }

      expect(result.found).toBe(true)
      expect(result.record.first_name).toBe('Jane')
      expect(hook.decide).toHaveBeenCalledWith('customers:customer_person_profile', expect.objectContaining({
        kind: 'principal',
        userId: 'user-1',
        tenantId: 'tenant-1',
        requiredFeatures: ['search.view'],
      }))
      expect(hook.decide).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'system' }))
    })
  })
})
