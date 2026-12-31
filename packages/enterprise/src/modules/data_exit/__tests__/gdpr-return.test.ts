import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { AwilixContainer } from 'awilix'
import auditLogsDataExit from '@open-mercato/core/modules/audit_logs/data-exit'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type {
  DataExitContext,
  ModuleDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { dataExitCreateRunSchema, resolveScopeRunMode } from '../data/validators'
import { parseExportArgs } from '../lib/cliArgs'
import { estimatePlan } from '../lib/estimator'
import { buildGdprReturnSummary, runProfile, sanitizeDynamicGdprNestedPaths, sanitizeGdprReturnPolicy, projectGdprReturnRow } from '../lib/gdprReturn'
import { moveIntoOutputDir, prepareFreshOutputDir } from '../lib/localOutput'
import { buildManifest, type DataExitManifest } from '../lib/manifest'
import {
  DERIVED_UNMAPPED_TABLES,
  getDerivedUnmappedTableReason,
  getLegacyUnmappedTableReason,
  LEGACY_UNMAPPED_TABLES,
  resolveConfiguredPgVectorTableName,
} from '../lib/secretsDenylist'
import { buildDataExitPlan } from '../lib/planner'
import { executeDataExit, type ExecutorDeps } from '../lib/runExecutor'
import { createExternalObjectReader } from '../lib/runtime'
import type { TableDescriptor } from '../lib/scope'
import { serializeRun } from '../lib/serialize'
import { DataExitError, readTableBatch, type SqlExecutor } from '../lib/tableJsonExporter'
import type { SealedPart } from '../lib/zipPartWriter'
import { readZip } from './helpers/zip-reader'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ATT_OK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ATT_FOREIGN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const ATT_BAD_PATH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const ATT_UNREADABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'
const ART_OK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'

let workspace: string
let outDir: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dx-gdpr-ws-'))
  outDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dx-gdpr-out-'))
})

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
  fs.rmSync(outDir, { recursive: true, force: true })
})

function makeTable(
  moduleId: string,
  entityName: string,
  tableName: string,
  columns: string[],
  entityId: string | null = `${moduleId}:${entityName}`,
): TableDescriptor {
  return {
    entityId,
    moduleId,
    tableName,
    columns: ['id', ...columns],
    primaryKey: ['id'],
    relations: [],
  }
}

const pgVectorColumns = ['id', 'driver_id', 'entity_id', 'record_id', 'tenant_id', 'organization_id', 'checksum', 'embedding']

it.each([
  ['command_recovery_namespace', 'audit_log_recovery_namespaces'],
  ['command_recovery_operation', 'audit_log_recovery_operations'],
])('keeps recovery row values out of the GDPR sanitizer and batch projection: %s', async (entityName, tableName) => {
  const snapshot = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../../core/src/modules/audit_logs/migrations/.snapshot-open-mercato.json'), 'utf8')) as {
    tables: Array<{ name: string; columns: Record<string, unknown> }>
  }
  const physical = snapshot.tables.find((table) => table.name === tableName)
  if (!physical) throw new Error('[internal] Recovery snapshot table is missing')
  const columns = Object.keys(physical.columns).filter((column) => column !== 'id').concat('unknown_future_column')
  const table = makeTable('audit_logs', entityName, tableName, columns)
  const policy = auditLogsDataExit.gdprReturn!.entities![`audit_logs:${entityName}`]
  expect(policy).toEqual({ allowFields: [] })
  const sanitized = sanitizeGdprReturnPolicy(table.columns, policy)
  expect(sanitized.exportedColumns).toEqual([])
  expect(sanitized.policy).toEqual({ allowFields: [] })
  const row = {
    ...Object.fromEntries(table.columns.map((column) => [column, `OMIT_${column}`])),
    id: ATT_OK,
    tenant_id: TENANT,
    organization_id: ORG_A,
    evidence_json: { plaintext: 'OMIT_PLAINTEXT', ciphertext: 'OMIT_CIPHERTEXT', receipt: { owner: 'OMIT_OWNER' } },
    unknown_future_column: { principal: 'OMIT_PRINCIPAL', key: 'OMIT_KEY' },
  }
  expect(projectGdprReturnRow(row, sanitized.policy).projected).toEqual({})
  const plan = buildDataExitPlan({
    tables: [table],
    declarations: [{ moduleId: 'audit_logs', ...auditLogsDataExit }],
    scope: { tenantId: TENANT, organizationId: ORG_A },
    profile: 'gdpr_return',
    includeFiles: false,
  })
  expect(plan.unresolvedSources).toEqual([])
  expect(plan.items).toHaveLength(1)
  const item = plan.items[0]
  if (item.kind !== 'table') throw new Error('[internal] Recovery GDPR table plan is missing')
  expect(item.plan.exportedColumns).toEqual([])
  const batch = await readTableBatch({
    exec: async (sql, params) => {
      expect(sql).toContain('"tenant_id"')
      expect(sql).toContain('"organization_id"')
      expect(params).toEqual(expect.arrayContaining([TENANT, ORG_A]))
      return [row]
    },
    plan: item.plan,
    scope: { tenantId: TENANT, organizationId: ORG_A },
    mode: 'plain', after: null, limit: 2,
    decrypt: async (_entityId, record) => record,
  })
  expect(batch.rows).toEqual([{}])
  expect(batch.cursor).toEqual([ATT_OK])
  expect(batch.unresolvedSources ?? []).toEqual([])
})

const sampleTables: TableDescriptor[] = [
  makeTable('customers', 'customer_person', 'customer_people', [
    'tenant_id',
    'organization_id',
    'display_name',
    'email',
    'email_hash',
    'password_hash',
    'secret_note',
    'metadata',
    'opaque_payload',
    'opaque_list',
  ]),
  makeTable('customers', 'customer_unprojected', 'customer_unprojected', ['tenant_id', 'organization_id', 'value']),
  makeTable('auth', 'session', 'sessions', ['tenant_id', 'token']),
  makeTable('backups', 'backup_run', 'backup_runs', ['storage_prefix']),
  makeTable('sales', 'sales_cache', 'sales_caches', ['tenant_id', 'organization_id', 'payload']),
  makeTable('attachments', 'attachment', 'attachments', [
    'tenant_id',
    'organization_id',
    'partition_code',
    'file_name',
    'mime_type',
    'file_size',
    'storage_driver',
    'storage_path',
    'entity_id',
    'record_id',
    'created_at',
  ]),
  makeTable('_unmapped', 'vector_search', 'vector_search', pgVectorColumns, null),
  makeTable('_unmapped', 'custom_unmapped_records', 'custom_unmapped_records', ['tenant_id', 'organization_id', 'payload'], null),
]

function extractArchiveEntries(parts: SealedPart[]): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  for (const part of parts) {
    for (const entry of readZip(part.filePath)) {
      if (entry.name === 'README.txt') continue
      entries.set(entry.name, entry.data)
    }
  }
  return entries
}

