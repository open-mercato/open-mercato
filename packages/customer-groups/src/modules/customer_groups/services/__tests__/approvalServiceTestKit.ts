import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { restoreMoney, type Money } from '@open-mercato/shared/lib/money'
import type { CustomerPurchaseApproval } from '../../data/entities'
import type { CustomerGroupsService, ResolvedTerms, ResolveTermsInput } from '../customerGroupsService'

export const TENANT_ID = '11111111-1111-4111-8111-111111111111'
export const ORG_ID = '22222222-2222-4222-8222-222222222222'
export const OTHER_ORG_ID = '22222222-2222-4222-8222-999999999999'
export const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
export const OTHER_COMPANY_ID = '33333333-3333-4333-8333-999999999999'
export const PERSON_ID = '44444444-4444-4444-8444-444444444444'
export const REQUESTER_ID = '55555555-5555-4555-8555-555555555555'
export const BUYER_APPROVER_ID = '55555555-5555-4555-8555-666666666666'
export const OTHER_COMPANY_USER_ID = '55555555-5555-4555-8555-777777777777'
export const STAFF_ID = '66666666-6666-4666-8666-666666666666'
export const CART_ID = '77777777-7777-4777-8777-777777777777'
export const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }
export const DAY_MS = 24 * 60 * 60 * 1000

export function money(amount: string, currencyCode = 'USD', currencyDecimalPlaces = 2): Money {
  return restoreMoney({ amount, currencyCode, currencyDecimalPlaces })
}

export function termsFor(policy: 'buyer' | 'merchant' | 'both'): ResolvedTerms {
  return {
    priceKindId: null,
    paymentTermsDays: null,
    allowPurchaseOnAccount: false,
    approvalRequiredAbove: null,
    minOrderValue: null,
    approvalPolicy: policy,
    termsCurrencyCode: 'USD',
    allowQuoteRequests: false,
    requiresPoNumber: false,
    sources: {
      priceKindId: null,
      paymentTermsDays: null,
      allowPurchaseOnAccount: null,
      approvalRequiredAbove: null,
      minOrderValue: null,
      approvalPolicy: 'group-approval',
      termsCurrencyCode: null,
      allowQuoteRequests: null,
      requiresPoNumber: null,
    },
  }
}

export function termsWithPolicy(policy: 'buyer' | 'merchant' | 'both'): CustomerGroupsService & {
  resolveTerms: jest.Mock<Promise<ResolvedTerms>, [ResolveTermsInput]>
} {
  const resolveTerms = jest.fn(async (_input: ResolveTermsInput): Promise<ResolvedTerms> => termsFor(policy))
  return {
    resolveGroups: jest.fn(),
    resolveTerms,
    resolveAssortmentScope: jest.fn(),
  } as unknown as CustomerGroupsService & { resolveTerms: typeof resolveTerms }
}

type CustomerRow = { id: string; kind: string; tenantId: string; organizationId: string }
type CustomerUserRow = { id: string; companyId: string | null; tenantId: string; organizationId: string }
type ApprovalRow = CustomerPurchaseApproval

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
      return ((expected as { $in: unknown[] }).$in).includes(row[key])
    }
    return row[key] === expected
  })
}

function computeStatus(decision: string, other: string): 'pending' | 'approved' | 'rejected' {
  if (decision === 'rejected' || other === 'rejected') return 'rejected'
  if (other === 'approved' || other === 'not_required') return 'approved'
  return 'pending'
}

export class FakeApprovalEntityManager {
  rows: ApprovalRow[] = []
  customers: CustomerRow[] = []
  customerUsers: CustomerUserRow[] = []
  databaseNow = new Date('2026-12-16T10:00:00.000Z')
  inTransaction = false
  executed: Array<{ sql: string; params: unknown[] }> = []
  failNextDecideWith: Error | null = null

  isInTransaction(): boolean {
    return this.inTransaction
  }

  getConnection(): never {
    throw new Error('[internal] getConnection must not be used')
  }

