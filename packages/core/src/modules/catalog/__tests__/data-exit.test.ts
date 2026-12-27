import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import catalogDataExit from '../data-exit'
import catalogPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'
const PRICE_KIND_ID = '66666666-6666-4666-8666-666666666666'
const CATEGORY_ID = '77777777-7777-4777-8777-777777777777'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Validated primitive string[] JSONB columns retained in allowFields.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'ancestor_ids',
  'child_ids',
  'descendant_ids',
  'category_path_ids',
])

// Tenant-shared table with nullable organization_id (`organization_id IS NULL` for tenant-global price kinds).
const TENANT_SHARED_NULLABLE_ORG_TABLES = new Set([
  'catalog_price_kinds',
])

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

function loadCatalogOrmAndSnapshot() {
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
      entityId: `catalog:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('catalog data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('catalog', catalogDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'catalog', declaration: catalogDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('catalog')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy / actor-erasure registration untouched.
    expect(catalogPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'catalog.staff_attribution',
        subjectKinds: ['auth:user'],
        identifierKinds: ['user_id'],
        tables: ['catalog_product_category_suggestions'],
        handler: 'catalogActorPrivacyHandler',
        eraseMode: 'anonymize',
        capabilities: ['erase', 'retention'],
      }),
    ])
    expect(Object.keys(catalogPrivacy.exemptTables ?? {})).toHaveLength(16)
  })

  it('covers 100% of catalog ORM entities and migration snapshot tables with exact scoping and safe column allowlists', () => {
    const { entities, snapshotTables } = loadCatalogOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(17)

    const declaredEntities = catalogDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'catalog:catalog_offer',
      'catalog:catalog_option_schema_template',
      'catalog:catalog_price_history_entry',
      'catalog:catalog_price_kind',
      'catalog:catalog_product',
      'catalog:catalog_product_category',
      'catalog:catalog_product_category_assignment',
      'catalog:catalog_product_category_suggestion',
      'catalog:catalog_product_price',
      'catalog:catalog_product_tag',
      'catalog:catalog_product_tag_assignment',
      'catalog:catalog_product_unit_conversion',
      'catalog:catalog_product_variant',
      'catalog:catalog_product_variant_relation',
      'catalog:catalog_service',
      'catalog:catalog_service_media',
      'catalog:catalog_service_work_requirement',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Verify tenant_id is always non-null; only catalog_price_kinds allows nullable organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      if (TENANT_SHARED_NULLABLE_ORG_TABLES.has(entry.tableName)) {
        expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(true)
      } else {
        expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)
      }

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }

    // Explicitly verify opaque / dynamic / object-array JSONB columns are omitted from allowFields.
    expect(declaredEntities['catalog:catalog_product'].allowFields).not.toContain('metadata')
    expect(declaredEntities['catalog:catalog_product_variant'].allowFields).not.toContain('option_values')
    expect(declaredEntities['catalog:catalog_product_variant'].allowFields).not.toContain('metadata')
    expect(declaredEntities['catalog:catalog_product_category_suggestion'].allowFields).not.toContain('levels')
    expect(declaredEntities['catalog:catalog_option_schema_template'].allowFields).not.toContain('schema')
    expect(declaredEntities['catalog:catalog_option_schema_template'].allowNestedPaths?.schema).not.toContain('options')
  })

  it('projects catalog products and variants with dimensions leaf allowlists while omitting metadata, option_values, and tenant_id', () => {
    const entities = catalogDataExit.gdprReturn!.entities!

    const productResult = projectGdprReturnRecord(
      {
        id: PRODUCT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        title: 'Trail Runner',
        subtitle: 'Lightweight waterproof shoe',
        description: 'All-weather trail shoe',
        sku: 'TR-001',
        handle: 'trail-runner',
        tax_rate_id: null,
        tax_rate: '23.0000',
        product_type: 'configurable',
        status_entry_id: null,
        primary_currency_code: 'EUR',
        default_unit: 'pc',
        default_sales_unit: 'pc',
        default_sales_unit_quantity: '1.000000',
        uom_rounding_scale: 4,
        uom_rounding_mode: 'half_up',
        unit_price_enabled: false,
        unit_price_reference_unit: null,
        unit_price_base_quantity: null,
        default_media_id: '88888888-8888-4888-8888-888888888881',
        default_media_url: '/api/attachments/image/88888888-8888-4888-8888-888888888881/trail.png',
        weight_value: '0.4500',
        weight_unit: 'kg',
        dimensions: {
          width: 12,
          height: 11,
          depth: 31,
          unit: 'cm',
          internalSupplierCode: 'OMIT_DIM_EXTRA',
        },
        country_of_origin_code: 'PL',
        pkwiu_code: null,
        cn_code: '64041100',
        hs_code: '6404.11',
        tax_classification_code: null,
        gtu_codes: ['GTU_01'],
        age_min: null,
        is_excise_good: false,
        excise_category: null,
        requires_prescription: false,
        hazmat_class: null,
        un_number: null,
        hazmat_packing_group: null,
        contains_lithium_battery: false,
        launch_at: null,
        end_of_life_at: null,
        available_from: null,
        available_until: null,
        min_order_qty: 1,
        max_order_qty: 50,
        order_qty_increment: 1,
        requires_shipping: true,
        is_quote_only: false,
        omnibus_exempt: false,
        first_listed_at: '2026-11-01T00:00:00.000Z',
        seo_title: 'Trail Runner',
        seo_description: 'Waterproof trail shoe',
        canonical_url: 'https://shop.example.com/trail-runner',
        metadata: { supplierMargin: 0.42, secretNote: 'OMIT_PRODUCT_METADATA' },
        custom_fieldset_code: 'footwear',
        option_schema_id: null,
        is_configurable: true,
        is_active: true,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_product'],
    )

    expect(productResult.projected.dimensions).toEqual({
      width: 12,
      height: 11,
      depth: 31,
      unit: 'cm',
    })
    expect(productResult.projected.gtu_codes).toEqual(['GTU_01'])
    expect(productResult.omittedFields).toEqual(['metadata', 'tenant_id'])
    expect(productResult.omittedNestedPaths).toEqual(['dimensions.internalSupplierCode'])

    const variantResult = projectGdprReturnRecord(
      {
        id: VARIANT_ID,
        product_id: PRODUCT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Size 42 / Black',
        sku: 'TR-001-42-BLK',
        barcode: '5901234123457',
        gtin_type: 'ean13',
        hs_code: '6404.11',
        status_entry_id: null,
        is_default: true,
        is_active: true,
        omnibus_exempt: null,
        weight_value: '0.4600',
        weight_unit: 'kg',
        dimensions: {
          width: 12,
          height: 11,
          depth: 32,
          unit: 'cm',
          boxVendorNote: 'OMIT_VARIANT_DIM',
        },
        metadata: { warehouseBin: 'A1', privateNote: 'OMIT_VARIANT_METADATA' },
        tax_rate_id: null,
        tax_rate: '23.0000',
        option_values: { size: '42', color: 'black' },
        default_media_id: null,
        default_media_url: null,
        custom_fieldset_code: null,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_product_variant'],
    )

    expect(variantResult.projected.dimensions).toEqual({
      width: 12,
      height: 11,
      depth: 32,
      unit: 'cm',
    })
    expect(variantResult.omittedFields).toEqual(['metadata', 'option_values', 'tenant_id'])
    expect(variantResult.omittedNestedPaths).toEqual(['dimensions.boxVendorNote'])
    expect(JSON.stringify(variantResult.projected)).not.toContain('OMIT_')
    expect(JSON.stringify(variantResult.projected)).not.toContain(TENANT_ID)
  })

  it('projects option schemas, categories, suggestions, and price history with reviewed leaves while omitting object arrays and opaque keys', () => {
    const entities = catalogDataExit.gdprReturn!.entities!

    const schemaResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Apparel Sizes',
        code: 'apparel_sizes',
        description: 'Standard EU apparel size grid',
        schema: {
          version: 1,
          name: 'Apparel Sizes',
          description: 'EU sizing',
          options: [
            {
              code: 'size',
              label: 'Size',
              inputType: 'select',
              choices: [{ code: 'm', label: 'M' }],
            },
          ],
          unreviewedKey: 'OMIT_SCHEMA_KEY',
        },
        metadata: { opaque: 'OMIT_SCHEMA_META' },
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_option_schema_template'],
    )
    expect(schemaResult.projected.schema).toEqual({
      version: 1,
      name: 'Apparel Sizes',
      description: 'EU sizing',
    })
    expect(schemaResult.omittedFields).toEqual(['metadata', 'tenant_id'])
    expect(schemaResult.omittedNestedPaths).toEqual(['schema.options', 'schema.unreviewedKey'])

    const categoryResult = projectGdprReturnRecord(
      {
        id: CATEGORY_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Running',
        slug: 'running',
        description: 'Running footwear',
        parent_id: null,
        root_id: CATEGORY_ID,
        tree_path: 'running',
        depth: 0,
        ancestor_ids: [],
        child_ids: ['77777777-7777-4777-8777-777777777778'],
        descendant_ids: ['77777777-7777-4777-8777-777777777778'],
        metadata: { seoOverride: 'OMIT_CATEGORY_META' },
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_product_category'],
    )
    expect(categoryResult.projected.child_ids).toEqual(['77777777-7777-4777-8777-777777777778'])
    expect(categoryResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const suggestionResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        product_id: PRODUCT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        outcome: 'suggested',
        category_id: CATEGORY_ID,
        category_path_ids: [CATEGORY_ID],
        confidence: '0.9400',
        levels: [
          {
            categoryId: CATEGORY_ID,
            probability: 0.94,
            alternatives: [{ categoryId: '77777777-7777-4777-8777-777777777779', probability: 0.06 }],
          },
        ],
        status: 'accepted',
        trigger: 'manual',
        provider: 'openai',
        model: 'gpt-4o-mini',
        prompt_version: 'v1',
        cost_usd: '0.000420',
        duration_ms: 410,
        requested_by_user_id: USER_ID,
        reviewed_by_user_id: USER_ID,
        reviewed_at: '2026-12-02T12:00:00.000Z',
        created_at: '2026-12-02T11:55:00.000Z',
        updated_at: '2026-12-02T12:00:00.000Z',
      },
      entities['catalog:catalog_product_category_suggestion'],
    )
    expect(suggestionResult.projected.category_path_ids).toEqual([CATEGORY_ID])
    expect(suggestionResult.projected.requested_by_user_id).toBe(USER_ID)
    expect(suggestionResult.omittedFields).toEqual(['levels', 'tenant_id'])

    const historyResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        price_id: '99999999-9999-4999-8999-999999999991',
        product_id: PRODUCT_ID,
        variant_id: VARIANT_ID,
        offer_id: null,
        channel_id: null,
        price_kind_id: PRICE_KIND_ID,
        price_kind_code: 'regular',
        currency_code: 'EUR',
        unit_price_net: '80.00',
        unit_price_gross: '98.40',
        tax_rate: '23.0000',
        tax_amount: '18.40',
        min_quantity: 1,
        max_quantity: null,
        starts_at: null,
        ends_at: null,
        recorded_at: '2026-12-03T10:00:00.000Z',
        change_type: 'undo',
        source: 'api',
        is_announced: false,
        idempotency_key: '99999999-9999-4999-8999-999999999991:undo:2026-12-03T10:00:00.000Z',
        metadata: {
          undoneCommand: 'catalog.prices.update',
          reason: 'untracked',
          debugDump: 'OMIT_HISTORY_META',
        },
      },
      entities['catalog:catalog_price_history_entry'],
    )
    expect(historyResult.projected.metadata).toEqual({
      undoneCommand: 'catalog.prices.update',
      reason: 'untracked',
    })
    expect(historyResult.omittedFields).toEqual(['tenant_id'])
    expect(historyResult.omittedNestedPaths).toEqual(['metadata.debugDump'])
  })

  it('projects tenant-shared catalog_price_kinds (organization_id = null) cleanly in tenant scope without opting into org-scope sharing', () => {
    expect(catalogDataExit.includeTenantSharedRowsInOrgScope).toBeUndefined()

    const tenantSharedPriceKind = projectGdprReturnRecord(
      {
        id: PRICE_KIND_ID,
        organization_id: null,
        tenant_id: TENANT_ID,
        code: 'regular',
        title: 'Regular Price',
        display_mode: 'including-tax',
        currency_code: 'EUR',
        is_promotion: false,
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
        extra_opaque: 'OMIT_PRICE_KIND',
      },
      catalogDataExit.gdprReturn!.entities!['catalog:catalog_price_kind'],
    )

    expect(tenantSharedPriceKind.projected).toEqual({
      id: PRICE_KIND_ID,
      organization_id: null,
      code: 'regular',
      title: 'Regular Price',
      display_mode: 'including-tax',
      currency_code: 'EUR',
      is_promotion: false,
      is_active: true,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      deleted_at: null,
    })
    expect(tenantSharedPriceKind.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
  })

  it('projects services, media, work requirements, offers, prices, relations, tags, assignments, and unit conversions while omitting opaque metadata and tenant_id', () => {
    const entities = catalogDataExit.gdprReturn!.entities!
    const serviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10'

    const serviceResult = projectGdprReturnRecord(
      {
        id: serviceId,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        title: 'Onboarding Workshop',
        description: 'Remote setup workshop',
        scope: 'Up to 5 seats',
        category_id: CATEGORY_ID,
        default_price_amount: '450.00',
        default_price_currency_code: 'EUR',
        default_media_id: '88888888-8888-4888-8888-888888888882',
        default_media_url: '/api/attachments/image/88888888-8888-4888-8888-888888888882/workshop.png',
        metadata: { internalCostCenter: 'OMIT_SERVICE_META' },
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_service'],
    )
    expect(serviceResult.projected.title).toBe('Onboarding Workshop')
    expect(serviceResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const mediaResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11',
        service_id: serviceId,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        file_id: '88888888-8888-4888-8888-888888888882',
        url: '/api/attachments/image/88888888-8888-4888-8888-888888888882/workshop.png',
        alt: 'Workshop banner',
        content_type: 'image/png',
        sort_order: 0,
        is_default: true,
        metadata: { exifSecret: 'OMIT_MEDIA_META' },
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_service_media'],
    )
    expect(mediaResult.projected.file_id).toBe('88888888-8888-4888-8888-888888888882')
    expect(mediaResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const workReqResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12',
        service_id: serviceId,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        target_type: 'resource_type',
        target_id: '88888888-8888-4888-8888-888888888883',
        label_snapshot: 'Workshop Room',
        allocation_mode: 'fixed_hours',
        allocation_value: '2.0000',
        sort_order: 0,
        metadata: { internalRule: 'OMIT_WORK_META' },
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_service_work_requirement'],
    )
    expect(workReqResult.projected.label_snapshot).toBe('Workshop Room')
    expect(workReqResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const unitConvResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa13',
        product_id: PRODUCT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        unit_code: 'box',
        to_base_factor: '12.000000000000',
        sort_order: 1,
        is_active: true,
        metadata: { supplierUnit: 'OMIT_UNIT_META' },
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_product_unit_conversion'],
    )
    expect(unitConvResult.projected.unit_code).toBe('box')
    expect(unitConvResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const offerResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa14',
        product_id: PRODUCT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        channel_id: '88888888-8888-4888-8888-888888888884',
        title: 'EU Webstore Trail Runner',
        description: 'Webstore listing',
        default_media_id: null,
        default_media_url: null,
        metadata: { channelFeedPrivate: 'OMIT_OFFER_META' },
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      entities['catalog:catalog_offer'],
    )
    expect(offerResult.projected.title).toBe('EU Webstore Trail Runner')
    expect(offerResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const relationResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa15',
        parent_variant_id: VARIANT_ID,
        child_variant_id: null,
        child_product_id: PRODUCT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        relation_type: 'bundle',
        is_required: true,
        min_quantity: 1,
        max_quantity: 2,
        position: 0,
        metadata: { bundleNote: 'OMIT_REL_META' },
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      entities['catalog:catalog_product_variant_relation'],
    )
    expect(relationResult.projected.relation_type).toBe('bundle')
    expect(relationResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const priceResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa16',
        variant_id: VARIANT_ID,
        product_id: PRODUCT_ID,
        offer_id: null,
        price_kind_id: PRICE_KIND_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        currency_code: 'EUR',
        kind: 'regular',
        min_quantity: 1,
        max_quantity: null,
        unit_price_net: '99.00',
        unit_price_gross: '121.77',
        tax_rate: '23.0000',
        tax_amount: '22.77',
        channel_id: null,
        user_id: USER_ID,
        user_group_id: null,
        customer_id: null,
        customer_group_id: null,
        metadata: { pricingEngineRaw: 'OMIT_PRICE_META' },
        starts_at: null,
        ends_at: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      entities['catalog:catalog_product_price'],
    )
    expect(priceResult.projected.unit_price_gross).toBe('121.77')
    expect(priceResult.omittedFields).toEqual(['metadata', 'tenant_id'])

    const catAssignResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa17',
        product_id: PRODUCT_ID,
        category_id: CATEGORY_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        position: 0,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      entities['catalog:catalog_product_category_assignment'],
    )
    expect(catAssignResult.omittedFields).toEqual(['tenant_id'])

    const tagId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa18'
    const tagResult = projectGdprReturnRecord(
      {
        id: tagId,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        label: 'Waterproof',
        slug: 'waterproof',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      entities['catalog:catalog_product_tag'],
    )
    expect(tagResult.projected.slug).toBe('waterproof')
    expect(tagResult.omittedFields).toEqual(['tenant_id'])

    const tagAssignResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa19',
        product_id: PRODUCT_ID,
        tag_id: tagId,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      entities['catalog:catalog_product_tag_assignment'],
    )
    expect(tagAssignResult.projected.tag_id).toBe(tagId)
    expect(tagAssignResult.omittedFields).toEqual(['tenant_id'])
  })
})
