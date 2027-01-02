/**
 * @jest-environment node
 *
 * A workflow without an execution grant runs with the rights of whoever starts
 * it, so only its author may change what it runs. A shipped workflow has no
 * author, so changing what it runs needs the privileged grant feature. That
 * feature is also enough to make an already stored or shipped workflow run.
 *
 * Every route that writes a workflow definition has to hold that rule. The table
 * below lists them all, and the first test fails when a write route is missing.
 */

import fs from 'node:fs'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { WorkflowDefinition } from '../../../data/entities'
import { workflowDefinitionDataSchema } from '../../../data/validators'
import { clearCodeWorkflowRegistry, registerCodeWorkflows } from '../../../lib/code-registry'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: mockCaller, tenantId: mockTenantId, orgId: mockOrganizationId }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: mockOrganizationId }),
}))

const mockProvisionPrincipal = jest.fn(async () => ({ userId: 'principal-user', roleId: 'principal-role' }))
jest.mock('@open-mercato/core/modules/auth/lib/executionPrincipal', () => ({
  ...jest.requireActual('@open-mercato/core/modules/auth/lib/executionPrincipal'),
  provisionExecutionPrincipal: () => mockProvisionPrincipal(),
}))

type RouteHandler = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => Promise<Response>
type Row = Record<string, unknown>

const mockTenantId = '11111111-1111-4111-8111-111111111111'
const mockOrganizationId = '22222222-2222-4222-8222-222222222222'
const DEFINITION_ID = '33333333-3333-4333-8333-333333333333'
const AUTHOR = '44444444-4444-4444-8444-444444444441'
const EDITOR = '44444444-4444-4444-8444-444444444442'
const ADMIN = '44444444-4444-4444-8444-444444444443'
const SHIPPED_ID = 'sales.order-approval'
const SHIPPED_DISABLED_ID = 'sales.order-archive'
const SHIPPED_TRIGGERED_ID = 'sales.order-import'
const GRANTED_FEATURE = 'sales.orders.manage'

const DEFINITION_FEATURES = ['view', 'create', 'edit', 'delete', 'publish', 'test_run']
  .map((action) => `workflows.definitions.${action}`)
const FEATURES: Record<string, string[]> = {
  [AUTHOR]: DEFINITION_FEATURES,
  [EDITOR]: DEFINITION_FEATURES,
  [ADMIN]: [...DEFINITION_FEATURES, 'workflows.definitions.grant_features', GRANTED_FEATURE],
}

const shippedDefinition = {
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' as const },
    { stepId: 'end', stepName: 'End', stepType: 'END' as const },
  ],
  transitions: [{ transitionId: 't1', fromStepId: 'start', toStepId: 'end', trigger: 'auto' as const }],
}
const triggeredDefinition = {
  ...shippedDefinition,
  triggers: [{ triggerId: 'on-create', name: 'On create', eventPattern: 'sales.order.created', enabled: true, priority: 0 }],
}
const rearrangedDefinition = {
  ...shippedDefinition,
  steps: [{ ...shippedDefinition.steps[0], _editorPosition: { x: 40, y: 80 } }, shippedDefinition.steps[1]],
}
const changedDefinition = {
  ...shippedDefinition,
  transitions: [{
    ...shippedDefinition.transitions[0],
    activities: [{
      activityId: 'notify',
      activityName: 'Notify',
      activityType: 'EMIT_EVENT' as const,
      config: { eventName: 'sales.order.updated', payload: {} },
    }],
  }],
}

let mockCaller = EDITOR
let rows: Row[] = []
let onLockedRead: (() => void) | null = null

const emitEvent = jest.fn(async (_event: string, _payload: unknown, _options?: unknown) => undefined)
const logAction = jest.fn(async (_entry: Row) => null)
const flush = jest.fn(async () => undefined)

const matches = (where: Row) => (row: Row) =>
  Object.entries(where).every(([key, value]) => (row[key] ?? null) === value)

