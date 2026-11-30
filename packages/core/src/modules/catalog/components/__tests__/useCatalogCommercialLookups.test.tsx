/** @jest-environment jsdom */

import { renderHook } from '@testing-library/react'
import { useCatalogCommercialLookups } from '../useCatalogCommercialLookups'

const mockUseInjectionWidgets = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionWidgets: (spotId: string) => mockUseInjectionWidgets(spotId),
}))

test('combines independent lookup providers and clears absent capabilities', () => {
  mockUseInjectionWidgets.mockReturnValue({ widgets: [
    { module: { commercialLookups: { channelsPath: '/api/sample/channels', taxRatesPath: '/api/sample/taxes' } } },
    { module: { commercialLookups: { customersPath: '/api/sample/people' } } },
  ] })
  const { result, rerender } = renderHook(() => useCatalogCommercialLookups())
  expect(mockUseInjectionWidgets).toHaveBeenCalledWith('catalog:commercial-lookups')
  expect(result.current).toEqual({ channelsPath: '/api/sample/channels', taxRatesPath: '/api/sample/taxes', customersPath: '/api/sample/people' })

  mockUseInjectionWidgets.mockReturnValue({ widgets: [] })
  rerender()
  expect(result.current).toEqual({})
})
