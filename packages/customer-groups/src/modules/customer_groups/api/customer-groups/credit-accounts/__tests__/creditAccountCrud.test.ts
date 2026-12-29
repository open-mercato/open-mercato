jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: unknown) => ({ opts })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import type { CrudCtx, CrudFactoryOptions } from '@open-mercato/shared/lib/crud/factory'
import { createMoney, restoreMoney, type Money } from '@open-mercato/shared/lib/money'
import { customerCreditAccountCrud, transformCreditAccountListItem } from '../crud'
import { customerCreditAccountListQuerySchema } from '../../../../data/validators'
import type { AccountExposureView, GetAccountExposuresInput } from '../../../../services/customerCreditService'

type CreditAccountCrudOptions = CrudFactoryOptions<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>

const opts = (customerCreditAccountCrud as unknown as { opts: CreditAccountCrudOptions }).opts

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACCOUNT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ACCOUNT_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const EUR = restoreMoney({ amount: '0', currencyCode: 'EUR', currencyDecimalPlaces: 2 }).currency

function eur(amount: string): Money {
  return createMoney(amount, EUR)
}

function makeCtx(getAccountExposures: (input: GetAccountExposuresInput) => Promise<Map<string, AccountExposureView>>) {
  const service = { getAccountExposures: jest.fn(getAccountExposures) }
  const ctx = {
    container: { resolve: (name: string) => (name === 'customerCreditService' ? service : undefined) },
    auth: { tenantId: TENANT_ID, sub: 'user-1', orgId: ORG_A },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
    query: {},
  } as unknown as CrudCtx & { query: Record<string, unknown> }
  return { ctx, service }
}

function row(id: string, organizationId: string): Record<string, unknown> {
  return { id, organization_id: organizationId, tenant_id: TENANT_ID }
}

describe('credit-account CRUD route wiring', () => {
  it('binds PUT to the audited update command and answers { ok: true }', () => {
    const update = opts.actions?.update
    expect(update?.commandId).toBe('customer_groups.credit_account.update')
    expect(update?.response?.({ result: { creditAccountId: ACCOUNT_1 }, logEntry: null, ctx: {} as CrudCtx })).toEqual({ ok: true })
    expect(opts.update).toBeUndefined()
    expect(opts.del).toBeUndefined()
  })

  it('passes the parsed body to the command so it can validate the merged state itself', () => {
    const parsed = opts.actions!.update!.schema!.parse({ id: ACCOUNT_1, isOnHold: true, holdReason: 'Overdue' })
    expect(opts.actions!.update!.mapInput!({ parsed, raw: parsed, ctx: {} as CrudCtx })).toEqual({
      id: ACCOUNT_1,
      isOnHold: true,
      holdReason: 'Overdue',
    })
    expect(() => opts.actions!.update!.schema!.parse({ id: 'nope' })).toThrow()
  })

  it('reads the list through the query index with the module\'s snake_case columns', () => {
    expect(opts.list?.entityId).toBe('customer_groups:customer_credit_account')
    expect(opts.list?.fields).toEqual(expect.arrayContaining(['updated_at', 'currency_code', 'hold_reason']))
    expect(opts.list?.fields).not.toContain('credit_limit')
  })

  it('maps the list filters', () => {
    const query = customerCreditAccountListQuerySchema.parse({
      id: ACCOUNT_1,
      customerId: ACCOUNT_2,
      currencyCode: 'eur',
      isOnHold: 'true',
    })
    expect(opts.list!.buildFilters!(query as never, {} as never)).toEqual({
      id: { $eq: ACCOUNT_1 },
      customer_id: { $eq: ACCOUNT_2 },
      currency_code: { $eq: 'EUR' },
      is_on_hold: { $eq: true },
    })
  })

  it('answers a validation error for malformed ids instead of dropping them', () => {
    expect(() => opts.list!.schema.parse({ ids: `${ACCOUNT_1},not-a-uuid` })).toThrow()
  })
})

describe('credit-account list rows', () => {
  it('serializes the stored limit as a MoneyInput and drops the raw credit_limit_* columns', () => {
    const transformed = transformCreditAccountListItem({
      id: ACCOUNT_1,
      organization_id: ORG_A,
      currency_code: 'EUR',
      credit_limit_amount: '1500.50',
      credit_limit_currency_code: 'EUR',
      credit_limit_currency_decimal_places: 2,
      is_on_hold: false,
      updated_at: '2026-12-01T10:00:00.000Z',
    })
    expect(transformed).toEqual({
      id: ACCOUNT_1,
      organization_id: ORG_A,
      currency_code: 'EUR',
      creditLimit: { amount: '1500.5', currencyCode: 'EUR' },
      is_on_hold: false,
      updated_at: '2026-12-01T10:00:00.000Z',
    })
  })

  it('accepts the decimal places as a string and answers null for an unreadable limit', () => {
    expect(transformCreditAccountListItem({
      credit_limit_amount: '10',
      credit_limit_currency_code: 'EUR',
      credit_limit_currency_decimal_places: '2',
    }).creditLimit).toEqual({ amount: '10', currencyCode: 'EUR' })
    expect(transformCreditAccountListItem({ credit_limit_amount: null }).creditLimit).toBeNull()
  })
})

describe('credit-account list exposures (afterList)', () => {
  it('merges exposure and available as MoneyInput through one getAccountExposures call per organization', async () => {
    const { ctx, service } = makeCtx(async (input) => {
      const result = new Map<string, AccountExposureView>()
      for (const id of input.creditAccountIds) {
        result.set(id, { exposure: eur('250.00'), available: eur('750.00') })
      }
      return result
    })
    const items = [row(ACCOUNT_1, ORG_A), row(ACCOUNT_2, ORG_A), row(ACCOUNT_3, ORG_B)]
    await opts.hooks!.afterList!({ items }, ctx)

    expect(service.getAccountExposures).toHaveBeenCalledTimes(2)
    expect(service.getAccountExposures).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_A },
      creditAccountIds: [ACCOUNT_1, ACCOUNT_2],
    })
    expect(service.getAccountExposures).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_B },
      creditAccountIds: [ACCOUNT_3],
    })
    expect(items[0]).toMatchObject({
      exposure: { amount: '250', currencyCode: 'EUR' },
      available: { amount: '750', currencyCode: 'EUR' },
    })
  })

  it('keeps a negative exposure and an available above the limit unclamped (D-R5-CG3)', async () => {
    const { ctx } = makeCtx(async () => new Map([[ACCOUNT_1, { exposure: eur('-120.00'), available: eur('1120.00') }]]))
    const items = [row(ACCOUNT_1, ORG_A)]
    await opts.hooks!.afterList!({ items }, ctx)
    expect(items[0]).toMatchObject({
      exposure: { amount: '-120', currencyCode: 'EUR' },
      available: { amount: '1120', currencyCode: 'EUR' },
    })
  })

  it('answers null for rows the service omits and skips rows missing an id or organization', async () => {
    const { ctx, service } = makeCtx(async () => new Map())
    const items = [row(ACCOUNT_1, ORG_A), { id: ACCOUNT_2 }]
    await opts.hooks!.afterList!({ items }, ctx)
    expect(service.getAccountExposures).toHaveBeenCalledTimes(1)
    expect(items[0]).toMatchObject({ exposure: null, available: null })
    expect(items[1]).toMatchObject({ exposure: null, available: null })
  })

  it('makes no call for an empty page', async () => {
    const { ctx, service } = makeCtx(async () => new Map())
    await opts.hooks!.afterList!({ items: [] }, ctx)
    expect(service.getAccountExposures).not.toHaveBeenCalled()
  })
})
