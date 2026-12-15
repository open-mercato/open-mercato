import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import marketingDataExit from '../data-exit'
import marketingEncryptionMaps from '../encryption'
import marketingPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CAMPAIGN_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const SUBJECT_ID = '55555555-5555-4555-8555-555555555555'
const SEND_ID = '66666666-6666-4666-8666-666666666666'
const CODE_ID = '77777777-7777-4777-8777-777777777777'
const SEGMENT_ID = '88888888-8888-4888-8888-888888888888'
const ORDER_ID = '99999999-9999-4999-8999-999999999999'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'marketing_automation:marketing_campaign',
  'marketing_automation:marketing_campaign_revision',
  'marketing_automation:marketing_campaign_run',
  'marketing_automation:marketing_campaign_trigger',
  'marketing_automation:marketing_consent',
  'marketing_automation:marketing_consent_event',
  'marketing_automation:marketing_contact_preference',
  'marketing_automation:marketing_content_block',
  'marketing_automation:marketing_customer_score_entry',
  'marketing_automation:marketing_dispatch_dead_letter',
  'marketing_automation:marketing_inbound_hook',
  'marketing_automation:marketing_job_run',
  'marketing_automation:marketing_message_send',
  'marketing_automation:marketing_message_send_event',
  'marketing_automation:marketing_product_watch',
  'marketing_automation:marketing_referral_code',
  'marketing_automation:marketing_referral_redemption',
  'marketing_automation:marketing_score_rule',
  'marketing_automation:marketing_segment',
  'marketing_automation:marketing_segment_snapshot',
  'marketing_automation:marketing_subject_erasure',
  'marketing_automation:marketing_survey_prompt',
  'marketing_automation:marketing_value_boundaries',
]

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

