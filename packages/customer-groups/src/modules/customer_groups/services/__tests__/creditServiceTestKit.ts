import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { addMoney, restoreMoney, type Money } from '@open-mercato/shared/lib/money'
import { CustomerCreditAccount, CustomerCreditLedgerEntry } from '../../data/entities'
import type { CustomerGroupsService, ResolvedTerms, ResolveTermsInput } from '../customerGroupsService'

export const TENANT_ID = '11111111-1111-4111-8111-111111111111'
export const ORG_ID = '22222222-2222-4222-8222-222222222222'
export const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
export const PERSON_ID = '44444444-4444-4444-8444-444444444444'
export const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
export const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }

export const LEDGER_KEY_CONSTRAINT = 'customer_credit_ledger_entries_tenant_idempotency_unique'

export type Row = Record<string, unknown>
type MoneyColumnsRow = { amount: string; currencyCode: string; currencyDecimalPlaces: number }
type CustomerRow = { id: string; tenantId: string; organizationId: string; kind: 'person' | 'company'; deletedAt: Date | null }
type FindOptions = { lockMode?: unknown; refresh?: boolean } | undefined

export function money(amount: string, currencyCode = 'USD', currencyDecimalPlaces = 2): Money {
  return restoreMoney({ amount, currencyCode, currencyDecimalPlaces })
}

export function columns(amount: string, currencyCode = 'USD', currencyDecimalPlaces = 2): MoneyColumnsRow {
  return { amount, currencyCode, currencyDecimalPlaces }
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key]
    if (condition === null) return value === null || value === undefined
    if (condition && typeof condition === 'object' && '$in' in (condition as Row)) {
      return ((condition as Row).$in as unknown[]).includes(value)
    }
    return value === condition
  })
}

function uniqueViolation(): Error {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${LEDGER_KEY_CONSTRAINT}"`), {
    code: '23505',
    constraint: LEDGER_KEY_CONSTRAINT,
  })
}

export class FakeCreditEntityManager {
  readonly accounts: Row[] = []
  readonly entries: Row[] = []
  readonly customers: CustomerRow[] = []
  readonly lockedAccountReads: Row[] = []
  readonly executedSql: string[] = []
  savepoints = 0
  readonly savepointOptions: unknown[] = []
  private pending: Array<{ table: Row[]; row: Row }> = []
  private transactionDepth = 0

  asEntityManager(): EntityManager {
    return this as unknown as EntityManager
  }

  private tableFor(entity: unknown): Row[] {
    if (entity === CustomerCreditAccount) return this.accounts
    if (entity === CustomerCreditLedgerEntry) return this.entries
    throw new Error('[internal] unexpected entity')
  }

  async findOne(entity: unknown, where: Row, options?: FindOptions): Promise<Row | null> {
    const row = this.tableFor(entity).find((candidate) => matchesWhere(candidate, where)) ?? null
    if (row && entity === CustomerCreditAccount && options?.lockMode) this.lockedAccountReads.push(row)
    return row
  }

  async find(entity: unknown, where: Row): Promise<Row[]> {
    return this.tableFor(entity).filter((candidate) => matchesWhere(candidate, where))
  }

  create(entity: unknown, data: Row): Row {
    const row: Row = { id: randomUUID(), createdAt: new Date(), ...data }
    this.pending.push({ table: this.tableFor(entity), row })
    return row
  }

  persist(): void {}

  async flush(): Promise<void> {
    const batch = this.pending
    this.pending = []
    for (const { table, row } of batch) {
      if (table !== this.entries) continue
      const duplicate = this.entries.some(
        (entry) => entry.tenantId === row.tenantId && entry.idempotencyKey === row.idempotencyKey,
      )
      if (duplicate) throw uniqueViolation()
    }
    for (const { table, row } of batch) table.push(row)
  }

  isInTransaction(): boolean {
    return this.transactionDepth > 0
  }

  async begin(): Promise<void> {
    this.transactionDepth += 1
  }

  async commit(): Promise<void> {
    await this.flush()
    this.transactionDepth -= 1
  }

  async rollback(): Promise<void> {
    this.pending = []
    this.transactionDepth -= 1
  }

  async transactional<T>(callback: (em: EntityManager) => Promise<T>, options?: unknown): Promise<T> {
    const entriesBefore = this.entries.length
    this.savepoints += 1
    this.savepointOptions.push(options)
    this.transactionDepth += 1
    try {
      const result = await callback(this.asEntityManager())
      await this.flush()
      return result
    } catch (error) {
      this.pending = []
      this.entries.splice(entriesBefore)
      throw error
    } finally {
      this.transactionDepth -= 1
    }
  }

