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
import { DENIED_COLUMNS, DENIED_TABLES, SECRET_COLUMN_PATTERN } from '../../data_exit/lib/secretsDenylist'
import ssoDataExit from '../data-exit'
import ssoPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ROLE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const CONFIG_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'

const EXPECTED_EXCLUDED_ENTITIES = ['sso:scim_token']

const EXPECTED_PROJECTED_ENTITIES = [
  'sso:scim_provisioning_log',
  'sso:sso_config',
  'sso:sso_domain_proof',
  'sso:sso_identity',
  'sso:sso_role_grant',
  'sso:sso_user_deactivation',
]

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'allowed_domains',
  'mfa_assurance_acr_values',
  'mfa_assurance_amr_values',
  'idp_groups',
])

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

function loadSsoOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const orgMigrationPath = path.resolve(__dirname, '../migrations/Migration20260305000000_sso_role_grants_org_id.ts')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const orgMigrationSrc = fs.readFileSync(orgMigrationPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(
    snapshot.tables.map((table) => [
      table.name,
      {
        name: table.name,
        columns: { ...table.columns },
      },
    ]),
  )

  // Reconcile Migration20260305000000_sso_role_grants_org_id (present on SsoRoleGrant ORM entity and DB migration).
  const roleGrantsTable = snapshotByTable.get('sso_role_grants')
  if (
    roleGrantsTable &&
    !('organization_id' in roleGrantsTable.columns) &&
    /alter table "sso_role_grants" add column "organization_id" uuid not null/.test(orgMigrationSrc)
  ) {
    roleGrantsTable.columns.organization_id = { type: 'uuid' }
  }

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
      entityId: `sso:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadSsoOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'sso',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('sso data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert for optional activation, and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('sso', ssoDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'sso', declaration: ssoDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('sso')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(validated.denyFields).toEqual({
      'sso:sso_config': ['client_secret_enc'],
    })
    expect(Object.keys(validated.gdprReturn?.entities ?? {}).sort()).toEqual(EXPECTED_PROJECTED_ENTITIES)

    // Keep data-exit.ts strictly declarative with zero runtime imports from data_exit or peers.
    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registrations unchanged.
    expect(ssoPrivacy.dataClasses.map((entry) => entry.id)).toEqual([
      'sso.staff_attribution',
      'sso.identities',
    ])
  })

  it('covers 100% of sso ORM entities and snapshot tables with disjoint policies and safe columns', () => {
    const { entities, snapshotTables } = loadSsoOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(7)

    const declaredEntities = ssoDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = ssoDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const denied of ssoDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
        expect(DENIED_COLUMNS.has(denied)).toBe(true)
      }

      if (entry.entityId in excludedEntities) {
        expect(entry.tableName in DENIED_TABLES).toBe(true)
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('app_role_mappings')
        expect(field).not.toBe('error_message')
        expect(field).not.toBe('challenge_issued_at')
        expect(field).not.toBe('challenge_expires_at')
        expect(field).not.toBe('last_checked_at')
        expect(field).not.toBe('last_check_result')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
    }
  })

  it('projects sso_config while omitting client_secret_enc, dynamic app_role_mappings, tenant_id, and opaque arrays', () => {
    const projected = projectGdprReturnRecord(
      {
        id: CONFIG_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'Acme Okta',
        protocol: 'oidc',
        issuer: 'https://acme.okta.com/oauth2/default',
        client_id: '0oa1234567890abcdef',
        client_secret_enc: 'enc:v1:OIDC_CLIENT_SECRET_CIPHERTEXT',
        allowed_domains: ['acme.example', 'subsidiary.example'],
        jit_enabled: true,
        auto_link_by_email: true,
        is_active: true,
        sso_required: false,
        authorization_user_id: USER_ID,
        app_role_mappings: { 'idp-admins': 'admin', 'idp-staff': 'employee' },
        mfa_assurance_acr_values: ['urn:okta:loa:2fa:any'],
        mfa_assurance_amr_values: ['mfa', 'otp'],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      ssoDataExit.gdprReturn!.entities!['sso:sso_config'],
    )

    expect(projected.projected).toEqual({
      id: CONFIG_ID,
      organization_id: ORG_ID,
      name: 'Acme Okta',
      protocol: 'oidc',
      issuer: 'https://acme.okta.com/oauth2/default',
      client_id: '0oa1234567890abcdef',
      allowed_domains: ['acme.example', 'subsidiary.example'],
      jit_enabled: true,
      auto_link_by_email: true,
      is_active: true,
      sso_required: false,
      authorization_user_id: USER_ID,
      mfa_assurance_acr_values: ['urn:okta:loa:2fa:any'],
      mfa_assurance_amr_values: ['mfa', 'otp'],
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(projected.omittedFields).toEqual(['app_role_mappings', 'client_secret_enc', 'tenant_id'])
    const serialized = JSON.stringify(projected.projected)
    expect(serialized).not.toContain('OIDC_CLIENT_SECRET_CIPHERTEXT')
    expect(serialized).not.toContain('idp-admins')
    expect(serialized).not.toContain(TENANT_ID)

    // Fail-closed check: object arrays in allowed_domains are dropped by projectGdprReturnRow.
    const opaqueDomains = projectGdprReturnRow(
      {
        id: CONFIG_ID,
        organization_id: ORG_ID,
        protocol: 'oidc',
        allowed_domains: [{ secret: 'OMIT_DOMAIN_OBJECT' }],
        jit_enabled: true,
        auto_link_by_email: true,
        is_active: true,
        sso_required: false,
        mfa_assurance_acr_values: [],
        mfa_assurance_amr_values: [],
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      ssoDataExit.gdprReturn!.entities!['sso:sso_config'],
    )
    expect(opaqueDomains.omittedFields).toEqual(['allowed_domains'])
    expect(JSON.stringify(opaqueDomains.projected)).not.toContain('OMIT_DOMAIN_OBJECT')
  })

  it('projects domain proofs, identities, deactivations, SCIM logs, and role grants while omitting challenge inputs, probe diagnostics, and raw errors', () => {
    const proofProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        sso_config_id: CONFIG_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        domain: 'acme.example',
        challenge_issued_at: '2026-12-01T08:00:00.000Z',
        challenge_expires_at: '2026-12-08T08:00:00.000Z',
        last_checked_at: '2026-12-01T08:05:00.000Z',
        last_check_result: 'verified',
        verified_at: '2026-12-01T08:05:00.000Z',
        verified_by_user_id: USER_ID,
        released_at: null,
        released_by_user_id: null,
        release_reason: null,
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:05:00.000Z',
      },
      ssoDataExit.gdprReturn!.entities!['sso:sso_domain_proof'],
    )
    expect(proofProjected.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      sso_config_id: CONFIG_ID,
      organization_id: ORG_ID,
      domain: 'acme.example',
      verified_at: '2026-12-01T08:05:00.000Z',
      verified_by_user_id: USER_ID,
      released_at: null,
      released_by_user_id: null,
      release_reason: null,
      created_at: '2026-12-01T08:00:00.000Z',
      updated_at: '2026-12-01T08:05:00.000Z',
    })
    expect(proofProjected.omittedFields).toEqual([
      'challenge_expires_at',
      'challenge_issued_at',
      'last_check_result',
      'last_checked_at',
      'tenant_id',
    ])

    const identityProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        sso_config_id: CONFIG_ID,
        user_id: USER_ID,
        idp_subject: 'auth0|user-42',
        idp_email: 'jan.kowalski@acme.example',
        idp_name: 'Jan Kowalski',
        idp_groups: ['engineering', 'security'],
        external_id: 'scim-ext-42',
        provisioning_method: 'scim',
        first_login_at: '2026-12-01T09:00:00.000Z',
        last_login_at: '2026-12-10T09:00:00.000Z',
        created_at: '2026-12-01T08:50:00.000Z',
        updated_at: '2026-12-10T09:00:00.000Z',
        deleted_at: null,
      },
      ssoDataExit.gdprReturn!.entities!['sso:sso_identity'],
    )
    expect(identityProjected.projected).toMatchObject({
      organization_id: ORG_ID,
      idp_subject: 'auth0|user-42',
      idp_email: 'jan.kowalski@acme.example',
      idp_groups: ['engineering', 'security'],
      external_id: 'scim-ext-42',
      provisioning_method: 'scim',
    })
    expect(identityProjected.omittedFields).toEqual(['tenant_id'])

    const scimLogProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        sso_config_id: CONFIG_ID,
        operation: 'create',
        resource_type: 'User',
        resource_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        scim_external_id: 'scim-ext-42',
        response_status: 500,
        error_message: 'INTERNAL_STACK_OR_UPSTREAM_ERROR',
        created_at: '2026-12-01T08:50:00.000Z',
      },
      ssoDataExit.gdprReturn!.entities!['sso:scim_provisioning_log'],
    )
    expect(scimLogProjected.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
      organization_id: ORG_ID,
      sso_config_id: CONFIG_ID,
      operation: 'create',
      resource_type: 'User',
      resource_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      scim_external_id: 'scim-ext-42',
      response_status: 500,
      created_at: '2026-12-01T08:50:00.000Z',
    })
    expect(scimLogProjected.omittedFields).toEqual(['error_message', 'tenant_id'])
    expect(JSON.stringify(scimLogProjected.projected)).not.toContain('INTERNAL_STACK_OR_UPSTREAM_ERROR')

    const deactivationProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        sso_config_id: CONFIG_ID,
        deactivated_at: '2026-12-05T12:00:00.000Z',
        reactivated_at: null,
        created_at: '2026-12-05T12:00:00.000Z',
      },
      ssoDataExit.gdprReturn!.entities!['sso:sso_user_deactivation'],
    )
    expect(deactivationProjected.omittedFields).toEqual(['tenant_id'])
    expect(deactivationProjected.projected.deactivated_at).toBe('2026-12-05T12:00:00.000Z')

    const grantProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        role_id: ROLE_ID,
        sso_config_id: CONFIG_ID,
        created_at: '2026-12-01T08:55:00.000Z',
      },
      ssoDataExit.gdprReturn!.entities!['sso:sso_role_grant'],
    )
    expect(grantProjected.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5',
      organization_id: ORG_ID,
      user_id: USER_ID,
      role_id: ROLE_ID,
      sso_config_id: CONFIG_ID,
      created_at: '2026-12-01T08:55:00.000Z',
    })
    expect(grantProjected.omittedFields).toEqual(['tenant_id'])
  })

  it('plans zero unresolved sources in tenant and org scopes and preserves standard Data Exit parity', () => {
    const tables = toTableDescriptors()
    const declarations = [{ moduleId: 'sso', ...ssoDataExit }]

    for (const scope of [
      { tenantId: TENANT_ID, organizationId: null },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    ]) {
      const gdprPlan = buildDataExitPlan({ tables, declarations, scope, profile: 'gdpr_return' })
      expect(gdprPlan.unresolvedSources).toEqual([])
      expect(gdprPlan.items.map((item) => item.kind === 'table' && item.entityId).sort()).toEqual(
        EXPECTED_PROJECTED_ENTITIES,
      )
      expect(gdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`)).toEqual([
        'sso:scim_token:credential_table',
      ])
      expect(gdprPlan.omittedColumns).toEqual({
        'sso:scim_provisioning_log': ['error_message', 'tenant_id'],
        'sso:sso_config': ['app_role_mappings', 'client_secret_enc', 'tenant_id'],
        'sso:sso_domain_proof': [
          'challenge_expires_at',
          'challenge_issued_at',
          'last_check_result',
          'last_checked_at',
          'tenant_id',
        ],
        'sso:sso_identity': ['tenant_id'],
        'sso:sso_role_grant': ['tenant_id'],
        'sso:sso_user_deactivation': ['tenant_id'],
      })

      for (const item of gdprPlan.items) {
        expect(item.kind).toBe('table')
        if (item.kind !== 'table') continue
        expect(item.plan.includeTenantSharedRows).toBe(false)
        const filter = buildScopeFilter('t', item.plan.rule, scope, {
          includeTenantSharedRows: item.plan.includeTenantSharedRows,
        })
        if (scope.organizationId) {
          expect(filter.conditions).toEqual(['"t"."tenant_id" = ?', '"t"."organization_id" = ?'])
          expect(filter.params).toEqual([TENANT_ID, ORG_ID])
        } else {
          expect(filter.conditions).toEqual(['"t"."tenant_id" = ?'])
          expect(filter.params).toEqual([TENANT_ID])
        }
      }

      // Standard profile parity: adding sso/data-exit.ts does not alter standard-profile tables or columns.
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
