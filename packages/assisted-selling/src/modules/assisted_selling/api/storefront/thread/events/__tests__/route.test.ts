/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => jest.requireActual('../../../__tests__/harness').encryptionFindModule)
jest.mock('@open-mercato/shared/lib/di/container', () => jest.requireActual('../../../__tests__/harness').containerModule)
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => jest.requireActual('../../../__tests__/harness').customerAuthModule)
jest.mock('@open-mercato/shared/lib/i18n/server', () => jest.requireActual('../../../__tests__/harness').translationsModule)

import { AssistedSellingProposal, AssistedSellingThread } from '../../../../../data/entities'
import { encodeAssistedSellingEventsCursor } from '../../../../../lib/eventsCursor'
import { GET, metadata, openApi } from '../route'
import {
  ORG_A,
  TENANT_A,
  THREAD_ID,
  buyerRequest,
  mockConsume,
  readCalls,
  resetHarness,
  seedMessage,
  seedParticipant,
  seedProposal,
  seedThread,
  state,
} from '../../../__tests__/harness'

const THREAD_UPDATED_AT = new Date('2026-12-01T10:05:00.000Z')
const CURSOR = encodeAssistedSellingEventsCursor(THREAD_UPDATED_AT)
const PROPOSAL_OLD = 'c1000000-0000-4000-8000-000000000001'
const PROPOSAL_IN_WINDOW = 'c1000000-0000-4000-8000-000000000002'
const PROPOSAL_NEW = 'c1000000-0000-4000-8000-000000000003'

function events(query = '', headers: Record<string, string> = {}) {
  return GET(buyerRequest(`/thread/events${query}`, { headers }))
}

beforeEach(() => {
  resetHarness()
})

describe('GET /api/assisted_selling/storefront/thread/events', () => {
  it('is public and documented', () => {
    expect(metadata.GET).toEqual({ requireAuth: false })
    expect(openApi.methods.GET?.responses?.map((response) => response.status)).toEqual([200, 304])
  })

  it('answers 200 with exactly the signal keys, an ETag and private no-cache', async () => {
    seedThread()
    seedParticipant('b0000000-0000-4000-8000-000000000001', { displayName: 'Anna Nowak' })
    seedMessage('a0000000-0000-4000-8000-000000000001', { body: 'Secret body' })
    seedProposal(PROPOSAL_OLD)

    const response = await events()

    expect(response.status).toBe(200)
    expect(response.headers.get('ETag')).toBe(`"${CURSOR}"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    const body = await response.json()
    expect(Object.keys(body).sort()).toEqual(['changed', 'cursor', 'proposalIds', 'threadUpdatedAt'])
    expect(body).toEqual({ cursor: CURSOR, changed: true, threadUpdatedAt: THREAD_UPDATED_AT.toISOString(), proposalIds: [PROPOSAL_OLD] })
    expect(JSON.stringify(body)).not.toMatch(/Secret body|Anna Nowak/)
    const [proposalRead] = readCalls(AssistedSellingProposal)
    expect(proposalRead.where).toEqual({ tenantId: TENANT_A, organizationId: ORG_A, threadId: THREAD_ID, deletedAt: null })
    expect(proposalRead.options).toMatchObject({ fields: ['id', 'updatedAt'] })
  })

  it.each([
    ['a strong If-None-Match', '', { 'If-None-Match': `"${CURSOR}"` }],
    ['a weak If-None-Match', '', { 'If-None-Match': `W/"${CURSOR}"` }],
    ['a listed If-None-Match', '', { 'If-None-Match': `"stale", "${CURSOR}"` }],
    ['since = cursor', `?since=${CURSOR}`, {}],
  ])('answers 304 with no body for %s and reads nothing after the thread row', async (_label, query, headers) => {
    seedThread()
    seedProposal(PROPOSAL_OLD)

    const response = await events(query, headers)

    expect(response.status).toBe(304)
    expect(await response.text()).toBe('')
    expect(response.headers.get('ETag')).toBe(`"${CURSOR}"`)
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(state.findCalls.map((call) => call.entity)).toEqual([AssistedSellingThread])
  })

  it('treats an unmatched If-None-Match as a miss', async () => {
    seedThread()
    const response = await events('', { 'If-None-Match': '"not-a-cursor"' })
    expect(response.status).toBe(200)
  })

  it('answers 400 invalidInput for a since this route did not issue, before reading the thread', async () => {
    seedThread()
    const response = await events(`?since=${encodeURIComponent(THREAD_UPDATED_AT.toISOString())}`)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'Invalid input', issues: expect.any(Array) })
    expect(readCalls(AssistedSellingThread)).toHaveLength(0)
  })

  it('lists proposals updated after since minus 120 s (D-AS5-2)', async () => {
    const since = new Date('2026-12-01T10:00:00.000Z')
    seedThread()
    seedProposal(PROPOSAL_OLD, { updatedAt: new Date(since.getTime() - 120_000) })
    seedProposal(PROPOSAL_IN_WINDOW, { updatedAt: new Date(since.getTime() - 119_000) })
    seedProposal(PROPOSAL_NEW, { updatedAt: new Date(since.getTime() + 1_000) })
    seedProposal('c1000000-0000-4000-8000-000000000004', { updatedAt: new Date(since.getTime() + 2_000), deletedAt: since })

    const response = await events(`?since=${encodeAssistedSellingEventsCursor(since)}`)

    expect(response.status).toBe(200)
    expect((await response.json()).proposalIds).toEqual([PROPOSAL_IN_WINDOW, PROPOSAL_NEW])
    const [proposalRead] = readCalls(AssistedSellingProposal)
    expect(proposalRead.where.updatedAt).toEqual({ $gt: new Date(since.getTime() - 120_000) })
  })

  it('answers thread_not_found without an open thread', async () => {
    seedThread({ status: 'closed' })
    const response = await events()
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'thread_not_found' })
  })

  it('answers the unknown-cart 404 without a token and uses the events bucket', async () => {
    const response = await GET(buyerRequest('/thread/events', { token: null }))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Basket not found.', code: 'cart_not_found' })
    const config = mockConsume.mock.calls[0][1] as { points: number; keyPrefix: string }
    expect(config).toMatchObject({ points: 240, keyPrefix: 'assisted_selling_thread_events' })
  })
})
