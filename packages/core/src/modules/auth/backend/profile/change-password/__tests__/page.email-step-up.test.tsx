/** @jest-environment jsdom */

import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import type { z } from 'zod'
import ProfileChangePasswordPage from '../page'
import AuthProfilePage from '../../../auth/profile/page'

const mockReplace = jest.fn()
const mockRefresh = jest.fn()
const mockReadApiResult = jest.fn()
const mockApiCall = jest.fn()
const mockTranslate = (_key: string, fallback: string) => fallback
let capturedForm: { schema: z.ZodType; onSubmit: (values: Record<string, unknown>) => Promise<void> } | null = null

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace: mockReplace, refresh: mockRefresh }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate, useOptionalLocale: () => undefined }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResult(...args),
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: NonNullable<typeof capturedForm>) => { capturedForm = props; return null },
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

beforeEach(() => {
  jest.clearAllMocks()
  capturedForm = null
  mockApiCall.mockResolvedValue({ ok: true, result: { email: 'before@example.test' } })
  mockReadApiResult.mockResolvedValue({ ok: true, email: 'after@example.test' })
})

async function loadedForm(Component: React.ComponentType) {
  render(<Component />)
  await waitFor(() => expect(capturedForm).not.toBeNull())
  return capturedForm as NonNullable<typeof capturedForm>
}

describe.each([['profile/change-password', ProfileChangePasswordPage], ['auth/profile', AuthProfilePage]] as const)('%s email step-up form', (_path, Component) => {
  it('accepts a changed email with only its current-password confirmation', async () => {
    const form = await loadedForm(Component)
    expect(form.schema.safeParse({ email: 'after@example.test', currentPassword: 'Current-Password-123!', password: '', confirmPassword: '' }).success).toBe(true)
    expect(form.schema.safeParse({ email: 'after@example.test', currentPassword: '', password: '', confirmPassword: '' }).success).toBe(false)
  })

  it('submits the current password for an email-only change and redirects to login', async () => {
    const form = await loadedForm(Component)
    await act(() => form.onSubmit({ email: 'after@example.test', currentPassword: 'Current-Password-123!' }))
    expect(mockReadApiResult).toHaveBeenCalledWith('/api/auth/profile', expect.objectContaining({ method: 'PUT' }), expect.anything())
    const [, init] = mockReadApiResult.mock.calls[0] as [string, { body: string }]
    expect(JSON.parse(init.body)).toEqual({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(mockReplace).toHaveBeenCalledWith('/login')
  })

  it('still requires matching confirmation when setting a new password', async () => {
    const form = await loadedForm(Component)
    expect(form.schema.safeParse({ email: 'before@example.test', currentPassword: 'Current-Password-123!', password: 'New-Password-123!', confirmPassword: '' }).success).toBe(false)
    expect(form.schema.safeParse({ email: 'before@example.test', currentPassword: 'Current-Password-123!', password: 'New-Password-123!', confirmPassword: 'New-Password-123!' }).success).toBe(true)
  })
})
