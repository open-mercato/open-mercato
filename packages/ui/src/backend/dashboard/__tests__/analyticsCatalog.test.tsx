/** @jest-environment jsdom */
import * as React from 'react'
import { act, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '../../utils/apiCall'
import { useAnalyticsCatalog } from '../analyticsCatalog'

let mockScope = 0
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScope,
}))
jest.mock('../../utils/apiCall', () => ({ apiCall: jest.fn() }))

function Catalog() {
  const entities = useAnalyticsCatalog()
  return <div>{entities === null ? 'Loading' : entities[0]?.label ?? 'Empty'}</div>
}

function cards(locale: 'en' | 'pl') {
  return <I18nProvider locale={locale} dict={{}}><Catalog /><Catalog /></I18nProvider>
}

test('shares the active catalog, drops the old locale and ignores a late response from another scope', async () => {
  const result = (label: string) => ({ ok: true, result: { entities: [{ entityType: 'orders', label }] } })
  let finish!: (value: unknown) => void
  ;(apiCall as jest.Mock).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce(result('Orders'))
    .mockResolvedValueOnce(result('Zamówienia'))

  const { rerender } = renderWithProviders(cards('en'))
  mockScope++
  rerender(cards('en'))
  expect(await screen.findAllByText('Orders')).toHaveLength(2)
  await act(async () => { finish(result('Stale')) })
  expect(screen.queryByText('Stale')).not.toBeInTheDocument()
  rerender(cards('pl'))
  expect(screen.queryByText('Orders')).not.toBeInTheDocument()
  expect(await screen.findAllByText('Zamówienia')).toHaveLength(2)
  expect(apiCall).toHaveBeenCalledTimes(3)
})