const em = {
  fork: (): unknown => em,
  transactional: async (write: (transaction: unknown) => Promise<unknown>): Promise<unknown> => write(em),
  findOne: async (entity: unknown, where: Row, options?: { lockMode?: unknown; orderBy?: unknown }) => {
    if (entity !== WorkflowDefinition) return null
    if (options?.lockMode) onLockedRead?.()
    return rows
      .filter(matches(where))
      .sort((left, right) => Number(right.version) - Number(left.version))[0] ?? null
  },
  find: async (entity: unknown, where: Row) => entity === WorkflowDefinition ? rows.filter(matches(where)) : [],
  count: async () => 0,
  create: (_entity: unknown, data: Row) => ({ id: `created-${rows.length}`, deletedAt: null, ...data }),
  persist: (row: Row): { flush: typeof flush } => {
    if (!rows.includes(row)) rows.push(row)
    return em
  },
  flush,
  getConnection: () => ({ execute: async () => [] }),
}

const services: Record<string, unknown> = {
  em,
  commandBus: new CommandBus(),
  actionLogService: { log: logAction },
  eventBus: { emitEvent },
  dataEngine: { markOrmEntityChange: () => undefined, flushOrmEntityChanges: async () => undefined },
  rbacService: {
    userHasAllFeatures: async (userId: string, required: string[]) =>
      required.every((feature) => FEATURES[userId]?.includes(feature)),
    getGrantedFeatures: async (userId: string) => FEATURES[userId] ?? [],
  },
}

const mockContainer = {
  hasRegistration: (name: string) => name in services,
  resolve: (name: string) => services[name] ?? null,
}

function storedRow(overrides: Row = {}): Row {
  return {
    id: DEFINITION_ID,
    workflowId: 'sales.custom-approval',
    codeWorkflowId: null,
    workflowName: 'Custom approval',
    description: null,
    version: 1,
    definition: shippedDefinition,
    metadata: null,
    enabled: true,
    kind: 'workflow',
    lifecycle: 'published',
    grantedFeatures: null,
    tenantId: mockTenantId,
    organizationId: mockOrganizationId,
    createdBy: AUTHOR,
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

const shippedOverride = (overrides: Row = {}) => storedRow({
  workflowId: SHIPPED_ID,
  codeWorkflowId: SHIPPED_ID,
  ...overrides,
})

const ROUTES_DIR = path.resolve(__dirname, '..')
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']

function listRouteFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listRouteFiles(entryPath)
    return entry.name === 'route.ts' ? [path.relative(ROUTES_DIR, entryPath).split(path.sep).join('/')] : []
  })
}

function loadRoute(file: string): Record<string, unknown> {
  return jest.requireActual<Record<string, unknown>>(path.join(ROUTES_DIR, file))
}