  async findOne(_entity: unknown, where: Record<string, unknown>): Promise<ApprovalRow | null> {
    const found = this.rows.find((row) => matches(row as unknown as Record<string, unknown>, where))
    return found ? this.copy(found) : null
  }

  async find(_entity: unknown, where: Record<string, unknown>): Promise<ApprovalRow[]> {
    return this.rows
      .filter((row) => matches(row as unknown as Record<string, unknown>, where))
      .map((row) => this.copy(row))
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  async execute<T>(sql: string, params: unknown[] = []): Promise<T> {
    this.executed.push({ sql, params })
    const normalized = sql.replace(/\s+/g, ' ').trim()
    if (normalized === 'select now() as now') return [{ now: new Date(this.databaseNow) }] as T
    if (normalized.includes('from customer_entities')) {
      const [tenantId, organizationId, ...ids] = params as string[]
      return this.customers
        .filter((row) => row.tenantId === tenantId && row.organizationId === organizationId && ids.includes(row.id))
        .map((row) => ({ id: row.id, kind: row.kind })) as T
    }
    if (normalized.startsWith('select customer_entity_id from customer_users')) {
      const [id, tenantId, organizationId] = params as string[]
      return this.customerUsers
        .filter((row) => row.id === id && row.tenantId === tenantId && row.organizationId === organizationId)
        .map((row) => ({ customer_entity_id: row.companyId })) as T
    }
    if (normalized.startsWith('select id from customer_users')) {
      const [tenantId, organizationId, companyId] = params as string[]
      return this.customerUsers
        .filter((row) => row.tenantId === tenantId && row.organizationId === organizationId && row.companyId === companyId)
        .map((row) => ({ id: row.id }))
        .sort((left, right) => left.id.localeCompare(right.id))
        .slice(0, 100) as T
    }
    if (normalized.startsWith('insert into customer_purchase_approvals')) return this.insert(params) as T
    if (normalized.includes("set status = 'withdrawn'")) return this.withdraw(params) as T
    if (normalized.includes("set status = 'expired'") && normalized.includes('subject_type = ?')) {
      const [tenantId, organizationId, subjectType, subjectId] = params as string[]
      return this.expireWhere((row) =>
        row.tenantId === tenantId && row.organizationId === organizationId && row.subjectType === subjectType && row.subjectId === subjectId,
      ) as T
    }
    if (normalized.includes("set status = 'expired'")) {
      const [tenantId] = params as string[]
      return this.expireWhere((row) => row.tenantId === tenantId, 200) as T
    }
    const slotMatch = /set (buyer|merchant)_decision = \?/.exec(normalized)
    if (slotMatch) {
      if (this.failNextDecideWith) {
        const error = this.failNextDecideWith
        this.failNextDecideWith = null
        throw error
      }
      return this.decide(slotMatch[1] as 'buyer' | 'merchant', params) as T
    }
    throw new Error(`[internal] unexpected SQL in the fake: ${normalized}`)
  }

  seedCustomer(id: string, kind: string, organizationId = ORG_ID): void {
    this.customers.push({ id, kind, tenantId: TENANT_ID, organizationId })
  }

  seedCustomerUser(id: string, companyId: string | null, organizationId = ORG_ID): void {
    this.customerUsers.push({ id, companyId, tenantId: TENANT_ID, organizationId })
  }

  seedApproval(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
    const row = {
      id: randomUUID(),
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      customerId: COMPANY_ID,
      requestedByActorType: 'customer_user',
      requestedByActorId: REQUESTER_ID,
      subjectType: 'cart',
      subjectId: CART_ID,
      amountGross: { amount: '100.00', currencyCode: 'USD', currencyDecimalPlaces: 2 },
      approvalPolicy: 'both',
      status: 'pending',
      buyerDecision: 'pending',
      merchantDecision: 'pending',
      expiresAt: new Date(this.databaseNow.getTime() + 14 * DAY_MS),
      createdAt: new Date(this.databaseNow),
      updatedAt: new Date(this.databaseNow),
      ...overrides,
    } as ApprovalRow
    this.rows.push(row)
    return row
  }

  asEntityManager(): EntityManager {
    return this as unknown as EntityManager
  }

  private copy(row: ApprovalRow): ApprovalRow {
    return { ...row, amountGross: { ...row.amountGross } } as ApprovalRow
  }

  private now(): Date {
    return new Date(this.databaseNow)
  }

  private insert(params: unknown[]): Array<{ id: string }> {
    const [
      organizationId, tenantId, customerId, requestedByActorType, requestedByActorId, subjectType, subjectId,
      amount, currencyCode, currencyDecimalPlaces, approvalPolicy, buyerDecision, merchantDecision, expiresAt, expiryDays,
    ] = params as [string, string, string, string, string, string, string, string, string, number, string, string, string, string | null, number]
    const conflict = this.rows.some((row) =>
      row.tenantId === tenantId && row.subjectType === subjectType && row.subjectId === subjectId && row.status === 'pending',
    )
    if (conflict) return []
    const row = this.seedApproval({
      organizationId,
      tenantId,
      customerId,
      requestedByActorType: requestedByActorType as ApprovalRow['requestedByActorType'],
      requestedByActorId,
      subjectType: subjectType as ApprovalRow['subjectType'],
      subjectId,
      amountGross: { amount, currencyCode, currencyDecimalPlaces } as ApprovalRow['amountGross'],
      approvalPolicy: approvalPolicy as ApprovalRow['approvalPolicy'],
      buyerDecision: buyerDecision as ApprovalRow['buyerDecision'],
      merchantDecision: merchantDecision as ApprovalRow['merchantDecision'],
      expiresAt: expiresAt ? new Date(expiresAt) : new Date(this.databaseNow.getTime() + expiryDays * DAY_MS),
    })
    return [{ id: row.id }]
  }

  private isLive(row: ApprovalRow): boolean {
    return row.status === 'pending' && row.expiresAt.getTime() > this.databaseNow.getTime()
  }

  private withdraw(params: unknown[]): Array<{ id: string }> {
    const [reason, id, tenantId, organizationId] = params as string[]
    const row = this.rows.find((candidate) =>
      candidate.id === id && candidate.tenantId === tenantId && candidate.organizationId === organizationId && this.isLive(candidate),
    )
    if (!row) return []
    Object.assign(row, { status: 'withdrawn', withdrawnReason: reason, decidedAt: this.now(), updatedAt: this.now() })
    return [{ id: row.id }]
  }

  private expireWhere(predicate: (row: ApprovalRow) => boolean, limit = Number.POSITIVE_INFINITY): Array<{ id: string }> {
    const due = this.rows
      .filter((row) => predicate(row) && row.status === 'pending' && row.expiresAt.getTime() <= this.databaseNow.getTime())
      .slice(0, limit)
    for (const row of due) Object.assign(row, { status: 'expired', decidedAt: this.now(), updatedAt: this.now() })
    return due.map((row) => ({ id: row.id }))
  }

  private decide(slot: 'buyer' | 'merchant', params: unknown[]): Array<{ id: string; status: string }> {
    const [decision, actorType, actorId, note, , , id, tenantId, organizationId] = params as string[]
    const row = this.rows.find((candidate) =>
      candidate.id === id && candidate.tenantId === tenantId && candidate.organizationId === organizationId && this.isLive(candidate),
    )
    const decisionKey = slot === 'buyer' ? 'buyerDecision' : 'merchantDecision'
    if (!row || row[decisionKey] !== 'pending') return []
    const other = slot === 'buyer' ? row.merchantDecision : row.buyerDecision
    const status = computeStatus(decision, other)
    Object.assign(row, {
      [decisionKey]: decision,
      [`${slot}DecidedByActorType`]: actorType,
      [`${slot}DecidedByActorId`]: actorId,
      [`${slot}DecidedAt`]: this.now(),
      [`${slot}DecisionNote`]: note,
      status,
      decidedAt: status === 'pending' ? null : this.now(),
      updatedAt: this.now(),
    })
    return [{ id: row.id, status }]
  }
}
