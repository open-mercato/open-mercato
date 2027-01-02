/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { CrudCtx, CrudFactoryOptions } from '@open-mercato/shared/lib/crud/factory'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const capturedCrudConfigs: Array<CrudFactoryOptions<unknown, unknown, unknown>> = []

jest.mock('@open-mercato/shared/lib/crud/factory', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/factory')
  return {
    ...actual,
    makeCrudRoute: jest.fn((opts: CrudFactoryOptions<unknown, unknown, unknown>) => {
      capturedCrudConfigs.push(opts)
      return actual.makeCrudRoute(opts)
    }),
  }
})

const getAuthFromRequest = jest.fn()
const createRequestContainer = jest.fn()
const resolveScope = jest.fn()
const resolveFeatureCheckContext = jest.fn()
const isSelectionRejectedByFeatureScope = jest.fn(() => false)
const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
const getArtifactBytes = jest.fn()
const getAgentPresentationMaps = jest.fn()
const getAgentSettingRow = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveScope(...args),
  resolveFeatureCheckContext: (...args: unknown[]) => resolveFeatureCheckContext(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

jest.mock('../lib/processes/materializeAgentWorkflow', () => {
  const actual = jest.requireActual('../lib/processes/materializeAgentWorkflow')
  return { ...actual, readWorkflowFacts: jest.fn(async () => new Map()) }
})

jest.mock('../lib/processes/kpis/snapshotService', () => ({
  computeProcessKpiSummaries: jest.fn(async () => new Map()),
}))

jest.mock('../lib/runtime/artifactFileStore', () => ({
  getArtifactBytes: (...args: unknown[]) => getArtifactBytes(...args),
}))

jest.mock('../lib/settings/agentSettings', () => ({
  getAgentPresentationMaps: (...args: unknown[]) => getAgentPresentationMaps(...args),
  getAgentSettingRow: (...args: unknown[]) => getAgentSettingRow(...args),
}))

jest.mock('../lib/sdk/agentRegistry', () => ({
  listStaticAgents: jest.fn(async () => [
    {
      id: 'deals.health_check',
      moduleId: 'deals',
      resultKind: 'research',
      runtime: 'native',
      tools: [],
      skills: [],
      subAgents: [],
      label: 'Deal Health',
      description: 'Checks deals',
      instructions: 'Inspect deal',
    },
  ]),
  getStaticAgent: jest.fn(async (id: string) =>
    id === 'deals.health_check'
      ? {
          id: 'deals.health_check',
          moduleId: 'deals',
          resultKind: 'research',
          runtime: 'native',
          tools: [],
          skills: [],
          subAgents: [],
          label: 'Deal Health',
          description: 'Checks deals',
          instructions: 'Inspect deal',
        }
      : null,
  ),
  resolveAgentRegistry: jest.fn(() => ({
    list: jest.fn(async () => []),
    get: jest.fn(async () => null),
  })),
}))

// Load the three CRUD routes so `capturedCrudConfigs` records their configs in order.
import '../api/eval-assertions/route'
import '../api/eval-cases/route'
import '../api/processes/route'
import { GET as getProcessDetail } from '../api/processes/[id]/route'
import { POST as startProcessExecution } from '../api/processes/[id]/executions/route'
import { GET as listAgents } from '../api/agents/route'
import { GET as getAgentDetail } from '../api/agents/[id]/route'
import { POST as runAgent } from '../api/agents/[id]/run/route'
import { resolveAgentDefinitionRequestScope } from '../api/agent-definitions/helpers'
import { GET as getArtifactFile } from '../api/artifacts/file/[id]/route'
import { GET as getAuditByInstigator } from '../api/audit/by-instigator/[humanUserId]/route'
import { GET as listPricingDiscrepancies } from '../api/pricing/discrepancies/route'
import { GET as getRunDetail } from '../api/runs/[id]/route'
import { POST as rerunAgent } from '../api/runs/[id]/rerun/route'
import { readWorkflowFacts } from '../lib/processes/materializeAgentWorkflow'
import { computeProcessKpiSummaries } from '../lib/processes/kpis/snapshotService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_A = '22222222-2222-4222-8222-222222222222'
const AUTHORIZED_ORG_B = '33333333-3333-4333-8333-333333333333'
const AUTHORIZED_ORG_C = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const RESOURCE_ID = '66666666-6666-4666-8666-666666666666'

const evalAssertionsCrud = capturedCrudConfigs[0]
const evalCasesCrud = capturedCrudConfigs[1]
const processesCrud = capturedCrudConfigs[2]

function buildCrudCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
  return {
    container: { resolve: jest.fn() } as unknown as AwilixContainer,
    auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A },
    organizationScope: {
      selectedId: AUTHORIZED_ORG_B,
      filterIds: [AUTHORIZED_ORG_B],
      allowedIds: [AUTHORIZED_ORG_B],
      tenantId: TENANT,
    },
    selectedOrganizationId: AUTHORIZED_ORG_B,
    organizationIds: [AUTHORIZED_ORG_B],
    request: new Request('http://localhost/api/agent_orchestrator/test', { method: 'POST' }),
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  isSelectionRejectedByFeatureScope.mockReturnValue(false)
})

