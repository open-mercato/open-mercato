import {
  buildCustomFieldDefinitionIndexFromRows,
  canReuseCustomFieldDefinitions,
  isCustomFieldDefinitionInOrganizationScope,
  resolveCfDefIndexOrgCandidates,
  resolveCustomFieldQueryOrganizationScope,
  resolveCustomFieldSearchMetaFromDefinitions,
  selectDefinitionForRecord,
  stripInvisibleCustomFieldKeysFromRecords,
  type CustomFieldDefinitionRow,
  type CustomFieldDefinitionSummary,
} from '../custom-field-definition-index'

const row = (overrides: Partial<CustomFieldDefinitionRow> & Pick<CustomFieldDefinitionRow, 'key' | 'entityId'>): CustomFieldDefinitionRow => ({
  kind: 'text',
  configJson: {},
  organizationId: null,
  tenantId: null,
  deletedAt: null,
  updatedAt: null,
  ...overrides,
})

describe('buildCustomFieldDefinitionIndexFromRows', () => {
  it('groups summaries by normalized key and summarizes config', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'Color', entityId: 'demo:entity', configJson: { label: 'Colour', multi: true, priority: 2 }, kind: 'select' }),
    ])
    expect(Array.from(index.keys())).toEqual(['color'])
    const summaries = index.get('color')!
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({ key: 'Color', label: 'Colour', kind: 'select', multi: true, priority: 2 })
  })

  it('sorts summaries within a key by priority, then recency, then key', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'color', entityId: 'demo:entity', tenantId: 't1', organizationId: 'o1', configJson: { priority: 5 } }),
      row({ key: 'color', entityId: 'demo:entity', tenantId: 't1', organizationId: 'o2', configJson: { priority: 1 } }),
    ], { organizationIds: ['o1', 'o2'] })
    const summaries = index.get('color')!
    expect(summaries.map((s) => s.organizationId)).toEqual(['o2', 'o1'])
  })

  it('excludes soft-deleted rows', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'color', entityId: 'demo:entity', deletedAt: new Date('2026-01-01T00:00:00Z') }),
      row({ key: 'size', entityId: 'demo:entity' }),
    ])
    expect(Array.from(index.keys()).sort()).toEqual(['size'])
  })

  it('keeps null-org rows and rows whose org is a candidate, drops foreign-org rows', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'global_field', entityId: 'demo:entity', organizationId: null }),
      row({ key: 'scoped_field', entityId: 'demo:entity', organizationId: 'org-allowed' }),
      row({ key: 'foreign_field', entityId: 'demo:entity', organizationId: 'org-other' }),
    ], { organizationIds: ['org-allowed'] })
    expect(Array.from(index.keys()).sort()).toEqual(['global_field', 'scoped_field'])
  })

  it('drops all explicit-org rows when no candidates are supplied', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'global_field', entityId: 'demo:entity', organizationId: null }),
      row({ key: 'scoped_field', entityId: 'demo:entity', organizationId: 'org-allowed' }),
    ], { organizationIds: [] })
    expect(Array.from(index.keys()).sort()).toEqual(['global_field'])
  })

  it('filters by fieldset membership', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'a', entityId: 'demo:entity', configJson: { fieldset: 'pack' } }),
      row({ key: 'b', entityId: 'demo:entity', configJson: { fieldsets: ['pack', 'other'] } }),
      row({ key: 'c', entityId: 'demo:entity', configJson: { fieldset: 'other' } }),
    ], { fieldset: 'pack' })
    expect(Array.from(index.keys()).sort()).toEqual(['a', 'b'])
  })
})

describe('resolveCfDefIndexOrgCandidates', () => {
  it('prefers explicit organization ids and drops blanks', () => {
    expect(resolveCfDefIndexOrgCandidates(['o1', '', null, 'o2'], 'fallback')).toEqual(['o1', 'o2'])
  })

  it('falls back to the singleton when no explicit ids are given', () => {
    expect(resolveCfDefIndexOrgCandidates(null, 'fallback')).toEqual(['fallback'])
    expect(resolveCfDefIndexOrgCandidates([], 'fallback')).toEqual(['fallback'])
  })

  it('returns an empty list when neither ids nor fallback resolve', () => {
    expect(resolveCfDefIndexOrgCandidates(null, null)).toEqual([])
    expect(resolveCfDefIndexOrgCandidates([], undefined)).toEqual([])
  })
})