describe('GDPR tenant return — validators & CLI arguments', () => {
  it('accepts profile gdpr_return on scope runs and defaults mode to plain', () => {
    const parsed = dataExitCreateRunSchema.safeParse({
      organizationId: ORG_A,
      profile: 'gdpr_return',
    })
    expect(parsed.success).toBe(true)
    expect(resolveScopeRunMode(parsed.success ? parsed.data : {})).toBe('plain')
  })

  it('rejects encrypted mode and subject kind with profile gdpr_return', () => {
    expect(
      dataExitCreateRunSchema.safeParse({
        organizationId: ORG_A,
        profile: 'gdpr_return',
        mode: 'encrypted',
      }).success,
    ).toBe(false)
    expect(
      dataExitCreateRunSchema.safeParse({
        kind: 'subject',
        profile: 'gdpr_return',
        subjects: [{ kind: 'customers:person', id: ATT_OK }],
      }).success,
    ).toBe(false)
  })

  it('parses CLI --profile gdpr_return and optional --actor, requiring archive password and rejecting --mode encrypted', () => {
    const parsed = parseExportArgs([
      '--tenant',
      TENANT,
      '--organization',
      ORG_A,
      '--actor',
      ATT_OK,
      '--profile',
      'gdpr_return',
      '--archive-password',
      'StrongPass123',
      '--store',
    ])
    expect(parsed).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG_A,
      actorUserId: ATT_OK,
      profile: 'gdpr_return',
      mode: 'plain',
      archivePassword: 'StrongPass123',
      includeFiles: true,
    })
    expect(() =>
      parseExportArgs(['--tenant', TENANT, '--profile', 'gdpr_return', '--store']),
    ).toThrow('Archive password (--archive-password) is required for plain (decrypted) exports.')
    expect(() =>
      parseExportArgs(['--tenant', TENANT, '--profile', 'gdpr_return', '--mode', 'encrypted', '--store']),
    ).toThrow('data_exit.export.cli.gdprReturnRequiresPlain')
  })
})

