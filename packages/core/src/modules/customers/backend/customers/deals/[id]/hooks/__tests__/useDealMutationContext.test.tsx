/** @jest-environment jsdom */

let activeRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
const retryLastMutationMock = jest.fn(async () => true)

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: activeRunMutation,
    retryLastMutation: retryLastMutationMock,
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback || _key,
}))

import { act, renderHook } from '@testing-library/react'
import { useDealMutationContext } from '../useDealMutationContext'
import type { DealDetailPayload } from '../types'

function makePayload(title: string): DealDetailPayload {
  return {
    deal: {
      id: 'deal-1',
      title,
    },
    people: [],
    companies: [],
    counts: {
      people: 0,
      companies: 0,
    },
  } as unknown as DealDetailPayload
}

describe('useDealMutationContext', () => {
  beforeEach(() => {
    activeRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
    retryLastMutationMock.mockReset().mockResolvedValue(true)
  })

  it('keeps runMutationWithContext referentially stable when data or runMutation changes while forwarding latest context', async () => {
    const initialData = makePayload('Initial Deal')
    const { result, rerender } = renderHook(
      ({ data }: { data: DealDetailPayload }) =>
        useDealMutationContext({
          currentDealId: 'deal-1',
          fallbackId: 'deal-1',
          data,
        }),
      { initialProps: { data: initialData } },
    )

    const initialRunner = result.current.runMutationWithContext

    const updatedData = makePayload('Updated Deal')
    const nextRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
    activeRunMutation = nextRunMutation
    rerender({ data: updatedData })

    expect(result.current.runMutationWithContext).toBe(initialRunner)

    const operation = jest.fn(async () => 'ok')
    await act(async () => {
      await result.current.runMutationWithContext(operation, { body: 'note' })
    })

    expect(nextRunMutation).toHaveBeenCalledTimes(1)
    expect(nextRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        operation,
        mutationPayload: { body: 'note' },
        context: expect.objectContaining({
          dealId: 'deal-1',
          data: updatedData,
        }),
      }),
    )
  })
})
