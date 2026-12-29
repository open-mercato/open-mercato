/** @jest-environment node */
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { GET, PUT, metadata, openApi } from '../api/auto-approval/settings/route'
import {
  UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID,
  updateAutoApprovalPolicyCommand,
} from '../commands/autoApproval'
import {
  AUTO_APPROVAL_CONFIG_MODULE,
  AUTO_APPROVAL_CONFIG_NAME,
  readTenantAutoApprovalPolicy,
} from '../lib/disposition/tenantAutoApprovalPolicy'
import { ACTION_RISK_TIERS, DEFAULT_TENANT_AUTO_APPROVAL_POLICY } from '../lib/disposition/autoApprovalPolicy'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from './support/tenantWideRbac'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const USER = '33333333-3333-4333-8333-333333333333'
const MANAGE = ['agent_orchestrator.agents.manage']
const PERMISSIVE = { enabled: true, maxAutoApproveRisk: 'high' as const }
const STRICT = { enabled: false, maxAutoApproveRisk: 'low' as const }

type StoredRow = { value: unknown; updatedAt: string }

function makeConfigStore(initial?: unknown) {
  const rows = new Map<string, StoredRow>()
  let tick = 0
  const nextStamp = () => new Date(Date.UTC(2026, 11, 15, 10, 0, tick++)).toISOString()
  if (initial !== undefined) rows.set(TENANT, { value: initial, updatedAt: nextStamp() })
  const cached = new Map<string, StoredRow>()
  const getRecord = jest.fn(async (_module: string, _name: string, scope?: { tenantId?: string | null }) => {
    const row = cached.get(scope?.tenantId ?? '') ?? rows.get(scope?.tenantId ?? '')
    return row ? { value: row.value, source: 'tenant', updatedAt: row.updatedAt } : null
  })
  const invalidate = jest.fn(async (_module: string, _name?: string, scope?: { tenantId?: string | null }) => {
    cached.delete(scope?.tenantId ?? '')
  })
  const setValue = jest.fn(
    async (_module: string, _name: string, value: unknown, scope?: { tenantId?: string | null }) => {
      const row = { value: value ?? null, updatedAt: nextStamp() }
      rows.set(scope?.tenantId ?? '', row)
      return { value: row.value, source: 'tenant', updatedAt: row.updatedAt }
    },
  )
  const getScopedRecordFresh = jest.fn(async (_module: string, _name: string, scope: { tenantId: string }) =>
    rows.get(scope.tenantId) ?? null,
  )
  const mutateScopedRecord = jest.fn(async (
    moduleId: string,
    name: string,
    scope: { tenantId: string },
    mutate: (row: StoredRow | null) => Promise<{ action: 'write'; value: unknown }>,
  ) => {
    const before = await getScopedRecordFresh(moduleId, name, scope)
    const decision = await mutate(before)
    const after = await setValue(moduleId, name, decision.value, scope)
    await invalidate(moduleId, name, scope)
    return { before, after }
  })
  return { rows, cached, getRecord, setValue, invalidate, getScopedRecordFresh, mutateScopedRecord }
}

function makeContainer(options: {
  store?: ReturnType<typeof makeConfigStore>
  features?: string[]
  isSuperAdmin?: boolean
  grantedOrganizationIds?: string[]
  execute?: jest.Mock
}) {
  const store = options.store ?? makeConfigStore()
  const loadAcl = jest.fn(async () => ({ isSuperAdmin: false, features: options.features ?? [], organizations: null }))
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features: options.features ?? ['*'],
    isSuperAdmin: options.isSuperAdmin,
    organizationIds: options.grantedOrganizationIds ?? null,
  })
  const execute = options.execute ?? jest.fn()
  const container = {
    resolve: (token: string) => {
      if (token === 'moduleConfigService') {
        return store
      }
      if (token === 'rbacService') return { loadAcl, resolveFeatureOrganizationAccess }
      if (token === 'em') {
        return {
          find: async () => [{ id: ORG, parentId: null, isActive: true }],
          getConnection: () => fakeOrganizationsConnection([ORG, ORG_B]),
        }
      }
      if (token === 'commandBus') return { execute }
      throw new Error(`Unexpected DI token in test: ${token}`)
    },
  }
  return { container, store, loadAcl, execute }
}

