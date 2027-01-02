/** @jest-environment node */
import { GET, metadata } from '../api/eval-scorers/route'
import { registerAgentRubrics, type RubricDescriptor } from '../lib/eval/rubrics'
import { registerEvalScorer, unregisterEvalScorer } from '../lib/eval/registry'
import { judgeRubricSchema } from '../lib/eval/judgeRubric'
import { z } from 'zod'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('../lib/sdk/defineAgent', () => ({
  ensureAgentsLoaded: jest.fn(async () => undefined),
}))

const { resolveFeatureCheckContext } = jest.requireMock('@open-mercato/core/modules/directory/utils/organizationScope') as {
  resolveFeatureCheckContext: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}

const AGENT = 'rubric_route_agent'
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const SELECTED_ORG = '44444444-4444-4444-8444-444444444444'
const AUTH = { sub: USER, tenantId: TENANT, orgId: ORG }

function selectOrganization(organizationId: string | null, allowedOrganizationIds: string[] | null = null) {
  resolveFeatureCheckContext.mockResolvedValue({
    organizationId,
    scope: { tenantId: TENANT, selectedId: organizationId, filterIds: allowedOrganizationIds, allowedIds: allowedOrganizationIds },
    allowedOrganizationIds,
  })
}

const houseStyle = judgeRubricSchema.parse({
  promptTemplate: 'Judge whether the reply follows the confidential house style.',
  scoring: { kind: 'binary', passDescription: 'Follows it.', failDescription: 'Breaks it.' },
})

function grantAgentsView(allowed: boolean) {
  const userHasAllFeatures = jest.fn(async () => allowed)
  createRequestContainer.mockResolvedValue({ resolve: () => ({ userHasAllFeatures }) })
  return userHasAllFeatures
}

async function fetchRubrics(query = `?agentDefinitionId=${AGENT}`): Promise<RubricDescriptor[]> {
  const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-scorers${query}`), { auth: AUTH })
  const body = (await response.json()) as { rubrics: RubricDescriptor[] }
  return body.rubrics
}

describe('GET /eval-scorers rubric library', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    selectOrganization(ORG)
    registerAgentRubrics(AGENT, { house_style: houseStyle })
  })

  afterEach(() => registerAgentRubrics(AGENT, undefined))

  it('loads agent modules before describing scorers even when agentDefinitionId is omitted', async () => {
    const { ensureAgentsLoaded } = jest.requireMock('../lib/sdk/defineAgent') as { ensureAgentsLoaded: jest.Mock }
    ensureAgentsLoaded.mockImplementationOnce(async () => {
      registerEvalScorer({
        scorerKey: 'cold_start.custom_check',
        labelKey: 'cold_start.eval.custom_check',
        group: 'structured',
        kind: 'deterministic',
        configSchema: z.object({}),
        fields: [],
        needsExpected: () => false,
        score: () => ({ passed: true, score: 1 }),
      })
    })
    try {
      const response = await GET(new Request('http://localhost/api/agent_orchestrator/eval-scorers'), { auth: AUTH })
      const body = (await response.json()) as { scorers: Array<{ scorerKey: string }> }
      expect(ensureAgentsLoaded).toHaveBeenCalledTimes(1)
      expect(body.scorers.some((entry) => entry.scorerKey === 'cold_start.custom_check')).toBe(true)
    } finally {
      unregisterEvalScorer('cold_start.custom_check')
    }
  })

  it('stays gated by eval.manage', () => {
    expect(metadata.GET.requireFeatures).toEqual(['agent_orchestrator.eval.manage'])
  })

  it('returns agent-authored rubric text to a caller who may read agent source', async () => {
    const userHasAllFeatures = grantAgentsView(true)
    const rubrics = await fetchRubrics()
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['agent_orchestrator.agents.view'], {
      tenantId: TENANT,
      organizationId: ORG,
    })
    expect(rubrics.find((entry) => entry.key === 'house_style')?.rubric?.promptTemplate).toBe(houseStyle.promptTemplate)
  })

  it('keeps the key and title but hides agent-authored rubric text without agents.view', async () => {
    grantAgentsView(false)
    const rubrics = await fetchRubrics()
    const own = rubrics.find((entry) => entry.key === 'house_style')
    expect(own).toEqual({ key: 'house_style', title: 'house_style', titleKey: undefined, source: 'agent' })
    expect(JSON.stringify(rubrics)).not.toContain('confidential house style')
    const builtins = rubrics.filter((entry) => entry.source === 'builtin')
    expect(builtins.length).toBeGreaterThan(0)
    for (const entry of builtins) expect(entry.rubric?.promptTemplate).toEqual(expect.any(String))
  })

  it('checks agents.view in the organization selected in the switcher, not the home organization', async () => {
    selectOrganization(SELECTED_ORG)
    const userHasAllFeatures = grantAgentsView(true)
    await fetchRubrics()
    expect(resolveFeatureCheckContext).toHaveBeenCalledWith(expect.objectContaining({
      auth: AUTH,
      requiredFeatures: ['agent_orchestrator.agents.view'],
    }))
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['agent_orchestrator.agents.view'], {
      tenantId: TENANT,
      organizationId: SELECTED_ORG,
    })
  })

  it('hides agent-authored rubric text when the organization scope resolves to no organization', async () => {
    selectOrganization(null, [])
    const userHasAllFeatures = grantAgentsView(true)
    const rubrics = await fetchRubrics()
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(rubrics.find((entry) => entry.key === 'house_style')?.rubric).toBeUndefined()
  })

  it('hides agent-authored rubric text when the dispatcher passed no auth', async () => {
    const userHasAllFeatures = grantAgentsView(true)
    const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-scorers?agentDefinitionId=${AGENT}`))
    const body = (await response.json()) as { rubrics: RubricDescriptor[] }
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(body.rubrics.find((entry) => entry.key === 'house_style')?.rubric).toBeUndefined()
  })

  it('skips the permission lookup when no agent rubrics are listed', async () => {
    const userHasAllFeatures = grantAgentsView(false)
    const rubrics = await fetchRubrics('')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(rubrics.every((entry) => entry.source === 'builtin' && entry.rubric)).toBe(true)
  })
})