describe('canReuseCustomFieldDefinitions', () => {
  const resolved = {
    index: new Map(),
    entityIds: ['demo:a', 'demo:b'],
    tenantId: 't1',
    organizationIds: ['o1'],
  }

  it('reuses when entity set, tenant, and org candidates all match (order-insensitive)', () => {
    expect(canReuseCustomFieldDefinitions(resolved, {
      entityIds: ['demo:b', 'demo:a'],
      tenantId: 't1',
      organizationIds: ['o1'],
    })).toBe(true)
  })

  it('does not reuse when tenant differs', () => {
    expect(canReuseCustomFieldDefinitions(resolved, {
      entityIds: ['demo:a', 'demo:b'],
      tenantId: 't2',
      organizationIds: ['o1'],
    })).toBe(false)
  })

  it('does not reuse when entity set differs', () => {
    expect(canReuseCustomFieldDefinitions(resolved, {
      entityIds: ['demo:a'],
      tenantId: 't1',
      organizationIds: ['o1'],
    })).toBe(false)
  })

  it('does not reuse when org candidates differ', () => {
    expect(canReuseCustomFieldDefinitions(resolved, {
      entityIds: ['demo:a', 'demo:b'],
      tenantId: 't1',
      organizationIds: ['o2'],
    })).toBe(false)
  })

  it('does not reuse when nothing was precomputed', () => {
    expect(canReuseCustomFieldDefinitions(undefined, {
      entityIds: ['demo:a'],
      tenantId: 't1',
      organizationIds: ['o1'],
    })).toBe(false)
  })
})

describe('selectDefinitionForRecord', () => {
  const summary = (
    overrides: Partial<CustomFieldDefinitionSummary> = {},
  ): CustomFieldDefinitionSummary => ({
    key: 'secret_note',
    label: 'Secret Note',
    kind: 'text',
    multi: false,
    organizationId: null,
    tenantId: null,
    priority: 0,
    updatedAt: 0,
    ...overrides,
  })

  it('prefers org-scoped definition matching both org and tenant over tenant and global defs', () => {
    const orgDef = summary({ label: 'Org', organizationId: 'org-a', tenantId: 'tenant-a', encrypted: true })
    const tenantDef = summary({ label: 'Tenant', organizationId: null, tenantId: 'tenant-a' })
    const globalDef = summary({ label: 'Global', organizationId: null, tenantId: null })

    expect(selectDefinitionForRecord([globalDef, tenantDef, orgDef], 'org-a', 'tenant-a')).toBe(orgDef)
    expect(selectDefinitionForRecord([globalDef, tenantDef, orgDef], 'org-other', 'tenant-a')).toBe(tenantDef)
    expect(selectDefinitionForRecord([globalDef, tenantDef, orgDef], 'org-other', 'tenant-other')).toBe(globalDef)
  })

  it('allows an org-scoped definition with null tenantId for a tenant-scoped record', () => {
    const orgNullTenant = summary({ label: 'OrgNullTenant', organizationId: 'org-a', tenantId: null })
    expect(selectDefinitionForRecord([orgNullTenant], 'org-a', 'tenant-a')).toBe(orgNullTenant)
  })

  it('rejects org-scoped definitions belonging to a different tenant even when organizationId matches', () => {
    const foreignTenantOrgDef = summary({
      label: 'Foreign',
      organizationId: 'org-shared',
      tenantId: 'tenant-b',
      encrypted: true,
    })
    const globalDef = summary({ label: 'Global', organizationId: null, tenantId: null })

    expect(selectDefinitionForRecord([foreignTenantOrgDef], 'org-shared', 'tenant-a')).toBeNull()
    expect(selectDefinitionForRecord([foreignTenantOrgDef, globalDef], 'org-shared', 'tenant-a')).toBe(globalDef)
  })

  it('rejects tenant-scoped org definitions when record tenantId is null', () => {
    const tenantScopedOrgDef = summary({ label: 'TenantOrg', organizationId: 'org-a', tenantId: 'tenant-a' })
    const nullTenantOrgDef = summary({ label: 'NullTenantOrg', organizationId: 'org-a', tenantId: null })

    expect(selectDefinitionForRecord([tenantScopedOrgDef], 'org-a', null)).toBeNull()
    expect(selectDefinitionForRecord([tenantScopedOrgDef, nullTenantOrgDef], 'org-a', null)).toBe(nullTenantOrgDef)
  })

  it('does not treat another tenant wide definition as global and returns null when no scope matches', () => {
    const tenantBDef = summary({ label: 'TenantB', organizationId: null, tenantId: 'tenant-b', encrypted: true })
    const foreignOrgDef = summary({ label: 'ForeignOrg', organizationId: 'org-b', tenantId: 'tenant-b' })

    expect(selectDefinitionForRecord([tenantBDef], 'org-a', 'tenant-a')).toBeNull()
    expect(selectDefinitionForRecord([tenantBDef], null, null)).toBeNull()
    expect(selectDefinitionForRecord([foreignOrgDef], 'org-a', 'tenant-a')).toBeNull()
    expect(selectDefinitionForRecord([foreignOrgDef], null, 'tenant-a')).toBeNull()
  })
})