  async execute(sql: string, params: unknown[]): Promise<Row[]> {
    this.executedSql.push(sql)
    if (sql.includes('from customer_entities')) {
      const [tenantId, organizationId, ...ids] = params as string[]
      return this.customers
        .filter((customer) => customer.tenantId === tenantId && customer.organizationId === organizationId)
        .filter((customer) => customer.deletedAt === null && ids.includes(customer.id))
        .map((customer) => ({ id: customer.id, kind: customer.kind }))
    }
    if (sql.includes('from customer_credit_ledger_entries') && sql.includes('group by credit_account_id')) {
      const [tenantId, organizationId, ...accountIds] = params as string[]
      return accountIds
        .map((creditAccountId) => ({ creditAccountId, rows: this.ledgerRows(tenantId, organizationId, creditAccountId) }))
        .filter(({ rows }) => rows.length > 0)
        .map(({ creditAccountId, rows }) => ({ credit_account_id: creditAccountId, total: this.sum(rows) }))
    }
    if (sql.includes('from customer_credit_ledger_entries')) {
      const [tenantId, organizationId, creditAccountId] = params as string[]
      return [{ total: this.sum(this.ledgerRows(tenantId, organizationId, creditAccountId)) }]
    }
    throw new Error(`[internal] unexpected SQL: ${sql}`)
  }

  private ledgerRows(tenantId: string, organizationId: string, creditAccountId: string): Row[] {
    return this.entries.filter(
      (entry) =>
        entry.tenantId === tenantId && entry.organizationId === organizationId && entry.creditAccountId === creditAccountId,
    )
  }

  private sum(rows: Row[]): string {
    if (!rows.length) return '0'
    const amounts = rows.map((row) => {
      const stored = row.amount as MoneyColumnsRow
      return money(stored.amount, stored.currencyCode, stored.currencyDecimalPlaces)
    })
    return amounts.reduce((total, amount) => addMoney(total, amount)).amount.toFixed()
  }
}

export function seedAccount(
  em: FakeCreditEntityManager,
  overrides: Partial<{
    id: string
    tenantId: string
    organizationId: string
    customerId: string
    currencyCode: string
    creditLimit: string
    decimalPlaces: number
    isOnHold: boolean
    deletedAt: Date | null
  }> = {},
): Row {
  const currencyCode = overrides.currencyCode ?? 'USD'
  const row: Row = {
    id: overrides.id ?? randomUUID(),
    tenantId: overrides.tenantId ?? TENANT_ID,
    organizationId: overrides.organizationId ?? ORG_ID,
    customerId: overrides.customerId ?? COMPANY_ID,
    currencyCode,
    creditLimit: columns(overrides.creditLimit ?? '500.00', currencyCode, overrides.decimalPlaces ?? 2),
    isOnHold: overrides.isOnHold ?? false,
    holdReason: null,
    deletedAt: overrides.deletedAt ?? null,
  }
  em.accounts.push(row)
  return row
}

export function seedEntry(
  em: FakeCreditEntityManager,
  account: Row,
  overrides: Partial<{
    entryType: string
    amount: string
    idempotencyKey: string
    sourceType: string
    sourceId: string | null
    relatedEntryId: string | null
    linkedOrderId: string | null
  }> = {},
): Row {
  const limit = account.creditLimit as MoneyColumnsRow
  const amount = overrides.amount ?? '10.00'
  const row: Row = {
    id: randomUUID(),
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    creditAccountId: account.id,
    entryType: overrides.entryType ?? 'adjust',
    amount: columns(amount, limit.currencyCode, limit.currencyDecimalPlaces),
    balanceAfter: columns(amount, limit.currencyCode, limit.currencyDecimalPlaces),
    sourceType: overrides.sourceType ?? 'manual',
    sourceId: overrides.sourceId ?? null,
    relatedEntryId: overrides.relatedEntryId ?? null,
    linkedOrderId: overrides.linkedOrderId ?? null,
    idempotencyKey: overrides.idempotencyKey ?? `seed:${randomUUID()}`,
    createdByActorType: 'system',
    createdAt: new Date(),
  }
  em.entries.push(row)
  return row
}

export function seedCustomer(
  em: FakeCreditEntityManager,
  id: string,
  kind: 'person' | 'company',
  overrides: Partial<{ organizationId: string; deletedAt: Date | null }> = {},
): void {
  em.customers.push({
    id,
    tenantId: TENANT_ID,
    organizationId: overrides.organizationId ?? ORG_ID,
    kind,
    deletedAt: overrides.deletedAt ?? null,
  })
}

export type TermsStub = CustomerGroupsService & { resolveTerms: jest.Mock<Promise<ResolvedTerms>, [ResolveTermsInput]> }

export function termsAllowing(allowPurchaseOnAccount: boolean): TermsStub {
  return {
    resolveGroups: jest.fn(),
    resolveTerms: jest.fn(async () => ({ allowPurchaseOnAccount }) as unknown as ResolvedTerms),
    resolveAssortmentScope: jest.fn(),
  } as unknown as TermsStub
}