describe('GDPR tenant return — planner default-deny, policy exemptions & unresolved sources', () => {
  it('distinguishes covered projections, policy exemptions, missing projections, and missing external sources', () => {
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'customers',
        denyFields: { 'customers:customer_person': ['secret_note'] },
        gdprReturn: {
          entities: {
            'customers:customer_person': {
              allowFields: [
                'display_name',
                'email',
                'email_hash',
                'password_hash',
                'secret_note',
                'opaque_payload',
                'opaque_list',
              ],
              allowNestedPaths: {
                metadata: ['shipping.city', 'shipping.client_secret'],
              },
            },
          },
        },
      },
      {
        moduleId: 'sales',
        exclude: { 'sales:sales_cache': { reason: 'Derived cache' } },
      },
    ]

    const plan = buildDataExitPlan({
      tables: sampleTables,
      declarations,
      scope: { tenantId: TENANT, organizationId: null },
      profile: 'gdpr_return',
      includeFiles: true,
      hashFieldsByEntity: { 'customers:customer_person': ['email_hash'] },
    })

    expect(plan.profile).toBe('gdpr_return')
    expect(plan.items).toHaveLength(1)
    const personItem = plan.items[0]
    expect(personItem.kind).toBe('table')
    if (personItem.kind === 'table') {
      // Forbidden fields (email_hash, password_hash, secret_note) are stripped even though listed in allowFields
      expect(personItem.plan.exportedColumns).toEqual([
        'display_name',
        'email',
        'metadata',
        'opaque_payload',
        'opaque_list',
      ])
      // id and organization_id are NOT in exportedColumns; organization_id is in internalReadColumns for decryption only
      expect(personItem.plan.internalReadColumns).toEqual(['organization_id'])
      expect(personItem.plan.gdprReturnPolicy).toEqual({
        allowFields: ['display_name', 'email', 'opaque_payload', 'opaque_list'],
        allowNestedPaths: { metadata: ['shipping.city'] },
      })
    }

    // Forbidden nested leaf path recorded by path name only
    expect(plan.omittedNestedPaths?.['customers:customer_person']).toEqual(['metadata.shipping.client_secret'])
    expect(plan.omittedColumns['customers:customer_person']).toEqual(
      expect.arrayContaining(['id', 'tenant_id', 'organization_id', 'email_hash', 'password_hash', 'secret_note']),
    )

    // Policy exemptions are separated from unresolved sources
    expect(plan.policyExemptions.map((entry) => [entry.table, entry.reason])).toEqual(
      expect.arrayContaining([
        ['sessions', 'credential_table'],
        ['backup_runs', 'global_table'],
        ['sales_caches', 'declared_exclusion'],
        ['vector_search', 'derived_unmapped_table'],
      ]),
    )
    expect(plan.unresolvedSources).toEqual(
      expect.arrayContaining([
        { kind: 'entity_projection', moduleId: 'customers', target: 'customers:customer_unprojected', reason: 'missing_projection' },
        { kind: 'entity_projection', moduleId: 'attachments', target: 'attachments:attachment', reason: 'missing_projection' },
        { kind: 'external_object_source', moduleId: 'attachments', target: 'attachments:attachment', reason: 'missing_external_object_source' },
        { kind: 'entity_projection', moduleId: '_unmapped', target: 'custom_unmapped_records', reason: 'unmapped_table_missing_projection' },
      ]),
    )
    expect(plan.unresolvedSources.some((entry) => entry.target === 'vector_search')).toBe(false)
  })

  it('classifies vector_search, the four retired pre-v0.3.4 catalog tables, and unmapped upgrade_action_runs narrowly as policy exemptions in tenant and org scopes', () => {
    const legacyUnmappedTables = [
      'catalog_product_options',
      'catalog_product_option_values',
      'catalog_product_variant_option_values',
      'catalog_product_relations',
      'upgrade_action_runs',
    ]
    const tables: TableDescriptor[] = [
      sampleTables[0],
      makeTable('_unmapped', 'vector_search', 'vector_search', pgVectorColumns, null),
      ...legacyUnmappedTables.map((name) =>
        makeTable('_unmapped', name, name, ['tenant_id', 'organization_id', 'metadata'], null),
      ),
    ]
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'customers',
        gdprReturn: {
          entities: {
            'customers:customer_person': { allowFields: ['display_name', 'email'] },
          },
        },
      },
    ]

    for (const scope of [
      { tenantId: TENANT, organizationId: null },
      { tenantId: TENANT, organizationId: ORG_A },
    ]) {
      const plan = buildDataExitPlan({
        tables,
        declarations,
        scope,
        profile: 'gdpr_return',
        includeFiles: true,
      })

      expect(plan.unresolvedSources).toEqual([])
      expect(plan.items.map((item) => item.strategyId)).toEqual(['table-json:customers:customer_person'])
      expect(plan.policyExemptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            moduleId: '_unmapped',
            table: 'vector_search',
            entityId: null,
            reason: 'derived_unmapped_table',
            detail: DERIVED_UNMAPPED_TABLES.vector_search,
          }),
          ...legacyUnmappedTables.map((tableName) =>
            expect.objectContaining({
              moduleId: '_unmapped',
              table: tableName,
              entityId: null,
              reason: 'legacy_unmapped_table',
              detail: LEGACY_UNMAPPED_TABLES[tableName],
            }),
          ),
        ]),
      )
    }

    // When optional @open-mercato/upgrade-actions IS enabled, mapped upgrade_action_runs still uses its declared projection
    const mappedUpgradeTable = makeTable(
      'upgrade_actions',
      'upgrade_action_run',
      'upgrade_action_runs',
      ['version', 'action_id', 'organization_id', 'tenant_id', 'completed_at', 'created_at'],
    )
    const mappedWithProjection = buildDataExitPlan({
      tables: [mappedUpgradeTable],
      declarations: [
        {
          moduleId: 'upgrade_actions',
          gdprReturn: {
            entities: {
              'upgrade_actions:upgrade_action_run': {
                allowFields: ['id', 'version', 'action_id', 'organization_id', 'completed_at', 'created_at'],
              },
            },
          },
        },
      ],
      scope: { tenantId: TENANT, organizationId: ORG_A },
      profile: 'gdpr_return',
    })
    expect(mappedWithProjection.policyExemptions).toEqual([])
    expect(mappedWithProjection.unresolvedSources).toEqual([])
    expect(mappedWithProjection.items.map((item) => item.strategyId)).toEqual([
      'table-json:upgrade_actions:upgrade_action_run',
    ])

    // And if mapped upgrade_action_runs lacked a projection, it fails closed rather than falling back to legacy exemption
    const mappedWithoutProjection = buildDataExitPlan({
      tables: [mappedUpgradeTable],
      declarations: [],
      scope: { tenantId: TENANT, organizationId: ORG_A },
      profile: 'gdpr_return',
    })
    expect(mappedWithoutProjection.policyExemptions).toEqual([])
    expect(mappedWithoutProjection.unresolvedSources).toEqual([
      {
        kind: 'entity_projection',
        moduleId: 'upgrade_actions',
        target: 'upgrade_actions:upgrade_action_run',
        reason: 'missing_projection',
      },
    ])
  })

  it('fails closed on ambiguous pre-rename legacy, prefix-lookalike, newer unknown, and non-_unmapped tables', () => {
    const unknownOrAmbiguousTables = [
      'catalog_variant_option_values', // pre-rename pre-Migration20251117134301 table; ambiguous if present
      'catalog_product_options_backup',
      'catalog_product_legacy_data',
      'vector_search_v2',
      'vector_search_backup',
      'custom_unmapped_records',
      'legacy_tenant_data',
      'constructor',
      'toString',
    ]
    const tables: TableDescriptor[] = [
      ...unknownOrAmbiguousTables.map((name) =>
        makeTable('_unmapped', name, name, ['tenant_id', 'organization_id', 'payload'], null),
      ),
      // Unmapped descriptor carrying a real moduleId rather than _unmapped must also fail closed
      makeTable('catalog', 'catalog_product_options', 'catalog_product_options', ['tenant_id', 'organization_id'], null),
    ]

    for (const scope of [
      { tenantId: TENANT, organizationId: null },
      { tenantId: TENANT, organizationId: ORG_A },
    ]) {
      const plan = buildDataExitPlan({
        tables,
        declarations: [],
        scope,
        profile: 'gdpr_return',
        includeFiles: false,
      })

      expect(plan.policyExemptions).toEqual([])
      expect(plan.items).toEqual([])
      expect(plan.unresolvedSources).toEqual(
        expect.arrayContaining([
          ...unknownOrAmbiguousTables.map((name) => ({
            kind: 'entity_projection',
            moduleId: '_unmapped',
            target: name,
            reason: 'unmapped_table_missing_projection',
          })),
          {
            kind: 'entity_projection',
            moduleId: 'catalog',
            target: 'catalog_product_options',
            reason: 'unmapped_table_missing_projection',
          },
        ]),
      )
      expect(plan.unresolvedSources).toHaveLength(unknownOrAmbiguousTables.length + 1)
    }
  })

  it('supports configured SEARCH_PGVECTOR_TABLE narrowly for unmapped tables only and never bypasses mapped entities or invalid names', () => {
    expect(resolveConfiguredPgVectorTableName({})).toBeNull()
    expect(resolveConfiguredPgVectorTableName({ SEARCH_PGVECTOR_TABLE: 'entity_indexes' })).toBeNull()
    expect(resolveConfiguredPgVectorTableName({ SEARCH_PGVECTOR_TABLE: 'custom_entities_storage' })).toBeNull()
    expect(resolveConfiguredPgVectorTableName({ SEARCH_PGVECTOR_TABLE: 'bad-table;drop' })).toBeNull()
    expect(resolveConfiguredPgVectorTableName({ SEARCH_PGVECTOR_TABLE: 'a'.repeat(55) })).toBeNull()
    expect(resolveConfiguredPgVectorTableName({ SEARCH_PGVECTOR_TABLE: 'custom_pgvec_index' })).toBe('custom_pgvec_index')
    expect(getDerivedUnmappedTableReason('custom_pgvec_index', pgVectorColumns, { SEARCH_PGVECTOR_TABLE: 'custom_pgvec_index' })).toMatch(
      /SEARCH_PGVECTOR_TABLE/,
    )
    expect(getDerivedUnmappedTableReason('other_table', pgVectorColumns, { SEARCH_PGVECTOR_TABLE: 'custom_pgvec_index' })).toBeNull()
    expect(getDerivedUnmappedTableReason(
      'custom_pgvec_index',
      ['id', 'tenant_id', 'organization_id', 'data'],
      { SEARCH_PGVECTOR_TABLE: 'custom_pgvec_index' },
    )).toBeNull()
    expect(getLegacyUnmappedTableReason('catalog_variant_option_values')).toBeNull()
    expect(getLegacyUnmappedTableReason('constructor')).toBeNull()

    const previous = process.env.SEARCH_PGVECTOR_TABLE
    try {
      process.env.SEARCH_PGVECTOR_TABLE = 'custom_pgvec_index'
      const plan = buildDataExitPlan({
        tables: [
          makeTable('_unmapped', 'custom_pgvec_index', 'custom_pgvec_index', pgVectorColumns, null),
          makeTable('_unmapped', 'other_unmapped', 'other_unmapped', ['tenant_id', 'organization_id', 'data'], null),
        ],
        declarations: [],
        scope: { tenantId: TENANT, organizationId: ORG_A },
        profile: 'gdpr_return',
      })
      expect(plan.policyExemptions).toEqual([
        expect.objectContaining({
          moduleId: '_unmapped',
          table: 'custom_pgvec_index',
          reason: 'derived_unmapped_table',
        }),
      ])
      expect(plan.unresolvedSources).toEqual([
        {
          kind: 'entity_projection',
          moduleId: '_unmapped',
          target: 'other_unmapped',
          reason: 'unmapped_table_missing_projection',
        },
      ])

      // Setting SEARCH_PGVECTOR_TABLE to a mapped entity table must NEVER exempt that mapped entity
      process.env.SEARCH_PGVECTOR_TABLE = 'customer_unprojected'
      const mappedCollisionPlan = buildDataExitPlan({
        tables: [sampleTables[1]], // customers:customer_unprojected (entityId !== null)
        declarations: [],
        scope: { tenantId: TENANT, organizationId: ORG_A },
        profile: 'gdpr_return',
      })
      expect(mappedCollisionPlan.policyExemptions).toEqual([])
      expect(mappedCollisionPlan.unresolvedSources).toEqual([
        {
          kind: 'entity_projection',
          moduleId: 'customers',
          target: 'customers:customer_unprojected',
          reason: 'missing_projection',
        },
      ])
    } finally {
      if (previous === undefined) delete process.env.SEARCH_PGVECTOR_TABLE
      else process.env.SEARCH_PGVECTOR_TABLE = previous
    }
  })

  it('preserves standard profile exports for vector_search and legacy unmapped catalog tables', () => {
    const tables: TableDescriptor[] = [
      sampleTables[0],
      makeTable('_unmapped', 'vector_search', 'vector_search', pgVectorColumns, null),
      makeTable('_unmapped', 'catalog_product_options', 'catalog_product_options', ['tenant_id', 'organization_id', 'code'], null),
      makeTable('_unmapped', 'catalog_product_option_values', 'catalog_product_option_values', ['tenant_id', 'organization_id', 'code'], null),
      makeTable('_unmapped', 'catalog_product_variant_option_values', 'catalog_product_variant_option_values', ['tenant_id', 'organization_id'], null),
      makeTable('_unmapped', 'catalog_product_relations', 'catalog_product_relations', ['tenant_id', 'organization_id'], null),
      makeTable('_unmapped', 'upgrade_action_runs', 'upgrade_action_runs', ['tenant_id', 'organization_id', 'version', 'action_id'], null),
    ]

    const standardPlan = buildDataExitPlan({
      tables,
      declarations: [],
      scope: { tenantId: TENANT, organizationId: ORG_A },
      profile: 'standard',
    })

    expect(standardPlan.policyExemptions).toEqual([])
    expect(standardPlan.unresolvedSources).toEqual([])
    expect(
      standardPlan.items
        .filter((item) => item.kind === 'table' && item.moduleId === '_unmapped')
        .map((item) => (item.kind === 'table' ? item.plan.table.tableName : ''))
        .sort(),
    ).toEqual([
      'catalog_product_option_values',
      'catalog_product_options',
      'catalog_product_relations',
      'catalog_product_variant_option_values',
      'upgrade_action_runs',
      'vector_search',
    ])
  })

  it('surfaces unresolvedSources and incomplete manifest status for standard plain exports missing gdprReturn projections', () => {
    const plan = buildDataExitPlan({
      tables: [sampleTables[0]],
      declarations: [],
      scope: { tenantId: TENANT, organizationId: ORG_A },
      profile: 'standard',
      mode: 'plain',
    })
    expect(plan.items).toEqual([])
    expect(plan.unresolvedSources).toEqual([
      {
        kind: 'entity_projection',
        moduleId: 'customers',
        target: 'customers:customer_person',
        reason: 'missing_projection',
      },
    ])
    const manifest = buildManifest({
      profile: 'standard',
      runId: 'run-plain-missing',
      scope: { tenantId: TENANT, organizationId: ORG_A },
      mode: 'plain',
      includeFiles: false,
      generatedAt: { startedAt: '2026-12-31T00:00:00Z', finishedAt: '2026-12-31T00:00:01Z' },
      modules: [],
      omittedColumns: {},
      excludedTables: plan.skipped,
      unresolvedSources: plan.unresolvedSources,
      excludedTenantShared: {},
      files: { ok: 0, failed: [] },
      oversizeParts: [],
      restartedItems: [],
      parts: [],
    })
    expect(manifest.status).toBe('incomplete')
    expect(manifest.unresolvedSources).toEqual(plan.unresolvedSources)
  })
})