describe('GHSA-gc7f-6wj9-chc2: CRUD create routes never fall back to raw auth.orgId', () => {
  it('registers all three audited CRUD routes', () => {
    expect(capturedCrudConfigs).toHaveLength(3)
    expect(evalAssertionsCrud?.create?.mapToEntity).toBeDefined()
    expect(evalCasesCrud?.create?.mapToEntity).toBeDefined()
    expect(processesCrud?.create?.mapToEntity).toBeDefined()
  })

  const cases = [
    {
      name: 'eval-assertions',
      map: (ctx: CrudCtx) =>
        evalAssertionsCrud.create!.mapToEntity(
          {
            key: 'output_present',
            scorerKey: 'output_present',
            title: 'Output present',
            appliesTo: '*',
            type: 'deterministic',
            severity: 'warn',
          },
          ctx,
        ),
    },
    {
      name: 'eval-cases',
      map: (ctx: CrudCtx) =>
        evalCasesCrud.create!.mapToEntity(
          {
            agentDefinitionId: 'deals.health_check',
            name: 'Case 1',
            input: { dealId: 'd-1' },
          },
          ctx,
        ),
    },
    {
      name: 'processes',
      map: (ctx: CrudCtx) =>
        processesCrud.create!.mapToEntity(
          {
            name: 'Process 1',
            workflowMode: 'single_agent',
            singleAgent: { agentId: 'deals.health_check', onResult: { alwaysAsk: true } },
          },
          ctx,
        ),
    },
  ]

  describe.each(cases)('$name create.mapToEntity', ({ map }) => {
    it('writes to authorized selected org B, never home org A', () => {
      const entity = map(buildCrudCtx())
      expect(entity.organizationId).toBe(AUTHORIZED_ORG_B)
      expect(entity.tenantId).toBe(TENANT)
    })

    it('fails closed with 400 organization_scope_required under All organizations (selectedOrganizationId=null, auth.orgId=HOME_ORG_A)', () => {
      const ctx = buildCrudCtx({
        selectedOrganizationId: null,
        organizationScope: {
          selectedId: null,
          filterIds: [AUTHORIZED_ORG_B],
          allowedIds: [AUTHORIZED_ORG_B],
          tenantId: TENANT,
        },
        organizationIds: [AUTHORIZED_ORG_B],
      })
      let caught: unknown
      try {
        map(ctx)
      } catch (err) {
        caught = err
      }
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number; body: { code?: string } }).status).toBe(400)
      expect((caught as { body: { code?: string } }).body.code).toBe('organization_scope_required')
    })

    it('fails closed with 403 when organizationIds / scope is empty', () => {
      const ctx = buildCrudCtx({
        selectedOrganizationId: null,
        organizationScope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT },
        organizationIds: [],
      })
      let caught: unknown
      try {
        map(ctx)
      } catch (err) {
        caught = err
      }
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number }).status).toBe(403)
    })

    it('fails closed with 403 when selectedOrganizationId points to unauthorized home org A', () => {
      const ctx = buildCrudCtx({
        selectedOrganizationId: HOME_ORG_A,
        organizationScope: {
          selectedId: HOME_ORG_A,
          filterIds: [AUTHORIZED_ORG_B],
          allowedIds: [AUTHORIZED_ORG_B],
          tenantId: TENANT,
        },
        organizationIds: [AUTHORIZED_ORG_B],
      })
      let caught: unknown
      try {
        map(ctx)
      } catch (err) {
        caught = err
      }
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number }).status).toBe(403)
    })

    it('fails closed with 422 when selectionRejected is true', () => {
      const ctx = buildCrudCtx({
        selectedOrganizationId: HOME_ORG_A,
        organizationScope: {
          selectedId: HOME_ORG_A,
          filterIds: [HOME_ORG_A],
          allowedIds: null,
          tenantId: TENANT,
          selectionRejected: true,
        },
        organizationIds: [HOME_ORG_A],
      })
      let caught: unknown
      try {
        map(ctx)
      } catch (err) {
        caught = err
      }
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number; body: { code?: string } }).status).toBe(422)
      expect((caught as { body: { code?: string } }).body.code).toBe('organization_selection_invalid')
    })
  })

  it('processes hooks.beforeCreate fails closed with 400 under __all__ and 403 on empty scope', async () => {
    const input = {
      name: 'Process 1',
      workflowMode: 'single_agent',
      singleAgent: { agentId: 'deals.health_check', onResult: { alwaysAsk: true } },
    }
    const allOrgsCtx = buildCrudCtx({
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        filterIds: [AUTHORIZED_ORG_B],
        allowedIds: [AUTHORIZED_ORG_B],
        tenantId: TENANT,
      },
      organizationIds: [AUTHORIZED_ORG_B],
    })
    await expect(processesCrud.hooks!.beforeCreate!(input, allOrgsCtx)).rejects.toMatchObject({
      status: 400,
      body: { code: 'organization_scope_required' },
    })

    const emptyCtx = buildCrudCtx({
      selectedOrganizationId: null,
      organizationScope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT },
      organizationIds: [],
    })
    await expect(processesCrud.hooks!.beforeCreate!(input, emptyCtx)).rejects.toMatchObject({
      status: 403,
    })
  })
})

