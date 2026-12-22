/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'

const apiCallMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()
const crudFormMock = jest.fn((_props: Record<string, unknown>) => null)

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => crudFormMock(props),
}))

import { DealForm } from '../DealForm'
import {
  FORBIDDEN_CURRENCY_DICTIONARY,
  fetchCurrencyDictionary,
  useCurrencyDictionary,
} from '../hooks/useCurrencyDictionary'

const forbidden = (feature: string) => new ForbiddenError('Forbidden', { requiredFeatures: [feature] })

describe('DealForm keeps working when its metadata lookups are refused', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
    readApiResultOrThrowMock.mockReset()
    crudFormMock.mockClear()
  })

  it('renders the form with no pipeline, stage or currency options on a 403', async () => {
    apiCallMock.mockRejectedValue(forbidden('customers.pipelines.view'))
    readApiResultOrThrowMock.mockRejectedValue(forbidden('customers.people.view'))
    renderWithProviders(
      <DealForm mode="edit" initialValues={{ id: 'deal-1', pipelineId: 'pipeline-1' }} onSubmit={async () => {}} onCancel={() => {}} />,
    )
    const requested = () => apiCallMock.mock.calls.map(([url]) => url)
    await waitFor(() => {
      expect(requested()).toContain('/api/customers/pipelines')
      expect(requested()).toContain('/api/customers/pipeline-stages?pipelineId=pipeline-1')
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    type SelectElement = React.ReactElement<{
      children: [React.ReactElement, React.ReactElement<{ children: React.ReactElement[] }>]
    }>
    const fields = crudFormMock.mock.calls.at(-1)?.[0].fields as Array<{
      id: string
      component: (props: { setValue: () => void }) => SelectElement
    }>
    const options = (id: string) =>
      fields.find((field) => field.id === id)!.component({ setValue: jest.fn() }).props.children[1].props.children
    expect(options('pipelineId')).toEqual([])
    expect(options('pipelineStageId')).toEqual([])
  })
})

describe('currency dictionary loader degrades on 403', () => {
  let client: QueryClient
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  let unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }

  beforeEach(() => {
    client = new QueryClient()
    readApiResultOrThrowMock.mockReset()
    unhandled = []
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(() => {
    client.clear()
    process.off('unhandledRejection', onUnhandled)
  })

  it('gives an empty currency dictionary, not an error, when the lookup is refused', async () => {
    readApiResultOrThrowMock.mockRejectedValue(forbidden('customers.people.view'))
    await expect(fetchCurrencyDictionary()).resolves.toEqual(FORBIDDEN_CURRENCY_DICTIONARY)
    expect(FORBIDDEN_CURRENCY_DICTIONARY.entries).toEqual([])
  })

  it('the hook settles with no options and no error on a 403', async () => {
    readApiResultOrThrowMock.mockRejectedValue(forbidden('customers.people.view'))
    const { result } = renderHook(() => useCurrencyDictionary(), { wrapper })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.data).toEqual({ id: '', entries: [] })
    expect(result.current.error).toBeNull()
  })

  it('the hook surfaces other failures as an error without an unhandled rejection', async () => {
    readApiResultOrThrowMock.mockRejectedValue(new Error('Failed to load currency dictionary.'))
    const { result } = renderHook(() => useCurrencyDictionary(), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })
})
