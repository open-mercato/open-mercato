/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../i18n/en.json'
import InstigatorAuditChainPage from '../backend/audit/by-instigator/[humanUserId]/page'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
}))

const mockedApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const dict = en as Record<string, string>
const HUMAN_ID = '11111111-1111-4111-8111-111111111111'
const AGENT_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '22222222-2222-4222-8222-222222222222'
const PROPOSAL_ID = '33333333-3333-4333-8333-333333333333'
const DEAL_ID = 'abcdef01-5555-4555-8555-555555555555'
const OTHER_RESOURCE_ID = 'abcdef02-6666-4666-8666-666666666666'
const CHAIN_URL = `/api/agent_orchestrator/audit/by-instigator/${HUMAN_ID}`

function entry(overrides: Record<string, unknown>) {
  return {
    commandId: 'customers.deals.update',
    actionType: 'edit',
    actionLabel: 'Update deal',
    sourceKey: 'agent',
    resourceKind: 'customers.deal',
    resourceId: DEAL_ID,
    actorUserId: AGENT_ID,
    actorUserName: null,
    onBehalfOfUserId: HUMAN_ID,
    onBehalfOfUserName: null,
    createdAt: '2026-10-28T10:00:00.000Z',
    via: 'via_agent',
    agentRunId: null,
    proposalId: null,
    ...overrides,
  }
}

function apiResponse(result: unknown, status = 200): Awaited<ReturnType<typeof apiCall>> {
  return { ok: status === 200, status, result, response: {} as Response, cacheStatus: null }
}

beforeEach(() => {
  mockedApiCall.mockReset()
})

describe('InstigatorAuditChainPage', () => {
  it('renders server-resolved user names and resolves deal labels without calling /api/auth/users', async () => {
    mockedApiCall.mockImplementation(async (path) => {
      if (path === CHAIN_URL) {
        return apiResponse({
          humanUserId: HUMAN_ID,
          humanUserName: 'Taylor Auditor',
          items: [
            entry({ id: 'deal-entry', actorUserName: 'agent@example.test', onBehalfOfUserName: 'Taylor Auditor' }),
            entry({
              id: 'other-entry',
              resourceKind: 'customers.company',
              resourceId: OTHER_RESOURCE_ID,
              actorUserName: 'agent@example.test',
              onBehalfOfUserName: 'Taylor Auditor',
            }),
          ],
          total: 2,
        })
      }
      return apiResponse({ items: [{ id: DEAL_ID, title: 'Sample renewal' }] })
    })

    renderWithProviders(<InstigatorAuditChainPage params={{ humanUserId: HUMAN_ID }} />, { dict })

    expect((await screen.findByText('Taylor Auditor')).getAttribute('title')).toBe(HUMAN_ID)
    expect(screen.getAllByText('Agent agent@example.test on behalf of Taylor Auditor')).toHaveLength(2)
    expect(screen.getByText('Sample renewal').getAttribute('title')).toBe(DEAL_ID)
    expect(screen.getByText('ABCDEF02').getAttribute('title')).toBe(OTHER_RESOURCE_ID)
    expect(mockedApiCall.mock.calls.map(([path]) => path)).toEqual([
      CHAIN_URL,
      `/api/customers/deals?ids=${DEAL_ID}&pageSize=1`,
    ])
    expect(mockedApiCall.mock.calls.some(([path]) => String(path).startsWith('/api/auth/users'))).toBe(false)
  })

  it('keeps the audit entries readable when user names are unresolved or deal labels are forbidden', async () => {
    mockedApiCall.mockImplementation(async (path) => {
      if (path === CHAIN_URL) {
        return apiResponse({
          humanUserId: HUMAN_ID,
          humanUserName: null,
          items: [entry({ id: 'deal-entry' })],
          total: 1,
        })
      }
      return apiResponse(null, 403)
    })

    renderWithProviders(<InstigatorAuditChainPage params={{ humanUserId: HUMAN_ID }} />, { dict })

    const chain = await screen.findByText('Agent 44444444 on behalf of 11111111')
    expect(chain.getAttribute('title')).toBe(`Agent ${AGENT_ID} on behalf of ${HUMAN_ID}`)
    expect(screen.getByText('11111111').getAttribute('title')).toBe(HUMAN_ID)
    expect(screen.getByText('ABCDEF01').getAttribute('title')).toBe(DEAL_ID)
  })

  it('skips label lookups when the audit request is forbidden', async () => {
    mockedApiCall.mockResolvedValue(apiResponse(null, 403))

    renderWithProviders(<InstigatorAuditChainPage params={{ humanUserId: HUMAN_ID }} />, { dict })

    expect((await screen.findByRole('alert')).textContent).toBe(dict['agent_orchestrator.identity.audit.error'])
    expect(mockedApiCall).toHaveBeenCalledTimes(1)
  })

  it('shows the error instead of a stuck spinner when the audit request throws a forbidden error', async () => {
    mockedApiCall.mockRejectedValue(new Error('Forbidden'))

    renderWithProviders(<InstigatorAuditChainPage params={{ humanUserId: HUMAN_ID }} />, { dict })

    expect((await screen.findByRole('alert')).textContent).toBe(dict['agent_orchestrator.identity.audit.error'])
    expect(mockedApiCall).toHaveBeenCalledTimes(1)
  })

  it('links entries to their audit row, run and proposal', async () => {
    mockedApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        humanUserId: HUMAN_ID,
        items: [
          entry({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', agentRunId: RUN_ID, proposalId: PROPOSAL_ID }),
          entry({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', actionLabel: 'Direct edit', actorUserId: HUMAN_ID, onBehalfOfUserId: null, via: 'direct' }),
        ],
        total: 2,
      },
    } as unknown as Awaited<ReturnType<typeof apiCall>>)

    renderWithProviders(<InstigatorAuditChainPage params={{ humanUserId: HUMAN_ID }} />, { dict })

    const auditLinks = await screen.findAllByTestId('instigator-entry-audit-link')
    expect(auditLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/backend/audit-logs?logId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      '/backend/audit-logs?logId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ])
    const runLinks = screen.getAllByTestId('instigator-entry-run-link')
    expect(runLinks).toHaveLength(1)
    expect(runLinks[0].getAttribute('href')).toBe(`/backend/traces/${RUN_ID}`)
    expect(runLinks[0].textContent).toBe(dict['agent_orchestrator.audit.links.openRun'])
    const proposalLinks = screen.getAllByTestId('instigator-entry-proposal-link')
    expect(proposalLinks).toHaveLength(1)
    expect(proposalLinks[0].getAttribute('href')).toBe(`/backend/caseload/${PROPOSAL_ID}`)
  })
})