function call(route: string, options: { caller: string; id?: string; body?: unknown }): Promise<Response> {
  const [method, file] = route.split(' ')
  mockCaller = options.caller
  const handler = loadRoute(file)[method] as RouteHandler
  return handler(
    new NextRequest(`http://localhost/api/workflows/definitions/${options.id ?? ''}`, {
      method,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    { params: Promise.resolve({ id: options.id ?? '' }) },
  )
}

const CREATE = 'POST route.ts'
const UPDATE = 'PUT [id]/route.ts'
const REMOVE = 'DELETE [id]/route.ts'
const PUBLISH = 'POST [id]/publish/route.ts'
const CUSTOMIZE = 'POST [id]/customize/route.ts'
const RESET = 'POST [id]/reset-to-code/route.ts'

const createBody = (workflowId: string) => ({
  workflowId,
  workflowName: 'Order approval',
  definition: changedDefinition,
})

type WriterCase = { seed: Row[]; id?: string; body?: unknown; code: string; allowed: string }

const WRITERS: Record<string, WriterCase> = {
  [CREATE]: {
    seed: [],
    body: createBody(SHIPPED_ID),
    code: 'WORKFLOW_GRANT_FEATURE_REQUIRED',
    allowed: ADMIN,
  },
  [UPDATE]: {
    seed: [storedRow()],
    id: DEFINITION_ID,
    body: { definition: changedDefinition },
    code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED',
    allowed: AUTHOR,
  },
  [PUBLISH]: {
    seed: [storedRow()],
    id: DEFINITION_ID,
    code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED',
    allowed: AUTHOR,
  },
  [CUSTOMIZE]: {
    seed: [shippedOverride({ definition: changedDefinition })],
    id: `code:${SHIPPED_ID}`,
    code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED',
    allowed: AUTHOR,
  },
  [RESET]: {
    seed: [shippedOverride({ definition: changedDefinition })],
    id: DEFINITION_ID,
    code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED',
    allowed: AUTHOR,
  },
}

const WRITES_NOTHING_THAT_RUNS: Record<string, string> = {
  [REMOVE]: 'removes a workflow, which has its own permission; what it may uncover is tested below',
  'PUT [id]/draft/route.ts': 'stores the caller’s own editor autosave, which nothing runs',
  'DELETE [id]/draft/route.ts': 'removes the caller’s own editor autosave',
  'POST [id]/test-step/route.ts': 'simulates one step and stores nothing',
  'POST generate/route.ts': 'returns a proposed draft and stores nothing',
}

beforeEach(() => {
  rows = []
  onLockedRead = null
  jest.clearAllMocks()
  clearCodeWorkflowRegistry()
  registerCodeWorkflows([SHIPPED_ID, SHIPPED_DISABLED_ID, SHIPPED_TRIGGERED_ID].map((workflowId) => ({
    workflowId,
    workflowName: 'Order approval',
    description: null,
    version: 1,
    enabled: workflowId !== SHIPPED_DISABLED_ID,
    metadata: null,
    moduleId: 'sales',
    definition: workflowId === SHIPPED_TRIGGERED_ID ? triggeredDefinition : shippedDefinition,
  })))
})

afterAll(() => clearCodeWorkflowRegistry())

describe('every route that writes a workflow definition', () => {
  it('is listed in this table', () => {
    const exported = listRouteFiles(ROUTES_DIR).flatMap((file) => {
      const route = loadRoute(file)
      return WRITE_METHODS.filter((method) => typeof route[method] === 'function').map((method) => `${method} ${file}`)
    })

    expect(exported.sort()).toEqual([...Object.keys(WRITERS), ...Object.keys(WRITES_NOTHING_THAT_RUNS)].sort())
  })

  it.each(Object.entries(WRITERS))('%s refuses somebody who is not the author', async (route, writer) => {
    rows = writer.seed.map((row) => ({ ...row }))

    const response = await call(route, { caller: EDITOR, id: writer.id, body: writer.body })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: writer.code })
    expect(rows).toEqual(writer.seed)
    expect(flush).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it.each(Object.entries(WRITERS))('%s still works for the one who may change it', async (route, writer) => {
    rows = writer.seed.map((row) => ({ ...row }))

    const response = await call(route, { caller: writer.allowed, id: writer.id, body: writer.body })

    expect(response.status).toBe(route === CREATE ? 201 : 200)
    expect(flush).toHaveBeenCalled()
  })
})

describe('publishing', () => {
  const publish = (caller: string) => call(PUBLISH, { caller, id: DEFINITION_ID })

  it('records one action and one event for the new version', async () => {
    rows = [storedRow()]

    const response = await publish(AUTHOR)

    expect(response.status).toBe(200)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ version: 2, lifecycle: 'published', createdBy: AUTHOR, updatedBy: AUTHOR })
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'workflows.definitions.publish',
      resourceKind: 'workflows.definition',
      resourceId: rows[1].id,
      relatedResourceId: DEFINITION_ID,
      tenantId: mockTenantId,
      organizationId: mockOrganizationId,
    }))
    expect(emitEvent.mock.calls.map(([event]) => event)).toEqual(['workflows.definition.published'])
  })

  it('re-authorizes an unchanged grant against the publisher', async () => {
    rows = [storedRow({ grantedFeatures: [GRANTED_FEATURE] })]

    const refused = await publish(EDITOR)
    expect(refused.status).toBe(403)
    await expect(refused.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(rows).toHaveLength(1)

    expect((await publish(ADMIN)).status).toBe(200)
    expect(rows[1]).toMatchObject({ createdBy: AUTHOR, updatedBy: ADMIN, grantedFeatures: [GRANTED_FEATURE] })
    expect(mockProvisionPrincipal).toHaveBeenCalledTimes(1)
  })

  it('needs the grant feature when the workflow has no author', async () => {
    rows = [storedRow({ createdBy: null })]

    const refused = await publish(EDITOR)
    expect(refused.status).toBe(403)
    await expect(refused.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

    expect((await publish(ADMIN)).status).toBe(200)
    expect(rows[1]).toMatchObject({ createdBy: ADMIN })
  })

  it('applies the rule to the locked row', async () => {
    rows = [storedRow({ createdBy: EDITOR })]
    onLockedRead = () => { rows[0].createdBy = AUTHOR }

    const response = await publish(EDITOR)

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
    expect(rows).toHaveLength(1)
  })

  it.each([
    ['changed', { updatedAt: new Date('2026-06-02T10:00:00.000Z') }],
    ['deleted', { deletedAt: new Date('2026-06-02T10:00:00.000Z') }],
  ])('refuses a source that was %s after it was checked', async (_state, change) => {
    rows = [storedRow()]
    onLockedRead = () => { Object.assign(rows[0], change) }

    const response = await publish(AUTHOR)

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'Workflow definition changed' })
    expect(rows).toHaveLength(1)
    expect(logAction).not.toHaveBeenCalled()
  })
})

