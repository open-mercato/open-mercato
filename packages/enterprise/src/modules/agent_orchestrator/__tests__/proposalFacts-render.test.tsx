/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { FactsGrid } from '../components/ProposalFacts'
import { OPTIONAL_REQUEST_INIT } from '../components/optionalRequest'
import en from '../i18n/en.json'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const mockApiCall = jest.mocked(apiCall)
const DEAL_ID = '12345678-2222-4222-8222-222222222222'
const NEXT_DEAL_ID = '87654321-3333-4333-8333-333333333333'

function dealResult(items: Array<{ id: string; title: string }>, status = 200) {
  return { ok: status === 200, status, result: { items }, response: {} as Response, cacheStatus: null } as const
}

function sources(input: unknown) {
  return { input, payload: null, output: null }
}

beforeEach(() => {
  mockApiCall.mockReset()
})

it.each([
  { dealId: DEAL_ID },
  { deal_id: DEAL_ID },
  { deal: { id: DEAL_ID, name: 'Old draft title' } },
])('names the deal in fallback facts for %o', async (reference) => {
  mockApiCall.mockResolvedValueOnce(dealResult([{ id: DEAL_ID, title: 'Renewal opportunity' }]))
  const { container } = renderWithProviders(
    <FactsGrid sources={sources({ region: 'West', ...reference })} />,
    { dict: en },
  )

  const deal = await screen.findByText('Renewal opportunity')
  expect(container.firstElementChild?.firstElementChild?.textContent).toBe('DealRenewal opportunity')
  expect(deal.getAttribute('title')).toBe(`Renewal opportunity (${DEAL_ID})`)
  expect(screen.queryByText(/^Deal Id$/i)).toBeNull()
  expect(screen.getByText('West')).toBeTruthy()
  expect(mockApiCall).toHaveBeenCalledWith(
    `/api/customers/deals?ids=${DEAL_ID}&pageSize=1`,
    OPTIONAL_REQUEST_INIT,
  )
})

it('keeps the short reference when the lookup is denied', async () => {
  mockApiCall.mockResolvedValueOnce(dealResult([], 403))
  await act(async () => {
    renderWithProviders(
      <FactsGrid sources={sources({ deal: { id: DEAL_ID, name: 'Old draft title' } })} />,
      { dict: en },
    )
  })

  expect(screen.getByText('12345678').getAttribute('title')).toBe(DEAL_ID)
  expect(screen.queryByText('Old draft title')).toBeNull()
})

it('leaves declared facts in control and skips the lookup', () => {
  renderWithProviders(
    <FactsGrid
      facts={[{ label: 'Subject', source: 'input', path: 'dealId' }]}
      sources={sources({ dealId: DEAL_ID })}
    />,
    { dict: en },
  )

  expect(screen.getByText('Subject')).toBeTruthy()
  expect(screen.getByText(DEAL_ID)).toBeTruthy()
  expect(mockApiCall).not.toHaveBeenCalled()
})

it('ignores a lookup that completes after a different deal is shown', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof dealResult>>()
  mockApiCall
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(dealResult([{ id: NEXT_DEAL_ID, title: 'Expansion opportunity' }]))
  const { rerender } = renderWithProviders(<FactsGrid sources={sources({ dealId: DEAL_ID })} />, { dict: en })
  expect(screen.getByText('12345678')).toBeTruthy()

  rerender(<FactsGrid sources={sources({ dealId: NEXT_DEAL_ID })} />)
  expect(await screen.findByText('Expansion opportunity')).toBeTruthy()
  await act(async () => pending.resolve(dealResult([{ id: DEAL_ID, title: 'Renewal opportunity' }])))

  expect(screen.getByText('Expansion opportunity')).toBeTruthy()
  expect(screen.queryByText('Renewal opportunity')).toBeNull()
})

it('clears a resolved title when the active organization scope changes', async () => {
  mockApiCall
    .mockResolvedValueOnce(dealResult([{ id: DEAL_ID, title: 'Renewal opportunity' }]))
    .mockResolvedValueOnce(dealResult([]))
  renderWithProviders(<FactsGrid sources={sources({ dealId: DEAL_ID })} />, { dict: en })
  expect(await screen.findByText('Renewal opportunity')).toBeTruthy()

  await act(async () => {
    emitOrganizationScopeChanged({ tenantId: null, organizationId: 'other-organization' })
  })

  expect(mockApiCall).toHaveBeenCalledTimes(2)
  expect(screen.getByText('12345678')).toBeTruthy()
  expect(screen.queryByText('Renewal opportunity')).toBeNull()
})

it('resolves uppercase UUID deal references and exposes both full title and ID in the tooltip', async () => {
  const upperId = 'ABCDEF12-2222-4222-8222-222222222222'
  const lowerId = upperId.toLowerCase()
  const longTitle = 'Enterprise Multi-Year Global Expansion and Renewal Agreement (EMEA + APAC)'
  mockApiCall.mockResolvedValueOnce(dealResult([{ id: lowerId, title: longTitle }]))
  renderWithProviders(<FactsGrid sources={sources({ dealId: upperId })} />, { dict: en })

  const deal = await screen.findByText(longTitle)
  expect(deal.getAttribute('title')).toBe(`${longTitle} (${upperId})`)
  expect(mockApiCall).toHaveBeenCalledWith(
    `/api/customers/deals?ids=${lowerId}&pageSize=1`,
    OPTIONAL_REQUEST_INIT,
  )
})
