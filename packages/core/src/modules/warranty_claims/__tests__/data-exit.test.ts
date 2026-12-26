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
import warrantyClaimsDataExit from '../data-exit'
import warrantyClaimsEncryptionMaps from '../encryption'
import warrantyClaimsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'
const ORDER_ID = '44444444-4444-4444-8444-444444444444'
const CLAIM_ID = '55555555-5555-4555-8555-555555555555'
const USER_ID = '66666666-6666-4666-8666-666666666666'
const PROOF_ATTACHMENT_ID = '77777777-7777-4777-8777-777777777777'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'quarantine_grades',
  'claimable_reason_codes',
])

const EXPECTED_ENTITIES = [
  'warranty_claims:warranty_claim',
  'warranty_claims:warranty_claim_event',
  'warranty_claims:warranty_claim_line',
  'warranty_claims:warranty_claim_registration',
  'warranty_claims:warranty_claim_return_label_operation',
  'warranty_claims:warranty_claim_sequence',
  'warranty_claims:warranty_claim_settings',
  'warranty_claims:warranty_claim_sla_signal',
  'warranty_claims:warranty_troubleshooting_guide',
  'warranty_claims:warranty_vendor_policy',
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

function loadWarrantyClaimsOrmAndSnapshot() {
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
      entityId: `warranty_claims:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('warranty_claims data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('warranty_claims', warrantyClaimsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'warranty_claims', declaration: warrantyClaimsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('warranty_claims')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'warranty_claims:warranty_claim_sla_signal': ['lease_token'],
      'warranty_claims:warranty_claim_return_label_operation': ['lease_token'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(warrantyClaimsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'warranty_claims.claims',
        subjectKinds: ['customers:person', 'customer_accounts:user'],
        identifierKinds: ['person_id', 'portal_user_id', 'email'],
        tables: [
          'warranty_claims',
          'warranty_claim_lines',
          'warranty_claim_events',
          'warranty_claim_registrations',
        ],
        handler: 'warrantyClaimsPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'dependant',
        eraseOrder: 50,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
    expect(Object.keys(warrantyClaimsPrivacy.exemptTables ?? {}).sort()).toEqual([
      'warranty_claim_return_label_operations',
      'warranty_claim_sequences',
      'warranty_claim_settings',
      'warranty_claim_sla_signals',
      'warranty_claim_troubleshooting_guides',
      'warranty_claim_vendor_policies',
    ])
  })

  it('covers 100% of warranty_claims ORM entities and migration snapshot tables with strict scoping and safe column allowlists', () => {
    const { entities, snapshotTables } = loadWarrantyClaimsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(10)

    const declaredEntities = warrantyClaimsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every warranty_claims table carries non-null tenant_id and non-null organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      for (const denied of warrantyClaimsDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('return_label_url')
        expect(field).not.toBe('escalation_tiers')
        expect(field).not.toBe('steps')
        expect(field).not.toBe('payload')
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

    // Encrypted scalar text columns in encryption.ts are allowlisted so plain-mode decryption exports them cleanly.
    for (const map of warrantyClaimsEncryptionMaps) {
      const policy = declaredEntities[map.entityId]
      expect(policy).toBeDefined()
      for (const encryptedField of map.fields) {
        expect(policy.allowFields).toContain(encryptedField.field)
      }
    }
  })

  it('projects decrypted warranty_claim fields while omitting return_label_url and tenant_id', () => {
    const result = projectGdprReturnRecord(
      {
        id: CLAIM_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        claim_number: 'RMA-2026-0001',
        claim_type: 'warranty',
        status: 'in_review',
        channel: 'portal',
        priority: 'high',
        customer_id: CUSTOMER_ID,
        customer_name: 'Ada Lovelace',
        external_ref: 'EXT-100',
        contact_email: 'ada@example.com',
        return_label_url: 'https://carrier.example/return-label.pdf?token=SIGNED_RETURN_TOKEN',
        return_tracking_number: 'TRK-RET-123',
        return_carrier: 'dhl',
        escalation_level: 1,
        escalated_at: '2026-12-10T10:00:00.000Z',
        intake_message_ref: '<msg-1@example.com>',
        entitlement_source: 'order',
        vendor_name: 'Acme Devices',
        vendor_ref: 'VND-1',
        order_id: ORDER_ID,
        order_number: 'ORD-2026-0042',
        awaiting_staff_reply: true,
        sales_return_id: null,
        replacement_order_id: null,
        credit_memo_id: null,
        source_claim_id: null,
        advance_replacement: false,
        advance_shipped_at: null,
        reason_code: 'defective',
        rejection_reason_code: null,
        resolution_summary: 'Reviewed under warranty',
        notes: 'Customer reported dead battery',
        currency_code: 'EUR',
        total_claimed_amount: '120.00',
        total_approved_amount: '120.00',
        total_recovered_amount: null,
        sla_due_at: '2026-12-12T10:00:00.000Z',
        sla_paused_at: null,
        sla_at_risk_notified_at: null,
        sla_breached_notified_at: null,
        submitted_at: '2026-12-09T10:00:00.000Z',
        resolved_at: null,
        closed_at: null,
        assignee_user_id: USER_ID,
        created_at: '2026-12-09T09:50:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim'],
    )

    expect(result.projected.claim_number).toBe('RMA-2026-0001')
    expect(result.projected.contact_email).toBe('ada@example.com')
    expect(result.projected.notes).toBe('Customer reported dead battery')
    expect(result.projected.return_tracking_number).toBe('TRK-RET-123')
    expect(result.projected.return_carrier).toBe('dhl')
    expect(result.omittedFields).toEqual(['return_label_url', 'tenant_id'])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('SIGNED_RETURN_TOKEN')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects reviewed assessment_payload leaves and business_hours leaves while omitting unreviewed nested keys, escalation_tiers, steps, event payloads, and SLA lease tokens', () => {
    const lineResult = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888881',
        claim_id: CLAIM_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        line_no: 1,
        product_id: null,
        variant_id: null,
        sku: 'SKU-1',
        product_name: 'Widget Pro',
        order_line_id: null,
        serial_number: 'SN-1001',
        lot_number: 'LOT-9',
        purchase_date: '2026-01-15T00:00:00.000Z',
        warranty_months: 24,
        warranty_expires_at: '2028-01-15T00:00:00.000Z',
        warranty_status: 'in_warranty',
        fault_code: 'BATTERY',
        fault_description: 'Will not hold charge',
        qty_claimed: '1.0000',
        qty_approved: '1.0000',
        qty_received: '1.0000',
        condition_on_receipt: 'intact',
        condition_grade: 'B',
        quarantine_status: 'none',
        inspection_notes: 'Verified dead cell',
        assessment_payload: {
          generatedAt: '2026-12-10T10:00:00.000Z',
          damage: {
            damageType: 'battery_failure',
            severity: 'moderate',
            probableCause: 'manufacturing_defect',
            misuseSuspected: false,
            confidence: 0.92,
            summary: 'Cell degradation detected',
            rawPromptDebug: 'OMIT_RAW_AI_DEBUG',
          },
          proof: {
            purchaseDate: '2026-01-15',
            serialNumber: 'SN-1001',
            amount: '120.00',
            currency: 'EUR',
            merchant: 'Acme Store',
            confidence: 0.95,
            rawOcrText: 'OMIT_RAW_OCR',
          },
          internalProviderTrace: { apiKey: 'OMIT_TRACE' },
        },
        disposition: 'replace',
        line_status: 'inspected',
        credit_amount: '120.00',
        restocking_fee: '0.00',
        core_charge_amount: null,
        core_credit_amount: null,
        vendor_claim_line_id: null,
        vendor_name: 'Acme Devices',
        created_at: '2026-12-09T09:50:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim_line'],
    )
    expect(lineResult.projected.assessment_payload).toEqual({
      generatedAt: '2026-12-10T10:00:00.000Z',
      damage: {
        damageType: 'battery_failure',
        severity: 'moderate',
        probableCause: 'manufacturing_defect',
        misuseSuspected: false,
        confidence: 0.92,
        summary: 'Cell degradation detected',
      },
      proof: {
        purchaseDate: '2026-01-15',
        serialNumber: 'SN-1001',
        amount: '120.00',
        currency: 'EUR',
        merchant: 'Acme Store',
        confidence: 0.95,
      },
    })
    expect(lineResult.omittedFields).toEqual(['tenant_id'])
    expect(lineResult.omittedNestedPaths).toEqual([
      'assessment_payload.damage.rawPromptDebug',
      'assessment_payload.internalProviderTrace.apiKey',
      'assessment_payload.proof.rawOcrText',
    ])

    const settingsResult = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888882',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        sla_hours: 48,
        sla_pause_on_info_requested: true,
        sla_at_risk_threshold_pct: 75,
        auto_approve_enabled: false,
        auto_approve_max_amount: '100.00',
        auto_approve_currency_code: 'EUR',
        auto_approve_require_in_warranty: true,
        default_warranty_months: 24,
        business_hours: {
          timezone: 'Europe/Warsaw',
          holidays: ['2026-12-25'],
          week: { mon: [{ start: '09:00', end: '17:00' }] },
          extraSecret: 'OMIT_BH_EXTRA',
        },
        escalation_tiers: [{ atPct: 80, action: 'notify' }],
        adjudication_use_rules: false,
        quarantine_grades: ['C', 'D'],
        return_label_provider: 'inpost',
        return_window_days: 30,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim_settings'],
    )
    expect(settingsResult.projected.business_hours).toEqual({
      timezone: 'Europe/Warsaw',
      holidays: ['2026-12-25'],
    })
    expect(settingsResult.projected.quarantine_grades).toEqual(['C', 'D'])
    expect(settingsResult.omittedFields).toEqual(['escalation_tiers', 'tenant_id'])
    expect(settingsResult.omittedNestedPaths).toEqual([
      'business_hours.extraSecret',
      'business_hours.week.mon',
    ])

    const guideResult = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888883',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        claim_type: 'warranty',
        reason_code: 'defective',
        title: 'Power troubleshooting',
        steps: { prompt: 'Does it turn on?', options: [{ label: 'No', resolution: 'Replace' }] },
        is_active: true,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-11-01T00:00:00.000Z',
        deleted_at: null,
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_troubleshooting_guide'],
    )
    expect(guideResult.projected.title).toBe('Power troubleshooting')
    expect(guideResult.omittedFields).toEqual(['steps', 'tenant_id'])

    const eventResult = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888884',
        claim_id: CLAIM_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        kind: 'comment',
        visibility: 'customer',
        body: 'Please send photo of serial label',
        payload: { labelUrl: 'https://carrier.example/secret-token', internalDiagnostic: 'OMIT_EVENT_PAYLOAD' },
        actor_user_id: USER_ID,
        actor_customer_id: null,
        created_at: '2026-12-10T10:00:00.000Z',
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim_event'],
    )
    expect(eventResult.projected).toEqual({
      id: '88888888-8888-4888-8888-888888888884',
      claim_id: CLAIM_ID,
      organization_id: ORG_ID,
      kind: 'comment',
      visibility: 'customer',
      body: 'Please send photo of serial label',
      actor_user_id: USER_ID,
      actor_customer_id: null,
      created_at: '2026-12-10T10:00:00.000Z',
    })
    expect(eventResult.omittedFields).toEqual(['payload', 'tenant_id'])

    const slaSignalResult = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888885',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        claim_id: CLAIM_ID,
        event_id: 'warranty_claims.claim.sla_at_risk',
        cycle_key: '2026-12-12T10:00:00.000Z',
        payload: { claimId: CLAIM_ID, tenantId: TENANT_ID, progressPct: 80 },
        lease_token: '99999999-9999-4999-8999-999999999999',
        lease_expires_at: '2026-12-10T10:15:00.000Z',
        published_at: '2026-12-10T10:05:00.000Z',
        created_at: '2026-12-10T10:04:00.000Z',
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim_sla_signal'],
    )
    expect(slaSignalResult.projected).toEqual({
      id: '88888888-8888-4888-8888-888888888885',
      organization_id: ORG_ID,
      claim_id: CLAIM_ID,
      event_id: 'warranty_claims.claim.sla_at_risk',
      cycle_key: '2026-12-12T10:00:00.000Z',
      lease_expires_at: '2026-12-10T10:15:00.000Z',
      published_at: '2026-12-10T10:05:00.000Z',
      created_at: '2026-12-10T10:04:00.000Z',
    })
    expect(slaSignalResult.omittedFields).toEqual(['lease_token', 'payload', 'tenant_id'])
  })

  it('projects registration, vendor policy, and sequence records including proof_attachment_id reference and primitive string[] reason codes', () => {
    const registration = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888886',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        serial_number: 'SN-2002',
        product_id: null,
        variant_id: null,
        sku: 'SKU-2',
        product_name: 'Widget Mini',
        customer_id: CUSTOMER_ID,
        order_id: ORDER_ID,
        purchase_date: '2026-02-01T00:00:00.000Z',
        warranty_months: 12,
        warranty_expires_at: '2027-02-01T00:00:00.000Z',
        coverage_type: 'standard',
        source: 'order',
        proof_attachment_id: PROOF_ATTACHMENT_ID,
        notes: 'Registered via order completion',
        created_at: '2026-02-01T01:00:00.000Z',
        updated_at: '2026-02-01T01:00:00.000Z',
        deleted_at: null,
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim_registration'],
    )
    expect(registration.projected.proof_attachment_id).toBe(PROOF_ATTACHMENT_ID)
    expect(registration.projected.notes).toBe('Registered via order completion')
    expect(registration.omittedFields).toEqual(['tenant_id'])

    const vendorPolicy = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888887',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        vendor_name: 'Acme Devices',
        vendor_ref: 'VND-1',
        coverage_months: 24,
        claimable_reason_codes: ['defective', 'doa'],
        recovery_rate_pct: '85.00',
        contact_email: 'rma@acme.example',
        auto_generate_recovery: true,
        is_active: true,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-11-01T00:00:00.000Z',
        deleted_at: null,
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_vendor_policy'],
    )
    expect(vendorPolicy.projected.claimable_reason_codes).toEqual(['defective', 'doa'])
    expect(vendorPolicy.projected.contact_email).toBe('rma@acme.example')
    expect(vendorPolicy.omittedFields).toEqual(['tenant_id'])

    const sequence = projectGdprReturnRecord(
      {
        id: '88888888-8888-4888-8888-888888888888',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        claim_type: 'warranty',
        next_number: 42,
        created_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-12-10T00:00:00.000Z',
      },
      warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim_sequence'],
    )
    expect(sequence.projected).toEqual({
      id: '88888888-8888-4888-8888-888888888888',
      organization_id: ORG_ID,
      claim_type: 'warranty',
      next_number: 42,
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    })
    expect(sequence.omittedFields).toEqual(['tenant_id'])
  })

  it('encrypts, decrypts, and projects warranty_claim encrypted scalar fields cleanly with zero ciphertext leakage', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const key = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          const entityId = /entity_id = \?/.test(sql) ? params[0] : null
          return warrantyClaimsEncryptionMaps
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
        'warranty_claims:warranty_claim',
        {
          id: CLAIM_ID,
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          claim_number: 'RMA-2026-0099',
          claim_type: 'warranty',
          status: 'submitted',
          channel: 'portal',
          priority: 'normal',
          contact_email: 'ada@example.com',
          notes: 'Encrypted customer note',
          resolution_summary: 'Encrypted resolution summary',
          return_label_url: 'https://carrier.example/label?sig=SECRET_SIG',
          created_at: '2026-12-10T10:00:00.000Z',
          updated_at: '2026-12-10T10:00:00.000Z',
        },
        TENANT_ID,
        ORG_ID,
      )
      expect(isEncryptedPayloadShape(encrypted.contact_email)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.notes)).toBe(true)
      expect(isEncryptedPayloadShape(encrypted.resolution_summary)).toBe(true)

      const decrypted = await encryption.decryptEntityPayload(
        'warranty_claims:warranty_claim',
        encrypted,
        TENANT_ID,
        ORG_ID,
      )
      const result = projectGdprReturnRecord(
        decrypted,
        warrantyClaimsDataExit.gdprReturn!.entities!['warranty_claims:warranty_claim'],
      )
      expect(result.projected.contact_email).toBe('ada@example.com')
      expect(result.projected.notes).toBe('Encrypted customer note')
      expect(result.projected.resolution_summary).toBe('Encrypted resolution summary')
      expect(result.omittedFields).toEqual(['return_label_url', 'tenant_id'])
      expect(Object.values(result.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)
      expect(JSON.stringify(result.projected)).not.toContain('SECRET_SIG')
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })
})
