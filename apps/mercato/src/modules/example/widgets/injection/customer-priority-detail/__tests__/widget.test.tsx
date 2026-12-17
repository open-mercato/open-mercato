/** @jest-environment jsdom */
import * as React from 'react'
import { act, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import {
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
  registerEnabledModuleIds,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import dictionary from '../../../../i18n/en.json'
import widget from '../widget'

const mockReadApi = jest.fn()
let mockChrome: { grantedFeatures: string[] } | null = { grantedFeatures: ['example.*'] }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApi(...args),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: mockChrome, isReady: true }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
  }),
}))

function registerDetailWidget() {
  const entry = {
    moduleId: 'example',
    key: widget.metadata.id,
    widgetId: widget.metadata.id,
    source: 'app' as const,
    loader: async () => widget,
  }
  registerCoreInjectionWidgets([entry])
  registerCoreInjectionTables(
    [{ moduleId: 'example', table: { 'customers.person.detail:details': widget.metadata.id } }],
    [entry],
  )
  registerEnabledModuleIds(['example', 'customers'])
}

describe('customer-priority-detail injection widget', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReadApi.mockReset()
    mockChrome = { grantedFeatures: ['example.*'] }
    registerDetailWidget()
  })

  afterEach(async () => {
    await act(async () => {
      registerCoreInjectionWidgets([])
      registerCoreInjectionTables([])
      registerEnabledModuleIds([])
    })
  })

  it('declares requiredModules and example feature gates in metadata', () => {
    expect(widget.metadata.requiredModules).toEqual(['customers'])
    expect(widget.metadata.features).toEqual(['example.view', 'example.todos.manage'])
  })

  it.each([
    ['customers.* role without example features', ['customers.*']],
    ['customers.people.view viewer without example features', ['customers.people.view']],
    ['role with only example.view and missing example.todos.manage', ['customers.people.view', 'example.view']],
  ])('does not mount or fetch customer priorities for %s', async (_label, grantedFeatures) => {
    mockChrome = { grantedFeatures }
    mockReadApi.mockResolvedValue({ items: [{ id: 'prio-1', priority: 'high' }] })

    const { queryByText } = renderWithProviders(
      <InjectionSpot
        spotId="customers.person.detail:details"
        context={{ personId: 'person-1' }}
        data={{ person: { id: 'person-1' } }}
      />,
      { dict: dictionary },
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(queryByText(dictionary['example.priority.detail.label'])).toBeNull()
    expect(mockReadApi).not.toHaveBeenCalled()
  })

  it('mounts and fetches customer priority when example features are granted', async () => {
    mockChrome = { grantedFeatures: ['example.view', 'example.todos.manage'] }
    mockReadApi.mockResolvedValue({ items: [{ id: 'prio-1', priority: 'high' }] })

    const { getByText } = renderWithProviders(
      <InjectionSpot
        spotId="customers.person.detail:details"
        context={{ personId: 'person-1' }}
        data={{ person: { id: 'person-1' } }}
      />,
      { dict: dictionary },
    )

    await waitFor(() => {
      expect(getByText(dictionary['example.priority.detail.label'])).toBeInTheDocument()
    })
    expect(mockReadApi).toHaveBeenCalledTimes(1)
    expect(mockReadApi).toHaveBeenCalledWith(
      '/api/example/customer-priorities?customerId=person-1&page=1&pageSize=1',
    )
  })
})
