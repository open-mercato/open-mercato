import { resetGuidedTourConfigForTests } from '../lib/config'
import { GuidedTourState } from '../data/entities'

const getAuthFromRequest = jest.fn()
const findWithDecryption = jest.fn()
const loadGuidedTourRegistries = jest.fn()
const userHasAllFeatures = jest.fn()
const resolveAuthorizedOrganizationIdForRequest = jest.fn()
let toggleOn = true

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/guided-tours/registry-loader', () => ({
  loadGuidedTourRegistries: () => loadGuidedTourRegistries(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'featureTogglesService') return { getBoolConfig: async () => ({ ok: true, value: toggleOn }) }
      if (name === 'rbacService') return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeatures(...args) }
      if (name === 'em') return {}
      throw new Error(`unexpected ${name}`)
    },
  }),
}))

import { GET, metadata, openApi } from '../api/tours/route'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'

const step = { key: 'one', anchor: 'workflows.nav.instances', titleKey: 't.one', advanceOn: { type: 'next' } }

function tour(id: string, version: number, requiredFeatures: string[] = []) {
  return { id, version, titleKey: `${id}.title`, requiredFeatures, autoStart: false, steps: [step] }
}

function stateRow(tourId: string, tourVersion: number): GuidedTourState {
  return Object.assign(new GuidedTourState(), {
    id: `state-${tourId}`,
    tenantId: TENANT,
    organizationId: ORG,
    userId: USER,
    tourId,
    tourVersion,
    status: 'completed',
    stepKey: 'one',
    startedAt: new Date('2026-12-01T00:00:00.000Z'),
    completedAt: new Date('2026-12-02T00:00:00.000Z'),
    dismissedAt: null,
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  })
}

const request = () => new Request('http://localhost/api/guided_tours/tours')

describe('GET /api/guided_tours/tours', () => {
  beforeEach(() => {
    process.env.GUIDED_TOUR_ENABLED = 'true'
    resetGuidedTourConfigForTests()
    toggleOn = true
    getAuthFromRequest.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(ORG)
    userHasAllFeatures.mockResolvedValue(true)
    findWithDecryption.mockResolvedValue([])
    loadGuidedTourRegistries.mockResolvedValue({ tourAnchorEntries: [], guidedTourEntries: [] })
  })
  afterEach(() => {
    delete process.env.GUIDED_TOUR_ENABLED
    resetGuidedTourConfigForTests()
    jest.clearAllMocks()
  })

  it('requires the view feature and documents the route', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['guided_tours.view'] })
    expect(openApi.methods.GET).toBeDefined()
  })

  it('returns 404 when the standalone toggle is off', async () => {
    toggleOn = false
    expect((await GET(request())).status).toBe(404)
  })

  it('returns 404 when the module is disabled', async () => {
    delete process.env.GUIDED_TOUR_ENABLED
    resetGuidedTourConfigForTests()
    expect((await GET(request())).status).toBe(404)
  })

  it('filters tours by required features and joins the user state', async () => {
    loadGuidedTourRegistries.mockResolvedValue({
      tourAnchorEntries: [],
      guidedTourEntries: [
        { moduleId: 'workflows', tours: [tour('workflows.first-run', 1, ['workflows.*']), tour('workflows.secret', 1, ['x.y'])] },
      ],
    })
    userHasAllFeatures.mockImplementation(async (_user: string, features: string[]) => !features.includes('x.y'))
    findWithDecryption.mockResolvedValue([stateRow('workflows.first-run', 1), stateRow('orphan.tour', 1)])
    const res = await GET(request())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: 'workflows.first-run',
      version: 1,
      autoStart: false,
      stepCount: 1,
      steps: [{ key: 'one', anchor: 'workflows.nav.instances', titleKey: 't.one', advanceOn: { type: 'next' } }],
      state: { tourId: 'workflows.first-run', status: 'completed', tourVersion: 1 },
    })
    expect(findWithDecryption.mock.calls[0][2]).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      userId: USER,
      deletedAt: null,
    })
  })

  it('treats a state for an older tour version as absent', async () => {
    loadGuidedTourRegistries.mockResolvedValue({
      tourAnchorEntries: [],
      guidedTourEntries: [{ moduleId: 'workflows', tours: [tour('workflows.first-run', 2)] }],
    })
    findWithDecryption.mockResolvedValue([stateRow('workflows.first-run', 1)])
    const body = await (await GET(request())).json()
    expect(body.items[0].state).toBeNull()
  })
})
