const reportErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))
const getAuthFromRequestMock = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))
const commandBusExecuteMock = jest.fn()
const em = { fork: () => em }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return { execute: commandBusExecuteMock }
      throw new Error(`[internal] unexpected resolve ${name}`)
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => `${key}|${fallback ?? ''}`,
  }),
}))
const resolveOrganizationScopeMock = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))
const findOneWithDecryptionMock = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))
const runRouteMutationGuardsMock = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { CustomerCreditAccount } from '../../../../../../data/entities'
import { POST, metadata, openApi } from '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const ENTRY_ID = '66666666-6666-4666-8666-666666666666'
const LOG_ID = '77777777-7777-4777-8777-777777777777'

const ENTRY = {
  entryId: ENTRY_ID,
  creditAccountId: ACCOUNT_ID,
  entryType: 'adjust',
  amount: { amount: '150', currencyCode: 'EUR' },
  balanceAfter: { amount: '150', currencyCode: 'EUR' },
  idempotencyKey: 'adjust:client:K1',
  relatedEntryId: null,
  linkedOrderId: null,
}

function account(): CustomerCreditAccount {
  return Object.assign(new CustomerCreditAccount(), {
    id: ACCOUNT_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    currencyCode: 'EUR',
    creditLimit: Object.assign(new MoneyColumns(), { amount: '1000', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
  })
}

function post(body: unknown, id: string = ACCOUNT_ID) {
  const req = new Request(`http://localhost/api/customer_groups/customer-groups/credit-accounts/${id}/adjust`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return POST(req, { params: Promise.resolve({ id }) })
}

const VALID_BODY = { amount: { amount: '150.00', currencyCode: 'EUR' }, note: 'Payment received', idempotencyKey: 'K1' }

beforeEach(() => {
  jest.clearAllMocks()
  getAuthFromRequestMock.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
  resolveOrganizationScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID })
  findOneWithDecryptionMock.mockResolvedValue(account())
  runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => {}) })
  commandBusExecuteMock.mockResolvedValue({
    result: { entry: ENTRY, undo: {} },
    logEntry: {
      id: LOG_ID,
      undoToken: 'undo-token',
      commandId: 'customer_groups.credit.adjust',
      actionLabel: 'Post credit adjustment',
      resourceKind: 'customer_groups.credit_account',
      resourceId: ACCOUNT_ID,
      createdAt: new Date('2026-12-17T10:00:00.000Z'),
    },
  })
})

