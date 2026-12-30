/** @jest-environment node */
import { buildTenantPurgeTargets, isTenantPurgeApiEnabled, type TenantPurgeSchema } from '../tenantHardPurge'
import { parsePurgeTenantArgs } from '../../cli'

jest.mock('../../events', () => ({ emitDirectoryEvent: jest.fn(async () => undefined) }))

const TENANT = '11111111-1111-4111-8111-111111111111'

const schema: TenantPurgeSchema = {
  tenantTables: ['organizations', 'users', 'notes'],
  foreignKeys: [
    { childTable: 'organizations', childColumn: 'tenant_id', parentTable: 'tenants', parentColumn: 'id', deleteRule: 'a' },
    { childTable: 'users', childColumn: 'organization_id', parentTable: 'organizations', parentColumn: 'id', deleteRule: 'a' },
    { childTable: 'sessions', childColumn: 'user_id', parentTable: 'users', parentColumn: 'id', deleteRule: 'a' },
    { childTable: 'session_audits', childColumn: 'session_id', parentTable: 'sessions', parentColumn: 'id', deleteRule: 'r' },
    { childTable: 'user_prefs', childColumn: 'user_id', parentTable: 'users', parentColumn: 'id', deleteRule: 'c' },
    { childTable: 'notes', childColumn: 'user_id', parentTable: 'users', parentColumn: 'id', deleteRule: 'a' },
    { childTable: 'organizations', childColumn: 'parent_id', parentTable: 'organizations', parentColumn: 'id', deleteRule: 'a' },
  ],
}

describe('buildTenantPurgeTargets', () => {
  const targets = buildTenantPurgeTargets(schema, TENANT)
  const order = targets.map((target) => target.table)

  test('anchors every predicate on the tenant id parameter', () => {
    for (const target of targets) {
      expect(target.params.length).toBeGreaterThan(0)
      expect(target.params.every((param) => param === TENANT)).toBe(true)
      expect(target.predicate).not.toContain(TENANT)
    }
  })

  test('adds blocking foreign-key children transitively but leaves cascades to the database', () => {
    expect(order).toEqual(expect.arrayContaining(['sessions', 'session_audits']))
    expect(order).not.toContain('user_prefs')
    const audits = targets.find((target) => target.table === 'session_audits')!
    expect(audits.strategy).toBe('fk_child')
    expect(audits.predicate).toContain('"sessions"')
    expect(audits.predicate).toContain('"users"')
  })

  test('orders children before parents and the tenant row last', () => {
    expect(order.indexOf('session_audits')).toBeLessThan(order.indexOf('sessions'))
    expect(order.indexOf('sessions')).toBeLessThan(order.indexOf('users'))
    expect(order.indexOf('notes')).toBeLessThan(order.indexOf('users'))
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('organizations'))
    expect(order[order.length - 1]).toBe('tenants')
  })

  test('rejects unsafe identifiers', () => {
    expect(() => buildTenantPurgeTargets({ tenantTables: ['bad"name'], foreignKeys: [] }, TENANT)).toThrow('[internal]')
  })

  test('targets organization_id-only tables before organizations, augments nullable tenant_id FKs, and collects self-null columns', () => {
    const extended: TenantPurgeSchema = {
      tenantTables: ['organizations', 'roles', 'role_sidebar_preferences', 'carts'],
      nullableTenantTables: ['role_sidebar_preferences'],
      organizationTables: ['forms_encryption_key'],
      foreignKeys: [
        { childTable: 'role_sidebar_preferences', childColumn: 'role_id', parentTable: 'roles', parentColumn: 'id', deleteRule: 'a' },
        { childTable: 'carts', childColumn: 'proposed_to_cart_id', parentTable: 'carts', parentColumn: 'id', deleteRule: 'r', childNullable: true },
      ],
    }
    const targets = buildTenantPurgeTargets(extended, TENANT)
    const order = targets.map((t) => t.table)
    expect(order.indexOf('forms_encryption_key')).toBeLessThan(order.indexOf('organizations'))
    const formKey = targets.find((t) => t.table === 'forms_encryption_key')!
    expect(formKey.strategy).toBe('org_column')
    expect(formKey.predicate).toContain('"organizations"')
    const prefs = targets.find((t) => t.table === 'role_sidebar_preferences')!
    expect(prefs.predicate).toContain('"tenant_id" is null')
    expect(prefs.predicate).toContain('"roles"')
    const carts = targets.find((t) => t.table === 'carts')!
    expect(carts.selfNullColumns).toEqual(['proposed_to_cart_id'])
    expect(carts.selfFks).toEqual([
      { childColumn: 'proposed_to_cart_id', parentColumn: 'id', childNullable: true },
    ])
  })

  test('re-expands dependent clauses when a parent predicate grows across depth passes', () => {
    const chained: TenantPurgeSchema = {
      tenantTables: ['roles', 'role_groups', 'role_group_items'],
      nullableTenantTables: ['role_groups', 'role_group_items'],
      foreignKeys: [
        { childTable: 'role_group_items', childColumn: 'group_id', parentTable: 'role_groups', parentColumn: 'id', deleteRule: 'a' },
        { childTable: 'role_groups', childColumn: 'role_id', parentTable: 'roles', parentColumn: 'id', deleteRule: 'a' },
      ],
    }
    const targets = buildTenantPurgeTargets(chained, TENANT)
    const items = targets.find((t) => t.table === 'role_group_items')!
    expect(items.predicate).toContain('"role_groups"')
    expect(items.predicate).toContain('"roles"')
    expect(items.params.length).toBe(3)
  })

  test('honors privacy.tenantPurge metadata: skips global/retained_evidence tables and deletes parent_links children before parents', () => {
    const withPrivacy: TenantPurgeSchema = {
      tenantTables: ['messages', 'privacy_governance_operations', 'feature_toggles'],
      existingTables: ['tenants', 'messages', 'message_recipients', 'message_objects', 'message_access_tokens', 'privacy_governance_operations', 'feature_toggles'],
      tenantPurgeRules: {
        privacy_governance_operations: { kind: 'retained_evidence', reason: 'Retained compliance evidence' },
        feature_toggles: { kind: 'global', reason: 'Global definitions' },
        message_recipients: { kind: 'parent_links', links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }] },
        message_objects: { kind: 'parent_links', links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }] },
        message_access_tokens: { kind: 'parent_links', links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }] },
        missing_optional_table: { kind: 'parent_links', links: [{ column: 'message_id', parentTable: 'messages', parentColumn: 'id' }] },
      },
      foreignKeys: [],
    }
    const targets = buildTenantPurgeTargets(withPrivacy, TENANT)
    const order = targets.map((t) => t.table)
    expect(order).not.toContain('privacy_governance_operations')
    expect(order).not.toContain('feature_toggles')
    expect(order).not.toContain('missing_optional_table')
    expect(order.indexOf('message_recipients')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('message_objects')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('message_access_tokens')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('message_recipients')).toBeLessThan(order.indexOf('messages'))
    expect(order.indexOf('message_objects')).toBeLessThan(order.indexOf('messages'))
    expect(order.indexOf('message_access_tokens')).toBeLessThan(order.indexOf('messages'))
  })
})

