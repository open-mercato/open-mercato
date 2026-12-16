import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from './support/tenantWideRbac'
import { DELETE, POST } from '../api/pricing/overrides/route'

const overrideId = '33333333-3333-4333-8333-333333333333'
const orgId = '22222222-2222-4222-8222-222222222222'
const otherOrgId = '55555555-5555-4555-8555-555555555555'
const executeMock = jest.fn(async () => ({ result: { id: overrideId } }))
const resolveRequestOrganizationIdMock = jest.fn(async (): Promise<string | null> => orgId)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute: executeMock }) }),
}))

jest.mock('../lib/requestOrganization', () => ({
  resolveRequestOrganizationId: (...args: unknown[]) => resolveRequestOrganizationIdMock(...args),
}))

const writeAccessMock = jest.fn(async () => true)

jest.mock('../commands/pricing', () => ({
  ...jest.requireActual('../commands/pricing'),
  CREATE_PRICING_OVERRIDE_COMMAND_ID: 'agent_orchestrator.pricing.override.create',
  RETIRE_PRICING_OVERRIDE_COMMAND_ID: 'agent_orchestrator.pricing.override.retire',
  hasPricingOverrideWriteAccess: () => writeAccessMock(),
}))

const auth = {
  sub: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
  orgId: '22222222-2222-4222-8222-222222222222',
}

const handlers = [
  {
    method: 'POST',
    invoke: () => POST(new Request('https://merchant.example/api/agent_orchestrator/pricing/overrides', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-test',
        rules: [
          { meter: 'input', usdPerMillion: '1.00' },
          { meter: 'output', usdPerMillion: '2.00' },
        ],
      }),
    }), { auth }),
  },
  {
    method: 'DELETE',
    invoke: () => DELETE(new Request(`https://merchant.example/api/agent_orchestrator/pricing/overrides?id=${overrideId}`, {
      method: 'DELETE',
    }), { auth }),
  },
]

beforeEach(() => {
  executeMock.mockReset()
  executeMock.mockResolvedValue({ result: { id: overrideId } })
  resolveRequestOrganizationIdMock.mockReset()
  resolveRequestOrganizationIdMock.mockResolvedValue(orgId)
  writeAccessMock.mockReset()
  writeAccessMock.mockResolvedValue(true)
})

describe.each(handlers)('$method pricing override authority', ({ invoke }) => {
  it('answers 403 without tenant-wide pricing.manage and never runs the command', async () => {
    writeAccessMock.mockResolvedValueOnce(false)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(executeMock).not.toHaveBeenCalled()
  })
})

describe.each(handlers)('$method pricing override error mapping', ({ invoke }) => {
  it('preserves an interceptor rejection status and body', async () => {
    const body = { error: 'Price policy refused the operation', code: 'pricing_policy' }
    executeMock.mockRejectedValueOnce(new CommandInterceptorError('Blocked', { status: 422, body }))

    const response = await invoke()

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(body)
    expect(executeMock).toHaveBeenCalledTimes(1)
  })

  it('preserves the existing CRUD error response', async () => {
    const body = { error: 'Override changed' }
    executeMock.mockRejectedValueOnce(new CrudHttpError(409, body))

    const response = await invoke()

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(body)
  })

  it('propagates an interceptor error without a transport status', async () => {
    const error = new CommandInterceptorError('Unclassified refusal')
    executeMock.mockRejectedValueOnce(error)

    await expect(invoke()).rejects.toBe(error)
  })

  it('propagates unrelated command errors unchanged', async () => {
    const error = new Error('Unexpected failure')
    executeMock.mockRejectedValueOnce(error)

    await expect(invoke()).rejects.toBe(error)
  })

  it('passes resolved organizationId into the command input', async () => {
    const response = await invoke()

    expect(response.status).toBeLessThan(300)
    expect(executeMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        input: expect.objectContaining({ tenantId: auth.tenantId, organizationId: orgId }),
      }),
    )
  })

  it('returns 400 when organizationId resolves to null', async () => {
    resolveRequestOrganizationIdMock.mockResolvedValueOnce(null)

    const response = await invoke()

    expect(response.status).toBe(400)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('maps CrudHttpError thrown by resolveRequestOrganizationId to its HTTP response', async () => {
    resolveRequestOrganizationIdMock.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(executeMock).not.toHaveBeenCalled()
  })
})

