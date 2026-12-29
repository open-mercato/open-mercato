/** @jest-environment node */
import { GET } from '../api/eval-cases/[id]/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}
const { findOneWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find') as {
  findOneWithDecryption: jest.Mock
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'

describe('GET /api/agent_orchestrator/eval-cases/:id (G24)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG })
    const em = { fork: () => em }
    createRequestContainer.mockResolvedValue({
      resolve: (key: string) => (key === 'em' ? em : null),
    })
  })

  it('returns name in the detail response when populated and null when absent', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: CASE_ID,
      name: 'High-value refund',
      status: 'approved',
      sourceType: 'manual',
      sourceId: null,
      externalKey: null,
      agentDefinitionId: 'deals.health_check',
      processType: null,
      input: { amount: 500 },
      expected: { decision: 'escalate' },
      assertions: null,
      approvedByUserId: 'user-1',
      createdAt: new Date('2026-10-26T10:00:00.000Z'),
      updatedAt: new Date('2026-10-26T10:05:00.000Z'),
    })

    const namedResponse = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-cases/${CASE_ID}`), {
      params: Promise.resolve({ id: CASE_ID }),
    })
    expect(namedResponse.status).toBe(200)
    const namedPayload = (await namedResponse.json()) as Record<string, unknown>
    expect(namedPayload.name).toBe('High-value refund')

    findOneWithDecryption.mockResolvedValueOnce({
      id: CASE_ID,
      name: undefined,
      status: 'draft',
      sourceType: 'manual',
      sourceId: null,
      externalKey: null,
      agentDefinitionId: 'deals.health_check',
      processType: null,
      input: {},
      expected: null,
      assertions: null,
      approvedByUserId: null,
      createdAt: new Date('2026-10-26T10:00:00.000Z'),
      updatedAt: new Date('2026-10-26T10:05:00.000Z'),
    })

    const unnamedResponse = await GET(new Request(`http://localhost/api/agent_orchestrator/eval-cases/${CASE_ID}`), {
      params: Promise.resolve({ id: CASE_ID }),
    })
    expect(unnamedResponse.status).toBe(200)
    const unnamedPayload = (await unnamedResponse.json()) as Record<string, unknown>
    expect(unnamedPayload.name).toBeNull()
  })
})