describe('POST /api/customer_groups/customer-groups/credit-accounts/:id/adjust', () => {
  it('requires authentication and customer_groups.credit.adjust', () => {
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['customer_groups.credit.adjust'] })
    expect(openApi.methods.POST?.errors?.map((error) => error.status)).toEqual([400, 401, 403, 404, 409, 422, 500])
  })

  it('dispatches the command with the URL account id and answers the entry with x-om-operation', async () => {
    const res = await post(VALID_BODY)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ entry: ENTRY })
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customer_groups.credit.adjust',
      expect.objectContaining({
        input: {
          creditAccountId: ACCOUNT_ID,
          amount: { amount: '150', currencyCode: 'EUR' },
          note: 'Payment received',
          idempotencyKey: 'K1',
        },
        ctx: expect.objectContaining({ organizationIds: [ORG_ID], selectedOrganizationId: ORG_ID }),
      }),
    )
    const operation = deserializeOperationMetadata(res.headers.get('x-om-operation'))
    expect(operation).toEqual({
      id: LOG_ID,
      undoToken: 'undo-token',
      commandId: 'customer_groups.credit.adjust',
      actionLabel: 'Post credit adjustment',
      resourceKind: 'customer_groups.credit_account',
      resourceId: ACCOUNT_ID,
      executedAt: '2026-12-17T10:00:00.000Z',
    })
    const guarded = await runRouteMutationGuardsMock.mock.results[0].value
    expect(guarded.runAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('runs the mutation guard on the credit account with the caller real features', async () => {
    await post(VALID_BODY)

    const [args] = runRouteMutationGuardsMock.mock.calls[0]
    expect(args.input).toEqual({
      resourceKind: 'customer_groups.credit_account',
      resourceId: ACCOUNT_ID,
      operation: 'update',
      mutationPayload: { amount: { amount: '150', currencyCode: 'EUR' }, note: 'Payment received', idempotencyKey: 'K1' },
    })
    expect(args.auth).toEqual(expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }))
    expect(args.auth).not.toHaveProperty('userFeatures')
  })

  it('re-validates and dispatches the guard-modified payload', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: { amount: { amount: '10', currencyCode: 'EUR' }, note: 'Constrained by guard' },
      runAfterSuccess: async () => {},
    })

    const res = await post(VALID_BODY)

    expect(res.status).toBe(200)
    expect(commandBusExecuteMock.mock.calls[0][1].input).toEqual({
      creditAccountId: ACCOUNT_ID,
      amount: { amount: '10', currencyCode: 'EUR' },
      note: 'Constrained by guard',
      idempotencyKey: undefined,
    })
  })

  it('refuses a guard-modified payload that no longer validates', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: { amount: 10, note: 'x', tenantId: TENANT_ID },
      runAfterSuccess: async () => {},
    })

    const res = await post(VALID_BODY)

    expect(res.status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('returns the guard rejection without dispatching', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: 'locked' }), { status: 423 }),
    })

    const res = await post(VALID_BODY)

    expect(res.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it.each([
    ['customerId', { customerId: ACCOUNT_ID }],
    ['organizationId', { organizationId: ORG_ID }],
    ['tenantId', { tenantId: TENANT_ID }],
  ])('refuses %s in the strict body with 400 invalid_amount', async (_field, extra) => {
    const res = await post({ ...VALID_BODY, ...extra })

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'invalid_amount' }))
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it.each([
    ['a JSON number', 150],
    ['a bare decimal string', '150'],
    ['a non-decimal amount', { amount: 'abc', currencyCode: 'EUR' }],
  ])('answers 400 invalid_amount for %s', async (_label, amount) => {
    const res = await post({ amount, note: 'x' })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('invalid_amount')
    expect(body.error).toMatch(/^customer_groups\.errors\.invalid_amount\|/)
  })

  it('answers 400 creditAdjustNoteRequired without a note', async () => {
    for (const body of [{ amount: VALID_BODY.amount }, { amount: VALID_BODY.amount, note: '  ' }]) {
      const res = await post(body)
      expect(res.status).toBe(400)
      const payload = await res.json()
      expect(payload.error).toMatch(/^customer_groups\.errors\.creditAdjustNoteRequired\|/)
      expect(payload.code).toBeUndefined()
    }
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 404 with the unknown-id body for a malformed, foreign or unknown id', async () => {
    const malformed = await post(VALID_BODY, 'not-a-uuid')
    expect(malformed.status).toBe(404)

    findOneWithDecryptionMock.mockResolvedValue(null)
    const foreign = await post(VALID_BODY)
    expect(foreign.status).toBe(404)
    expect(await foreign.json()).toEqual({ error: 'customer_groups.errors.creditAccountNotFound|Credit account not found.' })
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toEqual({
      id: ACCOUNT_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
      organizationId: { $in: [ORG_ID] },
    })
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('keeps an explicitly empty organization scope denied with 403 without looking up the account', async () => {
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID })

    const res = await post(VALID_BODY)

    expect(res.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('scopes to allowed org B and never passes home org A as selectedOrganizationId when role is limited to org B with no selection (#13898)', async () => {
    const allowedOrgId = '99999999-9999-4999-8999-999999999999'
    resolveOrganizationScopeMock.mockResolvedValue({
      selectedId: null,
      filterIds: [allowedOrgId],
      allowedIds: [allowedOrgId],
      tenantId: TENANT_ID,
    })
    findOneWithDecryptionMock.mockResolvedValueOnce(null)

    const deniedRes = await post(VALID_BODY)
    expect(deniedRes.status).toBe(404)
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toEqual({
      id: ACCOUNT_ID,
      tenantId: TENANT_ID,
      deletedAt: null,
      organizationId: { $in: [allowedOrgId] },
    })

    const allowedAccount = Object.assign(account(), { organizationId: allowedOrgId })
    findOneWithDecryptionMock.mockResolvedValueOnce(allowedAccount)

    const allowedRes = await post(VALID_BODY)
    expect(allowedRes.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customer_groups.credit.adjust',
      expect.objectContaining({
        ctx: expect.objectContaining({
          selectedOrganizationId: null,
          organizationIds: [allowedOrgId],
        }),
      }),
    )
  })

  it('answers 401 without a session and 400 without a tenant', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce(null)
    expect((await post(VALID_BODY)).status).toBe(401)

    getAuthFromRequestMock.mockResolvedValueOnce({ sub: USER_ID, tenantId: null, orgId: ORG_ID })
    const noTenant = await post(VALID_BODY)
    expect(noTenant.status).toBe(400)
    expect((await noTenant.json()).error).toMatch(/^customer_groups\.errors\.tenant_required\|/)
  })

  it.each([
    ['idempotency_key_mismatch', 409],
    ['invalid_buyer', 400],
    ['no_account', 422],
  ])('maps a shape-only service error %s to %i, never 500', async (code, status) => {
    commandBusExecuteMock.mockRejectedValue({ name: 'CustomerCreditServiceError', code, message: `[internal] ${code}` })

    const res = await post(VALID_BODY)

    expect(res.status).toBe(status)
    const body = await res.json()
    expect(body.code).toBe(code)
    expect(body.error).toMatch(new RegExp(`^customer_groups\\.errors\\.${code}\\|`))
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('passes a command interceptor rejection status through', async () => {
    commandBusExecuteMock.mockRejectedValue(new CommandInterceptorError('Record locked', { status: 423 }))

    const res = await post(VALID_BODY)

    expect(res.status).toBe(423)
    expect(await res.json()).toEqual({ error: 'Record locked' })
  })

  it('answers 500 creditAdjustFailed and reports an unexpected error', async () => {
    const failure = new Error('database connection lost')
    commandBusExecuteMock.mockRejectedValue(failure)

    const res = await post(VALID_BODY)

    expect(res.status).toBe(500)
    expect((await res.json()).error).toMatch(/^customer_groups\.errors\.creditAdjustFailed\|/)
    expect(reportErrorMock).toHaveBeenCalledWith(failure, {
      module: 'customer_groups',
      code: 'customer_groups.credit_adjust_failed',
    })
  })
})
