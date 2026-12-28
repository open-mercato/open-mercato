jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    t: (key: string, fallbackOrParams?: string | Record<string, unknown>, params?: Record<string, unknown>) => {
      const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
      const values = typeof fallbackOrParams === 'object' && fallbackOrParams ? fallbackOrParams : params
      let out = fallback
      if (values) for (const [name, value] of Object.entries(values)) out = out.replace(new RegExp(`{{${name}}}`, 'g'), String(value))
      return out
    },
  }),
}))

import { searchConfig } from '../search'
import type { SearchBuildContext } from '@open-mercato/shared/modules/search'
import type { AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { prepareQueryRowAccess } from '@open-mercato/shared/lib/query/row-access'

const encryptionPolicyContainer = { resolve: () => ({ getEncryptedFieldNames: async () => [] }) }

describe('customers search config', () => {
  test('company identifiers are excluded from global search and query-index token writes', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_company_identifier')
    expect(config?.enabled).toBe(false)
    expect(config?.aclFeatures).toEqual(['customers.companies.view'])
    expect(config?.fieldPolicy?.excluded).toEqual(expect.arrayContaining(['value', 'raw_value', 'rawValue', 'value_hash', 'valueHash']))
    expect(await config?.shouldIndex?.({
      record: { id: 'identifier', value: 'GB1234', raw_value: 'GB 1234' },
      customFields: {},
    })).toBe(false)
  })

  test('AI email thread summaries are policy-only: never searchable, never indexed', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_email_thread_summary')
    expect(config).toBeDefined()
    expect(config?.enabled).toBe(false)
    expect(config?.aclFeatures).toEqual(['customers.interactions.view'])
    expect(config?.fieldPolicy?.excluded).toEqual(['summary'])
    expect(config?.fieldPolicy?.searchable ?? []).toEqual([])
    expect(config?.buildSource).toBeUndefined()
    expect(config?.formatResult).toBeUndefined()
    expect(await config?.shouldIndex?.({
      record: { id: 'summary-row', summary: 'Alice wants an offer by Friday.', sentiment: 'positive' },
      customFields: {},
    })).toBe(false)
  })

  test('the email thread summary epoch counter is policy-only too', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_email_thread_summary_epoch')
    expect(config).toBeDefined()
    expect(config?.enabled).toBe(false)
    expect(config?.aclFeatures).toEqual(['customers.interactions.view'])
    expect(config?.buildSource).toBeUndefined()
    expect(config?.formatResult).toBeUndefined()
    expect(await config?.shouldIndex?.({
      record: { id: 'epoch-row', epoch: 3 },
      customFields: {},
    })).toBe(false)
  })

  test('each email thread summary entity has exactly one search policy entry', () => {
    const entityIds = searchConfig.entities.map((entity) => entity.entityId)
    expect(entityIds.filter((entityId) => entityId === 'customers:customer_email_thread_summary')).toHaveLength(1)
    expect(entityIds.filter((entityId) => entityId === 'customers:customer_email_thread_summary_epoch')).toHaveLength(1)
  })

  test('exclusions override searchable custom fields across supported key spellings', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_company_profile')!
    const originalPolicy = config.fieldPolicy
    try {
      config.fieldPolicy = { searchable: ['size_bucket', 'description'], hashOnly: ['sizeBucket'], excluded: ['cf:description'] }
      const source = await config.buildSource!({
        container: encryptionPolicyContainer,
        tenantId: 'tenant-privacy',
        record: { id: 'policy-company', sizeBucket: 'private-record-size', description: 'private-record-description' },
        customFields: { 'cf:size_bucket': 'private-custom-size', cf_description: 'private-custom-description' },
      })
      expect(source?.text).toEqual(['Record ID: policy-company'])
      expect(JSON.stringify(source)).not.toContain('private-')
    } finally {
      config.fieldPolicy = originalPolicy
    }
  })

  test('does not serialize nested objects under an approved scalar field', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_company_profile')!
    const source = await config.buildSource!({
      container: encryptionPolicyContainer,
      tenantId: 'tenant-privacy',
      record: { id: 'nested-company' },
      customFields: { size_bucket: { email: 'private-nested@example.com' } },
    })
    expect(source?.text).toEqual(['Record ID: nested-company'])
    expect(JSON.stringify(source)).not.toContain('private-')
  })

  test.each(['person', 'company'] as const)('%s vector source and presenter exclude contact PII and unapproved custom fields', async (kind) => {
    const config = searchConfig.entities.find((entity) => entity.entityId === `customers:customer_${kind}_profile`)!
    const context: SearchBuildContext = {
      container: encryptionPolicyContainer,
      tenantId: 'tenant-privacy',
      organizationId: 'org-privacy',
      record: {
        id: `privacy-${kind}`,
        firstName: 'Encrypted First Name',
        legalName: 'Encrypted Legal Name',
        entity: {
          id: `privacy-entity-${kind}`,
          display_name: 'Customer Display Name',
          primaryEmail: 'private-contact@example.com',
          primaryPhone: '+48-555-010-7826',
          status: 'active',
        },
      },
      customFields: {
        primary_email: 'private-custom@example.com',
        primaryPhone: '+48-555-020-7826',
        personal_email: 'private-personal@example.com',
        government_id: 'private-government-id',
        bank_account: 'private-bank-account',
        unknown_field: 'private-unapproved-value',
        summary: 'private-unapproved-summary',
        first_name: 'Encrypted Custom First Name',
        industry: 'Encrypted Custom Industry',
        size_bucket: 'approved-company-size',
      },
    }

    const source = await config.buildSource!(context)
    const presenter = await config.formatResult!(context)
    expect(source).not.toBeNull()
    const serialized = JSON.stringify({ source, presenter })
    for (const forbidden of ['private-', '+48-555-']) expect(serialized).not.toContain(forbidden)
    expect(source!.text).toEqual(expect.arrayContaining(['Status: active']))
    const text = JSON.stringify(source!.text)
    expect(text).not.toContain('Encrypted')
    expect(text).not.toContain('Customer Display Name')
    expect(source!.presenter?.title).toBe('Customer Display Name')
    if (kind === 'company') expect(text).toContain('approved-company-size')
  })

  test.each(['person', 'company'] as const)('%s sparse vector source never serializes arbitrary record fields', async (kind) => {
    const config = searchConfig.entities.find((entity) => entity.entityId === `customers:customer_${kind}_profile`)!
    const source = await config.buildSource!({
      container: encryptionPolicyContainer,
      tenantId: 'tenant-privacy',
      record: { id: `sparse-${kind}`, primaryEmail: 'sparse-private@example.com', ssn: 'private-ssn', extra: 'private-extra' },
      customFields: {},
    })
    expect(source).not.toBeNull()
    expect(JSON.stringify(source)).not.toContain('private')
    expect(source!.text).toEqual([`Record ID: sparse-${kind}`])
  })

  test('person profile buildSource loads customer entity by entity id without profile joins', async () => {
    const personConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_person_profile')
    expect(personConfig?.buildSource).toBeDefined()

    const query = jest.fn(async () => ({
      items: [
        {
          id: 'entity-1',
          kind: 'person',
          display_name: 'Ada Lovelace',
          primary_email: 'ada@example.com',
        },
      ],
    }))

    const result = await personConfig!.buildSource!({
      container: encryptionPolicyContainer,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      queryEngine: {
        query,
      } as any,
      record: {
        id: 'profile-1',
        entity_id: 'entity-1',
        first_name: 'Ada',
        last_name: 'Lovelace',
      },
      customFields: {},
    })

    expect(result).not.toBeNull()
    expect(query).toHaveBeenCalledWith(
      'customers:customer_entity',
      expect.objectContaining({
        filters: {
          id: { $eq: 'entity-1' },
        },
      }),
    )
    expect(query.mock.calls[0]?.[1]).not.toHaveProperty('customFieldSources')
  })

  test('person search results link to the v2 detail page (#2843)', async () => {
    const personConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_person_profile')
    const ctx = { record: { entity_id: 'entity-1' } } as any

    const url = await personConfig!.resolveUrl!(ctx)
    expect(url).toBe('/backend/customers/people-v2/entity-1')

    const links = await personConfig!.resolveLinks!(ctx)
    expect(links?.[0]?.href).toContain('/backend/customers/people-v2/entity-1')
  })

  test('company search results link to the v2 detail page (#2843)', async () => {
    const companyConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_company_profile')
    const ctx = { record: { entity_id: 'entity-2' } } as any

    const url = await companyConfig!.resolveUrl!(ctx)
    expect(url).toBe('/backend/customers/companies-v2/entity-2')

    const links = await companyConfig!.resolveLinks!(ctx)
    expect(links?.[0]?.href).toContain('/backend/customers/companies-v2/entity-2')
  })

  test.each([
    ['preferred name', { preferred_name: 'Ada L.', first_name: 'Ada', last_name: 'Lovelace' }, 'Ada L.'],
    ['first and last name', { first_name: 'Ada', lastName: 'Lovelace' }, 'Ada Lovelace'],
    ['entity id fallback', {}, 'title-entity-person'],
  ])('person presenter title falls back to the %s', async (_label, fields, expected) => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_person_profile')!
    const presenter = await config.formatResult!({
      container: encryptionPolicyContainer,
      tenantId: 'tenant-title',
      organizationId: 'org-title',
      record: { id: 'title-person', entity: { id: 'title-entity-person', kind: 'person' }, ...fields },
      customFields: {},
    })
    expect(presenter?.title).toBe(expected)
  })

  test.each([
    ['brand name', { brand_name: 'Acme', legal_name: 'Acme Legal', domain: 'acme.test' }, 'Acme'],
    ['legal name', { legal_name: 'Acme Legal', domain: 'acme.test' }, 'Acme Legal'],
    ['domain', { domain: 'acme.test' }, 'acme.test'],
    ['entity id fallback', {}, 'title-entity-company'],
  ])('company presenter title falls back to the %s', async (_label, fields, expected) => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_company_profile')!
    const presenter = await config.formatResult!({
      container: encryptionPolicyContainer,
      tenantId: 'tenant-title',
      organizationId: 'org-title',
      record: { id: 'title-company', entity: { id: 'title-entity-company', kind: 'company' }, ...fields },
      customFields: {},
    })
    expect(presenter?.title).toBe(expected)
  })

  test('deal search results keep the deal detail and edit URLs and the trimmed title', async () => {
    const dealConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_deal')!
    const ctx = { record: { id: 'deal 1', title: '  Big deal  ' } } as any
    expect(await dealConfig.resolveUrl!(ctx)).toBe('/backend/customers/deals/deal%201')
    const links = await dealConfig.resolveLinks!(ctx)
    expect(links?.[0]?.href).toBe('/backend/customers/deals/deal%201/edit')
    expect((await dealConfig.formatResult!(ctx))?.title).toBe('Big deal')
    expect((await dealConfig.formatResult!({ record: { id: 'deal-2', title: '  ' } } as any))?.title).toBe('Deal')
  })

  describe('under a row-access query hook', () => {
    function governedQueryEngine() {
      const hook: AccessScopeQueryHook = {
        governs: (entityId) => entityId.startsWith('customers:') || entityId.startsWith('example:'),
        decide: jest.fn(async (_entityId, subject) => subject.kind === 'system'
          ? { kind: 'unrestricted' as const }
          : { kind: 'deny' as const, reason: 'principal-cannot-see-row' }),
      }
      const rows: Record<string, Record<string, unknown>> = {
        'customers:customer_interaction': { id: 'todo-governed', title: 'Call back', is_done: false },
        'customers:customer_entity': { id: 'entity-governed', kind: 'person', display_name: 'Ada Lovelace' },
      }
      const query = jest.fn(async (entityId: string, options: QueryOptions) => {
        const access = await prepareQueryRowAccess(hook, entityId, options)
        if (access?.rootDenied) return { items: [], total: 0 }
        return { items: rows[entityId] ? [rows[entityId]] : [], total: rows[entityId] ? 1 : 0 }
      })
      return { hook, query }
    }

    test('indexes a todo link by reading the governed interaction and customer with a system subject', async () => {
      const { hook, query } = governedQueryEngine()
      const config = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_todo_link')!

      const source = await config.buildSource!({
        container: encryptionPolicyContainer,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        queryEngine: { query } as never,
        record: { id: 'link-1', todo_id: 'todo-governed', todo_source: 'customers:customer_interaction', entity_id: 'entity-governed' },
        customFields: {},
      })

      expect(source?.text).toEqual(['Todo: Call back', 'Status: Open', 'Customer: Ada Lovelace'])
      expect(query).toHaveBeenCalledWith('customers:customer_interaction', expect.anything())
      expect(query).toHaveBeenCalledWith('customers:customer_entity', expect.anything())
      for (const [, options] of query.mock.calls) {
        expect(options.accessSubject).toEqual({ kind: 'system', tenantId: 'tenant-1', reason: 'customers-search' })
      }
      expect(hook.decide).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'principal' }))
    })
  })

  describe('per-context customer entity cache isolation (#11197)', () => {
    test('immediately reflects updated customer name and email on subsequent search indexing', async () => {
      const commentConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_comment')!
      const personConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_person_profile')!
      let currentEntity = {
        id: 'entity-mutable-1',
        kind: 'person',
        display_name: 'Old Name',
        primary_email: 'old.pii@example.com',
      }
      const queryEngine = {
        query: jest.fn(async () => ({ items: [currentEntity] })),
      }

      const firstComment = await commentConfig.buildSource!({
        container: encryptionPolicyContainer,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        queryEngine: queryEngine as any,
        record: { id: 'comment-1', entity_id: 'entity-mutable-1', body: 'Initial note' },
        customFields: {},
      })
      expect(firstComment?.presenter?.title).toBe('Old Name')
      expect(firstComment?.text).toContain('Customer: Old Name')

      // Simulate customer PII update / erasure
      currentEntity = {
        id: 'entity-mutable-1',
        kind: 'person',
        display_name: 'Updated Name',
        primary_email: 'updated.pii@example.com',
      }

      const secondComment = await commentConfig.buildSource!({
        container: encryptionPolicyContainer,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        queryEngine: queryEngine as any,
        record: { id: 'comment-1', entity_id: 'entity-mutable-1', body: 'Follow-up note' },
        customFields: {},
      })
      expect(secondComment?.presenter?.title).toBe('Updated Name')
      expect(secondComment?.text).toContain('Customer: Updated Name')
      expect(JSON.stringify(secondComment)).not.toContain('Old Name')
      expect(JSON.stringify(secondComment)).not.toContain('old.pii@example.com')

      const refreshedPerson = await personConfig.formatResult!({
        container: encryptionPolicyContainer,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        queryEngine: queryEngine as any,
        record: { id: 'profile-mutable-1', entity_id: 'entity-mutable-1' },
        customFields: {},
      })
      expect(refreshedPerson?.title).toBe('Updated Name')
      expect(queryEngine.query).toHaveBeenCalledTimes(3)
    })

    test('does not negatively cache null lookups within the same or subsequent contexts', async () => {
      const commentConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_comment')!
      const query = jest.fn()
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'entity-transient-null',
              kind: 'person',
              display_name: 'Recovered Customer',
              primary_email: 'recovered@example.com',
            },
          ],
        })
      const sharedCtx: SearchBuildContext = {
        container: encryptionPolicyContainer,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        queryEngine: { query } as any,
        record: { id: 'comment-null-1', entity_id: 'entity-transient-null', body: 'Transient miss' },
        customFields: {},
      }

      const firstPresenter = await commentConfig.formatResult!(sharedCtx)
      expect(firstPresenter?.title).toBe('Customer note')

      // Re-using the same context must retry instead of serving a negatively cached null.
      const secondPresenter = await commentConfig.formatResult!(sharedCtx)
      expect(secondPresenter?.title).toBe('Recovered Customer')
      expect(query).toHaveBeenCalledTimes(2)
    })

    test('never shares decrypted customer PII across separate indexing contexts or tenants', async () => {
      const commentConfig = searchConfig.entities.find((entity) => entity.entityId === 'customers:customer_comment')!
      const tenantAQuery = jest.fn(async () => ({
        items: [
          {
            id: 'shared-entity-id',
            kind: 'person',
            display_name: 'Tenant A Secret Name',
            primary_email: 'secret-a@tenant-a.example',
            primary_phone: '+1-555-0100',
          },
        ],
      }))
      const tenantBQuery = jest.fn(async () => ({ items: [] }))

      const tenantACtx: SearchBuildContext = {
        container: encryptionPolicyContainer,
        tenantId: 'tenant-a',
        organizationId: 'org-a',
        queryEngine: { query: tenantAQuery } as any,
        record: { id: 'comment-a', entity_id: 'shared-entity-id', body: 'Note A' },
        customFields: {},
      }
      const tenantBCtx: SearchBuildContext = {
        container: encryptionPolicyContainer,
        tenantId: 'tenant-b',
        organizationId: 'org-b',
        queryEngine: { query: tenantBQuery } as any,
        record: { id: 'comment-b', entity_id: 'shared-entity-id', body: 'Note B' },
        customFields: {},
      }

      const tenantAResult = await commentConfig.buildSource!(tenantACtx)
      expect(tenantAResult?.presenter?.title).toBe('Tenant A Secret Name')
      // Within the same context, resolveUrl reuses the per-context cache without extra query.
      const tenantAUrl = await commentConfig.resolveUrl!(tenantACtx)
      expect(tenantAUrl).toBe('/backend/customers/people-v2/shared-entity-id#notes')
      expect(tenantAQuery).toHaveBeenCalledTimes(1)

      // Separate context must query independently and never see Tenant A's decrypted PII.
      const tenantBResult = await commentConfig.buildSource!(tenantBCtx)
      expect(tenantBQuery).toHaveBeenCalledTimes(1)
      expect(tenantBResult?.presenter).toBeUndefined()
      expect(JSON.stringify(tenantBResult)).not.toContain('Tenant A Secret Name')
      expect(JSON.stringify(tenantBResult)).not.toContain('secret-a@tenant-a.example')
    })
  })
})