describe('overriding a shipped workflow', () => {
  const put = (caller: string, body: unknown, workflowId = SHIPPED_ID) =>
    call(UPDATE, { caller, id: `code:${workflowId}`, body })

  it('refuses an editor who would change what it runs', async () => {
    const response = await put(EDITOR, { definition: changedDefinition })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(rows).toHaveLength(0)
  })

  it('refuses an editor who would enable a workflow that ships disabled', async () => {
    const response = await put(EDITOR, { enabled: true }, SHIPPED_DISABLED_ID)

    expect(response.status).toBe(403)
    expect(rows).toHaveLength(0)
  })

  it('makes a privileged user the author', async () => {
    expect((await put(ADMIN, { definition: changedDefinition })).status).toBe(200)
    expect(rows[0]).toMatchObject({ createdBy: ADMIN, updatedBy: ADMIN, codeWorkflowId: SHIPPED_ID })
  })

  it.each([
    ['rearranging it', () => put(EDITOR, { definition: rearrangedDefinition })],
    ['customizing', () => call(CUSTOMIZE, { caller: EDITOR, id: `code:${SHIPPED_ID}` })],
  ])('does not make an editor the author by %s', async (_action, override) => {
    expect((await override()).status).toBe(200)
    expect(rows[0]).toMatchObject({ createdBy: null, updatedBy: EDITOR })

    const edit = await put(EDITOR, { definition: changedDefinition })
    expect(edit.status).toBe(403)
    await expect(edit.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })

    rows[0].id = DEFINITION_ID
    expect((await call(UPDATE, { caller: EDITOR, id: DEFINITION_ID, body: { definition: changedDefinition } })).status)
      .toBe(403)
  })

  it('lets an editor drop an override that runs the shipped workflow', async () => {
    rows = [shippedOverride({ createdBy: null, definition: rearrangedDefinition })]

    expect((await call(RESET, { caller: EDITOR, id: DEFINITION_ID })).status).toBe(200)
    expect(rows[0].deletedAt).toBeInstanceOf(Date)
  })

  it('refuses an editor who would drop an override without an author that runs something else', async () => {
    rows = [shippedOverride({ createdBy: null, definition: changedDefinition })]

    expect((await call(RESET, { caller: EDITOR, id: DEFINITION_ID })).status).toBe(403)
    expect(rows[0].deletedAt).toBeNull()
  })

  it('lets an editor customize a shipped workflow again after a reset, without the former author or grant', async () => {
    const removed = { createdBy: ADMIN, definition: changedDefinition, grantedFeatures: [GRANTED_FEATURE], deletedAt: new Date() }
    rows = [shippedOverride(removed)]

    expect((await put(EDITOR, { definition: changedDefinition })).status).toBe(403)
    expect(rows[0]).toMatchObject(removed)

    expect((await call(CUSTOMIZE, { caller: EDITOR, id: `code:${SHIPPED_ID}` })).status).toBe(200)
    expect(rows[0]).toMatchObject({
      createdBy: null, grantedFeatures: null, deletedAt: null, definition: shippedDefinition,
    })
    expect((await put(EDITOR, { definition: changedDefinition })).status).toBe(403)
  })

  it.each([
    [CUSTOMIZE, `code:${SHIPPED_ID}`, 'workflows.definitions.update', 'workflows.definition.customized'],
    [RESET, DEFINITION_ID, 'workflows.definitions.reset_to_code', 'workflows.definition.reset_to_code'],
  ])('%s records one action and one event', async (route, id, commandId, event) => {
    rows = [shippedOverride()]

    expect((await call(route, { caller: AUTHOR, id })).status).toBe(200)
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({
      commandId,
      resourceKind: 'workflows.definition',
      resourceId: DEFINITION_ID,
      tenantId: mockTenantId,
      organizationId: mockOrganizationId,
    }))
    expect(emitEvent.mock.calls.map(([name]) => name)).toEqual([event])
  })
})