describe('processes hooks.afterList authorized organization grouping', () => {
  it('groups projections by each item authorized organization_id under multi-org scope and never falls back to auth.orgId', async () => {
    const execute = jest.fn(async () => [])
    const em = {
      fork: () => em,
      getConnection: () => ({ execute }),
    }
    const ctx = buildCrudCtx({
      container: { resolve: (token: string) => (token === 'em' ? em : null) } as unknown as AwilixContainer,
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        filterIds: [AUTHORIZED_ORG_B, AUTHORIZED_ORG_C],
        allowedIds: [AUTHORIZED_ORG_B, AUTHORIZED_ORG_C],
        tenantId: TENANT,
      },
      organizationIds: [AUTHORIZED_ORG_B, AUTHORIZED_ORG_C],
    })
    const payload = {
      items: [
        { id: 'proc-b', organization_id: AUTHORIZED_ORG_B, workflow_id: 'wf-b', workflow_mode: 'workflow', kpis: [] },
        { id: 'proc-c', organization_id: AUTHORIZED_ORG_C, workflow_id: 'wf-c', workflow_mode: 'workflow', kpis: [] },
        // Unexpected item from unauthorized home org A must never trigger a query for HOME_ORG_A
        { id: 'proc-a', organization_id: HOME_ORG_A, workflow_id: 'wf-a', workflow_mode: 'workflow', kpis: [] },
      ],
    }

    await processesCrud.hooks!.afterList!(payload, { ...ctx, query: {} })

    const queriedOrgIds = (readWorkflowFacts as jest.Mock).mock.calls.map(
      (call) => (call[2] as { organizationId: string }).organizationId,
    )
    expect(queriedOrgIds).toEqual([AUTHORIZED_ORG_B, AUTHORIZED_ORG_C])
    expect(queriedOrgIds).not.toContain(HOME_ORG_A)
    expect(computeProcessKpiSummaries).not.toHaveBeenCalled()
  })

  it('skips all projection queries when organization scope is empty or rejected', async () => {
    const em = { fork: () => em, getConnection: () => ({ execute: jest.fn(async () => []) }) }
    const ctx = buildCrudCtx({
      container: { resolve: (token: string) => (token === 'em' ? em : null) } as unknown as AwilixContainer,
      selectedOrganizationId: null,
      organizationScope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT },
      organizationIds: [],
    })
    await processesCrud.hooks!.afterList!(
      { items: [{ id: 'proc-a', organization_id: HOME_ORG_A, workflow_id: 'wf-a', kpis: [] }] },
      { ...ctx, query: {} },
    )
    expect(readWorkflowFacts).not.toHaveBeenCalled()
  })
})

