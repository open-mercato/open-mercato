/** @jest-environment node */
import { GET, metadata } from '../api/eval-scorers/route'
import { registerAgentRubrics, type RubricDescriptor } from '../lib/eval/rubrics'
import { judgeRubricSchema } from '../lib/eval/judgeRubric'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('../lib/sdk/defineAgent', () => ({
  ensureAgentsLoaded: jest.fn(async () => undefined),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}

const AGENT = 'rubric_route_agent'
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'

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
  const response = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-scorers${query}`))
  const body = (await response.json()) as { rubrics: RubricDescriptor[] }
  return body.rubrics
}

describe('GET /eval-scorers rubric library', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequest.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG })
    registerAgentRubrics(AGENT, { house_style: houseStyle })
  })

  afterEach(() => registerAgentRubrics(AGENT, undefined))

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

  it('skips the permission lookup when no agent rubrics are listed', async () => {
    const userHasAllFeatures = grantAgentsView(false)
    const rubrics = await fetchRubrics('')
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(rubrics.every((entry) => entry.source === 'builtin' && entry.rubric)).toBe(true)
  })
})