function loadMarketingOrmAndSnapshot() {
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
      entityId: `marketing_automation:${toSnake(className)}`,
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

describe('marketing_automation data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and encryption intact', () => {
    const validated = validateDataExitDeclaration('marketing_automation', marketingDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'marketing_automation', declaration: marketingDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('marketing_automation')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'marketing_automation:marketing_campaign_run': ['claim_token'],
    })

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/packages\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure and encryption declarations unchanged.
    expect(marketingPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'marketing_automation.contacts',
        subjectKinds: ['customers:person'],
        identifierKinds: ['person_id', 'email'],
        handler: 'marketingAutomationPrivacyHandler',
        eraseMode: 'delete',
        erasePhase: 'dependant',
        eraseOrder: 55,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      }),
    ])
    expect(marketingPrivacy.dataClasses[0].tables).toHaveLength(11)
    expect(Object.keys(marketingPrivacy.exemptTables ?? {})).toHaveLength(12)
    expect(marketingEncryptionMaps).toEqual([
      { entityId: 'marketing_automation:marketing_survey_prompt', fields: [{ field: 'comment' }] },
      { entityId: 'marketing_automation:marketing_campaign_run', fields: [{ field: 'trigger_context' }] },
    ])
  })

  it('covers 100% of all 23 ORM entities and snapshot tables with valid scoping, safe columns, and detects missing owned sources', () => {
    const { entities, snapshotTables } = loadMarketingOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(23)

    expect(findMissingOwnedEntitySources(entities, marketingDataExit)).toEqual([])
    // Positive control: omitting an owned required entity policy must be detected.
    const withoutOne = { ...marketingDataExit.gdprReturn!.entities! }
    delete withoutOne['marketing_automation:marketing_consent']
    expect(
      findMissingOwnedEntitySources(entities, { gdprReturn: { entities: withoutOne } }),
    ).toEqual(['marketing_automation:marketing_consent'])

    // Foreign-module entity policies and external object prefixes must fail contract validation.
    expect(() =>
      validateDataExitDeclaration('marketing_automation', {
        gdprReturn: { entities: { 'customers:customer_entity': { allowFields: ['id'] } } },
      }),
    ).toThrow(/owned by another module/)
    expect(() =>
      validateDataExitDeclaration('marketing_automation', {
        gdprReturn: {
          externalObjects: [
            { id: 'attachments.files', kind: 'attachment', enumerate: async () => [] },
          ],
        },
      }),
    ).toThrow(/must be prefixed with its module id/)

    const declaredEntities = marketingDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    const nullableScopeTables = new Set(['marketing_dispatch_dead_letters'])
    const omittedDiagnostics = new Set(['last_error', 'error', 'occurrence_key'])

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)

      if (nullableScopeTables.has(entry.tableName)) {
        expect(entry.table.columns.tenant_id.nullable).toBe(true)
        expect(entry.table.columns.organization_id.nullable).toBe(true)
      } else {
        expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
        expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)
      }

      for (const denied of marketingDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(omittedDiagnostics.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }
    }
  })

  it('projects marketing_campaign_run and marketing_dispatch_dead_letter while omitting claim_token, opaque JSON/JSONB, occurrence_key, and error text', () => {
    const runProjection = projectGdprReturnRecord(
      {
        id: RUN_ID,
        campaign_id: CAMPAIGN_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        subject_entity_id: SUBJECT_ID,
        trigger_event_id: 'sales.order.created',
        occurrence_key: 'occ:OMIT_OCCURRENCE_KEY',
        variant_choices: { 'split-1': 'lane-a' },
        context: { subjectEntityId: SUBJECT_ID, tenantId: TENANT_ID, internalPatch: 'OMIT_CONTEXT' },
        trigger_context: { partnerEmail: 'OMIT_INBOUND_TRIGGER_PAYLOAD', phone: '+48123456789' },
        current_step_index: 2,
        current_step_id: 'step-wait-1',
        step_log: [{ stepId: 'step-1', status: 'ok', rawDetail: 'OMIT_STEP_LOG' }],
        status: 'waiting',
        resume_at: '2026-12-10T10:00:00.000Z',
        claimed_at: '2026-12-09T10:00:00.000Z',
        claim_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        attempts: 1,
        last_error: 'SMTP 550 OMIT_RAW_ERROR_DETAIL',
        next_retry_at: null,
        started_at: '2026-12-09T09:59:00.000Z',
        completed_at: null,
        created_at: '2026-12-09T09:59:00.000Z',
        updated_at: '2026-12-09T10:00:00.000Z',
        undeclared_extra: 'OMIT_RUN_EXTRA',
      },
      marketingDataExit.gdprReturn!.entities!['marketing_automation:marketing_campaign_run'],
    )

    expect(runProjection.projected).toEqual({
      id: RUN_ID,
      campaign_id: CAMPAIGN_ID,
      organization_id: ORG_ID,
      subject_entity_id: SUBJECT_ID,
      trigger_event_id: 'sales.order.created',
      current_step_index: 2,
      current_step_id: 'step-wait-1',
      status: 'waiting',
      resume_at: '2026-12-10T10:00:00.000Z',
      claimed_at: '2026-12-09T10:00:00.000Z',
      attempts: 1,
      next_retry_at: null,
      started_at: '2026-12-09T09:59:00.000Z',
      completed_at: null,
      created_at: '2026-12-09T09:59:00.000Z',
      updated_at: '2026-12-09T10:00:00.000Z',
    })
    expect(runProjection.omittedFields).toEqual([
      'claim_token',
      'context',
      'last_error',
      'occurrence_key',
      'step_log',
      'tenant_id',
      'trigger_context',
      'undeclared_extra',
      'variant_choices',
    ])
    const serializedRun = JSON.stringify(runProjection.projected)
    for (const secret of [
      'OMIT_OCCURRENCE_KEY',
      'OMIT_CONTEXT',
      'OMIT_INBOUND_TRIGGER_PAYLOAD',
      'OMIT_STEP_LOG',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      'OMIT_RAW_ERROR_DETAIL',
      'OMIT_RUN_EXTRA',
      TENANT_ID,
    ]) {
      expect(serializedRun).not.toContain(secret)
    }

    const deadLetterProjection = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        source: 'dispatch',
        event_id: 'marketing_automation.inbound.received',
        campaign_id: CAMPAIGN_ID,
        payload: { rawInboundSecret: 'OMIT_DEAD_LETTER_PAYLOAD' },
        error: 'TypeError: OMIT_DEAD_LETTER_STACK',
        created_at: '2026-12-09T10:00:00.000Z',
        updated_at: '2026-12-09T10:00:00.000Z',
      },
      marketingDataExit.gdprReturn!.entities!['marketing_automation:marketing_dispatch_dead_letter'],
    )
    expect(deadLetterProjection.projected).toEqual({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      organization_id: ORG_ID,
      source: 'dispatch',
      event_id: 'marketing_automation.inbound.received',
      campaign_id: CAMPAIGN_ID,
      created_at: '2026-12-09T10:00:00.000Z',
      updated_at: '2026-12-09T10:00:00.000Z',
    })
    expect(deadLetterProjection.omittedFields).toEqual(['error', 'payload', 'tenant_id'])
    expect(JSON.stringify(deadLetterProjection.projected)).not.toContain('OMIT_DEAD_LETTER_PAYLOAD')
    expect(JSON.stringify(deadLetterProjection.projected)).not.toContain('OMIT_DEAD_LETTER_STACK')
  })

  it('projects safe fields across all remaining 21 marketing_automation entities while omitting unreviewed JSON/JSONB, error text, and tenant_id', () => {
    const policies = marketingDataExit.gdprReturn!.entities!
    const ts = '2026-12-10T10:00:00.000Z'

    const campaign = projectGdprReturnRecord(
      {
        id: CAMPAIGN_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        name: 'Winback 90d',
        description: 'Re-engage dormant buyers',
        breaker_reset_at: null,
        breaker_tripped_at: null,
        is_enabled: true,
        definition: { steps: [{ id: 's1', type: 'send_email' }], secretNote: 'OMIT_DEF' },
        created_at: ts,
        updated_at: ts,
        deleted_at: null,
      },
      policies['marketing_automation:marketing_campaign'],
    )
    expect(campaign.omittedFields).toEqual(['definition', 'tenant_id'])
    expect(campaign.projected.name).toBe('Winback 90d')

    const trigger = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        campaign_id: CAMPAIGN_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        kind: 'schedule',
        event_id: null,
        schedule_value: '0 9 * * *',
        reentry_after_days: 90,
        sweep_source: 'expiring_quotes',
        sweep_params: { withinDays: 7, customToken: 'OMIT_SWEEP_PARAMS' },
        last_swept_at: ts,
        created_at: ts,
        updated_at: ts,
      },
      policies['marketing_automation:marketing_campaign_trigger'],
    )
    expect(trigger.omittedFields).toEqual(['sweep_params', 'tenant_id'])
    expect(trigger.projected.sweep_source).toBe('expiring_quotes')

    const revision = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        campaign_id: CAMPAIGN_ID,
        version: 4,
        name: 'Winback 90d',
        definition: { steps: [] },
        triggers: [{ kind: 'schedule' }],
        actor_id: 'staff-user-1',
        note: 'edit',
        created_at: ts,
      },
      policies['marketing_automation:marketing_campaign_revision'],
    )
    expect(revision.omittedFields).toEqual(['definition', 'tenant_id', 'triggers'])
    expect(revision.projected.version).toBe(4)

    const jobRun = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        kind: 'sweep',
        campaign_id: CAMPAIGN_ID,
        started_at: ts,
        finished_at: ts,
        status: 'completed',
        counters: { scanned: 120, enrolled: 14 },
        error: 'OMIT_JOB_ERROR',
      },
      policies['marketing_automation:marketing_job_run'],
    )
    expect(jobRun.omittedFields).toEqual(['counters', 'error', 'tenant_id'])
    expect(jobRun.projected.kind).toBe('sweep')

    const segment = projectGdprReturnRecord(
      {
        id: SEGMENT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        slug: 'lapsed-vip',
        name: 'Lapsed VIP',
        description: 'High LTV dormant buyers',
        expression: { operator: 'AND', rules: [{ field: 'orders.count', operator: '>', value: 3 }] },
        created_at: ts,
        updated_at: ts,
        deleted_at: null,
      },
      policies['marketing_automation:marketing_segment'],
    )
    expect(segment.omittedFields).toEqual(['expression', 'tenant_id'])
    expect(segment.projected.slug).toBe('lapsed-vip')

    const scoreRule = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        name: 'VIP Buyer Bonus',
        description: null,
        expression: { operator: 'AND', rules: [] },
        points: 25,
        is_enabled: true,
        created_at: ts,
        updated_at: ts,
        deleted_at: null,
      },
      policies['marketing_automation:marketing_score_rule'],
    )
    expect(scoreRule.omittedFields).toEqual(['expression', 'tenant_id'])
    expect(scoreRule.projected.points).toBe(25)

    const valueBoundaries = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc5',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        boundaries: { recencyDays: [7, 30, 90, 180] },
        buyer_count: 500,
        computed_at: ts,
        created_at: ts,
        updated_at: ts,
      },
      policies['marketing_automation:marketing_value_boundaries'],
    )
    expect(valueBoundaries.omittedFields).toEqual(['boundaries', 'tenant_id'])
    expect(valueBoundaries.projected.buyer_count).toBe(500)

    const scalarFixtures: Array<[string, Record<string, unknown>]> = [
      [
        'marketing_automation:marketing_message_send',
        {
          id: SEND_ID,
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          campaign_id: CAMPAIGN_ID,
          run_id: RUN_ID,
          step_id: 'step-1',
          subject_entity_id: SUBJECT_ID,
          channel: 'email',
          status: 'sent',
          suppression_reason: null,
          sent_at: ts,
          created_at: ts,
          updated_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_message_send_event',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          campaign_id: CAMPAIGN_ID,
          run_id: RUN_ID,
          step_id: 'step-1',
          send_id: SEND_ID,
          type: 'clicked',
          link_url: 'https://shop.example/sale',
          occurred_at: ts,
          created_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_customer_score_entry',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          points: 10,
          reason: 'Opened newsletter',
          source: 'campaign',
          campaign_id: CAMPAIGN_ID,
          run_id: RUN_ID,
          step_id: 'step-2',
          rule_sequence: null,
          occurred_at: ts,
          created_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_consent',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          channel: 'email',
          state: 'subscribed',
          reason: 'Opt-in at checkout',
          source: 'customer',
          created_at: ts,
          updated_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_consent_event',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          channel: 'email',
          state: 'subscribed',
          reason: 'Opt-in at checkout',
          source: 'customer',
          campaign_id: CAMPAIGN_ID,
          occurred_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_survey_prompt',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          campaign_id: CAMPAIGN_ID,
          run_id: RUN_ID,
          step_id: 'step-nps',
          question: 'How likely are you to recommend us?',
          score: 9,
          comment: 'Fast shipping and helpful support',
          asked_at: ts,
          sent_at: ts,
          answered_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_content_block',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd6',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          key: 'footer',
          name: 'Default Footer',
          html: '<footer>Acme Corp</footer>',
          created_at: ts,
          updated_at: ts,
          deleted_at: null,
        },
      ],
      [
        'marketing_automation:marketing_inbound_hook',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd7',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          campaign_id: CAMPAIGN_ID,
          name: 'Warehouse Webhook',
          revoked_at: null,
          received_count: 42,
          last_received_at: ts,
          last_outcome: 'matched',
          created_at: ts,
          updated_at: ts,
          deleted_at: null,
        },
      ],
      [
        'marketing_automation:marketing_referral_code',
        {
          id: CODE_ID,
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          referrer_entity_id: SUBJECT_ID,
          code: 'ACME-7X9K',
          created_at: ts,
          updated_at: ts,
          deleted_at: null,
        },
      ],
      [
        'marketing_automation:marketing_referral_redemption',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd8',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          code_id: CODE_ID,
          referrer_entity_id: SUBJECT_ID,
          referred_entity_id: '55555555-5555-4555-8555-555555555556',
          status: 'converted',
          order_id: ORDER_ID,
          order_total: '199.00',
          converted_at: ts,
          created_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_segment_snapshot',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          segment_id: SEGMENT_ID,
          day: '2026-12-10',
          size: 312,
          qualifier: 'exact',
          taken_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_product_watch',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd10',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          sku: 'SKU-100',
          currency_code: 'EUR',
          watched_price_gross: '79.99',
          notified_at: null,
          last_scanned_at: ts,
          notified_count: 0,
          created_at: ts,
          updated_at: ts,
          deleted_at: null,
        },
      ],
      [
        'marketing_automation:marketing_contact_preference',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd11',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          max_per_week: 2,
          paused_until: null,
          locale: 'en',
          source: 'portal',
          created_at: ts,
          updated_at: ts,
        },
      ],
      [
        'marketing_automation:marketing_subject_erasure',
        {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd12',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          erased_at: ts,
        },
      ],
    ]

    for (const [entityId, row] of scalarFixtures) {
      const projection = projectGdprReturnRecord(row, policies[entityId])
      expect(projection.omittedFields).toEqual(['tenant_id'])
      expect(projection.projected).not.toHaveProperty('tenant_id')
      expect(Object.keys(projection.projected).sort()).toEqual([...policies[entityId].allowFields].sort())
    }
  })

  it('decrypts marketing_survey_prompt.comment in plain mode and omits encrypted marketing_campaign_run.trigger_context in both ciphertext and plaintext', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const key = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          const entityId = /entity_id = \?/.test(sql) ? params[0] : null
          return marketingEncryptionMaps
            .filter((entry) => entityId === null || entry.entityId === entityId)
            .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
        }),
      }
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
        createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
      }
      const encryption = new TenantDataEncryptionService(em as never, {
        kms,
        isolatedKeyCache: true,
      })

      // 1. Safe encrypted survey comment projects cleanly after plain-mode decryption.
      const encryptedSurvey = await encryption.encryptEntityPayload(
        'marketing_automation:marketing_survey_prompt',
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          subject_entity_id: SUBJECT_ID,
          campaign_id: CAMPAIGN_ID,
          run_id: RUN_ID,
          step_id: 'step-nps',
          question: 'How did we do?',
          score: 10,
          comment: 'Great delivery experience',
          asked_at: '2026-12-10T10:00:00.000Z',
          sent_at: '2026-12-10T10:00:01.000Z',
          answered_at: '2026-12-10T11:00:00.000Z',
        },
        TENANT_ID,
        ORG_ID,
      )
      expect(isEncryptedPayloadShape(encryptedSurvey.comment)).toBe(true)

      const decryptedSurvey = await encryption.decryptEntityPayload(
        'marketing_automation:marketing_survey_prompt',
        encryptedSurvey,
        TENANT_ID,
        ORG_ID,
      )
      const projectedSurvey = projectGdprReturnRecord(
        decryptedSurvey,
        marketingDataExit.gdprReturn!.entities!['marketing_automation:marketing_survey_prompt'],
      )
      expect(projectedSurvey.projected.comment).toBe('Great delivery experience')
      expect(projectedSurvey.omittedFields).toEqual(['tenant_id'])
      expect(Object.values(projectedSurvey.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)

      // 2. Opaque encrypted trigger_context is omitted whether ciphertext or decrypted plaintext.
      const encryptedRun = await encryption.encryptEntityPayload(
        'marketing_automation:marketing_campaign_run',
        {
          id: RUN_ID,
          campaign_id: CAMPAIGN_ID,
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          trigger_event_id: 'marketing_automation.inbound.received',
          trigger_context: { secretPartnerKey: 'SECRET_TRIGGER_PAYLOAD' },
          claim_token: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
          current_step_index: 0,
          status: 'running',
          attempts: 0,
          started_at: '2026-12-10T10:00:00.000Z',
          created_at: '2026-12-10T10:00:00.000Z',
          updated_at: '2026-12-10T10:00:00.000Z',
        },
        TENANT_ID,
        ORG_ID,
      )
      expect(isEncryptedPayloadShape(encryptedRun.trigger_context)).toBe(true)

      const runPolicy = marketingDataExit.gdprReturn!.entities!['marketing_automation:marketing_campaign_run']
      const projectedCipherRun = projectGdprReturnRecord(encryptedRun, runPolicy)
      expect(projectedCipherRun.omittedFields).toEqual(['claim_token', 'tenant_id', 'trigger_context'])
      expect(JSON.stringify(projectedCipherRun.projected)).not.toContain('SECRET_TRIGGER_PAYLOAD')
      expect(Object.values(projectedCipherRun.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)

      const decryptedRun = await encryption.decryptEntityPayload(
        'marketing_automation:marketing_campaign_run',
        encryptedRun,
        TENANT_ID,
        ORG_ID,
      )
      const projectedPlainRun = projectGdprReturnRecord(decryptedRun, runPolicy)
      expect(projectedPlainRun.omittedFields).toEqual(['claim_token', 'tenant_id', 'trigger_context'])
      expect(JSON.stringify(projectedPlainRun.projected)).not.toContain('SECRET_TRIGGER_PAYLOAD')
      expect(JSON.stringify(projectedPlainRun.projected)).not.toContain('ffffffff-ffff-4fff-8fff-fffffffffff1')
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })
})
