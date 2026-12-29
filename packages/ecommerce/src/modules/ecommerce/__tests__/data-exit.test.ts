import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import ecommerceDataExit from '../data-exit'
import ecommercePrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const STORE_ID = '33333333-3333-4333-8333-333333333333'
const DOMAIN_BINDING_ID = '44444444-4444-4444-8444-444444444444'
const DOMAIN_MAPPING_ID = '55555555-5555-4555-8555-555555555555'
const CHANNEL_BINDING_ID = '66666666-6666-4666-8666-666666666666'
const SALES_CHANNEL_ID = '77777777-7777-4777-8777-777777777777'
const PRICE_KIND_ID = '88888888-8888-4888-8888-888888888888'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadEcommerceOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `ecommerce:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function findMissingOwnedEntitySources(
  entities: ReadonlyArray<{ entityId: string }>,
  declaration: {
    exclude?: Record<string, { reason: string }>
    gdprReturn?: { entities?: Record<string, unknown> }
  },
): string[] {
  const declared = new Set(Object.keys(declaration.gdprReturn?.entities ?? {}))
  const excluded = new Set(Object.keys(declaration.exclude ?? {}))
  return entities
    .map((entry) => entry.entityId)
    .filter((entityId) => !declared.has(entityId) && !excluded.has(entityId))
}

describe('ecommerce data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy intact', () => {
    const validated = validateDataExitDeclaration('ecommerce', ecommerceDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'ecommerce', declaration: ecommerceDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('ecommerce')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(ecommercePrivacy.dataClasses).toEqual([])
    expect(Object.keys(ecommercePrivacy.exemptTables ?? {}).sort()).toEqual([
      'ecommerce_store_channel_bindings',
      'ecommerce_store_domain_bindings',
      'ecommerce_stores',
    ])
  })

  it('covers 100% of ecommerce ORM entities and snapshot tables with strict tenant+org scoping and safe columns', () => {
    const { entities, snapshotTables } = loadEcommerceOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(3)

    expect(findMissingOwnedEntitySources(entities, ecommerceDataExit)).toEqual([])
    expect(findMissingOwnedEntitySources(entities, { gdprReturn: { entities: {} } }).sort()).toEqual([
      'ecommerce:ecommerce_store',
      'ecommerce:ecommerce_store_channel_binding',
      'ecommerce:ecommerce_store_domain_binding',
    ])

    expect(() =>
      validateDataExitDeclaration('ecommerce', {
        gdprReturn: { entities: { 'catalog:catalog_product': { allowFields: ['id'] } } },
      }),
    ).toThrow(/owned by another module/)
    expect(() =>
      validateDataExitDeclaration('ecommerce', {
        gdprReturn: {
          externalObjects: [
            { id: 'attachments.files', kind: 'attachment', enumerate: async () => [] },
          ],
        },
      }),
    ).toThrow(/must be prefixed with its module id/)

    const declaredEntities = ecommerceDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'ecommerce:ecommerce_store',
      'ecommerce:ecommerce_store_channel_binding',
      'ecommerce:ecommerce_store_domain_binding',
    ])

    const primitiveArrayJsonbColumns = new Set(['ecommerce_stores.supported_locales'])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).not.toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.organization_id.nullable).not.toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (!primitiveArrayJsonbColumns.has(`${entry.tableName}.${field}`)) {
          expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
        }
      }

      const nestedColumns = Object.keys(policy.allowNestedPaths ?? {})
      for (const [jsonColumn, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(jsonColumn)).toBe(true)
        expect(/^jsonb?$/.test(entry.table.columns[jsonColumn].type)).toBe(true)
        expect(policy.allowFields).not.toContain(jsonColumn)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          expect(SECRET_COLUMN_PATTERN.test(leafPath)).toBe(false)
        }
      }

      // Every physical column is accounted for: allowFields + allowNestedPaths + omitted tenant_id.
      expect(policy.allowFields.length + nestedColumns.length + 1).toBe(physicalColumns.size)
    }
  })

  it('projects ecommerce_store with reviewed settings leaf paths while omitting tenant_id, dynamic contact.social, and unreviewed keys', () => {
    const policy = ecommerceDataExit.gdprReturn!.entities!['ecommerce:ecommerce_store']
    const result = projectGdprReturnRecord(
      {
        id: STORE_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        code: 'main-eu',
        name: 'Main EU Store',
        slug: 'main-eu',
        status: 'active',
        default_locale: 'en',
        supported_locales: ['en', 'de', 'pl'],
        default_currency_code: 'EUR',
        is_primary: true,
        settings: {
          branding: {
            logoUrl: 'https://cdn.example.com/logo.svg',
            faviconUrl: '/assets/favicon.ico',
            primaryColor: '#112233',
            primaryForeground: '#ffffff',
            accentColor: '#445566',
            accentForeground: '#f8fafc',
            backgroundColor: '#ffffff',
            foregroundColor: '#0f172a',
            borderRadius: '0.5rem',
            fontFamilyBase: 'inter',
            fontFamilyHeading: 'plus-jakarta-sans',
            internalToken: 'OMIT_BRANDING_SECRET',
          },
          contact: {
            email: 'shop@example.com',
            phone: '+48 22 000 0000',
            address: '123 Commerce St, Warsaw',
            social: {
              instagram: 'https://instagram.com/example',
              'google-business': 'https://g.page/example',
            },
          },
          display: {
            priceDisplayModeDefault: 'gross',
            enableSearch: true,
          },
          seo: {
            siteName: 'Main EU Store',
            defaultMetaDescription: 'European storefront',
            googleSiteVerification: 'abc123_verify-tag',
            robotsTxt: 'User-agent: *\nAllow: /',
          },
          unreviewedBlock: { secret: 'OMIT_UNREVIEWED_BLOCK' },
        },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        undeclared_extra: 'OMIT_EXTRA',
      },
      policy,
    )

    expect(result.projected).toEqual({
      id: STORE_ID,
      organization_id: ORG_ID,
      code: 'main-eu',
      name: 'Main EU Store',
      slug: 'main-eu',
      status: 'active',
      default_locale: 'en',
      supported_locales: ['en', 'de', 'pl'],
      default_currency_code: 'EUR',
      is_primary: true,
      settings: {
        branding: {
          logoUrl: 'https://cdn.example.com/logo.svg',
          faviconUrl: '/assets/favicon.ico',
          primaryColor: '#112233',
          primaryForeground: '#ffffff',
          accentColor: '#445566',
          accentForeground: '#f8fafc',
          backgroundColor: '#ffffff',
          foregroundColor: '#0f172a',
          borderRadius: '0.5rem',
          fontFamilyBase: 'inter',
          fontFamilyHeading: 'plus-jakarta-sans',
        },
        contact: {
          email: 'shop@example.com',
          phone: '+48 22 000 0000',
          address: '123 Commerce St, Warsaw',
        },
        display: {
          priceDisplayModeDefault: 'gross',
          enableSearch: true,
        },
        seo: {
          siteName: 'Main EU Store',
          defaultMetaDescription: 'European storefront',
          googleSiteVerification: 'abc123_verify-tag',
          robotsTxt: 'User-agent: *\nAllow: /',
        },
      },
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['tenant_id', 'undeclared_extra'])
    expect(result.omittedNestedPaths).toEqual([
      'settings.branding.internalToken',
      'settings.contact.social.google-business',
      'settings.contact.social.instagram',
      'settings.unreviewedBlock.secret',
    ])
    expect(JSON.stringify(result.projected)).not.toContain('OMIT_')
    expect(JSON.stringify(result.projected)).not.toContain('instagram.com')
  })

  it('projects ecommerce_store_domain_binding and ecommerce_store_channel_binding while omitting tenant_id and recursive assortment_scope branches', () => {
    const domainResult = projectGdprReturnRecord(
      {
        id: DOMAIN_BINDING_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        store_id: STORE_ID,
        domain_mapping_id: DOMAIN_MAPPING_ID,
        path_prefix: '/eu',
        is_primary: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { token: 'OMIT_DOMAIN_EXTRA' },
      },
      ecommerceDataExit.gdprReturn!.entities!['ecommerce:ecommerce_store_domain_binding'],
    )
    expect(domainResult.projected).toEqual({
      id: DOMAIN_BINDING_ID,
      organization_id: ORG_ID,
      store_id: STORE_ID,
      domain_mapping_id: DOMAIN_MAPPING_ID,
      path_prefix: '/eu',
      is_primary: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(domainResult.omittedFields).toEqual(['extra_opaque', 'tenant_id'])

    const catId = '99999999-9999-4999-8999-999999999901'
    const tagId = '99999999-9999-4999-8999-999999999902'
    const excludedProdId = '99999999-9999-4999-8999-999999999903'
    const excludedCatId = '99999999-9999-4999-8999-999999999904'
    const excludedTagId = '99999999-9999-4999-8999-999999999905'

    const channelResult = projectGdprReturnRecord(
      {
        id: CHANNEL_BINDING_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        store_id: STORE_ID,
        sales_channel_id: SALES_CHANNEL_ID,
        price_kind_id: PRICE_KIND_ID,
        assortment_scope: {
          categoryIds: [catId],
          tagIds: [tagId],
          excludeProductIds: [excludedProdId],
          excludeCategoryIds: [excludedCatId],
          excludeTagIds: [excludedTagId],
          allOf: [{ categoryIds: [catId] }],
          unreviewedFilter: 'OMIT_SCOPE_EXTRA',
        },
        price_sort_fallback: 'approximate',
        is_default: true,
        require_authentication: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      ecommerceDataExit.gdprReturn!.entities!['ecommerce:ecommerce_store_channel_binding'],
    )
    expect(channelResult.projected).toEqual({
      id: CHANNEL_BINDING_ID,
      organization_id: ORG_ID,
      store_id: STORE_ID,
      sales_channel_id: SALES_CHANNEL_ID,
      price_kind_id: PRICE_KIND_ID,
      assortment_scope: {
        categoryIds: [catId],
        tagIds: [tagId],
        excludeProductIds: [excludedProdId],
        excludeCategoryIds: [excludedCatId],
        excludeTagIds: [excludedTagId],
      },
      price_sort_fallback: 'approximate',
      is_default: true,
      require_authentication: false,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(channelResult.omittedFields).toEqual(['tenant_id'])
    expect(channelResult.omittedNestedPaths).toEqual([
      'assortment_scope.allOf',
      'assortment_scope.unreviewedFilter',
    ])

    const nullScopeResult = projectGdprReturnRecord(
      {
        id: CHANNEL_BINDING_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        store_id: STORE_ID,
        sales_channel_id: SALES_CHANNEL_ID,
        price_kind_id: null,
        assortment_scope: null,
        price_sort_fallback: 'unavailable',
        is_default: false,
        require_authentication: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      ecommerceDataExit.gdprReturn!.entities!['ecommerce:ecommerce_store_channel_binding'],
    )
    expect(nullScopeResult.projected.assortment_scope).toBeNull()
    expect(nullScopeResult.omittedFields).toEqual(['tenant_id'])
    expect(nullScopeResult.omittedNestedPaths).toEqual([])
  })
})
