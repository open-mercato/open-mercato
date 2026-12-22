import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import customerGroupsDataExit from '../data-exit'
import customerGroupsEncryption from '../encryption'
import customerGroupsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const GROUP_ID = '33333333-3333-4333-8333-333333333333'
const PARENT_GROUP_ID = '33333333-3333-4333-8333-333333333334'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const PRICE_KIND_ID = '66666666-6666-4666-8666-666666666666'
const CREDIT_ACCOUNT_ID = '77777777-7777-4777-8777-777777777777'
const ORDER_ID = '88888888-8888-4888-8888-888888888888'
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

function loadCustomerGroupsOrmAndSnapshot() {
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
      entityId: `customer_groups:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('customer_groups data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and encryption intact', () => {
    const validated = validateDataExitDeclaration('customer_groups', customerGroupsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'customer_groups', declaration: customerGroupsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('customer_groups')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(customerGroupsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'customer_groups.credit_retention',
        tables: ['customer_credit_accounts', 'customer_credit_ledger_entries'],
        handler: 'customerCreditPrivacyHandler',
      }),
      expect.objectContaining({
        id: 'customer_groups.memberships',
        tables: ['customer_group_memberships'],
        handler: 'customerGroupsPrivacyHandler',
      }),
      expect.objectContaining({
        id: 'customer_groups.purchase_approvals',
        tables: ['customer_purchase_approvals', 'customer_purchase_approval_email_deliveries'],
        handler: 'customerPurchaseApprovalPrivacyHandler',
      }),
    ])
    expect(customerGroupsPrivacy.exemptTables).toEqual({
      customer_groups: expect.objectContaining({ reason: expect.any(String) }),
      customer_group_terms: expect.objectContaining({ reason: expect.any(String) }),
    })
    expect(customerGroupsEncryption).toEqual([
      { entityId: 'customer_groups:customer_credit_account', fields: [{ field: 'hold_reason' }] },
      { entityId: 'customer_groups:customer_credit_ledger_entry', fields: [{ field: 'note' }] },
      {
        entityId: 'customer_groups:customer_purchase_approval',
        fields: [{ field: 'buyer_decision_note' }, { field: 'merchant_decision_note' }],
      },
    ])
  })

  it('covers 100% of customer_groups ORM entities and snapshot tables with valid scoping and safe columns', () => {
    const { entities, snapshotTables } = loadCustomerGroupsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)

    const declaredEntities = customerGroupsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'customer_groups:customer_credit_account',
      'customer_groups:customer_credit_ledger_entry',
      'customer_groups:customer_group',
      'customer_groups:customer_group_membership',
      'customer_groups:customer_group_terms',
      'customer_groups:customer_purchase_approval',
      'customer_groups:customer_purchase_approval_email_delivery',
    ])

    const strictOrgTables = new Set([
      'customer_credit_accounts',
      'customer_credit_ledger_entries',
      'customer_purchase_approvals',
      'customer_purchase_approval_email_deliveries',
    ])
    const tenantSharedOrgTables = new Set([
      'customer_groups',
      'customer_group_memberships',
      'customer_group_terms',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).not.toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)

      if (strictOrgTables.has(entry.tableName)) {
        expect(entry.table.columns.organization_id.nullable).not.toBe(true)
      } else {
        expect(tenantSharedOrgTables.has(entry.tableName)).toBe(true)
        expect(entry.table.columns.organization_id.nullable).toBe(true)
      }

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('metadata')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      for (const [jsonColumn, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(jsonColumn)).toBe(true)
        expect(/^jsonb?$/.test(entry.table.columns[jsonColumn].type)).toBe(true)
        expect(policy.allowFields).not.toContain(jsonColumn)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          expect(SECRET_COLUMN_PATTERN.test(leafPath)).toBe(false)
        }
      }
    }
  })

  it('exports purchase approval state without actor IDs or free-text decision notes', () => {
    const policy = customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_purchase_approval']
    const result = projectGdprReturnRecord({
      organization_id: ORG_ID,
      tenant_id: TENANT_ID,
      status: 'pending',
      buyer_decision: 'approved',
      merchant_decision: 'pending',
      amount_gross_amount: '125.00',
      amount_gross_currency_code: 'USD',
      amount_gross_currency_decimal_places: 2,
      requested_by_actor_id: 'requester',
      buyer_decided_by_actor_id: 'buyer',
      merchant_decided_by_actor_id: 'merchant',
      buyer_decision_note: 'buyer note',
      merchant_decision_note: 'merchant note',
    }, policy)

    expect(result.projected).toEqual({
      organization_id: ORG_ID,
      status: 'pending',
      buyer_decision: 'approved',
      merchant_decision: 'pending',
      amount_gross_amount: '125.00',
      amount_gross_currency_code: 'USD',
      amount_gross_currency_decimal_places: 2,
    })
  })

  it('exports e-mail delivery rows without the recipient id', () => {
    const policy = customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_purchase_approval_email_delivery']
    const result = projectGdprReturnRecord({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      organization_id: ORG_ID,
      tenant_id: TENANT_ID,
      approval_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9',
      kind: 'approved',
      recipient_key: 'OMIT_RECIPIENT',
      created_at: '2026-12-18T10:00:00.000Z',
    }, policy)

    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      organization_id: ORG_ID,
      approval_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9',
      kind: 'approved',
      created_at: '2026-12-18T10:00:00.000Z',
    })
    expect(result.omittedFields).toEqual(['recipient_key', 'tenant_id'])
  })

  it('projects customer_group and customer_group_membership while omitting tenant_id and opaque metadata', () => {
    const groupProjection = projectGdprReturnRecord(
      {
        id: GROUP_ID,
        organization_id: null,
        tenant_id: TENANT_ID,
        code: 'b2b-wholesale',
        name: 'B2B Wholesale',
        description: 'Key wholesale buyers',
        kind: 'b2b',
        parent_id: PARENT_GROUP_ID,
        priority: 10,
        is_default: false,
        is_active: true,
        metadata: { internalScore: 99, apiSecret: 'OMIT_GROUP_METADATA' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        undeclared_extra: 'OMIT_EXTRA',
      },
      customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_group'],
    )
    expect(groupProjection.projected).toEqual({
      id: GROUP_ID,
      organization_id: null,
      code: 'b2b-wholesale',
      name: 'B2B Wholesale',
      description: 'Key wholesale buyers',
      kind: 'b2b',
      parent_id: PARENT_GROUP_ID,
      priority: 10,
      is_default: false,
      is_active: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(groupProjection.omittedFields).toEqual(['metadata', 'tenant_id', 'undeclared_extra'])
    expect(JSON.stringify(groupProjection.projected)).not.toContain('OMIT_GROUP_METADATA')

    const membershipProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        group_id: GROUP_ID,
        customer_id: CUSTOMER_ID,
        source: 'manual',
        valid_from: '2026-12-01T00:00:00.000Z',
        valid_until: '2027-12-01T00:00:00.000Z',
        assigned_by_user_id: USER_ID,
        notes: 'VIP wholesale onboarding',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { token: 'OMIT_MEMBERSHIP_EXTRA' },
      },
      customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_group_membership'],
    )
    expect(membershipProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      group_id: GROUP_ID,
      customer_id: CUSTOMER_ID,
      source: 'manual',
      valid_from: '2026-12-01T00:00:00.000Z',
      valid_until: '2027-12-01T00:00:00.000Z',
      assigned_by_user_id: USER_ID,
      notes: 'VIP wholesale onboarding',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(membershipProjection.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
  })

  it('projects customer_group_terms with strict assortment_scope leaf paths while omitting metadata and unreviewed nested keys', () => {
    const catId = '99999999-9999-4999-8999-999999999901'
    const tagId = '99999999-9999-4999-8999-999999999902'
    const excludedProdId = '99999999-9999-4999-8999-999999999903'
    const excludedCatId = '99999999-9999-4999-8999-999999999904'
    const excludedTagId = '99999999-9999-4999-8999-999999999905'

    const termsProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        organization_id: null,
        tenant_id: TENANT_ID,
        group_id: GROUP_ID,
        price_kind_id: PRICE_KIND_ID,
        payment_terms_days: 30,
        allow_purchase_on_account: true,
        default_credit_limit: '25000.00',
        credit_currency_code: 'EUR',
        approval_required_above: '5000.00',
        min_order_value: '250.00',
        terms_currency_code: 'EUR',
        approval_policy: 'both',
        allow_quote_requests: true,
        requires_po_number: true,
        assortment_scope: {
          categoryIds: [catId],
          tagIds: [tagId],
          excludeProductIds: [excludedProdId],
          excludeCategoryIds: [excludedCatId],
          excludeTagIds: [excludedTagId],
          allOf: [{ categoryIds: ['OMIT_RECURSIVE_ALLOF'] }],
          injectedSecret: 'OMIT_ASSORTMENT_EXTRA',
        },
        metadata: { underwriterNotes: 'OMIT_TERMS_METADATA' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_group_terms'],
    )

    expect(termsProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      organization_id: null,
      group_id: GROUP_ID,
      price_kind_id: PRICE_KIND_ID,
      payment_terms_days: 30,
      allow_purchase_on_account: true,
      default_credit_limit: '25000.00',
      credit_currency_code: 'EUR',
      approval_required_above: '5000.00',
      min_order_value: '250.00',
      terms_currency_code: 'EUR',
      approval_policy: 'both',
      allow_quote_requests: true,
      requires_po_number: true,
      assortment_scope: {
        categoryIds: [catId],
        tagIds: [tagId],
        excludeProductIds: [excludedProdId],
        excludeCategoryIds: [excludedCatId],
        excludeTagIds: [excludedTagId],
      },
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(termsProjection.omittedFields).toEqual(['metadata', 'tenant_id'])
    expect(termsProjection.omittedNestedPaths).toEqual([
      'assortment_scope.allOf',
      'assortment_scope.injectedSecret',
    ])
    expect(JSON.stringify(termsProjection.projected)).not.toContain('OMIT_TERMS_METADATA')
    expect(JSON.stringify(termsProjection.projected)).not.toContain('OMIT_RECURSIVE_ALLOF')
    expect(JSON.stringify(termsProjection.projected)).not.toContain('OMIT_ASSORTMENT_EXTRA')

    const nullScopeProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        organization_id: null,
        tenant_id: TENANT_ID,
        group_id: GROUP_ID,
        assortment_scope: null,
        metadata: null,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_group_terms'],
    )
    expect(nullScopeProjection.projected.assortment_scope).toBeNull()
    expect(nullScopeProjection.omittedNestedPaths).toEqual([])
  })

  it('projects customer_credit_account and customer_credit_ledger_entry with MoneyColumns and decrypted note/hold_reason fields', () => {
    const accountProjection = projectGdprReturnRecord(
      {
        id: CREDIT_ACCOUNT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        customer_id: CUSTOMER_ID,
        currency_code: 'EUR',
        credit_limit_amount: '50000.00',
        credit_limit_currency_code: 'EUR',
        credit_limit_currency_decimal_places: 2,
        is_on_hold: true,
        hold_reason: 'Invoice #2026-004 overdue 45 days',
        updated_by_user_id: USER_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_credit_account'],
    )
    expect(accountProjection.projected).toEqual({
      id: CREDIT_ACCOUNT_ID,
      organization_id: ORG_ID,
      customer_id: CUSTOMER_ID,
      currency_code: 'EUR',
      credit_limit_amount: '50000.00',
      credit_limit_currency_code: 'EUR',
      credit_limit_currency_decimal_places: 2,
      is_on_hold: true,
      hold_reason: 'Invoice #2026-004 overdue 45 days',
      updated_by_user_id: USER_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(accountProjection.omittedFields).toEqual(['tenant_id'])

    const ledgerProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        credit_account_id: CREDIT_ACCOUNT_ID,
        entry_type: 'reserve',
        amount_amount: '1250.50',
        amount_currency_code: 'EUR',
        amount_currency_decimal_places: 2,
        source_type: 'order',
        source_id: ORDER_ID,
        related_entry_id: null,
        linked_order_id: ORDER_ID,
        idempotency_key: `reserve:order:${ORDER_ID}`,
        balance_after_amount: '48749.50',
        balance_after_currency_code: 'EUR',
        balance_after_currency_decimal_places: 2,
        created_by_actor_type: 'staff_user',
        created_by_user_id: USER_ID,
        note: 'Order reservation for PO-9001',
        created_at: '2026-12-03T12:00:00.000Z',
        opaque_extra: { raw: 'OMIT_LEDGER_EXTRA' },
      },
      customerGroupsDataExit.gdprReturn!.entities!['customer_groups:customer_credit_ledger_entry'],
    )
    expect(ledgerProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      organization_id: ORG_ID,
      credit_account_id: CREDIT_ACCOUNT_ID,
      entry_type: 'reserve',
      amount_amount: '1250.50',
      amount_currency_code: 'EUR',
      amount_currency_decimal_places: 2,
      source_type: 'order',
      source_id: ORDER_ID,
      related_entry_id: null,
      linked_order_id: ORDER_ID,
      idempotency_key: `reserve:order:${ORDER_ID}`,
      balance_after_amount: '48749.50',
      balance_after_currency_code: 'EUR',
      balance_after_currency_decimal_places: 2,
      created_by_actor_type: 'staff_user',
      created_by_user_id: USER_ID,
      note: 'Order reservation for PO-9001',
      created_at: '2026-12-03T12:00:00.000Z',
    })
    expect(ledgerProjection.omittedFields).toEqual(['opaque_extra', 'tenant_id'])
  })
})
