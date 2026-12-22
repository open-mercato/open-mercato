/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { TextEncoder as NodeTextEncoder } from 'util'

if (typeof globalThis.TextEncoder === 'undefined') {
  Object.assign(globalThis, { TextEncoder: NodeTextEncoder })
}

const apiCallMock = jest.fn(async () => ({ ok: true, status: 200, result: { host: null, canManage: true, embeds: [] } }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...(args as [])),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('next/link', () => ({ __esModule: true, default: () => null }))

import { notifyEmbedsChanged, useEmbedRender } from '../widgets/injection/record-embed-host/widget.client'

const renderCalls = (recordId: string) =>
  apiCallMock.mock.calls.filter(([url]) => String(url).includes(`recordId=${recordId}`)).length

describe('embed hosts reload together', () => {
  beforeEach(() => apiCallMock.mockClear())

  it('a save re-renders every host of the same record, not other records', async () => {
    renderHook(() => useEmbedRender('customers:company', 'bottom', 'rec-1'))
    renderHook(() => useEmbedRender('customers:company', 'bottom', 'rec-1'))
    renderHook(() => useEmbedRender('customers:company', 'bottom', 'rec-2'))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(3))
    expect(apiCallMock.mock.calls.every(([url]) => String(url).includes('placement=bottom'))).toBe(true)

    act(() => notifyEmbedsChanged('customers:company', 'rec-1'))

    await waitFor(() => expect(renderCalls('rec-1')).toBe(4))
    expect(renderCalls('rec-2')).toBe(1)
  })
})
