/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { DEFAULT_RECORD_LOCK_SETTINGS } from '../../../../lib/config'
import RecordLockingSettingsPage from '../page'

const mockRetryLastMutation = jest.fn()
const mockTranslate = (key: string, fallback?: string) => fallback ?? key
const mockRunMutation = jest.fn(async ({
  operation,
  onSuccess,
}: {
  operation: () => Promise<unknown>
  onSuccess?: () => void
}) => {
  const result = await operation()
  onSuccess?.()
  return result
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: mockRunMutation, retryLastMutation: mockRetryLastMutation }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (_headers: Record<string, string>, run: () => Promise<unknown>) => run()),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))
jest.mock('@open-mercato/core/generated-shims/entities.ids.generated', () => ({ E: {} }))
jest.mock('@open-mercato/ui/backend/inputs', () => ({ TagsInput: () => null }))

test('saves Record Locks settings through the mutation guard and supplies its retry callback', async () => {
  const response = {
    ok: true,
    status: 200,
    result: { settings: DEFAULT_RECORD_LOCK_SETTINGS },
    response: {} as Response,
    cacheStatus: null,
  }
  jest.mocked(apiCall).mockResolvedValue(response)
  jest.mocked(apiCallOrThrow).mockResolvedValue(response)

  render(<RecordLockingSettingsPage />)
  fireEvent.click(await screen.findByRole('button', { name: /save/i }))

  await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
    '/api/record_locks/settings',
    expect.objectContaining({ method: 'POST' }),
    expect.any(Object),
  ))
  expect(mockRunMutation).toHaveBeenCalledWith(expect.objectContaining({
    context: expect.objectContaining({ retryLastMutation: mockRetryLastMutation }),
    mutationPayload: DEFAULT_RECORD_LOCK_SETTINGS,
  }))
})
