/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useDetailGuardedMutation, type DetailGuardedMutationRunner } from '../hooks/useDetailGuardedMutation'

const mockFallbackRunMutation = jest.fn()
const mockRetryLastMutation = jest.fn(async () => true)
const mockUseGuardedMutation = jest.fn(() => ({
  runMutation: mockFallbackRunMutation,
  retryLastMutation: mockRetryLastMutation,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: (...args: unknown[]) => mockUseGuardedMutation(...args),
}))

function CompatHarness({
  runGuardedMutation,
  onResult,
}: {
  runGuardedMutation?: DetailGuardedMutationRunner
  onResult: (value: string) => void
}) {
  const runWrite = useDetailGuardedMutation({
    runGuardedMutation,
    componentName: 'TasksSection',
    contextId: 'customers.tasks-section:entity-1',
    resourceKind: 'customers.task',
    resourceId: 'entity-1',
  })
  return (
    <button
      type="button"
      onClick={async () => {
        const res = await runWrite(async () => 'ok', { id: 'task-1', operation: 'completeTask' })
        onResult(res)
      }}
    >
      Run write
    </button>
  )
}

describe('useDetailGuardedMutation compatibility bridge for CRM detail components (#11204)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFallbackRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
  })

  test('routes writes through internal useGuardedMutation when legacy caller omits runGuardedMutation', async () => {
    const onResult = jest.fn()
    render(<CompatHarness onResult={onResult} />)

    expect(mockUseGuardedMutation).toHaveBeenCalledWith({
      contextId: 'customers.tasks-section:entity-1',
      enabled: true,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run write' }))
    })

    await waitFor(() => expect(onResult).toHaveBeenCalledWith('ok'))
    expect(mockFallbackRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: expect.any(Function),
        context: expect.objectContaining({
          formId: 'customers.tasks-section:entity-1',
          resourceKind: 'customers.task',
          resourceId: 'entity-1',
          retryLastMutation: mockRetryLastMutation,
        }),
        mutationPayload: { id: 'task-1', operation: 'completeTask' },
      }),
    )
  })

  test('blocks write when internal guard rejects (no unguarded bypass)', async () => {
    mockFallbackRunMutation.mockRejectedValueOnce(new Error('Blocked by validation'))
    const onResult = jest.fn()
    let caughtError: unknown = null

    function BlockingHarness() {
      const runWrite = useDetailGuardedMutation({
        componentName: 'DealsSection',
        contextId: 'customers.deals-section:deal-1',
        resourceKind: 'customers.deal',
        resourceId: 'deal-1',
      })
      return (
        <button
          type="button"
          onClick={async () => {
            try {
              await runWrite(async () => {
                onResult('must-not-run')
              }, { id: 'deal-1' })
            } catch (err) {
              caughtError = err
            }
          }}
        >
          Trigger
        </button>
      )
    }

    render(<BlockingHarness />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Trigger' }))
    })

    expect(onResult).not.toHaveBeenCalled()
    expect((caughtError as Error)?.message).toBe('Blocked by validation')
  })

  test('disables internal fallback hook and delegates directly when caller supplies runGuardedMutation', async () => {
    const customRunner = jest.fn(async <T,>(op: () => Promise<T>) => op())
    const onResult = jest.fn()
    render(<CompatHarness runGuardedMutation={customRunner} onResult={onResult} />)

    expect(mockUseGuardedMutation).toHaveBeenCalledWith({
      contextId: 'customers.tasks-section:entity-1',
      enabled: false,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run write' }))
    })

    await waitFor(() => expect(onResult).toHaveBeenCalledWith('ok'))
    expect(customRunner).toHaveBeenCalledTimes(1)
    expect(mockFallbackRunMutation).not.toHaveBeenCalled()
  })
})