describe('GDPR tenant return — post-decryption projection, external object isolation & manifest', () => {
  it('decrypts before projecting, excludes undeclared scope/cursor/opaque fields, validates external objects, and marks incomplete on missing sources', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'customers',
        denyFields: { 'customers:customer_person': ['secret_note'] },
        gdprReturn: {
          entities: {
            'customers:customer_person': {
              allowFields: ['display_name', 'email', 'opaque_payload', 'opaque_list'],
              allowNestedPaths: {
                metadata: ['shipping.city', 'shipping.nested_obj'],
              },
            },
          },
          externalObjects: [
            {
              id: 'customers.artifacts',
              kind: 'artifact',
              enumerate: async () => [
                { id: ART_OK, path: `artifacts/org_${ORG_A}/tenant_${TENANT}/report.txt`, contentType: 'text/plain', sizeBytes: 12 },
                { id: 'foreign-org-obj', path: `artifacts/org_${ORG_B}/tenant_${TENANT}/secret.txt`, contentType: 'text/plain', sizeBytes: 12 },
                { id: 'foreign-tenant-obj', path: `artifacts/org_${ORG_A}/tenant_${OTHER_TENANT}/secret.txt`, contentType: 'text/plain', sizeBytes: 12 },
                { id: 'traversal-obj', path: 'artifacts/../../etc/passwd', contentType: 'text/plain', sizeBytes: 12 },
                { id: 'data-exit-partition', path: 'data_exit/part-0001.zip', contentType: 'application/zip', sizeBytes: 12 },
                { id: '../evil-id', path: 'artifacts/safe.txt', contentType: 'text/plain', sizeBytes: 12 },
              ],
            },
            {
              id: 'customers.unavailable_source',
              kind: 'artifact',
              enumerate: async () => {
                throw new Error('RAW_SECRET_CONNECTION_STRING_MUST_NOT_LEAK')
              },
            },
          ],
        },
      },
      {
        moduleId: 'attachments',
        gdprReturn: {
          entities: {
            'attachments:attachment': {
              allowFields: ['file_name', 'mime_type', 'file_size'],
            },
          },
          externalObjects: [
            {
              id: 'attachments.files',
              kind: 'attachment',
              enumerate: async () => [
                { id: ATT_OK, path: `private/org_${ORG_A}/tenant_${TENANT}/ok.txt` },
                { id: ATT_FOREIGN, path: `private/org_${ORG_B}/tenant_${TENANT}/foreign.txt` },
                { id: ATT_BAD_PATH, path: `private/org_${ORG_A}/tenant_${TENANT}/bad.txt` },
                { id: ATT_UNREADABLE, path: `private/org_${ORG_A}/tenant_${TENANT}/missing.txt` },
                { id: 'not-a-uuid/../secret', path: 'private/safe.txt' },
              ],
            },
          ],
        },
      },
    ]

    const plan = buildDataExitPlan({
      tables: sampleTables.filter((t) => t.tableName === 'customer_people' || t.tableName === 'attachments'),
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: true,
      hashFieldsByEntity: { 'customers:customer_person': ['email_hash'] },
    })

    const personRows = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        organization_id: ORG_A,
        display_name: 'ENC:Alice Kowalska',
        email: 'ENC:alice@example.com',
        metadata: {
          shipping: {
            city: 'ENC:Warsaw',
            internal_note: 'DO_NOT_EMIT_INTERNAL_NOTE',
            nested_obj: { leak: 'DO_NOT_EMIT_NON_LEAF_OBJECT' },
          },
          undeclared_token: 'DO_NOT_EMIT_TOKEN',
        },
        opaque_payload: { rawSecret: 'DO_NOT_EMIT_OPAQUE_PAYLOAD' },
        opaque_list: [{ hidden: 'DO_NOT_EMIT_OPAQUE_ARRAY_OBJECT' }],
      },
    ]

    const attachmentRows: Record<string, Record<string, unknown>> = {
      [ATT_OK]: {
        id: ATT_OK,
        tenant_id: TENANT,
        organization_id: ORG_A,
        partition_code: 'private',
        file_name: '../../evil-original-name.txt',
        mime_type: 'text/plain',
        file_size: 11,
        storage_driver: 'local',
        storage_path: `org_${ORG_A}/tenant_${TENANT}/ok.txt`,
        entity_id: 'customers:customer_person',
        record_id: '00000000-0000-4000-8000-000000000001',
        created_at: '2026-12-01T10:00:00.000Z',
      },
      [ATT_BAD_PATH]: {
        id: ATT_BAD_PATH,
        tenant_id: TENANT,
        organization_id: ORG_A,
        partition_code: 'private',
        file_name: 'bad.txt',
        mime_type: 'text/plain',
        file_size: 5,
        storage_driver: 'local',
        storage_path: '../../../etc/passwd',
        entity_id: null,
        record_id: null,
        created_at: '2026-12-01T10:00:00.000Z',
      },
      [ATT_UNREADABLE]: {
        id: ATT_UNREADABLE,
        tenant_id: TENANT,
        organization_id: ORG_A,
        partition_code: 'private',
        file_name: 'missing.txt',
        mime_type: 'text/plain',
        file_size: 5,
        storage_driver: 'local',
        storage_path: `org_${ORG_A}/tenant_${TENANT}/missing.txt`,
        entity_id: null,
        record_id: null,
        created_at: '2026-12-01T10:00:00.000Z',
      },
    }

    const exec: SqlExecutor = async (sql, params) => {
      if (sql.includes('"customer_people"')) {
        // Ensure forbidden columns are never even selected from SQL
        expect(sql).not.toContain('password_hash')
        expect(sql).not.toContain('email_hash')
        expect(sql).not.toContain('secret_note')
        return personRows
      }
      if (sql.includes('"attachments"')) {
        if (sql.includes('in (')) {
          const requestedIds = params.slice(2) as string[]
          return requestedIds.map((id) => attachmentRows[id]).filter(Boolean)
        }
        return [attachmentRows[ATT_OK]]
      }
      return []
    }

    const decrypt = jest.fn(async (_entityId: string, row: Record<string, unknown>, rowScope: { tenantId: string; organizationId: string | null }) => {
      expect(rowScope).toEqual({ tenantId: TENANT, organizationId: ORG_A })
      const next = { ...row }
      if (typeof next.display_name === 'string') next.display_name = next.display_name.replace(/^ENC:/, '')
      if (typeof next.email === 'string') next.email = next.email.replace(/^ENC:/, '')
      if (next.metadata && typeof next.metadata === 'object') {
        const meta = next.metadata as { shipping?: { city?: string; internal_note?: string; nested_obj?: unknown }; undeclared_token?: string }
        next.metadata = {
          ...meta,
          shipping: {
            ...meta.shipping,
            city: meta.shipping?.city?.replace(/^ENC:/, ''),
          },
        }
      }
      return next
    })

    const readAttachmentCalls: string[] = []
    const readExternalCalls: Array<{ partitionCode: string; storagePath: string }> = []
    const sealed: SealedPart[] = []
    const deps: ExecutorDeps = {
      exec,
      decrypt,
      strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
      readAttachment: async (row) => {
        readAttachmentCalls.push(row.id)
        if (row.id === ATT_UNREADABLE) throw new Error('ENOENT /var/secret/path')
        return Readable.from([Buffer.from('hello-bytes')])
      },
      readExternalObject: async ({ partitionCode, storagePath }) => {
        readExternalCalls.push({ partitionCode, storagePath })
        return Readable.from([Buffer.from('artifact-ok!')])
      },
      onSeal: async (part) => {
        const target = path.join(outDir, part.fileName)
        fs.copyFileSync(part.filePath, target)
        fs.rmSync(part.filePath)
        sealed.push({ ...part, filePath: target })
      },
    }

    const result = await executeDataExit(
      {
        runId: 'run-gdpr-1',
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: true,
        partSizeBytes: 512 * 1024,
        plan,
        workspaceDir: workspace,
      },
      deps,
    )

    expect(result.status).toBe('incomplete')
    expect(decrypt).toHaveBeenCalled()

    const entries = extractArchiveEntries(sealed)
    const exportedPersonLines = entries.get('modules/customers/customer_person.jsonl')!.toString('utf8').trim().split('\n')
    expect(exportedPersonLines).toHaveLength(1)
    const exportedPerson = JSON.parse(exportedPersonLines[0])
    expect(exportedPerson).toEqual({
      display_name: 'Alice Kowalska',
      email: 'alice@example.com',
      metadata: { shipping: { city: 'Warsaw' } },
    })
    // Cursor/scope columns NOT allowlisted are omitted!
    expect(exportedPerson.id).toBeUndefined()
    expect(exportedPerson.tenant_id).toBeUndefined()
    expect(exportedPerson.organization_id).toBeUndefined()

    // Attachment bytes stored strictly under files/<uuid> with display-only metadata
    expect(entries.get(`files/${ATT_OK}`)?.toString('utf8')).toBe('hello-bytes')
    const attMeta = JSON.parse(entries.get(`files/${ATT_OK}.json`)!.toString('utf8'))
    expect(attMeta).toMatchObject({ id: ATT_OK, file_name: '../../evil-original-name.txt' })
    expect(attMeta.storage_path).toBeUndefined()
    expect(attMeta.storage_driver).toBeUndefined()
    // Bad-path attachment and foreign attachment were NEVER opened
    expect(readAttachmentCalls).toEqual([ATT_OK, ATT_UNREADABLE])

    // Valid module artifact stored under external/<module>/<source>/<id>; foreign/traversal artifacts NEVER opened
    expect(entries.get(`external/customers/artifacts/${ART_OK}`)?.toString('utf8')).toBe('artifact-ok!')
    const artMeta = JSON.parse(entries.get(`external/customers/artifacts/${ART_OK}.json`)!.toString('utf8'))
    expect(artMeta).toEqual({
      id: ART_OK,
      sourceId: 'customers.artifacts',
      kind: 'artifact',
      contentType: 'text/plain',
      sizeBytes: 12,
    })
    expect(readExternalCalls).toEqual([{ partitionCode: 'artifacts', storagePath: `org_${ORG_A}/tenant_${TENANT}/report.txt` }])

    // Manifest records profile, omissions (names only), external object results, and unresolved sources — ZERO raw values or secrets!
    const manifestText = entries.get('manifest.json')!.toString('utf8')
    const manifest = JSON.parse(manifestText) as DataExitManifest
    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.status).toBe('incomplete')
    expect(manifest.omittedColumns['customers:customer_person']).toEqual(
      expect.arrayContaining(['id', 'organization_id', 'opaque_payload', 'opaque_list', 'password_hash', 'email_hash']),
    )
    expect(manifest.omittedNestedPaths?.['customers:customer_person']).toEqual(
      expect.arrayContaining([
        'metadata.shipping.internal_note',
        'metadata.shipping.nested_obj',
        'metadata.undeclared_token',
      ]),
    )
    expect(manifest.unresolvedSources).toEqual(
      expect.arrayContaining([
        { kind: 'external_object_source', moduleId: 'customers', target: 'customers.unavailable_source', reason: 'source_enumeration_failed' },
        { kind: 'external_object', moduleId: 'customers', target: 'customers.artifacts', reason: 'out_of_scope_or_not_found' },
        { kind: 'external_object', moduleId: 'customers', target: 'customers.artifacts', reason: 'invalid_object_path' },
        { kind: 'external_object', moduleId: 'customers', target: 'customers.artifacts', reason: 'invalid_object_id' },
        { kind: 'external_object', moduleId: 'attachments', target: 'attachments.files', reason: 'out_of_scope_or_not_found' },
        { kind: 'external_object', moduleId: 'attachments', target: 'attachments.files', reason: 'invalid_storage_path' },
        { kind: 'external_object', moduleId: 'attachments', target: 'attachments.files', reason: 'unreadable' },
      ]),
    )

    // Ensure NO excluded field values, NO raw error messages, NO raw bad IDs/paths leak into the manifest
    for (const forbidden of [
      'DO_NOT_EMIT_INTERNAL_NOTE',
      'DO_NOT_EMIT_NON_LEAF_OBJECT',
      'DO_NOT_EMIT_TOKEN',
      'DO_NOT_EMIT_OPAQUE_PAYLOAD',
      'DO_NOT_EMIT_OPAQUE_ARRAY_OBJECT',
      'RAW_SECRET_CONNECTION_STRING_MUST_NOT_LEAK',
      '/var/secret/path',
      '/etc/passwd',
      'not-a-uuid/../secret',
      '../evil-id',
    ]) {
      expect(manifestText).not.toContain(forbidden)
    }

    // Redacted summary for DB checkpoint + UI/API serialization
    const summary = buildGdprReturnSummary(manifest)
    expect(summary).toMatchObject({
      profile: 'gdpr_return',
      externalObjectsOk: 2,
      externalObjectsFailed: 9,
    })
    expect(summary!.unresolvedCount).toBeGreaterThan(0)
    expect(runProfile({ checkpoint: { failedFiles: [], profile: 'gdpr_return' } })).toBe('gdpr_return')
    const serialized = serializeRun({
      id: '55555555-5555-4555-8555-555555555555',
      tenantId: TENANT,
      organizationId: ORG_A,
      kind: 'scope',
      mode: 'plain',
      includeFiles: true,
      archiveEncrypted: false,
      partSizeBytes: '1048576',
      moduleIds: null,
      status: 'incomplete',
      resumable: false,
      cancelRequested: false,
      attempt: 1,
      checkpoint: { failedFiles: [], profile: 'gdpr_return', gdprReturnSummary: summary },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    expect(serialized.profile).toBe('gdpr_return')
    expect(serialized.gdprReturnSummary?.unresolvedCount).toBe(summary!.unresolvedCount)
  })

  it('completes cleanly when all in-scope entities have projections and all required external sources succeed', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'customers',
        gdprReturn: {
          entities: {
            'customers:customer_person': {
              allowFields: ['display_name', 'email'],
            },
          },
        },
      },
    ]
    const plan = buildDataExitPlan({
      tables: [sampleTables[0], sampleTables[2]], // customer_people + credential table sessions (policy exemption)
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: true,
    })
    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: 'run-gdpr-complete',
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: true,
        partSizeBytes: 512 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        exec: async () => [{ id: '00000000-0000-4000-8000-000000000001', organization_id: ORG_A, display_name: 'Jane', email: 'jane@example.com' }],
        decrypt: async (_entityId, row) => row,
        strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
        onSeal: async (part) => {
          const target = path.join(outDir, part.fileName)
          fs.copyFileSync(part.filePath, target)
          fs.rmSync(part.filePath)
          sealed.push({ ...part, filePath: target })
        },
      },
    )

    expect(result.status).toBe('completed')
    expect(result.manifest).toMatchObject({
      profile: 'gdpr_return',
      status: 'complete',
      unresolvedSources: [],
    })
    expect(result.manifest?.policyExemptions).toEqual([
      expect.objectContaining({ table: 'sessions', reason: 'credential_table' }),
    ])
  })

  it('estimates external object sources and surfaces unresolved sources without crashing when one source fails', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'customers',
        gdprReturn: {
          entities: {
            'customers:customer_person': { allowFields: ['display_name'] },
          },
          externalObjects: [
            {
              id: 'customers.ok_artifacts',
              kind: 'artifact',
              enumerate: async () => [{ id: ART_OK, path: `artifacts/org_${ORG_A}/a.txt`, sizeBytes: 1024 }],
            },
            {
              id: 'customers.down_artifacts',
              kind: 'artifact',
              enumerate: async () => {
                throw new Error('storage down')
              },
            },
          ],
        },
      },
    ]
    const plan = buildDataExitPlan({
      tables: [sampleTables[0], sampleTables[1]],
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: true,
    })
    const exec: SqlExecutor = async (sql) => {
      if (sql.includes('pg_class')) return [{ reltuples: '10', bytes: '5120' }]
      return [{ count: '3' }]
    }
    const estimate = await estimatePlan({
      exec,
      plan,
      scope,
      includeFiles: true,
      partSizeBytes: 64 * 1024 * 1024,
      strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
    })
    expect(estimate.profile).toBe('gdpr_return')
    expect(estimate.incomplete).toBe(true)
    expect(estimate.totals.records).toBe(3)
    expect(estimate.totals.files).toBe(1)
    expect(estimate.externalObjectSources).toEqual([
      expect.objectContaining({ sourceId: 'customers.down_artifacts', status: 'failed', objects: 0 }),
      expect.objectContaining({ sourceId: 'customers.ok_artifacts', status: 'ok', objects: 1, bytes: 1024 }),
    ])
    expect(estimate.unresolvedSources).toEqual(
      expect.arrayContaining([
        { kind: 'entity_projection', moduleId: 'customers', target: 'customers:customer_unprojected', reason: 'missing_projection' },
        { kind: 'external_object_source', moduleId: 'customers', target: 'customers.down_artifacts', reason: 'source_enumeration_failed' },
      ]),
    )
  })

  it('refuses linked and pre-existing destinations and leaves outside files untouched', async () => {
    const outsideDir = path.join(outDir, 'outside')
    fs.mkdirSync(outsideDir)
    const outsideFile = path.join(outsideDir, 'sentinel.txt')
    fs.writeFileSync(outsideFile, 'do-not-touch')

    const linkedTarget = path.join(outDir, 'linked-dest')
    fs.symlinkSync(outsideDir, linkedTarget, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(prepareFreshOutputDir(linkedTarget)).rejects.toThrow('symbolic link')

    const preExistingDir = path.join(outDir, 'existing-dest')
    fs.mkdirSync(preExistingDir)
    const existingFile = path.join(preExistingDir, 'existing.txt')
    fs.writeFileSync(existingFile, 'keep-me')
    await expect(prepareFreshOutputDir(preExistingDir)).rejects.toThrow('must be empty')

    const freshDir = await prepareFreshOutputDir(path.join(outDir, 'fresh-dest'))
    const tempPart = path.join(workspace, 'part-0001.zip')
    fs.writeFileSync(tempPart, 'zip-content')
    await expect(moveIntoOutputDir(tempPart, freshDir, '../outside/sentinel.txt')).rejects.toThrow('must be a basename')

    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('do-not-touch')
    expect(fs.readFileSync(existingFile, 'utf8')).toBe('keep-me')
  })
})