describe('making a stored or shipped workflow run without changing it', () => {
  it.each([
    ['publishing a colleague’s workflow', PUBLISH, DEFINITION_ID, storedRow()],
    ['resetting to the shipped workflow', RESET, DEFINITION_ID, shippedOverride({ definition: changedDefinition })],
  ])('lets a holder of the grant feature do it by %s', async (_action, route, id, row) => {
    rows = [{ ...row }]

    expect((await call(route, { caller: ADMIN, id })).status).toBe(200)
  })

  it('still refuses a holder of the grant feature who would change a colleague’s steps without a grant', async () => {
    rows = [storedRow()]

    const response = await call(UPDATE, { caller: ADMIN, id: DEFINITION_ID, body: { definition: changedDefinition } })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
  })

  const disable = (caller: string) => call(UPDATE, { caller, id: DEFINITION_ID, body: { enabled: false } })
  const remove = (caller: string) => call(REMOVE, { caller, id: DEFINITION_ID })
  const reset = (caller: string) => call(RESET, { caller, id: DEFINITION_ID })
  const disableByCodeId = (caller: string) => call(UPDATE, {
    caller, id: `code:${SHIPPED_ID}`, body: { definition: normalizedChange, enabled: false },
  })
  const normalizedChange = workflowDefinitionDataSchema.parse(changedDefinition)
  const silencing = () => shippedOverride({
    workflowId: SHIPPED_TRIGGERED_ID, codeWorkflowId: SHIPPED_TRIGGERED_ID, definition: triggeredDefinition, enabled: false,
  })
  const latest = (overrides: Row = {}) => storedRow({ version: 2, ...overrides })
  const older = (overrides: Row = {}) => storedRow({ id: 'older-version', version: 1, ...overrides })

  it.each([
    ['disabling the version in front of an older one', disable, () => [latest(), older()]],
    ['deleting the version in front of an older one', remove, () => [latest(), older()]],
    ['disabling an override of a shipped workflow', disable, () => [shippedOverride({ definition: changedDefinition })]],
    ['deleting an override of a shipped workflow', remove, () => [shippedOverride({ definition: changedDefinition })]],
    ['disabling an override by the id of the shipped workflow', disableByCodeId, () => [shippedOverride({ definition: normalizedChange })]],
    ['deleting a disabled override that silences shipped triggers', remove, () => [silencing()]],
    ['resetting an override that runs as shipped in front of an older version', reset, () => [
      shippedOverride({ version: 2 }),
      shippedOverride({ id: 'older-version', definition: changedDefinition }),
    ]],
  ])('needs the author or the grant feature for %s', async (_action, act, seed) => {
    rows = seed()
    const refused = await act(EDITOR)
    expect(refused.status).toBe(403)
    await expect(refused.json()).resolves.toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
    expect(rows).toEqual(seed())

    for (const caller of [AUTHOR, ADMIN]) {
      rows = seed()
      expect((await act(caller)).status).toBe(200)
    }
  })

  it('lets the author switch off or drop a workflow with a declared grant without the grant feature', async () => {
    for (const act of [disable, remove, reset]) {
      rows = [shippedOverride({ definition: changedDefinition, grantedFeatures: [GRANTED_FEATURE] })]
      expect((await act(AUTHOR)).status).toBe(200)
    }
  })

  it('judges an override by the version in use, not by a removed newer one', async () => {
    const seed = () => [
      shippedOverride({ version: 2, definition: changedDefinition }),
      shippedOverride({ id: 'removed-version', version: 3, createdBy: EDITOR, deletedAt: new Date('2026-06-03T10:00:00.000Z') }),
    ]
    rows = seed()
    const refused = await call(CUSTOMIZE, { caller: EDITOR, id: `code:${SHIPPED_ID}` })

    expect(refused.status).toBe(403)
    await expect(refused.json()).resolves.toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
    expect(rows).toEqual(seed())

    expect((await call(CUSTOMIZE, { caller: AUTHOR, id: `code:${SHIPPED_ID}` })).status).toBe(200)
    expect(rows[0]).toMatchObject({ version: 1, definition: shippedDefinition })
    expect(rows[1].deletedAt).not.toBeNull()
  })

  it.each([
    ['nothing is stored behind it', () => [latest()]],
    ['the older version is disabled', () => [latest(), older({ enabled: false })]],
    ['the older version is a draft', () => [latest(), older({ lifecycle: 'draft' })]],
    ['a newer version runs already', () => [older({ id: DEFINITION_ID }), latest({ id: 'newer-version' })]],
    ['the shipped workflow behind it is the same', () => [shippedOverride({ definition: rearrangedDefinition })]],
  ])('leaves disabling and deleting to the ordinary permission when %s', async (_state, seed) => {
    for (const act of [disable, remove]) {
      rows = seed()
      expect((await act(EDITOR)).status).toBe(200)
    }
  })
})