describe('tenant purge configuration', () => {
  test('API is disabled by default', () => {
    expect(isTenantPurgeApiEnabled({})).toBe(false)
    expect(isTenantPurgeApiEnabled({ OM_TENANT_PURGE_API_ENABLED: 'true' })).toBe(true)
  })
})

describe('parsePurgeTenantArgs', () => {
  test('dry run needs no confirmation and supports --tenant=<uuid>', () => {
    expect(parsePurgeTenantArgs(['--tenant-id', TENANT, '--dry-run'])).toEqual({ tenantId: TENANT, dryRun: true, confirm: null, json: false })
    expect(parsePurgeTenantArgs([`--tenant=${TENANT}`, '--dry-run'])).toEqual({ tenantId: TENANT, dryRun: true, confirm: null, json: false })
  })

  test('real purge requires the tenant id as confirmation', () => {
    expect(() => parsePurgeTenantArgs(['--tenant-id', TENANT])).toThrow('Refusing to purge')
    expect(() => parsePurgeTenantArgs(['--tenant-id', TENANT, '--confirm', '22222222-2222-4222-8222-222222222222'])).toThrow('Refusing to purge')
    expect(parsePurgeTenantArgs([`--tenant-id=${TENANT}`, `--confirm=${TENANT}`, '--json'])).toMatchObject({ dryRun: false, json: true })
  })

  test('rejects invalid tenant ids and unknown options', () => {
    expect(() => parsePurgeTenantArgs(['--tenant-id', 'nope', '--dry-run'])).toThrow('--tenant-id')
    expect(() => parsePurgeTenantArgs(['--tenant-id', TENANT, '--force'])).toThrow('Unknown option')
  })
})
