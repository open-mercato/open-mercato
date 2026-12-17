/**
 * @jest-environment jsdom
 */
import { renderHook, waitFor } from '@testing-library/react'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'

const apiCallMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

import {
  fetchPipelineOptions,
  fetchPipelineStageOptions,
  resetDealPipelineMetadataCacheForTests,
} from '../DealForm'
import {
  FORBIDDEN_CURRENCY_DICTIONARY,
  fetchCurrencyDictionary,
  resetCurrencyDictionaryCacheForTests,
  useCurrencyDictionary,
} from '../hooks/useCurrencyDictionary'

const forbidden = (feature: string) => new ForbiddenError('Forbidden', { requiredFeatures: [feature] })

describe('deal page metadata loaders degrade on 403', () => {
  beforeEach(() => {
    resetDealPipelineMetadataCacheForTests()
    apiCallMock.mockReset()
    readApiResultOrThrowMock.mockReset()
  })

  it('returns no pipeline options when pipelines are refused, and keeps that answer cached', async () => {
    apiCallMock.mockRejectedValue(forbidden('customers.pipelines.view'))
    await expect(fetchPipelineOptions()).resolves.toEqual([])
    await expect(fetchPipelineOptions()).resolves.toEqual([])
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('returns no stage options when pipeline stages are refused', async () => {
    apiCallMock.mockRejectedValue(forbidden('customers.pipelines.view'))
    await expect(fetchPipelineStageOptions('pipeline-1')).resolves.toEqual([])
  })

  it('still rejects on errors other than 403, and does not cache them', async () => {
    apiCallMock.mockRejectedValueOnce(new Error('network down'))
    await expect(fetchPipelineOptions()).rejects.toThrow('network down')
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'pipeline-1', name: 'Sales' }] } })
    await expect(fetchPipelineOptions()).resolves.toEqual([
      { id: 'pipeline-1', name: 'Sales', isDefault: false, stageProbabilitiesEnabled: false },
    ])
  })
})

describe('currency dictionary loader degrades on 403', () => {
  let unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }

  beforeEach(() => {
    resetCurrencyDictionaryCacheForTests()
    readApiResultOrThrowMock.mockReset()
    unhandled = []
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  it('gives an empty currency dictionary, not an error, when the lookup is refused', async () => {
    readApiResultOrThrowMock.mockRejectedValue(forbidden('customers.people.view'))
    await expect(fetchCurrencyDictionary()).resolves.toEqual(FORBIDDEN_CURRENCY_DICTIONARY)
    expect(FORBIDDEN_CURRENCY_DICTIONARY.entries).toEqual([])
  })

  it('the hook settles with no options and no error on a 403', async () => {
    readApiResultOrThrowMock.mockRejectedValue(forbidden('customers.people.view'))
    const { result } = renderHook(() => useCurrencyDictionary())
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.data).toEqual({ id: '', entries: [] })
    expect(result.current.error).toBeNull()
  })

  it('the hook surfaces other failures as an error without an unhandled rejection', async () => {
    readApiResultOrThrowMock.mockRejectedValue(new Error('Failed to load currency dictionary.'))
    const { result } = renderHook(() => useCurrencyDictionary())
    await waitFor(() => expect(result.current.isError).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })
})
