/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { PriceDetailDrawer } from '../backend/settings/model-pricing/PriceDetailDrawer'
import ModelPricingPage from '../backend/settings/model-pricing/page'
import type { CatalogItemView, PriceVersionView } from '../backend/settings/model-pricing/pricingView'

const mockApiCall = jest.fn()
const mockDeleteCrud = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  deleteCrud: (...args: unknown[]) => mockDeleteCrud(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['agent_orchestrator.pricing.manage'] } }),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, onRowClick }: { data: CatalogItemView[]; onRowClick: (item: CatalogItemView) => void }) => (
    <>{data.map((item) => <button key={item.key} onClick={() => onRowClick(item)}>{item.model}</button>)}</>
  ),
}))

const dict = en as Record<string, string>

const OVERRIDE_ID = 'override-v2'
const BUILTIN_ID = 'builtin:2026-01-01:openai/gpt-x'

function version(id: string, source: PriceVersionView['source'], input: string, retiredAt: string | null): PriceVersionView {
  return {
    id,
    provider: 'openai',
    model: 'gpt-x',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    source,
    currency: 'USD',
    rules: [
      { meter: 'input', usdPerMillion: input },
      { meter: 'output', usdPerMillion: '2' },
    ],
    notes: null,
    retiredAt,
    tenantScoped: source === 'override',
  }
}

function catalogItem(pricingVersionId: string, source: CatalogItemView['source']): CatalogItemView {
  return {
    key: 'openai/gpt-x',
    provider: 'openai',
    model: 'gpt-x',
    source,
    pricingVersionId,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    currency: 'USD',
    inputPer1M: null,
    cachedInputPer1M: null,
    cacheWritePer1M: null,
    outputPer1M: null,
    contextWindow: null,
    hasContextTiers: false,
    hasServiceTiers: false,
    available: true,
    usage: null,
  }
}

function historyResponse(items: PriceVersionView[]) {
  return { ok: true, status: 200, result: { items } }
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

beforeEach(() => {
  mockApiCall.mockReset()
  mockDeleteCrud.mockReset()
})

describe('PriceDetailDrawer after retiring the override in force', () => {
  it('hides the retired price and blocks prefill while the catalog refresh is pending', async () => {
    const onAddVersion = jest.fn()
    let finishRefresh = () => {}
    const refresh = new Promise<void>((resolve) => { finishRefresh = resolve })
    mockApiCall.mockResolvedValueOnce(historyResponse([version(OVERRIDE_ID, 'override', '0.25', null), version(BUILTIN_ID, 'builtin', '1', null)]))
    mockApiCall.mockResolvedValueOnce(historyResponse([
      version(OVERRIDE_ID, 'override', '0.25', '2026-12-13T10:00:00.000Z'),
      version(BUILTIN_ID, 'builtin', '1', null),
    ]))
    mockDeleteCrud.mockResolvedValue({ ok: true })

    renderWithProviders(
      <PriceDetailDrawer
        item={catalogItem(OVERRIDE_ID, 'override')}
        canManage
        onOpenChange={jest.fn()}
        onAddVersion={onAddVersion}
        onChanged={() => refresh}
      />,
      { dict },
    )

    const retire = await screen.findByRole('button', { name: dict['agent_orchestrator.pricing.retire'] })
    expect(screen.queryByText(/^In force since/)).not.toBeNull()
    fireEvent.click(retire)
    await screen.findByText(dict['agent_orchestrator.pricing.retired'])

    try {
      expect(screen.queryByText(dict['agent_orchestrator.pricing.inForce'])).toBeNull()
      expect(screen.queryByText(/^In force since/)).toBeNull()
      expect(screen.getByRole('button', { name: dict['agent_orchestrator.pricing.addVersion'] })).toHaveProperty('disabled', true)
      expect(onAddVersion).not.toHaveBeenCalled()
    } finally {
      await act(() => { finishRefresh() })
    }
  })

  it('marks the fallback version in force once the refreshed catalog row arrives, without refetching history', async () => {
    const onAddVersion = jest.fn()
    mockApiCall.mockResolvedValue(historyResponse([
      version(OVERRIDE_ID, 'override', '0.25', '2026-12-13T10:00:00.000Z'),
      version(BUILTIN_ID, 'builtin', '1', null),
    ]))
    const props = { canManage: true, onOpenChange: jest.fn(), onAddVersion, onChanged: jest.fn() }
    const { rerender } = renderWithProviders(<PriceDetailDrawer item={catalogItem(OVERRIDE_ID, 'override')} {...props} />, { dict })
    await screen.findByText(dict['agent_orchestrator.pricing.retired'])

    rerender(<PriceDetailDrawer item={catalogItem(BUILTIN_ID, 'builtin')} {...props} />)

    await waitFor(() => expect(screen.getAllByText(dict['agent_orchestrator.pricing.inForce'])).toHaveLength(1))
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(dict['agent_orchestrator.pricing.addVersion']) }))
    expect(onAddVersion).toHaveBeenCalledWith(
      expect.objectContaining({ rules: expect.arrayContaining([expect.objectContaining({ meter: 'input', usdPerMillion: '1' })]) }),
    )
  })
})

describe('PriceDetailDrawer retire', () => {
  it('keeps the newly opened model history and prefill when a previous model retires', async () => {
    let finishRetire = () => {}
    const retirement = new Promise<void>((resolve) => { finishRetire = resolve })
    const onChanged = jest.fn()
    const onAddVersion = jest.fn()
    const nextVersion = { ...version('override-y', 'override', '3', null), model: 'gpt-y' }
    const nextItem = { ...catalogItem(nextVersion.id, 'override'), model: 'gpt-y', key: 'openai/gpt-y' }
    mockApiCall.mockResolvedValueOnce(historyResponse([version(OVERRIDE_ID, 'override', '0.25', null)]))
    mockApiCall.mockResolvedValueOnce(historyResponse([nextVersion]))
    mockApiCall.mockResolvedValueOnce(historyResponse([version(OVERRIDE_ID, 'override', '0.25', '2026-12-13T10:00:00.000Z')]))
    mockDeleteCrud.mockReturnValue(retirement)
    const props = { canManage: true, onOpenChange: jest.fn(), onAddVersion, onChanged }
    const { rerender } = renderWithProviders(<PriceDetailDrawer item={catalogItem(OVERRIDE_ID, 'override')} {...props} />, { dict })

    fireEvent.click(await screen.findByRole('button', { name: dict['agent_orchestrator.pricing.retire'] }))
    rerender(<PriceDetailDrawer item={nextItem} {...props} />)
    await screen.findByText('in $3.00 · out $2.00')
    expect(screen.getByRole('button', { name: dict['agent_orchestrator.pricing.retire'] })).toHaveProperty('disabled', false)
    await act(() => { finishRetire() })

    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('in $0.25 · out $2.00')).toBeNull()
    expect(screen.getByText('in $3.00 · out $2.00')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: dict['agent_orchestrator.pricing.addVersion'] }))
    expect(onAddVersion).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-y', rules: nextVersion.rules }))
  })

})