describe('creating and deleting', () => {
  it('lets a creator author a workflow whose id is not shipped', async () => {
    const response = await call(CREATE, { caller: EDITOR, body: createBody('sales.own-approval') })

    expect(response.status).toBe(201)
    expect(rows[0]).toMatchObject({ workflowId: 'sales.own-approval', createdBy: EDITOR })
  })

  it('lets somebody with the delete permission remove a colleague’s workflow, but not replace it', async () => {
    rows = [storedRow({ workflowId: 'sales.own-approval' })]
    const create = (caller: string) => call(CREATE, { caller, body: createBody('sales.own-approval') })

    expect((await call(REMOVE, { caller: EDITOR, id: DEFINITION_ID })).status).toBe(200)
    expect(rows[0].deletedAt).toBeInstanceOf(Date)

    const refused = await create(EDITOR)
    expect(refused.status).toBe(403)
    await expect(refused.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
    expect(rows).toHaveLength(1)

    expect((await create(AUTHOR)).status).toBe(201)
  })

  it('lets a holder of the grant feature reuse the id of a colleague’s removed workflow', async () => {
    rows = [storedRow({ workflowId: 'sales.own-approval', deletedAt: new Date() })]

    expect((await call(CREATE, { caller: ADMIN, body: createBody('sales.own-approval') })).status).toBe(201)
  })
})
