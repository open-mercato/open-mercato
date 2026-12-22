import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import eudrDataExit from '../data-exit'
import eudrEncryptionMaps from '../encryption'
import eudrPrivacy from '../privacy'
import { EUDR_RISK_CRITERIA_KEYS } from '../lib/reference-data'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const SUPPLIER_ID = '44444444-4444-4444-8444-444444444444'
const PLOT_ID = '55555555-5555-4555-8555-555555555555'
const STATEMENT_ID = '66666666-6666-4666-8666-666666666666'
const ASSESSMENT_ID = '77777777-7777-4777-8777-777777777777'
const ATTACHMENT_ID = '88888888-8888-4888-8888-888888888888'
const ORDER_ID = '99999999-9999-4999-8999-999999999999'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'validation_warnings',
  'attachment_ids',
  'plot_ids',
  'missing_fields',
])

const EXPECTED_ENTITIES = [
  'eudr:eudr_due_diligence_statement',
  'eudr:eudr_evidence_submission',
  'eudr:eudr_mitigation_action',
  'eudr:eudr_plot',
  'eudr:eudr_product_mapping',
  'eudr:eudr_risk_assessment',
]

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string; nullable?: boolean }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadEudrOrmAndSnapshot() {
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
      entityId: `eudr:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('eudr data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('eudr', eudrDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'eudr', declaration: eudrDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('eudr')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy registration unchanged.
    expect(eudrPrivacy.dataClasses).toEqual([])
    expect(Object.keys(eudrPrivacy.exemptTables ?? {}).sort()).toEqual([
      'eudr_due_diligence_statements',
      'eudr_evidence_submissions',
      'eudr_mitigation_actions',
      'eudr_plots',
      'eudr_product_mappings',
      'eudr_risk_assessments',
    ])
  })

  it('covers 100% of eudr ORM entities and migration snapshot tables with strict scoping, safe allowlists, and criteria/encryption parity', () => {
    const { entities, snapshotTables } = loadEudrOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(6)

    const declaredEntities = eudrDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('referenced_statements')
        expect(field).not.toBe('country_risks')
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

    // Risk assessment criteria allowlist matches EUDR_RISK_CRITERIA_KEYS 1-to-1.
    const expectedCriteriaPaths = EUDR_RISK_CRITERIA_KEYS.flatMap((key) => [`${key}.answer`, `${key}.note`])
    expect(declaredEntities['eudr:eudr_risk_assessment'].allowNestedPaths?.criteria).toEqual(expectedCriteriaPaths)

    // Encrypted scalar columns in eudr/encryption.ts are allowlisted so plain-mode decryption exports them cleanly.
    for (const map of eudrEncryptionMaps) {
      const policy = declaredEntities[map.entityId]
      expect(policy).toBeDefined()
      for (const encryptedField of map.fields) {
        // The serialized packet contains nested data outside the scalar return allowlist.
        if (encryptedField.field === 'filed_packet') expect(policy.allowFields).not.toContain('filed_packet')
        else expect(policy.allowFields).toContain(encryptedField.field)
      }
    }
  })

  it('projects product mapping, plot (Feature & bare geometry), and evidence submission while omitting GeoJSON properties and unreviewed keys', () => {
    const mapping = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        product_id: PRODUCT_ID,
        product_snapshot: {
          name: 'Single Origin Arabica',
          sku: 'COF-001',
          internalCost: 'OMIT_PRODUCT_COST',
        },
        commodity: 'coffee',
        hs_code: '0901',
        species_scientific_name: 'Coffea arabica',
        species_common_name: 'Arabica coffee',
        is_in_scope: true,
        notes: 'Annex I covered',
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      eudrDataExit.gdprReturn!.entities!['eudr:eudr_product_mapping'],
    )
    expect(mapping.projected.product_snapshot).toEqual({ name: 'Single Origin Arabica', sku: 'COF-001' })
    expect(mapping.omittedFields).toEqual(['tenant_id'])
    expect(mapping.omittedNestedPaths).toEqual(['product_snapshot.internalCost'])

    const plot = projectGdprReturnRecord(
      {
        id: PLOT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        supplier_entity_id: SUPPLIER_ID,
        supplier_snapshot: { displayName: 'Highland Growers Coop', secretNote: 'OMIT_SUPPLIER_SECRET' },
        name: 'Plot North-1',
        external_id: 'EXT-PLOT-1',
        description: 'Shade-grown parcel',
        origin_country: 'CO',
        plot_type: 'point',
        geometry: {
          type: 'Feature',
          properties: { ownerPhone: 'OMIT_FEATURE_PROPERTY' },
          geometry: { type: 'Point', coordinates: [-75.56359, 6.25184] },
        },
        area_ha: '2.5000',
        validation_warnings: ['low_precision'],
        producer_name: 'Maria Gomez',
        is_active: true,
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      eudrDataExit.gdprReturn!.entities!['eudr:eudr_plot'],
    )
    expect(plot.projected.supplier_snapshot).toEqual({ displayName: 'Highland Growers Coop' })
    expect(plot.projected.geometry).toEqual({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-75.56359, 6.25184] },
    })
    expect(plot.projected.validation_warnings).toEqual(['low_precision'])
    expect(plot.projected.producer_name).toBe('Maria Gomez')
    expect(plot.omittedFields).toEqual(['tenant_id'])
    expect(plot.omittedNestedPaths).toEqual([
      'geometry.properties.ownerPhone',
      'supplier_snapshot.secretNote',
    ])
    expect(JSON.stringify(plot.projected)).not.toContain('OMIT_')

    const submission = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        supplier_entity_id: SUPPLIER_ID,
        supplier_snapshot: { displayName: 'Highland Growers Coop' },
        commodity: 'coffee',
        product_mapping_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        statement_id: STATEMENT_ID,
        origin_country: 'CO',
        geolocation: {
          type: 'Point',
          coordinates: [-75.56359, 6.25184],
          passthroughToken: 'OMIT_PASSTHROUGH',
        },
        quantity_kg: '1500.000',
        batch_number: 'BATCH-CO-1',
        harvest_from: '2026-10-01T00:00:00.000Z',
        harvest_to: '2026-10-15T00:00:00.000Z',
        producer_name: 'Maria Gomez',
        attachment_ids: [ATTACHMENT_ID],
        plot_ids: [PLOT_ID],
        status: 'verified',
        completeness_score: 100,
        missing_fields: [],
        notes: 'Verified harvest evidence',
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-02T08:00:00.000Z',
        deleted_at: null,
      },
      eudrDataExit.gdprReturn!.entities!['eudr:eudr_evidence_submission'],
    )
    expect(submission.projected.geolocation).toEqual({
      type: 'Point',
      coordinates: [-75.56359, 6.25184],
    })
    expect(submission.projected.attachment_ids).toEqual([ATTACHMENT_ID])
    expect(submission.projected.plot_ids).toEqual([PLOT_ID])
    expect(submission.omittedFields).toEqual(['tenant_id'])
    expect(submission.omittedNestedPaths).toEqual(['geolocation.passthroughToken'])
    expect(JSON.stringify(submission.projected)).not.toContain('OMIT_')
  })

  it('projects due diligence statement, risk assessment, and mitigation action while omitting object arrays and unreviewed criteria', () => {
    const statement = projectGdprReturnRecord(
      {
        id: STATEMENT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        title: 'DDS Q4 Coffee Import',
        commodity: 'coffee',
        reference_number: 'EU-DDS-2026-001',
        verification_number: 'VER-001',
        status: 'submitted',
        activity_type: 'import',
        actor_role: 'operator',
        referenced_statements: [{ referenceNumber: 'EU-DDS-UPSTREAM', verificationNumber: 'OMIT_OBJ_ARRAY' }],
        quantity_kg: '1500.000',
        supplementary_unit: null,
        supplementary_quantity: null,
        order_id: ORDER_ID,
        submitted_at: '2026-12-05T10:00:00.000Z',
        reference_issued_at: '2026-12-05T10:05:00.000Z',
        order_snapshot: { orderNumber: 'SO-2026-100', internalFlag: 'OMIT_ORDER_META' },
        notes: 'Submitted via EU IS',
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-05T10:05:00.000Z',
        deleted_at: null,
      },
      eudrDataExit.gdprReturn!.entities!['eudr:eudr_due_diligence_statement'],
    )
    expect(statement.projected.reference_number).toBe('EU-DDS-2026-001')
    expect(statement.projected.order_snapshot).toEqual({ orderNumber: 'SO-2026-100' })
    expect(statement.omittedFields).toEqual(['referenced_statements', 'tenant_id'])
    expect(statement.omittedNestedPaths).toEqual(['order_snapshot.internalFlag'])
    expect(JSON.stringify(statement.projected)).not.toContain('OMIT_')

    const assessment = projectGdprReturnRecord(
      {
        id: ASSESSMENT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        statement_id: STATEMENT_ID,
        country_risks: [{ country: 'CO', tier: 'OMIT_COUNTRY_OBJ_ARRAY' }],
        overall_tier: 'standard',
        criteria: {
          deforestation_trend: { answer: 'no_concern', note: 'Satellite verified', internalScore: 'OMIT_EXTRA_LEAF' },
          unreviewed_custom_key: { answer: 'concern', note: 'OMIT_CUSTOM_CRITERION' },
        },
        conclusion: 'negligible',
        is_simplified: false,
        assessed_at: '2026-12-04T12:00:00.000Z',
        assessed_by_name: 'Compliance Officer',
        review_due_at: '2027-12-04T12:00:00.000Z',
        notes: 'Annual review complete',
        created_at: '2026-12-04T12:00:00.000Z',
        updated_at: '2026-12-04T12:00:00.000Z',
        deleted_at: null,
      },
      eudrDataExit.gdprReturn!.entities!['eudr:eudr_risk_assessment'],
    )
    expect(assessment.projected.overall_tier).toBe('standard')
    expect(assessment.projected.criteria).toEqual({
      deforestation_trend: { answer: 'no_concern', note: 'Satellite verified' },
    })
    expect(assessment.omittedFields).toEqual(['country_risks', 'tenant_id'])
    expect(assessment.omittedNestedPaths).toEqual([
      'criteria.deforestation_trend.internalScore',
      'criteria.unreviewed_custom_key.answer',
      'criteria.unreviewed_custom_key.note',
    ])
    expect(JSON.stringify(assessment.projected)).not.toContain('OMIT_')

    const mitigation = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        risk_assessment_id: ASSESSMENT_ID,
        action_type: 'satellite_verification',
        title: 'Confirm deforestation-free cutoff',
        description: 'Run Sentinel-2 check',
        status: 'completed',
        due_date: '2026-12-10T00:00:00.000Z',
        completed_at: '2026-12-08T14:00:00.000Z',
        notes: 'No canopy loss since 2020-12-31',
        created_at: '2026-12-04T12:00:00.000Z',
        updated_at: '2026-12-08T14:00:00.000Z',
        deleted_at: null,
      },
      eudrDataExit.gdprReturn!.entities!['eudr:eudr_mitigation_action'],
    )
    expect(mitigation.projected.notes).toBe('No canopy loss since 2020-12-31')
    expect(mitigation.omittedFields).toEqual(['tenant_id'])
  })

  it('encrypts, decrypts, and projects eudr encrypted scalar fields cleanly with zero ciphertext leakage', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const key = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          const entityId = /entity_id = \?/.test(sql) ? params[0] : null
          return eudrEncryptionMaps
            .filter((entry) => entityId === null || entry.entityId === entityId)
            .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
        }),
      }
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
        createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
      }
      const encryption = new TenantDataEncryptionService(em as never, { kms })
      const encrypted = await encryption.encryptEntityPayload(
        'eudr:eudr_evidence_submission',
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          supplier_entity_id: SUPPLIER_ID,
          supplier_snapshot: { displayName: 'Highland Growers Coop' },
          commodity: 'coffee',
          producer_name: 'Maria Gomez',
          notes: 'Encrypted field audit note',
          attachment_ids: [ATTACHMENT_ID],
          plot_ids: [PLOT_ID],
          status: 'submitted',
          completeness_score: 90,
          missing_fields: [],
          created_at: '2026-12-01T08:00:00.000Z',
          updated_at: '2026-12-01T08:00:00.000Z',
          deleted_at: null,
        },
        TENANT_ID,
        ORG_ID,
      )
      expect(isEncryptedPayloadShape(encrypted.producer_name)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.notes)).toBe(true)

      const decrypted = await encryption.decryptEntityPayload(
        'eudr:eudr_evidence_submission',
        encrypted,
        TENANT_ID,
        ORG_ID,
      )
      const result = projectGdprReturnRecord(
        decrypted,
        eudrDataExit.gdprReturn!.entities!['eudr:eudr_evidence_submission'],
      )
      expect(result.projected.producer_name).toBe('Maria Gomez')
      expect(result.projected.notes).toBe('Encrypted field audit note')
      expect(result.omittedFields).toEqual(['tenant_id'])
      expect(Object.values(result.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })
})