describe('GDPR tenant return — encrypted JSONB snapshot parsing & sealed agent artifact streaming', () => {
  const previousEnc = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnc
  })

  function createTestEncryptionService() {
    const key = crypto.randomBytes(32).toString('base64')
    const em = {
      execute: jest.fn(async () => [
        {
          entity_id: 'sales:sales_order',
          fields_json: [
            { field: 'comments' },
            { field: 'customer_snapshot' },
            { field: 'payment_method_snapshot' },
            { field: 'totals_snapshot' },
            { field: 'metadata' },
          ],
        },
      ]),
    }
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
      createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    }
    return new TenantDataEncryptionService(em as never, { kms })
  }

  it('parses decrypted JSONB snapshots for allowNestedPaths after verified decryption and refuses opaque or unencrypted JSON strings', async () => {
    const encryption = createTestEncryptionService()
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const orderTable = makeTable('sales', 'sales_order', 'sales_orders', [
      'tenant_id',
      'organization_id',
      'order_number',
      'comments',
      'customer_snapshot',
      'payment_method_snapshot',
      'totals_snapshot',
      'unencrypted_raw_json',
      'metadata',
    ])
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'sales',
        gdprReturn: {
          entities: {
            'sales:sales_order': {
              allowFields: ['id', 'organization_id', 'order_number', 'comments'],
              allowNestedPaths: {
                customer_snapshot: ['customer.displayName', 'customer.primaryEmail'],
                payment_method_snapshot: ['code', 'providerSettings'],
                totals_snapshot: ['grandTotalGrossAmount'],
                unencrypted_raw_json: ['allowed'],
              },
            },
          },
        },
      },
    ]

    const encryptedRow = await encryption.encryptEntityPayload(
      'sales:sales_order',
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        tenant_id: TENANT,
        organization_id: ORG_A,
        order_number: 'ORD-001',
        comments: '{"literalText":"keep-as-string"}',
        customer_snapshot: {
          customer: {
            displayName: 'Jan Nowak',
            primaryEmail: 'jan@example.com',
            internalRisk: 99,
          },
          opaqueExtra: 'MUST_NOT_LEAK_CUSTOMER',
        },
        // Non-leaf object at allowlisted path must be refused
        payment_method_snapshot: {
          code: 'stripe_card',
          providerSettings: { webhookSecret: 'MUST_NOT_LEAK_WEBHOOK_SECRET' },
        },
        // Encrypted JSON array in allowNestedPaths must be refused as opaque JSON
        totals_snapshot: [{ hiddenMargin: 'MUST_NOT_LEAK_ARRAY' }],
        // Unencrypted raw JSON string (never decrypted) must be refused
        unencrypted_raw_json: '{"allowed":"MUST_NOT_PARSE_UNENCRYPTED_STRING"}',
        metadata: { internalToken: 'MUST_NOT_LEAK_META' },
      },
      TENANT,
      ORG_A,
    )

    const plan = buildDataExitPlan({
      tables: [orderTable],
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: false,
    })

    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: 'run-gdpr-jsonb',
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: false,
        partSizeBytes: 512 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        exec: async () => [encryptedRow],
        decrypt: async (entityId, row, rowScope) =>
          encryption.decryptEntityPayload(entityId, row, rowScope.tenantId, rowScope.organizationId),
        strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
        onSeal: async (part) => {
          const target = path.join(outDir, part.fileName)
          fs.copyFileSync(part.filePath, target)
          fs.rmSync(part.filePath)
          sealed.push({ ...part, filePath: target })
        },
      },
    )

    expect(result.status).toBe('completed')
    const entries = extractArchiveEntries(sealed)
    const exportedOrder = JSON.parse(entries.get('modules/sales/sales_order.jsonl')!.toString('utf8').trim())
    expect(exportedOrder).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      organization_id: ORG_A,
      order_number: 'ORD-001',
      comments: '{"literalText":"keep-as-string"}',
      customer_snapshot: {
        customer: {
          displayName: 'Jan Nowak',
          primaryEmail: 'jan@example.com',
        },
      },
      payment_method_snapshot: {
        code: 'stripe_card',
      },
    })
    expect(exportedOrder.totals_snapshot).toBeUndefined()
    expect(exportedOrder.unencrypted_raw_json).toBeUndefined()
    expect(exportedOrder.metadata).toBeUndefined()

    const manifestText = entries.get('manifest.json')!.toString('utf8')
    const manifest = JSON.parse(manifestText) as DataExitManifest
    expect(manifest.omittedColumns['sales:sales_order']).toEqual(
      expect.arrayContaining(['metadata', 'tenant_id', 'totals_snapshot', 'unencrypted_raw_json']),
    )
    expect(manifest.omittedNestedPaths?.['sales:sales_order']).toEqual(
      expect.arrayContaining([
        'customer_snapshot.customer.internalRisk',
        'customer_snapshot.opaqueExtra',
        'payment_method_snapshot.providerSettings',
      ]),
    )
    for (const secret of [
      'MUST_NOT_LEAK_CUSTOMER',
      'MUST_NOT_LEAK_WEBHOOK_SECRET',
      'MUST_NOT_LEAK_ARRAY',
      'MUST_NOT_PARSE_UNENCRYPTED_STRING',
      'MUST_NOT_LEAK_META',
    ]) {
      expect(manifestText).not.toContain(secret)
      expect(JSON.stringify(exportedOrder)).not.toContain(secret)
    }

    // Fail closed if decryption leaves ciphertext on an allowNestedPaths column
    await expect(
      executeDataExit(
        {
          runId: 'run-gdpr-undecrypted',
          scope,
          mode: 'plain',
          profile: 'gdpr_return',
          includeFiles: false,
          partSizeBytes: 512 * 1024,
          plan,
          workspaceDir: workspace,
        },
        {
          exec: async () => [encryptedRow],
          decrypt: async (_entityId, row) => row,
          strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
          onSeal: async () => undefined,
        },
      ),
    ).rejects.toThrow(DataExitError)
  })

  it('streams sealed agent artifacts via owner DI agentArtifactDataExitService.openArtifactStream and fails closed when missing', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const ART_MISSING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    const ART_BOUNDARY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3'
    const artifactTable = makeTable('agent_orchestrator', 'agent_run_artifact', 'agent_run_artifacts', [
      'tenant_id',
      'organization_id',
      'run_id',
      'file_name',
      'mime_type',
      'file_size',
    ])

    // 1. Missing external source of required kind fails closed in planner
    const planWithoutSource = buildDataExitPlan({
      tables: [artifactTable],
      declarations: [
        {
          moduleId: 'agent_orchestrator',
          gdprReturn: {
            entities: {
              'agent_orchestrator:agent_run_artifact': {
                allowFields: ['id', 'organization_id', 'file_name'],
              },
            },
          },
        },
      ],
      scope,
      profile: 'gdpr_return',
      includeFiles: true,
    })
    expect(planWithoutSource.unresolvedSources).toEqual(
      expect.arrayContaining([
        {
          kind: 'external_object_source',
          moduleId: 'agent_orchestrator',
          target: 'agent_orchestrator:agent_run_artifact',
          reason: 'missing_external_object_source',
        },
      ]),
    )

    // 2. Wired owner DI openArtifactStream streams decrypted bytes without touching storageDriverFactory
    const openArtifactStream = jest.fn(async (reqScope: { tenantId: string; organizationId: string | null }, artifactId: string) => {
      expect(reqScope).toEqual(scope)
      if (artifactId === ART_MISSING) throw new Error('[internal] agent_artifact_not_found')
      if (artifactId === ART_BOUNDARY) throw new Error('[internal] agent_artifact_storage_boundary_violation')
      return {
        id: artifactId,
        fileName: 'summary.txt',
        mimeType: 'text/plain',
        fileSize: 22,
        stream: Readable.from([Buffer.from('decrypted-agent-bytes!')]),
      }
    })
    const resolveForPartition = jest.fn(async () => {
      throw new Error('storageDriverFactory must NOT be called for agent_orchestrator.run_artifacts')
    })
    const containerWithOwner = {
      resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
        if (name === 'agentArtifactDataExitService') return { openArtifactStream }
        if (name === 'storageDriverFactory') return { resolveForPartition }
        if (options?.allowUnregistered) return undefined
        throw new Error(`Unexpected resolve: ${name}`)
      },
    } as unknown as AwilixContainer

    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'agent_orchestrator',
        gdprReturn: {
          entities: {
            'agent_orchestrator:agent_run_artifact': {
              allowFields: ['id', 'organization_id', 'file_name', 'mime_type', 'file_size'],
            },
          },
          externalObjects: [
            {
              id: 'agent_orchestrator.run_artifacts',
              kind: 'artifact',
              enumerate: async () => [
                {
                  id: ART_OK,
                  path: `agent-run-artifacts/org_${ORG_A}/tenant_${TENANT}/${ART_OK}`,
                  contentType: 'text/plain',
                  sizeBytes: 22,
                },
                {
                  id: ART_MISSING,
                  path: `agent-run-artifacts/org_${ORG_A}/tenant_${TENANT}/${ART_MISSING}`,
                  contentType: 'text/plain',
                  sizeBytes: 10,
                },
                {
                  id: ART_BOUNDARY,
                  path: `agent-run-artifacts/org_${ORG_A}/tenant_${TENANT}/${ART_BOUNDARY}`,
                  contentType: 'text/plain',
                  sizeBytes: 10,
                },
              ],
            },
          ],
        },
      },
    ]

    const plan = buildDataExitPlan({
      tables: [artifactTable],
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: true,
    })
    expect(plan.unresolvedSources).toEqual([])

    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: 'run-gdpr-agent-artifacts',
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: true,
        partSizeBytes: 512 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        exec: async () => [],
        decrypt: async (_entityId, row) => row,
        strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
        readExternalObject: createExternalObjectReader(containerWithOwner),
        onSeal: async (part) => {
          const target = path.join(outDir, part.fileName)
          fs.copyFileSync(part.filePath, target)
          fs.rmSync(part.filePath)
          sealed.push({ ...part, filePath: target })
        },
      },
    )

    expect(resolveForPartition).not.toHaveBeenCalled()
    expect(openArtifactStream).toHaveBeenCalledTimes(3)
    expect(openArtifactStream).toHaveBeenCalledWith(scope, ART_OK)
    expect(result.status).toBe('incomplete')

    const entries = extractArchiveEntries(sealed)
    expect(entries.get(`external/agent_orchestrator/run_artifacts/${ART_OK}`)?.toString('utf8')).toBe('decrypted-agent-bytes!')
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as DataExitManifest
    expect(manifest.unresolvedSources).toEqual(
      expect.arrayContaining([
        { kind: 'external_object', moduleId: 'agent_orchestrator', target: 'agent_orchestrator.run_artifacts', reason: 'out_of_scope_or_not_found' },
        { kind: 'external_object', moduleId: 'agent_orchestrator', target: 'agent_orchestrator.run_artifacts', reason: 'invalid_storage_path' },
      ]),
    )

    // 3. When agentArtifactDataExitService is absent (even if storageDriverFactory exists), fail closed with storage_unavailable
    const containerWithoutOwner = {
      resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
        if (name === 'storageDriverFactory') return { resolveForPartition }
        if (options?.allowUnregistered) return undefined
        throw new Error(`Not registered: ${name}`)
      },
    } as unknown as AwilixContainer

    const sealedMissingOwner: SealedPart[] = []
    const missingOwnerResult = await executeDataExit(
      {
        runId: 'run-gdpr-agent-missing-owner',
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: true,
        partSizeBytes: 512 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        exec: async () => [],
        decrypt: async (_entityId, row) => row,
        strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
        readExternalObject: createExternalObjectReader(containerWithoutOwner),
        onSeal: async (part) => {
          const target = path.join(outDir, `missing-${part.fileName}`)
          fs.copyFileSync(part.filePath, target)
          fs.rmSync(part.filePath)
          sealedMissingOwner.push({ ...part, filePath: target })
        },
      },
    )

    expect(resolveForPartition).not.toHaveBeenCalled()
    expect(missingOwnerResult.status).toBe('incomplete')
    expect(missingOwnerResult.manifest?.unresolvedSources).toEqual([
      {
        kind: 'external_object',
        moduleId: 'agent_orchestrator',
        target: 'agent_orchestrator.run_artifacts',
        reason: 'storage_unavailable',
      },
    ])
  })

  it('asserts ciphertext only on projected output and preserves cf:-prefixed dynamic doc paths while still blocking secrets', async () => {
    expect(
      sanitizeDynamicGdprNestedPaths(
        { doc: ['title', 'cf:title', 'cf_summary', 'cf:password_hash', 'cf:api_secret'] },
        ['doc'],
      ),
    ).toEqual({
      doc: ['title', 'cf:title', 'cf_summary'],
    })

    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const otherDek = crypto.randomBytes(32).toString('base64')
    const legacyRemovedCipher = encryptWithAesGcm('legacy-removed-field', otherDek).value
    const storageTable = makeTable('entities', 'custom_entity_storage', 'custom_entities_storage', [
      'tenant_id',
      'organization_id',
      'entity_type',
      'entity_id',
      'doc',
    ])
    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'entities',
        gdprReturn: {
          entities: {
            'entities:custom_entity_storage': {
              allowFields: ['id', 'entity_type', 'entity_id', 'organization_id'],
              dynamicNestedColumns: ['doc'],
              resolveDynamicNestedPaths: async () => ({
                allowNestedPaths: { doc: ['cf:title'] },
              }),
            },
          },
        },
      },
    ]

    const plan = buildDataExitPlan({
      tables: [storageTable],
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: false,
    })

    // Non-allowlisted legacy ciphertext in doc must NOT abort gdpr_return, and cf:title IS exported
    const outDir = path.join(workspace, 'gdpr-cf-projected')
    fs.mkdirSync(outDir, { recursive: true })
    const sealed: SealedPart[] = []
    const okResult = await executeDataExit(
      {
        runId: 'run-gdpr-cf-ok',
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: false,
        partSizeBytes: 512 * 1024,
        plan,
        workspaceDir: workspace,
      },
      {
        exec: async () => [
          {
            id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
            tenant_id: TENANT,
            organization_id: ORG_A,
            entity_type: 'custom:doc_with_cf',
            entity_id: 'rec-cf-1',
            doc: {
              'cf:title': 'Decrypted CF Title',
              removed_encrypted_field: legacyRemovedCipher,
            },
          },
        ],
        decrypt: async (_entityId, row) => row,
        strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
        onSeal: async (part) => {
          const target = path.join(outDir, part.fileName)
          fs.copyFileSync(part.filePath, target)
          fs.rmSync(part.filePath)
          sealed.push({ ...part, filePath: target })
        },
      },
    )

    expect(okResult.status).toBe('completed')
    const entries = extractArchiveEntries(sealed)
    const rowsJsonl = entries.get('modules/entities/custom_entity_storage.jsonl')!.toString('utf8').trim()
    const exportedRow = JSON.parse(rowsJsonl)
    expect(exportedRow.doc).toEqual({ 'cf:title': 'Decrypted CF Title' })
    expect(rowsJsonl).not.toContain(legacyRemovedCipher)

    // Still fails closed if the PROJECTED allowlisted leaf itself remains ciphertext
    await expect(
      executeDataExit(
        {
          runId: 'run-gdpr-cf-projected-cipher',
          scope,
          mode: 'plain',
          profile: 'gdpr_return',
          includeFiles: false,
          partSizeBytes: 512 * 1024,
          plan,
          workspaceDir: workspace,
        },
        {
          exec: async () => [
            {
              id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
              tenant_id: TENANT,
              organization_id: ORG_A,
              entity_type: 'custom:doc_with_cf',
              entity_id: 'rec-cf-2',
              doc: {
                'cf:title': legacyRemovedCipher,
              },
            },
          ],
          decrypt: async (_entityId, row) => row,
          strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
          onSeal: async () => undefined,
        },
      ),
    ).rejects.toThrow(DataExitError)
  })
})