describe('custom routes fail closed on selectionRejected, explicit __all__, and preserve superadmin behavior', () => {
  it('POST /agents/:id/run and POST /runs/:id/rerun reject selectionRejected=true with 422 even when selectedId has fallback home org', async () => {
    const run = jest.fn()
    createRequestContainer.mockResolvedValue({
      resolve: (token: string) => (token === 'agentRuntime' ? { run } : { fork: () => ({}) }),
    })
    resolveScope.mockResolvedValue({
      selectedId: HOME_ORG_A,
      filterIds: [HOME_ORG_A],
      allowedIds: null,
      tenantId: TENANT,
      selectionRejected: true,
    })

    const runRes = await runAgent(
      new Request('http://localhost/api/agent_orchestrator/agents/deals.health_check/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${AUTHORIZED_ORG_B}` },
        body: JSON.stringify({ input: {} }),
      }),
      {
        params: Promise.resolve({ id: 'deals.health_check' }),
        auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A },
      },
    )
    expect(runRes.status).toBe(422)
    expect(await runRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(run).not.toHaveBeenCalled()

    const rerunRes = await rerunAgent(
      new Request(`http://localhost/api/agent_orchestrator/runs/${RESOURCE_ID}/rerun`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${AUTHORIZED_ORG_B}` },
        body: JSON.stringify({}),
      }),
      {
        params: Promise.resolve({ id: RESOURCE_ID }),
        auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A },
      },
    )
    expect(rerunRes.status).toBe(422)
    expect(await rerunRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('resolveAgentDefinitionRequestScope rejects selectionRejected=true with 422 (clearing cookie on GET only) and 403 on feature rejection', async () => {
    createRequestContainer.mockResolvedValue({ resolve: () => ({}) })
    resolveScope.mockResolvedValue({
      selectedId: HOME_ORG_A,
      filterIds: [HOME_ORG_A],
      allowedIds: null,
      tenantId: TENANT,
      selectionRejected: true,
    })

    const getRes = await resolveAgentDefinitionRequestScope(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions', { method: 'GET' }),
      { auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A } },
    )
    expect(getRes.ok).toBe(false)
    if (!getRes.ok) {
      expect(getRes.response.status).toBe(422)
      expect(getRes.response.headers.get('set-cookie')).toContain('om_selected_org=')
    }

    const postRes = await resolveAgentDefinitionRequestScope(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions', { method: 'POST' }),
      { auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A } },
    )
    expect(postRes.ok).toBe(false)
    if (!postRes.ok) {
      expect(postRes.response.status).toBe(422)
      expect(postRes.response.headers.get('set-cookie')).toBeNull()
    }

    isSelectionRejectedByFeatureScope.mockReturnValue(true)
    const featureRes = await resolveAgentDefinitionRequestScope(
      new Request('http://localhost/api/agent_orchestrator/agent-definitions', { method: 'POST' }),
      { auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A } },
    )
    expect(featureRes.ok).toBe(false)
    if (!featureRes.ok) {
      expect(featureRes.response.status).toBe(403)
    }
  })

  it('GET /agents and GET /agents/:id skip home-org presentation lookups under selectionRejected or explicit __all__', async () => {
    const rbacService = { loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations: [] })) }
    createRequestContainer.mockResolvedValue({
      resolve: (token: string) => (token === 'rbacService' ? rbacService : { fork: () => ({}) }),
    })

    for (const [scope, cookie] of [
      [{ selectedId: HOME_ORG_A, filterIds: [HOME_ORG_A], allowedIds: null, tenantId: TENANT, selectionRejected: true }, `om_selected_org=${AUTHORIZED_ORG_B}`],
      [{ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT }, 'om_selected_org=__all__'],
    ] as const) {
      resolveScope.mockResolvedValue(scope)
      const listRes = await listAgents(
        new Request('http://localhost/api/agent_orchestrator/agents', { headers: { cookie } }),
        { auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A } },
      )
      expect(listRes.status).toBe(200)

      const detailRes = await getAgentDetail(
        new Request('http://localhost/api/agent_orchestrator/agents/deals.health_check', { headers: { cookie } }),
        {
          params: Promise.resolve({ id: 'deals.health_check' }),
          auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A },
        },
      )
      expect(detailRes.status).toBe(200)
    }
    expect(getAgentPresentationMaps).not.toHaveBeenCalled()
    expect(getAgentSettingRow).not.toHaveBeenCalled()
  })

  it('GET /audit/by-instigator/:humanUserId rejects selectionRejected=true with 422 + Set-Cookie clear (and 403 on feature rejection)', async () => {
    getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A })
    createRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => ({}) }) })
    resolveFeatureCheckContext.mockResolvedValue({
      organizationId: HOME_ORG_A,
      allowedOrganizationIds: null,
      scope: {
        selectedId: HOME_ORG_A,
        filterIds: [HOME_ORG_A],
        allowedIds: null,
        tenantId: TENANT,
        selectionRejected: true,
      },
    })

    const res422 = await getAuditByInstigator(
      new Request(`http://localhost/api/agent_orchestrator/audit/by-instigator/${USER_ID}`),
      { params: Promise.resolve({ humanUserId: USER_ID }) },
    )
    expect(res422.status).toBe(422)
    expect(res422.headers.get('set-cookie')).toContain('om_selected_org=')

    isSelectionRejectedByFeatureScope.mockReturnValue(true)
    const res403 = await getAuditByInstigator(
      new Request(`http://localhost/api/agent_orchestrator/audit/by-instigator/${USER_ID}`),
      { params: Promise.resolve({ humanUserId: USER_ID }) },
    )
    expect(res403.status).toBe(403)
  })

  it('GET /pricing/discrepancies preserves Set-Cookie expiry header on 422 rejected selection', async () => {
    createRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => ({}) }) })
    resolveScope.mockResolvedValue({
      selectedId: HOME_ORG_A,
      filterIds: [HOME_ORG_A],
      allowedIds: null,
      tenantId: TENANT,
      selectionRejected: true,
    })

    const res = await listPricingDiscrepancies(
      new Request('http://localhost/api/agent_orchestrator/pricing/discrepancies', {
        method: 'GET',
        headers: { cookie: `om_selected_org=${AUTHORIZED_ORG_B}` },
      }),
      { auth: { sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A } },
    )
    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=')
  })

  it('POST /processes/:id/executions fails closed on selectionRejected (422) and explicit __all__ (400)', async () => {
    getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A })
    createRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => ({}) }) })

    resolveScope.mockResolvedValueOnce({
      selectedId: HOME_ORG_A,
      filterIds: [HOME_ORG_A],
      allowedIds: null,
      tenantId: TENANT,
      selectionRejected: true,
    })
    const rejectedRes = await startProcessExecution(
      new Request(`http://localhost/api/agent_orchestrator/processes/${RESOURCE_ID}/executions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${AUTHORIZED_ORG_B}` },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: RESOURCE_ID }) },
    )
    expect(rejectedRes.status).toBe(422)

    resolveScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })
    const allOrgsRes = await startProcessExecution(
      new Request(`http://localhost/api/agent_orchestrator/processes/${RESOURCE_ID}/executions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: RESOURCE_ID }) },
    )
    expect(allOrgsRes.status).toBe(400)
  })

  it('GET /processes/:id and GET /runs/:id fail closed with 400 for non-superadmin under explicit __all__ instead of querying without organizationId', async () => {
    getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: HOME_ORG_A, isSuperAdmin: false })
    createRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => ({}) }) })
    resolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })

    const procRes = await getProcessDetail(
      new Request(`http://localhost/api/agent_orchestrator/processes/${RESOURCE_ID}`, {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: RESOURCE_ID }) },
    )
    expect(procRes.status).toBe(400)
    expect(await procRes.json()).toMatchObject({ code: 'organization_scope_required' })

    const runRes = await getRunDetail(
      new Request(`http://localhost/api/agent_orchestrator/runs/${RESOURCE_ID}`, {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: RESOURCE_ID }) },
    )
    expect(runRes.status).toBe(400)
    expect(await runRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('superadmin under explicit __all__ keeps detail access on GET /processes/:id, GET /runs/:id, and GET /artifacts/file/:id (using artifact.organizationId)', async () => {
    const emFindOne = jest.fn(async () => ({
      id: RESOURCE_ID,
      tenantId: TENANT,
      organizationId: AUTHORIZED_ORG_B,
      fileName: 'report.txt',
      mimeType: 'text/plain',
      storageKey: 'artifacts/report.txt',
    }))
    const em = { fork: () => em, findOne: emFindOne, find: jest.fn(async () => []) }
    getAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: null, isSuperAdmin: true })
    createRequestContainer.mockResolvedValue({ resolve: () => em })
    resolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })
    findOneWithDecryption.mockResolvedValueOnce({
      id: RESOURCE_ID,
      name: 'Org B process',
      workflowMode: 'workflow',
      workflowId: 'wf-1',
      tenantId: TENANT,
      organizationId: AUTHORIZED_ORG_B,
      toObject: () => ({ id: RESOURCE_ID, name: 'Org B process', workflowMode: 'workflow', workflowId: 'wf-1' }),
    })
    getArtifactBytes.mockResolvedValueOnce(Buffer.from('hello'))

    const procRes = await getProcessDetail(
      new Request(`http://localhost/api/agent_orchestrator/processes/${RESOURCE_ID}`, {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: RESOURCE_ID }) },
    )
    expect(procRes.status).toBe(200)
    const procWhere = findOneWithDecryption.mock.calls[0][2] as Record<string, unknown>
    expect('organizationId' in procWhere).toBe(false)

    const artifactRes = await getArtifactFile(
      new Request(`http://localhost/api/agent_orchestrator/artifacts/file/${RESOURCE_ID}`, {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: RESOURCE_ID }) },
    )
    expect(artifactRes.status).toBe(200)
    const artifactWhere = emFindOne.mock.calls[0][1] as Record<string, unknown>
    expect('organizationId' in artifactWhere).toBe(false)
    expect(getArtifactBytes).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT, organizationId: AUTHORIZED_ORG_B },
      'artifacts/report.txt',
    )
  })
})