describe('resolveCustomFieldSearchMetaFromDefinitions', () => {
  it('scopes encrypted and multiline metadata by organizationScope via selectDefinitionForRecord and skips soft-deleted defs', () => {
    const rows = [
      {
        entityId: 'customers:customer_entity',
        key: 'tier',
        kind: 'text',
        configJson: { encrypted: false },
        organizationId: 'org-a',
        tenantId: 't1',
        deletedAt: null,
      },
      {
        entityId: 'customers:customer_entity',
        key: 'tier',
        kind: 'multiline',
        configJson: { encrypted: true },
        organizationId: 'org-b',
        tenantId: 't1',
        deletedAt: null,
      },
      {
        entityId: 'customers:customer_entity',
        key: 'deleted_secret',
        kind: 'multiline',
        configJson: { encrypted: true },
        organizationId: null,
        tenantId: 't1',
        deletedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]

    expect(
      resolveCustomFieldSearchMetaFromDefinitions(rows, {
        tenantId: 't1',
        organizationScope: { ids: ['org-a'], includeNull: false },
        encryptionEnabled: true,
      }),
    ).toEqual({
      encryptedKeys: new Set(),
      multilineKeys: new Set(),
    })

    expect(
      resolveCustomFieldSearchMetaFromDefinitions(rows, {
        tenantId: 't1',
        organizationScope: { ids: ['org-b'], includeNull: false },
        encryptionEnabled: true,
      }),
    ).toEqual({
      encryptedKeys: new Set(['tier']),
      multilineKeys: new Set(['tier']),
    })

    expect(
      resolveCustomFieldSearchMetaFromDefinitions(rows, {
        tenantId: 't1',
        organizationScope: null,
        encryptionEnabled: true,
      }),
    ).toEqual({
      encryptedKeys: new Set(['tier']),
      multilineKeys: new Set(['tier']),
    })
  })
})

describe('organization-scoped custom field visibility', () => {
  it('treats shared definitions as visible and org-owned definitions as visible only in candidate orgs', () => {
    expect(isCustomFieldDefinitionInOrganizationScope(null, ['org-a'])).toBe(true)
    expect(isCustomFieldDefinitionInOrganizationScope('org-a', ['org-a'])).toBe(true)
    expect(isCustomFieldDefinitionInOrganizationScope('org-b', ['org-a'])).toBe(false)
    expect(isCustomFieldDefinitionInOrganizationScope('org-b', [])).toBe(false)
    expect(isCustomFieldDefinitionInOrganizationScope('org-b', null)).toBe(true)
    expect(resolveCustomFieldQueryOrganizationScope(undefined, undefined)).toBeNull()
    expect(resolveCustomFieldQueryOrganizationScope(undefined, 'org-a')).toEqual(['org-a'])
    expect(resolveCustomFieldQueryOrganizationScope(['org-a'], null)).toEqual(['org-a'])
    expect(resolveCustomFieldQueryOrganizationScope([], null)).toEqual([])
    expect(resolveCustomFieldQueryOrganizationScope([], 'org-a')).toEqual([])
    expect(resolveCustomFieldQueryOrganizationScope([null, ''], null)).toEqual([])
  })

  it('drops cf_* keys a record organization cannot see', () => {
    const index = buildCustomFieldDefinitionIndexFromRows([
      row({ key: 'shared', entityId: 'demo:entity', tenantId: 't1', organizationId: null }),
      row({ key: 'local', entityId: 'demo:entity', tenantId: 't1', organizationId: 'org-a' }),
      row({ key: 'foreign', entityId: 'demo:entity', tenantId: 't1', organizationId: 'org-b' }),
    ], { organizationIds: ['org-a', 'org-b'] })
    const records = [
      { id: '1', organization_id: 'org-a', cf_shared: 's', cf_local: null, cf_foreign: null },
      { id: '2', organization_id: 'org-b', cf_shared: 's', cf_local: null, cf_foreign: null },
    ]
    stripInvisibleCustomFieldKeysFromRecords(records, index, null, 't1')
    expect(records[0]).toEqual({ id: '1', organization_id: 'org-a', cf_shared: 's', cf_local: null })
    expect(records[1]).toEqual({ id: '2', organization_id: 'org-b', cf_shared: 's', cf_foreign: null })
  })
})
