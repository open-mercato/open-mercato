/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('next/link', () => ({ __esModule: true, default: () => null }))

jest.mock('../widgets/injection/record-embed-host/EmbedConfiguratorDialog', () => ({
  EmbedConfiguratorDialog: () => null,
}))

import { RecordEmbedAnalyticsSection, embedSpansFullWidth } from '../widgets/injection/record-embed-host/widget.client'

const host = { spotId: 'detail:customers.company:footer', hostEntityId: 'customers.company', label: 'Company', placements: { bottom: 'detail:customers.company:footer' }, fields: [], allowsCustomFields: false }

function embed(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: id,
    displayTitle: null,
    placement: 'bottom',
    size: 'normal',
    collapsed: true,
    position: 0,
    artifactType: 'report',
    artifactId: '11111111-1111-4111-8111-111111111111',
    artifactName: id,
    paramBindings: {},
    condition: null,
    report: null,
    dashboard: null,
    updatedAt: null,
    ...overrides,
  }
}

function respond(result: { host: unknown; canManage: boolean; embeds: unknown[] }) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/reports/embeds/render')) return { ok: true, status: 200, result }
    return { ok: true, status: 200, result: { items: [] } }
  })
}

const context = { resourceKind: 'customers:company', resourceId: 'c-1' }

describe('record page Analytics section (round 2, D-8)', () => {
  beforeEach(() => apiCallMock.mockReset())

  it('spans dashboards and tall reports over both columns', () => {
    expect(embedSpansFullWidth({ artifactType: 'dashboard', size: 'normal' })).toBe(true)
    expect(embedSpansFullWidth({ artifactType: 'report', size: 'tall' })).toBe(true)
    expect(embedSpansFullWidth({ artifactType: 'report', size: 'compact' })).toBe(false)
  })

  it('renders nothing for a non-manager when the page has no embeds', async () => {
    respond({ host, canManage: false, embeds: [] })
    const view = renderWithProviders(<RecordEmbedAnalyticsSection context={context} data={{ id: 'c-1' }} />)
    await waitFor(() => expect(apiCallMock).toHaveBeenCalled())
    await waitFor(() => expect(view.container.innerHTML).toBe(''))
    expect(apiCallMock.mock.calls[0][0]).toContain('placement=bottom')
  })

  it('shows a one-line empty state with Customise analytics for managers', async () => {
    respond({ host, canManage: true, embeds: [] })
    renderWithProviders(<RecordEmbedAnalyticsSection context={context} data={{ id: 'c-1' }} />)
    await screen.findByTestId('reports-embed-analytics-empty')
    expect(screen.getByText('No analytics on this page yet.')).toBeTruthy()
    expect(screen.getByTestId('reports-embed-customise')).toBeTruthy()
  })

  it('lays embeds out under an Analytics heading, without Customise for non-managers', async () => {
    respond({ host, canManage: false, embeds: [embed('first'), embed('second', { size: 'tall' })] })
    renderWithProviders(<RecordEmbedAnalyticsSection context={context} data={{ id: 'c-1' }} />)
    const section = await screen.findByTestId('reports-embed-analytics')
    expect(screen.getByRole('heading', { name: 'Analytics' })).toBeTruthy()
    expect(screen.queryByTestId('reports-embed-customise')).toBeNull()
    const cells = Array.from(section.querySelectorAll('.grid > div'))
    expect(cells.map((cell) => cell.className.includes('xl:col-span-2'))).toEqual([false, true])
  })
})
