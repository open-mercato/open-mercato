import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { projectGdprReturnRow } from '../../data_exit/lib/gdprReturn'
import { buildDataExitPlan } from '../../data_exit/lib/planner'
import { buildScopeFilter, type TableDescriptor } from '../../data_exit/lib/scope'
import { DENIED_TABLES, SECRET_COLUMN_PATTERN } from '../../data_exit/lib/secretsDenylist'
import securityDataExit from '../data-exit'
import securityEncryptionMaps from '../encryption'
import securityPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'

const EXPECTED_EXCLUDED_ENTITIES = [
  'security:mfa_challenge',
  'security:mfa_recovery_code',
  'security:sudo_session',
  'security:user_mfa_method',
]

const EXPECTED_PROJECTED_ENTITIES = [
  'security:known_device',
  'security:mfa_enforcement_policy',
  'security:mfa_verification_state',
  'security:sign_in_attempt',
  'security:sign_in_mfa_receipt',
  'security:sign_in_notification_intent',
  'security:sudo_challenge_config',
]

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['allowed_methods'])

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadSecurityOrmAndSnapshot() {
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
      entityId: `security:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadSecurityOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'security',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('security data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert for optional activation, and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('security', securityDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'security', declaration: securityDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('security')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(Object.keys(validated.gdprReturn?.entities ?? {}).sort()).toEqual(EXPECTED_PROJECTED_ENTITIES)

    // Keep data-exit.ts strictly declarative with zero runtime imports from data_exit or peers.
    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure declaration unchanged.
    expect(securityPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'security.mfa',
        subjectKinds: ['auth:user', 'customer_accounts:user'],
        handler: 'securityPrivacyHandler',
        eraseMode: 'delete',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of security ORM entities and snapshot tables with disjoint policies and safe columns', () => {
    const { entities, snapshotTables } = loadSecurityOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(11)

    const declaredEntities = securityDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = securityDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    // No entity may be both projected and excluded.
    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of securityEncryptionMaps) {
      hashFieldsByEntity.set(
        map.entityId,
        new Set(map.fields.flatMap((field) => (field.hashField ? [field.hashField] : []))),
      )
    }

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      if (entry.entityId in excludedEntities) {
        expect(entry.tableName in DENIED_TABLES).toBe(true)
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const entityHashes = hashFieldsByEntity.get(entry.entityId) ?? new Set<string>()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('is_developer_default')
        expect(entityHashes.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
    }
  })

  it('projects safe customer-controlled security policies and verification state while omitting internal flags and opaque payloads', () => {
    const policyProjection = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        audience: 'backoffice',
        scope: 'organisation',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        is_enforced: true,
        allowed_methods: ['totp', 'passkey'],
        enforcement_deadline: '2026-12-31T00:00:00.000Z',
        enforced_by: USER_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { secret: 'OMIT_POLICY_EXTRA' },
      },
      securityDataExit.gdprReturn!.entities!['security:mfa_enforcement_policy'],
    )
    expect(policyProjection.projected).toEqual({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      audience: 'backoffice',
      scope: 'organisation',
      organization_id: ORG_ID,
      is_enforced: true,
      allowed_methods: ['totp', 'passkey'],
      enforcement_deadline: '2026-12-31T00:00:00.000Z',
      enforced_by: USER_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(policyProjection.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
    expect(JSON.stringify(policyProjection.projected)).not.toContain(TENANT_ID)
    expect(JSON.stringify(policyProjection.projected)).not.toContain('OMIT_POLICY_EXTRA')

    // Fail-closed check: object arrays in allowed_methods are dropped by projectGdprReturnRow.
    const opaqueAllowedMethods = projectGdprReturnRow(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        audience: 'backoffice',
        scope: 'tenant',
        organization_id: null,
        is_enforced: true,
        allowed_methods: [{ providerSecret: 'OMIT_OPAQUE_ARRAY_OBJECT' }],
        enforcement_deadline: null,
        enforced_by: USER_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      securityDataExit.gdprReturn!.entities!['security:mfa_enforcement_policy'],
    )
    expect(opaqueAllowedMethods.omittedFields).toEqual(['allowed_methods'])
    expect(JSON.stringify(opaqueAllowedMethods.projected)).not.toContain('OMIT_OPAQUE_ARRAY_OBJECT')

    const sudoConfigProjection = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        label: 'Require MFA for API keys',
        target_identifier: 'api_keys.create',
        is_enabled: true,
        is_developer_default: false,
        ttl_seconds: 300,
        challenge_method: 'mfa',
        configured_by: USER_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      securityDataExit.gdprReturn!.entities!['security:sudo_challenge_config'],
    )
    expect(sudoConfigProjection.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      organization_id: ORG_ID,
      label: 'Require MFA for API keys',
      target_identifier: 'api_keys.create',
      is_enabled: true,
      ttl_seconds: 300,
      challenge_method: 'mfa',
      configured_by: USER_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(sudoConfigProjection.omittedFields).toEqual(['is_developer_default', 'tenant_id'])

    const verificationStateProjection = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        principal_type: 'user',
        user_id: USER_ID,
        tenant_id: TENANT_ID,
        attempts: 3,
        reset_at: '2026-12-10T10:30:00.000Z',
        locked_until: '2026-12-10T10:30:00.000Z',
        updated_at: '2026-12-10T10:15:00.000Z',
      },
      securityDataExit.gdprReturn!.entities!['security:mfa_verification_state'],
    )
    expect(verificationStateProjection.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      principal_type: 'user',
      user_id: USER_ID,
      attempts: 3,
      reset_at: '2026-12-10T10:30:00.000Z',
      locked_until: '2026-12-10T10:30:00.000Z',
      updated_at: '2026-12-10T10:15:00.000Z',
    })
    expect(verificationStateProjection.omittedFields).toEqual(['tenant_id'])
  })

  it('plans zero unresolved sources in tenant and org scopes and preserves standard Data Exit parity', () => {
    const tables = toTableDescriptors()
    const declarations = [{ moduleId: 'security', ...securityDataExit }]

    const tenantGdprPlan = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: null },
      profile: 'gdpr_return',
    })
    expect(tenantGdprPlan.unresolvedSources).toEqual([])
    expect(tenantGdprPlan.items.map((item) => item.kind === 'table' && item.entityId).sort()).toEqual(
      EXPECTED_PROJECTED_ENTITIES,
    )
    expect(
      tenantGdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`).sort(),
    ).toEqual([
      'security:mfa_challenge:credential_table',
      'security:mfa_recovery_code:credential_table',
      'security:sudo_session:credential_table',
      'security:user_mfa_method:credential_table',
    ])
    expect(tenantGdprPlan.omittedColumns).toMatchObject({
      'security:known_device': expect.arrayContaining(['device_key']),
      'security:sign_in_attempt': expect.arrayContaining(['email_hash', 'ip_hash', 'device_key']),
      'security:sign_in_mfa_receipt': expect.arrayContaining(['challenge_id']),
      'security:mfa_enforcement_policy': ['tenant_id'],
      'security:mfa_verification_state': ['tenant_id'],
      'security:sudo_challenge_config': ['is_developer_default', 'tenant_id'],
    })

    const orgGdprPlan = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      profile: 'gdpr_return',
    })
    expect(orgGdprPlan.unresolvedSources).toEqual([])
    expect(orgGdprPlan.items.map((item) => item.kind === 'table' && item.entityId).sort()).toEqual([
      'security:mfa_enforcement_policy',
      'security:sign_in_attempt',
      'security:sign_in_notification_intent',
      'security:sudo_challenge_config',
    ])
    expect(
      orgGdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`).sort(),
    ).toEqual([
      'security:known_device:tenant_only_in_organization_scope',
      'security:mfa_challenge:credential_table',
      'security:mfa_recovery_code:credential_table',
      'security:mfa_verification_state:tenant_only_in_organization_scope',
      'security:sign_in_mfa_receipt:tenant_only_in_organization_scope',
      'security:sudo_session:credential_table',
      'security:user_mfa_method:credential_table',
    ])

    // Strict org scoping excludes tenant-shared (organization_id IS NULL) and platform (tenant_id IS NULL) rows.
    for (const item of orgGdprPlan.items) {
      expect(item.kind).toBe('table')
      if (item.kind !== 'table') continue
      expect(item.plan.includeTenantSharedRows).toBe(false)
      const filter = buildScopeFilter('t', item.plan.rule, { tenantId: TENANT_ID, organizationId: ORG_ID }, {
        includeTenantSharedRows: item.plan.includeTenantSharedRows,
      })
      expect(filter.conditions).toEqual(['"t"."tenant_id" = ?', '"t"."organization_id" = ?'])
      expect(filter.params).toEqual([TENANT_ID, ORG_ID])
    }

    // Standard profile parity: adding security/data-exit.ts does not alter standard-profile tables or columns.
    for (const scope of [
      { tenantId: TENANT_ID, organizationId: null },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    ]) {
      const standardWithDecl = buildDataExitPlan({ tables, declarations, scope, profile: 'standard' })
      const standardWithoutDecl = buildDataExitPlan({ tables, declarations: [], scope, profile: 'standard' })
      expect(
        standardWithDecl.items.map((item) => (item.kind === 'table' ? [item.entityId, item.plan.exportedColumns] : item.strategyId)),
      ).toEqual(
        standardWithoutDecl.items.map((item) => (item.kind === 'table' ? [item.entityId, item.plan.exportedColumns] : item.strategyId)),
      )
      expect(standardWithDecl.skipped).toEqual(standardWithoutDecl.skipped)
    }
  })
})