function authOf(overrides: Record<string, unknown> = {}) {
  return { sub: USER, tenantId: TENANT, orgId: ORG, ...overrides }
}

function commandCtx(
  container: ReturnType<typeof makeContainer>['container'],
  overrides: Partial<CommandRuntimeContext> = {},
): CommandRuntimeContext {
  return {
    container: container as never,
    auth: authOf() as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    ...overrides,
  }
}

function putRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/agent_orchestrator/auto-approval/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function runUpdate(
  container: ReturnType<typeof makeContainer>['container'],
  policy: typeof PERMISSIVE | typeof STRICT,
  ctxOverrides: Partial<CommandRuntimeContext> = {},
) {
  const input = { tenantId: TENANT, policy }
  const ctx = commandCtx(container, ctxOverrides)
  const prepared = await updateAutoApprovalPolicyCommand.prepare!(input, ctx)
  const result = await updateAutoApprovalPolicyCommand.execute(input, ctx)
  const log = await updateAutoApprovalPolicyCommand.buildLog!({
    input,
    result,
    ctx,
    snapshots: { before: prepared?.before },
  })
  const logEntry: CommandUndoLogEntry = {
    commandId: UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID,
    commandPayload: log?.payload ?? null,
    snapshotBefore: log?.snapshotBefore ?? null,
    snapshotAfter: log?.snapshotAfter ?? null,
    tenantId: TENANT,
  }
  return { input, ctx, result, log, logEntry }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('GET /auto-approval/settings', () => {
  test('returns the inherited default without a version', async () => {
    const { container } = makeContainer({})
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const body = await (await GET(new Request('http://localhost/x'))).json()

    expect(body).toEqual({
      policy: DEFAULT_TENANT_AUTO_APPROVAL_POLICY,
      source: 'default',
      riskTiers: [...ACTION_RISK_TIERS],
      updatedAt: null,
      canWrite: true,
    })
  })

  test('reports canWrite false to an admin limited to some organizations of the tenant', async () => {
    const { container } = makeContainer({ features: MANAGE, grantedOrganizationIds: [ORG] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await GET(new Request('http://localhost/x'))

    expect(response.status).toBe(200)
    expect((await response.json()).canWrite).toBe(false)
  })

  test('returns the tenant row and its version', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const body = await (await GET(new Request('http://localhost/x'))).json()

    expect(body).toMatchObject({ policy: STRICT, source: 'tenant', updatedAt: store.rows.get(TENANT)?.updatedAt })
  })

  test('an undone (cleared) row reads as the default but keeps its version', async () => {
    const store = makeConfigStore(null)
    const { container } = makeContainer({ store })

    const read = await readTenantAutoApprovalPolicy(container as never, TENANT)

    expect(read).toEqual({
      policy: DEFAULT_TENANT_AUTO_APPROVAL_POLICY,
      source: 'default',
      updatedAt: store.rows.get(TENANT)?.updatedAt,
    })
  })

  test('rejects an anonymous caller', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    expect((await GET(new Request('http://localhost/x'))).status).toBe(401)
  })
})

describe('PUT /auto-approval/settings', () => {
  test('declares the write feature in metadata and documents the conflict', () => {
    expect(metadata.GET.requireFeatures).toEqual(['agent_orchestrator.agents.view'])
    expect(metadata.PUT.requireFeatures).toEqual(MANAGE)
    expect(openApi.methods?.PUT?.errors?.map((error) => error.status)).toContain(409)
  })

  test('403 without agents.manage, before reading the body', async () => {
    const { container, execute } = makeContainer({ features: ['agent_orchestrator.agents.view'] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest(PERMISSIVE))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('403 for an admin holding agents.manage in only some organizations of the tenant', async () => {
    const { container, execute } = makeContainer({ features: MANAGE, grantedOrganizationIds: [ORG] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest(PERMISSIVE))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('saves for an admin holding agents.manage in every organization, or a super admin', async () => {
    for (const grant of [
      { features: MANAGE, grantedOrganizationIds: [ORG, ORG_B] },
      { features: [], isSuperAdmin: true },
    ]) {
      const execute = jest.fn(async () => ({ result: { policy: PERMISSIVE, source: 'tenant', updatedAt: null } }))
      const { container } = makeContainer({ ...grant, execute })
      createRequestContainer.mockResolvedValue(container)
      getAuthFromRequest.mockResolvedValue(authOf())

      expect((await PUT(putRequest(PERMISSIVE))).status).toBe(200)
      expect(execute).toHaveBeenCalledTimes(1)
    }
  })

  test('400 on a partial, invalid or malformed body', async () => {
    const { container, execute } = makeContainer({ features: MANAGE })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ enabled: true }))).status).toBe(400)
    expect((await PUT(putRequest({ enabled: true, maxAutoApproveRisk: 'any' }))).status).toBe(400)
    expect((await PUT(putRequest('{not json'))).status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  test('400 without a tenant scope', async () => {
    getAuthFromRequest.mockResolvedValue(authOf({ tenantId: null }))
    expect((await PUT(putRequest(PERMISSIVE))).status).toBe(400)
  })

  test('saves through the update command with the request for the lock check', async () => {
    const execute = jest.fn(async () => ({
      result: { policy: PERMISSIVE, source: 'tenant', updatedAt: '2026-12-15T10:00:00.000Z' },
      logEntry: null,
    }))
    const { container, store } = makeContainer({ features: ['agent_orchestrator.*'], execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())
    const request = putRequest(PERMISSIVE)

    const response = await PUT(request)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledWith(
      UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID,
      expect.objectContaining({
        input: { tenantId: TENANT, policy: PERMISSIVE },
        ctx: expect.objectContaining({ request, selectedOrganizationId: ORG }),
      }),
    )
    expect(store.setValue).not.toHaveBeenCalled()
    expect(body).toEqual({
      policy: PERMISSIVE,
      source: 'tenant',
      updatedAt: '2026-12-15T10:00:00.000Z',
      riskTiers: [...ACTION_RISK_TIERS],
    })
  })

  test('answers a stale save with 409 and writes nothing', async () => {
    const store = makeConfigStore(STRICT)
    const execute = jest.fn(async (_id: string, options: { input: unknown; ctx: CommandRuntimeContext }) => ({
      result: await updateAutoApprovalPolicyCommand.execute(
        options.input as Parameters<typeof updateAutoApprovalPolicyCommand.execute>[0],
        options.ctx,
      ),
      logEntry: null,
    }))
    const { container } = makeContainer({ store, features: MANAGE, execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest(PERMISSIVE, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' }))
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toMatchObject({ code: 'optimistic_lock_conflict', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })
    expect(store.setValue).not.toHaveBeenCalled()
    expect(store.rows.get(TENANT)?.value).toEqual(STRICT)
  })
})

describe('agent_orchestrator.autoApprovalPolicy.update', () => {
  test('writes the tenant row and logs before/after', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store })

    const { result, log } = await runUpdate(container, PERMISSIVE)

    expect(store.setValue).toHaveBeenCalledWith(AUTO_APPROVAL_CONFIG_MODULE, AUTO_APPROVAL_CONFIG_NAME, PERMISSIVE, {
      tenantId: TENANT,
    })
    expect(result).toEqual({ policy: PERMISSIVE, source: 'tenant', updatedAt: store.rows.get(TENANT)?.updatedAt })
    expect(log).toMatchObject({
      actionLabel: 'Update auto-approval policy',
      resourceKind: 'agent_orchestrator.auto_approval_policy',
      resourceId: TENANT,
      tenantId: TENANT,
      organizationId: ORG,
      snapshotBefore: STRICT,
      snapshotAfter: PERMISSIVE,
    })
  })

  test('undo refuses a later save of the same policy with a newer version', async () => {
    const { container, store } = makeContainer({ store: makeConfigStore(STRICT) })
    const { ctx, input, logEntry } = await runUpdate(container, PERMISSIVE)
    await runUpdate(container, PERMISSIVE)

    await expect(updateAutoApprovalPolicyCommand.undo!({ input, ctx, logEntry })).rejects.toMatchObject({
      status: 409,
      body: { code: 'optimistic_lock_conflict' },
    })
    expect(store.rows.get(TENANT)?.value).toEqual(PERMISSIVE)
  })

  test('undo restores the previous value', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store })
    const { ctx, input, logEntry } = await runUpdate(container, PERMISSIVE)

    await updateAutoApprovalPolicyCommand.undo!({ input, ctx, logEntry })

    expect(store.rows.get(TENANT)?.value).toEqual(STRICT)
  })

  test('undo of the first save clears the tenant row back to the default', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store })
    const { ctx, input, logEntry } = await runUpdate(container, PERMISSIVE)

    await updateAutoApprovalPolicyCommand.undo!({ input, ctx, logEntry })

    expect(store.rows.get(TENANT)?.value).toBeNull()
    expect((await readTenantAutoApprovalPolicy(container as never, TENANT)).policy).toEqual(
      DEFAULT_TENANT_AUTO_APPROVAL_POLICY,
    )
  })

  test('a stale lock version is rejected with the 409 conflict body', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' })

    const failure = await runUpdate(container, PERMISSIVE, { request }).catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.setValue).not.toHaveBeenCalled()
  })

  test('a stale cached version does not pass the lock', async () => {
    const store = makeConfigStore(PERMISSIVE)
    const staleStamp = '2026-12-15T09:00:00.000Z'
    store.cached.set(TENANT, { value: STRICT, updatedAt: staleStamp })
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: staleStamp })

    const failure = await runUpdate(container, STRICT, { request }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.getScopedRecordFresh).toHaveBeenCalledWith(AUTO_APPROVAL_CONFIG_MODULE, AUTO_APPROVAL_CONFIG_NAME, {
      tenantId: TENANT,
    })
    expect(store.setValue).not.toHaveBeenCalled()
  })

  test('the not-yet-saved version saves the first tenant policy', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION })

    await runUpdate(container, PERMISSIVE, { request })

    expect(store.rows.get(TENANT)?.value).toEqual(PERMISSIVE)
  })

  test('the not-yet-saved version conflicts once another admin saved first', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION })

    const failure = await runUpdate(container, PERMISSIVE, { request }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.setValue).not.toHaveBeenCalled()
  })

  test('a matching lock version saves', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: store.rows.get(TENANT)?.updatedAt ?? '' })

    await runUpdate(container, PERMISSIVE, { request })

    expect(store.rows.get(TENANT)?.value).toEqual(PERMISSIVE)
  })

  test('the command refuses an admin limited to some organizations of the tenant', async () => {
    const store = makeConfigStore(STRICT)
    const { container } = makeContainer({ store, features: MANAGE, grantedOrganizationIds: [ORG] })

    await expect(
      updateAutoApprovalPolicyCommand.execute({ tenantId: TENANT, policy: PERMISSIVE }, commandCtx(container)),
    ).rejects.toMatchObject({ status: 403 })
    expect(store.rows.get(TENANT)?.value).toEqual(STRICT)
  })

  test('refuses to write another tenant', async () => {
    const { container } = makeContainer({})
    const ctx = commandCtx(container, { auth: authOf({ tenantId: OTHER_TENANT }) as CommandRuntimeContext['auth'] })

    await expect(
      updateAutoApprovalPolicyCommand.execute({ tenantId: TENANT, policy: PERMISSIVE }, ctx),
    ).rejects.toMatchObject({ status: 403 })
  })

  test('replay requires agents.manage', async () => {
    const store = makeConfigStore(STRICT)
    const denied = makeContainer({ store, features: ['agent_orchestrator.agents.view'] })
    const { input, logEntry } = await runUpdate(makeContainer({ store }).container, PERMISSIVE)

    await expect(
      updateAutoApprovalPolicyCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(denied.container),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const granted = makeContainer({ store, features: MANAGE })
    await expect(
      updateAutoApprovalPolicyCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(granted.container),
        logEntry,
      }),
    ).resolves.toBeUndefined()
    await expect(
      updateAutoApprovalPolicyCommand.replayAuthorization!.canReplay!({
        operation: 'undo',
        ctx: commandCtx(granted.container),
        logEntry,
        em: null,
      }),
    ).resolves.toBe(true)

    const partialOrg = makeContainer({ store, features: MANAGE, grantedOrganizationIds: [ORG] })
    await expect(
      updateAutoApprovalPolicyCommand.replayAuthorization!.canReplay!({
        operation: 'undo',
        ctx: commandCtx(partialOrg.container),
        logEntry,
        em: null,
      }),
    ).resolves.toBe(false)
    await expect(
      updateAutoApprovalPolicyCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(partialOrg.container),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
