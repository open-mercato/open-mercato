/** @jest-environment jsdom */

import { renderHook } from '@testing-library/react'
import { useCatalogCommercialLookups } from '../useCatalogCommercialLookups'

const mockUseInjectionWidgets = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionWidgets: (...args: unknown[]) => mockUseInjectionWidgets(...args),
}))

test('combines independent lookup providers and clears absent capabilities', () => {
  mockUseInjectionWidgets.mockReturnValue({
    loading: false,
    error: null,
    widgets: [
      { module: { commercialLookups: { channelsPath: '/api/sample/channels', taxRatesPath: '/api/sample/taxes' } } },
      { module: { commercialLookups: { customersPath: '/api/sample/people', customerPaths: ['/api/sample/people', '/api/sample/companies'] } } },
    ],
  })
  const { result, rerender } = renderHook(() => useCatalogCommercialLookups())
  expect(mockUseInjectionWidgets).toHaveBeenCalledWith('catalog:commercial-lookups', { requireConfiguredWidgets: true })
  expect(result.current).toEqual({
    loading: false,
    error: null,
    channelsPath: '/api/sample/channels',
    taxRatesPath: '/api/sample/taxes',
    customersPath: '/api/sample/people',
    customerPaths: ['/api/sample/people', '/api/sample/companies'],
  })

  mockUseInjectionWidgets.mockReturnValue({ widgets: [], loading: false, error: null })
  rerender()
  expect(result.current).toEqual({ loading: false, error: null })
})

test('distinguishes a pending widget load and a rejected load from an empty spot', () => {
  mockUseInjectionWidgets.mockReturnValue({ widgets: [], loading: true, error: null })
  const { result, rerender } = renderHook(() => useCatalogCommercialLookups())
  expect(result.current).toEqual({ loading: true, error: null })

  mockUseInjectionWidgets.mockReturnValue({ widgets: [], loading: false, error: 'Could not load widget chunk' })
  rerender()
  expect(result.current).toEqual({ loading: false, error: 'Could not load widget chunk' })
})
