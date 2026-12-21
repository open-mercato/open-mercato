import snapshot from '../../migrations/.snapshot-open-mercato.json'
import encryptionMaps from '../../encryption'
import {
  customerPurchaseApprovalActorTypeSchema,
  customerPurchaseApprovalSlotDecisionSchema,
  customerPurchaseApprovalStatusSchema,
  customerPurchaseApprovalSubjectTypeSchema,
  customerPurchaseApprovalWithdrawnReasonSchema,
  customerPurchaseApprovalWithdrawnReasonValues,
} from '../validators'

type SnapshotTable = {
  name: string
  columns: Record<string, { name: string; type: string; nullable: boolean }>
  indexes: Array<{ keyName: string; expression?: string; columnNames: string[]; unique: boolean }>
  checks: Array<{ name: string; expression: string }>
}

const table = (snapshot.tables as unknown as SnapshotTable[]).find((entry) => entry.name === 'customer_purchase_approvals')

describe('CustomerPurchaseApproval table (spec §5.6, RL-13)', () => {
  it('stores the amount as an amount_gross_ MoneyColumns embed and has no separate currency or e-mail columns', () => {
    expect(table).toBeDefined()
    const columns = table!.columns
    expect(Object.keys(columns)).toHaveLength(28)
    expect(columns.amount_gross_amount).toMatchObject({ type: 'numeric', nullable: false })
    expect(columns.amount_gross_currency_code).toMatchObject({ type: 'text', nullable: false })
    expect(columns.amount_gross_currency_decimal_places).toMatchObject({ type: 'int', nullable: false })
    expect(columns).not.toHaveProperty('amount_gross')
    expect(columns).not.toHaveProperty('currency_code')
    expect(columns).not.toHaveProperty('requested_email_sent_at')
    expect(columns).not.toHaveProperty('decided_email_sent_at')
    expect(columns.organization_id).toMatchObject({ nullable: false })
    expect(columns.buyer_decision_note).toMatchObject({ nullable: true })
    expect(columns.merchant_decision_note).toMatchObject({ nullable: true })
  })

  it('declares the partial unique index, the expiry and customer indexes, and both slot checks', () => {
    const indexes = new Map(table!.indexes.map((index) => [index.keyName, index]))
    expect(indexes.get('customer_purchase_approvals_pending_subject_unique')?.expression).toContain(
      `("tenant_id", "subject_type", "subject_id") where "status" = 'pending'`,
    )
    expect(indexes.get('customer_purchase_approvals_tenant_status_expires_idx')?.columnNames).toEqual(['tenant_id', 'status', 'expires_at'])
    expect(indexes.get('customer_purchase_approvals_tenant_org_customer_status_idx')?.columnNames).toEqual([
      'tenant_id',
      'organization_id',
      'customer_id',
      'status',
    ])
    const checks = new Map(table!.checks.map((check) => [check.name, check.expression]))
    expect(checks.get('customer_purchase_approvals_buyer_decider_actor_type_chk')).toContain(`= 'customer_user'`)
    expect(checks.get('customer_purchase_approvals_merchant_decider_actor_type_chk')).toContain(`= 'staff_user'`)
  })

  it('encrypts both decision notes', () => {
    expect(encryptionMaps.find((map) => map.entityId === 'customer_groups:customer_purchase_approval')?.fields).toEqual([
      { field: 'buyer_decision_note' },
      { field: 'merchant_decision_note' },
    ])
  })
})

type SnapshotForeignKey = { columnNames: string[]; referencedTableName: string; deleteRule: string }

const ledger = (snapshot.tables as unknown as Array<SnapshotTable & { foreignKeys: Record<string, SnapshotForeignKey> }>)
  .find((entry) => entry.name === 'customer_purchase_approval_email_deliveries')

describe('CustomerPurchaseApprovalEmailDelivery table (spec §5.6a)', () => {
  it('is an append-only ledger of ids', () => {
    expect(ledger).toBeDefined()
    expect(Object.keys(ledger!.columns).sort()).toEqual([
      'approval_id',
      'created_at',
      'id',
      'kind',
      'organization_id',
      'recipient_key',
      'tenant_id',
    ])
    expect(encryptionMaps.some((map) => map.entityId === 'customer_groups:customer_purchase_approval_email_delivery')).toBe(false)
  })

  it('declares the recipient unique key, the approval index, the cascading FK and the kind check', () => {
    const indexes = new Map(ledger!.indexes.map((index) => [index.keyName, index]))
    expect(indexes.get('customer_purchase_approval_email_deliveries_recipient_unique')).toMatchObject({
      columnNames: ['tenant_id', 'approval_id', 'kind', 'recipient_key'],
      unique: true,
    })
    expect(indexes.get('customer_purchase_approval_email_deliveries_approval_idx')?.columnNames).toEqual(['approval_id'])
    expect(Object.values(ledger!.foreignKeys)).toEqual([
      expect.objectContaining({
        columnNames: ['approval_id'],
        referencedTableName: 'public.customer_purchase_approvals',
        deleteRule: 'cascade',
      }),
    ])
    const checks = new Map(ledger!.checks.map((check) => [check.name, check.expression]))
    expect(checks.get('customer_purchase_approval_email_deliveries_kind_chk')).toBe(
      `"kind" in ('requested', 'approved', 'rejected', 'expired')`,
    )
  })
})

describe('purchase approval validators', () => {
  it('accepts cart and quote subjects only', () => {
    expect(customerPurchaseApprovalSubjectTypeSchema.safeParse('cart').success).toBe(true)
    expect(customerPurchaseApprovalSubjectTypeSchema.safeParse('quote').success).toBe(true)
    expect(customerPurchaseApprovalSubjectTypeSchema.safeParse('checkout_session').success).toBe(false)
  })

  it('accepts the five lifecycle statuses only', () => {
    for (const status of ['pending', 'approved', 'rejected', 'expired', 'withdrawn']) {
      expect(customerPurchaseApprovalStatusSchema.safeParse(status).success).toBe(true)
    }
    expect(customerPurchaseApprovalStatusSchema.safeParse('cancelled').success).toBe(false)
  })

  it('accepts the four slot decisions only', () => {
    for (const decision of ['pending', 'approved', 'rejected', 'not_required']) {
      expect(customerPurchaseApprovalSlotDecisionSchema.safeParse(decision).success).toBe(true)
    }
    expect(customerPurchaseApprovalSlotDecisionSchema.safeParse('withdrawn').success).toBe(false)
  })

  it('accepts customer and staff actors, never system', () => {
    expect(customerPurchaseApprovalActorTypeSchema.safeParse('customer_user').success).toBe(true)
    expect(customerPurchaseApprovalActorTypeSchema.safeParse('staff_user').success).toBe(true)
    expect(customerPurchaseApprovalActorTypeSchema.safeParse('system').success).toBe(false)
  })

  it('accepts the five withdrawal reasons including cart_converted_as_quote', () => {
    expect(customerPurchaseApprovalWithdrawnReasonValues).toEqual([
      'requester',
      'cart_merged',
      'cart_expired',
      'cart_purged',
      'cart_converted_as_quote',
    ])
    expect(customerPurchaseApprovalWithdrawnReasonSchema.safeParse('cart_abandoned').success).toBe(false)
  })
})