describe('pricing override commands organization scoping', () => {
  it('persists organizationId on create, rejects org mismatch with 403, and scopes retire lookup by organizationId', async () => {
    const actualCommands = jest.requireActual('../commands/pricing') as typeof import('../commands/pricing')
    const createdRows: Array<Record<string, unknown>> = []
    const findOne = jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
      createdRows.find(
        (row) =>
          row.id === where.id &&
          row.tenantId === where.tenantId &&
          row.organizationId === where.organizationId &&
          row.source === where.source,
      ) ?? null,
    )
    const em = {
      fork: () => em,
      getConnection: () => fakeOrganizationsConnection([orgId, otherOrgId]),
      transactional: async <T,>(work: (tx: typeof em) => Promise<T>) => work(em),
      create: (_entity: unknown, data: Record<string, unknown>) => ({ id: overrideId, deletedAt: null, updatedAt: new Date(), ...data }),
      persist: (row: Record<string, unknown>) => {
        createdRows.push(row)
      },
      flush: jest.fn(async () => undefined),
      findOne,
    }
    const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
      features: ['agent_orchestrator.pricing.manage'],
      organizationIds: null,
    })
    const baseCtx = {
      container: {
        resolve: (token: string) =>
          token === 'em'
            ? em
            : { loadAcl: async () => ({ isSuperAdmin: false }), resolveFeatureOrganizationAccess },
      },
      auth,
      organizationScope: null,
      selectedOrganizationId: orgId,
      organizationIds: [orgId],
    } as unknown as import('@open-mercato/shared/lib/commands').CommandRuntimeContext

    const createPayload = {
      tenantId: auth.tenantId,
      organizationId: orgId,
      provider: 'openai',
      model: 'gpt-test',
      rules: [
        { meter: 'input' as const, usdPerMillion: '1.00' },
        { meter: 'output' as const, usdPerMillion: '2.00' },
      ],
    }

    await actualCommands.createPricingOverrideCommand.execute(createPayload, baseCtx)
    expect(createdRows[0]).toMatchObject({ tenantId: auth.tenantId, organizationId: orgId })

    await expect(
      actualCommands.createPricingOverrideCommand.execute({ ...createPayload, organizationId: otherOrgId }, baseCtx),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      actualCommands.createPricingOverrideCommand.execute(
        { ...createPayload, organizationId: undefined },
        { ...baseCtx, auth: { ...auth, orgId: null }, selectedOrganizationId: null, organizationIds: null },
      ),
    ).rejects.toMatchObject({ status: 400 })

    // Org B cannot retire Org A's override
    const otherOrgCtx = {
      ...baseCtx,
      auth: { ...auth, orgId: otherOrgId },
      selectedOrganizationId: otherOrgId,
      organizationIds: [otherOrgId],
    }
    await expect(
      actualCommands.retirePricingOverrideCommand.execute(
        { id: overrideId, tenantId: auth.tenantId, organizationId: otherOrgId },
        otherOrgCtx,
      ),
    ).rejects.toMatchObject({ status: 404 })

    // Org A can retire its own override
    const retired = await actualCommands.retirePricingOverrideCommand.execute(
      { id: overrideId, tenantId: auth.tenantId, organizationId: orgId },
      baseCtx,
    )
    expect(retired).toEqual({ id: overrideId, organizationId: orgId })
    expect(findOne).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        id: overrideId,
        tenantId: auth.tenantId,
        organizationId: orgId,
        source: 'override',
      },
      expect.objectContaining({ refresh: true }),
    )
  })
})

it('requires a tenant super admin for legacy retirement and pre-upgrade undo payloads', async () => {
  const { retirePricingOverrideCommand, createPricingOverrideCommand } =
    jest.requireActual<typeof import('../commands/pricing')>('../commands/pricing')
  const input = { id: overrideId, tenantId: auth.tenantId }
  const row = { ...input, organizationId: null, deletedAt: null as Date | null }
  let isSuperAdmin = false
  const loadAcl = jest.fn(async () => ({ isSuperAdmin, features: ['agent_orchestrator.pricing.manage'] }))
  const em = {
    fork: () => em,
    getConnection: () => fakeOrganizationsConnection([orgId]),
    transactional: async <T,>(work: (tx: typeof em) => Promise<T>) => work(em),
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => (
      where.id === row.id && where.tenantId === row.tenantId && where.source === 'override' &&
      where.organizationId === null ? row : null
    )),
    flush: jest.fn(async () => undefined),
  }
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features: ['agent_orchestrator.pricing.manage'],
    organizationIds: null,
  })
  const ctx = {
    container: { resolve: (token: string) => token === 'em' ? em : { loadAcl, resolveFeatureOrganizationAccess } },
    auth,
    organizationScope: null,
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
  } as unknown as import('@open-mercato/shared/lib/commands').CommandRuntimeContext
  const logEntry = { commandPayload: { undo: input } }
  await expect(retirePricingOverrideCommand.execute(input, ctx)).rejects.toMatchObject({ status: 403 })
  expect(em.findOne).toHaveBeenCalledTimes(2)
  expect(em.flush).not.toHaveBeenCalled()
  isSuperAdmin = true
  await expect(retirePricingOverrideCommand.execute(input, ctx)).resolves.toEqual({ id: overrideId, organizationId: null })
  expect(loadAcl).toHaveBeenCalledWith(auth.sub, { tenantId: auth.tenantId, organizationId: null })
  expect(row.deletedAt).toBeInstanceOf(Date)
  isSuperAdmin = false
  await expect(retirePricingOverrideCommand.undo?.({ ctx, logEntry, input })).rejects.toMatchObject({ status: 403 })
  expect(row.deletedAt).toBeInstanceOf(Date)
  isSuperAdmin = true
  await retirePricingOverrideCommand.undo?.({ ctx, logEntry, input })
  expect(row.deletedAt).toBeNull()
  isSuperAdmin = false
  await expect(
    createPricingOverrideCommand.undo?.({
      ctx, logEntry, input: { tenantId: auth.tenantId, provider: 'openai', model: 'gpt-test', rules: [] },
    }),
  ).rejects.toMatchObject({ status: 403 })
  expect(row.deletedAt).toBeNull()
  isSuperAdmin = true
  await createPricingOverrideCommand.undo?.({
    ctx, logEntry, input: { tenantId: auth.tenantId, provider: 'openai', model: 'gpt-test', rules: [] },
  })
  expect(row.deletedAt).toBeInstanceOf(Date)
})
