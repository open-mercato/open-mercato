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
import { SECRET_COLUMN_PATTERN } from '../../data_exit/lib/secretsDenylist'
import brandingProfilesDataExit from '../data-exit'
import brandingProfilesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PROFILE_ID = '33333333-3333-4333-8333-333333333333'
const LIGHT_ASSET_ID = '44444444-4444-4444-8444-444444444444'
const DARK_ASSET_ID = '55555555-5555-4555-8555-555555555555'

const EXPECTED_ENTITIES = [
  'branding_profiles:branding_logo_asset',
  'branding_profiles:branding_profile',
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

function loadBrandingProfilesOrmAndSnapshot() {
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
      entityId: `branding_profiles:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadBrandingProfilesOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'branding_profiles',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('branding_profiles data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays strictly declarative, and preserves standard parity and privacy', () => {
    const validated = validateDataExitDeclaration('branding_profiles', brandingProfilesDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'branding_profiles', declaration: brandingProfilesDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('branding_profiles')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(brandingProfilesPrivacy.dataClasses).toEqual([])
    expect(Object.keys(brandingProfilesPrivacy.exemptTables ?? {}).sort()).toEqual([
      'branding_logo_assets',
      'branding_profiles',
    ])
  })

  it('covers 100% of branding_profiles ORM entities and snapshot tables as tenant-only tables with safe columns', () => {
    const { entities, snapshotTables } = loadBrandingProfilesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = brandingProfilesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(false)
      expect(entry.table.columns.tenant_id.nullable).toBeFalsy()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      for (const nestedColumn of Object.keys(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(nestedColumn)).toBe(true)
        expect(/^jsonb?$/.test(entry.table.columns[nestedColumn].type)).toBe(true)
      }
    }
  })

  it('plans both tables in tenant scope with zero unresolved sources, isolates org scope via policy exemption, and preserves standard export parity', () => {
    const tables = toTableDescriptors()
    const declarations = collectDataExitDeclarations([
      { moduleId: 'branding_profiles', declaration: brandingProfilesDataExit },
    ])

    const tenantGdprPlan = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: null },
      profile: 'gdpr_return',
      includeFiles: true,
    })

    expect(tenantGdprPlan.unresolvedSources).toEqual([])
    expect(tenantGdprPlan.policyExemptions).toEqual([])
    expect(tenantGdprPlan.externalObjectSources).toEqual([])
    expect(tenantGdprPlan.items).toHaveLength(2)
    expect(tenantGdprPlan.omittedColumns).toEqual({
      'branding_profiles:branding_logo_asset': ['tenant_id'],
      'branding_profiles:branding_profile': ['tenant_id'],
    })

    for (const item of tenantGdprPlan.items) {
      expect(item.kind).toBe('table')
      if (item.kind === 'table') {
        const filter = buildScopeFilter('t', item.plan.rule, { tenantId: TENANT_ID, organizationId: null })
        expect(filter.joins).toEqual([])
        expect(filter.conditions).toEqual(['"t"."tenant_id" = ?'])
        expect(filter.params).toEqual([TENANT_ID])
      }
    }

    const orgGdprPlan = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      profile: 'gdpr_return',
      includeFiles: true,
    })

    expect(orgGdprPlan.items).toEqual([])
    expect(orgGdprPlan.unresolvedSources).toEqual([])
    expect(orgGdprPlan.policyExemptions.map((entry) => [entry.table, entry.reason]).sort()).toEqual([
      ['branding_logo_assets', 'tenant_only_in_organization_scope'],
      ['branding_profiles', 'tenant_only_in_organization_scope'],
    ])

    const standardPlanWithDeclaration = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: null },
      profile: 'standard',
    })
    const standardPlanWithoutDeclaration = buildDataExitPlan({
      tables,
      declarations: [],
      scope: { tenantId: TENANT_ID, organizationId: null },
      profile: 'standard',
    })

    expect(standardPlanWithDeclaration.items).toEqual(standardPlanWithoutDeclaration.items)
    expect(standardPlanWithDeclaration.omittedColumns).toEqual(standardPlanWithoutDeclaration.omittedColumns)
    expect(standardPlanWithDeclaration.policyExemptions).toEqual(standardPlanWithoutDeclaration.policyExemptions)
  })

  it('projects safe branding_profile fields and reviewed style scalar leaves while omitting CSS token maps, legacy logo, and opaque leaves', () => {
    const policy = brandingProfilesDataExit.gdprReturn!.entities!['branding_profiles:branding_profile']
    const sampleRow = {
      id: PROFILE_ID,
      tenant_id: TENANT_ID,
      product_name: 'Acme ERP',
      primary_color: '#112233',
      accent_color: '#445566',
      style: {
        version: 1,
        logo: 'data:image/png;base64,OMIT_LEGACY_LOGO',
        light: {
          '--primary': '#112233',
          '--primary-foreground': '#FFFFFF',
        },
        dark: {
          '--primary': '#AABBCC',
        },
        actionShades: {
          light: 600,
          dark: 400,
          extraShade: 'OMIT_EXTRA_SHADE',
        },
        seeds: {
          primary: '#112233',
          secondary: '#112233',
          tertiary: '#445566',
        },
        unreviewedExtra: 'OMIT_UNREVIEWED',
      },
      logo_light_asset_id: LIGHT_ASSET_ID,
      logo_dark_asset_id: DARK_ASSET_ID,
      apply_to_login: true,
      apply_to_portal: false,
      is_active: true,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-14T12:00:00.000Z',
      deleted_at: null,
      extra_column: 'OMIT_EXTRA',
    }

    const projection = projectGdprReturnRecord(sampleRow, policy)
    const rowProjection = projectGdprReturnRow(sampleRow, policy)

    const expectedProjected = {
      id: PROFILE_ID,
      product_name: 'Acme ERP',
      primary_color: '#112233',
      accent_color: '#445566',
      style: {
        version: 1,
        actionShades: {
          light: 600,
          dark: 400,
        },
        seeds: {
          primary: '#112233',
          secondary: '#112233',
          tertiary: '#445566',
        },
      },
      logo_light_asset_id: LIGHT_ASSET_ID,
      logo_dark_asset_id: DARK_ASSET_ID,
      apply_to_login: true,
      apply_to_portal: false,
      is_active: true,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-14T12:00:00.000Z',
      deleted_at: null,
    }

    expect(projection.projected).toEqual(expectedProjected)
    expect(rowProjection.projected).toEqual(expectedProjected)
    expect(projection.omittedFields).toEqual(['extra_column', 'tenant_id'])
    expect(projection.omittedNestedPaths).toEqual([
      'style.actionShades.extraShade',
      'style.dark.--primary',
      'style.light.--primary',
      'style.light.--primary-foreground',
      'style.logo',
      'style.unreviewedExtra',
    ])

    const serialized = JSON.stringify(rowProjection.projected)
    expect(serialized).not.toContain('OMIT_LEGACY_LOGO')
    expect(serialized).not.toContain('OMIT_EXTRA_SHADE')
    expect(serialized).not.toContain('OMIT_UNREVIEWED')
    expect(serialized).not.toContain('OMIT_EXTRA')

    // Null style preserves null cleanly, and an opaque object at an allowlisted leaf fails closed.
    const nullStyleProjection = projectGdprReturnRow({ ...sampleRow, style: null }, policy)
    expect(nullStyleProjection.projected.style).toBeNull()

    const opaqueLeafProjection = projectGdprReturnRow(
      {
        ...sampleRow,
        style: {
          version: 1,
          seeds: { primary: { nested: 'OMIT_OPAQUE_LEAF' } },
        },
      },
      policy,
    )
    expect(opaqueLeafProjection.projected.style).toEqual({ version: 1 })
    expect(opaqueLeafProjection.omittedNestedPaths).toContain('style.seeds.primary')
    expect(JSON.stringify(opaqueLeafProjection.projected)).not.toContain('OMIT_OPAQUE_LEAF')
  })

  it('projects branding_logo_asset rows including inline validated base64 logo artwork and omits tenant_id', () => {
    const policy = brandingProfilesDataExit.gdprReturn!.entities!['branding_profiles:branding_logo_asset']
    const projection = projectGdprReturnRow(
      {
        id: LIGHT_ASSET_ID,
        tenant_id: TENANT_ID,
        mime_type: 'image/png',
        content_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        sha256: 'a'.repeat(64),
        byte_size: 68,
        width: 1,
        height: 1,
        created_at: '2026-12-14T12:00:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      policy,
    )

    expect(projection.projected).toEqual({
      id: LIGHT_ASSET_ID,
      mime_type: 'image/png',
      content_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      sha256: 'a'.repeat(64),
      byte_size: 68,
      width: 1,
      height: 1,
      created_at: '2026-12-14T12:00:00.000Z',
    })
    expect(projection.omittedFields).toEqual(['extra_column', 'tenant_id'])
  })
})
